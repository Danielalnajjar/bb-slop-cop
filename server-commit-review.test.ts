import { afterEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { commitMarker, createCommitReviewStore, type CommitReview } from "./lib/commit-review";
import { REFUSAL_ACK } from "./lib/unattended";

vi.mock("node:child_process", () => ({ execFile: vi.fn(), spawn: vi.fn() }));

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const HEAD_2 = "e".repeat(40);
const BASE_2 = "f".repeat(40);
const TREE = "d".repeat(40);
const BRANCH = `land-review/${HEAD}-1`;
const THREAD = "thr_commit";
const FILES = ["src/a.ts", "src/b.ts"];
const PATCH = Buffer.from("diff --git a/src/a.ts b/src/a.ts\n").toString("base64");

/** GitHub as SlopCop's gh sees it; records every argv so tests can prove nothing was written. */
function stubGithub(options: { tip?: string; getTip?: () => string } = {}): string[][] {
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
      response = JSON.stringify({ ref: `refs/heads/${BRANCH}`, object: { sha: options.getTip?.() ?? options.tip ?? HEAD, type: "commit" } });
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
  follow?: { prior?: string; earlier?: string[]; fullRange?: boolean; head?: string; base?: string },
): string {
  return [
    `SlopCop commit verdict: ${word}`,
    "",
    ...(follow?.earlier === undefined ? [] : ["## Earlier findings", "", ...follow.earlier, ""]),
    "## Must-fix findings",
    "",
    word === "pass" || follow?.earlier !== undefined ? "None." : "- `src/a.ts:4` — **Charge once.** The retry charges twice.",
    "",
    "## Reviewed files",
    "",
    ...files.map(path => `- ${path}`),
    "",
    commitMarker({
      id, headSha: follow?.head ?? HEAD, baseSha: follow?.base ?? BASE,
      priorReviewId: follow?.prior ?? null, interdiffTree: follow?.prior === undefined || follow.fullRange ? null : TREE,
    }, word),
  ].join("\n");
}

type Prepare = (input: { prior: unknown }, call: { timeoutMs?: number; hostId: string }) => unknown;
const READY = { kind: "ready", files: FILES, patchBase64: PATCH, follow: null };

async function setup(options: { tip?: string; prepare?: Prepare } = {}) {
  vi.useFakeTimers();
  let currentTip = options.tip ?? HEAD;
  const gh = stubGithub({ ...options, getTip: () => currentTip });
  const prepare = options.prepare ?? (() => READY);
  const host = createFakePluginHost({
    settings: { pollSeconds: 15 },
    experimental_callHostRpc: (call) => {
      if (call.method !== "prepareCommitReview") throw new Error(`unexpected host call ${call.method}`);
      return prepare(call.input as { prior: unknown }, call as never);
    },
  });
  const { harness } = host;
  harness.inspection.sdk.stub("threads.queue.list", () => []);
  harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
  harness.inspection.sdk.stub("threads.stop", () => ({ ok: true }));
  harness.inspection.sdk.stub("threads.send", () => ({ ok: true }));
  harness.inspection.sdk.stub("threads.list", () => []);
  harness.inspection.sdk.stub("threads.experimental_listDescendants", () => ({ threads: [] }));
  harness.inspection.sdk.stub("threads.interactions.list", () => []);
  // The first review thread is THREAD; later ones are numbered.
  let spawned = 0;
  let latestThread = THREAD;
  harness.inspection.sdk.stub("threads.spawn", () => {
    latestThread = spawned++ === 0 ? THREAD : `${THREAD}_${spawned}`;
    startedAt.set(latestThread, Date.now());
    return makeThreadResponse({ id: latestThread, status: "starting", providerId: "codex" });
  });
  harness.inspection.sdk.stub("threads.get", ({ threadId }) =>
    makeThreadResponse({ id: threadId, status: "running", providerId: "codex" }));
  // A thread's first turn starts at once, unless the test names it as stuck.
  const stuck = new Set<string>();
  const startedAt = new Map<string, number>();
  harness.inspection.sdk.stub("threads.events.list", ({ threadId, types }) => {
    if (!types?.includes("turn/started") || stuck.has(threadId)) return [];
    return [{ type: "turn/started", createdAt: startedAt.get(threadId) ?? Date.now() }] as never;
  });
  harness.inspection.sdk.stub("projects.get", () => ({
    id: "project", sources: [
      { hostId: "host_a", path: "/src/widgets", isDefault: true }, { hostId: "host_b", path: "/other/widgets", isDefault: false },
    ],
  }) as never);
  harness.inspection.sdk.stub("hosts.list", () => [{ id: "host_a", name: "box-a" }, { id: "host_b", name: "box-b" }] as never);
  harness.inspection.sdk.stub("providers.catalog", () => ["codex", "claude-code"].map(id => ({
    id, info: { id, capabilities: { permissionModes: ["full", "auto"] }, reasoningLevels: [{ id: "high" }] },
  })) as never);
  harness.inspection.sdk.stub("system.executionOptions", () => ({ models: [], selectedOnlyModels: [] }) as never);
  harness.inspection.sdk.stub("projects.attachments.upload", args => {
    const { clientFile, filename } = args as { clientFile: Uint8Array; filename: string };
    return { type: "localFile", path: filename, name: filename, sizeBytes: clientFile.length, mimeType: "text/plain" } as never;
  });
  await plugin(host.bb);
  const service = harness.behavior.runService("watcher");
  await vi.advanceTimersByTimeAsync(0);
  const ruleInput = (prompt: string) => ({
    name: "pr-review", repo: "acme/widgets", triggers: ["manual"], prompt,
    request: { projectId: "project", providerId: "codex", model: "gpt-test",
      environment: { type: "host", hostId: "host_a", workspace: { type: "project-checkout" } } },
  });
  const saved = await harness.behavior.callRpc("saveRule", { id: null, rule: ruleInput("Flag money bugs.") }) as { rule: { id: string } };
  const editPrompt = (prompt: string) => harness.behavior.callRpc("saveRule", { id: saved.rule.id, rule: ruleInput(prompt) });
  const cli = async (...argv: string[]) => harness.behavior.runCli(["commit-review", ...argv]);
  const startArgs = (key = "feature-x", target: { head?: string; base?: string } = {}) =>
    ["start", "pr-review", "--head", target.head ?? HEAD, "--base", target.base ?? BASE, "--branch", BRANCH, "--change-key", key];
  const start = async (key = "feature-x", target: { head?: string; base?: string } = {}) => {
    if (options.tip === undefined) currentTip = target.head ?? HEAD;
    const result = await cli(...startArgs(key, target), "--json");
    expect(result.stderr ?? "").toBe("");
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout ?? "") as { id: string; status: string; mode: string; threadId: string | null };
  };
  const show = async (id: string) => JSON.parse((await cli("show", id, "--json")).stdout ?? "") as Record<string, unknown>;
  const idle = async (text: string | null, threadId?: string) => {
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: threadId ?? latestThread, status: "idle", providerId: "codex" }),
      lastAssistantText: text,
    });
    await vi.advanceTimersByTimeAsync(0);
  };
  const spawnArgs = (index: number) =>
    harness.inspection.sdk.callsTo("threads.spawn")[index]![0] as {
      prompt?: string;
      input?: [{ type: "text"; text: string }, { name: string }];
      environment: unknown;
      executionInputSources: Record<string, string>;
    };
  const promptOf = (index: number) => {
    const args = spawnArgs(index);
    return args.prompt ?? args.input![0].text;
  };
  const stop = async () => {
    service.controller.abort();
    await service.done;
    await harness.lifecycle.dispose();
  };
  return { ...host, service, gh, cli, startArgs, start, show, idle, spawnArgs, promptOf, stop, editPrompt, stuck, startedAt };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("commit reviews", () => {
  it("reviews the exact head with SlopCop's patch and records a pass bound to run, head and base", async () => {
    let prepared: unknown;
    const t = await setup({ prepare: input => {
      prepared = input;
      return READY;
    } });
    try {
      const started = await t.start();
      expect(started).toMatchObject({
        status: "running", mode: "full", changeKey: "feature-x", priorReviewId: null, scopeNote: null,
        headSha: HEAD, baseSha: BASE, threadId: THREAD, filesChanged: 2, diffDelivery: "attached",
      });
      expect(prepared).toEqual({
        repo: "acme/widgets", sourcePath: "/src/widgets", head: HEAD, base: BASE, prior: null, maxLines: 600, maxFileRatio: 0.4,
      });
      expect(t.harness.inspection.experimental_hostRpcCalls[0]).toMatchObject({ hostId: "host_a" });
      const spawn = t.spawnArgs(0);
      // The worktree starts from the head commit itself, not a branch that can move.
      expect(spawn.environment).toMatchObject({
        environmentProviderId: "git-worktree",
        inputs: { branch: { kind: "named", name: HEAD } },
      });
      expect(spawn).not.toHaveProperty("prompt");
      expect(spawn.input![1]).toMatchObject({ name: `slopcop-${started.id}.patch` });
      const upload = t.harness.inspection.sdk.callsTo("projects.attachments.upload")[0]![0] as { clientFile: Uint8Array };
      expect(Buffer.from(upload.clientFile).toString("base64")).toBe(PATCH);
      const prompt = t.promptOf(0);
      expect(prompt).toContain("Flag money bugs.");
      expect(prompt).toContain(`The attached \`slopcop-${started.id}.patch\` must be readable`);
      expect(prompt).toContain(commitMarker({ id: started.id, headSha: HEAD, baseSha: BASE, priorReviewId: null, interdiffTree: null }, "pass"));
      expect(spawn.executionInputSources).toMatchObject({ providerId: "explicit", model: "explicit" });

      expect(await t.show(started.id)).toMatchObject({ status: "running", verdict: null });
      await t.idle(verdict(started.id, "pass"));

      expect(await t.show(started.id)).toMatchObject({
        status: "pass", verdict: "pass", headSha: HEAD, baseSha: BASE, detail: null, findings: [], openMustFix: [],
        provider: "codex", model: "gpt-test", modelSource: "requested",
      });
      expect(t.harness.inspection.sdk.callsTo("threads.archive")).toEqual([[{ threadId: THREAD }]]);
      // Only reads reach GitHub: no comment, no Check, no review.
      expect(t.gh.filter(args => args.includes("--method") && args[args.indexOf("--method") + 1] !== "GET")).toEqual([]);
      expect(t.gh.some(args => args.some(arg => arg.includes("/check-runs") || arg.includes("/comments")))).toBe(false);
      expect(JSON.parse((await t.harness.behavior.runCli(["runs", "--json"])).stdout ?? "")).toEqual([]);
    } finally {
      await t.stop();
    }
  });

  it("tells the reviewer to read a patch too large to attach from Git", async () => {
    const t = await setup({ prepare: () => ({ ...READY, patchBase64: null }) });
    try {
      const started = await t.start();
      expect(started).toMatchObject({ diffDelivery: "worktree" });
      expect(t.spawnArgs(0).input).toBeUndefined();
      expect(t.promptOf(0)).toContain(`diff --binary --no-renames --no-ext-diff --no-textconv --ignore-submodules=none ${BASE} ${HEAD} --`);
      expect(t.harness.inspection.sdk.callsTo("projects.attachments.upload")).toEqual([]);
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
    } finally {
      await t.stop();
    }
  });

  it("does not name a model when the thread ran on another provider", async () => {
    const t = await setup();
    t.harness.inspection.sdk.stub("threads.get", ({ threadId }) =>
      makeThreadResponse({ id: threadId, status: "running", providerId: "claude-code" }));
    try {
      const { id } = await t.start();
      await t.idle(verdict(id, "pass"));
      expect(await t.show(id)).toMatchObject({ status: "pass", provider: "claude-code", model: null, modelSource: null });
    } finally {
      await t.stop();
    }
  });

  it("records the verdict even when the reviewer metadata cannot be read", async () => {
    const t = await setup();
    try {
      const { id } = await t.start();
      t.harness.inspection.sdk.stub("threads.get", () => {
        throw new Error("BB busy");
      });
      await t.idle(verdict(id, "pass"));
      expect(await t.show(id)).toMatchObject({ status: "pass", provider: null, model: null });
    } finally {
      await t.stop();
    }
  });

  it("is incomplete when the review did not list every changed path, without retrying", async () => {
    const t = await setup();
    try {
      const { id } = await t.start();
      await t.idle(verdict(id, "pass", ["src/a.ts"]));
      expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
      expect(await t.show(id)).toMatchObject({
        status: "incomplete", verdict: null, openMustFix: null,
        detail: "the review did not cover 1 of 2 changed paths: src/b.ts",
      });
    } finally {
      await t.stop();
    }
  });

  it("requests one format repair turn before recording incomplete when formatting stays invalid", async () => {
    const t = await setup();
    try {
      const { id } = await t.start();
      const badBody = `${verdict(id, "pass")}\nTrailing stray line.`;
      await t.idle(badBody);
      expect(await t.show(id)).toMatchObject({ status: "running" });
      expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
      // Duplicate Turn-1 idle replay with the identical body during the grace window is ignored.
      await t.idle(badBody);
      expect(await t.show(id)).toMatchObject({ status: "running" });
      expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
      // Once Turn 2 finishes with still-invalid formatting, the review fails closed as incomplete.
      await t.idle(`${verdict(id, "pass")}\nStill trailing after repair.`);
      expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
      expect(await t.show(id)).toMatchObject({
        status: "incomplete", verdict: null, openMustFix: null,
        detail: "unreadable verdict: the last line is not exactly the marker",
      });
    } finally {
      await t.stop();
    }
  });

  it("ignores a duplicate Turn-1 thread.idle replay after live-idle format repair and recovers on Turn 2", async () => {
    const t = await setup();
    try {
      const { id } = await t.start();
      const staleTurn1 = `${verdict(id, "pass")}\nTrailing note.`;
      await t.idle(staleTurn1);
      expect(await t.show(id)).toMatchObject({ status: "running" });
      expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);

      // Duplicate Turn-1 idle replay during the repair grace window is ignored.
      await t.idle(staleTurn1);
      expect(await t.show(id)).toMatchObject({ status: "running" });
      expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);

      // Turn 2 finishes cleanly with repaired pass.
      await t.idle(verdict(id, "pass"));
      expect(await t.show(id)).toMatchObject({ status: "pass", verdict: "pass" });
    } finally {
      await t.stop();
    }
  });

  it("recovers via one format repair turn, handles fast concurrent idle, and skips repair on input failures", async () => {
    const t = await setup();
    try {
      const first = await t.start();
      t.harness.inspection.sdk.stub("threads.send", async () => {
        // Turn 2 finishes concurrently while Turn 1 is still returning from send.
        await t.harness.behavior.emitThreadEvent("thread.idle", {
          thread: makeThreadResponse({ id: THREAD, status: "idle", providerId: "codex" }),
          lastAssistantText: verdict(first.id, "pass"),
        });
        return { ok: true };
      });
      await t.idle(`${verdict(first.id, "pass").replace("## Notes", "")}\nTrailing note.`);
      expect(await t.show(first.id)).toMatchObject({ status: "pass", verdict: "pass" });
      expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);

      const inputFail = await t.start("k-input", { head: HEAD_2 });
      await t.idle("Review incomplete: HEAD does not match", inputFail.threadId!);
      expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
      expect(await t.show(inputFail.id)).toMatchObject({ status: "incomplete", detail: "review inputs incomplete: HEAD does not match" });
    } finally {
      await t.stop();
    }
  });

  it("holds the sweep during the repair grace window, ignores stale sweep overlap, and blocks findings->pass downgrade", async () => {
    const t = await setup();
    let threadOutput = "";
    let triggerOverlapSweep: (() => Promise<void>) | null = null;
    t.harness.inspection.sdk.stub("threads.get", ({ threadId }) =>
      makeThreadResponse({ id: threadId, status: "idle", providerId: "codex" }));
    t.harness.inspection.sdk.stub("threads.output", () => ({ output: threadOutput }) as never);
    t.harness.inspection.sdk.stub("threads.send", async () => {
      if (triggerOverlapSweep !== null) await triggerOverlapSweep();
      return { ok: true };
    });
    try {
      const { id } = await t.start();
      // Turn 1 had a valid findings verdict + all files covered, failing only on prose inside ## Notes.
      threadOutput = `${verdict(id, "findings").replace("## Reviewed files", "## Notes\n\nProse in notes.\n\n## Reviewed files")}`;
      triggerOverlapSweep = async () => {
        // Simulated sweep overlapping threads.send must NOT enqueue Turn 1 output or end the review.
        await vi.advanceTimersByTimeAsync(15_000);
      };
      await t.idle(threadOutput);
      triggerOverlapSweep = null;
      expect(await t.show(id)).toMatchObject({ status: "running" });
      expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
      // Persisted grace window prevents premature fail while Turn 2 is pending.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await t.show(id)).toMatchObject({ status: "running" });
      // Attempting to downgrade Turn 1's `findings` to `pass` in Turn 2 fails closed.
      await t.idle(verdict(id, "pass"));
      expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
      expect(await t.show(id)).toMatchObject({
        status: "incomplete",
        detail: "format repair cannot downgrade a findings verdict to pass",
      });
    } finally {
      await t.stop();
    }
  });

  it("ignores a late Turn-1 thread.idle arriving while the sweep already claimed format repair", async () => {
    const t = await setup();
    let threadStatus: "idle" | "running" = "idle";
    let threadOutput = "";
    let emitLateIdle: (() => Promise<void>) | null = null;
    t.harness.inspection.sdk.stub("threads.get", ({ threadId }) =>
      makeThreadResponse({ id: threadId, status: threadStatus, providerId: "codex" }));
    t.harness.inspection.sdk.stub("threads.output", () => ({ output: threadOutput }) as never);
    t.harness.inspection.sdk.stub("threads.send", async () => {
      if (emitLateIdle !== null) await emitLateIdle();
      return { ok: true };
    });
    try {
      const { id, threadId } = await t.start();
      const staleTurn1 = `${verdict(id, "pass")}\nTrailing note.`;
      threadOutput = staleTurn1;
      emitLateIdle = async () => {
        // Late Turn-1 idle carrying the exact same stale message arrives while sweep's threads.send is in flight.
        await t.harness.behavior.emitThreadEvent("thread.idle", {
          thread: makeThreadResponse({ id: threadId!, status: "idle", providerId: "codex" }),
          lastAssistantText: staleTurn1,
        });
      };
      // Sweep triggers first and claims format repair.
      await vi.advanceTimersByTimeAsync(15_000);
      emitLateIdle = null;
      expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
      expect(await t.show(id)).toMatchObject({ status: "running" });

      // Turn 2 finishes cleanly with repaired pass.
      threadStatus = "idle";
      threadOutput = verdict(id, "pass");
      await t.idle(threadOutput, threadId!);
      expect(await t.show(id)).toMatchObject({ status: "pass", verdict: "pass" });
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
      expect(await t.show(id)).toMatchObject({ status: "incomplete", detail: expect.stringContaining("provider rejected the model") });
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

  it("finishes a review whose thread was archived before its ID was bound, on the next sweep", async () => {
    const t = await setup();
    t.harness.inspection.sdk.stub("threads.spawn", async () => {
      await t.harness.behavior.emitThreadEvent("thread.archived", {
        thread: makeThreadResponse({ id: THREAD, status: "running" }),
      } as never);
      return makeThreadResponse({ id: THREAD, status: "starting", providerId: "codex" });
    });
    t.harness.inspection.sdk.stub("threads.get", ({ threadId }) =>
      makeThreadResponse({ id: threadId, status: "running", providerId: "codex", archivedAt: 1 }));
    try {
      const { id } = await t.start();
      expect(await t.show(id)).toMatchObject({ status: "running" });
      await vi.advanceTimersByTimeAsync(15_000);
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
      const again = await t.cli("cancel", id);
      expect(again.exitCode).toBe(1);
      expect(again.stderr).toContain("already finished: incomplete");
    } finally {
      await t.stop();
    }
  });

  it("refuses a cancel after a pass was recorded, without changing it", async () => {
    const t = await setup();
    try {
      const { id } = await t.start();
      await t.idle(verdict(id, "pass"));
      const cancelled = await t.cli("cancel", id);
      expect(cancelled.exitCode).toBe(1);
      expect(cancelled.stderr).toContain("already finished: pass");
      expect(await t.show(id)).toMatchObject({ status: "pass" });
      expect(t.harness.inspection.sdk.callsTo("threads.stop")).toEqual([]);
    } finally {
      await t.stop();
    }
  });

  it("stops a thread whose start was cancelled before spawn returned", async () => {
    const t = await setup();
    let releaseSpawn!: () => void;
    const spawnHeld = new Promise<void>(resolve => {
      releaseSpawn = resolve;
    });
    t.harness.inspection.sdk.stub("threads.spawn", async () => {
      await spawnHeld;
      return makeThreadResponse({ id: THREAD, status: "starting", providerId: "codex" });
    });
    try {
      const starting = t.cli(...t.startArgs(), "--json");
      await vi.advanceTimersByTimeAsync(0);
      const [running] = JSON.parse((await t.cli("list", "--json")).stdout ?? "") as { id: string; status: string }[];
      expect(running).toMatchObject({ status: "running" });
      expect((await t.cli("cancel", running!.id)).exitCode).toBe(0);
      releaseSpawn();
      const result = await starting;
      expect(JSON.parse(result.stdout ?? "")).toMatchObject({ status: "incomplete", detail: "cancelled by caller" });
      expect(t.harness.inspection.sdk.callsTo("threads.stop")).toEqual([[{ threadId: THREAD }]]);
      expect(t.harness.inspection.sdk.callsTo("threads.archive")).toEqual([[{ threadId: THREAD }]]);
    } finally {
      await t.stop();
    }
  });

  it("runs one review per change key at a time", async () => {
    const t = await setup();
    try {
      const first = await t.start();
      const second = await t.cli(...t.startArgs());
      expect(second.exitCode).toBe(1);
      expect(second.stderr).toContain(`already running (${first.id})`);
      expect(await t.start("other-key")).toMatchObject({ status: "running" });
      expect((await t.cli("cancel", first.id)).exitCode).toBe(0);
      expect(await t.start()).toMatchObject({ status: "running" });
    } finally {
      await t.stop();
    }
  });

  it("gives preparation longer than the 30-second default host deadline", async () => {
    // The daemon fails a call at its timeoutMs, 30 seconds when none is given;
    // a pre-pack on a loaded review machine takes 15-25 seconds plus fetches.
    const t = await setup({ prepare: (_input, call) => new Promise((resolve, reject) => {
      setTimeout(() => reject(new Error("host plugin call exceeded its deadline")), call.timeoutMs ?? 30_000);
      setTimeout(() => resolve(READY), 45_000);
    }) });
    try {
      const starting = t.cli(...t.startArgs(), "--json");
      await vi.advanceTimersByTimeAsync(45_000);
      const result = await starting;
      expect(result.stderr ?? "").toBe("");
      expect(JSON.parse(result.stdout ?? "")).toMatchObject({ status: "running", mode: "full" });
    } finally {
      await t.stop();
    }
  });

  it("refuses a second start for a change key while the first is still preparing", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    const t = await setup({ prepare: async () => {
      await held;
      return READY;
    } });
    try {
      const first = t.cli(...t.startArgs(), "--json");
      await vi.advanceTimersByTimeAsync(0);
      const second = await t.cli(...t.startArgs());
      expect(second.exitCode).toBe(1);
      expect(second.stderr).toContain("already running;");
      release();
      expect(JSON.parse((await first).stdout ?? "")).toMatchObject({ status: "running" });
    } finally {
      await t.stop();
    }
  });

  it("leaves a start interrupted by shutdown running, for the next load's sweep", async () => {
    const t = await setup();
    t.harness.inspection.sdk.stub("threads.spawn", () => new Promise(() => undefined));
    const starting = t.cli(...t.startArgs(), "--json");
    await vi.advanceTimersByTimeAsync(0);
    const [review] = JSON.parse((await t.cli("list", "--json")).stdout ?? "") as { id: string }[];
    t.service.controller.abort();
    await t.service.done;
    try {
      expect((await starting).exitCode).toBe(1);
      expect(JSON.parse((await t.cli("show", review!.id, "--json")).stdout ?? "")).toMatchObject({ status: "running", threadId: null });
    } finally {
      await t.harness.lifecycle.dispose();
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
      const result = await t.cli(...t.startArgs());
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("not head");
      expect(t.harness.inspection.experimental_hostRpcCalls).toHaveLength(0);
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
      expect(JSON.parse((await t.cli("list", "--json")).stdout ?? "")).toEqual([]);
    } finally {
      await t.stop();
    }
  });

  it("refuses what the review machine refuses, before any thread starts", async () => {
    const t = await setup({ prepare: () => ({ kind: "refused", detail: `base ${BASE} is not an ancestor of head ${HEAD}` }) });
    try {
      const result = await t.cli(...t.startArgs());
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("not an ancestor");
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
      expect(JSON.parse((await t.cli("list", "--json")).stdout ?? "")).toEqual([]);
    } finally {
      await t.stop();
    }
  });

  it("refuses when the review machine cannot be reached", async () => {
    const t = await setup({ prepare: () => {
      throw new Error("host offline");
    } });
    try {
      const result = await t.cli(...t.startArgs());
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("could not prepare the review on host_a: host offline");
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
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
    [["--head", HEAD, "--base", BASE, "--branch", "--change-key", "k"], "--branch needs a value"],
    [["--head", HEAD, "--base", BASE, "--branch", BRANCH, "--change-key"], "--change-key needs a value"],
  ])("refuses malformed arguments %#", async (args, message) => {
    const t = await setup();
    try {
      const result = await t.cli("start", "pr-review", ...args);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(message);
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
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
      const result = await t.cli(...t.startArgs());
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("the review did not start: no such project");
      const [review] = JSON.parse((await t.cli("list", "--json")).stdout ?? "") as { status: string }[];
      expect(review).toMatchObject({ status: "incomplete", verdict: null });
    } finally {
      await t.stop();
    }
  });

  it("waits up to --wait seconds for a verdict, and refuses a bad --wait", async () => {
    const t = await setup();
    try {
      const { id } = await t.start();
      const waiting = t.cli("show", id, "--wait", "60", "--json");
      await vi.advanceTimersByTimeAsync(3_000);
      await t.idle(verdict(id, "pass"));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(JSON.parse((await waiting).stdout ?? "")).toMatchObject({ status: "pass" });

      expect((await t.cli("show", id, "--wait", "121")).exitCode).toBe(1);
      const bare = await t.cli("show", id, "--json", "--wait");
      expect(bare.exitCode).toBe(1);
      expect(bare.stderr).toContain("--wait needs a value");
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

describe("unattended commit reviews", () => {
  const announceRequest = async (t: Awaited<ReturnType<typeof setup>>) => {
    t.harness.inspection.sdk.stub("threads.interactions.resolve", () => ({ ok: true }) as never);
    await t.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: makeThreadResponse({ id: THREAD, originPluginId: t.bb.pluginId }),
      interaction: { id: "pint_1", threadId: THREAD, status: "pending",
        payload: { kind: "approval", availableDecisions: ["deny"], subject: { kind: "command", command: "git show" } } },
    } as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.harness.inspection.sdk.callsTo("threads.interactions.resolve")).toEqual([
      [{ threadId: THREAD, interactionId: "pint_1", resolution: { decision: "deny" } }],
    ]);
  };

  it.each([
    { name: "without the statement", prefix: "", status: "incomplete" },
    { name: "with the statement", prefix: `${REFUSAL_ACK}\n\n`, status: "pass" },
  ])("refuses a request and holds the pass to it $name", async ({ prefix, status }) => {
    const t = await setup();
    try {
      const { id } = await t.start();
      expect(t.promptOf(0)).toContain("## UNATTENDED RUN");
      await announceRequest(t);
      await t.idle(`${prefix}${verdict(id, "pass")}`);
      expect(await t.show(id)).toMatchObject({
        status, detail: status === "pass" ? null : expect.stringContaining("request(s) were refused"),
      });
    } finally {
      await t.stop();
    }
  });

  it("ends a review at 15 minutes as incomplete and stops its thread", async () => {
    const t = await setup();
    try {
      const { id } = await t.start();
      await vi.advanceTimersByTimeAsync(14 * 60_000 + 45_000);
      expect(await t.show(id)).toMatchObject({ status: "running" });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await t.show(id)).toMatchObject({ status: "incomplete", detail: "the review did not finish within 15 minutes" });
      expect(t.harness.inspection.sdk.callsTo("threads.stop")).toEqual([[{ threadId: THREAD }]]);
      await t.idle(verdict(id, "pass"));
      expect(await t.show(id)).toMatchObject({ status: "incomplete" });
    } finally {
      await t.stop();
    }
  });

  it("gives the verifier only what is left of the finder's 15 minutes", async () => {
    const t = await setup({ prepare: () => ({ ...READY, prepackBase64: PATCH }) });
    try {
      await t.harness.behavior.runCli(["rules", "edit", "pr-review", "--pipeline", "finder-verifier"]);
      const { id } = await t.start();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await t.idle(JSON.stringify({ candidates: [{ file: "src/a.ts", line: 4, title: "Charge once", mechanism: "Retry twice", quote: "charge()" }] }));
      expect(await t.show(id)).toMatchObject({ status: "running", stage: "verifier" });
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 15_000);
      expect(await t.show(id)).toMatchObject({ status: "incomplete", detail: "the review did not finish within 15 minutes" });
      expect(t.harness.inspection.sdk.callsTo("threads.stop")).toContainEqual([{ threadId: `${THREAD}_2` }]);
    } finally {
      await t.stop();
    }
  });

  it("does not start for a rule that reviews any author", async () => {
    const t = await setup();
    try {
      expect((await t.harness.behavior.runCli(["rules", "edit", "pr-review", "--trust", "anyone"])).exitCode).toBe(0);
      const refused = await t.cli(...t.startArgs());
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain("isolated disposable VM");
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
    } finally {
      await t.stop();
    }
  });
});

describe("a second reviewer", () => {
  const FALLBACK_THREAD = `${THREAD}_2`;
  const FINDINGS = JSON.stringify({ candidates: [{ file: "src/a.ts", line: 4, title: "Charge once", mechanism: "Retry twice", quote: "charge()" }] });

  async function setupFallback(options: Parameters<typeof setup>[0] = {}, ...ruleFlags: string[]) {
    const t = await setup(options);
    const edited = await t.harness.behavior.runCli(["rules", "edit", "pr-review", "--fallback", "claude-code opus high box-b", ...ruleFlags]);
    expect(edited.stderr ?? "").toBe("");
    return t;
  }
  const stops = (t: Awaited<ReturnType<typeof setup>>) =>
    t.harness.inspection.sdk.callsTo("threads.stop").map(([input]) => (input as { threadId: string }).threadId);

  it("takes over at once when the first thread never starts, and gives the only verdict", async () => {
    const t = await setupFallback();
    t.stuck.add(THREAD);
    try {
      const { id } = await t.start();
      await vi.advanceTimersByTimeAsync(75_000);
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(stops(t)).toEqual([THREAD]);
      expect(t.spawnArgs(1)).toMatchObject({
        providerId: "claude-code", model: "opus", reasoningLevel: "high",
        environment: { machine: { hostId: "host_b" }, inputs: { branch: { name: HEAD } } },
      });
      expect(t.spawnArgs(1).input).toEqual(t.spawnArgs(0).input);
      // The second machine got the commit before its worktree was made from it.
      expect(t.harness.inspection.experimental_hostRpcCalls.map(call => call.hostId)).toEqual(["host_a", "host_b"]);

      await t.idle(verdict(id, "findings"), THREAD);
      expect(await t.show(id)).toMatchObject({ status: "running", threadId: FALLBACK_THREAD });
      t.harness.inspection.sdk.stub("threads.get", ({ threadId }) =>
        makeThreadResponse({ id: threadId, status: "running", providerId: "claude-code" }));
      await t.idle(verdict(id, "pass"), FALLBACK_THREAD);
      expect(await t.show(id)).toMatchObject({
        status: "pass", provider: "claude-code", model: "opus", detail: null, firstReviewer: "codex gpt-test: never started on box-a",
      });
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(2);
    } finally {
      await t.stop();
    }
  });

  it("names what each reviewer met when the second one gives no verdict either", async () => {
    const t = await setupFallback();
    t.stuck.add(THREAD);
    try {
      const { id } = await t.start();
      await vi.advanceTimersByTimeAsync(105_000);
      await vi.advanceTimersByTimeAsync(14 * 60_000);
      expect(await t.show(id)).toMatchObject({ status: "running" });
      await vi.advanceTimersByTimeAsync(75_000);
      expect(await t.show(id)).toMatchObject({
        status: "incomplete",
        detail: "codex gpt-test: never started on box-a; then claude-code opus: the review did not finish within 15 minutes",
      });
      expect(stops(t)).toEqual([THREAD, FALLBACK_THREAD]);
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(2);
    } finally {
      await t.stop();
    }
  });

  it("counts the 15 minutes from the first turn", async () => {
    const t = await setupFallback();
    t.stuck.add(THREAD);
    try {
      await t.start();
      await vi.advanceTimersByTimeAsync(60_000);
      t.stuck.delete(THREAD);
      t.startedAt.set(THREAD, Date.now());
      await vi.advanceTimersByTimeAsync(14 * 60_000 + 45_000);
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(2);
    } finally {
      await t.stop();
    }
  });

  it("ends a review with one reviewer that never starts after five minutes", async () => {
    const t = await setup();
    t.stuck.add(THREAD);
    try {
      const { id } = await t.start();
      await vi.advanceTimersByTimeAsync(4 * 60_000 + 45_000);
      expect(await t.show(id)).toMatchObject({ status: "running" });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await t.show(id)).toMatchObject({ status: "incomplete", detail: "never started on box-a" });
    } finally {
      await t.stop();
    }
  });

  it.each([
    { end: "fails", emit: (t: Awaited<ReturnType<typeof setup>>) => t.harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: THREAD, status: "error" }), error: "out of usage",
    }), met: "out of usage" },
    { end: "says nothing", emit: (t: Awaited<ReturnType<typeof setup>>) => t.idle(null, THREAD), met: "the review thread finished without a final message" },
  ])("takes over when the first reviewer $end", async ({ emit, met }) => {
    const t = await setupFallback();
    try {
      const { id } = await t.start();
      await emit(t);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await t.show(id)).toMatchObject({ status: "running", threadId: FALLBACK_THREAD, firstReviewer: `codex gpt-test: ${met}` });
      await t.idle(verdict(id, "pass"), FALLBACK_THREAD);
      expect(await t.show(id)).toMatchObject({ status: "pass" });
    } finally {
      await t.stop();
    }
  });

  it("repeats only the verifier when the verifier fails", async () => {
    const t = await setupFallback({ prepare: () => ({ ...READY, prepackBase64: PATCH }) }, "--pipeline", "finder-verifier");
    try {
      const { id } = await t.start();
      await t.idle(FINDINGS);
      await t.idle(null, FALLBACK_THREAD);
      expect(await t.show(id)).toMatchObject({ status: "running", stage: "verifier", threadId: `${THREAD}_3` });
      expect(t.promptOf(2)).toBe(t.promptOf(1));
      expect(t.spawnArgs(2)).toMatchObject({ providerId: "claude-code" });
      await t.idle(verdict(id, "findings"), `${THREAD}_3`);
      expect(await t.show(id)).toMatchObject({ status: "findings" });
    } finally {
      await t.stop();
    }
  });

  it("keeps the second reviewer for the verifier after it took over the finder", async () => {
    const t = await setupFallback({ prepare: () => ({ ...READY, prepackBase64: PATCH }) }, "--pipeline", "finder-verifier");
    t.stuck.add(THREAD);
    try {
      const { id } = await t.start();
      await vi.advanceTimersByTimeAsync(105_000);
      await t.idle(FINDINGS, FALLBACK_THREAD);
      expect(t.spawnArgs(2)).toMatchObject({ providerId: "claude-code", environment: { machine: { hostId: "host_b" } } });
      await t.idle(null, `${THREAD}_3`);
      expect(await t.show(id)).toMatchObject({ status: "incomplete" });
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(3);
    } finally {
      await t.stop();
    }
  });

  it("starts with the second reviewer when the first machine cannot prepare the review", async () => {
    const t = await setupFallback({ prepare: (_input, call) => {
      if (call.hostId === "host_a") throw new Error("host offline");
      return READY;
    } });
    try {
      const { id } = await t.start();
      expect(t.spawnArgs(0)).toMatchObject({ providerId: "claude-code", environment: { machine: { hostId: "host_b" } } });
      await t.idle(null);
      expect(await t.show(id)).toMatchObject({
        status: "incomplete",
        detail: "codex gpt-test: could not prepare the review on host_a: host offline; then claude-code opus: the review thread finished without a final message",
      });
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
    } finally {
      await t.stop();
    }
  });

  it("does not replace a cancelled review", async () => {
    const t = await setupFallback();
    try {
      const { id } = await t.start();
      await t.cli("cancel", id);
      expect(await t.show(id)).toMatchObject({ status: "incomplete", detail: "cancelled by caller", firstReviewer: null });
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
    } finally {
      await t.stop();
    }
  });

  it("launches the second reviewer again when the plugin stopped between the two", async () => {
    const t = await setupFallback();
    try {
      const { id } = await t.start();
      const db = t.bb.storage.database() as unknown as { prepare(sql: string): { run(...args: unknown[]): unknown } };
      db.prepare("UPDATE review_attempts SET attempt = 2, met = 'codex gpt-test: stuck' WHERE review_id = ?").run(id);
      db.prepare("UPDATE commit_reviews SET thread_id = NULL WHERE id = ?").run(id);
      // The replaced thread is still listed under its own title.
      t.harness.inspection.sdk.stub("threads.list", () => [
        makeThreadResponse({ id: THREAD, originPluginId: t.bb.pluginId, title: `SlopCop commit: pr-review [${id}]` }),
      ] as never);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await t.show(id)).toMatchObject({ status: "running", threadId: FALLBACK_THREAD });
      expect(t.spawnArgs(1)).toMatchObject({ providerId: "claude-code", title: expect.stringMatching(/\(fallback\)$/) });
    } finally {
      await t.stop();
    }
  });

  it("stops a first reviewer that a stopped plugin left running beside the second", async () => {
    const t = await setupFallback();
    t.stuck.add(THREAD);
    let next: Awaited<ReturnType<typeof t.harness.lifecycle.reload>> | undefined;
    try {
      const { id } = await t.start();
      await vi.advanceTimersByTimeAsync(105_000);
      const title = (index: number) => (t.spawnArgs(index) as unknown as { title: string }).title;
      const threads = [THREAD, FALLBACK_THREAD].map((threadId, index) =>
        makeThreadResponse({ id: threadId, originPluginId: t.bb.pluginId, title: title(index) }));
      t.service.controller.abort();
      await t.service.done;
      next = await t.harness.lifecycle.reload(plugin);
      const { sdk } = next.harness.inspection;
      sdk.stub("threads.list", () => threads as never);
      sdk.stub("threads.get", ({ threadId }) => makeThreadResponse({ id: threadId, status: "running" }));
      sdk.stub("threads.experimental_listDescendants", () => ({ threads: [] }));
      sdk.stub("threads.stop", () => ({ ok: true }));
      sdk.stub("threads.archive", () => ({ ok: true }));
      const service = next.harness.behavior.runService("watcher");
      await vi.advanceTimersByTimeAsync(0);
      expect(sdk.callsTo("threads.stop")).toEqual([[{ threadId: THREAD }]]);
      expect(createCommitReviewStore(next.bb.storage.database() as never).get(id)).toMatchObject({ status: "running", threadId: FALLBACK_THREAD });
      service.controller.abort();
      await service.done;
    } finally {
      await (next ?? t).harness.lifecycle.dispose();
    }
  });

  it("stops a first thread that BB creates only after the second reviewer took over", async () => {
    const t = await setupFallback();
    let created!: () => void;
    let spawns = 0;
    t.harness.inspection.sdk.stub("threads.spawn", () => ++spawns === 1
      ? new Promise(resolve => { created = () => resolve(makeThreadResponse({ id: THREAD })); }) as never
      : makeThreadResponse({ id: FALLBACK_THREAD }));
    try {
      const starting = t.cli(...t.startArgs(), "--json");
      await vi.advanceTimersByTimeAsync(15 * 60_000 + 30_000);
      expect(spawns).toBe(2);
      created();
      await vi.advanceTimersByTimeAsync(0);
      expect(JSON.parse((await starting).stdout ?? "")).toMatchObject({ status: "running", threadId: FALLBACK_THREAD });
      expect(stops(t)).toEqual([THREAD]);
    } finally {
      await t.stop();
    }
  });

  it("ends a review whose second thread BB never creates", async () => {
    const t = await setupFallback();
    try {
      const { id } = await t.start();
      t.harness.inspection.sdk.stub("threads.spawn", () => new Promise(() => {}) as never);
      await t.idle(null);
      await vi.advanceTimersByTimeAsync(15 * 60_000 + 30_000);
      expect(await t.show(id)).toMatchObject({ status: "incomplete" });
    } finally {
      await t.stop();
    }
  });

  it("is a rule setting that keeps earlier verdicts, survives a panel save, and can be removed", async () => {
    const t = await setup();
    const fallbackOf = async () => (JSON.parse((await t.harness.behavior.runCli(["rules", "--json"])).stdout ?? "") as { fallback: unknown }[])[0]!.fallback;
    try {
      const first = await t.start();
      await t.idle(verdict(first.id, "pass"));
      await t.harness.behavior.runCli(["rules", "edit", "pr-review", "--fallback", "claude-code opus high box-b"]);
      expect(await t.start("feature-y")).toMatchObject({ mode: "carried", status: "pass" });
      await t.editPrompt("Flag money bugs.");
      expect(await fallbackOf()).toEqual({ providerId: "claude-code", model: "opus", reasoningLevel: "high", hostId: "host_b" });
      expect((await t.harness.behavior.runCli(["rules", "edit", "pr-review", "--fallback", "claude-code opus high nowhere"])).exitCode).toBe(1);
      expect((await t.harness.behavior.runCli(["rules", "edit", "pr-review", "--fallback", "claude-code opus wild"])).exitCode).toBe(1);
      await t.harness.behavior.runCli(["rules", "edit", "pr-review", "--fallback", "none"]);
      expect(await fallbackOf()).toBeNull();
    } finally {
      await t.stop();
    }
  });
});

