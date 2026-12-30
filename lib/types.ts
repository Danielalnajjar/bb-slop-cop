// Shared domain types + zod schemas for SlopCop.
//
// Rules and runs are persisted in the plugin's own SQLite database; the zod
// schemas here are the single validation boundary shared by the RPC contract,
// the CLI, and the row (de)serializers.
import { z } from "zod";

/** GitHub's authorAssociation values, in descending order of trust. */
export const AUTHOR_ASSOCIATIONS = [
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
  "CONTRIBUTOR",
  "FIRST_TIME_CONTRIBUTOR",
  "FIRST_TIMER",
  "MANNEQUIN",
  "NONE",
] as const;
export type AuthorAssociation = (typeof AUTHOR_ASSOCIATIONS)[number];

/**
 * Which authors a rule will review.
 *
 * `write_access` is the default and the only level that actually implies commit
 * rights. GitHub's `CONTRIBUTOR` is a trap: it means "has had a commit merged
 * before", NOT write access, so a drive-by who landed one typo fix qualifies.
 * It is therefore excluded from `write_access` and named honestly in the other
 * level.
 */
export const authorTrustSchema = z.enum([
  "write_access",
  "past_contributors",
  "anyone",
]);
export type AuthorTrust = z.infer<typeof authorTrustSchema>;

export const TRUSTED_ASSOCIATIONS: Record<
  AuthorTrust,
  readonly AuthorAssociation[]
> = {
  write_access: ["OWNER", "MEMBER", "COLLABORATOR"],
  past_contributors: ["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR"],
  anyone: AUTHOR_ASSOCIATIONS,
};

export const conditionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("paths"), globs: z.array(z.string()).min(1) }),
  z.object({ kind: z.literal("base_branch"), globs: z.array(z.string()).min(1) }),
  z.object({ kind: z.literal("has_label"), labels: z.array(z.string()).min(1) }),
  z.object({
    kind: z.literal("missing_label"),
    labels: z.array(z.string()).min(1),
  }),
  z.object({ kind: z.literal("author"), logins: z.array(z.string()).min(1) }),
  z.object({ kind: z.literal("title_matches"), regex: z.string().min(1) }),
  z.object({
    kind: z.literal("max_changed_files"),
    value: z.number().int().positive(),
  }),
]);
export type Condition = z.infer<typeof conditionSchema>;

export const triggerSchema = z.enum([
  "ready_for_review",
  "new_commits",
  "manual",
]);
export type Trigger = z.infer<typeof triggerSchema>;

/**
 * The composer's resolved selections, stored verbatim and replayed at dispatch.
 * Kept loose on purpose: this round-trips through `threads.spawn` and BB owns
 * its exact shape, so SlopCop validates only the fields it reads.
 */
export const threadRequestSchema = z
  .object({
    projectId: z.string(),
    providerId: z.string(),
    model: z.string(),
    reasoningLevel: z.unknown().optional(),
    permissionMode: z.string().optional(),
    serviceTier: z.unknown().optional(),
    executionInputSources: z.unknown().optional(),
    // Both optional: `z.unknown()` is REQUIRED in zod 4, and a CLI-built
    // request legitimately has neither — SlopCop supplies its own prompt at
    // dispatch and drops the composer's stored `input` there anyway.
    environment: z.unknown().optional(),
    input: z.unknown().optional(),
  })
  .passthrough();
export type ThreadRequest = z.infer<typeof threadRequestSchema>;

/** The reviewer that takes a review over when the rule's own agent gives no verdict. */
export const fallbackSchema = z.object({
  providerId: z.string().min(1),
  model: z.string().min(1),
  reasoningLevel: z.string().optional(),
  /** The machine it runs on; without one, the rule's. */
  hostId: z.string().optional(),
}).strict();
export type Fallback = z.infer<typeof fallbackSchema>;

/** Shadow runs review and store the body but never post to GitHub. */
export const ruleModeSchema = z.enum(["shadow", "live"]);
export type RuleMode = z.infer<typeof ruleModeSchema>;

/**
 * Hidden review threads stay out of sidebar organization and raise no unread
 * or notification attention — right for a rule that fires often enough to be
 * noise. Visible is the default so a new rule is watchable while you tune it.
 */
export const visibilitySchema = z.enum(["visible", "hidden"]);
export type Visibility = z.infer<typeof visibilitySchema>;

