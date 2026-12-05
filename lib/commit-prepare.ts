// Runs on the review machine, in the project checkout its review worktree is
// created from. It makes the review's inputs SlopCop's facts rather than the
// reviewer's: head and base are fetched and checked here, the changed paths are
// read losslessly, and the patch the reviewer receives is produced here.
import { execFile } from "node:child_process";
import {
  COMMIT_DIFF_OPTIONS,
  type CommitFollow,
  type CommitPreparation,
  githubRepoOf,
  MAX_ATTACHED_PATCH_BYTES,
  REVIEW_GIT_OPTIONS,
  reviewSha,
} from "./review-delta";

const GIT_TIMEOUT_MS = 45_000;
const MAX_LIST_BYTES = 16 * 1024 * 1024;
const TEST_PATH = /(?:^|\/)(?:test|tests|__tests__|e2e)\/|\.(?:test|spec)\.[^/]+$/;

export interface CommitPrepareInput {
  repo: string;
  sourcePath: string;
  head: string;
  base: string;
  prior: { head: string; base: string } | null;
  maxLines: number;
}

class GitExit extends Error {
  constructor(readonly args: string[], readonly code: unknown, stderr: string) {
    super(`git ${args[0]} failed: ${stderr.trim() || String(code)}`);
  }
}

/**
 * Paths a reviewer can copy back verbatim from
 * `git -c core.quotePath=false diff --name-only` and a Markdown bullet.
 */
