// Runs on the review machine, in the project checkout its review worktree is
// created from. It makes the review's inputs SlopCop's facts rather than the
// reviewer's: head and base are fetched and checked here, the changed paths are
// read losslessly, and the patch the reviewer receives is produced here.
import { execFile, type ExecFileException } from "node:child_process";
import { posix as posixPath } from "node:path";
import {
  COMMIT_DIFF_OPTIONS,
  type CommitFollow,
  type CommitPreparation,
  githubRepoOf,
  MAX_ATTACHED_PATCH_BYTES,
  MAX_PREPACK_BYTES,
  REVIEW_GIT_OPTIONS,
  reviewSha,
} from "./review-delta";
import { testGrowthSection } from "./test-growth";

const GIT_TIMEOUT_MS = 45_000;
const MAX_LIST_BYTES = 16 * 1024 * 1024;
const TEST_PATH = /(?:^|\/)(?:test|tests|__tests__|e2e)\/|\.(?:test|spec)\.[^/]+$/;
const GENERATED_PATH =
  /(?:^|\/)(?:dist|build|\.next|generated|_generated|vendor|node_modules)\/|(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|go\.sum)$|\.(?:min\.js|min\.css|map|d\.ts|snap|generated\.[^/]+)$/i;
const CODE_EXTENSION =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|py|go|rs|swift|java|kt|rb|php|c|cc|cpp|h|hpp|cs|sh|bash|zsh|sql)$/i;
const PREPACK_MAX_CODE_FILES = 20;
const PREPACK_MAX_FILE_BYTES = 512 * 1024;
const PREPACK_MAX_GREP_BYTES = 256 * 1024;
const PREPACK_MAX_IMPORTS_PER_FILE = 40;
const PREPACK_MAX_CALLERS_PER_FILE = 10;
const PREPACK_MAX_LINE_CHARS = 200;
const PREPACK_TIME_BUDGET_MS = 20_000;
const LEGACY_FOLLOW_UP_MAX_LINES = 200;
const DEFAULT_FOLLOW_UP_MAX_FILE_RATIO = 0.4;
const PATHSPEC_CHUNK_SIZE = 200;

export interface CommitPrepareInput {
  repo: string;
  sourcePath: string;
  head: string;
  base: string;
  prior: { head: string; base: string } | null;
  maxLines: number;
  maxFileRatio?: number;
  includePrepack?: boolean;
  /** Land's test-growth advisory; appended to a full review's pre-pack when it names exactly this base, head and head tree. */
  testGrowth?: string;
}

/** Why Git failed, on one line and without credentials from a remote URL. */
function gitFailure(error: ExecFileException, stderr: string): string {
  const said = stderr.split(/\r?\n/)
    // SSH prints its warnings before the error that ended the command.
    .filter(line => !/^\s*(?:warning:|\*\*)/i.test(line))
    .join(" ").replace(/\s+/g, " ").trim()
    .replace(/:\/\/[^\s/]*@/g, "://");
  if (said !== "") return said;
  if (error.signal) return `stopped by ${error.signal}${error.killed ? " at the time limit" : ""}`;
  return typeof error.code === "number" ? `exit code ${error.code}` : error.code ?? "unknown cause";
}

/**
 * Paths a reviewer can copy back verbatim from
 * `git -c core.quotePath=false diff --name-only` and a Markdown bullet.
 */