export const dedupeSchema = z.enum(["once_per_pr", "once_per_head_sha"]);
export const settleMinutesSchema = z.number().int().nonnegative();
export type Dedupe = z.infer<typeof dedupeSchema>;

export const rulePipelineSchema = z.enum(["single", "finder-verifier"]);
export type RulePipeline = z.infer<typeof rulePipelineSchema>;

export const ruleSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "expected owner/repo"),
  enabled: z.boolean(),
  mode: ruleModeSchema,
  triggers: z.array(triggerSchema).min(1),
  conditions: z.array(conditionSchema),
  authorTrust: authorTrustSchema,
  prompt: z.string(),
  request: threadRequestSchema.nullable(),
  dedupe: dedupeSchema,
  settleMinutes: settleMinutesSchema,
  visibility: visibilitySchema,
  pipeline: rulePipelineSchema.default("single"),
  fallback: fallbackSchema.nullable().default(null),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type Rule = z.infer<typeof ruleSchema>;

export const runStatusSchema = z.enum([
  "waiting",
  "dispatched",
  "reviewing",
  "commented",
  "commented_partial",
  "commented_unmarked",
  "commented_unattributed",
  "shadowed",
  "no_comment",
  "no_pr_changes",
  "skipped",
  // A review that never reached a verdict: its thread ended, errored, was
  // retired, or was cancelled first. `failed` is reserved for a review that
  // produced a result and then failed on it.
  "cancelled",
  // The review stopped without the evidence a verdict needs: an input could
  // not be prepared or read, the PR moved, or the deadline passed.
  "incomplete",
  "failed",
]);
export type RunStatus = z.infer<typeof runStatusSchema>;

export const commentKindSchema = z.enum(["summary", "inline", "reply"]);
export type CommentKind = z.infer<typeof commentKindSchema>;

export interface RunComment {
  runId: string;
  githubId: string | null;
  kind: CommentKind;
  path: string | null;
  line: number | null;
  url: string | null;
  bodyExcerpt: string;
  attribution: "marker" | "header" | "account";
}

export interface Run {
  id: string;
  ruleId: string;
  ruleName: string;
  repo: string;
  prNumber: number;
  prTitle: string;
  prAuthor: string;
  headSha: string;
  status: RunStatus;
  mode: RuleMode;
  detail: string | null;
  /** Why a review after a verified head had no attached incremental patch. */
  scopeNote: string | null;
  /** Prior verified head SHA when admitted as a follow-up (or carried) run. */
  previousVerifiedHead: string | null;
  threadId: string | null;
  commentCount: number;
  startedAt: number;
  finishedAt: number | null;
}

/** The PR fields SlopCop reads from the GitHub REST API. */
export interface PullRequest {
  number: number;
  title: string;
  isDraft: boolean;
  isClosed?: boolean;
  headRefOid: string;
  headRefName: string;
  /** Pinned PR merge base; empty until review preparation. */
  baseRefOid: string;
  baseRefName: string;
  author: { login: string } | null;
  authorAssociation: AuthorAssociation | string;
  labels: { name: string }[];
  files: { path: string }[];
  isCrossRepository: boolean;
  updatedAt: string;
}

export const gateNameSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_.-]+$/, "expected check-run name without spaces")
  .refine(
    (name) => name.toLowerCase() !== "slopcop",
    "check name 'SlopCop' is reserved for agent reviews",
  );

export const gateCheckSchema = z.object({
  id: z.string(),
  name: gateNameSchema,
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "expected owner/repo"),
  enabled: z.boolean(),
  mode: ruleModeSchema,
  authorTrust: authorTrustSchema,
  repoDir: z.string().min(1),
  command: z.string().min(1),
  timeoutSeconds: z.number().int().min(5).max(600),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type GateCheck = z.infer<typeof gateCheckSchema>;

export const gateRunStatusSchema = z.enum([
  "running",
  "passed",
  "failed",
  "skipped",
  "error",
]);
export type GateRunStatus = z.infer<typeof gateRunStatusSchema>;

export interface GateRun {
  id: string;
  gateId: string;
  gateName: string;
  repo: string;
  prNumber: number;
  headSha: string;
  baseSha: string;
  status: GateRunStatus;
  mode: RuleMode;
  exitCode: number | null;
  output: string;
  checkRunId: number | null;
  attempts: number;
  startedAt: number;
  finishedAt: number | null;
}
