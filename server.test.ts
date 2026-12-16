import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeQueueEntry,
  makeThreadResponse,
  makeTurnFailedEvent,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { createCommitReviewStore } from "./lib/commit-review";
import { createStore } from "./lib/db";
import type { Run } from "./lib/types";

const THREAD_ID = "thr_review";

function makeReviewRun(overrides: Partial<Run> = {}): Run {
  return {
    id: "run_1",
    ruleId: "rule_1",
    ruleName: "restraint-review",
    repo: "acme/widgets",
    prNumber: 42,
    prTitle: "Keep retries alive",
    prAuthor: "dana",
    headSha: "abc123",
    status: "reviewing",
    mode: "shadow",
    detail: null,
    scopeNote: null,
    previousVerifiedHead: null,
    threadId: THREAD_ID,
    commentCount: 0,
    startedAt: 1,
    finishedAt: null,
    ...overrides,
  };
}

async function setup() {
  const host = createFakePluginHost();
  host.harness.inspection.sdk.stub("threads.queue.list", () => []);
  host.harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
  await plugin(host.bb);
  const store = createStore(host.bb.storage.database() as never);
  store.insertRun(makeReviewRun());
  return { ...host, store };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("review retry lifecycle", () => {
  it("preserves the original failure after its retry already dispatched", async () => {
    vi.useFakeTimers();
    const { harness, store } = await setup();
    const retry = makeQueueEntry({
      id: "queued_retry",
      threadId: THREAD_ID,
      payload: {
        kind: "retry",
        attempt: 2,
        reason: "Provider overloaded",
        retryOfTurnRequestId: "request_1",
      },
    });

    await harness.behavior.emitThreadEvent(
      "turn.failed",
      makeTurnFailedEvent({
        threadId: THREAD_ID,
        requestId: "request_1",
        errorInfo: { category: "overloaded", message: "busy" },
      }),
    );
    await harness.behavior.emitThreadEvent("message.queued", { entry: retry });
    await harness.behavior.emitThreadEvent("message.dispatched", {
      entry: retry,
    });
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: THREAD_ID, status: "error" }),
      error: "provider overloaded",
    });

    expect(store.getRun("run_1")).toMatchObject({
      status: "reviewing",
      finishedAt: null,
    });
    expect(harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(0);
    await harness.lifecycle.dispose();
  });

  it("preserves duplicate failure announcements for the same dispatched retry", async () => {
    vi.useFakeTimers();
    const { harness, store } = await setup();
    const retry = makeQueueEntry({
      id: "queued_retry",
      threadId: THREAD_ID,
      payload: {
        kind: "retry",
        attempt: 2,
        reason: "Provider overloaded",
        retryOfTurnRequestId: "request_1",
      },
    });
    const payload = {
      thread: makeThreadResponse({ id: THREAD_ID, status: "error" }),
      error: "provider overloaded",
    };

    await harness.behavior.emitThreadEvent(
      "turn.failed",
      makeTurnFailedEvent({ threadId: THREAD_ID, requestId: "request_1" }),
    );
    await harness.behavior.emitThreadEvent("message.queued", { entry: retry });
    await harness.behavior.emitThreadEvent("message.dispatched", {
      entry: retry,
    });
    await Promise.all([
      harness.behavior.emitThreadEvent("thread.failed", payload),
      harness.behavior.emitThreadEvent("thread.failed", payload),
    ]);

    expect(store.getRun("run_1")).toMatchObject({
      status: "reviewing",
      finishedAt: null,
    });
    expect(harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(0);
    await harness.lifecycle.dispose();
  });

  it("finalizes when the next retry attempt fails without another retry", async () => {
    vi.useFakeTimers();
    const { harness, store } = await setup();
    const retry = makeQueueEntry({
      id: "queued_retry",
      threadId: THREAD_ID,
      payload: {
        kind: "retry",
        attempt: 2,
        reason: "Provider overloaded",
        retryOfTurnRequestId: "request_1",
      },
    });

    await harness.behavior.emitThreadEvent(
      "turn.failed",
      makeTurnFailedEvent({ threadId: THREAD_ID, requestId: "request_1" }),
    );
    await harness.behavior.emitThreadEvent("message.queued", { entry: retry });
    await harness.behavior.emitThreadEvent("message.dispatched", {
      entry: retry,
    });
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: THREAD_ID, status: "error" }),
      error: "first attempt overloaded",
    });

    await harness.behavior.emitThreadEvent(
      "turn.failed",
      makeTurnFailedEvent({ threadId: THREAD_ID, requestId: "request_2" }),
    );
    const retryFailed = harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: THREAD_ID, status: "error" }),
      error: "retry was rejected",
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await retryFailed;

    expect(store.getRun("run_1")).toMatchObject({
      status: "cancelled",
      detail: "retry was rejected",
      finishedAt: expect.any(Number),
    });
    expect(harness.inspection.sdk.callsTo("threads.archive")).toEqual([
      [{ threadId: THREAD_ID }],
    ]);
    await harness.lifecycle.dispose();
  });

  it("preserves a retry queued after thread.failed starts", async () => {
    vi.useFakeTimers();
    const { harness, store } = await setup();
    const retry = makeQueueEntry({
      id: "queued_retry",
      threadId: THREAD_ID,
      payload: {
        kind: "retry",
        attempt: 2,
        reason: "Provider overloaded",
        retryOfTurnRequestId: "request_1",
      },
    });

    await harness.behavior.emitThreadEvent(
      "turn.failed",
      makeTurnFailedEvent({ threadId: THREAD_ID, requestId: "request_1" }),
    );
    const failed = harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: THREAD_ID, status: "error" }),
      error: "provider overloaded",
    });
    await harness.behavior.emitThreadEvent("message.queued", { entry: retry });
    await failed;

    expect(store.getRun("run_1")).toMatchObject({
      status: "reviewing",
      finishedAt: null,
    });
    expect(harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(0);
    await harness.lifecycle.dispose();
  });

  it("finalizes duplicate failure announcements only once", async () => {
    vi.useFakeTimers();
    const { harness, store } = await setup();
    const payload = {
      thread: makeThreadResponse({ id: THREAD_ID, status: "error" }),
      error: "provider rejected the request",
    };

    await harness.behavior.emitThreadEvent(
      "turn.failed",
      makeTurnFailedEvent({ threadId: THREAD_ID, requestId: "request_1" }),
    );
    const first = harness.behavior.emitThreadEvent("thread.failed", payload);
    const duplicate = harness.behavior.emitThreadEvent("thread.failed", payload);
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([first, duplicate]);

    expect(store.getRun("run_1")?.status).toBe("cancelled");
    expect(harness.inspection.sdk.callsTo("threads.archive")).toEqual([
      [{ threadId: THREAD_ID }],
    ]);
    await harness.lifecycle.dispose();
  });
});