export function unlistablePath(path: string): boolean {
  // U+FFFD marks a name that is not valid UTF-8.
  return /[\x00-\x1f\x7f"\\`\uFFFD]/.test(path) || path !== path.trim();
}

function isPrepackCodeFile(path: string): boolean {
  return !TEST_PATH.test(path) && !GENERATED_PATH.test(path) && CODE_EXTENSION.test(path);
}

function extractImportLines(source: string): string[] {
  const out: string[] = [];
  let inGoImportBlock = false;
  for (const raw of source.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed === "") continue;
    if (inGoImportBlock) {
      if (trimmed.startsWith(")")) {
        inGoImportBlock = false;
      } else if (!trimmed.startsWith("//")) {
        out.push(trimmed.slice(0, PREPACK_MAX_LINE_CHARS));
      }
      if (out.length >= PREPACK_MAX_IMPORTS_PER_FILE) break;
      continue;
    }
    if (/^import\s*\($/.test(trimmed)) {
      inGoImportBlock = true;
      continue;
    }
    if (
      /^(?:import\b|export\s+(?:type\s+)?(?:\*|\{)[^;\n]*\bfrom\b|from\s+\S+\s+import\b|use\s+\S+|mod\s+\S+|#include\s+[<"]|require(?:_relative)?\s*[\s(])/.test(trimmed) ||
      /\brequire\(\s*['"][^'"]+['"]\s*\)/.test(trimmed)
    ) {
      out.push(trimmed.slice(0, PREPACK_MAX_LINE_CHARS));
      if (out.length >= PREPACK_MAX_IMPORTS_PER_FILE) break;
    }
  }
  return out;
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = "\n\n...(truncated to 64 KiB)\n";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const budget = Math.max(0, maxBytes - suffixBytes);
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > budget) break;
    bytes += chBytes;
    end += ch.length;
  }
  return text.slice(0, end) + suffix;
}

export async function prepareCommitReview(
  input: CommitPrepareInput,
  signal: AbortSignal,
): Promise<CommitPreparation> {
  const { sourcePath, head, base } = input;
  /** Exit 1 is an answer for `merge-base --is-ancestor` and a conflict for `merge-tree`. */
  const runRaw = (args: string[], options: { allowExit1?: boolean; maxBuffer?: number; literalPathspecs?: boolean; timeoutMs?: number } = {}) =>
    new Promise<{ stdout: Buffer; exit1: boolean }>((resolve, reject) => {
      const prefix = options.literalPathspecs === true ? [...REVIEW_GIT_OPTIONS, "--literal-pathspecs"] : REVIEW_GIT_OPTIONS;
      execFile("git", [...prefix, "-C", sourcePath, ...args], {
        encoding: "buffer", timeout: options.timeoutMs ?? GIT_TIMEOUT_MS, maxBuffer: options.maxBuffer ?? MAX_LIST_BYTES, signal,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      }, (error, stdout, stderr) => {
        if (error && !(options.allowExit1 === true && error.code === 1)) {
          reject(Object.assign(new Error(`git ${args[0]} failed: ${gitFailure(error, stderr.toString("utf8"))}`), {
            oversize: error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
          }));
        } else resolve({ stdout, exit1: error?.code === 1 });
      });
    });
  const run = async (args: string[], options: { allowExit1?: boolean; literalPathspecs?: boolean } = {}) => {
    const { stdout, exit1 } = await runRaw(args, options);
    return { stdout: stdout.toString("utf8"), exit1 };
  };
  const read = async (args: string[]) => (await run(args)).stdout.trim();
  const isAncestor = async (ancestor: string, descendant: string) =>
    !(await run(["merge-base", "--is-ancestor", ancestor, descendant], { allowExit1: true })).exit1;
  /** Fetches a commit the checkout lacks; throws with Git's reason when that fails. */
  const ensurePresent = async (commit: string) => {
    if (await run(["cat-file", "-e", `${commit}^{commit}`]).then(() => true, () => false)) return;
    signal.throwIfAborted();
    await run(["fetch", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance",
      "--no-prune", "--no-recurse-submodules", "--refmap=", "origin", commit]).catch((error: Error) => {
      throw new Error(`could not get commit ${commit} on the review machine: ${error.message}`.slice(0, 299));
    });
  };
  const paths = async (from: string, to: string) =>
    (await run(["diff", "--name-only", ...COMMIT_DIFF_OPTIONS, "-z", from, to, "--"])).stdout.split("\0").filter(path => path !== "").sort();
  /** Raw changed entries between two tree-ishes, keyed by path; throws on unexpected rename/copy output. */
  const rawDiffEntries = async (from: string, to: string): Promise<Map<string, string>> => {
    const stdout = (await run(["diff-tree", "-r", "--raw", "-z", ...COMMIT_DIFF_OPTIONS, from, to, "--"])).stdout;
    const parts = stdout.split("\0");
    const entries = new Map<string, string>();
    for (let i = 0; i < parts.length; i += 2) {
      const meta = parts[i] ?? "";
      if (meta === "") break;
      const path = parts[i + 1];
      if (!meta.startsWith(":") || path === undefined || path === "") {
        throw new Error(`unexpected diff-tree output: ${meta}`);
      }
      const status = meta.split(" ").pop() ?? "";
      if (status.startsWith("R") || status.startsWith("C")) {
        throw new Error(`unexpected rename/copy status ${status} in raw diff`);
      }
      entries.set(path, status);
    }
    return entries;
  };
  /** Counts non-test added/deleted lines for `from..to` (optionally scoped to `filterPaths`). Returns `"binary"` on any binary file. */
  const countLines = async (from: string, to: string, filterPaths?: string[]): Promise<number | "binary"> => {
    if (filterPaths !== undefined && filterPaths.length === 0) return 0;
    let total = 0;
    const batches = filterPaths === undefined
      ? [undefined]
      : Array.from({ length: Math.ceil(filterPaths.length / PATHSPEC_CHUNK_SIZE) }, (_, idx) =>
          filterPaths.slice(idx * PATHSPEC_CHUNK_SIZE, (idx + 1) * PATHSPEC_CHUNK_SIZE));
    for (const batch of batches) {
      const args = ["diff", "--numstat", "-z", ...COMMIT_DIFF_OPTIONS, from, to, "--", ...(batch ?? [])];
      const { stdout } = await run(args, { literalPathspecs: batch !== undefined });
      for (const row of stdout.split("\0")) {
        if (row === "") continue;
        const [added, deleted, path] = row.split("\t", 3);
        if (added === "-" || deleted === "-") return "binary";
        if (!TEST_PATH.test(path!)) total += Number(added) + Number(deleted);
      }
    }
    return total;
  };
  /** The raw patch buffer for `from..to` (optionally scoped to `filterPaths`), or null when larger than `maxBytes`. */
  const patchBuffer = async (from: string, to: string, filterPaths?: string[], maxBytes = MAX_ATTACHED_PATCH_BYTES): Promise<Buffer | null> => {
    if (filterPaths !== undefined && filterPaths.length === 0) return Buffer.alloc(0);
    const batches = filterPaths === undefined
      ? [undefined]
      : Array.from({ length: Math.ceil(filterPaths.length / PATHSPEC_CHUNK_SIZE) }, (_, idx) =>
          filterPaths.slice(idx * PATHSPEC_CHUNK_SIZE, (idx + 1) * PATHSPEC_CHUNK_SIZE));
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for (const batch of batches) {
      const remaining = maxBytes - totalBytes;
      if (remaining < 0) return null;
      try {
        const { stdout } = await runRaw(
          ["diff", "--binary", "--no-color", ...COMMIT_DIFF_OPTIONS, from, to, "--", ...(batch ?? [])],
          { maxBuffer: remaining + 1, literalPathspecs: batch !== undefined },
        );
        totalBytes += stdout.length;
        if (totalBytes > maxBytes) return null;
        chunks.push(stdout);
      } catch (error) {
        if ((error as { oversize?: boolean }).oversize === true) return null;
        throw error;
      }
    }
    return Buffer.concat(chunks);
  };
  /** The patch to attach, or null when it is larger than an attachment. */
  const patch = async (from: string, to: string) => {
    const buf = await patchBuffer(from, to);
    return buf === null ? null : buf.toString("base64");
  };
  const exceedsFileRatio = (scopedCount: number, branchCount: number, maxRatio: number): boolean =>
    branchCount > 0 && scopedCount * 1_000_000 > branchCount * Math.round(maxRatio * 1_000_000);
  const refused = (detail: string): CommitPreparation => ({ kind: "refused", detail });

  let branchFilesCount = 0;
  const maxFileRatio = input.maxFileRatio ?? DEFAULT_FOLLOW_UP_MAX_FILE_RATIO;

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
    for (const commit of [head, base]) await ensurePresent(commit);
    if (!await isAncestor(base, head)) return refused(`base ${base} is not an ancestor of head ${head}`);
    const files = await paths(base, head);
    if (files.length === 0) return refused(`head ${head} changes no files relative to base ${base}`);
    branchFilesCount = files.length;
    const unlisted = files.filter(unlistablePath);
    if (unlisted.length > 0) {
      return refused(`${unlisted.length} changed path(s) contain characters a reviewer cannot list verbatim`);
    }
    const follow = input.prior === null ? null : await compareWithPrior(input.prior);
    const patchBase64 = await patch(base, head);
    if (input.includePrepack !== true) {
      return { kind: "ready", files, patchBase64, follow };
    }
    const prepackFiles = follow?.kind === "fix" ? follow.files : files;
    const prepackBase64 = follow?.kind === "unchanged"
      ? null
      : await buildPrepack(prepackFiles, follow?.kind === "fix" ? null : await advisorySection());
    return { kind: "ready", files, patchBase64, follow, prepackBase64 };
  } catch (error) {
    signal.throwIfAborted();
    return refused(error instanceof Error ? error.message : String(error));
  }

  async function advisorySection(): Promise<string | null> {
    if (input.testGrowth === undefined) return null;
    try {
      return testGrowthSection(input.testGrowth, { base, head, tree: await read(["rev-parse", `${head}^{tree}`]) });
    } catch (error) {
      // The advisory is optional context: no tree, no advisory.
      signal.throwIfAborted();
      return null;
    }
  }

  /**
   * Builds a deterministic Markdown pre-pack strictly from committed objects at `head`:
   * changed files, imports for up to 20 non-test/non-generated code files, and bounded
   * direct callers via `git grep`. Never mutates or reads the working tree. The
   * advisory, when given, is appended after the size cap.
   */
  async function buildPrepack(targetFiles: string[], advisory: string | null): Promise<string> {
    const deadline = Date.now() + PREPACK_TIME_BUDGET_MS;
    // Each git call gets what is left of the budget, so one slow call cannot overrun it.
    const remaining = () => Math.max(1, deadline - Date.now());
    const codeFiles = targetFiles.filter(isPrepackCodeFile).slice(0, PREPACK_MAX_CODE_FILES);
    const lines: string[] = [
      "# SlopCop Review Pre-pack",
      "",
      `- Head: \`${head}\``,
      `- Base: \`${base}\``,
      `- Changed files: ${targetFiles.length}`,
      "",
      "## Changed files",
      "",
      ...targetFiles.map(file => `- \`${file}\``),
    ];

    const importSections: string[] = [];
    for (const file of codeFiles) {
      signal.throwIfAborted();
      if (Date.now() >= deadline) break;
      let buf: Buffer;
      try {
        ({ stdout: buf } = await runRaw(["show", `${head}:${file}`], { maxBuffer: PREPACK_MAX_FILE_BYTES, timeoutMs: remaining() }));
      } catch (error) {
        signal.throwIfAborted();
        void error;
        continue;
      }
      if (buf.length === 0 || buf.includes(0)) continue;
      const imports = extractImportLines(buf.toString("utf8"));
      if (imports.length === 0) continue;
      importSections.push(`### \`${file}\``, "", ...imports.map(entry => `- \`${entry}\``), "");
    }
    if (importSections.length > 0) {
      lines.push("", "## Imports", "", ...importSections);
    }

    const callerSections: string[] = [];
    const selfPrefix = `${head}:`;
    for (const file of codeFiles) {
      signal.throwIfAborted();
      if (Date.now() >= deadline) break;
      const baseName = posixPath.basename(file);
      const ext = posixPath.extname(baseName);
      const stem = ext.length > 0 ? baseName.slice(0, -ext.length) : baseName;
      if (stem.length < 4 || stem === "index") continue;
      let stdout = "";
      try {
        const res = await runRaw(
          ["grep", "-n", "-F", "-I", "--max-count=3", "-e", stem, head, "--"],
          { allowExit1: true, maxBuffer: PREPACK_MAX_GREP_BYTES, timeoutMs: remaining() },
        );
        if (res.exit1) continue;
        stdout = res.stdout.toString("utf8");
      } catch (error) {
        signal.throwIfAborted();
        void error;
        continue;
      }
      const matches: string[] = [];
      for (const rawLine of stdout.split(/\r?\n/)) {
        if (rawLine === "") continue;
        const stripped = rawLine.startsWith(selfPrefix) ? rawLine.slice(selfPrefix.length) : rawLine;
        if (stripped.startsWith(`${file}:`)) continue;
        matches.push(stripped.slice(0, PREPACK_MAX_LINE_CHARS));
        if (matches.length >= PREPACK_MAX_CALLERS_PER_FILE) break;
      }
      if (matches.length === 0) continue;
      callerSections.push(`### \`${file}\` (query: \`${stem}\`)`, "", ...matches.map(entry => `- \`${entry}\``), "");
    }
    if (callerSections.length > 0) {
      lines.push("", "## Direct callers", "", ...callerSections);
    }

    const reserved = advisory === null ? 0 : Buffer.byteLength(advisory, "utf8") + 1;
    const markdown = truncateUtf8Bytes(`${lines.join("\n").trimEnd()}\n`, MAX_PREPACK_BYTES - reserved)
      + (advisory === null ? "" : `\n${advisory}`);
    return Buffer.from(markdown, "utf8").toString("base64");
  }

  /** The earlier candidate's change replayed onto this base; the new head's difference from it is the fix. */
  async function compareWithPrior(prior: { head: string; base: string }): Promise<CommitFollow> {
    const full = (reason: Extract<CommitFollow, { kind: "full" }>["reason"], detail: string): CommitFollow =>
      ({ kind: "full", reason, detail });
    try {
      for (const commit of [prior.head, prior.base]) await ensurePresent(commit);
      if (!await isAncestor(prior.base, prior.head)) {
        return full("history_changed", `the earlier base ${prior.base} is not an ancestor of the earlier head`);
      }
      if (!await isAncestor(prior.base, base)) {
        return full("history_changed", `the earlier base ${prior.base} is not an ancestor of base ${base}`);
      }
      const merged = await run(
        ["merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", "--merge-base", prior.base, base, prior.head],
        { allowExit1: true },
      );
      const mergedParts = merged.stdout.split("\0");
      const tree = reviewSha.parse((mergedParts[0] ?? "").trim());

      if (merged.exit1) {
        const conflicted = new Set<string>();
        for (let i = 1; i < mergedParts.length; i++) {
          const entry = mergedParts[i]!;
          if (entry === "") break;
          conflicted.add(entry);
        }
        if (conflicted.size === 0) {
          return full("base_conflict", `the earlier change conflicts with base ${base} without listed conflict paths`);
        }
        const [priorRaw, currRaw, treeDiffPaths] = await Promise.all([
          rawDiffEntries(prior.base, prior.head),
          rawDiffEntries(base, head),
          paths(tree, head),
        ]);
        const scopedSet = new Set<string>([...conflicted, ...treeDiffPaths]);
        for (const path of scopedSet) {
          if (!priorRaw.has(path) && !currRaw.has(path)) {
            return full("base_conflict", `base conflict touches path '${path}' outside branch diffs`);
          }
        }
        const conflictedFiles = [...conflicted].sort();
        const revertedConflictedFiles = conflictedFiles.filter(path => !currRaw.has(path));
        const conflictedInBranch = conflictedFiles.filter(path => currRaw.has(path));
        const nonConflicted = treeDiffPaths.filter(path => !conflicted.has(path));
        const scopedFiles = [...scopedSet].sort();
        if (scopedFiles.length === 0) {
          return full("base_conflict", `the earlier change conflicts with base ${base} with no scoped paths`);
        }
        if (scopedFiles.some(unlistablePath)) {
          return full("unlisted_path", "a path in the conflict-scoped fix cannot be listed verbatim");
        }
        if (exceedsFileRatio(scopedFiles.length, branchFilesCount, maxFileRatio)) {
          const pct = ((scopedFiles.length / branchFilesCount) * 100).toFixed(1);
          const maxPct = Math.round(maxFileRatio * 100);
          return full(
            "base_conflict",
            `conflict-scoped fix touches ${scopedFiles.length} of ${branchFilesCount} branch files (${pct}%, max ${maxPct}%)`,
          );
        }
        const [conflictLines, fixLines, revertedLines] = await Promise.all([
          countLines(base, head, conflictedInBranch),
          countLines(tree, head, nonConflicted),
          revertedConflictedFiles.length === 0 ? 0 : countLines(prior.base, prior.head, revertedConflictedFiles),
        ]);
        if (conflictLines === "binary" || fixLines === "binary" || revertedLines === "binary") {
          return full("binary_fix", "the conflict-scoped fix changes a binary file");
        }
        const lines = conflictLines + fixLines + revertedLines;
        if (lines > input.maxLines) {
          return full("large_fix", `the conflict-scoped fix changes ${lines} non-test lines, more than ${input.maxLines}`);
        }
        const conflictPatch = await patchBuffer(base, head, conflictedInBranch);
        let patchBase64: string | null = null;
        if (conflictPatch !== null) {
          const fixPatch = await patchBuffer(tree, head, nonConflicted, MAX_ATTACHED_PATCH_BYTES - conflictPatch.length);
          if (fixPatch !== null) {
            const combined = Buffer.concat([conflictPatch, fixPatch]);
            if (combined.length > 0) patchBase64 = combined.toString("base64");
          }
        }
        return {
          kind: "fix",
          tree,
          files: scopedFiles,
          conflictedFiles,
          ...(revertedConflictedFiles.length === 0 ? {} : { revertedConflictedFiles }),
          lines,
          patchBase64,
        };
      }

      if (tree === await read(["rev-parse", `${head}^{tree}`])) return { kind: "unchanged", tree };

      const lines = await countLines(tree, head);
      if (lines === "binary") return full("binary_fix", "the fix changes a binary file");
      if (lines > input.maxLines) return full("large_fix", `the fix changes ${lines} non-test lines, more than ${input.maxLines}`);
      const files = await paths(tree, head);
      if (files.length === 0) return full("git_error", `trees ${tree} and ${head} differ but list no paths`);
      if (files.some(unlistablePath)) return full("unlisted_path", "a path in the fix cannot be listed verbatim");
      if (lines > LEGACY_FOLLOW_UP_MAX_LINES && exceedsFileRatio(files.length, branchFilesCount, maxFileRatio)) {
        const pct = ((files.length / branchFilesCount) * 100).toFixed(1);
        const maxPct = Math.round(maxFileRatio * 100);
        return full(
          "large_fix",
          `the fix changes ${lines} non-test lines across ${files.length} of ${branchFilesCount} branch files (${pct}%, max ${maxPct}%)`,
        );
      }
      return { kind: "fix", tree, files, lines, patchBase64: await patch(tree, head) };
    } catch (error) {
      signal.throwIfAborted();
      return full("git_error", error instanceof Error ? error.message : String(error));
    }
  }
}
