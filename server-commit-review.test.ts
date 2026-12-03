import { afterEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { commitMarker, createCommitReviewStore } from "./lib/commit-review";

vi.mock("node:child_process", () => ({ execFile: vi.fn(), spawn: vi.fn() }));

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const BRANCH = `land-review/${HEAD}-1`;
const THREAD = "thr_commit";
const FILES = ["src/a.ts", "src/b.ts"];

/** GitHub as SlopCop's gh sees it; records every argv so tests can prove nothing was written. */
function stubGithub(options: { tip?: string; mergeBase?: string } = {}): string[][] {
  const calls: string[][] = [];
  vi.mocked(execFile).mockImplementation(((
    _file: string,
    args: string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    calls.push(args);
    const endpoint = args[3] ?? "";
    let response = "[]";
    if (args.includes("user")) response = "test-user";
    else if (endpoint.includes("/git/ref/heads/")) {
      response = JSON.stringify({ ref: `refs/heads/${BRANCH}`, object: { sha: options.tip ?? HEAD, type: "commit" } });
    } else if (endpoint.includes("/compare/")) {
      const mergeBase = options.mergeBase ?? BASE;
      response = JSON.stringify({
        status: mergeBase === BASE ? "ahead" : "diverged",
        ahead_by: 2,
        base_commit: { sha: BASE },
        merge_base_commit: { sha: mergeBase },
        files: FILES.map(filename => ({ filename, status: "modified" })),
      });
    }
    callback(null, response, "");
    return undefined as never;
  }) as unknown as typeof execFile);
  return calls;
}

function verdict(
  id: string,
  word: "pass" | "findings",
  files = FILES,
  follow?: { prior: string; tree: string; earlier: string[]; head?: string; base?: string },
): string {
  return [
    `SlopCop commit verdict: ${word}`,
    "",
    ...(follow === undefined ? [] : ["## Earlier findings", "", ...follow.earlier, ""]),
    "## Must-fix findings",
    "",
    word === "pass" || follow !== undefined ? "None." : "- `src/a.ts:4` — **Charge once.** The retry charges twice.",
    "",
    "## Reviewed files",
    "",
    ...files.map(path => `- ${path}`),
    "",
    commitMarker({
      id, headSha: follow?.head ?? HEAD, baseSha: follow?.base ?? BASE,
      priorReviewId: follow?.prior ?? null, interdiffTree: follow?.tree ?? null,
    }, word),
  ].join("\n");
}

async function setup(options: { tip?: string; mergeBase?: string; interdiff?: () => unknown } = {}) {
  vi.useFakeTimers();
  const gh = stubGithub(options);
  const host = createFakePluginHost({
    settings: { pollSeconds: 15 },
    experimental_callHostRpc: () => {
      if (options.interdiff === undefined) throw new Error("no host RPC expected");
      return options.interdiff();
    },
  });
  const { harness } = host;
  harness.inspection.sdk.stub("threads.queue.list", () => []);
  harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
  harness.inspection.sdk.stub("threads.stop", () => ({ ok: true }));
  // The first review thread is THREAD; later ones are numbered.
  let spawned = 0;
  let latestThread = THREAD;
  harness.inspection.sdk.stub("threads.spawn", () => {
    latestThread = spawned++ === 0 ? THREAD : `${THREAD}_${spawned}`;
    return makeThreadResponse({ id: latestThread, status: "starting", providerId: "codex" });
  });
  harness.inspection.sdk.stub("threads.get", ({ threadId }) =>
    makeThreadResponse({ id: threadId, status: "idle", providerId: "codex" }));
  harness.inspection.sdk.stub("threads.events.list", () => []);
  harness.inspection.sdk.stub("projects.get", () => ({
    id: "project", sources: [{ hostId: "host_a", path: "/src/widgets", isDefault: true }],
  }) as never);
  await plugin(host.bb);
  const service = harness.behavior.runService("watcher");
  await vi.advanceTimersByTimeAsync(0);
  await harness.behavior.callRpc("saveRule", { id: null, rule: {
    name: "pr-review", repo: "acme/widgets", triggers: ["manual"], prompt: "Flag money bugs.",
    request: { projectId: "project", providerId: "codex", model: "gpt-test",
      environment: { type: "host", hostId: "host_a", workspace: { type: "project-checkout" } } },
  } });
  const cli = async (...argv: string[]) => harness.behavior.runCli(["commit-review", ...argv]);
  const start = async (key = "feature-x") => {
    const result = await cli("start", "pr-review", "--head", HEAD, "--base", BASE, "--branch", BRANCH, "--change-key", key, "--json");
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout ?? "") as { id: string; status: string; mode: string };
  };
  const show = async (id: string) => JSON.parse((await cli("show", id, "--json")).stdout ?? "") as Record<string, unknown>;
  const idle = async (text: string | null) => {
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: latestThread, status: "idle", providerId: "codex" }),
      lastAssistantText: text,
    });
    await vi.advanceTimersByTimeAsync(0);
  };
  const stop = async () => {
    service.controller.abort();
    await service.done;
    await harness.lifecycle.dispose();
  };
  return { ...host, gh, cli, start, show, idle, stop };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("commit reviews", () => {
  it("reviews the pinned head and records a pass bound to run, head and base without writing to GitHub", async () => {
    const t = await setup();
    try {
      const started = await t.start();
      expect(started).toMatchObject({
        status: "running", mode: "full", changeKey: "feature-x", priorReviewId: null, scopeNote: null,
        headSha: HEAD, baseSha: BASE, threadId: THREAD, filesChanged: 2,
      });
      const spawn = t.harness.inspection.sdk.callsTo("threads.spawn")[0]![0] as {
        prompt: string;
        environment: unknown;
        model: string;
        executionInputSources: Record<string, string>;
      };
      expect(spawn.environment).toEqual({
        type: "provider",
        environmentProviderId: "git-worktree",
        inputs: { branch: { kind: "named", name: `origin/${BRANCH}` } },
        machine: { type: "existing", hostId: "host_a" },
      });
      expect(spawn.prompt).toContain("Flag money bugs.");
      expect(spawn.prompt).toContain(commitMarker({ id: started.id, headSha: HEAD, baseSha: BASE }, "pass"));
      expect(spawn.executionInputSources).toMatchObject({ providerId: "explicit", model: "explicit" });

      expect(await t.show(started.id)).toMatchObject({ status: "running", verdict: null });
      await t.idle(verdict(started.id, "pass"));

      expect(await t.show(started.id)).toMatchObject({
        status: "pass", verdict: "pass", headSha: HEAD, baseSha: BASE, detail: null, findings: [], openMustFix: [],
        provider: "codex", model: "gpt-test", modelSource: "requested",
      });
      expect(t.harness.inspection.sdk.callsTo("threads.archive")).toEqual([[{ threadId: THREAD }]]);
      // Only reads: the ref, the comparison, and the watcher's own polling.
      expect(t.gh.filter(args => args.includes("--method") && args[args.indexOf("--method") + 1] !== "GET")).toEqual([]);
      expect(t.gh.some(args => args.some(arg => arg.includes("/check-runs")))).toBe(false);
      expect(JSON.parse((await t.harness.behavior.runCli(["runs", "--json"])).stdout ?? "")).toEqual([]);
    } finally {
      await t.stop();
    }
  });

  it("records must-fix findings, and the fallback model BB recorded", async () => {
    const t = await setup();
    t.harness.inspection.sdk.stub("threads.events.list", () => [
      { type: "provider/modelFallback", data: { fallbackModel: "gpt-smaller" } },
    ] as never);
    try {
      const { id } = await t.start();
      await t.idle(verdict(id, "findings"));
      expect(await t.show(id)).toMatchObject({
        status: "findings", verdict: "findings", model: "gpt-smaller", modelSource: "fallback",
        openMustFix: [`${id}.F1`],
        findings: [{ id: `${id}.F1`, severity: "must-fix", state: "open", path: "src/a.ts:4", title: "Charge once", raisedIn: id }],
      });
      expect((await t.show(id)).body).toContain("Charge once.");
    } finally {
      await t.stop();
    }
  });

  it("does not name a model when the thread ran on another provider", async () => {
    const t = await setup();
    t.harness.inspection.sdk.stub("threads.get", ({ threadId }) =>
      makeThreadResponse({ id: threadId, status: "idle", providerId: "claude-code" }));
    try {
      const { id } = await t.start();
      await t.idle(verdict(id, "pass"));
      expect(await t.show(id)).toMatchObject({ status: "pass", provider: "claude-code", model: null, modelSource: null });
    } finally {
      await t.stop();
    }
  });

  it("is incomplete when the review did not list every changed path", async () => {
    const t = await setup();
    try {
      const { id } = await t.start();
      await t.idle(verdict(id, "pass", ["src/a.ts"]));
      expect(await t.show(id)).toMatchObject({
        status: "incomplete", verdict: null,
        detail: "the review did not cover 1 of 2 changed paths: src/b.ts",
      });
    } finally {
      await t.stop();
    }
  });

  it("is incomplete when the thread fails", async () => {
    const t = await setup();
    try {
      const { id } = await t.start();
      await t.harness.behavior.emitThreadEvent("thread.failed", {
        thread: makeThreadResponse({ id: THREAD, status: "error" }),
        error: "provider rejected the model",
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(await t.show(id)).toMatchObject({ status: "incomplete", detail: "provider rejected the model" });
    } finally {
      await t.stop();
    }
  });

  it("is incomplete when the thread is archived mid-review", async () => {
    const t = await setup();
    try {
      const { id } = await t.start();
      await t.harness.behavior.emitThreadEvent("thread.archived", {
        thread: makeThreadResponse({ id: THREAD, status: "running" }),
      } as never);
      await vi.advanceTimersByTimeAsync(0);
      expect(await t.show(id)).toMatchObject({ status: "incomplete", verdict: null });
    } finally {
      await t.stop();
    }
  });

  it("keeps a cancel when the reviewer's pass arrives afterward", async () => {
    const t = await setup();
    try {
      const { id } = await t.start();
      const cancelled = await t.cli("cancel", id, "--json");
      expect(cancelled.exitCode).toBe(0);
      expect(JSON.parse(cancelled.stdout ?? "")).toMatchObject({ status: "incomplete", detail: "cancelled by caller" });
      expect(t.harness.inspection.sdk.callsTo("threads.stop")).toEqual([[{ threadId: THREAD }]]);
      await t.idle(verdict(id, "pass"));
      expect(await t.show(id)).toMatchObject({ status: "incomplete", verdict: null });
      expect((await t.cli("cancel", id)).exitCode).toBe(1);
    } finally {
      await t.stop();
    }
  });

  it("keeps a cancel that lands while the reviewer's pass is still being recorded", async () => {
    const t = await setup();
    let release!: () => void;
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    let reads = 0;
    t.harness.inspection.sdk.stub("threads.get", async ({ threadId }) => {
      if (reads++ === 0) await held;
      return makeThreadResponse({ id: threadId, status: "idle", providerId: "codex" });
    });
    try {
      const { id } = await t.start();
      const passing = t.idle(verdict(id, "pass"));
      expect(JSON.parse((await t.cli("cancel", id, "--json")).stdout ?? "")).toMatchObject({ status: "incomplete" });
      release();
      await passing;
      await vi.advanceTimersByTimeAsync(0);
      expect(await t.show(id)).toMatchObject({ status: "incomplete", verdict: null, detail: "cancelled by caller" });
    } finally {
      await t.stop();
    }
  });

  it("records a verdict announced before spawn returned the thread", async () => {
    const t = await setup();
    let reviewId = "";
    t.harness.inspection.sdk.stub("threads.spawn", async (input: { title: string }) => {
      reviewId = /\[(commit_[^\]]+)\]/.exec(input.title)![1]!;
      await t.harness.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id: THREAD, status: "idle" }),
        lastAssistantText: verdict(reviewId, "pass"),
      });
      return makeThreadResponse({ id: THREAD, status: "idle", providerId: "codex" });
    });
    try {
      const started = await t.start();
      expect(started.id).toBe(reviewId);
      expect(await t.show(started.id)).toMatchObject({ status: "pass" });
    } finally {
      await t.stop();
    }
  });

  it("refuses a branch that does not point at head, before any thread starts", async () => {
    const t = await setup({ tip: "c".repeat(40) });
    try {
      const result = await t.cli("start", "pr-review", "--head", HEAD, "--base", BASE, "--branch", BRANCH, "--change-key", "feature-x");
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("not head");
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
      expect(JSON.parse((await t.cli("list", "--json")).stdout ?? "")).toEqual([]);
    } finally {
      await t.stop();
    }
  });

  it("refuses a base that is not an ancestor of head", async () => {
    const t = await setup({ mergeBase: "c".repeat(40) });
    try {
      const result = await t.cli("start", "pr-review", "--head", HEAD, "--base", BASE, "--branch", BRANCH, "--change-key", "feature-x");
      expect(result).toMatchObject({ exitCode: 1 });
      expect(result.stderr).toContain("not an ancestor");
    } finally {
      await t.stop();
    }
  });

  it.each([
    [["--head", "abc", "--base", BASE, "--branch", BRANCH, "--change-key", "k"], "--head must be a full"],
    [["--head", HEAD, "--base", BASE.toUpperCase(), "--branch", BRANCH, "--change-key", "k"], "--base must be a full"],
    [["--head", HEAD, "--base", BASE, "--change-key", "k"], "--branch is required"],
    [["--head", HEAD, "--base", BASE, "--branch", BRANCH], "--change-key is required"],
    [["--head", HEAD, "--base", BASE, "--branch", BRANCH, "--change-key", "k", "--patch-id", "xyz"], "--patch-id must be"],
  ])("refuses malformed arguments %#", async (args, message) => {
    const t = await setup();
    try {
      const result = await t.cli("start", "pr-review", ...args);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(message);
    } finally {
      await t.stop();
    }
  });

  it("records incomplete when the thread cannot start", async () => {
    const t = await setup();
    t.harness.inspection.sdk.stub("threads.spawn", () => {
      throw new Error("no such project");
    });
    try {
      const result = await t.cli("start", "pr-review", "--head", HEAD, "--base", BASE, "--branch", BRANCH, "--change-key", "feature-x");
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("the review did not start: no such project");
      const [review] = JSON.parse((await t.cli("list", "--json")).stdout ?? "") as { status: string }[];
      expect(review).toMatchObject({ status: "incomplete", verdict: null });
    } finally {
      await t.stop();
    }
  });

  it("waits up to --wait seconds for a verdict", async () => {
    const t = await setup();
    try {
      const { id } = await t.start();
      const waiting = t.cli("show", id, "--wait", "60", "--json");
      await vi.advanceTimersByTimeAsync(3_000);
      await t.idle(verdict(id, "pass"));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(JSON.parse((await waiting).stdout ?? "")).toMatchObject({ status: "pass" });

      expect((await t.cli("show", id, "--wait", "121")).exitCode).toBe(1);
    } finally {
      await t.stop();
    }
  });

  it("returns running when --wait ends first", async () => {
    const t = await setup();
    try {
      const { id } = await t.start();
      const waiting = t.cli("show", id, "--wait", "2", "--json");
      await vi.advanceTimersByTimeAsync(2_500);
      expect(JSON.parse((await waiting).stdout ?? "")).toMatchObject({ status: "running", verdict: null });
    } finally {
      await t.stop();
    }
  });
});


