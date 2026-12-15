import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const reviewSha = z.string().regex(/^[a-f0-9]{40}$/);
/** Largest patch the host returns for attachment; a larger one is read by the reviewer. */
export const MAX_ATTACHED_PATCH_BYTES = 2 * 1024 * 1024;
/** Largest deterministic committed pre-pack markdown attached to a review. */
export const MAX_PREPACK_BYTES = 64 * 1024;
/**
 * Git options for every comparison command, on the host and in the reviewer's
 * worktree. Pinning merge settings lets either side's user config produce the
 * same comparison tree, including the conflict markers of an unresolved merge.
 */
export const REVIEW_GIT_OPTIONS = [
  "--no-replace-objects", "-c", "merge.conflictStyle=merge", "-c", "merge.renames=true",
  "-c", "merge.directoryRenames=conflict",
] as const;

/** The `owner/repo` a GitHub remote URL names, or null for any other remote. */
/**
 * The one comparison every commit-review diff uses, on the host and in the
 * reviewer's worktree: no renames, no external or textconv drivers, and
 * submodule changes always shown, whatever the user's diff config says.
 */
export const COMMIT_DIFF_OPTIONS = ["--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none"] as const;

export function githubRepoOf(remote: string): string | null {
  return /^(?:git@github\.com:|(?:ssh:\/\/git@github\.com|https:\/\/github(?:\.com|\.int\.exe\.xyz))\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(remote)?.[1] ?? null;
}

/** Why a review with an earlier verified head did not get an attached incremental patch. */
export type IncrementalMiss =
  | "oversize"
  | "host_unavailable"
  | "missing_base"
  | "git_error"
  | "history_changed"
  | "base_conflict"
  | "base_moved"
  | "unverified_prior"
  | "forced";

export function formatIncrementalMiss(reason: IncrementalMiss, detail: string): string {
  return `${reason}: ${detail}`;
}

export const reviewDeltaContract = defineRpcContract({
  reviewDelta: {
    input: z.object({
      repo: z.string(),
      sourcePath: z.string(),
      prior: reviewSha,
      priorBase: reviewSha,
      base: reviewSha,
      head: reviewSha,
    }),
    output: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("patch"),
        tree: reviewSha,
        patchBase64: z.base64(),
        baseMerged: z.boolean(),
      }),
      // The patch exists but is too large to return; the reviewer recomputes it.
      z.object({ kind: z.literal("oversize"), tree: reviewSha }),
      z.object({
        kind: z.literal("miss"),
        reason: z.enum(["git_error", "history_changed", "base_conflict"]),
        detail: z.string(),
      }),
    ]),
  },
});
const commitFollowSchema = z.discriminatedUnion("kind", [
  // The candidate is the prior change on the new base, byte for byte.
  z.object({ kind: z.literal("unchanged"), tree: reviewSha }),
  z.object({
    kind: z.literal("fix"),
    tree: reviewSha,
    files: z.array(z.string().min(1)).min(1),
    conflictedFiles: z.array(z.string().min(1)).optional(),
    revertedConflictedFiles: z.array(z.string().min(1)).optional(),
    lines: z.number().int().nonnegative(),
    /** Null when the patch is larger than an attachment; the reviewer reads it from Git. */
    patchBase64: z.base64().nullable(),
  }),
  z.object({
    kind: z.literal("full"),
    reason: z.enum(["git_error", "history_changed", "base_conflict", "large_fix", "binary_fix", "unlisted_path"]),
    detail: z.string(),
  }),
]);

/**
 * Everything a commit review needs from the review machine's checkout, which
 * the review worktree is created from: head and base fetched and verified,
 * the exact changed paths, the patch to attach, and, for a later candidate of
 * a reviewed change, the fix since that review.
 */
export const commitPrepareContract = defineRpcContract({
  prepareCommitReview: {
    input: z.object({
      repo: z.string(),
      sourcePath: z.string(),
      head: reviewSha,
      base: reviewSha,
      prior: z.object({ head: reviewSha, base: reviewSha }).nullable(),
      maxLines: z.number().int().nonnegative(),
      maxFileRatio: z.number().positive().max(1).optional(),
      includePrepack: z.boolean().optional(),
      testGrowth: z.string().optional(),
    }),
    output: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("refused"), detail: z.string() }),
      z.object({
        kind: z.literal("ready"),
        files: z.array(z.string().min(1)).min(1),
        patchBase64: z.base64().nullable(),
        follow: commitFollowSchema.nullable(),
        prepackBase64: z.base64().nullable().optional(),
      }),
    ]),
  },
});
export type CommitPreparation = z.infer<typeof commitPrepareContract.prepareCommitReview.output>;
export type CommitFollow = z.infer<typeof commitFollowSchema>;

/** A comparison the review can use: an attached patch, or one the reviewer reads itself. */
export type ReviewDelta = Exclude<z.infer<typeof reviewDeltaContract.reviewDelta.output>, { kind: "miss" }>;
