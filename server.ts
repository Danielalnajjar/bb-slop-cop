// SlopCop — configurable PR review rules that dispatch BB agents.
//
// Flow: a watcher polls each watched repo with `gh`, detects the
// draft -> ready-for-review edge, matches PRs against enabled rules, and spawns
// a review thread per match. When that thread goes idle, SlopCop verifies the
// outcome against GitHub itself rather than trusting the agent's transcript.
import {
  defineRpcContract,
  type BbPluginApi,
  type PluginThreadEventPayloads,
} from "@get-bb/plugin-sdk";
import { isDeepStrictEqual } from "node:util";
import { sleep, waitForAbort } from "./lib/abort";
import { z } from "zod";
import { createGhClient, type GhClient, type GhComment } from "./lib/gh";
import { createStore, MIGRATIONS, SUPERSEDED_DETAIL, WAITING_CANCELLED_DETAIL, type ProvisionDispatchOptions, type Store } from "./lib/db";
import { buildPrompt, buildThreadTitle, type DispatchContext } from "./lib/dispatch";
import {
  createAttemptStore, FALLBACK_TAG, fallbackRequest, LAST_START_LIMIT_MS, reviewerName, START_LIMIT_MS, type ReviewerBrief,
} from "./lib/attempts";
import { buildReviewEnvironment, pinnedReviewEnvironment, resolveReviewMachine, type ReviewMachine } from "./lib/review-input";
import {
  assertSha,
  buildCommitFinderPrompt,
  buildCommitPrompt,
  buildCommitVerifierPrompt,
  buildFinderFormatRepairPrompt,
  buildFormatRepairPrompt,
  buildZeroCandidatePassBody,
  COMMIT_REVIEW_MAX_WAIT_SECONDS,
  commitPolicy,
  createCommitReviewStore,
  findingsInDeletedFiles,
  FOLLOW_UP_MAX_FILE_RATIO,
  FOLLOW_UP_MAX_LINES,
  formatCommitReviewDuration,
  hashVerdictBody,
  openMustFix,
  parseCommitVerdict,
  parseFinderCandidates,
  verifyCommitBaseline,
  verifyCommitBranch,
  type CommitReview,
  type CommitReviewStage,
  type CommitReviewer,
  type CommitReviewOutcome,
} from "./lib/commit-review";
import type { CommitPreparation } from "./lib/review-delta";
import { parseTestGrowth } from "./lib/test-growth";
import {
  buildLeanCodexArgs,
  buildLeanCodexEnvEntries,
  slopcopHostContract,
  type CodexLaunchConfigResult,
} from "./lib/codex-launch";
import {
  formatIncrementalMiss, MAX_ATTACHED_PATCH_BYTES, type ReviewDelta,
} from "./lib/review-delta";
import {
  archiveReviewThread,
  reviewThreadOutcome,
  THREAD_ARCHIVED_REASON,
  THREAD_DELETED_REASON,
} from "./lib/lifecycle";
import {
  buildCarriedReviewMarker,
  buildMarker,
  decorateBody,
  hasCanonicalMarker,
  markerRuleName,
  markerBelongsToRule,
  OFF_DIFF_FINDINGS_HEADING,
  PRE_EXISTING_FINDINGS_HEADING,
  RESOLVED_FINDINGS_HEADING,
  parseMarker,
} from "./lib/marker";
import { addOffDiffFindings, inlineCommentRequest, isAnchorFailure, takeInlineFindings } from "./lib/inline-findings";
import { DEADLINE_DETAIL, describeRequest, REVIEW_DEADLINE_MS, splitRefusalAck, type PendingRequest } from "./lib/unattended";
import { collectClosedFindings, collectPriorComments, type ClosedFinding } from "./lib/prior";
import { CARRIED_SUFFIX, collectCarriedFindings, findSection, summaryFindings, uniqueFixClaims, type CarriedFinding } from "./lib/carry";
import { hasBaselineEvidence, hasFixEvidence, snapshotFiles, snapshotTree } from "./lib/finding-evidence";
import { markFixedComments } from "./lib/fixed-comments";
import { resolveThreadSectionId } from "./lib/sections";
import { expandHome } from "./lib/paths";
import {
  computeTriggers,
  describeTrust,
  evaluateRule,
  ISOLATION_REQUIRED,
  isTrustedAuthor,
  needsIsolation,
} from "./lib/matcher";
import {
  incompleteReviewReason,
  liveVerifyBlockReason,
  summaryToPost,
  verifyLive,
  verifyShadow,
  type VerifyResult,
} from "./lib/verify";
import {
  completeCheckRun,
  completeGateCheckRun,
  startCheckRun,
  startGateCheckRun,
  type CompleteCheckInput,
} from "./lib/checks";
import { evaluateGate, executeGateCheck } from "./lib/gates";
import type { GateCheck, GateRun, Run } from "./lib/types";
import {
  authorTrustSchema,
  conditionSchema,
  dedupeSchema,
  fallbackSchema,
  gateNameSchema,
  settleMinutesSchema,
  ruleModeSchema,
  rulePipelineSchema,
  threadRequestSchema,
  triggerSchema,
  visibilitySchema,
  type PullRequest,
  type Rule,
  type ThreadRequest,
  type Trigger,
} from "./lib/types";

const pollSecondsSchema = z.number().int().min(15);
const maxConcurrentReviewsSchema = z.number().int().min(1);
const maxConcurrentProvisionsPerHostSchema = z.number().int().min(1);
const PROVISION_CAPACITY_DETAIL = "waiting for review provisioning capacity";

const RUNS_CHANNEL = "runs-changed";

const ruleInputSchema = z.object({
  name: z.string().min(1),
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  enabled: z.boolean().default(true),
  mode: ruleModeSchema.default("shadow"),
  triggers: z.array(triggerSchema).min(1).default(["ready_for_review"]),
  conditions: z.array(conditionSchema).default([]),
  authorTrust: authorTrustSchema.default("write_access"),
  prompt: z.string().default(""),
  request: threadRequestSchema.nullable().default(null),
  dedupe: dedupeSchema.default("once_per_pr"),
  settleMinutes: settleMinutesSchema.default(0),
  visibility: visibilitySchema.default("visible"),
  pipeline: rulePipelineSchema.default("single"),
  /** Left out, an edit keeps the rule's fallback reviewer. */
  fallback: fallbackSchema.nullable().optional(),
});

const gateInputSchema = z.object({
  name: gateNameSchema,
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  enabled: z.boolean().default(true),
  mode: ruleModeSchema.default("shadow"),
  authorTrust: authorTrustSchema.default("write_access"),
  repoDir: z.string().min(1),
  command: z.string().min(1),
  timeoutSeconds: z.number().int().min(5).max(600).default(60),
});

const ruleOutputSchema = z.object({
  id: z.string(),
  name: z.string(),
  repo: z.string(),
  enabled: z.boolean(),
  mode: z.string(),
  triggers: z.array(z.string()),
  conditions: z.array(z.unknown()),
  authorTrust: z.string(),
  prompt: z.string(),
  request: z.unknown().nullable(),
  dedupe: z.string(),
  settleMinutes: z.number(),
  visibility: z.string(),
  pipeline: z.string(),
  fallback: fallbackSchema.nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  dangerous: z.boolean(),
});

const runOutputSchema = z.object({
  id: z.string(),
  ruleId: z.string(),
  ruleName: z.string(),
  repo: z.string(),
  prNumber: z.number(),
  prTitle: z.string(),
  prAuthor: z.string(),
  headSha: z.string(),
  status: z.string(),
  mode: z.string(),
  detail: z.string().nullable(),
  scopeNote: z.string().nullable(),
  previousVerifiedHead: z.string().nullable(),
  threadId: z.string().nullable(),
  commentCount: z.number(),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
});

const commentOutputSchema = z.object({
  githubId: z.string().nullable(),
  kind: z.string(),
  path: z.string().nullable(),
  line: z.number().nullable(),
  url: z.string().nullable(),
  bodyExcerpt: z.string(),
  attribution: z.string(),
});

export const rpcContract = defineRpcContract({
  listRules: {
    input: z.null(),
    output: z.object({ rules: z.array(ruleOutputSchema) }),
  },
  saveRule: {
    input: z.object({ id: z.string().nullable(), rule: ruleInputSchema }),
    output: z.object({ rule: ruleOutputSchema }),
  },
  deleteRule: {
    input: z.object({ id: z.string() }),
    output: z.object({ ok: z.boolean() }),
  },
  setRuleEnabled: {
    input: z.object({ id: z.string(), enabled: z.boolean() }),
    output: z.object({ ok: z.boolean() }),
  },
  listRuns: {
    input: z.object({
      ruleId: z.string().nullable().optional(),
      limit: z.number().int().positive().max(200).optional(),
    }),
    output: z.object({ runs: z.array(runOutputSchema) }),
  },
  getRunComments: {
    input: z.object({ runId: z.string() }),
    output: z.object({ comments: z.array(commentOutputSchema) }),
  },
  checkPr: {
    input: z.object({ ruleId: z.string(), prNumber: z.number().int() }),
    output: z.object({
      matched: z.boolean(),
      reason: z.string().nullable(),
      prTitle: z.string(),
      prAuthor: z.string(),
      association: z.string(),
    }),
  },
  dispatchNow: {
    input: z.object({
      ruleId: z.string(),
      prNumber: z.number().int(),
      force: z.boolean().optional(),
    }),
    output: z.object({
      runId: z.string().nullable(),
      threadId: z.string().nullable(),
      blockedReason: z.string().nullable(),
    }),
  },
  status: {
    input: z.null(),
    output: z.object({
      ghAvailable: z.boolean(),
      ghLogin: z.string().nullable(),
      watchedRepos: z.array(z.string()),
      pollSeconds: z.number(),
      defaultThreadSection: z.string(),
    }),
  },
});

function newId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

