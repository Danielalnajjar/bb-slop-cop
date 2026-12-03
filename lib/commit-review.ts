// Commit reviews: one rule's review of an exact base..head range with no pull
// request, for callers such as a landing command that must refuse unreviewed
// code. Nothing here writes to GitHub. The verdict is read only from the
// reviewer's final message and fails closed: any doubt about whether the review
// ran over this exact range becomes `incomplete`, never `pass`.
import type { Database } from "./db";
import { incompleteReviewReason } from "./verify";
import type { GhClient } from "./gh";
import type { Rule } from "./types";

export const COMMIT_REVIEW_MAX_FILES = 300;
export const COMMIT_REVIEW_MAX_WAIT_SECONDS = 120;

const SHA_RE = /^[0-9a-f]{40}$/;

export type CommitReviewStatus = "running" | "pass" | "findings" | "incomplete";
export type CommitVerdict = "pass" | "findings";

export interface CommitReview {
  id: string;
  ruleId: string;
  ruleName: string;
  repo: string;
  headSha: string;
  baseSha: string;
  branch: string;
  /** Every path the range changes, from GitHub's compare API (both sides of a rename). */
  files: string[];
  status: CommitReviewStatus;
  verdict: CommitVerdict | null;
  body: string | null;
  detail: string | null;
  threadId: string | null;
  provider: string | null;
  model: string | null;
  modelSource: "requested" | "fallback" | null;
  startedAt: number;
  finishedAt: number | null;
}

type Row = Record<string, unknown>;

function rowToReview(row: Row): CommitReview {
  const text = (key: string) => (row[key] === null ? null : String(row[key]));
  return {
    id: String(row.id),
    ruleId: String(row.rule_id),
    ruleName: String(row.rule_name),
    repo: String(row.repo),
    headSha: String(row.head_sha),
    baseSha: String(row.base_sha),
    branch: String(row.branch),
    files: JSON.parse(String(row.files)) as string[],
    status: String(row.status) as CommitReviewStatus,
    verdict: text("verdict") as CommitVerdict | null,
    body: text("body"),
    detail: text("detail"),
    threadId: text("thread_id"),
    provider: text("provider"),
    model: text("model"),
    modelSource: text("model_source") as CommitReview["modelSource"],
    startedAt: Number(row.started_at),
    finishedAt: row.finished_at === null ? null : Number(row.finished_at),
  };
}

export type CommitReviewOutcome =
  | { status: "pass" | "findings"; body: string }
  | { status: "incomplete"; detail: string; body: string | null };

