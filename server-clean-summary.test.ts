// The no-findings summary, end to end through the plugin host.
//
// SlopCop owns that body: the agent posts findings as line comments and ends a
// clean review with the summary as its final message. `gh` is the only seam
// that matters here, so `node:child_process` is mocked and the plugin drives
// its real gh client.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { execFile, spawn } from "node:child_process";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createFakePluginHost } from "./test-support/fake-host";
import plugin from "./server";
import { createStore } from "./lib/db";
import { createGhClient } from "./lib/gh";
import { decorateBody } from "./lib/marker";
import { REFUSAL_ACK } from "./lib/unattended";
import type { Run } from "./lib/types";

vi.mock("node:child_process", () => ({ execFile: vi.fn(), spawn: vi.fn() }));

const THREAD_ID = "thr_review";
const RUN_ID = "run_1";

const summaryBody = (run = RUN_ID, sha = "abc1234567890abc1234567890abc1234567890a") =>
  decorateBody("Nothing survives the review.", "summary", {
    rule: "restraint-review",
    run,
    sha,
    kind: "summary",
  });

function liveRun(): Run {
  return {
    id: RUN_ID,
    ruleId: "rule_1",
    ruleName: "restraint-review",
    repo: "acme/widgets",
    prNumber: 42,
    prTitle: "Keep retries alive",
    prAuthor: "dana",
    headSha: "abc1234567890abc1234567890abc1234567890a",
    status: "reviewing",
    mode: "live",
    detail: null,
    scopeNote: null,
    previousVerifiedHead: null,
    threadId: THREAD_ID,
    commentCount: 0,
    startedAt: 1,
    finishedAt: null,
  };
}

/** Endpoints written to, in order, with the body each carried. */
let writes: { endpoint: string; body: unknown }[];
/** `METHOD endpoint` for each write, in order. */
let methods: string[];
/** Issue comments GitHub currently returns. Grows when the plugin posts one. */
let issueComments: unknown[];
/** Inline review comments GitHub currently returns — the agent's findings. */
let reviewComments: unknown[];
/** Pull request reviews GitHub currently returns. */
let reviews: { id: number; body: string }[];
let openPullRequests: unknown[];
let currentHead: string;
let mergeBase: string;
let commentReadError: Error | undefined;
let deferCommentRead: boolean;
let releaseCommentRead: (() => void) | undefined;