function toRuleOutput(rule: Rule) {
  return { ...rule, dangerous: needsIsolation(rule) };
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    pollSeconds: {
      type: "number",
      label: "Poll interval (seconds)",
      default: 60,
      experimental_schema: pollSecondsSchema,
    },
    maxConcurrentReviews: {
      type: "number",
      label: "Max concurrent review threads",
      default: 3,
      experimental_schema: maxConcurrentReviewsSchema,
    },
    maxConcurrentProvisionsPerHost: {
      type: "number",
      label: "Max concurrent review provisions per host",
      description: "Review launches on the same host wait until a provisioning slot frees.",
      default: 4,
      experimental_schema: maxConcurrentProvisionsPerHostSchema,
    },
    ghPath: { type: "string", label: "Path to the gh binary", default: "gh" },
    botGhPath: {
      type: "string",
      label: "Bot gh wrapper",
      description:
        "Absolute path to a wrapper that exports a bot GH_TOKEN and execs gh. When set, SlopCop reads, verifies, and posts as the bot instead of your own gh login. Leave empty to use your own login.",
      default: "",
    },
    defaultThreadSection: {
      type: "string",
      label: "Default review thread section",
      description:
        "Use a section name or ID. Leave this field empty to create unsectioned review threads.",
      default: "",
    },
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const store: Store = createStore(db as never);
  const commitReviews = createCommitReviewStore(db as never);
  const attempts = createAttemptStore(db as never);
  const reviewHost = bb.hosts.experimental_client({ contract: slopcopHostContract });

  const THREAD_ORIGIN_CACHE_MAX = 512;
  const HOST_LAUNCH_CACHE_MAX = 64;
  const HOST_LAUNCH_CACHE_TTL_MS = 30_000;
  const HOST_LAUNCH_RPC_TIMEOUT_MS = 3_000;
  // Host calls default to a 30-second deadline. Preparation runs git fetches
  // and a pre-pack of up to 20 whole-tree greps, which a loaded review machine
  // takes 15-25 seconds to finish.
  const PREPARE_COMMIT_REVIEW_TIMEOUT_MS = 180_000;
  // With a fallback reviewer, the first machine leaves time for the second one
  // before a caller of `commit-review start` gives up.
  const FIRST_PREPARE_TIMEOUT_MS = 75_000;
  const REVIEW_DELTA_TIMEOUT_MS = 60_000;
  const PROJECT_LAUNCH_ENV_CONFLICTS = new Set([
    "BB_CODEX_BRIDGE_APP_SERVER_COMMAND",
    "BB_CODEX_BRIDGE_APP_SERVER_ARGS",
    "CODEX_HOME",
    "HOME",
    "PATH",
    "PATHEXT",
    "USERPROFILE",
  ]);
  const threadOriginCache = new Map<string, boolean>();
  const hostLaunchCache = new Map<
    string,
    { expiresAt: number; value: Extract<CodexLaunchConfigResult, { kind: "ready" }> }
  >();
  const hostLaunchInFlight = new Map<string, Promise<Extract<CodexLaunchConfigResult, { kind: "ready" }> | null>>();
  const providerEnvDispose = new AbortController();
  let watcherSignal: AbortSignal | undefined;

  function isPluginDisposing(): boolean {
    return providerEnvDispose.signal.aborted || Boolean(watcherSignal?.aborted);
  }

  function createBoundedSignal(parent: AbortSignal, timeoutMs: number): {
    signal: AbortSignal;
    dispose(): void;
  } {
    const controller = new AbortController();
    if (parent.aborted) {
      controller.abort(parent.reason);
      return { signal: controller.signal, dispose: () => {} };
    }
    const onParentAbort = () => controller.abort(parent.reason);
    parent.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => {
      controller.abort(new DOMException("Timed out", "TimeoutError"));
    }, timeoutMs);
    timer.unref?.();
    return {
      signal: controller.signal,
      dispose: () => {
        clearTimeout(timer);
        parent.removeEventListener("abort", onParentAbort);
      },
    };
  }

  function raceWithAbort<T>(promise: PromiseLike<T> | T, signal: AbortSignal): Promise<T> {
    const pending = Promise.resolve(promise);
    if (signal.aborted) {
      pending.catch(() => {});
      return Promise.reject(signal.reason ?? new Error("Aborted"));
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(signal.reason ?? new Error("Aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      pending.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  async function isSlopCopThread(threadId: string, signal: AbortSignal): Promise<boolean> {
    const cached = threadOriginCache.get(threadId);
    if (cached !== undefined) return cached;
    try {
      const thread = await raceWithAbort(bb.sdk.threads.get({ threadId, signal }), signal);
      if (providerEnvDispose.signal.aborted || signal.aborted) return false;
      const isOwned = thread.originPluginId === bb.pluginId;
      if (!threadOriginCache.has(threadId) && threadOriginCache.size >= THREAD_ORIGIN_CACHE_MAX) {
        const oldestKey = threadOriginCache.keys().next().value;
        if (oldestKey !== undefined) threadOriginCache.delete(oldestKey);
      } else {
        threadOriginCache.delete(threadId);
      }
      threadOriginCache.set(threadId, isOwned);
      return isOwned;
    } catch (error) {
      if (!providerEnvDispose.signal.aborted) {
        const label = error instanceof Error ? error.name : "Error";
        bb.log.warn(`could not inspect thread origin for ${threadId}: ${label}`);
      }
      return false;
    }
  }

  async function hasConflictingProjectEnv(projectId: string, signal: AbortSignal): Promise<boolean> {
    try {
      const envList = await raceWithAbort(bb.sdk.projects.machineEnvironment({ projectId }), signal);
      if (providerEnvDispose.signal.aborted || signal.aborted) return true;
      const conflicts = envList.variables
        .map((entry) => entry.name)
        .filter((name) => PROJECT_LAUNCH_ENV_CONFLICTS.has(name.toUpperCase()));
      if (conflicts.length > 0) {
        bb.log.warn(
          `skipping lean Codex overrides for project ${projectId}: project-scoped ${[...new Set(conflicts)].sort().join(", ")} is configured`,
        );
        return true;
      }
      return false;
    } catch (error) {
      if (!providerEnvDispose.signal.aborted) {
        const label = error instanceof Error ? error.name : "Error";
        bb.log.warn(`could not inspect project machine environment for ${projectId}: ${label}`);
      }
      return true;
    }
  }

  function loadHostCodexLaunch(
    hostId: string,
  ): Promise<Extract<CodexLaunchConfigResult, { kind: "ready" }> | null> {
    const rpcBudget = createBoundedSignal(providerEnvDispose.signal, HOST_LAUNCH_RPC_TIMEOUT_MS);
    let rawCall: PromiseLike<CodexLaunchConfigResult> | CodexLaunchConfigResult;
    try {
      rawCall = reviewHost.call("codexLaunchConfig", {}, {
        hostId,
        timeoutMs: HOST_LAUNCH_RPC_TIMEOUT_MS,
        signal: rpcBudget.signal,
      });
    } catch (error) {
      rawCall = Promise.reject(error);
    }
    const shared = raceWithAbort(rawCall, rpcBudget.signal)
      .then((result) => {
        if (providerEnvDispose.signal.aborted) return null;
        if (result.kind !== "ready") {
          bb.log.warn(`lean Codex launch unavailable on ${hostId}: ${result.reason}`);
          return null;
        }
        if (hostLaunchCache.has(hostId)) {
          hostLaunchCache.delete(hostId);
        } else if (hostLaunchCache.size >= HOST_LAUNCH_CACHE_MAX) {
          const oldestHostId = hostLaunchCache.keys().next().value;
          if (oldestHostId !== undefined) hostLaunchCache.delete(oldestHostId);
        }
        hostLaunchCache.set(hostId, {
          expiresAt: Date.now() + HOST_LAUNCH_CACHE_TTL_MS,
          value: result,
        });
        return result;
      })
      .catch((error) => {
        if (!providerEnvDispose.signal.aborted) {
          const label = error instanceof Error ? error.name : "Error";
          bb.log.warn(`codexLaunchConfig failed on ${hostId}: ${label}`);
        }
        return null;
      })
      .finally(() => {
        rpcBudget.dispose();
        if (hostLaunchInFlight.get(hostId) === shared) {
          hostLaunchInFlight.delete(hostId);
        }
      });
    hostLaunchInFlight.set(hostId, shared);
    return shared;
  }

  async function resolveHostCodexLaunch(
    hostId: string,
    callerSignal: AbortSignal,
  ): Promise<Extract<CodexLaunchConfigResult, { kind: "ready" }> | null> {
    const cached = hostLaunchCache.get(hostId);
    if (cached !== undefined) {
      if (cached.expiresAt > Date.now()) {
        // Refresh LRU order on active hit.
        hostLaunchCache.delete(hostId);
        hostLaunchCache.set(hostId, cached);
        return cached.value;
      }
      hostLaunchCache.delete(hostId);
    }

    const shared = hostLaunchInFlight.get(hostId) ?? loadHostCodexLaunch(hostId);
    try {
      return await raceWithAbort(shared, callerSignal);
    } catch {
      return null;
    }
  }

  bb.providers.experimental_contributeEnv("codex", async (context) => {
    if (context.threadId === null || isPluginDisposing()) return [];
    const callerBudget = createBoundedSignal(providerEnvDispose.signal, HOST_LAUNCH_RPC_TIMEOUT_MS);
    try {
      if (!(await isSlopCopThread(context.threadId, callerBudget.signal))) return [];
      if (
        context.projectId !== null &&
        (await hasConflictingProjectEnv(context.projectId, callerBudget.signal))
      ) {
        return [];
      }
      const launch = await resolveHostCodexLaunch(context.hostId, callerBudget.signal);
      if (launch === null || isPluginDisposing() || callerBudget.signal.aborted) {
        return [];
      }
      return buildLeanCodexEnvEntries(
        launch.command,
        buildLeanCodexArgs(launch.baseArgs, launch.mcpServers),
      );
    } finally {
      callerBudget.dispose();
    }
  });

  let gh: GhClient = createGhClient("gh");
  let ghLogin: string | null = null;
  const inFlight = new Set<string>();
  const spawning = new Set<string>();

  let recoveringReviews: Promise<void> | undefined;
  let provisionDrainRequested = false;
  let wakeProvisionDrain: (() => void) | undefined;
  const waitForWork = <T>(work: () => Promise<T>): Promise<T> =>
    waitForAbort(work, watcherSignal);

  const readSettings = async () => {
    const values = await waitForWork(() => settings.get());
    // Stored values bypass save-time validation, so validate before scheduling.
    const pollSeconds = pollSecondsSchema.parse(values.pollSeconds);
    const maxConcurrent = maxConcurrentReviewsSchema.parse(
      values.maxConcurrentReviews,
    );
    const botGhPath = values.botGhPath.trim();
    return {
      pollSeconds,
      maxConcurrent,
      maxProvisionsPerHost: maxConcurrentProvisionsPerHostSchema.parse(values.maxConcurrentProvisionsPerHost),
      ghPath: expandHome(botGhPath) || values.ghPath.trim() || "gh",
      defaultThreadSection: values.defaultThreadSection.trim(),
    };
  };

  const announce = () => {
    bb.realtime.publish(RUNS_CHANNEL, { at: Date.now() });
  };

  // A superseding dispatch can land while the old check's POST is in flight.
  // Complete must wait for its ID rather than race an eventually consistent list.
  const checkWrites = new Map<string, Promise<boolean>>();

  function reportCheck(
    kind: "queued" | "start" | "complete",
    run: Run,
    complete: Pick<CompleteCheckInput, "status" | "commentCount" | "detail"> = run,
    wasWaiting = false,
  ): Promise<boolean> {
    if (run.mode !== "live" || run.headSha.length === 0) return Promise.resolve(true);
    const write = async () => {
      const request: GhClient["request"] = (...args) => waitForWork(() => gh.request(...args));
      const base = { repo: run.repo, sha: run.headSha, runId: run.id, ruleName: run.ruleName, prNumber: run.prNumber };
      try {
        const checkRunId = store.getCheckRunId(run.id);
        if (kind === "complete") {
          await completeCheckRun(request, { ...base, ...complete, checkRunId });
        } else {
          const current = store.getRun(run.id);
          const queued = kind === "queued";
          if (current === null || (queued ? current.status !== "waiting" : !isReviewInProgress(current))) return true;
          const id = await startCheckRun(request, base, { queued, checkRunId, recover: queued || wasWaiting });
          if (id !== null) store.setCheckRunId(run.id, id);
        }
        return true;
      } catch (error) {
        watcherSignal?.throwIfAborted();
        bb.log.warn(
          `check run ${kind} failed for ${run.repo}#${run.prNumber}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return false;
      }
    };
    const pending = (checkWrites.get(run.id) ?? Promise.resolve()).then(write).finally(() => {
      if (checkWrites.get(run.id) === pending) checkWrites.delete(run.id);
    });
    checkWrites.set(run.id, pending);
    return pending;
  }

  /**
   * REST does not return a PR's changed files inline, so they are fetched only
   * when a rule actually filters on paths — which keeps the common poll pass to
   * a single API call per repo.
   */
  async function hydrateFiles(
    rules: Rule[],
    repo: string,
    pullRequest: PullRequest,
  ): Promise<boolean> {
    if (!rules.some(needsFileList) || pullRequest.files.length > 0) return true;
    try {
      pullRequest.files = await waitForWork(() => gh.listFiles(repo, pullRequest.number));
      return true;
    } catch (error) {
      watcherSignal?.throwIfAborted();
      bb.log.warn(
        `could not list files for ${repo}#${pullRequest.number}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }

  function needsFileList(rule: Rule): boolean {
    return rule.conditions.some(condition =>
      condition.kind === "paths" || condition.kind === "max_changed_files"
    );
  }

  /**
   * Creates the run row and spawns the review thread. Returns the run id so a
   * manual dispatch can report it even when the spawn itself fails.
   */
  async function dispatch(
    rule: Rule,
    pullRequest: PullRequest,
    options: Partial<ProvisionDispatchOptions> = {},
  ): Promise<{ runId: string; threadId: string | null }> {
    if (recoveringReviews !== undefined) await recoveringReviews;
    // Force lifts matching, never this: nothing here may run a stranger's code.
    if (needsIsolation(rule)) {
      const skipped = recordSkip(rule, pullRequest, ISOLATION_REQUIRED);
      announce();
      return { runId: skipped.id, threadId: null };
    }
    const { number: prNumber, headRefOid: headSha } = pullRequest;
    const trigger = options.trigger ?? "manual";
    const scope = { ruleId: rule.id, repo: rule.repo, prNumber, headSha };
    const deferred = () => store.getDeferredReview(rule.id, rule.repo, prNumber);
    const values = await readSettings();
    const dispatchOptions: ProvisionDispatchOptions = { trigger: "manual", ...options };
    const prior = store.latestVerifiedReview(rule.id, rule.repo, prNumber);
    const previousVerifiedHead = prior?.headSha ?? null;
    let baseRefOid: string | undefined;
    let delta: ReviewDelta | null = null;
    // Every trigger reviews only what changed since the last verified head.
    // Anything else after a verified head is recorded with its reason.
    let scopeNote: string | null = null;
    if (prior !== null && rule.request !== null && isTrustedAuthor(pullRequest.authorAssociation, "write_access")) {
      const projectId = rule.request.projectId;
      if (options.force === true) {
        scopeNote = formatIncrementalMiss("forced", "a forced dispatch reviews the full diff");
      } else if (prior.headSha === headSha) {
        // Dedupe skips the head that review already verified.
      } else if (prior.baseSha === null) {
        scopeNote = formatIncrementalMiss("missing_base", `verified head ${prior.headSha} has no recorded merge base`);
      } else {
        // An unavailable comparison cannot exclude any part of the full PR diff.
        try {
          baseRefOid = await waitForWork(() => gh.resolveMergeBase(rule.repo, pullRequest.baseRefName, headSha));
        } catch (error) {
          watcherSignal?.throwIfAborted();
          scopeNote = formatIncrementalMiss("missing_base", `could not resolve the PR merge base: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (baseRefOid !== undefined) {
          try {
            const project = await waitForWork(() => bb.sdk.projects.get({ projectId }));
            const source = project.sources.find(source => source.isDefault);
            if (!source?.path || !source.hostId) {
              scopeNote = formatIncrementalMiss("host_unavailable", "project has no default source on a host");
            } else {
              const result = await reviewHost.call("reviewDelta", {
                repo: rule.repo, sourcePath: source.path, prior: prior.headSha, priorBase: prior.baseSha,
                base: baseRefOid, head: headSha,
              }, { hostId: source.hostId, signal: watcherSignal, timeoutMs: REVIEW_DELTA_TIMEOUT_MS });
              if (result.kind === "miss") scopeNote = formatIncrementalMiss(result.reason, result.detail);
              else delta = result;
            }
          } catch (error) {
            watcherSignal?.throwIfAborted();
            scopeNote = formatIncrementalMiss("host_unavailable", error instanceof Error ? error.message : String(error));
          }
        }
        if (delta?.kind === "oversize") {
          scopeNote = formatIncrementalMiss("oversize",
            `incremental diff exceeds ${MAX_ATTACHED_PATCH_BYTES} bytes; the reviewer reads it from its worktree`);
        }
      }
    }
    // A poll snapshot can age while a gate, path or delta lookup runs. Recheck before
    // promoting a wait, consuming another head's deferral, or cancelling work on
    // what might really be a newer SHA, and whenever the poll last saw another
    // head. A GitHub answer counts only if nothing
    // the poll writes (deferral, observed head, other heads' active runs) changed
    // while it was in flight; otherwise ask again.
    const observe = () => {
      const pending = deferred();
      const seenHead = store.getSeen(rule.repo, prNumber)?.headSha ?? null;
      const others = store.listOlderActiveRuns(scope).map(run => run.id).sort();
      return {
        recheck: pending?.waiting != null || (pending?.headSha != null && pending.headSha !== headSha) ||
          (seenHead !== null && seenHead !== headSha) || others.length > 0,
        key: JSON.stringify([pending?.headSha ?? null, pending?.waiting?.id ?? null, seenHead, others]),
      };
    };
    for (let before = observe(); before.recheck;) {
      const latest = await waitForWork(() => gh.getPullRequest(rule.repo, prNumber));
      const after = observe();
      if (after.key !== before.key) {
        // Once started, a recheck ends only on an answer the poll did not overtake.
        before = { ...after, recheck: true };
        continue;
      }
      if (latest.headRefOid === headSha) break;
      const detail = supersededBy(latest.headRefOid);
      const pending = deferred();
      if (pending?.waiting?.headSha === headSha) {
        const skipped = { ...pending.waiting, status: "skipped" as const, detail };
        store.replaceWaitingHead(pending.waiting, pending.trigger, latest.headRefOid, detail, Date.now());
        announce();
        await finalizeRun(skipped);
        return { runId: skipped.id, threadId: null };
      }
      const skipped = recordSkip(rule, pullRequest, detail);
      announce();
      return { runId: skipped.id, threadId: null };
    }
    async function verifyCarryPrior(
      targetRule: Rule,
      targetPrNumber: number,
      verifiedPrior: NonNullable<ReturnType<Store["latestVerifiedReview"]>>,
    ): Promise<string | null> {
      if (verifiedPrior.status !== "commented" || verifiedPrior.finishedAt === null) {
        return `prior review of ${verifiedPrior.headSha} had status ${verifiedPrior.status}`;
      }
      if (verifiedPrior.ruleName !== targetRule.name) {
        return `prior review ${verifiedPrior.id} ran under rule ${verifiedPrior.ruleName}, not ${targetRule.name}`;
      }
      const recorded = store.listComments(verifiedPrior.id);
      if (recorded.length === 0) {
        return `prior review ${verifiedPrior.id} recorded no GitHub comments`;
      }
      if (recorded.some(c => c.attribution !== "marker" || !c.githubId || (c.kind !== "summary" && c.kind !== "inline"))) {
        return `prior review ${verifiedPrior.id} has unattributed or incomplete comments`;
      }
      try {
        if (ghLogin === null) {
          ghLogin = await waitForWork(() => gh.authenticatedLogin()).catch(() => null);
          watcherSignal?.throwIfAborted();
        }
        if (ghLogin === null) {
          return "could not determine authenticated GitHub login to verify prior review";
        }
        const [issues, reviewComments] = await waitForWork(() => Promise.all([
          gh.listIssueComments(targetRule.repo, targetPrNumber),
          gh.listReviewComments(targetRule.repo, targetPrNumber),
        ]));
        for (const entry of recorded) {
          if (entry.kind !== "summary" && entry.kind !== "inline") {
            return `prior review ${verifiedPrior.id} has unsupported comment kind ${entry.kind}`;
          }
          const entryKind: "summary" | "inline" = entry.kind;
          const pool = entryKind === "inline" ? reviewComments : issues;
          const matched = pool.find(comment =>
            comment.id === entry.githubId &&
            comment.author === ghLogin &&
            hasCanonicalMarker(comment.body, {
              rule: targetRule.name,
              run: verifiedPrior.id,
              sha: verifiedPrior.headSha,
              kind: entryKind,
            }),
          );
          if (matched === undefined) {
            return `prior review ${verifiedPrior.id} comment ${entry.githubId} (${entry.kind}) could not be verified on GitHub for head ${verifiedPrior.headSha}`;
          }
        }
        return null;
      } catch (error) {
        watcherSignal?.throwIfAborted();
        return `could not verify prior review ${verifiedPrior.id} on GitHub: ${error instanceof Error ? error.message : String(error)}`;
      }
    }

    const noChangesRaw = delta?.kind === "patch" && delta.patchBase64 === "";
    let canCarry = false;
    if (noChangesRaw && options.force !== true) {
      const priorMiss = prior === null
        ? "no prior verified review found"
        : await verifyCarryPrior(rule, prNumber, prior);
      if (priorMiss === null) {
        const previous = store.getRun(prior!.id);
        let recheck = false;
        if (previous !== null && prior!.baseSha !== baseRefOid) {
          try {
            recheck = (await readCarry(previous, { includeCurrent: true })).carried.length > 0;
          } catch {
            watcherSignal?.throwIfAborted();
            recheck = true;
          }
        }
        canCarry = !recheck;
        scopeNote = recheck ? "rechecking open findings after the base changed"
          : `carried: ${delta?.kind === "patch" && delta.baseMerged ? "base merge with no" : "no"} PR-owned changes since ${prior!.headSha}`;
      } else {
        delta = null;
        scopeNote = formatIncrementalMiss("unverified_prior", priorMiss);
      }
    }
    const pending = deferred();
    if (trigger !== "manual" && (
      pending?.trigger !== trigger ||
      (pending.headSha !== null && pending.headSha !== headSha) ||
      store.getRule(rule.id)?.updatedAt !== rule.updatedAt
    )) return { runId: "", threadId: null };
    const waiting = pending?.waiting ?? null;
    const promoted = waiting?.headSha === headSha && waiting.mode === rule.mode;
    const runId = promoted ? waiting.id : newId("run");
    const replaced: Run[] = [];
    // A forced run bypassed a gate the rule would otherwise have honoured, so
    // record why on the run itself — otherwise the activity feed shows a
    // perfectly ordinary review and the override is invisible in hindsight.
    const forcedReason = options.forcedReason ?? null;
    const detail = canCarry
      ? `Carried review from ${prior!.headSha.slice(0, 7)} (no PR-owned changes)`
      : forcedReason === null ? null : `forced past the gate — ${forcedReason}`;
    const reservation = store.atomic(() => {
      const admitted = store.admitRun({
        ...newRun(rule, pullRequest, "dispatched", runId),
        detail,
      }, {
        dedupe: rule.dedupe, force: options.force, promoted,
      });
      if (admitted.status !== "skipped") {
        store.setScopeNote(runId, scopeNote);
        store.setPreviousVerifiedHead(runId, previousVerifiedHead);
      }
      if (waiting !== null && !promoted) {
        store.discardDeferredReview(rule.id, rule.repo, prNumber,
          waiting.headSha !== headSha ? supersededBy(headSha) : "rule mode changed while waiting");
        replaced.push(store.getRun(waiting.id)!);
      } else {
        store.clearDeferredReview(rule.id, rule.repo, prNumber);
      }
      if (admitted.status !== "skipped") {
        for (const older of store.listOlderActiveRuns(scope)) {
          // An idle event that already selected verification owns its verdict.
          if (older.threadId !== null && finalizing.has(older.threadId)) continue;
          const cancelled = { ...older, status: "cancelled" as const, detail: supersededBy(headSha) };
          store.updateRun(older.id, { status: cancelled.status, detail: cancelled.detail });
          if (older.status === "waiting") store.clearProvisioning(older.id);
          replaced.push(cancelled);
        }
      }
      return admitted;
    });
    for (const run of replaced) inFlight.delete(run.id);
    announce();
    if (scopeNote !== null && reservation.status !== "skipped") {
      bb.log.info(`run ${runId}: ${rule.name} for ${rule.repo}#${prNumber} at ${headSha} review scope ${scopeNote}`);
    }
    if (reservation.status === "skipped") {
      if (promoted) replaced.push(reservation);
      await Promise.all(replaced.map(run => finalizeRun(run)));
      return { runId, threadId: null };
    }
    await Promise.all(replaced.map(run => finalizeRun(run)));
    if (canCarry) {
      await carryReview(rule, pullRequest, reservation, prior!.headSha, baseRefOid!);
      return { runId, threadId: null };
    }
    return startReview(rule, pullRequest, reservation, dispatchOptions, values, promoted, {
      baseRefOid, delta, previousVerifiedHead,
    });
  }

  async function carryReview(
    rule: Rule,
    pullRequest: PullRequest,
    run: Run,
    priorHeadSha: string,
    baseRefOid: string,
  ): Promise<void> {
    const carriedDetail = `Carried review from ${priorHeadSha.slice(0, 7)} (no PR-owned changes)`;
    store.setReviewBase(run.id, baseRefOid);
    await waitForOlderFinalizers(run, "");
    const canonicalMarker = {
      rule: rule.name,
      run: run.id,
      sha: run.headSha,
      kind: "summary" as const,
    };
    const carriedTag = buildCarriedReviewMarker(priorHeadSha);
    const carriedNote = `No PR-owned changes since verified head \`${priorHeadSha.slice(0, 7)}\`; carried prior review.`;
    const buildCarriedSummary = (carried: CarriedFinding[]) => {
      if (carried.length === 0) {
        return `${decorateBody(carriedNote, "summary", canonicalMarker)}\n${carriedTag}`;
      }
      const findingsBlock = `${OFF_DIFF_FINDINGS_HEADING}\n\n${carried.map(finding => `${finding.text} ${CARRIED_SUFFIX}`).join("\n")}`;
      return `${decorateBody(findingsBlock, "summary", canonicalMarker)}\n${carriedTag}\n\n${carriedNote}`;
    };
    const stillDispatched = () => {
      const current = store.getRun(run.id);
      return current !== null && isReviewInProgress(current);
    };

    if (run.mode === "shadow") {
      let carried: CarriedFinding[] = [];
      try {
        ({ carried } = await readCarry(run));
      } catch (error) {
        watcherSignal?.throwIfAborted();
        bb.log.warn(
          `run ${run.id}: shadow carry could not read prior off-diff findings: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      if (!stillDispatched()) return;
      const summaryBody = buildCarriedSummary(carried);
      const shadow = verifyShadow({ runId: run.id, finalMessage: summaryBody });
      store.replaceComments(run.id, shadow.comments);
      store.updateRun(run.id, {
        status: shadow.status,
        detail: shadow.status === "shadowed" ? carriedDetail : shadow.detail,
        commentCount: shadow.comments.length,
        finishedAt: null,
      });
      const latest = store.getRun(run.id);
      if (latest !== null && latest.finishedAt === null) await finalizeRun(latest);
      bb.log.info(`run ${run.id} (${rule.name} #${pullRequest.number}) -> ${shadow.status} (carried from ${priorHeadSha.slice(0, 7)})`);
      return;
    }

    const runVerify = () =>
      verifyLive({
        gh,
        repo: run.repo,
        prNumber: run.prNumber,
        ruleName: run.ruleName,
        otherRuleNames: otherRuleNames(run),
        isRecordedRun: (id) => store.getRun(id) !== null,
        runId: run.id,
        startedAt: run.startedAt,
        authenticatedLogin: ghLogin,
      });
    try {
      const read = await readCarry(run);
      if (!stillDispatched()) return;
      const summaryBody = buildCarriedSummary(read.carried);
      await waitForWork(() => gh.request(
        "POST",
        `repos/${run.repo}/issues/${run.prNumber}/comments`,
        { body: summaryBody },
      ));
      let result = await waitForWork(() => runVerify());
      if (result.status === "no_comment") {
        await sleep(4_000, watcherSignal);
        result = await waitForWork(() => runVerify());
      }
      if (!stillDispatched()) return;
      store.replaceComments(run.id, result.comments);
      if (result.status !== "commented") {
        store.updateRun(run.id, {
          status: "failed",
          detail: result.detail ?? `posted carried summary could not be verified (status: ${result.status})`,
          commentCount: result.comments.length,
          finishedAt: null,
        });
      } else {
        store.updateRun(run.id, {
          status: result.status,
          detail: carriedDetail,
          commentCount: result.comments.length,
          finishedAt: null,
        });
      }
    } catch (error) {
      watcherSignal?.throwIfAborted();
      if (!stillDispatched()) return;
      const detail = error instanceof Error ? error.message : String(error);
      store.updateRun(run.id, {
        status: "failed",
        detail,
        finishedAt: null,
      });
      bb.log.error(`carry review failed for run ${run.id}: ${detail}`);
    }
    const latest = store.getRun(run.id);
    if (latest !== null && latest.finishedAt === null) await finalizeRun(latest);
    bb.log.info(`run ${run.id} (${rule.name} #${pullRequest.number}) -> ${store.getRun(run.id)?.status} (carried from ${priorHeadSha.slice(0, 7)})`);
  }

  /**
   * The rule's stored composer request, ready for `threads.spawn`.
   *
   * `spawn` takes prompt XOR input. The composer stores its draft under
   * `input`, so it is dropped — the prompt SlopCop builds is what runs.
   * `executionInputSources` tells the server which fields the caller chose
   * explicitly; anything not marked explicit falls back to the project's
   * remembered default. The composer omits `providerId` there, so replaying
   * its request verbatim silently dropped our provider and resolved the
   * project's instead — which then rejected the (valid) model as unknown.
   * Anything we actually send is by definition an explicit choice.
   */
  function spawnExecution(request: NonNullable<Rule["request"]>): Record<string, unknown> {
    const { input: _draftInput, ...execution } = request as Record<string, unknown>;
    const sources: Record<string, string> = {
      ...((execution.executionInputSources as Record<string, string>) ?? {}),
    };
    for (const field of [
      "providerId",
      "model",
      "reasoningLevel",
      "serviceTier",
      "permissionMode",
    ]) {
      if (execution[field] !== undefined) sources[field] = "explicit";
    }
    execution.executionInputSources = sources;
    return execution;
  }

  async function startReview(
    rule: Rule,
    pullRequest: PullRequest,
    reservation: Run,
    options: ProvisionDispatchOptions,
    { defaultThreadSection, maxProvisionsPerHost }: Awaited<ReturnType<typeof readSettings>>,
    promoted: boolean,
    prepared?: {
      baseRefOid: string | undefined;
      delta: ReviewDelta | null;
      previousVerifiedHead: string | null;
    },
  ): Promise<{ runId: string; threadId: string | null }> {
    const runId = reservation.id;
    const wasQueued = reservation.status === "waiting";
    const { trigger } = options;
    const stillExpected = () => {
      const current = store.getRun(runId);
      return current !== null && (isReviewInProgress(current) ||
        (wasQueued && current.status === "waiting"));
    };
    const throwIfDispatchAborted = () => {
      if (!watcherSignal?.aborted) return;
      const reserved = store.getRun(runId);
      if (reserved?.status === "dispatched") {
        store.updateRun(runId, {
          status: "cancelled",
          detail: "plugin stopped before dispatch completed",
          finishedAt: null,
        });
        announce();
      }
      watcherSignal.throwIfAborted();
    };

    if (!stillExpected()) return { runId, threadId: null };
    if (rule.request === null) {
      const detail = "rule has no agent configuration — open it in the SlopCop panel and save it once";
      store.updateRun(runId, {
        status: "failed",
        detail,
        finishedAt: promoted || wasQueued ? null : Date.now(),
      });
      if (wasQueued) store.clearProvisioning(runId);
      announce();
      if (promoted || wasQueued) await finalizeRun({ ...reservation, status: "failed", detail });
      return { runId, threadId: null };
    }

    let priorComments: ReturnType<typeof collectPriorComments> = [];
    let carriedFindings: CarriedFinding[] = [];
    let closedFindings: ClosedFinding[] = [];
    try {
      const author = await requireReviewLogin();
      const read = await readCarry(reservation);
      priorComments = collectPriorComments([...read.issues, ...read.inline, ...read.reviews], rule.name, author);
      carriedFindings = read.carried;
      closedFindings = collectClosedFindings(
        [...read.issues, ...read.inline, ...read.reviews], rule.name, author,
        { carried: carriedFindings, priorComments },
      );
    } catch (error) {
      throwIfDispatchAborted();
      bb.log.warn(
        `could not list prior comments for ${rule.repo}#${pullRequest.number}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    let preparingInputs = false;
    let request: ThreadRequest = rule.request;
    /** What the first reviewer met when its machine could not even prepare the review. */
    let met: string | null = null;
    try {
      const sectionId = resolveThreadSectionId(
        defaultThreadSection,
        defaultThreadSection.length > 0
          ? await waitForWork(() => bb.sdk.threadSections.list())
          : [],
      );
      // thread.idle / thread.failed already run finishRun concurrently.
      if (!stillExpected()) return { runId, threadId: null };
      if (!wasQueued) await reportCheck("start", reservation, undefined, promoted);
      preparingInputs = true;
      const reviewPullRequest = {
        ...pullRequest,
        baseRefOid: options.reviewInputs?.baseRefOid ?? prepared?.baseRefOid ?? await waitForWork(() =>
          gh.resolveMergeBase(rule.repo, pullRequest.baseRefName, pullRequest.headRefOid),
        ),
      };
      // A later review may narrow to this one only while its base stays an ancestor.
      store.setReviewBase(runId, reviewPullRequest.baseRefOid);
      let environment = await waitForWork(() =>
        buildReviewEnvironment(bb.sdk, request, reviewPullRequest),
      );
      const delta = prepared?.delta;
      let files = options.reviewInputs?.files;
      let fullPatch = options.reviewInputs?.fullPatch;
      if (files === undefined) {
        const range = await prepareReviewRange(request, rule.repo, environment.machine, reviewPullRequest).catch(async (error: unknown) => {
          const fallback = fallbackRequest(rule);
          if (fallback === null || watcherSignal?.aborted) throw error;
          met = `${reviewerName(request)}: ${messageOf(error)}`;
          bb.log.warn(`run ${runId} starts with ${reviewerName(fallback)} — ${met}`);
          request = fallback;
          environment = await waitForWork(() => buildReviewEnvironment(bb.sdk, fallback, reviewPullRequest));
          return prepareReviewRange(fallback, rule.repo, environment.machine, reviewPullRequest);
        });
        files = range.files;
        // A follow-up reads its own patch, so the full one stays unattached.
        if (delta == null && options.reviewInputs?.incremental === undefined && range.patchBase64 !== null) {
          const clientFile = Buffer.from(range.patchBase64, "base64");
          fullPatch = await waitForWork(() => bb.sdk.projects.attachments.upload({
            projectId: rule.request!.projectId, filename: `slopcop-${runId}.patch`, clientFile, mimeType: "text/plain",
          }));
        }
      }
      reviewPullRequest.files = files.map(path => ({ path }));
      let incremental = options.reviewInputs?.incremental;
      if (delta?.kind === "oversize") {
        incremental = { tree: delta.tree, projectId: rule.request.projectId };
      } else if (delta != null) {
        const projectId = rule.request.projectId;
        const patch = await waitForWork(() =>
          bb.sdk.projects.attachments.upload({
            projectId, filename: `slopcop-${runId}.patch`,
            clientFile: Buffer.from(delta.patchBase64, "base64"), mimeType: "text/plain",
          }),
        );
        incremental = { tree: delta.tree, patch, projectId };
      }
      const previousVerifiedHead = options.reviewInputs?.previousVerifiedHead ??
        prepared?.previousVerifiedHead ?? store.latestVerifiedReview(rule.id, rule.repo, pullRequest.number)?.headSha ?? null;
      if (previousVerifiedHead !== reservation.previousVerifiedHead) {
        store.setPreviousVerifiedHead(runId, previousVerifiedHead);
      }
      const patch = incremental === undefined ? fullPatch : incremental.patch;
      const context: DispatchContext = {
        rule,
        pullRequest: reviewPullRequest,
        trigger,
        incremental: incremental && { tree: incremental.tree, patchName: incremental.patch?.name ?? null },
        previousVerifiedHead,
        fullPatchName: fullPatch?.name ?? null,
        runId,
        priorComments,
        carriedFindings,
        closedFindings,
      };
      if (!stillExpected()) return { runId, threadId: null };
      const hostId = environment.machine.type === "existing" ? environment.machine.hostId : null;
      const admitted = store.atomic(() => {
        if (hostId !== null && !store.canProvision(hostId, maxProvisionsPerHost)) {
          store.setProvisioning(runId, hostId, {
            ...options, reviewInputs: { baseRefOid: reviewPullRequest.baseRefOid, previousVerifiedHead, files, fullPatch, incremental },
          });
          store.updateRun(runId, { status: "waiting", detail: PROVISION_CAPACITY_DETAIL });
          return false;
        }
        if (hostId !== null) store.setProvisioning(runId, hostId, null);
        else if (wasQueued) store.clearProvisioning(runId);
        if (wasQueued) store.updateRun(runId, {
          status: "dispatched",
          // Time spent queued does not count against the review's deadline.
          startedAt: Date.now(),
          detail: options.forcedReason == null ? null : `forced past the gate — ${options.forcedReason}`,
        });
        return true;
      });
      if (!admitted) {
        announce();
        return { runId, threadId: null };
      }
      const dispatchSignal = watcherSignal;
      const logInfo = bb.log.info;
      const brief: ReviewerBrief = {
        ...(patch === undefined
          ? { prompt: buildPrompt(context) }
          : { input: [{ type: "text", text: buildPrompt(context) }, patch] }),
        title: buildThreadTitle(context),
      };
      attempts.begin(runId, reviewerName(request), brief, met);
      const { attempt } = attempts.get(runId)!;
      spawning.add(runId);
      const thread = await waitForWork(async () => {
        const thread = await bb.sdk.threads.spawn({
          ...spawnExecution(request),
          environment,
          ...brief,
          title: brief.title + titleTag(runId),
          visibility: rule.visibility,
          ...(sectionId === undefined ? {} : { sectionId }),
        } as never);
        if (dispatchSignal?.aborted) {
          logInfo(`run ${runId}: ignored spawn result after shutdown (thread ${(thread as { id?: string }).id ?? "unknown"})`);
          return thread;
        }
        if (attempts.get(runId)!.attempt === attempt) store.updateRun(runId, { threadId: (thread as { id: string }).id });
        return thread;
      }).finally(() => spawning.delete(runId));
      preparingInputs = false;
      const threadId = (thread as { id: string }).id;
      if (attempts.get(runId)!.attempt !== attempt) {
        // The second reviewer took over while BB was still creating this thread.
        await retireReviewThread(threadId);
        return { runId, threadId: store.getRun(runId)?.threadId ?? null };
      }
      const pending = pendingFinish.get(threadId);
      // The terminal event may have arrived before spawn returned the ID.
      if (hostId !== null) {
        if (pending !== undefined || reviewThreadOutcome(thread).kind !== "running") releaseProvision(runId);
        else void observeProvisioningEnd(threadId);
      }
      pendingFinish.delete(threadId);
      // `runs cancel` or the deadline can finalize this run while it still has
      // no thread. That verdict stays; writing `reviewing` over it here would leave the
      // agent running with no event able to close the run again.
      const reserved = store.getRun(runId);
      if (reserved !== null && !isReviewInProgress(reserved)) {
        store.updateRun(runId, { threadId });
        if (reserved.detail?.startsWith(SUPERSEDED_DETAIL)) {
          await finalizeRun({ ...reserved, threadId });
        } else {
          await stopReviewThread(threadId);
          await waitForWork(() => archiveReviewThread(bb, threadId));
        }
        bb.log.info(
          `run ${runId} was ${reserved.status} before ${threadId} spawned; stopped it`,
        );
        return { runId, threadId };
      }
      store.updateRun(runId, { status: "reviewing", threadId });
      inFlight.add(runId);
      announce();
      bb.log.info(
        `dispatched ${rule.name} for ${rule.repo}#${pullRequest.number} (${rule.mode}) -> ${threadId}`,
      );
      if (pending !== undefined) {
        await finishRun(threadId, pending.finalMessage, pending.noVerdict);
      }
      return { runId, threadId };
    } catch (error) {
      throwIfDispatchAborted();
      if (store.getRun(runId)?.threadId === null) releaseProvision(runId);
      if (!stillExpected()) return { runId, threadId: null };
      if (await goOnRun(store.getRun(runId)!, messageOf(error))) return { runId, threadId: store.getRun(runId)!.threadId };
      store.updateRun(runId, {
        status: preparingInputs ? "incomplete" : "failed",
        detail: withFirstAttempt(runId, messageOf(error)),
        finishedAt: null,
      });
      announce();
      await finalizeRun(store.getRun(runId)!);
      return { runId, threadId: null };
    }
  }

  /**
   * Fetches the exact head and base into the review machine's checkout and reads
   * the PR's paths and patch there, before any thread starts. The same host call
   * prepares commit reviews; anything it cannot confirm throws.
   */
  async function prepareReviewRange(
    request: ThreadRequest,
    repo: string,
    machine: ReviewMachine,
    { headRefOid: head, baseRefOid: base }: Pick<PullRequest, "headRefOid" | "baseRefOid">,
  ): Promise<Extract<CommitPreparation, { kind: "ready" }>> {
    const source = await reviewSource(request, machine);
    const range = await reviewHost.call("prepareCommitReview", {
      repo, sourcePath: source.path, head, base, prior: null, maxLines: 0,
    }, { hostId: source.hostId, signal: watcherSignal, timeoutMs: PREPARE_COMMIT_REVIEW_TIMEOUT_MS });
    if (range.kind === "refused") throw new Error(`could not prepare the review inputs: ${range.detail}`);
    return range;
  }

  function newRun(rule: Rule, pullRequest: PullRequest, status: Run["status"], id = newId("run")): Run {
    return {
      id,
      ruleId: rule.id,
      ruleName: rule.name,
      repo: rule.repo,
      prNumber: pullRequest.number,
      prTitle: pullRequest.title,
      prAuthor: pullRequest.author?.login ?? "",
      headSha: pullRequest.headRefOid,
      status,
      mode: rule.mode,
      detail: null,
      scopeNote: null,
      previousVerifiedHead: null,
      threadId: null,
      commentCount: 0,
      startedAt: Date.now(),
      finishedAt: null,
    };
  }

  function recordSkip(rule: Rule, pullRequest: PullRequest, reason: string): Run {
    const run = { ...newRun(rule, pullRequest, "skipped"), detail: reason, finishedAt: Date.now() };
    store.insertRun(run);
    return run;
  }

  function supersededBy(headSha: string): string {
    return SUPERSEDED_DETAIL + headSha;
  }

  /**
   * Deterministic command gate execution. Admits at most one settled run per
   * `(gateId, repo, headSha)` unless `force` is set, and records `"error"` if
   * reporting the completed check run to GitHub fails so the next poll retries.
   */
  async function dispatchGate(
    gate: GateCheck,
    pullRequest: PullRequest,
    options: { force?: boolean; includeDraft?: boolean } = {},
  ): Promise<{ run: GateRun | null; executed: boolean; blockedReason: string | null }> {
    const match = evaluateGate(gate, pullRequest, {
      includeDraft: options.includeDraft,
    });
    if (!match.matched) {
      if (match.blockedByTrust) {
        const now = Date.now();
        const skipped = store.admitGateRun(
          {
            id: newId("grun"),
            gateId: gate.id,
            gateName: gate.name,
            repo: gate.repo,
            prNumber: pullRequest.number,
            headSha: pullRequest.headRefOid,
            baseSha: "",
            status: "skipped",
            mode: gate.mode,
            exitCode: null,
            output: match.reason ?? "blocked by author trust",
            checkRunId: null,
            attempts: 1,
            startedAt: now,
            finishedAt: now,
          },
          options.force,
        );
        announce();
        return {
          run: skipped.run,
          executed: false,
          blockedReason: match.reason,
        };
      }
      return { run: null, executed: false, blockedReason: match.reason };
    }

    const candidateId = newId("grun");
    const startedAt = Date.now();
    const admission = store.admitGateRun(
      {
        id: candidateId,
        gateId: gate.id,
        gateName: gate.name,
        repo: gate.repo,
        prNumber: pullRequest.number,
        headSha: pullRequest.headRefOid,
        baseSha: "",
        status: "running",
        mode: gate.mode,
        exitCode: null,
        output: "",
        checkRunId: null,
        attempts: 1,
        startedAt,
        finishedAt: null,
      },
      options.force,
    );
    if (!admission.admitted) {
      return { run: admission.run, executed: false, blockedReason: null };
    }
    const runId = admission.run.id;
    announce();

    const request: GhClient["request"] = (...args) =>
      waitForWork(() => gh.request(...args));
    let checkRunId: number | null = admission.run.checkRunId;
    if (
      gate.mode === "live" &&
      pullRequest.headRefOid.length > 0 &&
      checkRunId === null
    ) {
      try {
        checkRunId = await waitForWork(() =>
          startGateCheckRun(request, {
            checkName: gate.name,
            repo: gate.repo,
            sha: pullRequest.headRefOid,
            runId,
            prNumber: pullRequest.number,
            reuseExisting: admission.run.attempts > 1,
          }),
        );
        if (checkRunId !== null) {
          store.updateGateRun(runId, { checkRunId });
        }
      } catch (error) {
        watcherSignal?.throwIfAborted();
        bb.log.warn(
          `gate check start failed for ${gate.repo}#${pullRequest.number} (${gate.name}): ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    let execution: Awaited<ReturnType<typeof executeGateCheck>>;
    try {
      execution = await executeGateCheck({
        gate,
        pullRequest,
        runId,
        resolveMergeBase: (repo, baseRef, headSha) =>
          waitForWork(() => gh.resolveMergeBase(repo, baseRef, headSha)),
        signal: watcherSignal,
      });
    } catch (error) {
      if (watcherSignal?.aborted) {
        store.updateGateRun(runId, {
          status: "error",
          output: "plugin stopped while gate was running",
          finishedAt: Date.now(),
        });
        announce();
      }
      throw error;
    }

    if (gate.mode === "live" && pullRequest.headRefOid.length > 0) {
      try {
        await waitForWork(() =>
          completeGateCheckRun(request, {
            checkName: gate.name,
            repo: gate.repo,
            sha: pullRequest.headRefOid,
            runId,
            prNumber: pullRequest.number,
            status: execution.status,
            exitCode: execution.exitCode,
            outputText: execution.output,
            checkRunId,
          }),
        );
      } catch (error) {
        watcherSignal?.throwIfAborted();
        const message = error instanceof Error ? error.message : String(error);
        bb.log.warn(
          `gate check completion failed for ${gate.repo}#${pullRequest.number} (${gate.name}): ${message}`,
        );
        store.updateGateRun(runId, {
          baseSha: execution.baseSha,
          status: "error",
          exitCode: execution.exitCode,
          output: `failed to post GitHub check run: ${message}\n${execution.output}`.trim(),
          finishedAt: Date.now(),
        });
        announce();
        return {
          run: store.getGateRun(runId),
          executed: true,
          blockedReason: null,
        };
      }
    }

    store.updateGateRun(runId, {
      baseSha: execution.baseSha,
      status: execution.status,
      exitCode: execution.exitCode,
      output: execution.output,
      finishedAt: Date.now(),
    });
    announce();
    bb.log.info(
      `gate ${gate.name} finished for ${gate.repo}#${pullRequest.number} (${gate.mode}): ${execution.status}`,
    );
    return {
      run: store.getGateRun(runId),
      executed: true,
      blockedReason: null,
    };
  }

  /**
   * One polling pass. Detects the ready-for-review edge per PR, then evaluates
   * every rule watching that repo.
   */
  async function poll(maxConcurrent: number): Promise<void> {
    const rules = store.listRules().filter((rule) => rule.enabled);
    const gates = store.listGates().filter((gate) => gate.enabled);
    const repos = [
      ...new Set([
        ...rules.map((rule) => rule.repo),
        ...gates.map((gate) => gate.repo),
      ]),
    ];

    for (const repo of repos) {
      let pullRequests: PullRequest[];
      try {
        pullRequests = await waitForWork(() => gh.listOpenPullRequests(repo));
      } catch (error) {
        watcherSignal?.throwIfAborted();
        bb.log.warn(
          `poll failed for ${repo}: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }

      // First pass over a repo only records what is already open, so enabling a
      // rule never reviews the backlog. Every later unseen PR is genuinely new.
      const repoBootstrapped = store.isBootstrapped(repo);
      if (!repoBootstrapped && rules.some((candidate) => candidate.repo === repo)) {
        bb.log.info(
          `bootstrapping ${repo}: recording ${pullRequests.length} open PR(s) as backlog`,
        );
      }

      const repoRules = rules.filter((candidate) => candidate.repo === repo);
      const repoGates = gates.filter((candidate) => candidate.repo === repo);
      for (const pending of store.listDeferredReviews(repo)) {
        if (!pullRequests.some(pr => pr.number === pending.prNumber && !pr.isDraft)) {
          store.atomic(() => store.discardDeferredReview(
            pending.ruleId, repo, pending.prNumber, "pull request closed or returned to draft",
          ));
        }
      }

      for (const pullRequest of pullRequests) {
        const { number: prNumber, headRefOid: headSha } = pullRequest;
        const observedAt = Date.now();
        store.atomic(() => {
          const triggers = computeTriggers({
            seen: store.getSeen(repo, prNumber),
            isDraft: pullRequest.isDraft,
            headSha,
            repoBootstrapped,
          });
          for (const rule of repoRules) {
            const trigger = triggers.find(candidate => rule.triggers.includes(candidate));
            if (trigger !== undefined) store.deferReview(rule.id, repo, prNumber, trigger, headSha, observedAt);
          }
          // A reload cannot consume a head edge without first recording its work.
          store.markSeen(repo, prNumber, headSha, pullRequest.isDraft, observedAt);
        });
        if (!pullRequest.isDraft) {
          for (const gate of repoGates) {
            await dispatchGate(gate, pullRequest);
          }
        }
        const pendingRules = repoRules.filter(rule => store.getDeferredReview(rule.id, repo, prNumber) !== null);
        if (pendingRules.length === 0) continue;
        const filesAvailable = await hydrateFiles(pendingRules, repo, pullRequest);
        for (const rule of pendingRules) {
          if (!filesAvailable && needsFileList(rule)) continue;
          await dispatchDeferred(rule, pullRequest, maxConcurrent);
        }
      }

      store.markBootstrapped(repo, Date.now());
    }
    for (const run of store.listReviewCleanupRuns()) await finalizeRun(run);
  }

  async function dispatchDeferred(observedRule: Rule, pullRequest: PullRequest, maxConcurrent: number): Promise<void> {
    const { number: prNumber, headRefOid: headSha } = pullRequest;
    const rule = store.getRule(observedRule.id);
    if (rule === null || rule.repo !== observedRule.repo || rule.updatedAt !== observedRule.updatedAt) return;
    const ruleId = rule.id;
    let pending = store.getDeferredReview(ruleId, rule.repo, prNumber);
    if (pending === null) return; // An explicit dispatch may have consumed it.
    if (pending.headSha !== null && pending.headSha !== headSha) {
      // A single-PR lookup may have seen a push before the repo list caught up.
      // Don't recreate the old wait from the older list response.
      const latest = await waitForWork(() => gh.getPullRequest(rule.repo, prNumber));
      if (latest.headRefOid !== headSha || store.getRule(ruleId)?.updatedAt !== rule.updatedAt) return;
      pending = store.getDeferredReview(ruleId, rule.repo, prNumber);
      if (pending === null) return;
      store.deferReview(ruleId, rule.repo, prNumber, pending.trigger, headSha, Date.now());
      pending = store.getDeferredReview(ruleId, rule.repo, prNumber)!;
    }
    const { trigger, waiting } = pending;
    const result = evaluateRule(rule, pullRequest, trigger);
    const replaced = waiting !== null && waiting.headSha !== headSha;
    if (!result.matched) {
      const detail = replaced ? supersededBy(headSha) : result.reason;
      store.atomic(() => store.discardDeferredReview(ruleId, rule.repo, prNumber, detail));
      if (result.blockedByTrust) recordSkip(rule, pullRequest, result.reason);
      if (waiting !== null || result.blockedByTrust) announce();
      return;
    }

    if (trigger === "new_commits" && rule.settleMinutes > 0 &&
        !store.hasSettlingDuplicate(ruleId, rule.repo, prNumber, headSha, rule.dedupe, rule.mode)) {
      let current = waiting;
      if (current === null || replaced || current.mode !== rule.mode) {
        const next = {
          ...newRun(rule, pullRequest, "waiting"),
          detail: "waiting to settle",
          startedAt: pending.firstObservedAt ?? Date.now(),
        };
        store.atomic(() => {
          if (waiting !== null) {
            store.discardDeferredReview(ruleId, rule.repo, prNumber,
              replaced ? supersededBy(headSha) : "rule mode changed while waiting");
            store.deferReview(ruleId, rule.repo, prNumber, trigger, headSha, next.startedAt);
          }
          store.insertRun(next);
          store.attachWaitingRun(next);
        });
        current = next;
        announce();
      }
      if (store.getCheckRunId(current.id) === null) await reportCheck("queued", current);
      if (Date.now() - current.startedAt < rule.settleMinutes * 60_000) return;
    }

    if (inFlight.size >= maxConcurrent) {
      // The replacement can take the slot it will free, but not if dedupe
      // rejects it or the old thread is already finishing.
      const replacesInFlight = store.listOlderActiveRuns({ ruleId, repo: rule.repo, prNumber, headSha }).some(run =>
        inFlight.has(run.id) && run.threadId !== null && !finalizing.has(run.threadId));
      if (!replacesInFlight) return;
    }
    await dispatch(rule, pullRequest, { trigger });
  }

  async function drainProvisioningQueue(values: Awaited<ReturnType<typeof readSettings>>) {
    const provisions = store.listProvisioning();
    await Promise.all(provisions.flatMap(({ run, waiting }) =>
      waiting === null && run.threadId !== null ? [observeProvisioningEnd(run.threadId, true)] : [],
    ));
    for (const { run, hostId, waiting } of provisions) {
      if (waiting === null || !store.isWaitingForProvisioning(run.id)) continue;
      if (!store.canProvision(hostId, values.maxProvisionsPerHost)) continue;
      if (waiting.trigger !== "manual" && inFlight.size >= values.maxConcurrent) continue;
      try {
        const rule = store.getRule(run.ruleId);
        if (rule === null || rule.repo !== run.repo || rule.mode !== run.mode || rule.name !== run.ruleName ||
            (waiting.reviewInputs?.incremental && rule.request?.projectId !== waiting.reviewInputs.incremental.projectId)) {
          await discardProvisionWait(run, "rule changed while waiting for provisioning");
          continue;
        }
        const pullRequest = await waitForWork(() => gh.getPullRequest(run.repo, run.prNumber));
        if (pullRequest.isClosed) {
          await discardProvisionWait(run, "pull request closed while waiting for provisioning");
          continue;
        }
        if (pullRequest.headRefOid !== run.headSha) {
          const replacement = waiting.trigger !== "manual" && !pullRequest.isDraft
            ? { headSha: pullRequest.headRefOid, trigger: waiting.trigger }
            : undefined;
          await discardProvisionWait(run, supersededBy(pullRequest.headRefOid), replacement);
          continue;
        }
        if (!waiting.force || needsIsolation(rule)) {
          if (!await hydrateFiles([rule], run.repo, pullRequest)) continue;
          const match = evaluateRule(rule, pullRequest, waiting.trigger, waiting);
          if (!match.matched) {
            await discardProvisionWait(run, match.reason);
            continue;
          }
        }
        // A retarget while queued moves the merge base; the cached range no longer fits.
        const baseRefOid = waiting.reviewInputs === undefined ? null : await waitForWork(() =>
          gh.resolveMergeBase(run.repo, pullRequest.baseRefName, pullRequest.headRefOid));
        if (!store.isWaitingForProvisioning(run.id) || store.getRule(rule.id)?.updatedAt !== rule.updatedAt) continue;
        const baseMoved = baseRefOid !== waiting.reviewInputs?.baseRefOid;
        if (baseMoved && waiting.reviewInputs?.incremental) {
          const scopeNote = formatIncrementalMiss("base_moved",
            `PR merge base moved from ${waiting.reviewInputs.baseRefOid} to ${baseRefOid} while waiting for provisioning`);
          store.setScopeNote(run.id, scopeNote);
          bb.log.info(`run ${run.id}: ${rule.name} for ${run.repo}#${run.prNumber} at ${run.headSha} review scope ${scopeNote}`);
        }
        await startReview(rule, pullRequest, run, baseMoved ? { ...waiting, reviewInputs: undefined } : waiting, values, false);
      } catch (error) {
        watcherSignal?.throwIfAborted();
        bb.log.warn(`could not resume review ${run.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  async function waitForNextPoll(pollSeconds: number): Promise<void> {
    const pollAt = Date.now() + pollSeconds * 1_000;
    while (Date.now() < pollAt) {
      if (provisionDrainRequested) {
        provisionDrainRequested = false;
        await drainProvisioningQueue(await readSettings());
      } else {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await waitForWork(() => new Promise<void>(resolve => {
            wakeProvisionDrain = resolve;
            timer = setTimeout(resolve, Math.max(0, pollAt - Date.now()));
          }));
        } finally {
          clearTimeout(timer);
          wakeProvisionDrain = undefined;
        }
      }
    }
  }

  function releaseProvision(runId: string): void {
    if (!store.clearProvisioning(runId)) return;
    provisionDrainRequested = true;
    wakeProvisionDrain?.();
  }

  async function discardProvisionWait(run: Run, detail: string, replacement?: { headSha: string; trigger: Trigger }) {
    if (!store.isWaitingForProvisioning(run.id)) return;
    store.atomic(() => {
      store.clearProvisioning(run.id);
      store.updateRun(run.id, { status: "skipped", detail });
      if (replacement !== undefined &&
          store.getDeferredReview(run.ruleId, run.repo, run.prNumber)?.headSha !== replacement.headSha) {
        store.deferReview(run.ruleId, run.repo, run.prNumber, replacement.trigger, replacement.headSha, Date.now());
      }
    });
    announce();
    await finalizeRun({ ...run, status: "skipped", detail });
  }

  async function observeProvisioningEnd(threadId: string, reconcile = false): Promise<void> {
    if (watcherSignal?.aborted) return;
    const runId = store.findProvisioningRun(threadId);
    if (runId === null) return;
    try {
      const [event] = await waitForWork(() => bb.sdk.threads.events.list({
        threadId, types: ["system/thread-provisioning"], order: "desc", limit: "1",
      }));
      if (event?.type === "system/thread-provisioning" && event.data.status !== "active") {
        releaseProvision(runId);
      } else if (reconcile) {
        const thread = await waitForWork(() => bb.sdk.threads.get({ threadId }));
        if (reviewThreadOutcome(thread).kind !== "running") releaseProvision(runId);
      }
    } catch (error) {
      if (watcherSignal?.aborted) return;
      bb.log.warn(`could not read provisioning state of ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // A pre-start thread can fail or be stopped before BB writes a provisioning
  // row. Its terminal lifecycle event still releases the reservation.
  function releaseTerminatedProvision(threadId: string): void {
    const runId = store.findProvisioningRun(threadId);
    if (runId !== null) releaseProvision(runId);
  }

  bb.events.on("experimental_thread.events", ({ thread }) => {
    if (thread.originPluginId === bb.pluginId) return observeProvisioningEnd(thread.id);
  });

  // --- verification ------------------------------------------------------

  // Host delivers thread.idle/failed on setImmediate; that can beat spawn's
  // HTTP response, so finishRun stashes until dispatch stores threadId.
  const pendingFinish = new Map<
    string,
    { finalMessage: string | null; noVerdict: string | null }
  >();

  // provider-retry and SlopCop both observe a failed turn. Correlate the
  // failed request with the public retry row so dispatching that row cannot
  // erase the evidence before thread.failed arrives.
  const RETRY_QUEUE_GRACE_MS = 1_000;
  type QueueEntry = PluginThreadEventPayloads["message.queued"]["entry"];
  const failedRequestByThread = new Map<string, string>();
  const preservedRequestByThread = new Map<string, string>();
  const retriedRequestsByThread = new Map<string, Set<string>>();
  const retryQueueWaiters = new Map<
    string,
    {
      promise: Promise<boolean>;
      timer: ReturnType<typeof setTimeout>;
      resolve: (queued: boolean) => void;
    }
  >();
  const finalizing = new Map<string, Promise<void>>();
  const queuedCommitFinish = new Map<
    string,
    { finalMessage: string | null; noVerdict: string | null }
  >();
  const activeCommitInput = new Map<
    string,
    { finalMessage: string | null; noVerdict: string | null }
  >();

  function retryKey(threadId: string, requestId: string): string {
    return `${threadId}\u0000${requestId}`;
  }

  function settleRetryQueueWaiter(
    threadId: string,
    requestId: string,
    queued: boolean,
  ): void {
    const key = retryKey(threadId, requestId);
    const waiter = retryQueueWaiters.get(key);
    if (waiter === undefined) return;
    clearTimeout(waiter.timer);
    retryQueueWaiters.delete(key);
    waiter.resolve(queued);
  }

  function noteRetry(entry: QueueEntry): void {
    if (entry.payload.kind !== "retry") return;
    const requestId = entry.payload.retryOfTurnRequestId;
    const requests = retriedRequestsByThread.get(entry.threadId) ?? new Set();
    requests.add(requestId);
    retriedRequestsByThread.set(entry.threadId, requests);
    settleRetryQueueWaiter(entry.threadId, requestId, true);
  }

  function hasRetry(threadId: string, requestId: string): boolean {
    return retriedRequestsByThread.get(threadId)?.has(requestId) ?? false;
  }

  async function readRetryQueue(
    threadId: string,
    requestId: string,
  ): Promise<boolean> {
    try {
      const entries = await waitForWork(() => bb.sdk.threads.queue.list({ threadId }));
      for (const entry of entries) {
        noteRetry(entry);
      }
      return retriedRequestsByThread.get(threadId)?.has(requestId) ?? false;
    } catch (error) {
      watcherSignal?.throwIfAborted();
      bb.log.warn(
        `could not inspect retry queue for ${threadId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return false;
  }

  /**
   * Whether the thread's queue still holds a retry. The correlated check needs
   * the failed request id, which no longer exists after a restart, so the
   * reconcile pass asks the weaker question the persistent queue can answer.
   */
  async function retryQueuedFor(threadId: string): Promise<boolean> {
    try {
      const entries = await waitForWork(() => bb.sdk.threads.queue.list({ threadId }));
      return entries.some((entry) => entry.payload.kind === "retry");
    } catch (error) {
      watcherSignal?.throwIfAborted();
      bb.log.warn(
        `could not inspect retry queue for ${threadId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }

  async function retryExistsFor(
    threadId: string,
    requestId: string,
  ): Promise<boolean> {
    if (hasRetry(threadId, requestId)) return true;
    if (await readRetryQueue(threadId, requestId)) return true;
    if (hasRetry(threadId, requestId)) return true;

    const key = retryKey(threadId, requestId);
    const existing = retryQueueWaiters.get(key);
    if (existing !== undefined) return existing.promise;

    let settle!: (queued: boolean) => void;
    const promise = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    const timer = setTimeout(() => {
      retryQueueWaiters.delete(key);
      settle(false);
    }, RETRY_QUEUE_GRACE_MS);
    retryQueueWaiters.set(key, { promise, timer, resolve: settle });
    const queued = await promise;
    return queued || hasRetry(threadId, requestId) || readRetryQueue(threadId, requestId);
  }

  function clearFailureCorrelation(threadId: string): void {
    failedRequestByThread.delete(threadId);
    preservedRequestByThread.delete(threadId);
    retriedRequestsByThread.delete(threadId);
  }

  bb.onDispose(() => {
    for (const waiter of retryQueueWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve(false);
    }
    retryQueueWaiters.clear();
  });

  bb.events.on("turn.failed", (event) => {
    retriedRequestsByThread.delete(event.threadId);
    failedRequestByThread.set(event.threadId, event.requestId);
    preservedRequestByThread.delete(event.threadId);
  });

  bb.events.on("message.queued", ({ entry }) => noteRetry(entry));
  bb.events.on("message.dispatched", ({ entry }) => noteRetry(entry));

  function isReviewInProgress(run: Run): boolean {
    return run.status === "dispatched" || run.status === "reviewing";
  }

  const runCleanup = new Map<string, Promise<void>>();

  function finalizeRun(run: Run): Promise<void> {
    const existing = runCleanup.get(run.id);
    if (existing !== undefined) return existing;
    const cleanup = finalizeRunOnce(run).finally(() => runCleanup.delete(run.id));
    runCleanup.set(run.id, cleanup);
    return cleanup;
  }

  async function finalizeRunOnce(run: Run): Promise<void> {
    if (store.getRun(run.id)?.finishedAt !== null) return;
    const superseded = run.detail?.startsWith(SUPERSEDED_DETAIL) === true;
    const awaitingCleanup = superseded || run.status === "skipped" ||
      run.status === "no_pr_changes" || run.detail === WAITING_CANCELLED_DETAIL;
    let threadId = run.threadId;
    let stopped = true;
    if (superseded && threadId !== null) stopped = await stopReviewThread(threadId);
    const reported = await reportCheck("complete", run);
    if (superseded && threadId === null) {
      threadId = store.getRun(run.id)?.threadId ?? null;
      if (threadId !== null) stopped = await stopReviewThread(threadId);
      else if (spawning.has(run.id)) return;
    }
    if (!stopped) return;
    if (threadId !== null) await waitForWork(() => archiveReviewThread(bb, threadId));
    // Reload and later polls retry terminal check writes for obsolete heads.
    if (reported || !awaitingCleanup) {
      store.updateRun(run.id, { finishedAt: Date.now() });
      announce();
    }
  }

  async function finishRunOnce(
    threadId: string,
    finalMessage: string | null,
    noVerdict: string | null,
    recoverLiveOutput = false,
  ): Promise<void> {
    const run = store.findRunByThread(threadId);
    if (run === null) {
      pendingFinish.set(threadId, { finalMessage, noVerdict });
      return;
    }
    if (run.finishedAt !== null) return;
    if (!isReviewInProgress(run)) {
      await finalizeRun(run);
      return;
    }
    inFlight.delete(run.id);

    const runVerify = () =>
      verifyLive({
        gh,
        repo: run.repo,
        prNumber: run.prNumber,
        ruleName: run.ruleName,
        otherRuleNames: otherRuleNames(run),
        isRecordedRun: (id) => store.getRun(id) !== null,
        runId: run.id,
        startedAt: run.startedAt,
        authenticatedLogin: ghLogin,
      });
    const stillOpen = () => {
      const current = store.getRun(run.id);
      return current !== null && isReviewInProgress(current) && current.threadId === threadId;
    };
    const incompleteComments = async () => {
      try {
        const verified = await waitForWork(runVerify);
        return verified.comments.filter(comment => comment.attribution === "marker");
      } catch (error) {
        watcherSignal?.throwIfAborted();
        bb.log.warn(`could not record incomplete run ${run.id} comments: ${error instanceof Error ? error.message : String(error)}`);
        return store.listComments(run.id);
      }
    };
    try {
      const readFinalMessage = (raw: string | null) => {
        const { message, refusedEvidence } = readReviewMessage(threadId, raw);
        finalMessage = message;
        return incompleteReviewReason(message) ?? refusedEvidence;
      };
      const finishIncomplete = async (detail: string) => {
        if (await goOnRun(run, detail) || !stillOpen()) return;
        store.updateRun(run.id, { status: "incomplete", detail: withFirstAttempt(run.id, detail), finishedAt: null });
        announce();
        if (run.mode !== "live") return;
        const comments = await incompleteComments();
        store.replaceComments(run.id, comments);
        store.updateRun(run.id, { commentCount: comments.length });
        announce();
      };
      // The thread ended, errored, was retired, or was cancelled before
      // producing anything to verify. That is `cancelled`, however it happened
      // and whenever SlopCop learned of it: `failed` belongs to a review that
      // produced a result and then failed on it.
      if (noVerdict !== null) {
        if (await goOnRun(run, noVerdict)) return;
        if (!stillOpen()) return;
        store.updateRun(run.id, {
          status: "cancelled",
          detail: noVerdict === CANCELLED_DETAIL ? noVerdict : withFirstAttempt(run.id, noVerdict),
          finishedAt: null,
        });
        announce();
        return;
      }
      // A recovered live run's message is read below, only if it is still needed.
      const incomplete = recoverLiveOutput ? null : readFinalMessage(finalMessage);
      if (incomplete !== null) return await finishIncomplete(incomplete);

      const result =
        run.mode === "shadow"
          ? await (async () => {
              if (!finalMessage?.includes(PRE_EXISTING_FINDINGS_HEADING) &&
                  !finalMessage?.includes(RESOLVED_FINDINGS_HEADING)) return verifyShadow({ runId: run.id, finalMessage });
              const summary = await checkedSummary(run, await readCarry(run), finalMessage);
              return verifyShadow({ runId: run.id, finalMessage: summary?.body ?? finalMessage });
            })()
          : await (async () => {
              const hasMarkedSummary = (result: VerifyResult) => result.comments.some(
                comment => comment.kind === "summary" && comment.attribution === "marker",
              );
              const incompleteResult = async (detail: string) =>
                ({ status: "incomplete" as const, detail, comments: await incompleteComments() });
              /** The reviewer's own result cannot be used; another reviewer may do better. */
              const unusableResult = async (detail: string) =>
                await goOnRun(run, detail) ? null : incompleteResult(withFirstAttempt(run.id, detail));
              const verified = await waitForWork(() => runVerify());
              // Summaries are re-read here, not kept from dispatch, so a
              // restarted or recovered run still accounts for every finding.
              // An older run of this rule still publishing goes first, so its
              // findings are in the history this run reads.
              await waitForOlderFinalizers(run, threadId);
              const read = await readCarry(run);
              if (recoverLiveOutput && ownSummaryComment(run, read) === undefined) {
                try {
                  finalMessage = (await waitForWork(() => bb.sdk.threads.output({ threadId }))).output;
                } catch (error) {
                  watcherSignal?.throwIfAborted();
                  bb.log.warn(`could not read recovered run ${run.id}: ${error instanceof Error ? error.message : String(error)}`);
                }
                const incomplete = readFinalMessage(finalMessage);
                if (incomplete !== null) return unusableResult(incomplete);
              }
              if (hasMarkedSummary(verified)) {
                if (read.carried.length === 0 && run.previousVerifiedHead === null &&
                    !ownSummaryComment(run, read)?.body.includes(PRE_EXISTING_FINDINGS_HEADING)) return verified;
                const amended = await amendPostedSummary(run, read, verified, () => waitForWork(() => runVerify()));
                if (amended !== null) return amended;
                if (read.carried.length === 0) return verified;
              }
              const marker = parseMarker(finalMessage ?? "");
              if (marker?.kind !== "summary" || !markerBelongsToRule(marker, run.ruleName)) {
                return unusableResult("the review ended without a usable final message");
              }
              const inline = takeInlineFindings(finalMessage!);
              if (inline.unreadable) return unusableResult("the final message's list of line findings could not be read");
              const stale = await staleReviewReason(run);
              if (stale !== null) return incompleteResult(stale);
              const unanchored = await postInlineFindings(run, read, inline.findings, stillOpen);
              if (!stillOpen()) return null;
              const summary = await checkedSummary(run, read, addOffDiffFindings(inline.body, unanchored));
              const summaryNeeded = summary !== null && (summary.hasOffDiffFindings || summary.hasPreExistingFindings ||
                read.carried.length > 0 || inline.findings.length === 0);
              if (!stillOpen()) return null;
              if (summaryNeeded) {
                await waitForWork(() => gh.request(
                  "POST",
                  `repos/${run.repo}/issues/${run.prNumber}/comments`,
                  { body: summary.body },
                ));
                bb.log.info(`run ${run.id}: posted the ${summary.hasOffDiffFindings ? "off-diff findings" : "no-findings summary"}`);
              }
              const published = await waitForWork(() => runVerify());
              // Reads can lag a newly posted comment.
              const expected = inline.findings.length - unanchored.length + (summaryNeeded ? 1 : 0);
              if (published.comments.length >= expected) return published;
              await sleep(4_000, watcherSignal);
              return waitForWork(() => runVerify());
            })();
      // The deadline or a newer head ended this run while it was publishing.
      if (result === null || !stillOpen()) return;

      store.replaceComments(run.id, result.comments);
      store.updateRun(run.id, {
        status: result.status,
        detail: result.detail,
        commentCount: result.comments.length,
        finishedAt: null,
      });
      announce();
      bb.log.info(
        `run ${run.id} (${run.ruleName} #${run.prNumber}) -> ${result.status}`,
      );
    } catch (error) {
      watcherSignal?.throwIfAborted();
      const detail = error instanceof Error ? error.message : String(error);
      if (stillOpen()) store.updateRun(run.id, {
        status: "failed",
        detail,
        finishedAt: null,
      });
      announce();
      bb.log.error(
        `verification failed: ${detail}`,
      );
    } finally {
      const selected = store.getRun(run.id);
      if (selected !== null && !isReviewInProgress(selected) && !watcherSignal?.aborted) {
        await finalizeRun(selected);
      }
    }
  }

  /**
   * The final message without the refusal statement. `refusedEvidence` is set
   * when a request of this review was refused and the reviewer neither stated
   * that it read the required evidence another way nor ended incomplete.
   */
  function readReviewMessage(threadId: string, raw: string | null): { message: string | null; refusedEvidence: string | null } {
    const { acknowledged, message } = splitRefusalAck(raw);
    const refused = store.listRefusals(threadId);
    return {
      message,
      refusedEvidence: refused.length === 0 || acknowledged || incompleteReviewReason(message) !== null ? null
        : `${refused.length} request(s) were refused and the review did not confirm it read the required evidence another way: ${refused[0]}`,
    };
  }

  /** Why this run's findings no longer describe the PR, or null when its head and merge base are current. */
  async function staleReviewReason(run: Run): Promise<string | null> {
    const pullRequest = await waitForWork(() => gh.getPullRequest(run.repo, run.prNumber));
    if (pullRequest.headRefOid !== run.headSha) {
      // A rule that also listens for new commits picks the new head up itself.
      const rule = store.getRule(run.ruleId);
      if (rule !== null && !pullRequest.isClosed && !pullRequest.isDraft &&
          rule.triggers.includes("ready_for_review") && !rule.triggers.includes("new_commits")) {
        store.deferReview(rule.id, run.repo, run.prNumber, "ready_for_review", pullRequest.headRefOid, Date.now());
      }
      return `the PR head moved to ${pullRequest.headRefOid} during the review`;
    }
    const base = store.getReviewBase(run.id);
    // A merged PR's base branch contains its head, so the comparison means nothing then.
    if (base === null || pullRequest.isClosed) return null;
    const current = await waitForWork(() => gh.resolveMergeBase(run.repo, pullRequest.baseRefName, run.headSha));
    return current === base ? null : `the PR merge base moved from ${base} to ${current} during the review`;
  }

  /** Posts each line finding and returns those GitHub cannot anchor. Safe to repeat after an interrupted publish. */
  async function postInlineFindings(
    run: Run, read: CarryRead, findings: CarriedFinding[], stillOpen: () => boolean,
  ): Promise<CarriedFinding[]> {
    const unanchored: CarriedFinding[] = [];
    for (const finding of findings) {
      if (!stillOpen()) break;
      const comment = inlineCommentRequest(finding, { rule: run.ruleName, run: run.id, sha: run.headSha });
      if (read.inline.some(posted => posted.author === ghLogin && posted.path === comment.path &&
          posted.body.trim() === comment.body)) continue;
      try {
        await waitForWork(() => gh.request("POST", `repos/${run.repo}/pulls/${run.prNumber}/comments`, comment));
      } catch (error) {
        watcherSignal?.throwIfAborted();
        if (!isAnchorFailure(error)) throw error;
        unanchored.push(finding);
      }
    }
    return unanchored;
  }

  interface CarryRead {
    issues: GhComment[];
    reviews: GhComment[];
    inline: GhComment[];
    carried: CarriedFinding[];
  }

  async function requireReviewLogin(): Promise<string> {
    ghLogin ??= await waitForWork(() => gh.authenticatedLogin());
    if (ghLogin === null) throw new Error("could not identify SlopCop's GitHub account to verify findings");
    return ghLogin;
  }

  /** This PR's summaries and earlier unresolved findings. */
  async function readCarry(
    run: Run, options: { before?: number; includeCurrent?: boolean } = {},
  ): Promise<CarryRead> {
    const { before, includeCurrent } = options;
    const author = await requireReviewLogin();
    const [issues, reviews, inline] = await waitForWork(() => Promise.all([
      gh.listIssueComments(run.repo, run.prNumber),
      gh.listReviews(run.repo, run.prNumber),
      gh.listReviewComments(run.repo, run.prNumber),
    ]));
    const history = [...issues, ...reviews, ...inline].filter(comment => before === undefined || comment.createdAt < before);
    const earlierInline = inline.filter(comment => before === undefined || comment.createdAt < before);
    const excluded = includeCurrent ? "" : run.id;
    const carried = collectCarriedFindings(history, run.ruleName, {
      excludeRunId: excluded, author, baseForRun: store.getReviewBase,
    });
    return { issues, reviews, inline: earlierInline, carried };
  }

  function buildSummary(
    run: Run, read: CarryRead, finalMessage: string | null,
    evidence?: { baseline: Set<string>; resolved: Set<string> },
  ) {
    return summaryToPost({
      rule: run.ruleName,
      runId: run.id,
      sha: run.headSha,
      baseSha: store.getReviewBase(run.id),
      finalMessage,
      carried: read.carried,
      isFollowUp: run.previousVerifiedHead !== null,
      evidence,
    });
  }

  async function checkedSummary(run: Run, read: CarryRead, body: string | null) {
    const marker = parseMarker(body ?? "");
    if (!body || marker?.kind !== "summary" || marker.run !== run.id ||
        marker.sha !== run.headSha || !markerBelongsToRule(marker, run.ruleName)) {
      return buildSummary(run, read, body, { baseline: new Set(), resolved: new Set() });
    }
    const base = store.getReviewBase(run.id);
    const lines = body.split(/\r?\n/);
    const markerLine = lines.findIndex(line => line.includes("<!-- slopcop:"));
    const baselineClaims = findSection(lines, PRE_EXISTING_FINDINGS_HEADING, markerLine)?.items ?? [];
    const readFile = snapshotFiles(gh, run.repo);
    const baseline = new Set<string>();
    for (const finding of baselineClaims) {
      if (await waitForWork(() => hasBaselineEvidence(readFile, base, finding))) baseline.add(finding.text);
    }
    const listed = summaryFindings(body, null);
    const fixed: CarriedFinding[] = [];
    for (const { finding, original } of uniqueFixClaims(listed.open, listed.resolved, read.carried)) {
      if (await waitForWork(() => hasFixEvidence(readFile, run.headSha, finding, original))) fixed.push(finding);
    }
    const resolved = fixed.length === 0 ? new Set<string>() : await markFixedComments({
      gh: {
        request: (method, endpoint, data) => waitForWork(() => gh.request(method, endpoint, data)),
        getPullRequest: (repo, number) => waitForWork(() => gh.getPullRequest(repo, number)),
      },
      repo: run.repo,
      prNumber: run.prNumber,
      rule: run.ruleName,
      runId: run.id,
      head: run.headSha,
      login: await requireReviewLogin(),
      inline: read.inline,
      fixed,
      shadow: run.mode === "shadow",
      isRecordedInline: (id, commentId, sha) => {
        const earlier = store.getRun(id);
        return earlier !== null && earlier.repo === run.repo && earlier.prNumber === run.prNumber &&
          earlier.ruleId === run.ruleId && earlier.headSha === sha &&
          store.listComments(id).some(comment =>
            comment.githubId === commentId && comment.kind === "inline" && comment.attribution === "marker");
      },
      onError: error => bb.log.warn(`run ${run.id}: could not mark review comments fixed: ${String(error)}`),
    });
    return buildSummary(run, read, body, { baseline, resolved });
  }

  async function waitForOlderFinalizers(run: Run, threadId: string): Promise<void> {
    const older = [...finalizing].flatMap(([otherThread, promise]) => {
      if (otherThread === threadId) return [];
      const other = store.findRunByThread(otherThread);
      const isOlder = other !== null &&
        other.ruleId === run.ruleId && other.repo === run.repo && other.prNumber === run.prNumber &&
        (other.startedAt < run.startedAt || (other.startedAt === run.startedAt && other.id < run.id));
      return isOlder ? [promise] : [];
    });
    await waitForWork(() => Promise.allSettled(older));
  }

  function isRunSummary(run: Run, comment: GhComment): boolean {
    const marker = parseMarker(comment.body);
    return marker?.kind === "summary" && marker.run === run.id;
  }

  function ownSummaryComment(run: Run, read: CarryRead): GhComment | undefined {
    return [...read.issues, ...read.reviews].find(comment =>
      ghLogin !== null && comment.author === ghLogin && isRunSummary(run, comment));
  }

  /**
   * The reviewer posted this run's summary itself. Edit that comment to add
   * any carried finding it left out, and to put the off-diff heading where
   * the gate reads it: the gate reads one summary per head, so a second
   * summary would not do.
   */
  async function amendPostedSummary(
    run: Run,
    read: CarryRead,
    verified: VerifyResult,
    reverify: () => Promise<VerifyResult>,
  ): Promise<VerifyResult | null> {
    const posted = ownSummaryComment(run, read);
    const issue = posted !== undefined && read.issues.includes(posted);
    if (posted === undefined) {
      // Only another account's copy: this run has no summary of its own yet.
      if ([...read.issues, ...read.reviews].some(comment => isRunSummary(run, comment))) return null;
      throw new Error("this run's summary was verified but missing from the read that checks carried off-diff findings");
    }
    const amended = await checkedSummary(run, read, posted.body);
    if (amended === null || amended.body === posted.body.trim()) return verified;
    await waitForWork(() => issue
      ? gh.request("PATCH", `repos/${run.repo}/issues/comments/${posted.id}`, { body: amended.body })
      : gh.request("PUT", `repos/${run.repo}/pulls/${run.prNumber}/reviews/${posted.id}`, { body: amended.body }));
    bb.log.info(
      amended.appended > 0
        ? `run ${run.id}: edited the posted summary to carry ${amended.appended} more off-diff finding(s)`
        : `run ${run.id}: edited the posted follow-up summary to strip non-must-fix notes`,
    );
    return reverify();
  }

  // --- unattended reviews ---------------------------------------------------
  //
  // Nobody answers a review thread. Every request it raises is refused as soon
  // as BB announces it, and a sweep refuses any the event did not reach and ends
  // reviews that are past their deadline. Neither waits for GitHub or polling.

  const SUPERVISE_MS = 15_000;
  const SUPERVISE_CALL_TIMEOUT_MS = 30_000;
  /** How long past its deadline a finished thread may take to be recorded and published. */
  const PUBLISH_GRACE_MS = 2 * 60_000;
  const MAX_THREAD_DEPTH = 8;
  const refusing = new Set<string>();
  let watcherStartedAt = 0;

  /** One BB call that cannot hold up the reviews after it. */
  async function bounded<T>(work: () => PromiseLike<T>): Promise<T> {
    const budget = createBoundedSignal(providerEnvDispose.signal, SUPERVISE_CALL_TIMEOUT_MS);
    try {
      return await raceWithAbort(work(), budget.signal);
    } finally {
      budget.dispose();
    }
  }

  const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

  /** The review thread a request belongs to: the topmost SlopCop thread above the asking one, or itself. */
  async function reviewThreadOf(thread: { id: string; originPluginId?: string | null; parentThreadId?: string | null }): Promise<string | null> {
    let current = thread;
    let review: string | null = null;
    for (let depth = 0; depth < MAX_THREAD_DEPTH; depth += 1) {
      // A subagent may carry the plugin's ID too, so keep climbing.
      if (current.originPluginId === bb.pluginId) review = current.id;
      const parent = current.parentThreadId;
      if (parent == null) break;
      current = await bounded(() => bb.sdk.threads.get({ threadId: parent }));
    }
    return review;
  }

  async function refuseRequest(reviewThreadId: string, request: PendingRequest): Promise<void> {
    if (request.status !== "pending" || refusing.has(request.id)) return;
    refusing.add(request.id);
    const target = { threadId: request.threadId, interactionId: request.id };
    const description = describeRequest(request);
    try {
      // Recorded first, so a review that ends right after the refusal is still held to it.
      store.recordRefusal({ interactionId: request.id, threadId: reviewThreadId, request: description });
      if (request.payload.kind === "approval" && request.payload.availableDecisions?.includes("deny")) {
        await bounded(() => bb.sdk.threads.interactions.resolve({ ...target, resolution: { decision: "deny" } }));
      } else {
        await bounded(() => bb.sdk.threads.interactions.cancel(target));
      }
      bb.log.info(`refused a request from review thread ${reviewThreadId}: ${description}`);
    } catch (error) {
      if (isPluginDisposing()) return;
      const latest = await bounded(() => bb.sdk.threads.interactions.get(target)).catch(() => null);
      if (latest !== null && latest.status !== "pending") return;
      await endReviewIncomplete(reviewThreadId, `a request could not be refused (${messageOf(error)}): ${description}`);
    } finally {
      refusing.delete(request.id);
    }
  }

  bb.events.on("interaction.pending", async ({ thread, interaction }) => {
    try {
      const reviewThreadId = await reviewThreadOf(thread);
      if (reviewThreadId !== null) await refuseRequest(reviewThreadId, interaction as PendingRequest);
    } catch (error) {
      if (isPluginDisposing()) return;
      bb.log.warn(`could not refuse a request on ${thread.id}: ${messageOf(error)}`);
    }
  });

  async function reviewTree(threadId: string): Promise<string[]> {
    try {
      const { threads } = await bounded(() => bb.sdk.threads.experimental_listDescendants({
        threadIds: [threadId], includeHidden: true,
      }));
      return [threadId, ...threads.flatMap(entry => entry.descendantIds)];
    } catch (error) {
      if (!isPluginDisposing()) bb.log.warn(`could not list the subagents of ${threadId}: ${messageOf(error)}`);
      return [threadId];
    }
  }

  async function stopReviewTree(threadId: string): Promise<void> {
    await Promise.all((await reviewTree(threadId)).map(id =>
      bounded(() => stopReviewThread(id)).catch(() => undefined)));
  }

  /** Stops a review thread and its subagents, then archives it, which retires its worktree. */
  async function retireReviewThread(threadId: string): Promise<void> {
    await stopReviewTree(threadId);
    await bounded(() => archiveReviewThread(bb, threadId)).catch(() => undefined);
  }

  /** Records `incomplete` before anything is stopped, so the stop's own events cannot replace it. */
  async function endRunIncomplete(run: Run, detail: string): Promise<void> {
    const current = store.getRun(run.id);
    if (current === null || !isReviewInProgress(current)) return;
    store.updateRun(run.id, { status: "incomplete", detail, finishedAt: null });
    inFlight.delete(run.id);
    announce();
    bb.log.warn(`run ${run.id} (${run.ruleName} #${run.prNumber}) -> incomplete: ${detail}`);
    if (current.threadId !== null) await stopReviewTree(current.threadId);
    // A spawn still in flight keeps its slot; startReview retires the thread it returns.
    if (!spawning.has(run.id)) {
      if (current.threadId === null) {
        // A dispatch interrupted before binding may still have created the thread.
        for (const orphan of await bounded(() => findDispatchedThreads(run)).catch(() => [])) await retireReviewThread(orphan);
      }
      releaseProvision(run.id);
    }
    // Completes the check and archives the thread, however long GitHub takes.
    await bounded(() => finalizeRun(store.getRun(run.id)!));
  }

  async function endReviewIncomplete(threadId: string, detail: string): Promise<void> {
    const commit = commitReviews.findByThread(threadId);
    if (commit !== null) {
      await failCommitReview(commit, detail);
      return;
    }
    const run = store.findRunByThread(threadId);
    if (run !== null) await failRun(run, detail);
    else await retireReviewThread(threadId);
  }

  // --- a second reviewer ------------------------------------------------------

  /** The reviewer that may still take this review over, under the rule it started with. */
  function nextReviewer(review: Run | CommitReview): ThreadRequest | null {
    const rule = store.getRule(review.ruleId);
    if (rule === null || !rule.enabled || rule.repo !== review.repo || needsIsolation(rule) ||
        attempts.get(review.id)?.attempt !== 1) return null;
    const unchanged = "policy" in review ? commitPolicy(rule) === review.policy : rule.mode === review.mode;
    return unchanged ? fallbackRequest(rule) : null;
  }

  /** The reason a review ends without a verdict, with what its first reviewer met. */
  function withFirstAttempt(reviewId: string, detail: string): string {
    const attempt = attempts.get(reviewId);
    return attempt === null || attempt.met === null ? detail : `${attempt.met}; then ${attempt.reviewer}: ${detail}`;
  }

  /** Asks the second reviewer what the first one was asked, on a machine that has the head. */
  async function spawnFallback(review: Run | CommitReview, request: ThreadRequest): Promise<string> {
    const { brief } = attempts.get(review.id)!;
    const { defaultThreadSection } = await readSettings();
    const sectionId = resolveThreadSectionId(
      defaultThreadSection,
      defaultThreadSection.length > 0 ? await waitForWork(() => bb.sdk.threadSections.list()) : [],
    );
    const environment = await waitForWork(() => pinnedReviewEnvironment(bb.sdk, request, review.headSha));
    const thread = await waitForWork(() => bb.sdk.threads.spawn({
      ...spawnExecution(request),
      environment,
      ...brief,
      title: brief.title + FALLBACK_TAG,
      visibility: store.getRule(review.ruleId)?.visibility ?? "hidden",
      ...(sectionId === undefined ? {} : { sectionId }),
    } as never));
    return (thread as { id: string }).id;
  }

  /** Runs of this process that an operator is cancelling; no second reviewer takes them over. */
  const cancelling = new Set<string>();

  /** Work nothing waits for, so a slow BB call in it holds up no deadline, sweep or caller. */
  function detach(work: Promise<void>): void {
    void work.catch(error => {
      if (!isPluginDisposing()) bb.log.warn(`could not change the reviewer: ${messageOf(error)}`);
    });
  }

  /** Stops first reviewers a stopped plugin left running beside the second one. */
  async function retireReplacedThreads(): Promise<void> {
    const reviews = [...store.listUnfinishedRuns().filter(isReviewInProgress), ...commitReviews.listRunning()]
      .filter(review => attempts.get(review.id)?.attempt === 2);
    if (reviews.length === 0) return;
    const replaced: string[] = [];
    for (let offset = 0; ; offset += 100) {
      const threads = await waitForWork(() => bb.sdk.threads.list({
        originPluginId: bb.pluginId, includeHidden: true, archived: false, limit: 100, offset,
      }));
      for (const { id, title, originPluginId } of threads) {
        if (originPluginId === bb.pluginId && title != null && !title.endsWith(FALLBACK_TAG) &&
            reviews.some(review => title.includes(`[${review.id}`))) replaced.push(id);
      }
      if (threads.length < 100) break;
    }
    await Promise.all(replaced.map(retireReviewThread));
  }

  /** Hands a run to its rule's fallback reviewer. False when none is left or the run already moved on. */
  async function goOnRun(run: Run, detail: string): Promise<boolean> {
    const request = nextReviewer(run);
    const current = store.getRun(run.id);
    if (request === null || current === null || !isReviewInProgress(current) || current.threadId !== run.threadId) return false;
    const newerHead = store.listOlderActiveRuns(run).some(other => other.startedAt >= run.startedAt);
    if (cancelling.has(run.id) || newerHead) return false;
    const met = `${attempts.get(run.id)!.reviewer}: ${detail}`;
    store.atomic(() => {
      attempts.goOn(run.id, reviewerName(request), met);
      store.updateRun(run.id, { status: "dispatched", threadId: null });
    });
    inFlight.delete(run.id);
    releaseProvision(run.id);
    announce();
    bb.log.warn(`run ${run.id} (${run.ruleName} #${run.prNumber}) goes on with ${reviewerName(request)} — ${met}`);
    if (run.threadId !== null) detach(retireReviewThread(run.threadId));
    detach(launchRunFallback(store.getRun(run.id)!, request));
    return true;
  }

  async function launchRunFallback(run: Run, request: ThreadRequest): Promise<void> {
    spawning.add(run.id);
    let failure: string | null = null;
    let threadId: string | null = null;
    try {
      const machine = await waitForWork(() => resolveReviewMachine(bb.sdk, request));
      await prepareReviewRange(request, run.repo, machine, {
        headRefOid: run.headSha, baseRefOid: store.getReviewBase(run.id) ?? "",
      });
      if (isReviewInProgress(store.getRun(run.id)!)) {
        if (machine.type === "existing") store.setProvisioning(run.id, machine.hostId, null);
        threadId = await spawnFallback(run, request);
      }
    } catch (error) {
      // On shutdown the next load finds the thread by its title, or launches it again.
      watcherSignal?.throwIfAborted();
      failure = `the review did not start: ${messageOf(error)}`;
    } finally {
      spawning.delete(run.id);
    }
    if (threadId !== null) store.updateRun(run.id, { threadId });
    const current = store.getRun(run.id)!;
    if (!isReviewInProgress(current)) {
      // Cancelled or superseded while the second reviewer was starting.
      releaseProvision(run.id);
      if (threadId !== null) await retireReviewThread(threadId);
      await finalizeRun(current);
      return;
    }
    if (threadId === null) {
      await endRunIncomplete(current, withFirstAttempt(run.id, failure!));
      return;
    }
    store.updateRun(run.id, { status: "reviewing" });
    inFlight.add(run.id);
    announce();
    void observeProvisioningEnd(threadId);
    const pending = pendingFinish.get(threadId);
    pendingFinish.delete(threadId);
    if (pending !== undefined) await finishRun(threadId, pending.finalMessage, pending.noVerdict);
  }

  /** Ends a run's current attempt: the next reviewer takes over, or the run is incomplete. */
  async function failRun(run: Run, detail: string): Promise<void> {
    if (await goOnRun(run, detail)) return;
    if (store.getRun(run.id)?.threadId === run.threadId) await endRunIncomplete(run, withFirstAttempt(run.id, detail));
  }

  /** The agent request the reviewer at work runs on. */
  function reviewerRequest(rule: Rule, reviewId: string): ThreadRequest | null {
    return (attempts.get(reviewId)?.attempt === 2 ? fallbackRequest(rule) : null) ?? rule.request;
  }

  async function machineName(request: ThreadRequest | null): Promise<string> {
    try {
      const machine = await bounded(() => resolveReviewMachine(bb.sdk, request!));
      const hosts = await bounded(() => bb.sdk.hosts.list());
      return hosts.find(host => machine.type === "existing" && host.id === machine.hostId)?.name ?? "its machine";
    } catch {
      return "its machine";
    }
  }

  /**
   * Why the reviewer at work must stop now, or null. Its time counts from its
   * first turn, so a machine that takes no threads costs no review its time.
   */
  async function attemptOver(review: Run | CommitReview): Promise<string | null> {
    const { id, threadId } = review;
    const attempt = attempts.get(id);
    const waitingSince = attempt?.spawnedAt ?? review.startedAt;
    if (threadId === null || attempt === null) return await isOverdue(threadId, waitingSince) ? DEADLINE_DETAIL : null;
    let { workingSince } = attempt;
    if (workingSince === null) {
      const events = await bounded(() => bb.sdk.threads.events.list({
        threadId, types: ["turn/started"], order: "asc", limit: "1",
      })).catch(() => null);
      if (events === null) return await isOverdue(threadId, waitingSince) ? DEADLINE_DETAIL : null;
      const first = events[0];
      if (first?.type !== "turn/started") {
        const limit = nextReviewer(review) === null ? LAST_START_LIMIT_MS : START_LIMIT_MS;
        if (!await isOverdue(threadId, Math.max(waitingSince, watcherStartedAt), limit)) return null;
        const rule = store.getRule(review.ruleId);
        return `never started on ${await machineName(rule && reviewerRequest(rule, id))}`;
      }
      workingSince = first.createdAt;
      attempts.started(id, attempt.spawnedAt, workingSince);
    }
    return await isOverdue(threadId, workingSince - attempt.workedMs) ? DEADLINE_DETAIL : null;
  }

  /** Whether a review past its deadline should end now, rather than be recorded from its finished thread. */
  async function isOverdue(threadId: string | null, startedAt: number, limitMs = REVIEW_DEADLINE_MS): Promise<boolean> {
    const deadline = startedAt + limitMs;
    if (Date.now() < deadline) return false;
    // After a load, recovery first binds threads and publishes reviews that finished meanwhile.
    if (threadId === null) return Date.now() >= watcherStartedAt + PUBLISH_GRACE_MS;
    if (Date.now() >= Math.max(deadline, watcherStartedAt) + PUBLISH_GRACE_MS) return true;
    if (finalizing.has(threadId)) return false;
    const thread = await bounded(() => bb.sdk.threads.get({ threadId })).catch(() => null);
    return thread === null || reviewThreadOutcome(thread).kind === "running";
  }

  async function refuseMissedRequests(threadId: string): Promise<void> {
    await Promise.all((await reviewTree(threadId)).map(async id => {
      const requests = await bounded(() => bb.sdk.threads.interactions.list({ threadId: id }));
      await Promise.all(requests.map(request => refuseRequest(threadId, request as PendingRequest)));
    }));
  }

  const supervising = new Set<string>();

  /** Runs one kind of work for one review on its own, so a slow call holds up no other review and no deadline. */
  function supervise(key: string, work: () => Promise<void>): void {
    if (supervising.has(key)) return;
    supervising.add(key);
    void work().catch(error => {
      if (!isPluginDisposing()) bb.log.warn(`could not supervise review (${key}): ${messageOf(error)}`);
    }).finally(() => supervising.delete(key));
  }

  function superviseReviews(): void {
    const reviews = [
      ...store.listUnfinishedRuns().filter(isReviewInProgress).map(run => ({
        review: run, fail: (detail: string) => failRun(run, detail),
      })),
      ...commitReviews.listRunning().map(review => ({
        review, fail: (detail: string) => failCommitReview(review, detail),
      })),
    ];
    for (const { review, fail } of reviews) {
      const { id, threadId } = review;
      supervise(`deadline ${id}`, async () => {
        const over = await attemptOver(review);
        if (over !== null) await fail(over);
      });
      if (threadId !== null && !finalizing.has(threadId)) supervise(`requests ${id}`, () => refuseMissedRequests(threadId));
    }
  }

  function finishRun(
    threadId: string,
    finalMessage: string | null,
    noVerdict: string | null,
    recoverLiveOutput = false,
    fromSweep = false,
  ): Promise<void> {
    const inProgress = finalizing.get(threadId);
    const commit = commitReviews.findByThread(threadId);
    if (inProgress !== undefined) {
      if (!fromSweep && commit !== null && commit.status === "running" && commit.repairAttempted) {
        const active = activeCommitInput.get(threadId);
        if (active === undefined || active.finalMessage !== finalMessage || active.noVerdict !== noVerdict) {
          queuedCommitFinish.set(threadId, { finalMessage, noVerdict });
        }
      }
      return inProgress;
    }
    if (commit !== null && commit.status === "running") {
      activeCommitInput.set(threadId, { finalMessage, noVerdict });
    }
    const work = commit === null
      ? finishRunOnce(threadId, finalMessage, noVerdict, recoverLiveOutput)
      : commit.status === "running"
        ? finishCommitReview(commit, finalMessage, noVerdict, fromSweep)
        : cleanUpCommitThread(commit.threadId, false);
    const promise = work.then(
      async () => {
        finalizing.delete(threadId);
        activeCommitInput.delete(threadId);
        const queued = queuedCommitFinish.get(threadId);
        if (queued !== undefined) {
          queuedCommitFinish.delete(threadId);
          const latest = commitReviews.findByThread(threadId);
          if (latest?.status === "running") {
            await finishRun(threadId, queued.finalMessage, queued.noVerdict);
          }
        }
      },
      (error: unknown) => {
        finalizing.delete(threadId);
        activeCommitInput.delete(threadId);
        queuedCommitFinish.delete(threadId);
        throw error;
      },
    );
    finalizing.set(threadId, promise);
    return promise;
  }

  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    if (thread.originPluginId === bb.pluginId) releaseTerminatedProvision(thread.id);
    clearFailureCorrelation(thread.id);
    void finishRun(thread.id, lastAssistantText, null).catch(
      (error: unknown) => {
        bb.log.error(
          `verification failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
  });

  /**
   * `thread.failed`'s `error` is only the latest system/error message, so a
   * provider-level rejection (bad model, auth, cold-start) arrives as null and
   * the run would record a useless "it failed". Recover the real message from
   * the event log, which is where provider/error actually lands.
   */
  async function describeThreadFailure(
    threadId: string,
    reported: string | null,
  ): Promise<string> {
    if (reported !== null && reported.trim().length > 0) return reported;
    try {
      const result = (await waitForWork(() => bb.sdk.threads.events.list({
        threadId,
      } as never))) as { events?: unknown[] };
      const events = Array.isArray(result.events) ? result.events : [];
      for (const raw of [...events].reverse()) {
        const event = raw as { type?: unknown; message?: unknown; error?: unknown };
        const type = typeof event.type === "string" ? event.type : "";
        if (!type.includes("error")) continue;
        const message =
          typeof event.message === "string"
            ? event.message
            : typeof event.error === "string"
              ? event.error
              : JSON.stringify(event).slice(0, 400);
        if (message.length > 0) return `${type}: ${message}`;
      }
    } catch (error) {
      watcherSignal?.throwIfAborted();
      bb.log.warn(
        `could not read failure detail for ${threadId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return "the review thread failed (no error detail recorded — open the thread)";
  }

  bb.events.on("thread.failed", async ({ thread, error }) => {
    try {
      if (thread.originPluginId === bb.pluginId) releaseTerminatedProvision(thread.id);
      const requestId = failedRequestByThread.get(thread.id);
      if (
        requestId !== undefined &&
        preservedRequestByThread.get(thread.id) === requestId
      ) {
        return;
      }

      if (requestId !== undefined) {
        const retryQueued = await retryExistsFor(thread.id, requestId);
        if (retryQueued) {
          preservedRequestByThread.set(thread.id, requestId);
          return;
        }
      }

      const detail = await describeThreadFailure(thread.id, error);
      clearFailureCorrelation(thread.id);
      await finishRun(thread.id, null, detail);
    } catch (err) {
      if (watcherSignal?.aborted === true) return;
      bb.log.error(
        `thread.failed handler failed for ${thread.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });

  function hasReviewInProgress(threadId: string): boolean {
    const run = store.findRunByThread(threadId);
    if (run !== null) return isReviewInProgress(run);
    return commitReviews.findByThread(threadId)?.status === "running";
  }

  /**
   * A review thread can also end without its turn ever failing: someone
   * archives or deletes it mid-review. Neither announces `thread.idle` or
   * `thread.failed`, so without these the run sits at `reviewing` forever.
   *
   * Every archive and delete in BB reaches these handlers, including the
   * archive `finishRun` itself performs, so both answer only for a run that is
   * still open.
   */
  bb.events.on("thread.archived", async ({ thread }) => {
    try {
      if (thread.originPluginId === bb.pluginId) releaseTerminatedProvision(thread.id);
      if (!hasReviewInProgress(thread.id)) return;
      await finishRun(thread.id, null, THREAD_ARCHIVED_REASON);
    } catch (err) {
      if (watcherSignal?.aborted === true) return;
      bb.log.error(
        `thread.archived handler failed for ${thread.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });

  bb.events.on("thread.deleted", async ({ thread }) => {
    try {
      if (thread.originPluginId === bb.pluginId) releaseTerminatedProvision(thread.id);
      if (!hasReviewInProgress(thread.id)) return;
      await finishRun(thread.id, null, THREAD_DELETED_REASON);
    } catch (err) {
      if (watcherSignal?.aborted === true) return;
      bb.log.error(
        `thread.deleted handler failed for ${thread.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });

  async function findDispatchedThreads(run: Run): Promise<string[]> {
    const title = buildThreadTitle({
      runId: run.id,
      rule: { name: run.ruleName, mode: run.mode },
      pullRequest: { number: run.prNumber },
    }) + (attempts.get(run.id)?.attempt === 2 ? FALLBACK_TAG : "");
    const matches = new Set<string>();
    for (const archived of [false, true]) {
      for (let offset = 0; ; offset += 100) {
        const threads = await waitForWork(() => bb.sdk.threads.list({
          originPluginId: bb.pluginId, includeHidden: true, archived, limit: 100, offset,
        }));
        for (const thread of threads) {
          if (thread.originPluginId === bb.pluginId && thread.title === title) matches.add(thread.id);
        }
        if (matches.size > 1 || threads.length < 100) break;
      }
      if (matches.size > 1) break;
    }
    return [...matches];
  }

  /**
   * Those announcements are process-local. A review thread that reached its
   * terminal state while this plugin was not loaded — a BB restart, a plugin
   * reload, a crash — has no event left to fire, and its run stayed at
   * `reviewing` indefinitely with no way to close it. One pass when the
   * watcher starts asks BB what those threads actually became and replays the
   * missed transition through `finishRun`, so a reconciled run is recorded by
   * exactly the code an announced one is.
   */
  async function reconcileUnfinishedRuns(): Promise<void> {
    for (const gateRun of store.listRunningGateRuns()) {
      const detail = "plugin reloaded before gate finished";
      store.updateGateRun(gateRun.id, {
        status: "error",
        output: gateRun.output ? `${gateRun.output}\n${detail}` : detail,
        finishedAt: Date.now(),
      });
      if (gateRun.mode === "live" && gateRun.headSha.length > 0) {
        try {
          const request: GhClient["request"] = (...args) =>
            waitForWork(() => gh.request(...args));
          await waitForWork(() =>
            completeGateCheckRun(request, {
              checkName: gateRun.gateName,
              repo: gateRun.repo,
              sha: gateRun.headSha,
              runId: gateRun.id,
              prNumber: gateRun.prNumber,
              status: "error",
              exitCode: null,
              outputText: detail,
              checkRunId: gateRun.checkRunId,
            }),
          );
        } catch (error) {
          watcherSignal?.throwIfAborted();
          bb.log.warn(
            `could not cancel stranded gate check ${gateRun.id}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
    const reserved = new Set(store.listProvisioning().filter(provision => provision.waiting === null)
      .map(provision => provision.run.id));
    let runningHosts: Map<string, string | null> | undefined;
    for (let run of store.listUnfinishedRuns()) {
      let threadId = run.threadId;
      try {
        const superseded = run.detail?.startsWith(SUPERSEDED_DETAIL) === true;
        if (threadId === null && (run.status === "cancelled" || run.status === "incomplete") &&
            (superseded || (reserved.has(run.id) && run.detail !== "plugin stopped before dispatch completed"))) {
          // The old loader may have been stopped before spawn returned its ID.
          const matches = await findDispatchedThreads(run);
          if (matches.length === 1) {
            threadId = matches[0]!;
            store.updateRun(run.id, { threadId });
            run = { ...run, threadId };
            if (!superseded) await stopReviewThread(threadId);
          } else if (matches.length > 1) {
            bb.log.warn(`could not recover superseded run ${run.id}: multiple matching threads`);
            continue;
          } else {
            store.clearProvisioning(run.id);
          }
        }
        if (threadId === null && (isReviewInProgress(run) ||
            run.detail === "plugin stopped before dispatch completed")) {
          const matches = await findDispatchedThreads(run);
          const rule = store.getRule(run.ruleId);
          const second = matches.length === 0 && isReviewInProgress(run) && attempts.get(run.id)?.attempt === 2 && rule !== null
            ? fallbackRequest(rule) : null;
          if (second !== null) {
            // The load ended between two reviewers.
            detach(launchRunFallback(run, second));
            continue;
          }
          if (matches.length !== 1) {
            run = { ...run, status: "cancelled", detail: matches.length === 0
              ? "dispatch recovery found no matching thread"
              : "dispatch recovery found multiple matching threads" };
            store.updateRun(run.id, run);
            if (matches.length === 0) store.clearProvisioning(run.id);
            await finalizeRun(run);
            continue;
          }
          threadId = matches[0]!;
          run = { ...run, threadId, status: "reviewing", detail: null };
          store.updateRun(run.id, run);
          announce();
        }
        if (!isReviewInProgress(run)) {
          if (threadId === null) await finalizeRun(run);
          else {
            if (reserved.has(run.id)) {
              const thread = await waitForWork(() => bb.sdk.threads.get({ threadId: threadId! }));
              if (reviewThreadOutcome(thread).kind !== "running") releaseTerminatedProvision(threadId);
            }
            await finishRun(threadId, null, null);
          }
          continue;
        }
        if (threadId === null) continue;
        const recoveredThreadId = threadId;
        const thread = (await waitForWork(() => bb.sdk.threads.get({ threadId: recoveredThreadId }))) as {
          status: string;
          archivedAt?: number | null;
          deletedAt?: number | null;
        };
        const outcome = reviewThreadOutcome(thread);
        if (outcome.kind === "running") {
          inFlight.add(run.id);
          if (thread.status === "starting" && !reserved.has(run.id)) {
            // The first load after upgrading can inherit a start from the
            // old plugin, before a reservation was recorded for its host.
            runningHosts ??= new Map((await waitForWork(() => bb.sdk.threads.listRunning()))
              .map(({ id, hostId }) => [id, hostId]));
            const hostId = runningHosts.get(threadId);
            if (hostId != null) store.setProvisioning(run.id, hostId, null);
          }
          continue;
        }
        releaseTerminatedProvision(threadId);
        bb.log.info(
          `reconciling ${run.id} (${run.ruleName} #${run.prNumber}): its thread is ${thread.status}`,
        );
        if (outcome.kind === "finished") {
          // Clean live summaries remain in the transcript until we post them.
          // finishRun reads live output only after GitHub verification finds no
          // comments to use; an unavailable transcript must not strand the run.
          const finalMessage =
            run.mode === "shadow"
              ? (await waitForWork(() => bb.sdk.threads.output({ threadId: recoveredThreadId }))).output
              : null;
          await finishRun(threadId, finalMessage, null, run.mode === "live");
          continue;
        }
        // The live `thread.failed` path leaves an errored thread alone while a
        // provider retry is queued for it; a restart inside that window must
        // not finalize and archive the review the retry is about to resume.
        if (thread.status === "error" && (await retryQueuedFor(threadId))) {
          bb.log.info(
            `leaving run ${run.id} open: a retry is queued for ${threadId}`,
          );
          continue;
        }
        await finishRun(
          threadId,
          null,
          outcome.reason ?? (await describeThreadFailure(threadId, null)),
        );
      } catch (error) {
        watcherSignal?.throwIfAborted();
        // A run left behind by a thread BB can no longer describe stays open
        // for `bb slopcop runs cancel`; guessing its outcome would be worse.
        bb.log.warn(
          `could not reconcile run ${run.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  async function stopReviewThread(threadId: string): Promise<boolean> {
    try {
      await waitForWork(() => bb.sdk.threads.stop({ threadId }));
      return true;
    } catch (error) {
      watcherSignal?.throwIfAborted();
      bb.log.warn(
        `could not stop review thread ${threadId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }

  const CANCELLED_DETAIL = "cancelled by operator";

  /**
   * The operator's way out of a run nothing else can close. The run is
   * assigned its terminal verdict before the thread is stopped: BB can announce
   * `thread.idle` during cleanup, which must not overwrite that verdict.
   */
  async function cancelRun(run: Run): Promise<void> {
    if (run.threadId === null) {
      const waiting = run.status === "waiting";
      const detail = waiting ? WAITING_CANCELLED_DETAIL : CANCELLED_DETAIL;
      store.atomic(() => {
        if (waiting) {
          if (store.isWaitingForProvisioning(run.id)) store.clearProvisioning(run.id);
          else store.clearDeferredReview(run.ruleId, run.repo, run.prNumber);
        }
        store.updateRun(run.id, { status: "cancelled", detail, finishedAt: null });
      });
      announce();
      await finalizeRun({ ...run, status: "cancelled", detail });
      return;
    }
    cancelling.add(run.id);
    try {
      await finishRun(run.threadId, null, CANCELLED_DETAIL);
    } finally {
      cancelling.delete(run.id);
    }
    await stopReviewThread(run.threadId);
  }

  // --- commit reviews (no pull request) ------------------------------------
  //
  // A rule's review of one exact base..head range, for a caller (the landing
  // command) that reads a verdict instead of PR comments. It shares the rule's
  // agent configuration and prompt, and nothing else: no comment, no Check,
  // no run row, no dedupe. Every path that does not end in a parsed verdict
  // records `incomplete`.

  /** Commit reviews this process is still starting; the sweep leaves them alone. */
  const commitStarting = new Set<string>();
  /** The same while a review's second reviewer is starting, which may outlast the start it replaces. */
  const commitSwitching = new Set<string>();
  const commitKeysStarting = new Set<string>();
  /** Grace window after dispatching a format-repair turn so a sweep does not fail before turn 2 starts. */
  const REPAIR_SWEEP_GRACE_MS = 15_000;

  /** The provider and model that actually ran the review, as far as BB records them. */
  async function commitReviewer(review: CommitReview): Promise<{
    provider: string | null;
    model: string | null;
    modelSource: CommitReview["modelSource"];
  }> {
    const threadId = review.threadId;
    if (threadId === null) return { provider: null, model: null, modelSource: null };
    let provider: string | null = null;
    try {
      provider = (await waitForWork(() => bb.sdk.threads.get({ threadId }))).providerId ?? null;
    } catch (error) {
      watcherSignal?.throwIfAborted();
      bb.log.warn(`could not read the provider of commit review ${review.id}: ${
        error instanceof Error ? error.message : String(error)
      }`);
    }
    // The requested model names the rule's provider; it says nothing about another.
    if (provider === null || provider !== review.provider) return { provider, model: null, modelSource: null };
    try {
      const fallbacks = await waitForWork(() => bb.sdk.threads.events.list({
        threadId,
        types: ["provider/modelFallback"],
      }));
      const fallback = (fallbacks.at(-1)?.data as { fallbackModel?: unknown } | undefined)?.fallbackModel;
      return typeof fallback === "string" && fallback.length > 0
        ? { provider, model: fallback, modelSource: "fallback" }
        : { provider, model: review.model, modelSource: "requested" };
    } catch (error) {
      watcherSignal?.throwIfAborted();
      bb.log.warn(`could not read model fallbacks of commit review ${review.id}: ${
        error instanceof Error ? error.message : String(error)
      }`);
      return { provider, model: null, modelSource: null };
    }
  }

  async function cleanUpCommitThread(threadId: string | null, stop: boolean): Promise<void> {
    if (threadId === null) return;
    if (stop) await stopReviewThread(threadId);
    await waitForWork(() => archiveReviewThread(bb, threadId));
  }

  /** False once another reviewer has the review; what this thread still says no longer counts. */
  function stillBound(review: CommitReview): boolean {
    return commitReviews.get(review.id)?.threadId === review.threadId;
  }

  /** Records a commit review's outcome, with what its first reviewer met when it has no verdict. */
  function recordOutcome(review: CommitReview, outcome: CommitReviewOutcome, reviewer: CommitReviewer): boolean {
    return stillBound(review) && commitReviews.finish(review.id, outcome.status === "incomplete"
      ? { ...outcome, detail: withFirstAttempt(review.id, outcome.detail) } : outcome, reviewer);
  }

  /** Binds a new review thread, or stops it when the review ended while it was starting. */
  async function bindCommitThread(reviewId: string, threadId: string, attempt: number): Promise<void> {
    if (attempts.get(reviewId)!.attempt !== attempt) {
      // The second reviewer took over while BB was still creating this thread.
      await retireReviewThread(threadId);
      return;
    }
    commitReviews.setThread(reviewId, threadId);
    commitReadFailures.delete(reviewId);
    announce();
    if (commitReviews.get(reviewId)!.status !== "running") {
      await cleanUpCommitThread(threadId, true);
      return;
    }
    // The terminal event may have arrived before spawn returned the ID; the
    // sweep also reads the thread's state, so a missed event cannot strand it.
    const pending = pendingFinish.get(threadId);
    pendingFinish.delete(threadId);
    if (pending !== undefined) await finishRun(threadId, pending.finalMessage, pending.noVerdict);
  }

  /** Hands a commit review's current stage to its rule's fallback reviewer. False when none is left or the review moved on. */
  async function goOnCommitReview(review: CommitReview, detail: string): Promise<boolean> {
    const request = nextReviewer(review);
    if (request === null || commitReviews.get(review.id)?.status !== "running" || !stillBound(review)) return false;
    const met = `${attempts.get(review.id)!.reviewer}: ${detail}`;
    store.atomic(() => {
      attempts.goOn(review.id, reviewerName(request), met);
      commitReviews.reassign(review.id, request.providerId, request.model);
    });
    bb.log.warn(`commit review ${review.id} (${review.ruleName}) goes on with ${reviewerName(request)} — ${met}`);
    if (review.threadId !== null) detach(retireReviewThread(review.threadId));
    detach(launchCommitFallback(commitReviews.get(review.id)!, request));
    return true;
  }

  async function launchCommitFallback(review: CommitReview, request: ThreadRequest): Promise<void> {
    commitSwitching.add(review.id);
    try {
      const prior = review.mode !== "follow-up" || review.priorReviewId === null ? null : commitReviews.get(review.priorReviewId);
      const prepared = await prepareCommit(request, review, {
        prior: prior === null ? null : { head: prior.headSha, base: prior.baseSha }, maxLines: FOLLOW_UP_MAX_LINES,
        maxFileRatio: FOLLOW_UP_MAX_FILE_RATIO,
      });
      if (prepared.kind === "refused") throw new Error(prepared.detail);
      if (commitReviews.get(review.id)?.status !== "running") return;
      const threadId = await spawnFallback(review, request);
      await bindCommitThread(review.id, threadId, 2);
    } catch (error) {
      // On shutdown the next load finds the thread by its title, or launches it again.
      watcherSignal?.throwIfAborted();
      recordOutcome(review, { status: "incomplete", detail: `the review did not start: ${messageOf(error)}`, body: null },
        { provider: review.provider, model: review.model, modelSource: review.modelSource });
      announce();
    } finally {
      commitSwitching.delete(review.id);
    }
  }

  /** Ends a commit review's current attempt: the next reviewer takes over, or the review is incomplete. */
  async function failCommitReview(review: CommitReview, detail: string): Promise<void> {
    if (await goOnCommitReview(review, detail)) return;
    if (stillBound(review)) await endCommitReview(review, withFirstAttempt(review.id, detail));
  }

  async function finishFinderStage(
    review: CommitReview,
    finalMessage: string | null,
    noVerdict: string | null,
    fromSweep = false,
  ): Promise<void> {
    const sourceHash = finalMessage === null ? null : hashVerdictBody(finalMessage);
    if (
      !fromSweep &&
      noVerdict === null &&
      review.repairAttempted &&
      review.repairSourceHash !== null &&
      sourceHash === review.repairSourceHash
    ) {
      bb.log.info(`commit review ${review.id}: ignoring duplicate pre-repair Stage 1 idle event`);
      return;
    }

    const finishAndClean = async (outcome: CommitReviewOutcome): Promise<void> => {
      if (outcome.status === "incomplete" && await goOnCommitReview(review, outcome.detail)) return;
      let reviewer: CommitReviewer = { provider: null, model: null, modelSource: null };
      try {
        reviewer = await commitReviewer(review);
      } catch (error) {
        watcherSignal?.throwIfAborted();
      }
      if (recordOutcome(review, outcome, reviewer)) {
        commitReadFailures.delete(review.id);
        bb.log.info(
          `commit review ${review.id} (${review.ruleName} ${review.repo}@${review.headSha.slice(0, 12)}): ${outcome.status}${
            outcome.status === "incomplete" ? ` — ${outcome.detail}` : ""
          }`,
        );
        announce();
      }
      await cleanUpCommitThread(review.threadId, false);
    };

    if (review.threadId !== null) {
      const { message, refusedEvidence } = readReviewMessage(review.threadId, finalMessage);
      finalMessage = message;
      noVerdict ??= refusedEvidence;
    }
    if (noVerdict !== null) {
      await finishAndClean({ status: "incomplete", detail: noVerdict, body: finalMessage });
      return;
    }
    const prior = review.priorReviewId === null ? null : commitReviews.get(review.priorReviewId);
    if (review.priorReviewId !== null && prior === null) {
      await finishAndClean({ status: "incomplete", detail: `the earlier review ${review.priorReviewId} is gone`, body: finalMessage });
      return;
    }
    const parsed = parseFinderCandidates(finalMessage);
    if (!parsed.ok) {
      if (
        incompleteReviewReason(finalMessage ?? "") === null &&
        !fromSweep &&
        !review.repairAttempted &&
        review.threadId !== null &&
        stillBound(review) &&
        commitReviews.claimRepair(review.id, null, sourceHash, Date.now())
      ) {
        try {
          const repairPrompt = buildFinderFormatRepairPrompt(parsed.detail);
          await waitForWork(() => bb.sdk.threads.send({
            threadId: review.threadId!,
            mode: "queue-if-active",
            input: [{ type: "text", text: repairPrompt, mentions: [] }],
          } as never));
          commitReadFailures.delete(review.id);
          bb.log.info(
            `commit review ${review.id} (${review.ruleName} ${review.repo}@${review.headSha.slice(0, 12)}): requested Stage 1 finder format repair (${parsed.detail})`,
          );
          const current = commitReviews.get(review.id);
          if (current !== null && current.status !== "running") {
            await cleanUpCommitThread(review.threadId, true);
          }
          return;
        } catch (error) {
          watcherSignal?.throwIfAborted();
          const reason = error instanceof Error ? error.message : String(error);
          bb.log.warn(`commit review ${review.id} Stage 1 format repair send failed: ${reason}`);
          await finishAndClean({
            status: "incomplete",
            detail: `${parsed.detail} (format repair send failed: ${reason})`,
            body: finalMessage,
          });
          return;
        }
      }
      await finishAndClean({ status: "incomplete", detail: parsed.detail, body: finalMessage });
      return;
    }
    const priorOpenMustFix = prior === null ? [] : openMustFix(prior);
    if (parsed.candidates.length === 0 && priorOpenMustFix.length === 0) {
      const passBody = buildZeroCandidatePassBody(review);
      const outcome = await waitForWork(() => verifyCommitBaseline(
        { status: "pass", body: passBody, findings: [] },
        review,
        snapshotFiles(gh, review.repo),
      ));
      await finishAndClean(outcome);
      return;
    }

    const rule = store.getRule(review.ruleId);
    if (rule === null || rule.request === null || !rule.enabled || commitPolicy(rule) !== review.policy) {
      await finishAndClean({
        status: "incomplete",
        detail: rule === null || rule.request === null
          ? "rule or agent configuration is no longer available for Stage 2 verification"
          : !rule.enabled
            ? "rule was disabled before Stage 2 verification"
            : "rule policy changed before Stage 2 verification",
        body: finalMessage,
      });
      return;
    }

    if (!stillBound(review) || !commitReviews.advanceToVerifier(review.id, parsed.candidates, null, Date.now())) {
      return;
    }
    commitStarting.add(review.id);
    const verifierReview = commitReviews.get(review.id)!;
    const brief: ReviewerBrief = {
      prompt: buildCommitVerifierPrompt(rule, verifierReview, prior, parsed.candidates),
      title: `SlopCop commit verifier: ${rule.name} — ${review.headSha.slice(0, 12)} [${review.id}:verifier]`,
    };
    // Before anything can fail, so the next reviewer is asked for this stage and not the last one.
    attempts.begin(review.id, attempts.get(review.id)?.reviewer ?? reviewerName(rule.request), brief);
    const { attempt } = attempts.get(review.id)!;
    try {
      await cleanUpCommitThread(review.threadId, false);
      const { defaultThreadSection } = await readSettings();
      const sectionId = resolveThreadSectionId(
        defaultThreadSection,
        defaultThreadSection.length > 0
          ? await waitForWork(() => bb.sdk.threadSections.list())
          : [],
      );
      const request = reviewerRequest(rule, review.id)!;
      const environment = await waitForWork(() => pinnedReviewEnvironment(bb.sdk, request, review.headSha));
      const thread = await waitForWork(() => bb.sdk.threads.spawn({
        ...spawnExecution(request),
        environment,
        ...brief,
        title: brief.title + titleTag(review.id),
        visibility: rule.visibility,
        ...(sectionId === undefined ? {} : { sectionId }),
      } as never));
      const threadId = (thread as { id: string }).id;
      bb.log.info(
        `started Stage 2 verifier for commit review ${review.id} (${parsed.candidates.length} candidate(s), ${priorOpenMustFix.length} open prior) -> ${threadId}`,
      );
      await bindCommitThread(review.id, threadId, attempt);
    } catch (error) {
      if (watcherSignal?.aborted === true) throw error;
      const detail = `Stage 2 verifier did not start: ${error instanceof Error ? error.message : String(error)}`;
      if (await goOnCommitReview(verifierReview, detail)) return;
      recordOutcome(verifierReview, { status: "incomplete", detail, body: finalMessage }, {
        provider: null,
        model: null,
        modelSource: null,
      });
      announce();
    } finally {
      commitStarting.delete(review.id);
    }
  }

  async function finishCommitReview(
    review: CommitReview,
    finalMessage: string | null,
    noVerdict: string | null,
    fromSweep = false,
  ): Promise<void> {
    if (review.stage === "finder") {
      await finishFinderStage(review, finalMessage, noVerdict, fromSweep);
      return;
    }
    const sourceHash = finalMessage === null ? null : hashVerdictBody(finalMessage);
    if (
      !fromSweep &&
      noVerdict === null &&
      review.repairAttempted &&
      sourceHash !== null &&
      sourceHash === review.repairSourceHash &&
      review.repairRequestedAt != null &&
      Date.now() - review.repairRequestedAt < REPAIR_SWEEP_GRACE_MS
    ) {
      bb.log.info(`commit review ${review.id}: ignoring late Turn-1 idle replay during repair grace window`);
      return;
    }
    if (review.threadId !== null) {
      const { message, refusedEvidence } = readReviewMessage(review.threadId, finalMessage);
      finalMessage = message;
      noVerdict ??= refusedEvidence;
    }
    const prior = review.priorReviewId === null ? null : commitReviews.get(review.priorReviewId);
    let outcome: CommitReviewOutcome = noVerdict !== null
      ? { status: "incomplete", detail: noVerdict, body: finalMessage }
      : review.priorReviewId !== null && prior === null
        ? { status: "incomplete", detail: `the earlier review ${review.priorReviewId} is gone`, body: finalMessage }
        : await waitForWork(async () => {
            const earlier = prior === null ? [] : openMustFix(prior);
            const deleted = await findingsInDeletedFiles(snapshotTree(gh, review.repo), review, earlier, commitReviews.get);
            return verifyCommitBaseline(
              parseCommitVerdict(finalMessage, review, earlier, deleted),
              review,
              snapshotFiles(gh, review.repo),
            );
          });

    if (
      review.repairAttempted &&
      review.repairMinVerdict === "findings" &&
      outcome.status === "pass"
    ) {
      outcome = {
        status: "incomplete",
        detail: "format repair cannot downgrade a findings verdict to pass",
        body: outcome.body,
        repairable: false,
      };
    }

    if (
      outcome.status === "incomplete" &&
      outcome.repairable === true &&
      outcome.repairVerdict !== undefined &&
      noVerdict === null &&
      !review.repairAttempted &&
      review.threadId !== null &&
      stillBound(review) &&
      commitReviews.claimRepair(review.id, outcome.repairVerdict, sourceHash, Date.now())
    ) {
      try {
        const repairPrompt = buildFormatRepairPrompt(review, prior, outcome.detail, outcome.repairVerdict);
        await waitForWork(() => bb.sdk.threads.send({
          threadId: review.threadId!,
          mode: "queue-if-active",
          input: [{ type: "text", text: repairPrompt, mentions: [] }],
        } as never));
        commitReadFailures.delete(review.id);
        bb.log.info(
          `commit review ${review.id} (${review.ruleName} ${review.repo}@${review.headSha.slice(0, 12)}): requested format repair (${outcome.detail})`,
        );
        const current = commitReviews.get(review.id);
        if (current !== null && current.status !== "running") {
          await cleanUpCommitThread(review.threadId, true);
        }
        return;
      } catch (error) {
        watcherSignal?.throwIfAborted();
        const reason = error instanceof Error ? error.message : String(error);
        bb.log.warn(`commit review ${review.id} format repair send failed: ${reason}`);
        outcome = {
          status: "incomplete",
          detail: `${outcome.detail} (format repair send failed: ${reason})`,
          body: outcome.body,
        };
      }
    }

    if (outcome.status === "incomplete" && await goOnCommitReview(review, outcome.detail)) return;

    // Reviewer metadata is best effort; it never holds back the verdict.
    let reviewer: CommitReviewer = { provider: null, model: null, modelSource: null };
    try {
      reviewer = await commitReviewer(review);
    } catch (error) {
      watcherSignal?.throwIfAborted();
    }
    if (recordOutcome(review, outcome, reviewer)) {
      commitReadFailures.delete(review.id);
      bb.log.info(
        `commit review ${review.id} (${review.ruleName} ${review.repo}@${review.headSha.slice(0, 12)}): ${outcome.status}${
          outcome.status === "incomplete" ? ` — ${outcome.detail}` : ""
        }`,
      );
      announce();
    }
    await cleanUpCommitThread(review.threadId, false);
  }

  /** Title ending of the thread at work, so an interrupted start is matched to the right reviewer. */
  function titleTag(reviewId: string): string {
    return attempts.get(reviewId)?.attempt === 2 ? FALLBACK_TAG : "";
  }

  /** Fetches the range into the reviewer's own checkout and lists it there. */
  async function prepareCommit(
    request: ThreadRequest,
    { repo, headSha, baseSha }: Pick<CommitReview, "repo" | "headSha" | "baseSha">,
    scope: Record<string, unknown>,
    timeoutMs = PREPARE_COMMIT_REVIEW_TIMEOUT_MS,
  ): Promise<CommitPreparation> {
    const source = await commitReviewSource(request);
    try {
      return await reviewHost.call("prepareCommitReview", {
        repo, sourcePath: source.path, head: headSha, base: baseSha, ...scope,
      } as never, { hostId: source.hostId, signal: watcherSignal, timeoutMs });
    } catch (error) {
      watcherSignal?.throwIfAborted();
      throw new Error(`could not prepare the review on ${source.hostId}: ${messageOf(error)}`);
    }
  }

  /** The rule's review machine and the project checkout on it, which the worktree comes from. */
  async function commitReviewSource(request: NonNullable<Rule["request"]>): Promise<{ hostId: string; path: string }> {
    const machine = await waitForWork(() => resolveReviewMachine(bb.sdk, request));
    if (machine.type !== "existing") {
      throw new Error("commit reviews need the rule to run on an existing machine with a project checkout");
    }
    return reviewSource(request, machine);
  }

  /** The project checkout to prepare in: the review machine's own, or the default one when BB creates the machine. */
  async function reviewSource(
    request: NonNullable<Rule["request"]>, machine: ReviewMachine,
  ): Promise<{ hostId: string; path: string }> {
    const project = await waitForWork(() => bb.sdk.projects.get({ projectId: request.projectId }));
    const source = project.sources.find(candidate => candidate.path && candidate.hostId &&
      (machine.type === "existing" ? candidate.hostId === machine.hostId : candidate.isDefault));
    if (!source?.path || !source.hostId) {
      throw new Error(machine.type === "existing"
        ? `the project has no checkout on review machine ${machine.hostId}`
        : "the project has no default checkout to prepare the review in");
    }
    return { hostId: source.hostId, path: source.path };
  }

  type CommitTarget = { headSha: string; baseSha: string; branch: string; changeKey: string; patchId: string | null; testGrowth?: string };

  /**
   * One review lifecycle per rule and change key at a time, so a candidate's
   * earlier verdict cannot change between choosing it and recording this one.
   */
  async function startCommitReview(rule: Rule, target: CommitTarget): Promise<CommitReview> {
    const key = JSON.stringify([rule.id, target.changeKey]);
    const active = commitReviews.listRunning().find(review => review.ruleId === rule.id && review.changeKey === target.changeKey);
    if (active !== undefined || commitKeysStarting.has(key)) {
      throw new Error(`a commit review for change key '${target.changeKey}' is already running${
        active === undefined ? "" : ` (${active.id})`
      }; wait for its verdict or cancel it`);
    }
    commitKeysStarting.add(key);
    try {
      return await startCommitReviewOnce(rule, target);
    } finally {
      commitKeysStarting.delete(key);
    }
  }

  async function startCommitReviewOnce(rule: Rule, target: CommitTarget): Promise<CommitReview> {
    if (!rule.enabled) throw new Error(`rule '${rule.name}' is disabled`);
    if (needsIsolation(rule)) throw new Error(ISOLATION_REQUIRED);
    let request = rule.request;
    if (request === null) {
      throw new Error(`rule '${rule.name}' has no agent configuration — open it in the SlopCop panel and save it once`);
    }
    if (ghLogin === null) throw new Error("SlopCop's gh is not authenticated; see `bb slopcop status`");
    const ghRequest: GhClient["request"] = (...args) => waitForWork(() => gh.request(...args));
    await verifyCommitBranch(ghRequest, { repo: rule.repo, headSha: target.headSha, branch: target.branch });
    // A verdict carries, or is followed up, only under the prompt and agent it was given under.
    const policy = commitPolicy(rule);
    const latest = commitReviews.latestVerdict(rule.id, target.changeKey, policy);
    const prior = latest !== null && latest.repo === rule.repo ? latest : null;
    const priorOpen = prior === null ? [] : openMustFix(prior);
    const exact = commitReviews.findExactVerdict(rule.id, rule.repo, policy, target.baseSha, target.headSha);
    if (exact !== null) {
      const exactSettledIds = new Set(exact.findings.map(finding => finding.id));
      const allPriorOpenSettled = priorOpen.length === 0 || (
        prior !== null &&
        (exact.id === prior.id || exact.startedAt > prior.startedAt) &&
        priorOpen.every(finding => exactSettledIds.has(finding.id))
      );
      if (allPriorOpenSettled) {
        const carried: CommitReview = {
          id: newId("commit"),
          ruleId: rule.id,
          ruleName: rule.name,
          repo: rule.repo,
          ...target,
          policy,
          mode: "carried",
          priorReviewId: exact.id,
          interdiffTree: null,
          scopeNote: `carried from ${exact.id}: exact match on base ${exact.baseSha} and head ${exact.headSha} (${exact.changeKey})`,
          files: [],
          diffDelivery: null,
          status: exact.status,
          verdict: exact.verdict,
          findings: openMustFix(exact),
          body: exact.body,
          detail: null,
          threadId: null,
          provider: exact.provider,
          model: exact.model,
          modelSource: exact.modelSource,
          repairAttempted: false,
          repairMinVerdict: null,
          repairRequestedAt: null,
          stage: "single",
          finderCandidates: null,
          startedAt: Date.now(),
          finishedAt: Date.now(),
        };
        commitReviews.insert(carried);
        announce();
        bb.log.info(`commit review ${carried.id} carried ${exact.id} (${carried.status}) via exact SHA dedupe onto ${target.changeKey}@${target.headSha.slice(0, 12)}`);
        return carried;
      }
    }
    const useFinderVerifier = rule.pipeline === "finder-verifier";
    const commit = { repo: rule.repo, headSha: target.headSha, baseSha: target.baseSha };
    const scope = {
      prior: prior === null ? null : { head: prior.headSha, base: prior.baseSha },
      maxLines: FOLLOW_UP_MAX_LINES,
      maxFileRatio: FOLLOW_UP_MAX_FILE_RATIO,
      ...(useFinderVerifier ? { includePrepack: true } : {}),
      ...(useFinderVerifier && target.testGrowth !== undefined ? { testGrowth: target.testGrowth } : {}),
    };
    const fallback = fallbackRequest(rule);
    let prepared: CommitPreparation;
    /** What the first reviewer met when its machine could not even prepare the review. */
    let met: string | null = null;
    try {
      prepared = await prepareCommit(request, commit, scope, fallback === null ? undefined : FIRST_PREPARE_TIMEOUT_MS);
    } catch (error) {
      if (fallback === null || watcherSignal?.aborted === true) throw error;
      met = `${reviewerName(request)}: ${messageOf(error)}`;
      bb.log.warn(`a commit review for ${rule.name} starts with ${reviewerName(fallback)} — ${met}`);
      request = fallback;
      prepared = await prepareCommit(request, commit, scope);
    }
    const reviewer = request;
    if (prepared.kind === "refused") throw new Error(prepared.detail);
    const follow = prepared.follow;
    const mode: CommitReview["mode"] = follow?.kind === "fix" ? "follow-up" : follow?.kind === "unchanged" ? "carried" : "full";
    const stage: CommitReviewStage = useFinderVerifier && mode === "full" ? "finder" : "single";
    const patchBase64 = follow?.kind === "fix" ? follow.patchBase64 : mode === "full" ? prepared.patchBase64 : null;
    const prepackBase64 = useFinderVerifier && mode !== "carried" && prepared.prepackBase64 != null && prepared.prepackBase64.length > 0
      ? prepared.prepackBase64
      : null;
    const scopeNote = follow?.kind === "full"
      ? `${follow.reason}: ${follow.detail}`
      : follow?.kind === "fix" && follow.conflictedFiles !== undefined
        ? `conflict_scoped: ${follow.conflictedFiles.length} conflicted + ${follow.files.length - follow.conflictedFiles.length} fix file(s) of ${prepared.files.length} branch files`
        : null;
    const review: CommitReview = {
      id: newId("commit"),
      ruleId: rule.id,
      ruleName: rule.name,
      repo: rule.repo,
      ...target,
      policy,
      mode,
      priorReviewId: prior?.id ?? null,
      interdiffTree: follow?.kind === "fix" || follow?.kind === "unchanged" ? follow.tree : null,
      scopeNote,
      files: follow?.kind === "fix" ? follow.files : mode === "carried" ? [] : prepared.files,
      diffDelivery: mode === "carried" ? null : patchBase64 === null ? "worktree" : "attached",
      status: "running",
      verdict: null,
      findings: [],
      body: null,
      detail: null,
      threadId: null,
      provider: reviewer.providerId,
      model: reviewer.model,
      modelSource: "requested",
      repairAttempted: false,
      repairMinVerdict: null,
      repairRequestedAt: null,
      stage,
      finderCandidates: null,
      startedAt: Date.now(),
      finishedAt: null,
    };
    if (mode === "carried") {
      // The candidate is the reviewed change on a later base: its verdict and
      // open must-fix findings stand, under their original IDs.
      const carried: CommitReview = {
        ...review,
        status: prior!.status,
        verdict: prior!.verdict,
        findings: openMustFix(prior!),
        scopeNote: `carried from ${prior!.id}: the same change on base ${target.baseSha}`,
        body: prior!.body,
        provider: prior!.provider,
        model: prior!.model,
        modelSource: prior!.modelSource,
        finishedAt: Date.now(),
      };
      commitReviews.insert(carried);
      announce();
      bb.log.info(`commit review ${carried.id} carried ${prior!.id} (${carried.status}) onto ${target.headSha.slice(0, 12)}`);
      return carried;
    }
    commitStarting.add(review.id);
    commitReviews.insert(review);
    try {
      const { defaultThreadSection } = await readSettings();
      const sectionId = resolveThreadSectionId(
        defaultThreadSection,
        defaultThreadSection.length > 0
          ? await waitForWork(() => bb.sdk.threadSections.list())
          : [],
      );
      const patch = patchBase64 === null ? undefined : await waitForWork(() =>
        bb.sdk.projects.attachments.upload({
          projectId: reviewer.projectId, filename: `slopcop-${review.id}.patch`,
          clientFile: Buffer.from(patchBase64, "base64"), mimeType: "text/plain",
        }),
      );
      const prepack = prepackBase64 === null ? undefined : await waitForWork(() =>
        bb.sdk.projects.attachments.upload({
          projectId: reviewer.projectId, filename: `slopcop-${review.id}-prepack.md`,
          clientFile: Buffer.from(prepackBase64, "base64"), mimeType: "text/markdown",
        }),
      );
      const attachments = [patch, prepack].filter((item): item is NonNullable<typeof item> => item !== undefined);
      // Preparation fetched head into this machine's checkout, so BB creates
      // the worktree from that exact commit rather than a branch that can move.
      const environment = await waitForWork(() => pinnedReviewEnvironment(bb.sdk, reviewer, target.headSha));
      const closedEarlier = prior === null ? [] : commitReviews.listClosedMustFix(rule.id, target.changeKey, policy, openMustFix(prior));
      const prompt = stage === "finder"
        ? buildCommitFinderPrompt(rule, review, prior, patch?.name ?? null, prepack?.name ?? null, closedEarlier)
        : buildCommitPrompt(
            rule,
            review,
            prior,
            patch?.name ?? null,
            {
              ...(follow?.kind === "fix"
                ? { conflictedFiles: follow.conflictedFiles, revertedConflictedFiles: follow.revertedConflictedFiles }
                : {}),
              ...(prepack === undefined ? {} : { prepackName: prepack.name }),
              closedEarlier,
            },
          );
      const title = stage === "finder"
        ? `SlopCop commit finder: ${rule.name} — ${target.headSha.slice(0, 12)} [${review.id}:finder]`
        : `SlopCop commit${mode === "follow-up" ? " follow-up" : ""}: ${rule.name} — ${target.headSha.slice(0, 12)} [${review.id}]`;
      const brief: ReviewerBrief = {
        ...(attachments.length === 0 ? { prompt } : { input: [{ type: "text", text: prompt }, ...attachments] }),
        title,
      };
      attempts.begin(review.id, reviewerName(reviewer), brief, met);
      const { attempt } = attempts.get(review.id)!;
      const thread = await waitForWork(() => bb.sdk.threads.spawn({
        ...spawnExecution(reviewer),
        environment,
        ...brief,
        title: title + titleTag(review.id),
        visibility: rule.visibility,
        ...(sectionId === undefined ? {} : { sectionId }),
      } as never));
      const threadId = (thread as { id: string }).id;
      bb.log.info(`started ${mode} commit review ${review.id} (${rule.name} ${rule.repo}@${target.headSha.slice(0, 12)}) -> ${threadId}`);
      await bindCommitThread(review.id, threadId, attempt);
      return commitReviews.get(review.id)!;
    } catch (error) {
      // On shutdown a spawn may still create the thread; the next load's sweep
      // binds it by title or records the review incomplete.
      if (watcherSignal?.aborted === true) throw error;
      const detail = `the review did not start: ${error instanceof Error ? error.message : String(error)}`;
      if (await goOnCommitReview(review, detail)) return commitReviews.get(review.id)!;
      recordOutcome(review, { status: "incomplete", detail, body: null }, {
        provider: null,
        model: null,
        modelSource: null,
      });
      announce();
      throw new Error(`${detail} (commit review ${review.id})`);
    } finally {
      commitStarting.delete(review.id);
    }
  }

  /**
   * Records `incomplete` before anything else can finish the review, then stops
   * its thread. Returns false when the review already finished.
   */
  async function endCommitReview(review: CommitReview, detail: string): Promise<boolean> {
    const won = commitReviews.finish(review.id, { status: "incomplete", detail, body: null }, {
      provider: review.provider,
      model: review.model,
      modelSource: review.modelSource,
    });
    if (!won) return false;
    announce();
    bb.log.info(`commit review ${review.id}: incomplete — ${detail}`);
    const { threadId } = commitReviews.get(review.id)!;
    if (threadId !== null) await retireReviewThread(threadId);
    else if (!commitStarting.has(review.id) && !commitSwitching.has(review.id)) {
      // A start interrupted before binding may still have created the thread.
      for (const orphan of await findCommitThreads(review.id)) await retireReviewThread(orphan);
    }
    return true;
  }

  async function cancelCommitReview(review: CommitReview): Promise<CommitReview> {
    const won = await endCommitReview(review, "cancelled by caller");
    const current = commitReviews.get(review.id)!;
    if (!won) throw new Error(`commit review ${review.id} already finished: ${current.status}`);
    return current;
  }

  const COMMIT_SWEEP_MS = 15_000;
  const COMMIT_UNSTARTED_GRACE_MS = 120_000;
  const COMMIT_READ_ATTEMPTS = 5;
  const commitReadFailures = new Map<string, number>();

  async function findCommitThreads(reviewId: string, stage?: CommitReviewStage): Promise<string[]> {
    const names = [`[${reviewId}]`, `[${reviewId}:finder]`, `[${reviewId}:verifier]`];
    const suffixes = stage === undefined
      ? [...names, ...names.map(name => name + FALLBACK_TAG)]
      : [(stage === "single" ? names[0]! : `[${reviewId}:${stage}]`) + titleTag(reviewId)];
    const matches = new Set<string>();
    for (const archived of [false, true]) {
      for (let offset = 0; ; offset += 100) {
        const threads = await waitForWork(() => bb.sdk.threads.list({
          originPluginId: bb.pluginId, includeHidden: true, archived, limit: 100, offset,
        }));
        for (const thread of threads) {
          if (
            thread.originPluginId === bb.pluginId &&
            suffixes.some(suffix => thread.title?.endsWith(suffix) === true)
          ) {
            matches.add(thread.id);
          }
        }
        if (threads.length < 100) break;
      }
    }
    return [...matches];
  }

  /**
   * Finishes running commit reviews from their threads' state. Events are
   * process-local and a thread can end unannounced (archived before its ID was
   * bound, or while this plugin was not loaded), so this runs on a schedule and
   * does not wait for GitHub or the PR watcher.
   */
  async function sweepCommitReviews(): Promise<void> {
    for (const review of commitReviews.listRunning()) {
      if (commitStarting.has(review.id) || commitSwitching.has(review.id)) continue;
      try {
        let threadId = review.threadId;
        if (threadId === null) {
          // A start interrupted between spawn and binding its thread.
          const matches = await findCommitThreads(review.id, review.stage ?? "single");
          if (matches.length === 1) {
            threadId = matches[0]!;
            commitReviews.setThread(review.id, threadId);
            if (commitReviews.get(review.id)?.status !== "running") {
              // Cancelled while the thread was being looked up.
              await cleanUpCommitThread(threadId, true);
              continue;
            }
          } else {
            const rule = store.getRule(review.ruleId);
            const second = matches.length === 0 && attempts.get(review.id)?.attempt === 2 && rule !== null ? fallbackRequest(rule) : null;
            if (second !== null) {
              // The load ended between two reviewers.
              detach(launchCommitFallback(review, second));
              continue;
            }
            const unstartedBase = review.stage === "verifier"
              ? (review.stageStartedAt ?? review.startedAt)
              : review.startedAt;
            if (matches.length > 1 || Date.now() - unstartedBase > COMMIT_UNSTARTED_GRACE_MS) {
              await finishCommitReview(review, null, matches.length > 1
                ? "more than one thread claims this review"
                : "the review thread never started");
              for (const orphan of matches) await cleanUpCommitThread(orphan, true);
            }
            continue;
          }
        }
        if (review.repairRequestedAt != null && Date.now() - review.repairRequestedAt < REPAIR_SWEEP_GRACE_MS) {
          commitReadFailures.delete(review.id);
          continue;
        }
        if (finalizing.has(threadId)) {
          commitReadFailures.delete(review.id);
          continue;
        }
        const bound = { ...review, threadId };
        const thread = (await waitForWork(() => bb.sdk.threads.get({ threadId: threadId! }))) as {
          status: string;
          archivedAt?: number | null;
          deletedAt?: number | null;
          queuedMessageCount?: number;
        };
        const outcome = reviewThreadOutcome(thread);
        if (outcome.kind === "running" || (thread.queuedMessageCount ?? 0) > 0) {
          commitReadFailures.delete(review.id);
          continue;
        }
        if (outcome.kind === "finished") {
          // The failure count resets only once the output was read too.
          const output = (await waitForWork(() => bb.sdk.threads.output({ threadId: threadId! }))).output;
          const fresh = commitReviews.get(review.id);
          if (
            fresh === null ||
            fresh.status !== "running" ||
            finalizing.has(threadId) ||
            (fresh.repairRequestedAt != null && Date.now() - fresh.repairRequestedAt < REPAIR_SWEEP_GRACE_MS)
          ) {
            continue;
          }
          await finishRun(threadId, output, null, false, true);
          continue;
        }
        if (thread.status === "error" && (await retryQueuedFor(threadId))) continue;
        const fresh = commitReviews.get(review.id);
        if (
          fresh === null ||
          fresh.status !== "running" ||
          finalizing.has(threadId) ||
          (fresh.repairRequestedAt != null && Date.now() - fresh.repairRequestedAt < REPAIR_SWEEP_GRACE_MS)
        ) {
          continue;
        }
        await finishRun(threadId, null, outcome.reason ?? (await describeThreadFailure(threadId, null)), false, true);
      } catch (error) {
        watcherSignal?.throwIfAborted();
        const message = error instanceof Error ? error.message : String(error);
        const failures = (commitReadFailures.get(review.id) ?? 0) + 1;
        commitReadFailures.set(review.id, failures);
        bb.log.warn(`could not read commit review ${review.id} (attempt ${failures}): ${message}`);
        if (failures >= COMMIT_READ_ATTEMPTS) {
          await finishCommitReview(review, null, `SlopCop could not read the review thread: ${message}`)
            .catch(() => undefined);
        }
      }
    }
  }

  function commitReviewOutput(
    review: CommitReview,
    wait?: { elapsedSeconds: number; limitSeconds: number },
    now = Date.now(),
  ) {
    const elapsedSeconds = Math.max(0, Math.floor(((review.finishedAt ?? now) - review.startedAt) / 1000));
    return {
      id: review.id,
      repo: review.repo,
      rule: review.ruleName,
      changeKey: review.changeKey,
      patchId: review.patchId,
      headSha: review.headSha,
      baseSha: review.baseSha,
      branch: review.branch,
      mode: review.mode,
      stage: review.stage ?? "single",
      priorReviewId: review.priorReviewId,
      scopeNote: review.scopeNote,
      status: review.status,
      verdict: review.verdict,
      findings: review.findings,
      // Only a verdict has open findings to override; an incomplete review has none to name.
      openMustFix: review.status === "pass" || review.status === "findings" ? openMustFix(review).map(finding => finding.id) : null,
      body: review.body,
      detail: review.detail,
      firstReviewer: attempts.get(review.id)?.met ?? null,
      threadId: review.threadId,
      provider: review.provider,
      model: review.model,
      modelSource: review.modelSource,
      filesChanged: review.files.length,
      diffDelivery: review.diffDelivery,
      startedAt: review.startedAt,
      finishedAt: review.finishedAt,
      elapsedSeconds,
      repairAttempt: review.repairAttempted ? 1 : 0,
      maxRepairAttempts: 1,
      ...(wait === undefined ? {} : { waitElapsedSeconds: wait.elapsedSeconds, waitLimitSeconds: wait.limitSeconds }),
    };
  }

  function describeCommitReview(
    review: CommitReview,
    wait?: { elapsedSeconds: number; limitSeconds: number },
    now = Date.now(),
  ): string {
    const elapsedSeconds = Math.max(0, Math.floor(((review.finishedAt ?? now) - review.startedAt) / 1000));
    const timing = `timing: elapsed ${formatCommitReviewDuration(elapsedSeconds)}; format repair ${review.repairAttempted ? 1 : 0} of 1${wait === undefined ? "" : `; waited ${wait.elapsedSeconds}s of ${wait.limitSeconds}s`}`;
    const met = attempts.get(review.id)?.met ?? null;
    const lines = [
      `${review.id}  ${review.status}  ${review.mode}  ${review.ruleName}  ${review.repo}  change ${review.changeKey}`,
      `head ${review.headSha}  base ${review.baseSha}  (${review.files.length} paths, branch ${review.branch})`,
      timing,
      ...(review.priorReviewId === null ? [] : [`follows: ${review.priorReviewId}`]),
      ...(review.scopeNote === null ? [] : [`scope: ${review.scopeNote}`]),
      ...(review.diffDelivery === "worktree" ? ["diff: too large to attach; the reviewer read it from Git"] : []),
      ...(review.status === "incomplete" ? [] : openMustFix(review)).map(finding => `open must-fix ${finding.id}: ${finding.title ?? finding.text.split("\n")[0]}`),
      `reviewer: ${review.provider ?? "unknown"} ${review.model ?? ""}${review.modelSource === "fallback" ? " (fallback)" : ""}`.trimEnd(),
      ...(met === null ? [] : [`first reviewer: ${met}`]),
      ...(review.threadId === null ? [] : [`thread: ${review.threadId}`]),
      ...(review.detail === null ? [] : [`detail: ${review.detail}`]),
    ];
    return review.body === null ? lines.join("\n") : `${lines.join("\n")}\n\n${review.body}`;
  }

  // --- shared helpers for rpc + cli ---------------------------------------

  function resolveRule(idOrName: string): Rule {
    const rule = store.getRule(idOrName) ?? store.findRuleByName(idOrName);
    if (rule === null) throw new Error(`no rule named '${idOrName}'`);
    return rule;
  }

  function resolveGate(idOrName: string): GateCheck {
    const gate = store.getGate(idOrName) ?? store.findGateByName(idOrName);
    if (gate === null) throw new Error(`no gate named '${idOrName}'`);
    return gate;
  }

  function saveGate(
    id: string | null,
    input: z.infer<typeof gateInputSchema>,
  ): GateCheck {
    const now = Date.now();
    const existing = id === null ? null : store.getGate(id);
    const clash = store
      .listGates()
      .find(
        (gate) =>
          gate.id !== existing?.id &&
          gate.name.toLowerCase() === input.name.toLowerCase(),
      );
    if (clash !== undefined) {
      throw new Error(`gate '${clash.name}' already uses the name '${input.name}'`);
    }
    const gate: GateCheck = {
      id: existing?.id ?? newId("gate"),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...input,
    };
    store.upsertGate(gate);
    return gate;
  }

  async function waitForPullRequestHead(
    repo: string,
    prNumber: number,
    expectedHead?: string,
  ): Promise<PullRequest> {
    if (expectedHead === undefined) {
      return gh.getPullRequest(repo, prNumber);
    }
    const timeout = new AbortController();
    let observedHead = "not observed";
    const timer = setTimeout(() => timeout.abort(new Error(
      `PR #${prNumber} head did not match within 60 seconds: expected ${expectedHead}, observed ${observedHead}. No run created.`,
    )), 60_000);
    const signal = watcherSignal === undefined
      ? timeout.signal
      : AbortSignal.any([watcherSignal, timeout.signal]);
    try {
      while (true) {
        const pullRequest = await waitForAbort(
          () => gh.getPullRequest(repo, prNumber),
          signal,
        );
        observedHead = pullRequest.headRefOid;
        if (observedHead === expectedHead) return pullRequest;
        await sleep(2_000, signal);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async function checkPr(
    rule: Rule,
    prNumber: number,
    expectedHead?: string,
    options: { includeDraft?: boolean } = {},
  ) {
    let pullRequest: PullRequest;
    if (expectedHead === undefined) {
      pullRequest = await gh.getPullRequest(rule.repo, prNumber);
    } else {
      const timeout = new AbortController();
      let observedHead = "not observed";
      const timer = setTimeout(() => timeout.abort(new Error(
        `PR #${prNumber} head did not match within 60 seconds: expected ${expectedHead}, observed ${observedHead}. No run created.`,
      )), 60_000);
      const signal = watcherSignal === undefined
        ? timeout.signal
        : AbortSignal.any([watcherSignal, timeout.signal]);
      try {
        while (true) {
          pullRequest = await waitForAbort(() => gh.getPullRequest(rule.repo, prNumber), signal);
          observedHead = pullRequest.headRefOid;
          if (observedHead === expectedHead) break;
          await sleep(2_000, signal);
        }
      } finally {
        clearTimeout(timer);
      }
    }
    if (!await hydrateFiles([rule], rule.repo, pullRequest)) {
      throw new Error(`could not list files for ${rule.repo}#${prNumber}`);
    }
    const result = evaluateRule(rule, pullRequest, "manual", options);
    return { pullRequest, result };
  }

  function otherRuleNames(run: Run): string[] {
    return store
      .listRules()
      .filter((rule) => rule.repo === run.repo && rule.name !== run.ruleName)
      .map((rule) => rule.name);
  }

  function saveRule(
    id: string | null,
    input: z.infer<typeof ruleInputSchema>,
  ): Rule {
    const now = Date.now();
    const existing = id === null ? null : store.getRule(id);
    // Comments name their rule, so two rules sharing a name could claim each
    // other's reviews.
    const clash = store
      .listRules()
      .find(
        (rule) =>
          rule.id !== existing?.id &&
          markerRuleName(rule.name) === markerRuleName(input.name),
      );
    if (clash !== undefined) {
      throw new Error(`rule '${clash.name}' already uses the name '${input.name}'`);
    }
    const rule: Rule = {
      id: existing?.id ?? newId("rule"),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...input,
      fallback: input.fallback === undefined ? existing?.fallback ?? null : input.fallback,
    };
    store.upsertRule(rule);
    if (existing !== null) {
      const oldPolicy = commitPolicy(existing);
      const newPolicy = commitPolicy(rule);
      if (oldPolicy !== newPolicy) {
        const active = commitReviews.countActivePolicyPriors(rule.id, oldPolicy);
        if (active.reviews > 0) {
          bb.log.warn(
            `rule '${rule.name}' policy changed (${oldPolicy.slice(0, 8)} -> ${newPolicy.slice(0, 8)}), resetting ${active.changeKeys} active branch prior(s) (${active.reviews} recent verdict(s))`,
          );
        }
      }
    }
    if (needsIsolation(rule)) {
      bb.log.warn(
        `rule '${rule.name}' will not review anything: ${ISOLATION_REQUIRED}`,
      );
    }
    return rule;
  }

  /** Why BB cannot run this agent request, or null. */
  async function reviewerProblem(request: ThreadRequest, check: { permission: boolean; reasoning: boolean }): Promise<string | null> {
    if (!check.permission && !check.reasoning) return null;
    const providers = await bb.sdk.providers.catalog();
    const provider = providers.find(entry => entry.id === request.providerId)?.info;
    if (!provider) return `no registered BB provider '${request.providerId}'`;
    const permissionModes: readonly string[] = provider.capabilities.permissionModes;
    if (check.permission && request.permissionMode !== undefined && !permissionModes.includes(request.permissionMode)) {
      return `Provider ${provider.id} does not support permission '${request.permissionMode}'. Allowed: ${permissionModes.join(", ")}.`;
    }
    if (check.reasoning && typeof request.reasoningLevel === "string") {
      const machine = await resolveReviewMachine(bb.sdk, request);
      let levels = provider.reasoningLevels?.map(level => level.id) ?? [];
      if (machine.type === "existing") {
        const options = await bb.sdk.system.executionOptions({
          hostId: machine.hostId, projectId: request.projectId, providerId: provider.id, selectedModel: request.model,
        });
        const model = [...options.models, ...options.selectedOnlyModels].find(entry => entry.model === request.model);
        if (model?.reasoningDiscovery === "known" && model.supportedReasoningEfforts.length > 0) {
          levels = model.supportedReasoningEfforts.map(effort => effort.reasoningEffort);
        }
      }
      if (levels.length > 0 && !levels.includes(request.reasoningLevel)) {
        return `Provider ${provider.id} does not support reasoning '${request.reasoningLevel}' for ${request.model}. Allowed: ${levels.join(", ")}.`;
      }
    }
    return null;
  }

  // --- rpc -----------------------------------------------------------------

  bb.rpc.register(rpcContract, {
    listRules: () => ({ rules: store.listRules().map(toRuleOutput) }),

    saveRule: ({ id, rule }) => ({ rule: toRuleOutput(saveRule(id, rule)) }),

    deleteRule: ({ id }) => {
      store.deleteRule(id);
      announce();
      return { ok: true };
    },

    setRuleEnabled: ({ id, enabled }) => {
      const rule = store.getRule(id);
      if (rule === null) throw new Error("rule not found");
      store.upsertRule({ ...rule, enabled, updatedAt: Date.now() });
      announce();
      return { ok: true };
    },

    listRuns: ({ ruleId, limit }) => ({
      runs: store.listRuns({ ruleId: ruleId ?? undefined, limit }),
    }),

    getRunComments: ({ runId }) => ({
      comments: store
        .listComments(runId)
        .map(({ runId: _runId, ...rest }) => rest),
    }),

    checkPr: async ({ ruleId, prNumber }) => {
      const rule = resolveRule(ruleId);
      const { pullRequest, result } = await checkPr(rule, prNumber);
      return {
        matched: result.matched,
        reason: result.matched ? null : result.reason,
        prTitle: pullRequest.title,
        prAuthor: pullRequest.author?.login ?? "",
        association: String(pullRequest.authorAssociation),
      };
    },

    dispatchNow: async ({ ruleId, prNumber, force }) => {
      const rule = resolveRule(ruleId);
      const { pullRequest, result } = await checkPr(rule, prNumber);
      if (!result.matched && force !== true) {
        // Refuse rather than silently reviewing: the caller gets the reason and
        // can re-issue with force once a human has judged it.
        return { runId: null, threadId: null, blockedReason: result.reason };
      }
      const dispatched = await dispatch(rule, pullRequest, {
        forcedReason: result.matched ? null : result.reason,
        force,
      });
      const run = store.getRun(dispatched.runId);
      const rejected = dispatched.threadId === null && run !== null &&
        (run.status === "cancelled" || run.status === "incomplete" || run.status === "failed" || run.status === "skipped" ||
          run.status === "no_pr_changes");
      return {
        ...dispatched,
        blockedReason: rejected ? run.detail ?? "review preparation was rejected" : null,
      };
    },

    status: async () => {
      const values = await readSettings();
      return {
        ghAvailable: ghLogin !== null,
        ghLogin,
        watchedRepos: [
          ...new Set([
            ...store
              .listRules()
              .filter((rule) => rule.enabled)
              .map((rule) => rule.repo),
            ...store
              .listGates()
              .filter((gate) => gate.enabled)
              .map((gate) => gate.repo),
          ]),
        ],
        pollSeconds: values.pollSeconds,
        defaultThreadSection: values.defaultThreadSection,
      };
    },
  });

  // --- cli -----------------------------------------------------------------

  bb.cli.register({
    name: "slopcop",
    summary: "Configure automated PR review rules",
    commands: [
      {
        name: "rules",
        summary: "List rules",
        usage: "bb slopcop rules [--json]",
      },
      {
        name: "rules-add",
        summary: "Create a rule",
        usage:
          "bb slopcop rules add --name <n> --repo <owner/repo> --project <name> [--machine <host id|name>] [--model <m>] [--provider <p>] [--permission <mode>] [--prompt <text>] [--paths <glob,…>] [--base <branch>] [--label <l>] [--skip-label <l>] [--trust write_access|past_contributors|anyone] [--settle-minutes <N>] [--pipeline single|finder-verifier] [--fallback \"<provider> <model> <reasoning> [machine]\"|none] [--live] [--hidden]",
      },
      {
        name: "rules-edit",
        summary: "Update a rule",
        usage: "bb slopcop rules edit <id|name> [same flags as add]",
      },
      {
        name: "rules-toggle",
        summary: "Toggle or delete a rule",
        usage: "bb slopcop rules enable <id|name>",
      },
      {
        name: "gates",
        summary: "List deterministic command check gates",
        usage: "bb slopcop gates [--json]",
      },
      {
        name: "gates-add",
        summary: "Create or update a deterministic command check gate",
        usage:
          "bb slopcop gates add --name <check-name> --repo <owner/repo> --repo-dir <path> --command <cmd> [--timeout <sec>] [--trust write_access|past_contributors|anyone] [--live|--shadow]",
      },
      {
        name: "gates-run",
        summary: "Run a command check gate against a PR now",
        usage:
          "bb slopcop gates run <id|name> <pr-number> [--force] [--include-draft] [--head <sha>] [--json]",
      },
      {
        name: "gates-runs",
        summary: "Recent command check gate runs",
        usage: "bb slopcop gates runs [--gate <id|name>] [--limit N] [--json]",
      },
      {
        name: "runs",
        summary: "Recent review runs",
        usage: "bb slopcop runs [--rule <id|name>] [--limit N] [--json]",
      },
      {
        name: "runs-cancel",
        summary: "Cancel an unfinished run and stop its thread if it started",
        usage: "bb slopcop runs cancel <run-id>",
      },
      {
        name: "check",
        summary: "Dry-run a rule against a PR and explain the outcome",
        usage: "bb slopcop check <id|name> <pr-number> [--include-draft]",
      },
      {
        name: "dispatch",
        summary: "Run a rule against a PR now",
        usage: "bb slopcop dispatch <id|name> <pr-number> [--force] [--include-draft] [--head <sha>]",
      },
      {
        name: "verify",
        summary:
          "Re-check a finished live run against GitHub and complete its check",
        usage: "bb slopcop verify [run-id] [--json]",
      },
      {
        name: "show",
        summary: "Show a run and the review body it produced",
        usage: "bb slopcop show [run-id] [--json]",
      },
      {
        name: "status",
        summary: "Show gh auth and watched repos",
        usage: "bb slopcop status",
      },
      {
        name: "commit-review",
        summary: "Review an exact base..head commit range with no pull request; posts nothing",
        usage:
          `bb slopcop commit-review start <rule> --head <sha> --base <sha> --branch <branch> --change-key <key> [--patch-id <id>] [--test-growth <text>] [--json] | show <id> [--wait <seconds ≤${COMMIT_REVIEW_MAX_WAIT_SECONDS}>] [--json] | cancel <id> [--json] | list [--limit N] [--json]`,
      },
    ],
    async run(argv) {
      const flag = (name: string): string | undefined => {
        const index = argv.indexOf(`--${name}`);
        return index >= 0 ? argv[index + 1] : undefined;
      };
      const has = (name: string) => argv.includes(`--${name}`);
      const json = has("json");
      const ok = (stdout: string) => ({ exitCode: 0, stdout });
      const fail = (stderr: string) => ({ exitCode: 1, stderr });
      // No id means the newest run; an id that names no run is refused, never answered with another run.
      const runNamed = (id: string): Run | string => {
        if (id === "" || id.startsWith("--")) return store.listRuns({ limit: 1 })[0] ?? "no runs recorded";
        const run = store.getRun(id);
        if (run !== null) return run;
        return id.startsWith("commit_")
          ? `no such run: ${id} is a commit review; use bb slopcop commit-review show ${id}`
          : `no such run: ${id}`;
      };

      try {
        const [command, rawSub] = argv;
        // A leading flag is not a subcommand: `rules --json` must list, not
        // fall through to the usage error.
        const sub =
          rawSub !== undefined && rawSub.startsWith("--") ? undefined : rawSub;

        if (command === "commit-review") {
          const usage =
            `Usage: bb slopcop commit-review start <rule> --head <sha> --base <sha> --branch <branch> --change-key <key> [--patch-id <id>] [--test-growth <text>] [--json]\n` +
            `       bb slopcop commit-review show <id> [--wait <seconds ≤${COMMIT_REVIEW_MAX_WAIT_SECONDS}>] [--json]\n` +
            `       bb slopcop commit-review cancel <id> [--json]\n` +
            `       bb slopcop commit-review list [--limit N] [--json]`;
          /** A value flag: absent is undefined; present without a value is an error. */
          const value = (name: string): string | undefined => {
            const index = argv.indexOf(`--${name}`);
            if (index < 0) return undefined;
            const given = argv[index + 1];
            if (given === undefined || given.startsWith("--")) throw new Error(`--${name} needs a value`);
            return given;
          };
          const print = (review: CommitReview, wait?: { elapsedSeconds: number; limitSeconds: number }) =>
            ok(json ? JSON.stringify(commitReviewOutput(review, wait), null, 2) : describeCommitReview(review, wait));
          const find = (id: string | undefined) => {
            const review = id === undefined || id.startsWith("--") ? null : commitReviews.get(id);
            if (review === null) throw new Error(`no commit review '${id ?? ""}'`);
            return review;
          };
          if (sub === "start") {
            const ruleRef = argv[2];
            if (ruleRef === undefined || ruleRef.startsWith("--")) return fail(usage);
            const branch = value("branch");
            if (branch === undefined) return fail("--branch is required: the branch in the repository whose tip is --head");
            const changeKey = value("change-key");
            if (changeKey === undefined || !/^[^\s\x00-\x1f]{1,255}$/.test(changeKey)) {
              return fail("--change-key is required: a key that stays the same across a change's candidates, such as its branch (no spaces, at most 255 characters)");
            }
            const patchId = value("patch-id");
            if (patchId !== undefined && !/^[0-9a-f]{40,64}$/.test(patchId)) {
              return fail("--patch-id must be a lowercase hex patch id");
            }
            // Optional Land context. Anything not usable is dropped, never an error.
            const testGrowthArg = argv[argv.indexOf("--test-growth") + 1];
            const testGrowth = argv.includes("--test-growth") && testGrowthArg !== undefined && parseTestGrowth(testGrowthArg) !== null
              ? testGrowthArg
              : undefined;
            return print(await startCommitReview(resolveRule(ruleRef), {
              headSha: assertSha(value("head"), "head"),
              baseSha: assertSha(value("base"), "base"),
              branch,
              changeKey,
              patchId: patchId ?? null,
              ...(testGrowth === undefined ? {} : { testGrowth }),
            }));
          }
          if (sub === "show") {
            let review = find(argv[2]);
            const waitFlag = value("wait");
            let wait: { elapsedSeconds: number; limitSeconds: number } | undefined;
            if (waitFlag !== undefined) {
              const seconds = Number(waitFlag);
              if (!Number.isInteger(seconds) || seconds < 0 || seconds > COMMIT_REVIEW_MAX_WAIT_SECONDS) {
                return fail(`--wait must be a whole number of seconds from 0 to ${COMMIT_REVIEW_MAX_WAIT_SECONDS}`);
              }
              const waitStartedAt = Date.now();
              const deadline = waitStartedAt + seconds * 1000;
              while (review.status === "running" && Date.now() < deadline) {
                await sleep(Math.min(1000, deadline - Date.now()), watcherSignal);
                review = commitReviews.get(review.id)!;
              }
              wait = {
                elapsedSeconds: Math.max(0, Math.floor((Date.now() - waitStartedAt) / 1000)),
                limitSeconds: seconds,
              };
            }
            return print(review, wait);
          }
          if (sub === "cancel") return print(await cancelCommitReview(find(argv[2])));
          if (sub === undefined || sub === "list") {
            const limit = Number(value("limit") ?? 20);
            if (!Number.isInteger(limit) || limit < 1) return fail("--limit must be a positive whole number");
            const reviews = commitReviews.list(limit);
            if (json) return ok(JSON.stringify(reviews.map(review => commitReviewOutput(review)), null, 2));
            if (reviews.length === 0) return ok("No commit reviews yet.");
            return ok(reviews.map(review =>
              `${review.id}  ${review.status}  ${review.ruleName}  ${review.headSha.slice(0, 12)}  base ${review.baseSha.slice(0, 12)}`,
            ).join("\n"));
          }
          return fail(usage);
        }

        if (command === "status") {
          const values = await readSettings();
          const repos = [
            ...new Set([
              ...store
                .listRules()
                .filter((rule) => rule.enabled)
                .map((rule) => rule.repo),
              ...store
                .listGates()
                .filter((gate) => gate.enabled)
                .map((gate) => gate.repo),
            ]),
          ];
          const payload = {
            ghLogin,
            ghAvailable: ghLogin !== null,
            watchedRepos: repos,
            pollSeconds: values.pollSeconds,
            defaultThreadSection: values.defaultThreadSection,
            rules: store.listRules().length,
            gates: store.listGates().length,
          };
          return ok(
            json
              ? JSON.stringify(payload, null, 2)
              : `gh: ${ghLogin ?? "NOT AUTHENTICATED"}\nwatching: ${
                  repos.join(", ") || "(no enabled rules or gates)"
                }\npolling every ${values.pollSeconds}s\ndefault section: ${
                  values.defaultThreadSection || "(unsectioned)"
                }\n${payload.rules} rule(s), ${payload.gates} gate(s)`,
          );
        }

        if (command === "rules" && (sub === undefined || sub === "list")) {
          const rules = store.listRules();
          if (json) return ok(JSON.stringify(rules.map(toRuleOutput), null, 2));
          if (rules.length === 0) return ok("No rules yet.");
          return ok(
            rules
              .map((rule) => {
                const flags = [
                  rule.enabled ? "enabled" : "disabled",
                  rule.mode,
                  ...(rule.pipeline !== "single" ? [`pipeline: ${rule.pipeline}`] : []),
                  ...(rule.fallback === null ? [] : [`fallback: ${rule.fallback.providerId} ${rule.fallback.model}`]),
                  ...(rule.visibility === "hidden" ? ["hidden threads"] : []),
                  describeTrust(rule.authorTrust),
                  `settle: ${rule.settleMinutes} min`,
                ];
                return `${rule.name}  ${rule.repo}  [${flags.join(" · ")}]  ${rule.id}`;
              })
              .join("\n"),
          );
        }

        if (command === "rules" && (sub === "add" || sub === "edit")) {
          const existing = sub === "edit" ? resolveRule(argv[2] ?? "") : null;
          const list = (name: string) =>
            flag(name)
              ?.split(",")
              .map((value) => value.trim())
              .filter((value) => value.length > 0);

          const conditions = existing?.conditions.slice() ?? [];
          const paths = list("paths");
          if (paths !== undefined) {
            const index = conditions.findIndex((c) => c.kind === "paths");
            const next = { kind: "paths" as const, globs: paths };
            if (index >= 0) conditions[index] = next;
            else conditions.push(next);
          }
          const base = flag("base");
          if (base !== undefined) {
            const index = conditions.findIndex((c) => c.kind === "base_branch");
            const next = { kind: "base_branch" as const, globs: [base] };
            if (index >= 0) conditions[index] = next;
            else conditions.push(next);
          }
          const label = list("label");
          if (label !== undefined) {
            conditions.push({ kind: "has_label", labels: label });
          }
          const skipLabel = list("skip-label");
          if (skipLabel !== undefined) {
            conditions.push({ kind: "missing_label", labels: skipLabel });
          }

          const settleMinutes = flag("settle-minutes");
          if (has("settle-minutes") && (settleMinutes === undefined || !/^\d+$/.test(settleMinutes))) {
            return fail("--settle-minutes requires a whole number of minutes (0 or more)");
          }
          const pipelineFlag = flag("pipeline");
          if (has("pipeline") && (pipelineFlag === undefined || !["single", "finder-verifier"].includes(pipelineFlag))) {
            return fail("--pipeline must be 'single' or 'finder-verifier'");
          }
          const parsed = ruleInputSchema.parse({
            name: flag("name") ?? existing?.name,
            repo: flag("repo") ?? existing?.repo,
            enabled: has("disabled") ? false : (existing?.enabled ?? true),
            mode: has("live")
              ? "live"
              : has("shadow")
                ? "shadow"
                : (existing?.mode ?? "shadow"),
            triggers: list("trigger") ??
              existing?.triggers ?? ["ready_for_review"],
            conditions,
            authorTrust:
              flag("trust") ?? existing?.authorTrust ?? "write_access",
            prompt: flag("prompt") ?? existing?.prompt ?? "",
            request: existing?.request ?? null,
            dedupe: flag("dedupe") ?? existing?.dedupe ?? "once_per_pr",
            settleMinutes: settleMinutes === undefined ? existing?.settleMinutes : Number(settleMinutes),
            visibility: has("hidden")
              ? "hidden"
              : has("visible")
                ? "visible"
                : (existing?.visibility ?? "visible"),
            pipeline: pipelineFlag ?? existing?.pipeline ?? "single",
          });

          // Agent configuration from the CLI, so another BB agent can create a
          // dispatchable rule without opening the panel.
          const executionFlags = ["project", "provider", "model", "permission", "reasoning", "machine"];
          for (const name of executionFlags.filter(has)) {
            const value = flag(name);
            if (!value?.trim() || value.startsWith("--")) return fail(`--${name} requires a value`);
          }
          if (executionFlags.some(has)) {
            const previous = parsed.request;
            const projectFlag = flag("project");
            let projectId = previous?.projectId;
            if (projectFlag !== undefined) {
              const projects = await bb.sdk.projects.list();
              const project = projects.find(entry => entry.id === projectFlag)
                ?? projects.find(entry => entry.name === projectFlag);
              if (project === undefined) {
                return fail(`no project named '${projectFlag}'. Available: ${projects.map(entry => entry.name).join(", ")}`);
              }
              projectId = project.id;
            }
            if (projectId === undefined) return fail("use --project to configure the rule's agent");

            let environment: unknown;
            const machineFlag = flag("machine");
            if (machineFlag !== undefined) {
              const hosts = await bb.sdk.hosts.list();
              const host = hosts.find(entry => entry.id === machineFlag)
                ?? hosts.find(entry => entry.name === machineFlag);
              if (host === undefined) {
                return fail(`no machine named '${machineFlag}'. Available: ${hosts.map(entry => entry.name).join(", ")}`);
              }
              // Dispatch rebuilds a fresh git-worktree environment and keeps
              // only the machine (see buildReviewEnvironment), so pinning the
              // machine is the whole placement. Keep a prior provider
              // selection's provider id and inputs.
              const priorEnvironment = previous?.environment;
              const prior = priorEnvironment !== null && typeof priorEnvironment === "object" && !Array.isArray(priorEnvironment)
                ? priorEnvironment as Record<string, unknown> : {};
              environment = {
                ...(prior.type === "provider" ? prior : {}),
                type: "provider",
                environmentProviderId: typeof prior.environmentProviderId === "string" && prior.environmentProviderId !== ""
                  ? prior.environmentProviderId : "git-worktree",
                machine: { type: "existing", hostId: host.id },
              };
            }

            const request = {
              ...previous,
              projectId,
              ...(environment === undefined ? {} : { environment }),
              providerId: flag("provider") ?? previous?.providerId ?? "claude-code",
              model: flag("model") ?? previous?.model ?? "claude-opus-5-5[1m]",
              reasoningLevel: flag("reasoning") ?? (previous === null ? "high" : previous.reasoningLevel),
              permissionMode: flag("permission") ?? (previous === null ? "auto" : previous.permissionMode),
            };
            const problem = await reviewerProblem(request, {
              permission: has("permission") || has("provider") || previous === null,
              reasoning: has("reasoning") || has("provider") || has("model") || previous === null,
            });
            if (problem !== null) return fail(problem);
            // Do not overwrite another edit made while the catalogs loaded.
            if (existing !== null && !isDeepStrictEqual(store.getRule(existing.id), existing)) {
              return fail(`rule '${existing.name}' changed during the edit; rerun the command`);
            }
            parsed.request = request;
          }

          if (has("fallback")) {
            const value = flag("fallback")?.trim() ?? "";
            const [providerId, model, reasoningLevel, ...machine] = value.split(/\s+/);
            if (value === "none") parsed.fallback = null;
            else {
              if (!providerId || value.startsWith("--") || !model || !reasoningLevel) {
                return fail('--fallback needs "<provider> <model> <reasoning> [machine]", or none');
              }
              const hosts = machine.length === 0 ? [] : await bb.sdk.hosts.list();
              const host = hosts.find(entry => entry.id === machine[0]) ?? hosts.find(entry => entry.name === machine.join(" "));
              if (machine.length > 0 && host === undefined) {
                return fail(`no machine named '${machine.join(" ")}'. Available: ${hosts.map(entry => entry.name).join(", ")}`);
              }
              parsed.fallback = { providerId, model, reasoningLevel, ...(host === undefined ? {} : { hostId: host.id }) };
              const request = fallbackRequest({ ...parsed, fallback: parsed.fallback } as Rule);
              if (request === null) return fail("use --project to configure the rule's agent before its fallback");
              const problem = await reviewerProblem(request, { permission: true, reasoning: true });
              if (problem !== null) return fail(problem);
            }
          }

          const oldPolicy = existing === null ? null : commitPolicy(existing);
          const activePriors = existing === null || oldPolicy === null
            ? null
            : commitReviews.countActivePolicyPriors(existing.id, oldPolicy);
          const rule = saveRule(existing?.id ?? null, parsed);
          announce();
          const newPolicy = commitPolicy(rule);
          const policyWarning = oldPolicy !== null && newPolicy !== oldPolicy && (activePriors?.reviews ?? 0) > 0
            ? `\nWARNING: changing '${rule.name}' changes its policy hash (${oldPolicy.slice(0, 8)} -> ${newPolicy.slice(0, 8)}), resetting ${activePriors!.changeKeys} active branch prior(s) (${activePriors!.reviews} recent verdict(s)) to full review on their next candidate.`
            : "";
          const warning = needsIsolation(rule) ? `\nWARNING: this rule will not review anything: ${ISOLATION_REQUIRED}.` : "";
          const unconfigured =
            rule.request === null
              ? "\nNote: no agent configured yet — open the rule in the SlopCop panel and save it once before it can dispatch."
              : "";
          return ok(
            json
              ? JSON.stringify(toRuleOutput(rule), null, 2)
              : `${sub === "add" ? "Created" : "Updated"} '${rule.name}' (${rule.id}) in ${rule.mode} mode.${unconfigured}${warning}${policyWarning}`,
          );
        }

        if (
          command === "rules" &&
          (sub === "enable" || sub === "disable" || sub === "rm")
        ) {
          const rule = resolveRule(argv[2] ?? "");
          if (sub === "rm") {
            store.deleteRule(rule.id);
            announce();
            return ok(`Deleted '${rule.name}'.`);
          }
          store.upsertRule({
            ...rule,
            enabled: sub === "enable",
            updatedAt: Date.now(),
          });
          announce();
          return ok(
            `${sub === "enable" ? "Enabled" : "Disabled"} '${rule.name}'.`,
          );
        }

        if (command === "runs" && sub === "cancel") {
          const runId = argv[2] ?? "";
          if (runId === "") return fail("Usage: bb slopcop runs cancel <run-id>");
          const run = store.getRun(runId);
          if (run === null) return fail(`no such run '${runId}'`);
          if (run.status !== "waiting" && !isReviewInProgress(run)) {
            return fail(
              `run ${run.id} already finished as ${run.status} — nothing to cancel`,
            );
          }
          await cancelRun(run);
          const cancelled = store.getRun(run.id);
          if (json) return ok(JSON.stringify(cancelled, null, 2));
          // A verification already under way for this thread finishes the run
          // on its own verdict; say which one won rather than claiming this.
          if (cancelled !== null && cancelled.status !== "cancelled") {
            return ok(
              `Run ${run.id} (${run.ruleName} #${run.prNumber}) finished as ${cancelled.status} before the cancellation landed.`,
            );
          }
          return ok(
            `Cancelled ${run.id} (${run.ruleName} #${run.prNumber}) — ${cancelled?.detail ?? CANCELLED_DETAIL}.`,
          );
        }

        if (command === "runs") {
          const ruleFlag = flag("rule");
          const rule = ruleFlag === undefined ? null : resolveRule(ruleFlag);
          const limitFlag = Number.parseInt(flag("limit") ?? "20", 10);
          const runs = store.listRuns({
            ruleId: rule?.id,
            limit: Number.isFinite(limitFlag) ? limitFlag : 20,
          });
          if (json) return ok(JSON.stringify(runs, null, 2));
          if (runs.length === 0) return ok("No runs yet.");
          return ok(
            runs
              .map(
                (run) =>
                  `${run.status.padEnd(24)} ${run.ruleName}  #${run.prNumber} ${run.prTitle}` +
                  (run.commentCount > 0
                    ? `  (${run.commentCount} comment(s))`
                    : "") +
                  (run.detail === null ? "" : `\n    ${run.detail}`) +
                  (run.scopeNote === null ? "" : `\n    scope: ${run.scopeNote}`),
              )
              .join("\n"),
          );
        }

        if (command === "verify") {
          const run = runNamed(argv[1] ?? "");
          if (typeof run === "string") return fail(run);
          const blocked = liveVerifyBlockReason(run);
          if (blocked !== null) return fail(blocked);
          const runVerify = () => verifyLive({
            gh,
            repo: run.repo,
            prNumber: run.prNumber,
            ruleName: run.ruleName,
            otherRuleNames: otherRuleNames(run),
            isRecordedRun: (id) => store.getRun(id) !== null,
            runId: run.id,
            startedAt: run.startedAt,
            authenticatedLogin: ghLogin,
          });
          let result = await runVerify();
          // A run that left a carried finding out is not done, however its
          // comments verify: hold it to the same account as the finalizer.
          const read = await readCarry(run, { before: run.startedAt });
          if (read.carried.length > 0 || run.previousVerifiedHead !== null) {
            const hasSummary = result.comments.some(comment => comment.kind === "summary" && comment.attribution === "marker");
            const amended = hasSummary ? await amendPostedSummary(run, read, result, runVerify) : null;
            if (read.carried.length > 0) {
              result = amended ?? {
                    status: "failed",
                    detail: `${read.carried.length} carried off-diff finding(s) have no summary from this run — dispatch a new review`,
                    comments: result.comments,
                  };
            } else if (amended !== null) {
              result = amended;
            }
          }
          store.replaceComments(run.id, result.comments);
          store.updateRun(run.id, {
            status: result.status,
            detail: result.detail,
            commentCount: result.comments.length,
          });
          announce();
          await reportCheck("complete", run, {
            status: result.status,
            commentCount: result.comments.length,
            detail: result.detail,
          });
          return ok(
            json
              ? JSON.stringify(result, null, 2)
              : `${run.id}: ${result.status} (${result.comments.length} comment(s))${
                  result.detail === null ? "" : `\n${result.detail}`
                }`,
          );
        }

        if (command === "show") {
          const run = runNamed(argv[1] ?? "");
          if (typeof run === "string") return fail(run);
          const comments = store.listComments(run.id);
          if (json) return ok(JSON.stringify({ run, comments }, null, 2));
          const header =
            `${run.ruleName} — ${run.repo}#${run.prNumber} ${run.prTitle}\n` +
            `status: ${run.status}${run.mode === "shadow" ? " (shadow — nothing was posted)" : ""}` +
            (run.detail === null ? "" : `\ndetail: ${run.detail}`) +
            (run.scopeNote === null ? "" : `\nscope: ${run.scopeNote}`);
          const bodies = comments
            .map(
              (comment) =>
                `\n--- ${comment.kind}${
                  comment.path === null ? "" : ` ${comment.path}:${comment.line ?? ""}`
                } [${comment.attribution}]${comment.url === null ? "" : ` ${comment.url}`} ---\n${comment.bodyExcerpt}`,
            )
            .join("\n");
          return ok(`${header}\n${bodies || "\n(no comments recorded)"}`);
        }

        if (command === "check" || command === "dispatch") {
          const rule = resolveRule(argv[1] ?? "");
          const prNumber = Number.parseInt(argv[2] ?? "", 10);
          if (!Number.isFinite(prNumber)) return fail("expected a PR number");
          const includeDraft = has("include-draft");

          if (command === "check") {
            const { pullRequest, result } = await checkPr(rule, prNumber, undefined, { includeDraft });
            const pending = store.getDeferredReview(rule.id, rule.repo, prNumber)?.waiting;
            const waiting = pending?.headSha === pullRequest.headRefOid ? pending : null;
            const settleUntil = waiting === null ? null : waiting.startedAt + rule.settleMinutes * 60_000;
            const superseded = store.latestSupersededRun(rule.id, rule.repo, prNumber);
            const payload = {
              matched: result.matched,
              reason: result.matched ? null : result.reason,
              settleUntil,
              superseded: superseded === null ? null : {
                headSha: superseded.headSha, status: superseded.status, reason: superseded.detail,
              },
              pr: {
                number: pullRequest.number,
                title: pullRequest.title,
                author: pullRequest.author?.login ?? "",
                association: pullRequest.authorAssociation,
              },
            };
            const match = result.matched
              ? `MATCH — '${rule.name}' would review #${prNumber} (${pullRequest.title}) in ${rule.mode} mode.`
              : `NO MATCH — ${result.reason}`;
            const details = [
              waiting === null || settleUntil === null ? null : Date.now() < settleUntil
                ? `Head ${waiting.headSha} is waiting to settle (a ${rule.settleMinutes}-minute window).`
                : `Head ${waiting.headSha} has settled and is waiting for dispatch.`,
              superseded === null ? null
                : `Head ${superseded.headSha} was ${superseded.status}: ${superseded.detail}.`,
            ];
            return ok(
              json
                ? JSON.stringify(payload, null, 2)
                : [match, ...details.filter(detail => detail !== null)].join("\n"),
            );
          }

          const expectedHead = flag("head");
          if (has("head") && (!expectedHead || expectedHead.startsWith("--"))) {
            return fail("--head requires the exact pushed commit SHA");
          }
          const { pullRequest, result } = await checkPr(rule, prNumber, expectedHead, { includeDraft });
          if (!result.matched && !has("force")) {
            return fail(
              `'${rule.name}' does not match PR #${prNumber}: ${result.reason}\nRe-run with --force to dispatch anyway.`,
            );
          }
          const dispatched = await dispatch(rule, pullRequest, {
            forcedReason: result.matched ? null : result.reason,
            force: has("force"),
            includeDraft,
          });
          const run = store.getRun(dispatched.runId);
          if (dispatched.threadId === null && run !== null &&
              (run.status === "failed" || run.status === "cancelled" || run.status === "incomplete")) {
            const blockedReason = run.detail ?? "review preparation was rejected";
            return fail(json
              ? JSON.stringify({ ...dispatched, headSha: pullRequest.headRefOid, status: run.status, blockedReason }, null, 2)
              : `Failed to dispatch ${rule.name} for #${prNumber} (${run.status}). head=${pullRequest.headRefOid} run=${dispatched.runId}: ${blockedReason}`);
          }
          const skippedReason = run?.status === "skipped" ? run.detail : null;
          const carriedFrom = run?.scopeNote?.startsWith("carried:") &&
            (run.status === "commented" || run.status === "shadowed")
            ? run.previousVerifiedHead
            : null;
          return ok(
            json
              ? JSON.stringify({
                ...dispatched, headSha: pullRequest.headRefOid, skippedReason,
                carriedFrom,
              }, null, 2)
              : skippedReason !== null
                ? `Skipped ${rule.name} for #${prNumber}. head=${pullRequest.headRefOid} run=${dispatched.runId}: ${skippedReason}`
                : run?.status === "waiting"
                  ? `Queued ${rule.name} for #${prNumber}. head=${pullRequest.headRefOid} run=${dispatched.runId}: ${run.detail}`
                : carriedFrom !== null
                  ? `Carried ${rule.name} for #${prNumber} (${rule.mode} mode). head=${pullRequest.headRefOid} from=${carriedFrom} run=${dispatched.runId}`
                : run?.status === "failed" || run?.status === "incomplete"
                  ? `${run.status === "failed" ? "Failed" : "Incomplete"} ${rule.name} for #${prNumber}. head=${pullRequest.headRefOid} run=${dispatched.runId}: ${run.detail ?? "unknown error"}`
                : `Dispatched ${rule.name} for #${prNumber} (${rule.mode} mode). head=${pullRequest.headRefOid} run=${dispatched.runId} thread=${dispatched.threadId ?? "none"}`,
          );
        }

        if (command === "gates" && (sub === undefined || sub === "list")) {
          const gates = store.listGates();
          if (json) return ok(JSON.stringify(gates, null, 2));
          if (gates.length === 0) return ok("No gates yet.");
          return ok(
            gates
              .map((gate) => {
                const flags = [
                  gate.enabled ? "enabled" : "disabled",
                  gate.mode,
                  describeTrust(gate.authorTrust),
                  `${gate.timeoutSeconds}s`,
                ];
                return `${gate.name}  ${gate.repo}  [${flags.join(" · ")}]  ${gate.id}\n  dir: ${gate.repoDir}\n  cmd: ${gate.command}`;
              })
              .join("\n"),
          );
        }

        if (command === "gates" && (sub === "add" || sub === "edit")) {
          const existing = sub === "edit" ? resolveGate(argv[2] ?? "") : null;
          const timeoutRaw = flag("timeout");
          const timeoutParsed =
            timeoutRaw === undefined
              ? (existing?.timeoutSeconds ?? 60)
              : Number.parseInt(timeoutRaw, 10);
          const parsed = gateInputSchema.parse({
            name: flag("name") ?? existing?.name,
            repo: flag("repo") ?? existing?.repo,
            enabled: has("disabled") ? false : (existing?.enabled ?? true),
            mode: has("live")
              ? "live"
              : has("shadow")
                ? "shadow"
                : (existing?.mode ?? "shadow"),
            authorTrust:
              flag("trust") ?? existing?.authorTrust ?? "write_access",
            repoDir: flag("repo-dir") ?? existing?.repoDir,
            command: flag("command") ?? existing?.command,
            timeoutSeconds: timeoutParsed,
          });
          const gate = saveGate(existing?.id ?? null, parsed);
          announce();
          return ok(
            json
              ? JSON.stringify(gate, null, 2)
              : `${sub === "add" ? "Created" : "Updated"} gate '${gate.name}' (${gate.id}) in ${gate.mode} mode.`,
          );
        }

        if (
          command === "gates" &&
          (sub === "enable" || sub === "disable" || sub === "rm")
        ) {
          const gate = resolveGate(argv[2] ?? "");
          if (sub === "rm") {
            store.deleteGate(gate.id);
            announce();
            return ok(`Deleted gate '${gate.name}'.`);
          }
          store.upsertGate({
            ...gate,
            enabled: sub === "enable",
            updatedAt: Date.now(),
          });
          announce();
          return ok(
            `${sub === "enable" ? "Enabled" : "Disabled"} gate '${gate.name}'.`,
          );
        }

        if (command === "gates" && sub === "runs") {
          const gateFlag = flag("gate");
          const gate = gateFlag === undefined ? null : resolveGate(gateFlag);
          const limitFlag = Number.parseInt(flag("limit") ?? "20", 10);
          const runs = store.listGateRuns({
            gateId: gate?.id,
            limit: Number.isFinite(limitFlag) ? limitFlag : 20,
          });
          if (json) return ok(JSON.stringify(runs, null, 2));
          if (runs.length === 0) return ok("No gate runs yet.");
          return ok(
            runs
              .map(
                (run) =>
                  `${run.status.padEnd(10)} ${run.gateName}  #${run.prNumber} ${run.headSha.slice(0, 12)}` +
                  (run.exitCode === null ? "" : `  (exit ${run.exitCode})`) +
                  (run.output.trim().length === 0
                    ? ""
                    : `\n    ${run.output.trim().split("\n")[0]}`),
              )
              .join("\n"),
          );
        }

        if (command === "gates" && sub === "run") {
          const gate = resolveGate(argv[2] ?? "");
          const prNumber = Number.parseInt(argv[3] ?? "", 10);
          if (!Number.isFinite(prNumber)) return fail("expected a PR number");
          const expectedHead = flag("head");
          if (has("head") && (!expectedHead || expectedHead.startsWith("--"))) {
            return fail("--head requires the exact pushed commit SHA");
          }
          const includeDraft = has("include-draft");
          const force = has("force");
          gh = createGhClient((await readSettings()).ghPath);
          const pullRequest = await waitForPullRequestHead(
            gate.repo,
            prNumber,
            expectedHead,
          );
          const match = evaluateGate(gate, pullRequest, { includeDraft });
          if (!match.matched && !force) {
            return fail(
              `gate '${gate.name}' does not match PR #${prNumber}: ${match.reason}`,
            );
          }
          const outcome = await dispatchGate(
            force && !gate.enabled ? { ...gate, enabled: true } : gate,
            pullRequest,
            { force, includeDraft: includeDraft || force },
          );
          if (json) {
            return ok(
              JSON.stringify(
                { ...outcome, headSha: pullRequest.headRefOid },
                null,
                2,
              ),
            );
          }
          if (outcome.run === null) {
            return fail(outcome.blockedReason ?? "gate did not run");
          }
          return ok(
            `Gate ${gate.name} on #${prNumber} (${gate.mode}): ${outcome.run.status}` +
              ` head=${pullRequest.headRefOid} run=${outcome.run.id}` +
              (outcome.run.output.trim().length === 0
                ? ""
                : `\n${outcome.run.output.trim()}`),
          );
        }

        return fail(
          "Usage: bb slopcop <rules|gates|runs|show|verify|check|dispatch|commit-review|status> …\nRun `bb slopcop rules` or `bb slopcop gates` to list entries.",
        );
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  });

  // --- watcher -------------------------------------------------------------

  bb.background.service("watcher", {
    async start(signal) {
      watcherSignal = signal;
      if (signal.aborted) {
        providerEnvDispose.abort(signal.reason);
      } else {
        signal.addEventListener("abort", () => providerEnvDispose.abort(signal.reason), { once: true });
      }
      // Commit reviews finish from BB thread state alone, so they do not wait
      // for GitHub, PR recovery or polling.
      const stopSweep = new AbortController();
      const sweepSignal = AbortSignal.any([signal, stopSweep.signal]);
      const sweepingCommits = (async () => {
        while (!sweepSignal.aborted) {
          try {
            await sweepCommitReviews();
          } catch (error) {
            if (sweepSignal.aborted) return;
            bb.log.error(`commit review sweep failed: ${error instanceof Error ? error.message : String(error)}`);
          }
          await sleep(COMMIT_SWEEP_MS, sweepSignal).catch(() => undefined);
        }
      })();
      watcherStartedAt = Date.now();
      detach(retireReplacedThreads());
      const supervisingReviews = (async () => {
        // The first wait lets recovery bind threads and publish finished reviews.
        await sleep(SUPERVISE_MS, sweepSignal).catch(() => undefined);
        while (!sweepSignal.aborted) {
          try {
            superviseReviews();
          } catch (error) {
            if (!sweepSignal.aborted) bb.log.warn(`could not supervise reviews: ${messageOf(error)}`);
          }
          await sleep(SUPERVISE_MS, sweepSignal).catch(() => undefined);
        }
      })();
      const sweeping = Promise.all([sweepingCommits, supervisingReviews]);
      try {
        const initial = await readSettings();
        gh = createGhClient(initial.ghPath);
        ghLogin = await waitForWork(() => gh.authenticatedLogin());
        if (ghLogin === null) {
          bb.status.needsConfiguration(
            "`gh` is not authenticated on this machine. Run `gh auth login`, then reload the plugin.",
          );
          await sweeping;
          return;
        }
        bb.log.info(`gh authenticated as ${ghLogin}`);
        recoveringReviews = reconcileUnfinishedRuns();
        try {
          await recoveringReviews;
        } finally {
          recoveringReviews = undefined;
        }

        while (!signal.aborted) {
          const values = await readSettings();
          try {
            provisionDrainRequested = false;
            await drainProvisioningQueue(values);
            await poll(values.maxConcurrent);
          } catch (error) {
            signal.throwIfAborted();
            bb.log.error(
              `poll pass failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          await waitForNextPoll(values.pollSeconds);
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        stopSweep.abort();
        await sweeping;
      }
    },
  });

  bb.onDispose(() => {
    bb.log.info("disposed");
  });

  // Registered last so LIFO disposal aborts provider-env lookups before earlier hooks run.
  bb.onDispose(() => {
    providerEnvDispose.abort();
    threadOriginCache.clear();
    hostLaunchCache.clear();
    hostLaunchInFlight.clear();
  });
}