export function createCommitReviewStore(db: Database) {
  const get = (id: string): CommitReview | null => {
    const row = db.prepare(`SELECT * FROM commit_reviews WHERE id = ?`).get(id) as Row | undefined;
    return row === undefined ? null : rowToReview(row);
  };
  return {
    get,
    insert(review: CommitReview): void {
      db.prepare(
        `INSERT INTO commit_reviews (id, rule_id, rule_name, repo, head_sha, base_sha, branch, files,
           status, verdict, body, detail, thread_id, provider, model, model_source, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        review.id, review.ruleId, review.ruleName, review.repo, review.headSha, review.baseSha,
        review.branch, JSON.stringify(review.files), review.status, review.verdict, review.body,
        review.detail, review.threadId, review.provider, review.model, review.modelSource,
        review.startedAt, review.finishedAt,
      );
    },
    setThread(id: string, threadId: string): void {
      db.prepare(`UPDATE commit_reviews SET thread_id = ? WHERE id = ?`).run(threadId, id);
    },
    findByThread(threadId: string): CommitReview | null {
      const row = db.prepare(`SELECT * FROM commit_reviews WHERE thread_id = ?`).get(threadId) as Row | undefined;
      return row === undefined ? null : rowToReview(row);
    },
    listRunning(): CommitReview[] {
      return (db.prepare(`SELECT * FROM commit_reviews WHERE status = 'running'`).all() as Row[]).map(rowToReview);
    },
    list(limit: number): CommitReview[] {
      return (db.prepare(`SELECT * FROM commit_reviews ORDER BY started_at DESC LIMIT ?`).all(limit) as Row[])
        .map(rowToReview);
    },
    /**
     * Moves a running review to its terminal status exactly once. A later
     * thread event, or a cancel racing the reviewer's last message, cannot
     * overwrite the first outcome. Returns whether this call recorded it.
     */
    finish(
      id: string,
      outcome: CommitReviewOutcome,
      reviewer: { provider: string | null; model: string | null; modelSource: CommitReview["modelSource"] },
    ): boolean {
      const result = db.prepare(
        `UPDATE commit_reviews SET status = ?, verdict = ?, body = ?, detail = ?,
           provider = ?, model = ?, model_source = ?, finished_at = ?
         WHERE id = ? AND status = 'running'`,
      ).run(
        outcome.status,
        outcome.status === "incomplete" ? null : outcome.status,
        outcome.body,
        outcome.status === "incomplete" ? outcome.detail : null,
        reviewer.provider,
        reviewer.model,
        reviewer.modelSource,
        Date.now(),
        id,
      ) as { changes: number };
      return result.changes > 0;
    },
  };
}
export type CommitReviewStore = ReturnType<typeof createCommitReviewStore>;

export function assertSha(value: string | undefined, flag: string): string {
  if (value === undefined || !SHA_RE.test(value)) {
    throw new Error(`--${flag} must be a full 40-character lowercase commit SHA`);
  }
  return value;
}

/** GitHub REST path segments for a branch name, keeping its slashes. */
function encodeBranch(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

/**
 * Confirms the range on GitHub before any reviewer starts and returns the paths
 * it changes. The branch must point at head: the review worktree is fetched
 * through it, and only a write-access push can create a branch in the repo, so
 * a commit that exists only in a fork's network is refused.
 */
export async function readCommitTarget(
  request: GhClient["request"],
  target: { repo: string; headSha: string; baseSha: string; branch: string },
): Promise<string[]> {
  const { repo, headSha, baseSha, branch } = target;
  if (branch.trim() === "" || branch.startsWith("refs/") || branch.startsWith("origin/")) {
    throw new Error("--branch must be a branch name in the repository, without refs/heads/ or origin/");
  }
  const ref = (await request("GET", `repos/${repo}/git/ref/heads/${encodeBranch(branch)}`)) as {
    ref?: unknown;
    object?: { sha?: unknown; type?: unknown };
  } | null;
  if (ref?.ref !== `refs/heads/${branch}` || ref.object?.type !== "commit") {
    throw new Error(`branch '${branch}' was not found in ${repo}`);
  }
  if (ref.object.sha !== headSha) {
    throw new Error(`branch '${branch}' points at ${String(ref.object.sha)}, not head ${headSha}`);
  }
  const compare = (await request("GET", `repos/${repo}/compare/${baseSha}...${headSha}`)) as {
    status?: unknown;
    ahead_by?: unknown;
    base_commit?: { sha?: unknown };
    merge_base_commit?: { sha?: unknown };
    files?: Array<{ filename?: unknown; previous_filename?: unknown; status?: unknown }>;
  } | null;
  if (compare?.base_commit?.sha !== baseSha) {
    throw new Error(`GitHub could not resolve base ${baseSha} in ${repo}`);
  }
  if (compare.merge_base_commit?.sha !== baseSha) {
    throw new Error(`base ${baseSha} is not an ancestor of head ${headSha}`);
  }
  if (compare.status !== "ahead" || typeof compare.ahead_by !== "number" || compare.ahead_by < 1) {
    throw new Error(`head ${headSha} adds no commits to base ${baseSha}`);
  }
  if (!Array.isArray(compare.files)) {
    throw new Error("GitHub's compare response did not list the changed files");
  }
  // GitHub lists at most 300 files for a comparison, so a list that long may be cut.
  if (compare.files.length >= COMMIT_REVIEW_MAX_FILES) {
    throw new Error(`the range changes ${COMMIT_REVIEW_MAX_FILES} or more files; GitHub cannot list them all`);
  }
  if (compare.files.length === 0) {
    throw new Error(`head ${headSha} changes no files relative to base ${baseSha}`);
  }
  const paths = new Set<string>();
  for (const file of compare.files) {
    if (typeof file.filename !== "string" || file.filename === "") {
      throw new Error("GitHub's compare response has a file without a name");
    }
    paths.add(file.filename);
    // `git diff --no-renames` lists a rename's old path as a deletion; a copy
    // leaves its source unchanged.
    if (file.status === "renamed" && typeof file.previous_filename === "string") {
      paths.add(file.previous_filename);
    }
  }
  return [...paths].sort();
}

export function commitMarker(review: Pick<CommitReview, "id" | "headSha" | "baseSha">, verdict: string): string {
  return `<!-- slopcop-commit:run=${review.id} head=${review.headSha} base=${review.baseSha} verdict=${verdict} -->`;
}

export const VERDICT_LINE_PREFIX = "SlopCop commit verdict:";
export const MUST_FIX_HEADING = "## Must-fix findings";
export const NOTES_HEADING = "## Notes";
export const REVIEWED_FILES_HEADING = "## Reviewed files";

export function buildCommitPrompt(rule: Rule, review: CommitReview): string {
  const { repo, headSha: head, baseSha: base, branch } = review;
  const nameOnly = `git -c core.quotePath=false diff --name-only --no-renames ${base} ${head}`;
  return `You are SlopCop, running the review rule \`${rule.name}\` against one commit
range in \`${repo}\`. There is no pull request.

## THE COMMIT RANGE

- Repo: ${repo}
- Base SHA: ${base}
- Head SHA: ${head}
- Branch: ${branch} (pins the head for this review; it may be deleted afterward)
- Changed paths: ${review.files.length}

## REVIEW INPUT CHECK

BB was asked to create a fresh worktree at ${head}. Before reviewing, verify:

- \`git rev-parse HEAD\` must equal \`${head}\`.
- \`git status --porcelain --untracked-files=no\` must produce no output.
- \`git cat-file -e "${base}^{commit}"\` must succeed. If the base is absent,
  use \`git fetch --no-tags git@github.com:${repo}.git ${base}\` without changing
  HEAD or tracked files.
- \`git merge-base --is-ancestor ${base} ${head}\` must succeed.
- \`${nameOnly}\` must print exactly ${review.files.length} paths.

Do not repair a mismatched or dirty worktree to make these checks pass. If any
check fails, stop without reviewing. End with
\`Review incomplete: <input check failure>\` as plain text and nothing else.

Review the complete range: inspect \`git diff ${base} ${head}\` (in parts if needed:
\`--stat\` first, then per path) and full files at ${head}. Use this worktree or
\`git show ${head}:PATH\` for source reads, and do not switch to another checkout.

## YOUR REVIEW INSTRUCTIONS

The rule below was written for pull requests. Here "the PR", "the PR head" and
"the PR diff" mean the commit range above. This is a first review: the previous
verified head is none and the review scope is full. The rule's posting
instructions and shadow or live mode do not apply; the result section below
replaces them.

${rule.prompt.trim()}

## NO GITHUB WRITES

Do not run any command that writes to GitHub or the remote: no \`gh pr\` writes,
no \`gh api\` with POST, PATCH, PUT or DELETE, no \`git push\`. Read-only commands
are fine. Your final message is the whole result.

## RESULT

After the input checks pass and you have reviewed the whole range, end your turn
with a final message in exactly this structure, with nothing before the verdict
line:

    ${VERDICT_LINE_PREFIX} pass

    ${MUST_FIX_HEADING}

    None.

    ${NOTES_HEADING}

    - \`path:line\` — **Title.** One or two sentences.

    ${REVIEWED_FILES_HEADING}

    - path/one
    - path/two

    ${commitMarker(review, "pass")}

Rules for that message:

- The verdict is \`findings\` when at least one finding meets the rule's must-fix
  bar, and \`pass\` otherwise. Use the same word on the verdict line and in the
  final marker; the marker's run, head and base stay exactly as shown.
- Under \`${MUST_FIX_HEADING}\`, list each must-fix finding as one bullet:
  a repo-relative \`path:line\` (or just the path), a bold title, and what is
  wrong and what to do. With no must-fix finding, write only \`None.\`
- \`${NOTES_HEADING}\` is optional. It holds findings below the must-fix bar,
  including any follow-up notes the rule asks for; they never make the verdict
  \`findings\`.
- Under \`${REVIEWED_FILES_HEADING}\`, list every path \`${nameOnly}\`
  prints, one bullet each, verbatim, and no other path. List a path only after
  you have reviewed its changes.
- The marker is the last line.`;
}

interface Section {
  heading: string;
  lines: string[];
}

function sections(lines: string[]): Section[] {
  const out: Section[] = [];
  let fenced = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (!fenced && /^##\s+\S/.test(line)) {
      out.push({ heading: line.trim().replace(/\s+/g, " ").toLowerCase(), lines: [] });
    } else if (out.length > 0) {
      out[out.length - 1]!.lines.push(line);
    }
  }
  return out;
}

const BULLET_RE = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/;

function onlySection(all: Section[], heading: string): Section | "missing" | "repeated" {
  const matches = all.filter(section => section.heading === heading.toLowerCase());
  if (matches.length === 0) return "missing";
  if (matches.length > 1) return "repeated";
  return matches[0]!;
}

function listPreview(paths: string[]): string {
  const shown = paths.slice(0, 5).join(", ");
  return paths.length > 5 ? `${shown} (+${paths.length - 5} more)` : shown;
}

/**
 * Reads the reviewer's final message. Only a message that names this run, its
 * head and base, carries one consistent verdict, and lists exactly the range's
 * changed paths yields `pass` or `findings`; everything else is `incomplete`.
 */
export function parseCommitVerdict(
  finalMessage: string | null,
  review: Pick<CommitReview, "id" | "headSha" | "baseSha" | "files">,
): CommitReviewOutcome {
  const message = (finalMessage ?? "").trim();
  if (message === "") {
    return { status: "incomplete", detail: "the review thread finished without a final message", body: null };
  }
  const inputs = incompleteReviewReason(message);
  if (inputs !== null) return { status: "incomplete", detail: inputs, body: message };
  const incomplete = (detail: string): CommitReviewOutcome => ({
    status: "incomplete",
    detail: `unreadable verdict: ${detail}`,
    body: message,
  });

  const lines = message.split(/\r?\n/);
  const markers = [...message.matchAll(/<!--\s*slopcop-commit:([^>]*?)\s*-->/g)];
  if (markers.length !== 1) return incomplete(`expected one slopcop-commit marker, found ${markers.length}`);
  if (!lines[lines.length - 1]!.includes(markers[0]![0])) return incomplete("the marker is not the last line");
  const fields = new Map(
    markers[0]![1]!.trim().split(/\s+/).map(pair => {
      const at = pair.indexOf("=");
      return [pair.slice(0, at), pair.slice(at + 1)] as const;
    }),
  );
  if (fields.get("run") !== review.id) return incomplete(`the marker names run ${fields.get("run") ?? "none"}`);
  if (fields.get("head") !== review.headSha) return incomplete(`the marker names head ${fields.get("head") ?? "none"}`);
  if (fields.get("base") !== review.baseSha) return incomplete(`the marker names base ${fields.get("base") ?? "none"}`);
  const verdict = fields.get("verdict");
  if (verdict !== "pass" && verdict !== "findings") return incomplete(`the marker verdict is ${verdict ?? "missing"}`);

  const verdictLines = lines.filter(line => line.trim().toLowerCase().startsWith(VERDICT_LINE_PREFIX.toLowerCase()));
  if (verdictLines.length !== 1) return incomplete(`expected one verdict line, found ${verdictLines.length}`);
  if (lines[0]!.trim() !== verdictLines[0]!.trim()) return incomplete("the verdict line is not the first line");
  const stated = verdictLines[0]!.trim().slice(VERDICT_LINE_PREFIX.length).trim().toLowerCase();
  if (stated !== verdict) return incomplete(`the verdict line says '${stated}' but the marker says '${verdict}'`);

  const all = sections(lines.slice(0, -1));
  const mustFix = onlySection(all, MUST_FIX_HEADING);
  if (typeof mustFix === "string") return incomplete(`the must-fix section is ${mustFix}`);
  const mustFixText = mustFix.lines.map(line => line.trim()).filter(line => line !== "");
  const mustFixCount = mustFixText.filter(line => BULLET_RE.test(line)).length;
  if (verdict === "pass") {
    if (mustFixText.length !== 1 || !/^none\.?$/i.test(mustFixText[0]!)) {
      return incomplete("a pass verdict must list only 'None.' under must-fix findings");
    }
  } else if (mustFixCount === 0) {
    return incomplete("a findings verdict lists no must-fix finding");
  }

  const reviewed = onlySection(all, REVIEWED_FILES_HEADING);
  if (typeof reviewed === "string") return incomplete(`the reviewed-files section is ${reviewed}`);
  const listed = new Set<string>();
  for (const line of reviewed.lines) {
    if (line.trim() === "") continue;
    const bullet = BULLET_RE.exec(line);
    if (bullet === null) return incomplete("the reviewed-files section has a line that is not a path bullet");
    listed.add(bullet[1]!.trim().replace(/^`(.*)`$/, "$1"));
  }
  const expected = new Set(review.files);
  const missing = review.files.filter(path => !listed.has(path));
  if (missing.length > 0) {
    return {
      status: "incomplete",
      detail: `the review did not cover ${missing.length} of ${review.files.length} changed paths: ${listPreview(missing)}`,
      body: message,
    };
  }
  const extra = [...listed].filter(path => !expected.has(path));
  if (extra.length > 0) {
    return incomplete(`the reviewed-files section lists paths outside the range: ${listPreview(extra)}`);
  }
  return { status: verdict, body: message };
}
