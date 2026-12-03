// Runs on the review machine, in the project's checkout there: compares a new
// candidate for a change with the candidate its last verdict reviewed.
import { execFile } from "node:child_process";
import { type CommitInterdiff, githubRepoOf, REVIEW_GIT_OPTIONS, reviewSha } from "./review-delta";

const GIT_TIMEOUT_MS = 45_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export interface CommitInterdiffInput {
  repo: string;
  sourcePath: string;
  priorHead: string;
  priorBase: string;
  base: string;
  head: string;
  maxLines: number;
}

class GitExit extends Error {
  constructor(readonly args: string[], readonly code: unknown, readonly stderr: string) {
    super(`git ${args[0]} failed: ${stderr.trim() || String(code)}`);
  }
}

export async function computeCommitInterdiff(
  input: CommitInterdiffInput,
  signal: AbortSignal,
): Promise<CommitInterdiff> {
  const { sourcePath, priorHead, priorBase, base, head } = input;
  /** Exit 1 is an answer for `merge-base --is-ancestor` and a conflict for `merge-tree`. */
  const run = (args: string[], allowExit1 = false) =>
    new Promise<{ stdout: string; exit1: boolean }>((resolve, reject) => {
      execFile("git", [...REVIEW_GIT_OPTIONS, "-C", sourcePath, ...args], {
        encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, signal,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      }, (error, stdout, stderr) => {
        if (error && !(allowExit1 && error.code === 1)) reject(new GitExit(args, error.code, stderr));
        else resolve({ stdout, exit1: error?.code === 1 });
      });
    });
  const read = async (args: string[]) => (await run(args)).stdout.trim();
  const isAncestor = async (ancestor: string, descendant: string) =>
    !(await run(["merge-base", "--is-ancestor", ancestor, descendant], true)).exit1;
  const full = (reason: Extract<CommitInterdiff, { kind: "full" }>["reason"], detail: string): CommitInterdiff =>
    ({ kind: "full", reason, detail });

  try {
    const remote = await read(["remote", "get-url", "origin"]);
    if (githubRepoOf(remote)?.toLowerCase() !== input.repo.toLowerCase()) {
      return full("git_error", "the project source's origin is not the review repository");
    }
    for (const commit of [head, base, priorHead, priorBase]) {
      const present = await run(["cat-file", "-e", `${commit}^{commit}`]).then(() => true, () => false);
      if (present) continue;
      signal.throwIfAborted();
      try {
        await run(["fetch", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance",
          "--no-prune", "--no-recurse-submodules", "--refmap=", "origin", commit]);
      } catch {
        signal.throwIfAborted();
        return full("git_error", `commit ${commit} is not available from origin`);
      }
    }
    if (!await isAncestor(priorBase, priorHead) || !await isAncestor(base, head)) {
      return full("history_changed", "a base is not an ancestor of its head");
    }
    if (!await isAncestor(priorBase, base)) {
      return full("history_changed", `the earlier base ${priorBase} is not an ancestor of base ${base}`);
    }
    // The earlier candidate's change, replayed onto the new base.
    const merged = await run(["merge-tree", "--write-tree", "--no-messages", "--merge-base", priorBase, base, priorHead], true);
    if (merged.exit1) {
      return full("base_conflict", `the earlier change conflicts with base ${base}`);
    }
    const tree = reviewSha.parse(merged.stdout.split("\n", 1)[0]?.trim());
    if (tree === await read(["rev-parse", `${head}^{tree}`])) return { kind: "unchanged", tree };

    let lines = 0;
    for (const row of (await read(["diff", "--numstat", "--no-renames", tree, head, "--"])).split("\n")) {
      if (row === "") continue;
      const [added, deleted] = row.split("\t");
      if (added === "-" || deleted === "-") return full("binary_fix", "the fix changes a binary file");
      lines += Number(added) + Number(deleted);
    }
    if (lines > input.maxLines) {
      return full("large_fix", `the fix changes ${lines} lines, more than ${input.maxLines}`);
    }
    const files = (await run(["diff", "--name-only", "--no-renames", "-z", tree, head, "--"])).stdout
      .split("\0").filter(path => path !== "");
    if (files.length === 0) return full("git_error", `trees ${tree} and ${head} differ but list no paths`);
    return { kind: "fix", tree, files: files.sort(), lines };
  } catch (error) {
    signal.throwIfAborted();
    return full("git_error", error instanceof Error ? error.message : String(error));
  }
}