describe("commit-review show timing", () => {
  it("reports elapsed time, format repair count, and wait limit in json and text outputs", async () => {
    const { bb, harness } = await setup();
    const commitReviews = createCommitReviewStore(bb.storage.database() as never);
    const now = Date.now();
    commitReviews.insert({
      id: "commit_timing_1",
      ruleId: "rule_1",
      ruleName: "restraint-review",
      repo: "acme/widgets",
      changeKey: "branch-timing",
      policy: "policy_1",
      patchId: null,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      branch: "branch-timing",
      mode: "full",
      priorReviewId: null,
      interdiffTree: null,
      scopeNote: null,
      files: ["src/a.ts"],
      diffDelivery: "attached",
      status: "running",
      verdict: null,
      findings: [],
      body: null,
      detail: null,
      threadId: THREAD_ID,
      provider: "codex",
      model: "gpt-test",
      modelSource: "requested",
      repairAttempted: false,
      repairMinVerdict: null,
      repairRequestedAt: null,
      repairSourceHash: null,
      startedAt: now - 125_000,
      finishedAt: null,
    });

    const jsonReply = await harness.behavior.runCli([
      "commit-review", "show", "commit_timing_1", "--wait", "0", "--json",
    ]);
    expect(jsonReply.exitCode).toBe(0);
    const parsed = JSON.parse(jsonReply.stdout);
    expect(parsed.elapsedSeconds).toBeGreaterThanOrEqual(125);
    expect(parsed.waitElapsedSeconds).toBe(0);
    expect(parsed.waitLimitSeconds).toBe(0);
    expect(parsed.repairAttempt).toBe(0);
    expect(parsed.maxRepairAttempts).toBe(1);

    const textReply = await harness.behavior.runCli([
      "commit-review", "show", "commit_timing_1", "--wait", "0",
    ]);
    expect(textReply.exitCode).toBe(0);
    expect(textReply.stdout).toMatch(/timing: elapsed 2m; format repair 0 of 1; waited 0s of 0s/);
    await harness.lifecycle.dispose();
  });

  it("refuses a run id it has no record of instead of showing or verifying the newest run", async () => {
    const { harness } = await setup();
    const commitId = await harness.behavior.runCli(["show", "commit_missing_1", "--json"]);
    expect(commitId.exitCode).toBe(1);
    expect(commitId.stderr).toBe("no such run: commit_missing_1 is a commit review; use bb slopcop commit-review show commit_missing_1");
    const unknown = await harness.behavior.runCli(["verify", "run_missing_1"]);
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr).toBe("no such run: run_missing_1");
    await harness.lifecycle.dispose();
  });
});