beforeEach(() => {
  writes = [];
  methods = [];
  issueComments = [];
  reviewComments = [];
  reviews = [];
  openPullRequests = [];
  currentHead = "abc1234567890abc1234567890abc1234567890a";
  mergeBase = "7".repeat(40);
  commentReadError = undefined;
  deferCommentRead = false;
  releaseCommentRead = undefined;

  vi.mocked(execFile).mockImplementation(((
    _file: string,
    args: string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
    if (args.includes("user")) {
      callback(null, "slopcop-bot\n", "");
      return undefined as never;
    }
    if (endpoint.includes("/compare/")) {
      callback(null, mergeBase, "");
      return undefined as never;
    }
    if (endpoint.includes("pulls?")) {
      callback(null, JSON.stringify(openPullRequests), "");
      return undefined as never;
    }
    if (endpoint.includes("/contents/src/access.ts?ref=")) {
      const guard = endpoint.endsWith("abc1234567890abc1234567890abc1234567890a") ? "if (!authorized) throw new Error();" : "loadRecord();";
      callback(null, JSON.stringify({
        type: "file", encoding: "base64", content: Buffer.from("\n".repeat(31) + guard).toString("base64"),
      }), "");
      return undefined as never;
    }
    if (endpoint === "repos/acme/widgets/pulls/42") {
      callback(null, JSON.stringify({ head: { sha: currentHead }, base: { ref: "main" }, state: "open" }), "");
      return undefined as never;
    }
    if (endpoint.includes("/pulls/42/comments") && commentReadError !== undefined) {
      callback(commentReadError, "", commentReadError.message);
      return undefined as never;
    }
    if (endpoint.includes("/pulls/42/comments") && deferCommentRead) {
      releaseCommentRead = () => callback(null, JSON.stringify(reviewComments), "");
      return undefined as never;
    }
    const rows = endpoint.includes("/issues/42/comments")
      ? issueComments
      : endpoint.includes("/pulls/42/comments")
        ? reviewComments
        : endpoint.includes("/pulls/42/reviews")
          ? reviews
          : [];
    callback(null, JSON.stringify(rows), "");
    return undefined as never;
  }) as never);

  vi.mocked(spawn).mockImplementation(((_file: string, args: string[]) => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      stdin: { on: () => void; end: (body: string) => void };
      kill: () => void;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    const endpoint = args[args.indexOf("--input") - 1] ?? "";
    child.stdin = {
      on: () => {},
      end: (body: string) => {
        const parsed: unknown = JSON.parse(body);
        writes.push({ endpoint, body: parsed });
        methods.push(`${args[args.indexOf("--method") + 1]} ${endpoint}`);
        if (endpoint.endsWith("/pulls/42/comments")) {
          const finding = parsed as { path: string; line: number; body: string };
          if (finding.path !== "src/changed.ts" || finding.line !== 10) {
            const errors = finding.path === "src/changed.ts"
              ? [{ code: "custom", field: "pull_request_review_thread.line", message: "could not be resolved" }]
              : [
                  { code: "invalid", field: "pull_request_review_thread.path" },
                  { code: "missing_field", field: "pull_request_review_thread.diff_hunk" },
                ];
            child.stdout.emit("data", Buffer.from(JSON.stringify({
              message: "Validation Failed",
              errors: errors.map(error => ({ resource: "PullRequestReviewComment", ...error })),
            })));
            child.stderr.emit("data", Buffer.from("gh: Validation Failed (HTTP 422)"));
            child.emit("close", 1);
            return;
          }
          reviewComments.push({
            id: 11, ...finding,
            html_url: "https://github.com/acme/widgets/pull/42#discussion_r11",
            user: { login: "slopcop-bot" }, created_at: new Date(2_000).toISOString(),
          });
        }
        const edited = /\/(?:issues\/comments|pulls\/42\/reviews)\/(\d+)$/.exec(endpoint);
        if (edited !== null) {
          const rows = (endpoint.includes("/reviews/") ? reviews : issueComments) as { id: number; body: string }[];
          rows.find(row => row.id === Number(edited[1]))!.body = (parsed as { body: string }).body;
        }
        if (endpoint.includes("/issues/42/comments")) {
          issueComments.push({
            id: 7,
            body: (parsed as { body: string }).body,
            html_url: "https://github.com/acme/widgets/pull/42#issuecomment-7",
            user: { login: "slopcop-bot" },
            created_at: new Date(2_000).toISOString(),
          });
        }
        child.stdout.emit("data", Buffer.from("{}"));
        child.emit("close", 0);
      },
    };
    return child as never;
  }) as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

async function finishThreadWith(
  finalMessage: string | null, mode: "live" | "shadow" = "live", arrange?: (store: ReturnType<typeof createStore>) => void,
) {
  vi.useFakeTimers();
  const { bb, harness } = createFakePluginHost();
  harness.inspection.sdk.stub("threads.queue.list", () => []);
  harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
  await plugin(bb);
  const store = createStore(bb.storage.database() as never);
  store.insertRun({ ...liveRun(), mode });
  arrange?.(store);

  await harness.behavior.emitThreadEvent("thread.idle", {
    thread: makeThreadResponse({ id: THREAD_ID, status: "idle" }),
    lastAssistantText: finalMessage,
  });
  // One retry sleep separates the two no_comment verifications.
  await vi.advanceTimersByTimeAsync(10_000);
  return { store, harness };
}

it("posts the no-findings summary from the agent's final message", async () => {
  const { store, harness } = await finishThreadWith(summaryBody());
  try {
    expect(
      writes.filter((write) => write.endpoint.includes("/issues/42/comments")),
    ).toEqual([{ endpoint: "repos/acme/widgets/issues/42/comments", body: { body: summaryBody() } }]);

    const run = store.findRunByThread(THREAD_ID);
    expect(run?.status).toBe("commented");
    expect(run?.commentCount).toBe(1);

    const check = writes.find((write) => write.endpoint.includes("check-runs"));
    expect(check?.body).toMatchObject({ conclusion: "success" });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it.each([true, false])("finishes a review with a body for GitHub-rejected anchors (has inline: %s)", async (hasInline) => {
  const gh = createGhClient("fake-slopcop-gh");
  const inlineEndpoint = "repos/acme/widgets/pulls/42/comments";
  const inlineBody = decorateBody("**Fix the changed line.**", "inline", {
    rule: "restraint-review", run: RUN_ID, sha: "abc1234567890abc1234567890abc1234567890a", kind: "inline",
  });
  if (hasInline) {
    await gh.request("POST", inlineEndpoint, {
      commit_id: "abc1234567890abc1234567890abc1234567890a", path: "src/changed.ts", line: 10, side: "RIGHT", body: inlineBody,
    });
  }
  for (const [path, line] of [["src/reverted.ts", 32], ["src/changed.ts", 85]] as const) {
    await expect(gh.request("POST", inlineEndpoint, {
      commit_id: "abc1234567890abc1234567890abc1234567890a", path, line, side: "RIGHT", body: inlineBody,
    })).rejects.toThrow("HTTP 422");
  }

  const body = decorateBody([
    "### Findings outside the PR diff",
    "",
    "- `src/reverted.ts:32` — **Restore scroll state.**",
    "- `src/changed.ts:85` — **Keep the fallback.**",
  ].join("\n"), "summary", {
    rule: "restraint-review", run: RUN_ID, sha: "abc1234567890abc1234567890abc1234567890a", kind: "summary",
  });
  const staleMarker = body.replace(`run=${RUN_ID} sha=abc1234567890abc1234567890abc1234567890a`, "run=run_typo sha=wrong");
  const { store, harness } = await finishThreadWith(staleMarker);
  try {
    expect(writes.filter(write => write.endpoint.includes("/issues/42/comments"))).toEqual([
      { endpoint: "repos/acme/widgets/issues/42/comments", body: { body } },
    ]);
    expect(store.getRun(RUN_ID)).toMatchObject({ status: "commented", commentCount: hasInline ? 2 : 1 });
    expect(store.listComments(RUN_ID)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "summary", attribution: "marker", bodyExcerpt: expect.stringContaining("src/reverted.ts:32") }),
    ]));
    if (hasInline) {
      expect(store.listComments(RUN_ID)).toContainEqual(
        expect.objectContaining({ kind: "inline", path: "src/changed.ts", line: 10, attribution: "marker" }),
      );
    }
    expect(writes.find(write => write.endpoint.includes("check-runs"))?.body).toMatchObject({
      conclusion: "success",
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it.each([true, false])("posts a prefaced off-diff summary in normalized layout (has inline: %s)", async (hasInline) => {
  const gh = createGhClient("fake-slopcop-gh");
  const inlineEndpoint = "repos/acme/widgets/pulls/42/comments";
  const inlineBody = decorateBody("**Fix the changed line.**", "inline", {
    rule: "restraint-review", run: RUN_ID, sha: "abc1234567890abc1234567890abc1234567890a", kind: "inline",
  });
  if (hasInline) {
    await gh.request("POST", inlineEndpoint, {
      commit_id: "abc1234567890abc1234567890abc1234567890a", path: "src/changed.ts", line: 10, side: "RIGHT", body: inlineBody,
    });
  }

  const markerFields = { rule: "restraint-review", run: RUN_ID, sha: "abc1234567890abc1234567890abc1234567890a", kind: "summary" } as const;
  const body = decorateBody([
    "Review complete.",
    "",
    "### Findings outside the PR diff",
    "",
    "- `src/reverted.ts:32` — **Restore the access restriction.**",
    "",
    "**Follow-up notes**",
    "",
    "- `src/changed.ts:85`: The label can be shorter.",
  ].join("\n"), "summary", markerFields);
  // The heading becomes the first content line after the header; the preface
  // moves below the notes so no model-written text is lost.
  const normalized = decorateBody([
    "### Findings outside the PR diff",
    "",
    "- `src/reverted.ts:32` — **Restore the access restriction.**",
    "",
    "**Follow-up notes**",
    "",
    "- `src/changed.ts:85`: The label can be shorter.",
    "",
    "Review complete.",
  ].join("\n"), "summary", markerFields);
  const staleMarker = body.replace(`run=${RUN_ID} sha=abc1234567890abc1234567890abc1234567890a`, "run=run_typo sha=wrong");
  const { store, harness } = await finishThreadWith(staleMarker);
  try {
    expect(writes.filter(write => write.endpoint.includes("/issues/42/comments"))).toEqual([
      { endpoint: "repos/acme/widgets/issues/42/comments", body: { body: normalized } },
    ]);
    expect(store.getRun(RUN_ID)).toMatchObject({ status: "commented", commentCount: hasInline ? 2 : 1 });
    expect(store.listComments(RUN_ID)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "summary", attribution: "marker", bodyExcerpt: expect.stringMatching(/Restore the access restriction[\s\S]*Follow-up notes/) }),
    ]));
    expect(writes.find(write => write.endpoint.includes("check-runs"))?.body).toMatchObject({
      conclusion: "success",
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it.each(["live", "shadow"] as const)("keeps an incomplete %s input check unreviewed even if it contains a summary marker", async (mode) => {
  const { store, harness } = await finishThreadWith(`Review incomplete: tracked files differ from captured head.\n${summaryBody()}`, mode);
  try {
    expect(store.findRunByThread(THREAD_ID)).toMatchObject({
      status: "incomplete", detail: expect.stringContaining("tracked files differ"), commentCount: 0, finishedAt: expect.any(Number),
    });
    expect(writes.filter(write => write.endpoint.includes("/issues/42/comments"))).toEqual([]);
    if (mode === "live") {
      expect(writes.find(write => write.endpoint.includes("check-runs"))?.body).toMatchObject({ conclusion: "cancelled" });
    } else {
      expect(writes).toEqual([]);
    }
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("does not publish a recovered incomplete input check as a clean summary", async () => {
  vi.useFakeTimers();
  const { bb, harness } = createFakePluginHost();
  harness.inspection.sdk.stub("threads.queue.list", () => []);
  harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
  harness.inspection.sdk.stub("threads.get", () => makeThreadResponse({ id: THREAD_ID, status: "idle" }));
  harness.inspection.sdk.stub("threads.output", () => ({ output: `Review incomplete: captured base is unavailable.\n${summaryBody()}` }));
  await plugin(bb);
  const store = createStore(bb.storage.database() as never);
  store.insertRun(liveRun());
  const service = harness.behavior.runService("watcher");
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.getRun(RUN_ID)).toMatchObject({ status: "incomplete", detail: expect.stringContaining("base is unavailable"), commentCount: 0, finishedAt: expect.any(Number) });
    expect(writes.filter(write => write.endpoint.includes("/issues/42/comments"))).toEqual([]);
    expect(writes.find(write => write.endpoint.includes("check-runs"))?.body).toMatchObject({ conclusion: "cancelled" });
  } finally {
    service.controller.abort();
    await service.done;
    await harness.lifecycle.dispose();
  }
});

it.each(["live event", "reload"])("retains posted findings and re-review eligibility after an incomplete %s", async (delivery) => {
  vi.useFakeTimers();
  reviewComments.push({
    id: 91, body: decorateBody("**Already-published issue.** This finding remains actionable.", "inline", {
      rule: "restraint-review", run: RUN_ID, sha: "abc1234567890abc1234567890abc1234567890a", kind: "inline",
    }),
    path: "lib/retry.ts", line: 12,
    html_url: "https://github.com/acme/widgets/pull/42#discussion_r91",
    user: { login: "slopcop-bot" }, created_at: new Date(2_000).toISOString(),
  });
  const { bb, harness } = createFakePluginHost({ settings: { pollSeconds: 15 } });
  harness.inspection.sdk.stub("threads.queue.list", () => []);
  harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
  harness.inspection.sdk.stub("threads.get", () => makeThreadResponse({ id: THREAD_ID, status: "idle" }));
  harness.inspection.sdk.stub("threads.output", () => ({ output: `Review incomplete: supporting files were unavailable.\n${summaryBody()}` }));
  harness.inspection.sdk.stub("projects.get", () => ({ sources: [{ hostId: "host_default", path: "/src/host_default", isDefault: true }] }));
  harness.inspection.sdk.stub("threads.spawn", () => makeThreadResponse({ id: "thr_retry", status: "starting" }));
  await plugin(bb);
  const store = createStore(bb.storage.database() as never);
  const { rule } = await harness.behavior.callRpc("saveRule", { id: null, rule: {
    name: "restraint-review", repo: "acme/widgets", mode: "live", dedupe: "once_per_head_sha",
    request: { projectId: "project", providerId: "codex", model: "test" },
  } }) as { rule: { id: string } };
  store.insertRun({ ...liveRun(), ruleId: rule.id });
  let service: ReturnType<typeof harness.behavior.runService> | undefined;
  try {
    if (delivery === "reload") {
      service = harness.behavior.runService("watcher");
    } else {
      await harness.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id: THREAD_ID, status: "idle" }),
        lastAssistantText: `Review incomplete: supporting files were unavailable.\n${summaryBody()}`,
      });
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await harness.behavior.callRpc("listRuns", {})).toMatchObject({ runs: [
      { id: RUN_ID, status: "incomplete", commentCount: 1, finishedAt: expect.any(Number) },
    ] });
    expect(await harness.behavior.callRpc("getRunComments", { runId: RUN_ID })).toMatchObject({ comments: [
      { githubId: "91", path: "lib/retry.ts", line: 12, attribution: "marker" },
    ] });
    expect(writes.filter(write => write.endpoint.includes("/issues/42/comments"))).toEqual([]);
    expect(writes.find(write => write.endpoint.includes("check-runs"))?.body).toMatchObject({
      conclusion: "cancelled", output: { summary: expect.stringContaining("1 comment(s) recorded, review incomplete") },
    });
    store.markBootstrapped("acme/widgets", 1);
    store.markSeen("acme/widgets", 42, "abc1234567890abc1234567890abc1234567890a", true, 1);
    openPullRequests = [{
      number: 42, title: "Ready again", draft: false,
      head: { sha: "abc1234567890abc1234567890abc1234567890a" }, base: { ref: "main", sha: "base-sha" },
      user: { login: "dana" }, author_association: "MEMBER", labels: [],
    }];
    if (service === undefined) service = harness.behavior.runService("watcher");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
    const retry = harness.inspection.sdk.callsTo("threads.spawn")[0]![0] as { input: { text: string }[] };
    expect(retry.input[0]!.text).toContain("Already-published issue");
    expect(await harness.behavior.callRpc("listRuns", {})).toMatchObject({ runs: [
      { status: "reviewing", threadId: "thr_retry" },
      { id: RUN_ID, status: "incomplete", commentCount: 1 },
    ] });
  } finally {
    service?.controller.abort();
    if (service !== undefined) await service.done;
    await harness.lifecycle.dispose();
  }
});

it("keeps an explicit incomplete result when posted-comment verification is unavailable", async () => {
  commentReadError = new Error("comment verification unavailable");
  const { store, harness } = await finishThreadWith("Review incomplete: missing base history.");
  try {
    expect(store.findRunByThread(THREAD_ID)).toMatchObject({ status: "incomplete", commentCount: 0, finishedAt: expect.any(Number) });
    expect(writes.filter(write => write.endpoint.includes("/issues/42/comments"))).toEqual([]);
    expect(writes.find(write => write.endpoint.includes("check-runs"))?.body).toMatchObject({ conclusion: "cancelled" });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("records incomplete before waiting for incomplete-review comment bookkeeping", async () => {
  vi.useFakeTimers();
  deferCommentRead = true;
  const { bb, harness } = createFakePluginHost();
  harness.inspection.sdk.stub("threads.queue.list", () => []);
  harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
  await plugin(bb);
  const store = createStore(bb.storage.database() as never);
  store.insertRun(liveRun());
  try {
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: THREAD_ID, status: "idle" }),
      lastAssistantText: "Review incomplete: supporting files were unavailable.",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(releaseCommentRead).toBeTypeOf("function");
    expect(await harness.behavior.callRpc("listRuns", {})).toMatchObject({ runs: [
      { id: RUN_ID, status: "incomplete", finishedAt: null },
    ] });
    releaseCommentRead!();
    releaseCommentRead = undefined;
    await vi.advanceTimersByTimeAsync(0);
    expect(await harness.behavior.callRpc("listRuns", {})).toMatchObject({ runs: [
      { id: RUN_ID, status: "incomplete", finishedAt: expect.any(Number) },
    ] });
    expect(writes.filter(write => write.endpoint.includes("/issues/42/comments"))).toEqual([]);
  } finally {
    releaseCommentRead?.();
    await vi.advanceTimersByTimeAsync(0);
    await harness.lifecycle.dispose();
  }
});

const INLINE = "### Findings to post inline";
const RETRY_FINDING = "- `src/changed.ts:10` — **Speculative retry layer.** Drop it.";
const summaryWith = (body: string) =>
  decorateBody(body, "summary", { rule: "restraint-review", run: RUN_ID, sha: "abc1234567890abc1234567890abc1234567890a", kind: "summary" });
const inlineComment = {
  commit_id: "abc1234567890abc1234567890abc1234567890a", path: "src/changed.ts", line: 10, side: "RIGHT",
  body: decorateBody("**Speculative retry layer.** Drop it.", "inline", {
    rule: "restraint-review", run: RUN_ID, sha: "abc1234567890abc1234567890abc1234567890a", kind: "inline",
  }),
};
const reviewWrites = () => writes.filter(write => !write.endpoint.includes("check-runs"));

it("posts the reviewer's line findings itself, and no summary when nothing else is left", async () => {
  const { store, harness } = await finishThreadWith(summaryWith(`${INLINE}\n\n${RETRY_FINDING}`));
  try {
    expect(reviewWrites()).toEqual([{ endpoint: "repos/acme/widgets/pulls/42/comments", body: inlineComment }]);
    expect(store.findRunByThread(THREAD_ID)).toMatchObject({ status: "commented", commentCount: 1 });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("moves a line finding GitHub cannot anchor into the summary", async () => {
  const outside = "- `src/reverted.ts:32` — **Restore scroll state.** It is gone.";
  const { store, harness } = await finishThreadWith(summaryWith(`${INLINE}\n\n${RETRY_FINDING}\n${outside}`));
  try {
    expect(reviewWrites().map(write => write.endpoint)).toEqual([
      "repos/acme/widgets/pulls/42/comments", "repos/acme/widgets/pulls/42/comments", "repos/acme/widgets/issues/42/comments",
    ]);
    expect(reviewWrites()[2]!.body).toEqual({ body: summaryWith(`### Findings outside the PR diff\n\n${outside}`) });
    expect(store.findRunByThread(THREAD_ID)).toMatchObject({ status: "commented", commentCount: 2 });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("does not post a line finding twice after an interrupted publish", async () => {
  reviewComments.push({
    id: 11, ...inlineComment, html_url: "https://github.com/acme/widgets/pull/42#discussion_r11",
    user: { login: "slopcop-bot" }, created_at: new Date(2_000).toISOString(),
  });
  const { store, harness } = await finishThreadWith(summaryWith(`${INLINE}\n\n${RETRY_FINDING}`));
  try {
    expect(reviewWrites()).toEqual([]);
    expect(store.findRunByThread(THREAD_ID)).toMatchObject({ status: "commented", commentCount: 1 });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it.each([
  { name: "the head moved", message: summaryBody(), detail: "the PR head moved", arrange: () => { currentHead = "f".repeat(40); } },
  { name: "the merge base moved", message: summaryBody(), detail: "the PR merge base moved",
    arrange: (store: ReturnType<typeof createStore>) => store.setReviewBase(RUN_ID, "6".repeat(40)) },
  { name: "a line finding has no location", message: summaryWith(`${INLINE}\n\n- **Fix this somewhere.**`), detail: "could not be read", arrange: () => {} },
  { name: "there is no final message", message: null, detail: "without a usable final message", arrange: () => {} },
])("ends incomplete and posts nothing when $name", async ({ message, detail, arrange }) => {
  const { store, harness } = await finishThreadWith(message, "live", arrange);
  try {
    expect(reviewWrites()).toEqual([]);
    expect(store.findRunByThread(THREAD_ID)).toMatchObject({
      status: "incomplete", detail: expect.stringContaining(detail), commentCount: 0, finishedAt: expect.any(Number),
    });
    expect(writes.at(-1)?.body).toMatchObject({ status: "completed", conclusion: "cancelled" });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it.each([
  { name: "without the statement", prefix: "", status: "incomplete", posts: 0 },
  { name: "with the statement", prefix: `${REFUSAL_ACK}\n\n`, status: "commented", posts: 1 },
])("holds a clean result to a refused request $name", async ({ prefix, status, posts }) => {
  const { store, harness } = await finishThreadWith(`${prefix}${summaryBody()}`, "live", store =>
    store.recordRefusal({ interactionId: "pint_1", threadId: THREAD_ID, request: "approval: git diff > /tmp/x" }));
  try {
    expect(store.findRunByThread(THREAD_ID)?.status).toBe(status);
    expect(reviewWrites()).toEqual(posts === 0 ? [] : [{ endpoint: "repos/acme/widgets/issues/42/comments", body: { body: summaryBody() } }]);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("stamps the canonical marker over a run id the agent mistyped", async () => {
  // The observed failure: one character dropped from the run id.
  const { store, harness } = await finishThreadWith(
    summaryBody(RUN_ID.slice(0, -1)),
  );
  try {
    expect(
      writes.filter((write) => write.endpoint.includes("/issues/42/comments")),
    ).toEqual([
      {
        endpoint: "repos/acme/widgets/issues/42/comments",
        body: { body: summaryBody() },
      },
    ]);
    expect(store.findRunByThread(THREAD_ID)?.status).toBe("commented");
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("stamps the canonical marker over a sha the agent mistyped", async () => {
  const { store, harness } = await finishThreadWith(
    summaryBody(RUN_ID, "abc12"),
  );
  try {
    expect(
      writes.filter((write) => write.endpoint.includes("/issues/42/comments")),
    ).toEqual([
      {
        endpoint: "repos/acme/widgets/issues/42/comments",
        body: { body: summaryBody() },
      },
    ]);
    expect(store.findRunByThread(THREAD_ID)?.status).toBe("commented");
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("posts nothing for a marker of another kind or another rule", async () => {
  for (const finalMessage of [
    decorateBody("Speculative retry layer.", "inline", {
      rule: "restraint-review",
      run: RUN_ID,
      sha: "abc1234567890abc1234567890abc1234567890a",
      kind: "inline",
    }),
    decorateBody("Nothing survives the review.", "summary", {
      rule: "some-other-rule",
      run: RUN_ID,
      sha: "abc1234567890abc1234567890abc1234567890a",
      kind: "summary",
    }),
  ]) {
    const { store, harness } = await finishThreadWith(finalMessage);
    try {
      expect(
        writes.filter((write) =>
          write.endpoint.includes("/issues/42/comments"),
        ),
      ).toEqual([]);
      expect(store.findRunByThread(THREAD_ID)?.status).toBe("incomplete");
    } finally {
      await harness.lifecycle.dispose();
    }
  }
});

it("ends incomplete when the final message has no marker", async () => {
  const { store, harness } = await finishThreadWith(
    "🚨 **SLOP COP** 🚨 · `restraint-review`\n\nClean, but the marker is gone.",
  );
  try {
    expect(
      writes.filter((write) => write.endpoint.includes("/issues/42/comments")),
    ).toEqual([]);
    expect(store.findRunByThread(THREAD_ID)?.status).toBe("incomplete");
  } finally {
    await harness.lifecycle.dispose();
  }
});


it("posts a recovered live run's clean transcript summary during reconciliation", async () => {
  vi.useFakeTimers();
  const { bb, harness } = createFakePluginHost();
  harness.inspection.sdk.stub("threads.queue.list", () => []);
  harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
  harness.inspection.sdk.stub("threads.get", () =>
    makeThreadResponse({ id: THREAD_ID, status: "idle" }),
  );
  harness.inspection.sdk.stub("threads.output", () => ({ output: summaryBody("mistyped", "oldsha") }));
  await plugin(bb);
  const store = createStore(bb.storage.database() as never);
  store.insertRun(liveRun());
  const service = harness.behavior.runService("watcher");
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    expect(writes.filter((write) => write.endpoint.includes("/issues/42/comments")))
      .toEqual([{ endpoint: "repos/acme/widgets/issues/42/comments", body: { body: summaryBody() } }]);
    expect(store.getRun(RUN_ID)).toMatchObject({
      status: "commented", commentCount: 1, finishedAt: expect.any(Number),
    });
    expect(writes.find((write) => write.endpoint.includes("check-runs"))?.body)
      .toMatchObject({ conclusion: "success" });
  } finally {
    service.controller.abort();
    await service.done;
    await harness.lifecycle.dispose();
  }
});


it("reconciles an already-posted live summary without fetching its transcript", async () => {
  vi.useFakeTimers();
  issueComments.push({
    id: 7, body: summaryBody(),
    html_url: "https://github.com/acme/widgets/pull/42#issuecomment-7",
    user: { login: "slopcop-bot" }, created_at: new Date(2_000).toISOString(),
  });
  const { bb, harness } = createFakePluginHost();
  harness.inspection.sdk.stub("threads.queue.list", () => []);
  harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
  harness.inspection.sdk.stub("threads.get", () =>
    makeThreadResponse({ id: THREAD_ID, status: "idle" }),
  );
  harness.inspection.sdk.stub("threads.output", () => new Promise(() => {}));
  await plugin(bb);
  const store = createStore(bb.storage.database() as never);
  store.insertRun(liveRun());
  const service = harness.behavior.runService("watcher");
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.getRun(RUN_ID)).toMatchObject({
      status: "commented", commentCount: 1, finishedAt: expect.any(Number),
    });
    expect(writes.filter((write) => write.endpoint.includes("/issues/42/comments"))).toEqual([]);
    expect(harness.inspection.sdk.callsTo("threads.output")).toHaveLength(0);
  } finally {
    service.controller.abort();
    await service.done;
    await harness.lifecycle.dispose();
  }
});

describe("carrying open off-diff findings", () => {
  const ACCESS = "- `src/access.ts:32` — **Restore the access check.** The guard was removed.";
  const SUFFIX = "_(carried forward without a re-check)_";
  const fields = { rule: "restraint-review", run: RUN_ID, sha: "abc1234567890abc1234567890abc1234567890a", kind: "summary" } as const;
  const offDiff = (...items: string[]) => ["### Findings outside the PR diff", "", ...items].join("\n");

  /** Head A's summary, posted by an earlier run before this one started. */
  function priorSummary(body = offDiff(ACCESS)) {
    issueComments.push({
      id: 3,
      body: decorateBody(body, "summary", { rule: "restraint-review", run: "run_a", sha: "aaa111", kind: "summary" }),
      html_url: "https://github.com/acme/widgets/pull/42#issuecomment-3",
      user: { login: "slopcop-bot" },
      created_at: new Date(0).toISOString(),
    });
  }

  async function postInline() {
    await createGhClient("fake-slopcop-gh").request("POST", "repos/acme/widgets/pulls/42/comments", {
      commit_id: "abc1234567890abc1234567890abc1234567890a", path: "src/changed.ts", line: 10, side: "RIGHT",
      body: decorateBody("**Fix the changed line.**", "inline", { ...fields, kind: "inline" }),
    });
  }

  const posted = () => writes.filter(write => write.endpoint === "repos/acme/widgets/issues/42/comments");

  it("keeps A's finding in B's summary when B's review is clean", async () => {
    priorSummary();
    const { store, harness } = await finishThreadWith(summaryBody());
    try {
      expect(posted()).toEqual([{
        endpoint: "repos/acme/widgets/issues/42/comments",
        body: { body: decorateBody(`${offDiff(`${ACCESS} ${SUFFIX}`)}\n\nNothing survives the review.`, "summary", fields) },
      }]);
      expect(store.getRun(RUN_ID)).toMatchObject({ status: "commented", commentCount: 1 });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("posts a resolved-only summary even when inline findings exist", async () => {
    priorSummary();
    await postInline();
    const body = decorateBody(
      "### Resolved since the last review\n\n- `src/access.ts:32` — **Restore the access check.** Fixed: The restored guard at `abc1234567890abc1234567890abc1234567890a:src/access.ts:32` rejects unauthorized reads.",
      "summary", fields,
    );
    const { store, harness } = await finishThreadWith(body);
    try {
      expect(posted()).toEqual([{ endpoint: "repos/acme/widgets/issues/42/comments", body: { body } }]);
      expect(store.getRun(RUN_ID)).toMatchObject({ status: "commented", commentCount: 2 });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("writes the summary for carried findings when the reviewer listed only line findings", async () => {
    priorSummary();
    const { store, harness } = await finishThreadWith(summaryWith(`${INLINE}\n\n${RETRY_FINDING}`));
    try {
      expect(posted()).toEqual([{
        endpoint: "repos/acme/widgets/issues/42/comments",
        body: { body: decorateBody(offDiff(`${ACCESS} ${SUFFIX}`), "summary", fields) },
      }]);
      expect(store.getRun(RUN_ID)).toMatchObject({ status: "commented", commentCount: 2 });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it.each(["issue comment", "review"] as const)("edits a %s summary the reviewer posted that left a carried finding out", async (surface) => {
    priorSummary();
    const own = { id: 9, body: summaryBody(), html_url: "https://github.com/acme/widgets/pull/42#x", user: { login: "slopcop-bot" } };
    if (surface === "review") reviews.push({ ...own, submitted_at: new Date(2_000).toISOString() } as never);
    else issueComments.push({ ...own, created_at: new Date(2_000).toISOString() });
    const { store, harness } = await finishThreadWith(summaryBody());
    try {
      const amended = decorateBody(`${offDiff(`${ACCESS} ${SUFFIX}`)}\n\nNothing survives the review.`, "summary", fields);
      expect(posted()).toEqual([]);
      expect(writes.filter(write => !write.endpoint.includes("check-runs"))).toEqual([{
        endpoint: surface === "review" ? "repos/acme/widgets/pulls/42/reviews/9" : "repos/acme/widgets/issues/comments/9",
        body: { body: amended },
      }]);
      expect(methods.filter(method => !method.includes("check-runs"))).toEqual([
        surface === "review" ? "PUT repos/acme/widgets/pulls/42/reviews/9" : "PATCH repos/acme/widgets/issues/comments/9",
      ]);
      expect(store.getRun(RUN_ID)).toMatchObject({ status: "commented", commentCount: 1 });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("posts its own summary when only another account copied this run's marker", async () => {
    vi.useFakeTimers();
    priorSummary();
    issueComments.push({ id: 9, body: summaryBody(), html_url: "https://github.com/acme/widgets/pull/42#x", user: { login: "mallory" }, created_at: new Date(0).toISOString() });
    const { bb, harness } = createFakePluginHost();
    harness.inspection.sdk.stub("threads.queue.list", () => []);
    harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
    harness.inspection.sdk.stub("threads.get", () => makeThreadResponse({ id: THREAD_ID, status: "idle" }));
    harness.inspection.sdk.stub("threads.output", () => ({ output: summaryBody() }));
    await plugin(bb);
    createStore(bb.storage.database() as never).insertRun(liveRun());
    // The watcher learns SlopCop's login before it recovers the run.
    const service = harness.behavior.runService("watcher");
    try {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(methods.filter(method => !method.includes("check-runs"))).toEqual(["POST repos/acme/widgets/issues/42/comments"]);
      expect(posted()[0]!.body).toEqual({ body: expect.stringContaining(`${ACCESS} ${SUFFIX}`) });
    } finally {
      service.controller.abort();
      await service.done;
      await harness.lifecycle.dispose();
    }
  });

  it("moves the heading first in a prefaced summary the reviewer posted, even with nothing to append", async () => {
    priorSummary();
    const prefaced = decorateBody(`Review complete.\n\n${offDiff("- `src/access.ts:40` — **Restore the access check.** Still gone.")}`, "summary", fields);
    issueComments.push({ id: 9, body: prefaced, html_url: "https://github.com/acme/widgets/pull/42#x", user: { login: "slopcop-bot" }, created_at: new Date(2_000).toISOString() });
    const { harness } = await finishThreadWith(prefaced);
    try {
      expect(writes.filter(write => !write.endpoint.includes("check-runs"))).toEqual([{
        endpoint: "repos/acme/widgets/issues/comments/9",
        body: { body: decorateBody(`${offDiff("- `src/access.ts:40` — **Restore the access check.** Still gone.")}\n\nReview complete.`, "summary", fields) },
      }]);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it.each([true, false])("holds a manual verify to the carried findings (own summary: %s)", async (hasSummary) => {
    priorSummary();
    if (hasSummary) {
      issueComments.push({ id: 9, body: summaryBody(), html_url: "https://github.com/acme/widgets/pull/42#x", user: { login: "slopcop-bot" }, created_at: new Date(2_000).toISOString() });
    } else {
      await postInline();
    }
    const { bb, harness } = createFakePluginHost();
    harness.inspection.sdk.stub("threads.queue.list", () => []);
    await plugin(bb);
    const store = createStore(bb.storage.database() as never);
    store.insertRun({ ...liveRun(), status: "failed", finishedAt: 5_000 });
    try {
      await harness.behavior.runCli(["verify", RUN_ID]);
      if (hasSummary) {
        expect(methods).toContain("PATCH repos/acme/widgets/issues/comments/9");
        expect(store.getRun(RUN_ID)).toMatchObject({ status: "commented" });
      } else {
        expect(store.getRun(RUN_ID)).toMatchObject({ status: "failed", detail: expect.stringContaining("1 carried off-diff finding") });
      }
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("posts nothing for an incomplete run with carried findings", async () => {
    priorSummary();
    const { harness } = await finishThreadWith("Review incomplete: worktree is dirty.");
    try {
      expect(posted()).toEqual([]);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  async function finishFollowUp(
    previousVerifiedHead: string | null,
    finalMessage: string | null,
    pre?: () => Promise<void> | void,
  ) {
    vi.useFakeTimers();
    const { bb, harness } = createFakePluginHost();
    harness.inspection.sdk.stub("threads.queue.list", () => []);
    harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
    await plugin(bb);
    const store = createStore(bb.storage.database() as never);
    store.insertRun({ ...liveRun(), previousVerifiedHead });
    if (pre) await pre();

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: THREAD_ID, status: "idle" }),
      lastAssistantText: finalMessage,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    return { store, harness };
  }

  it("keeps Follow-up notes on a first review (previousVerifiedHead: null)", async () => {
    const withNotes = decorateBody("No must-fix issues found.\n\n**Follow-up notes**\n- `a.ts:1`: naming suggestion.", "summary", fields);
    const { harness } = await finishFollowUp(null, withNotes);
    try {
      expect(posted()).toHaveLength(1);
      expect(posted()[0]!.body).toEqual({ body: withNotes });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("strips Follow-up notes from a follow-up summary before posting", async () => {
    const withNotes = decorateBody("No must-fix issues found.\n\n**Follow-up notes**\n- `a.ts:1`: naming suggestion.", "summary", fields);
    const clean = decorateBody("No must-fix issues found.", "summary", fields);
    const { harness } = await finishFollowUp("b".repeat(40), withNotes);
    try {
      expect(posted()).toEqual([{
        endpoint: "repos/acme/widgets/issues/42/comments",
        body: { body: clean },
      }]);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("skips posting a notes-only follow-up summary beside line findings", async () => {
    const withNotes = decorateBody(`${INLINE}\n\n${RETRY_FINDING}\n\n**Follow-up notes**\n- \`a.ts:1\`: naming suggestion.`, "summary", fields);
    const { harness } = await finishFollowUp("b".repeat(40), withNotes);
    try {
      expect(posted()).toEqual([]);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("amends a self-posted follow-up summary to strip Follow-up notes", async () => {
    const withNotes = decorateBody(`${offDiff(ACCESS)}\n\n**Follow-up notes**\n- \`a.ts:1\`: nit.`, "summary", fields);
    const stripped = decorateBody(offDiff(ACCESS), "summary", fields);
    issueComments.push({
      id: 11,
      body: withNotes,
      html_url: "https://github.com/acme/widgets/pull/42#issuecomment-11",
      user: { login: "slopcop-bot" },
      created_at: new Date(2_000).toISOString(),
    });
    const { harness } = await finishFollowUp("b".repeat(40), withNotes);
    try {
      expect(writes.filter(write => !write.endpoint.includes("check-runs"))).toEqual([{
        endpoint: "repos/acme/widgets/issues/comments/11",
        body: { body: stripped },
      }]);
      expect(methods.filter(method => !method.includes("check-runs"))).toContain(
        "PATCH repos/acme/widgets/issues/comments/11",
      );
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});