describe("later candidates for the same change", () => {
  const TREE = "d".repeat(40);

  async function firstFindings(t: Awaited<ReturnType<typeof setup>>) {
    const first = await t.start();
    await t.idle(verdict(first.id, "findings"));
    return first.id;
  }

  it("carries the verdict and open findings onto a pure rebase without a thread", async () => {
    let calls = 0;
    const t = await setup({ interdiff: () => {
      calls += 1;
      return { kind: "unchanged", tree: TREE };
    } });
    try {
      const priorId = await firstFindings(t);
      const carried = await t.start();
      expect(carried).toMatchObject({
        mode: "carried", status: "findings", verdict: "findings", priorReviewId: priorId,
        openMustFix: [`${priorId}.F1`], provider: "codex", model: "gpt-test", threadId: null,
      });
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
      expect(calls).toBe(1);
      expect(t.harness.inspection.experimental_hostRpcCalls[0]).toMatchObject({
        method: "commitInterdiff", hostId: "host_a",
        input: { repo: "acme/widgets", sourcePath: "/src/widgets", priorHead: HEAD, priorBase: BASE, base: BASE, head: HEAD, maxLines: 200 },
      });
    } finally {
      await t.stop();
    }
  });

  it("follows up on a small fix: settles the earlier findings and reviews only the fix", async () => {
    const t = await setup({ interdiff: () => ({ kind: "fix", tree: TREE, files: ["src/a.ts"], lines: 12 }) });
    try {
      const priorId = await firstFindings(t);
      const follow = await t.start();
      expect(follow).toMatchObject({ mode: "follow-up", status: "running", priorReviewId: priorId, filesChanged: 1 });
      const prompt = (t.harness.inspection.sdk.callsTo("threads.spawn")[1]![0] as { prompt: string }).prompt;
      expect(prompt).toContain(`- ${priorId}.F1 — \`src/a.ts:4\` — **Charge once.**`);
      expect(prompt).toContain(`merge-tree --write-tree --no-messages --merge-base ${BASE} ${BASE} ${HEAD}`);
      expect(prompt).toContain("Previous verified head: " + HEAD);
      expect(prompt).toContain(`prior=${priorId} tree=${TREE}`);

      await t.idle(verdict(follow.id, "pass", ["src/a.ts"], { prior: priorId, tree: TREE, earlier: [`- ${priorId}.F1 — resolved — charges once`] }));
      expect(await t.show(follow.id)).toMatchObject({
        status: "pass", openMustFix: [],
        findings: [{ id: `${priorId}.F1`, state: "resolved", raisedIn: priorId }],
      });
    } finally {
      await t.stop();
    }
  });

  it("keeps an earlier finding open under its ID until a follow-up resolves it", async () => {
    const t = await setup({ interdiff: () => ({ kind: "fix", tree: TREE, files: ["src/a.ts"], lines: 3 }) });
    try {
      const priorId = await firstFindings(t);
      const second = await t.start();
      await t.idle(verdict(second.id, "findings", ["src/a.ts"], { prior: priorId, tree: TREE, earlier: [`- ${priorId}.F1 — open — still twice`] }));
      expect(await t.show(second.id)).toMatchObject({ status: "findings", openMustFix: [`${priorId}.F1`] });
      const third = await t.start();
      expect(third).toMatchObject({ mode: "follow-up", priorReviewId: second.id });
      const prompt = (t.harness.inspection.sdk.callsTo("threads.spawn")[2]![0] as { prompt: string }).prompt;
      expect(prompt).toContain(`- ${priorId}.F1 —`);
    } finally {
      await t.stop();
    }
  });

  it("is incomplete when a follow-up leaves an earlier finding unsettled", async () => {
    const t = await setup({ interdiff: () => ({ kind: "fix", tree: TREE, files: ["src/a.ts"], lines: 3 }) });
    try {
      const priorId = await firstFindings(t);
      const follow = await t.start();
      await t.idle(verdict(follow.id, "pass", ["src/a.ts"], { prior: priorId, tree: TREE, earlier: ["None."] }));
      expect(await t.show(follow.id)).toMatchObject({ status: "incomplete", detail: expect.stringContaining("not settled") });
    } finally {
      await t.stop();
    }
  });

  it.each([
    [{ kind: "full", reason: "large_fix", detail: "the fix changes 450 lines, more than 200" }, "large_fix: the fix changes 450 lines, more than 200"],
    [{ kind: "full", reason: "base_conflict", detail: "conflicts" }, "base_conflict: conflicts"],
  ])("reviews in full when the comparison says so (%#)", async (result, note) => {
    const t = await setup({ interdiff: () => result });
    try {
      await firstFindings(t);
      expect(await t.start()).toMatchObject({ mode: "full", priorReviewId: null, scopeNote: note, filesChanged: 2 });
    } finally {
      await t.stop();
    }
  });

  it("reviews in full when the review machine cannot compare", async () => {
    const t = await setup({ interdiff: () => {
      throw new Error("host offline");
    } });
    try {
      await firstFindings(t);
      const full = await t.start();
      expect(full).toMatchObject({ mode: "full", scopeNote: expect.stringContaining("host offline") });
    } finally {
      await t.stop();
    }
  });

  it("compares only with a verdict for the same change key", async () => {
    const t = await setup({ interdiff: () => ({ kind: "unchanged", tree: TREE }) });
    try {
      await firstFindings(t);
      expect(await t.start("other-branch")).toMatchObject({ mode: "full", priorReviewId: null, status: "running" });
      expect(t.harness.inspection.experimental_hostRpcCalls).toHaveLength(0);
    } finally {
      await t.stop();
    }
  });

  it("does not compare with an incomplete review", async () => {
    const t = await setup({ interdiff: () => ({ kind: "unchanged", tree: TREE }) });
    try {
      const first = await t.start();
      await t.idle(null);
      expect(await t.show(first.id)).toMatchObject({ status: "incomplete" });
      expect(await t.start()).toMatchObject({ mode: "full", priorReviewId: null });
    } finally {
      await t.stop();
    }
  });
});