describe("later candidates for the same change", () => {
  async function firstFindings(t: Awaited<ReturnType<typeof setup>>) {
    const first = await t.start();
    await t.idle(verdict(first.id, "findings"));
    return first.id;
  }

  /** Full preparation for a first review; `follow` for any later one. */
  const preparing = (follow: unknown): Prepare => input => input.prior === null ? READY : { ...READY, follow };

  it("carries the verdict and open findings onto a pure rebase without a thread", async () => {
    const t = await setup({ prepare: preparing({ kind: "unchanged", tree: TREE }) });
    try {
      const priorId = await firstFindings(t);
      const carried = await t.start("feature-x", { head: HEAD_2, base: BASE_2 });
      expect(carried).toMatchObject({
        mode: "carried", status: "findings", verdict: "findings", priorReviewId: priorId,
        openMustFix: [`${priorId}.F1`], provider: "codex", model: "gpt-test", threadId: null, diffDelivery: null,
      });
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
      expect(t.harness.inspection.experimental_hostRpcCalls[1]).toMatchObject({
        input: { prior: { head: HEAD, base: BASE } },
      });
    } finally {
      await t.stop();
    }
  });

  it("follows up on a small fix: settles the earlier findings and reviews only the fix", async () => {
    const fixPatch = Buffer.from("fix").toString("base64");
    const t = await setup({ prepare: preparing({ kind: "fix", tree: TREE, files: ["src/a.ts"], lines: 12, patchBase64: fixPatch }) });
    try {
      const priorId = await firstFindings(t);
      const follow = await t.start("feature-x", { head: HEAD_2 });
      expect(follow).toMatchObject({ mode: "follow-up", status: "running", priorReviewId: priorId, filesChanged: 1, diffDelivery: "attached" });
      const upload = t.harness.inspection.sdk.callsTo("projects.attachments.upload")[1]![0] as { clientFile: Uint8Array };
      expect(Buffer.from(upload.clientFile).toString("base64")).toBe(fixPatch);
      const prompt = t.promptOf(1);
      expect(prompt).toContain(`- ${priorId}.F1 — `);
      expect(prompt).toContain(`merge-tree --write-tree --no-messages --merge-base ${BASE} ${BASE} ${HEAD}`);
      expect(prompt).toContain(`Previous verified head: ${HEAD}`);

      await t.idle(verdict(follow.id, "pass", ["src/a.ts"], { prior: priorId, head: HEAD_2, earlier: [`- ${priorId}.F1 — resolved — charges once at \`${HEAD_2}:src/a.ts:1\``] }));
      expect(await t.show(follow.id)).toMatchObject({
        status: "pass", openMustFix: [],
        findings: [{ id: `${priorId}.F1`, state: "resolved", raisedIn: priorId }],
      });
    } finally {
      await t.stop();
    }
  });

  it("carries a finding an earlier round resolved into the next follow-up as closed, not open", async () => {
    const HEAD_3 = "9".repeat(40);
    const t = await setup({ prepare: preparing({ kind: "fix", tree: TREE, files: ["src/a.ts"], lines: 3, patchBase64: null }) });
    try {
      const priorId = await firstFindings(t);
      const second = await t.start("feature-x", { head: HEAD_2 });
      await t.idle(verdict(second.id, "pass", ["src/a.ts"], { prior: priorId, head: HEAD_2, earlier: [`- ${priorId}.F1 — resolved — charges once at \`${HEAD_2}:src/a.ts:1\``] }));
      const secondPrompt = t.promptOf(1);
      expect(secondPrompt).not.toContain("CLOSED EARLIER FINDINGS");
      expect(secondPrompt).toContain("## FOLLOW-UP RULES");
      const third = await t.start("feature-x", { head: HEAD_3 });
      expect(third).toMatchObject({ mode: "follow-up", priorReviewId: second.id });
      const prompt = t.promptOf(2);
      expect(prompt).toContain("## CLOSED EARLIER FINDINGS (DO NOT REOPEN)");
      expect(prompt).toContain(`"id":"${priorId}.F1"`);
      expect(prompt).toContain("Comment once per pattern");
      expect(prompt).not.toContain("    ## Notes");
    } finally {
      await t.stop();
    }
  });

  it("keeps an earlier finding open under its ID until a follow-up resolves it", async () => {
    const HEAD_3 = "9".repeat(40);
    const t = await setup({ prepare: preparing({ kind: "fix", tree: TREE, files: ["src/a.ts"], lines: 3, patchBase64: null }) });
    try {
      const priorId = await firstFindings(t);
      const second = await t.start("feature-x", { head: HEAD_2 });
      await t.idle(verdict(second.id, "findings", ["src/a.ts"], { prior: priorId, head: HEAD_2, earlier: [`- ${priorId}.F1 — open — still twice`] }));
      expect(await t.show(second.id)).toMatchObject({ status: "findings", openMustFix: [`${priorId}.F1`] });
      const third = await t.start("feature-x", { head: HEAD_3 });
      expect(third).toMatchObject({ mode: "follow-up", priorReviewId: second.id, diffDelivery: "worktree" });
      expect(t.promptOf(2)).toContain(`- ${priorId}.F1 — `);
      expect(t.promptOf(2)).toContain(`diff --binary --no-renames --no-ext-diff --no-textconv --ignore-submodules=none ${TREE} ${HEAD_3} --`);
    } finally {
      await t.stop();
    }
  });

  it("is incomplete when a follow-up leaves an earlier finding unsettled", async () => {
    const t = await setup({ prepare: preparing({ kind: "fix", tree: TREE, files: ["src/a.ts"], lines: 3, patchBase64: null }) });
    try {
      const priorId = await firstFindings(t);
      const follow = await t.start("feature-x", { head: HEAD_2 });
      const badBody = verdict(follow.id, "pass", ["src/a.ts"], { prior: priorId, head: HEAD_2, earlier: ["None."] });
      await t.idle(badBody);
      await t.idle(badBody);
      // Nothing settled the earlier finding, and an incomplete review offers no IDs to override.
      expect(await t.show(follow.id)).toMatchObject({ status: "incomplete", verdict: null, openMustFix: null });
    } finally {
      await t.stop();
    }
  });

  it.each([
    [{ kind: "full", reason: "large_fix", detail: "the fix changes 450 non-test lines, more than 200" }, "large_fix: the fix changes 450 non-test lines, more than 200"],
    [{ kind: "full", reason: "base_conflict", detail: "conflicts" }, "base_conflict: conflicts"],
  ])("reviews in full when the comparison says so (%#)", async (follow, note) => {
    const t = await setup({ prepare: preparing(follow) });
    try {
      const priorId = await firstFindings(t);
      const full = await t.start("feature-x", { head: HEAD_2 });
      expect(full).toMatchObject({ mode: "full", priorReviewId: priorId, scopeNote: note, filesChanged: 2, diffDelivery: "attached" });
      const prompt = t.promptOf(1);
      expect(prompt).toContain(`Previous verified head: ${HEAD}`);
      expect(prompt).toContain(`- ${priorId}.F1 — `);
      expect(prompt).not.toContain("merge-tree --write-tree");

      const marker = `<!-- slopcop-commit:run=${full.id} head=${HEAD_2} base=${BASE} prior=${priorId} verdict=findings -->`;
      expect(prompt).toContain(marker);
      await t.idle(verdict(full.id, "findings", FILES, {
        prior: priorId, head: HEAD_2, earlier: [`- ${priorId}.F1 — open — still twice`], fullRange: true,
      }));
      expect(await t.show(full.id)).toMatchObject({
        mode: "full", status: "findings", priorReviewId: priorId, openMustFix: [`${priorId}.F1`],
      });
    } finally {
      await t.stop();
    }
  });

  it("carries the earliest review body unchanged through repeated carries", async () => {
    const HEAD_3 = "9".repeat(40);
    const BASE_3 = "8".repeat(40);
    const t = await setup({ prepare: preparing({ kind: "unchanged", tree: TREE }) });
    try {
      const priorId = await firstFindings(t);
      const original = (await t.show(priorId)).body;
      const first = await t.start("feature-x", { head: HEAD_2, base: BASE_2 });
      const second = await t.start("feature-x", { head: HEAD_3, base: BASE_3 });
      expect(await t.show(second.id)).toMatchObject({
        mode: "carried", priorReviewId: first.id, body: original,
        scopeNote: `carried from ${first.id}: the same change on base ${BASE_3}`,
      });
    } finally {
      await t.stop();
    }
  });

  it("reviews in full after the rule's prompt changed and warns about reset priors", async () => {
    const t = await setup({ prepare: preparing({ kind: "unchanged", tree: TREE }) });
    try {
      await firstFindings(t);
      const cliEdit = await t.harness.behavior.runCli(["rules", "edit", "pr-review", "--prompt", "Flag money and auth bugs."]);
      expect(cliEdit.exitCode).toBe(0);
      expect(cliEdit.stdout).toContain("resetting 1 active branch prior(s)");
      expect(await t.start()).toMatchObject({ mode: "full", priorReviewId: null, status: "running" });
      expect(t.harness.inspection.experimental_hostRpcCalls[1]).toMatchObject({ input: { prior: null } });
    } finally {
      await t.stop();
    }
  });

  it("compares only with a verdict for the same change key when SHAs differ, but carries exact SHAs when no open prior findings remain", async () => {
    const t = await setup({ prepare: preparing({ kind: "unchanged", tree: TREE }) });
    try {
      const priorId = await firstFindings(t);
      // Exact same (baseSha, headSha) under a renamed or trial branch carries immediately without preparing.
      const exactCarry = await t.start("v3-trial-branch");
      expect(exactCarry).toMatchObject({
        mode: "carried", status: "findings", verdict: "findings", priorReviewId: priorId,
        openMustFix: [`${priorId}.F1`], threadId: null, diffDelivery: null,
        scopeNote: `carried from ${priorId}: exact match on base ${BASE} and head ${HEAD} (feature-x)`,
      });
      expect(t.harness.inspection.experimental_hostRpcCalls).toHaveLength(1);
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);

      // Cross-key attack: `other-branch` fresh-passes H2 while `feature-x` still has F1 open;
      // submitting H2 on `feature-x` must NOT carry `other-branch`'s pass and must run with prior F1.
      const otherFull = await t.start("other-branch", { head: HEAD_2 });
      expect(otherFull).toMatchObject({ mode: "full", priorReviewId: null, status: "running" });
      expect(t.harness.inspection.experimental_hostRpcCalls[1]).toMatchObject({ input: { prior: null } });
      await t.idle(verdict(otherFull.id, "pass", FILES, { head: HEAD_2 }), otherFull.threadId!);
      const blockedByOpen = await t.start("feature-x", { head: HEAD_2 });
      expect(blockedByOpen).toMatchObject({ mode: "carried", status: "findings", priorReviewId: priorId });
      expect(t.harness.inspection.experimental_hostRpcCalls).toHaveLength(3);

      // Same-key rollback attack: pass on HEAD_3 -> findings on HEAD_2 -> roll back to HEAD_3:
      const tRollback = await setup();
      try {
        const cleanStart = await tRollback.start("rb-key", { base: BASE_2, head: HEAD });
        await tRollback.idle(verdict(cleanStart.id, "pass", FILES, { base: BASE_2, head: HEAD }), cleanStart.threadId!);
        await vi.advanceTimersByTimeAsync(10);
        const rbFindings = await tRollback.start("rb-key", { base: BASE_2, head: HEAD_2 });
        await tRollback.idle(
          verdict(rbFindings.id, "findings", FILES, { prior: cleanStart.id, earlier: ["None."], base: BASE_2, head: HEAD_2, fullRange: true })
            .replace("## Must-fix findings\n\nNone.", "## Must-fix findings\n\n- `src/a.ts:1` — **Rollback bug.** Still broken."),
          rbFindings.threadId!,
        );
        expect(await tRollback.show(rbFindings.id)).toMatchObject({ status: "findings" });
        await vi.advanceTimersByTimeAsync(10);
        const rolledBack = await tRollback.start("rb-key", { base: BASE_2, head: HEAD });
        // Must NOT blindly carry `cleanStart`'s pass over `rbFindings`'s open must-fix!
        expect(rolledBack).toMatchObject({ mode: "full", status: "running", priorReviewId: rbFindings.id });
      } finally {
        await tRollback.stop();
      }
    } finally {
      await t.stop();
    }
  });

  it("records conflict-scoped follow-up metadata and prompt details", async () => {
    const t = await setup({
      prepare: preparing({
        kind: "fix", tree: TREE, files: ["src/a.ts"], conflictedFiles: ["src/a.ts"],
        revertedConflictedFiles: ["src/a.ts"], lines: 0, patchBase64: null,
      }),
    });
    try {
      const priorId = await firstFindings(t);
      const follow = await t.start("feature-x", { head: HEAD_2, base: BASE_2 });
      expect(follow).toMatchObject({
        mode: "follow-up", status: "running", priorReviewId: priorId, filesChanged: 1,
        diffDelivery: "worktree",
        scopeNote: "conflict_scoped: 1 conflicted + 0 fix file(s) of 2 branch files",
      });
      const prompt = t.promptOf(1);
      expect(prompt).toContain("conflict-scoped incremental");
      expect(prompt).toContain("Conflicted reverted to");
      expect(prompt).toContain(`All conflicted path(s) now match \`${BASE_2}\` verbatim`);
    } finally {
      await t.stop();
    }
  });

  it("does not compare with an incomplete review", async () => {
    const t = await setup({ prepare: preparing({ kind: "unchanged", tree: TREE }) });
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

describe("commit review sweep", () => {
  function row(overrides: Partial<CommitReview>): CommitReview {
    return {
      id: "commit_x", ruleId: "rule_1", ruleName: "pr-review", repo: "acme/widgets", changeKey: "feature-x", policy: "p",
      patchId: null, headSha: HEAD, baseSha: BASE, branch: BRANCH, mode: "full", priorReviewId: null,
      interdiffTree: null, scopeNote: null, files: FILES, diffDelivery: "attached", status: "running",
      verdict: null, findings: [], body: null, detail: null, threadId: null, provider: "codex",
      model: "gpt-test", modelSource: "requested", repairAttempted: false, repairMinVerdict: null, repairRequestedAt: null, startedAt: Date.now(), finishedAt: null,
      ...overrides,
    };
  }

  /** gh is not logged in, so only the sweep can finish anything. */
  function ghLoggedOut() {
    vi.mocked(execFile).mockImplementation(((_f: string, _a: string[], _o: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      callback(new Error("gh is not logged in"), "", "");
      return undefined as never;
    }) as unknown as typeof execFile);
  }

  it("finishes reviews whose threads ended unannounced, without GitHub", async () => {
    vi.useFakeTimers();
    ghLoggedOut();
    const host = createFakePluginHost({ settings: { pollSeconds: 15 } });
    const { harness } = host;
    harness.inspection.sdk.stub("threads.queue.list", () => []);
    harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
    harness.inspection.sdk.stub("threads.stop", () => ({ ok: true }));
    harness.inspection.sdk.stub("threads.events.list", () => []);
    harness.inspection.sdk.stub("threads.list", () => [
      makeThreadResponse({ id: "thr_found", originPluginId: host.bb.pluginId, title: "SlopCop commit: pr-review — aaaaaaaaaaaa [commit_unbound]" }),
    ] as never);
    let flakyReads = 0;
    const outputs: Record<string, string> = { thr_done: "commit_done", thr_found: "commit_unbound", thr_flaky: "commit_flaky" };
    harness.inspection.sdk.stub("threads.output", ({ threadId }) => ({ output: verdict(outputs[threadId]!, "pass") }) as never);
    harness.inspection.sdk.stub("threads.get", ({ threadId }) => {
      if (threadId === "thr_flaky" && flakyReads++ === 0) throw new Error("BB busy");
      return makeThreadResponse({
        id: threadId, providerId: "codex",
        status: threadId === "thr_live" ? "running" : "idle",
        ...(threadId === "thr_queued" ? { queuedMessageCount: 1 } : {}),
      });
    });
    const store = createCommitReviewStore(host.bb.storage.database() as never);
    await plugin(host.bb);
    store.insert(row({ id: "commit_done", threadId: "thr_done" }));
    store.insert(row({ id: "commit_live", threadId: "thr_live" }));
    store.insert(row({ id: "commit_queued", threadId: "thr_queued" }));
    store.insert(row({ id: "commit_flaky", threadId: "thr_flaky" }));
    store.insert(row({ id: "commit_unbound", threadId: null }));
    store.insert(row({ id: "commit_lost", threadId: null, startedAt: Date.now() - 10 * 60_000 }));
    store.insert(row({ id: "commit_young", threadId: null, startedAt: Date.now() + 60_000 }));
    const service = harness.behavior.runService("watcher");
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(store.get("commit_done")).toMatchObject({ status: "pass", provider: "codex", model: "gpt-test" });
      expect(store.get("commit_live")).toMatchObject({ status: "running" });
      expect(store.get("commit_queued")).toMatchObject({ status: "running" });
      expect(store.get("commit_flaky")).toMatchObject({ status: "running" });
      expect(store.get("commit_unbound")).toMatchObject({ threadId: "thr_found" });
      expect(store.get("commit_lost")).toMatchObject({ status: "incomplete", detail: "the review thread never started" });
      expect(store.get("commit_young")).toMatchObject({ status: "running", threadId: null });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(store.get("commit_unbound")).toMatchObject({ status: "pass" });
      expect(store.get("commit_flaky")).toMatchObject({ status: "pass" });
      expect(store.get("commit_live")).toMatchObject({ status: "running" });
    } finally {
      service.controller.abort();
      await service.done;
      await harness.lifecycle.dispose();
    }
  });

  async function sweepHost(stubs: (sdk: ReturnType<typeof createFakePluginHost>["harness"]["inspection"]["sdk"]) => void) {
    vi.useFakeTimers();
    ghLoggedOut();
    const host = createFakePluginHost({ settings: { pollSeconds: 15 } });
    const { sdk } = host.harness.inspection;
    sdk.stub("threads.queue.list", () => []);
    sdk.stub("threads.archive", () => ({ ok: true }));
    sdk.stub("threads.stop", () => ({ ok: true }));
    sdk.stub("threads.events.list", () => []);
    sdk.stub("threads.list", () => []);
    stubs(sdk);
    const store = createCommitReviewStore(host.bb.storage.database() as never);
    await plugin(host.bb);
    const service = () => host.harness.behavior.runService("watcher");
    return { host, sdk, store, service };
  }

  it("records incomplete after repeated failures to read a finished thread's output", async () => {
    const { host, store, service } = await sweepHost(sdk => {
      sdk.stub("threads.get", ({ threadId }) => makeThreadResponse({ id: threadId, status: "idle", providerId: "codex" }));
      sdk.stub("threads.output", () => {
        throw new Error("output unavailable");
      });
    });
    store.insert(row({ id: "commit_mute", threadId: "thr_mute" }));
    const running = service();
    try {
      await vi.advanceTimersByTimeAsync(4 * 15_000);
      expect(store.get("commit_mute")).toMatchObject({ status: "incomplete", detail: "SlopCop could not read the review thread: output unavailable" });
    } finally {
      running.controller.abort();
      await running.done;
      await host.harness.lifecycle.dispose();
    }
  });

  it("counts only consecutive read failures while a thread keeps running", async () => {
    let reads = 0;
    const { host, store, service } = await sweepHost(sdk => {
      sdk.stub("threads.get", ({ threadId }) => {
        // Four failures, one good read, then four more failures.
        if (++reads !== 5) throw new Error("BB busy");
        return makeThreadResponse({ id: threadId, status: "running", providerId: "codex" });
      });
    });
    store.insert(row({ id: "commit_slow", threadId: "thr_slow" }));
    const running = service();
    try {
      await vi.advanceTimersByTimeAsync(8 * 15_000);
      expect(reads).toBe(9);
      expect(store.get("commit_slow")).toMatchObject({ status: "running" });
    } finally {
      running.controller.abort();
      await running.done;
      await host.harness.lifecycle.dispose();
    }
  });

  it("stops the thread of an interrupted start when it is cancelled before binding", async () => {
    const { host, sdk, store } = await sweepHost(sdk => {
      sdk.stub("threads.list", () => [
        makeThreadResponse({ id: "thr_late", originPluginId: host.bb.pluginId, title: "SlopCop commit: pr-review — aaaaaaaaaaaa [commit_late]" }),
      ] as never);
    });
    store.insert(row({ id: "commit_late", threadId: null }));
    // No watcher runs, so only the cancel can find the thread.
    try {
      const cancelled = await host.harness.behavior.runCli(["commit-review", "cancel", "commit_late"]);
      expect(cancelled.exitCode).toBe(0);
      expect(sdk.callsTo("threads.stop")).toEqual([[{ threadId: "thr_late" }]]);
      expect(sdk.callsTo("threads.archive")).toEqual([[{ threadId: "thr_late" }]]);
    } finally {
      await host.harness.lifecycle.dispose();
    }
  });

  it("stops a thread the sweep binds after a cancel won", async () => {
    let store!: ReturnType<typeof createCommitReviewStore>;
    const { host, sdk, service, store: s } = await sweepHost(sdk => {
      sdk.stub("threads.list", () => {
        // A cancel lands while the sweep is looking the thread up.
        store.finish("commit_race", { status: "incomplete", detail: "cancelled by caller", body: null }, { provider: null, model: null, modelSource: null });
        return [makeThreadResponse({ id: "thr_race", originPluginId: host.bb.pluginId, title: "SlopCop commit: pr-review — aaaaaaaaaaaa [commit_race]" })] as never;
      });
    });
    store = s;
    store.insert(row({ id: "commit_race", threadId: null }));
    const running = service();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(store.get("commit_race")).toMatchObject({ status: "incomplete", detail: "cancelled by caller", threadId: "thr_race" });
      expect(sdk.callsTo("threads.stop")).toEqual([[{ threadId: "thr_race" }]]);
    } finally {
      running.controller.abort();
      await running.done;
      await host.harness.lifecycle.dispose();
    }
  });

  it("records incomplete after repeated failures to read a thread", async () => {
    vi.useFakeTimers();
    ghLoggedOut();
    const host = createFakePluginHost({ settings: { pollSeconds: 15 } });
    const { harness } = host;
    harness.inspection.sdk.stub("threads.queue.list", () => []);
    harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
    harness.inspection.sdk.stub("threads.list", () => []);
    harness.inspection.sdk.stub("threads.get", () => {
      throw new Error("thread not found");
    });
    const store = createCommitReviewStore(host.bb.storage.database() as never);
    await plugin(host.bb);
    store.insert(row({ id: "commit_gone", threadId: "thr_gone" }));
    const service = harness.behavior.runService("watcher");
    try {
      await vi.advanceTimersByTimeAsync(3 * 15_000);
      expect(store.get("commit_gone")).toMatchObject({ status: "running" });
      await vi.advanceTimersByTimeAsync(2 * 15_000);
      expect(store.get("commit_gone")).toMatchObject({
        status: "incomplete", detail: "SlopCop could not read the review thread: thread not found",
      });
    } finally {
      service.controller.abort();
      await service.done;
      await harness.lifecycle.dispose();
    }
  });
});

describe("finder-verifier pipeline", () => {
  const PREPACK = Buffer.from("# SlopCop Review Pre-pack\n\n## Changed files\n\n- `src/a.ts`\n").toString("base64");
  const READY_PREPACK = { ...READY, prepackBase64: PREPACK };

  async function enableFinderVerifier(t: Awaited<ReturnType<typeof setup>>) {
    const edited = await t.harness.behavior.runCli(["rules", "edit", "pr-review", "--pipeline", "finder-verifier"]);
    expect(edited.exitCode).toBe(0);
  }

  it("persists and displays --pipeline via rules add|edit and rejects invalid values", async () => {
    const t = await setup();
    try {
      const before = await t.harness.behavior.runCli(["rules"]);
      expect(before.exitCode).toBe(0);
      expect(before.stdout).not.toContain("pipeline:");

      const bad = await t.harness.behavior.runCli(["rules", "edit", "pr-review", "--pipeline", "bogus"]);
      expect(bad.exitCode).toBe(1);
      expect(bad.stderr).toContain("--pipeline must be 'single' or 'finder-verifier'");

      const edit = await t.harness.behavior.runCli(["rules", "edit", "pr-review", "--pipeline", "finder-verifier"]);
      expect(edit.exitCode).toBe(0);

      const listed = await t.harness.behavior.runCli(["rules"]);
      expect(listed.exitCode).toBe(0);
      expect(listed.stdout).toContain("pipeline: finder-verifier");

      const added = await t.harness.behavior.runCli([
        "rules", "add", "--name", "fv-rule", "--repo", "acme/widgets", "--pipeline", "finder-verifier", "--json",
      ]);
      expect(added.exitCode).toBe(0);
      expect(JSON.parse(added.stdout ?? "")).toMatchObject({ name: "fv-rule", pipeline: "finder-verifier" });
    } finally {
      await t.stop();
    }
  });

  it("forwards a well-formed Land test-growth advisory to preparation, and drops anything else without failing the start", async () => {
    const inputs: Array<Record<string, unknown>> = [];
    const t = await setup({ prepare: input => { inputs.push(input as Record<string, unknown>); return READY_PREPACK; } });
    try {
      await enableFinderVerifier(t);
      const good = `Base: ${BASE}\nHead: ${HEAD}\nTree: ${"c".repeat(40)}\nnet +894 executable test lines`;
      const bad = ["no header", `Base: ${BASE}\nHead: ${HEAD}\nTree: ${"c".repeat(40)}\n${"x".repeat(6144)}`];
      const cases = [good, ...bad];
      for (const [index, text] of cases.entries()) {
        const result = await t.cli(...t.startArgs(`feature-${index}`), "--test-growth", text, "--json");
        expect(result.exitCode).toBe(0);
      }
      const bare = await t.cli(...t.startArgs("feature-bare"), "--test-growth", "--json");
      expect(bare.exitCode).toBe(0);
      expect(inputs.map(input => input.testGrowth)).toEqual([good, undefined, undefined, undefined]);
    } finally {
      await t.stop();
    }
  });

  it("skips Stage 2 and finishes pass when Stage 1 finder returns 0 candidates with no open prior findings", async () => {
    let preparedInput: unknown;
    const t = await setup({
      prepare: input => {
        preparedInput = input;
        return READY_PREPACK;
      },
    });
    try {
      await enableFinderVerifier(t);
      const started = await t.start();
      expect(started).toMatchObject({ status: "running", mode: "full", stage: "finder", threadId: THREAD });
      expect(preparedInput).toMatchObject({ includePrepack: true });
      const spawn0 = t.spawnArgs(0);
      expect(spawn0.input).toHaveLength(3);
      expect(spawn0.input![1]).toMatchObject({ name: `slopcop-${started.id}.patch` });
      expect((spawn0.input as unknown as [{ text: string }, { name: string }, { name: string }])[2]).toMatchObject({
        name: `slopcop-${started.id}-prepack.md`,
      });

      await t.idle('{"candidates":[]}');

      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
      expect(t.harness.inspection.sdk.callsTo("threads.archive")).toEqual([[{ threadId: THREAD }]]);
      const final = await t.show(started.id);
      expect(final).toMatchObject({ status: "pass", verdict: "pass", openMustFix: [] });
      expect(final.body).toContain("SlopCop commit verdict: pass");
      expect(final.body).toContain("## Must-fix findings\n\nNone.");
      expect(final.body).toContain("- src/a.ts");
      expect(final.body).toContain("- src/b.ts");
      expect(final.body).toContain("<!-- slopcop-pipeline: finder-verifier stage2=skipped candidates=0 -->");
      expect(String(final.body).endsWith(commitMarker({
        id: started.id, headSha: HEAD, baseSha: BASE, priorReviewId: null, interdiffTree: null,
      }, "pass"))).toBe(true);
    } finally {
      await t.stop();
    }
  });

  it("transitions to isolated Stage 2 verifier without patch attachment when Stage 1 flags candidates, and supports format repair", async () => {
    const t = await setup({ prepare: () => READY_PREPACK });
    try {
      await enableFinderVerifier(t);
      const started = await t.start();
      const finderJson = JSON.stringify({
        candidates: [{
          file: "src/a.ts",
          line: 4,
          title: "Charge once",
          mechanism: "Retry calls charge() twice without idempotency key",
          quote: "charge()",
        }],
      });
      await t.idle(finderJson);

      // Stage 1 archived, Stage 2 spawned isolated without patch attachment.
      expect(t.harness.inspection.sdk.callsTo("threads.archive")).toEqual([[{ threadId: THREAD }]]);
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(2);
      const spawn1 = t.spawnArgs(1);
      expect(spawn1.input).toBeUndefined();
      expect(spawn1.prompt).toContain("Stage 2 Verifier");
      expect(spawn1.prompt).toContain("Charge once");
      expect(spawn1.prompt).toContain("Do NOT re-scan the full diff");
      expect(spawn1.prompt).not.toContain(`slopcop-${started.id}.patch`);

      const mid = await t.show(started.id);
      expect(mid).toMatchObject({ status: "running", stage: "verifier", threadId: `${THREAD}_2` });

      // Stage 2 hits format repair once, then succeeds with findings.
      await t.idle(`${verdict(started.id, "findings")}\nTrailing stray line.`, `${THREAD}_2`);
      expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
      expect(await t.show(started.id)).toMatchObject({ status: "running", stage: "verifier" });

      await t.idle(verdict(started.id, "findings"), `${THREAD}_2`);
      expect(await t.show(started.id)).toMatchObject({
        status: "findings",
        verdict: "findings",
        stage: "verifier",
        openMustFix: [`${started.id}.F1`],
      });
      expect(t.harness.inspection.sdk.callsTo("threads.archive")).toEqual([
        [{ threadId: THREAD }],
        [{ threadId: `${THREAD}_2` }],
      ]);
    } finally {
      await t.stop();
    }
  });

  it("does not skip Stage 2 on 0 candidates when prior open must-fix findings exist on a full review", async () => {
    const t = await setup({
      prepare: input => input.prior === null
        ? READY_PREPACK
        : { ...READY_PREPACK, follow: { kind: "full", reason: "large_fix", detail: "too big" } },
    });
    try {
      await enableFinderVerifier(t);
      const first = await t.start();
      await t.idle(JSON.stringify({
        candidates: [{ file: "src/a.ts", line: 4, title: "Charge once", mechanism: "Retry twice", quote: "charge()" }],
      }));
      await t.idle(verdict(first.id, "findings"), `${THREAD}_2`);
      expect(await t.show(first.id)).toMatchObject({ status: "findings", openMustFix: [`${first.id}.F1`] });

      // Second candidate falls back to full review; Stage 1 returns 0 new candidates,
      // but prior open must-fix forces Stage 2 verifier to settle it.
      const second = await t.start("feature-x", { head: HEAD_2 });
      expect(second).toMatchObject({ mode: "full", stage: "finder", priorReviewId: first.id });
      await t.idle('{"candidates":[]}', `${THREAD}_3`);

      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(4);
      const verifierPrompt = t.promptOf(3);
      expect(verifierPrompt).toContain(`- ${first.id}.F1 — `);
      await t.idle(
        verdict(second.id, "pass", FILES, {
          prior: first.id,
          head: HEAD_2,
          fullRange: true,
          earlier: [`- ${first.id}.F1 — resolved — idempotency key added at \`${HEAD_2}:src/a.ts:4\``],
        }),
        `${THREAD}_4`,
      );
      expect(await t.show(second.id)).toMatchObject({ status: "pass", verdict: "pass", openMustFix: [] });
    } finally {
      await t.stop();
    }
  });

  it("recovers prose-wrapped Stage 1 finder output via 1-shot format repair, ignores duplicate replay, and fails closed if repair still fails", async () => {
    const t = await setup({ prepare: () => READY_PREPACK });
    try {
      await enableFinderVerifier(t);
      const first = await t.start();
      const proseWrapped = 'Here are my findings:\n{"candidates":[]}';
      await t.idle(proseWrapped);
      // Pending format repair: still running, 1 send, Stage 1 thread not archived yet.
      expect(await t.show(first.id)).toMatchObject({ status: "running", stage: "finder" });
      expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
      expect(t.harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(0);
      // Duplicate pre-repair idle replay with identical hash is ignored.
      await t.idle(proseWrapped);
      expect(await t.show(first.id)).toMatchObject({ status: "running", stage: "finder" });
      expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
      // Turn 2 returns valid raw JSON -> recovers and skips Stage 2 cleanly.
      await t.idle('{"candidates":[]}');
      expect(await t.show(first.id)).toMatchObject({ status: "pass", verdict: "pass" });
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);

      // Second review: Turn 1 invalid -> repair sent -> Turn 2 still invalid -> fails closed as incomplete.
      const second = await t.start("feature-bad", { head: HEAD_2 });
      await t.idle("Looks good to me, no issues found!", second.threadId!);
      expect(await t.show(second.id)).toMatchObject({ status: "running", stage: "finder" });
      expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(2);
      await t.idle("Still prose, not JSON!", second.threadId!);
      expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(2);
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(2);
      expect(await t.show(second.id)).toMatchObject({
        status: "incomplete",
        verdict: null,
        detail: expect.stringContaining("unreadable finder output"),
      });
    } finally {
      await t.stop();
    }
  });

  it("finishes incomplete without spawning Stage 2 when the rule policy changes or rule is disabled mid-Stage-1", async () => {
    const t = await setup({ prepare: () => READY_PREPACK });
    try {
      await enableFinderVerifier(t);
      const first = await t.start();
      // Edit rule prompt mid-Stage-1 (changes commitPolicy).
      const edited = await t.harness.behavior.runCli(["rules", "edit", "pr-review", "--prompt", "Different prompt."]);
      expect(edited.exitCode).toBe(0);
      await t.idle(JSON.stringify({
        candidates: [{ file: "src/a.ts", line: 4, title: "Charge once", mechanism: "Retry twice", quote: "charge()" }],
      }));
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
      expect(await t.show(first.id)).toMatchObject({
        status: "incomplete",
        verdict: null,
        detail: "rule policy changed before Stage 2 verification",
      });

      // Disable rule mid-Stage-1.
      const second = await t.start("feature-disabled", { head: HEAD_2 });
      const disabled = await t.harness.behavior.runCli(["rules", "disable", "pr-review"]);
      expect(disabled.exitCode).toBe(0);
      await t.idle(JSON.stringify({
        candidates: [{ file: "src/a.ts", line: 4, title: "Charge once", mechanism: "Retry twice", quote: "charge()" }],
      }), second.threadId!);
      expect(t.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(2);
      expect(await t.show(second.id)).toMatchObject({
        status: "incomplete",
        verdict: null,
        detail: "rule was disabled before Stage 2 verification",
      });
    } finally {
      await t.stop();
    }
  });

  it("uses stageStartedAt for Stage 2 unstarted-grace so sweeps do not prematurely fail verifier rows", async () => {
    vi.useFakeTimers();
    const host = createFakePluginHost({ settings: { pollSeconds: 15 } });
    const { harness } = host;
    harness.inspection.sdk.stub("threads.queue.list", () => []);
    harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
    harness.inspection.sdk.stub("threads.list", () => []);
    await plugin(host.bb);
    const store = createCommitReviewStore(host.bb.storage.database() as never);
    const now = Date.now();
    store.insert({
      id: "commit_v2_grace",
      ruleId: "rule_1",
      ruleName: "pr-review",
      repo: "acme/widgets",
      changeKey: "feature-x",
      policy: "policy",
      patchId: null,
      headSha: HEAD,
      baseSha: BASE,
      branch: BRANCH,
      mode: "full",
      priorReviewId: null,
      interdiffTree: null,
      scopeNote: null,
      files: FILES,
      diffDelivery: "attached",
      status: "running",
      verdict: null,
      findings: [],
      body: null,
      detail: null,
      threadId: null,
      provider: "codex",
      model: "gpt-test",
      modelSource: "requested",
      repairAttempted: false,
      repairMinVerdict: null,
      repairRequestedAt: null,
      stage: "verifier",
      finderCandidates: [{ file: "src/a.ts", line: 4, title: "Charge once", mechanism: "Retry twice", quote: "charge()" }],
      startedAt: now - 300_000,
      stageStartedAt: now,
      finishedAt: null,
    });
    const service = harness.behavior.runService("watcher");
    try {
      await vi.advanceTimersByTimeAsync(15_000);
      expect(store.get("commit_v2_grace")).toMatchObject({ status: "running", stage: "verifier", threadId: null });
    } finally {
      service.controller.abort();
      await service.done;
      await harness.lifecycle.dispose();
    }
  });

  it("runs follow-up reviews as single-stage with pre-pack attached under finder-verifier", async () => {
    const fixPatch = Buffer.from("fix diff").toString("base64");
    const t = await setup({
      prepare: input => input.prior === null
        ? READY_PREPACK
        : {
            ...READY_PREPACK,
            follow: { kind: "fix", tree: TREE, files: ["src/a.ts"], lines: 10, patchBase64: fixPatch },
          },
    });
    try {
      await enableFinderVerifier(t);
      const first = await t.start();
      await t.idle(JSON.stringify({
        candidates: [{ file: "src/a.ts", line: 4, title: "Charge once", mechanism: "Retry twice", quote: "charge()" }],
      }));
      await t.idle(verdict(first.id, "findings"), `${THREAD}_2`);

      const follow = await t.start("feature-x", { head: HEAD_2 });
      expect(follow).toMatchObject({ mode: "follow-up", stage: "single", priorReviewId: first.id });
      const spawn2 = t.spawnArgs(2);
      expect(spawn2.input).toHaveLength(3);
      expect(spawn2.input![1]).toMatchObject({ name: `slopcop-${follow.id}.patch` });
      expect((spawn2.input as unknown as [{ text: string }, { name: string }, { name: string }])[2]).toMatchObject({
        name: `slopcop-${follow.id}-prepack.md`,
      });
      expect(t.promptOf(2)).toContain(`slopcop-${follow.id}-prepack.md`);

      await t.idle(
        verdict(follow.id, "pass", ["src/a.ts"], {
          prior: first.id,
          head: HEAD_2,
          earlier: [`- ${first.id}.F1 — resolved — fixed at \`${HEAD_2}:src/a.ts:4\``],
        }),
        `${THREAD}_3`,
      );
      expect(await t.show(follow.id)).toMatchObject({ status: "pass", verdict: "pass", stage: "single", openMustFix: [] });
    } finally {
      await t.stop();
    }
  });
});