export function unlistablePath(path: string): boolean {
  // U+FFFD marks a name that is not valid UTF-8.
  return /[\x00-\x1f\x7f"\\`\uFFFD]/.test(path) || path !== path.trim();
}

export async function prepareCommitReview(
  input: CommitPrepareInput,
  signal: AbortSignal,
): Promise<CommitPreparation> {
  const { sourcePath, head, base } = input;
  /** Exit 1 is an answer for `merge-base --is-ancestor` and a conflict for `merge-tree`. */
  const runRaw = (args: string[], options: { allowExit1?: boolean; maxBuffer?: number } = {}) =>
    new Promise<{ stdout: Buffer; exit1: boolean }>((resolve, reject) => {
      execFile("git", [...REVIEW_GIT_OPTIONS, "-C", sourcePath, ...args], {
        encoding: "buffer", timeout: GIT_TIMEOUT_MS, maxBuffer: options.maxBuffer ?? MAX_LIST_BYTES, signal,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      }, (error, stdout, stderr) => {
        if (error && !(options.allowExit1 === true && error.code === 1)) {
          reject(Object.assign(new GitExit(args, error.code, stderr.toString("utf8")), {
            oversize: error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
          }));
        } else resolve({ stdout, exit1: error?.code === 1 });
      });
    });
  const run = async (args: string[], options: { allowExit1?: boolean } = {}) => {
    const { stdout, exit1 } = await runRaw(args, options);
    return { stdout: stdout.toString("utf8"), exit1 };
  };
  const read = async (args: string[]) => (await run(args)).stdout.trim();
  const isAncestor = async (ancestor: string, descendant: string) =>
    !(await run(["merge-base", "--is-ancestor", ancestor, descendant], { allowExit1: true })).exit1;
  const present = async (commit: string) => {
    if (await run(["cat-file", "-e", `${commit}^{commit}`]).then(() => true, () => false)) return true;
    signal.throwIfAborted();
    return run(["fetch", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance",
      "--no-prune", "--no-recurse-submodules", "--refmap=", "origin", commit]).then(() => true, () => false);
  };
  const paths = async (from: string, to: string) =>
    (await run(["diff", "--name-only", ...COMMIT_DIFF_OPTIONS, "-z", from, to, "--"])).stdout.split("\0").filter(path => path !== "").sort();
  /** The patch to attach, or null when it is larger than an attachment. */
  const patch = async (from: string, to: string) => {
    try {
      const { stdout } = await runRaw(["diff", "--binary", "--no-color", ...COMMIT_DIFF_OPTIONS, from, to, "--"], { maxBuffer: MAX_ATTACHED_PATCH_BYTES });
      return stdout.toString("base64");
    } catch (error) {
      if ((error as { oversize?: boolean }).oversize === true) return null;
      throw error;
    }
  };
  const refused = (detail: string): CommitPreparation => ({ kind: "refused", detail });

  try {
    const remote = await read(["remote", "get-url", "origin"]);
    if (githubRepoOf(remote)?.toLowerCase() !== input.repo.toLowerCase()) {
      return refused("the review machine's project checkout is not a clone of the review repository");
    }
    // Replacement refs are shared with the review worktree, where ordinary Git
    // reads would show the replacement's contents instead of the commit's.
    if (await read(["for-each-ref", "--count=1", "refs/replace/"]) !== "") {
      return refused("the review machine's checkout has Git replacement refs (refs/replace/), so the review worktree would not show the commit's contents");
    }
    for (const commit of [head, base]) {
      if (!await present(commit)) return refused(`commit ${commit} is not available from origin on the review machine`);
    }
    if (!await isAncestor(base, head)) return refused(`base ${base} is not an ancestor of head ${head}`);
    const files = await paths(base, head);
    if (files.length === 0) return refused(`head ${head} changes no files relative to base ${base}`);
    const unlisted = files.filter(unlistablePath);
    if (unlisted.length > 0) {
      return refused(`${unlisted.length} changed path(s) contain characters a reviewer cannot list verbatim`);
    }
    const follow = input.prior === null ? null : await compareWithPrior(input.prior);
    return { kind: "ready", files, patchBase64: await patch(base, head), follow };
  } catch (error) {
    signal.throwIfAborted();
    return refused(error instanceof Error ? error.message : String(error));
  }

  /** The earlier candidate's change replayed onto this base; the new head's difference from it is the fix. */
  async function compareWithPrior(prior: { head: string; base: string }): Promise<CommitFollow> {
    const full = (reason: Extract<CommitFollow, { kind: "full" }>["reason"], detail: string): CommitFollow =>
      ({ kind: "full", reason, detail });
    try {
      for (const commit of [prior.head, prior.base]) {
        if (!await present(commit)) return full("git_error", `earlier commit ${commit} is not available from origin`);
      }
      if (!await isAncestor(prior.base, prior.head)) {
        return full("history_changed", `the earlier base ${prior.base} is not an ancestor of the earlier head`);
      }
      if (!await isAncestor(prior.base, base)) {
        return full("history_changed", `the earlier base ${prior.base} is not an ancestor of base ${base}`);
      }
      const merged = await run(["merge-tree", "--write-tree", "--no-messages", "--merge-base", prior.base, base, prior.head],
        { allowExit1: true });
      if (merged.exit1) return full("base_conflict", `the earlier change conflicts with base ${base}`);
      const tree = reviewSha.parse(merged.stdout.split("\n", 1)[0]?.trim());
      if (tree === await read(["rev-parse", `${head}^{tree}`])) return { kind: "unchanged", tree };

      let lines = 0;
      for (const row of (await run(["diff", "--numstat", "-z", ...COMMIT_DIFF_OPTIONS, tree, head, "--"])).stdout.split("\0")) {
        if (row === "") continue;
        const [added, deleted, path] = row.split("\t", 3);
        if (added === "-" || deleted === "-") return full("binary_fix", "the fix changes a binary file");
        if (!TEST_PATH.test(path!)) lines += Number(added) + Number(deleted);
      }
      if (lines > input.maxLines) return full("large_fix", `the fix changes ${lines} non-test lines, more than ${input.maxLines}`);
      const files = await paths(tree, head);
      if (files.length === 0) return full("git_error", `trees ${tree} and ${head} differ but list no paths`);
      if (files.some(unlistablePath)) return full("unlisted_path", "a path in the fix cannot be listed verbatim");
      return { kind: "fix", tree, files, lines, patchBase64: await patch(tree, head) };
    } catch (error) {
      signal.throwIfAborted();
      return full("git_error", error instanceof Error ? error.message : String(error));
    }
  }
}