describe("commit review recovery", () => {
  it("finishes a review whose thread ended while the plugin was not loaded", async () => {
    vi.useFakeTimers();
    stubGithub();
    const host = createFakePluginHost({ settings: { pollSeconds: 15 } });
    const { harness } = host;
    harness.inspection.sdk.stub("threads.queue.list", () => []);
    harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
    harness.inspection.sdk.stub("threads.get", ({ threadId }) =>
      makeThreadResponse({ id: threadId, status: threadId === "thr_done" ? "idle" : "running", providerId: "codex" }));
    harness.inspection.sdk.stub("threads.events.list", () => []);
    harness.inspection.sdk.stub("threads.output", () => ({ output: verdict("commit_done", "pass") }));
    const store = createCommitReviewStore(host.bb.storage.database() as never);
    await plugin(host.bb);
    const base = {
      ruleId: "rule_1", ruleName: "pr-review", repo: "acme/widgets", changeKey: "feature-x", patchId: null,
      headSha: HEAD, baseSha: BASE, branch: BRANCH, mode: "full" as const, priorReviewId: null,
      interdiffTree: null, scopeNote: null, files: FILES, status: "running" as const, verdict: null,
      findings: [], body: null, detail: null,
      provider: "codex", model: "gpt-test", modelSource: "requested" as const, startedAt: 1, finishedAt: null,
    };
    store.insert({ ...base, id: "commit_done", threadId: "thr_done" });
    store.insert({ ...base, id: "commit_live", threadId: "thr_live" });
    store.insert({ ...base, id: "commit_unstarted", threadId: null });
    const service = harness.behavior.runService("watcher");
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(store.get("commit_done")).toMatchObject({ status: "pass", provider: "codex", model: "gpt-test" });
      expect(store.get("commit_live")).toMatchObject({ status: "running" });
      expect(store.get("commit_unstarted")).toMatchObject({
        status: "incomplete", detail: "the plugin stopped before the review thread started",
      });
    } finally {
      service.controller.abort();
      await service.done;
      await harness.lifecycle.dispose();
    }
  });
});
