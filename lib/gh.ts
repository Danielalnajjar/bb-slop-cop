// The GitHub CLI, invoked from the plugin backend.
//
// This is what makes verification independent of the agent: SlopCop reads PR
// and comment state itself rather than trusting a transcript. Mirrors the
// official github plugin's execFile approach.
import { execFile, spawn } from "node:child_process";
import type { PullRequest } from "./types";

export class GhError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
  ) {
    super(message);
    this.name = "GhError";
  }
}

// PR data comes from the REST API, not `gh pr list --json`: the CLI's JSON
// surface has no `authorAssociation` field, and that is precisely what the
// trust gate is built on. REST omits the changed-file list, so files are
// fetched separately and only when a rule actually needs them.
export interface GhClient {
  listOpenPullRequests(repo: string): Promise<PullRequest[]>;
  getPullRequest(repo: string, number: number): Promise<PullRequest>;
  resolveMergeBase(repo: string, baseRef: string, headSha: string): Promise<string>;
  listFiles(repo: string, number: number): Promise<{ path: string }[]>;
  listIssueComments(repo: string, number: number): Promise<GhComment[]>;
  listReviewComments(repo: string, number: number): Promise<GhComment[]>;
  listReviews(repo: string, number: number): Promise<GhComment[]>;
  authenticatedLogin(): Promise<string | null>;
  request(
    method: "GET" | "POST" | "PATCH" | "PUT",
    endpoint: string,
    body?: unknown,
  ): Promise<unknown>;
}

export interface GhComment {
  id: string;
  inReplyTo?: string;
  pullRequestUrl?: string;
  body: string;
  url: string | null;
  author: string | null;
  path: string | null;
  line: number | null;
  createdAt: number;
}

const MAX_BUFFER = 16 * 1024 * 1024;

function failFrom(
  args: string[],
  stderr: string,
  fallback: string,
): GhError {
  return new GhError(
    `gh ${args.slice(0, 3).join(" ")} failed: ${stderr.trim() || fallback}`,
    stderr,
  );
}

function run(
  file: string,
  args: string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, maxBuffer: MAX_BUFFER },
      (error, stdout, stderr) => {
        if (error) {
          reject(failFrom(args, stderr, error.message));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/** `gh api --input -` needs a stdin body; execFile cannot supply one. */
function runWithStdin(
  file: string,
  args: string[],
  timeoutMs: number,
  stdin: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let bytes = 0;
    let settled = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(failFrom(args, stderr, "timed out"));
    }, timeoutMs);

    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        reject(error);
        return;
      }
      resolve(stdout);
    };

    const take = (chunk: Buffer, sink: "out" | "err") => {
      bytes += chunk.length;
      if (bytes > MAX_BUFFER) {
        child.kill("SIGKILL");
        finish(failFrom(args, stderr, "output exceeded 16 MiB"));
        return;
      }
      if (sink === "out") stdout += chunk.toString();
      else stderr += chunk.toString();
    };

    child.stdout.on("data", (chunk: Buffer) => take(chunk, "out"));
    child.stderr.on("data", (chunk: Buffer) => take(chunk, "err"));
    child.stdin.on("error", (error) => {
      finish(failFrom(args, stderr, error.message));
    });
    child.on("error", (error) => {
      finish(failFrom(args, stderr, error.message));
    });
    child.on("close", (code) => {
      if (code === 0) {
        finish(null);
        return;
      }
      finish(failFrom(args, stderr, `exit ${code ?? "null"}`));
    });
    child.stdin.end(stdin);
  });
}

function toTimestamp(value: unknown): number {
  const parsed = Date.parse(typeof value === "string" ? value : "");
  return Number.isNaN(parsed) ? 0 : parsed;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

/** Normalizes the three differently-shaped comment endpoints into one type. */
export function toComment(raw: unknown): GhComment {
  const row = asRecord(raw);
  const user = asRecord(row.user);
  return {
    id: String(row.id ?? ""),
    ...(row.in_reply_to_id == null ? {} : { inReplyTo: String(row.in_reply_to_id) }),
    ...(typeof row.pull_request_url === "string" ? { pullRequestUrl: row.pull_request_url } : {}),
    body: typeof row.body === "string" ? row.body : "",
    url: typeof row.html_url === "string" ? row.html_url : null,
    author: typeof user.login === "string" ? user.login : null,
    path: typeof row.path === "string" ? row.path : null,
    line:
      typeof row.line === "number"
        ? row.line
        : typeof row.original_line === "number"
          ? row.original_line
          : null,
    createdAt: toTimestamp(row.submitted_at ?? row.created_at),
  };
}

/** Maps a REST pull-request object onto the fields SlopCop evaluates. */
export function toPullRequest(raw: unknown): PullRequest {
  const row = asRecord(raw);
  const head = asRecord(row.head);
  const base = asRecord(row.base);
  const headRepo = asRecord(head.repo);
  const baseRepo = asRecord(base.repo);
  const labels = Array.isArray(row.labels) ? row.labels : [];
  return {
    number: typeof row.number === "number" ? row.number : 0,
    title: typeof row.title === "string" ? row.title : "",
    isDraft: row.draft === true,
    isClosed: row.state === "closed",
    headRefOid: typeof head.sha === "string" ? head.sha : "",
    headRefName: typeof head.ref === "string" ? head.ref : "",
    // Captured only for an admitted review, never from stale REST base.sha.
    baseRefOid: "",
    baseRefName: typeof base.ref === "string" ? base.ref : "",
    author: { login: String(asRecord(row.user).login ?? "") },
    authorAssociation:
      typeof row.author_association === "string"
        ? (row.author_association as PullRequest["authorAssociation"])
        : "NONE",
    labels: labels.map((label) => ({
      name: String(asRecord(label).name ?? ""),
    })),
    // Populated on demand — REST does not return the file list inline.
    files: [],
    isCrossRepository:
      typeof headRepo.full_name === "string" &&
      typeof baseRepo.full_name === "string" &&
      headRepo.full_name !== baseRepo.full_name,
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : "",
  };
}

export function createGhClient(ghPath: string, timeoutMs = 30_000): GhClient {
  // Project in gh, before execFile buffers stdout: a page of diff_hunk or
  // file patch fields can itself exceed the output guard.
  const commentProjection = "map({id, body, html_url, in_reply_to_id, pull_request_url, user: {login: .user.login}, path, line, original_line, submitted_at, created_at})";
  const pullRequestProjection = `map({
    number, title, draft, user: {login: .user.login}, author_association,
    head: {sha: .head.sha, ref: .head.ref, repo: {full_name: .head.repo.full_name}},
    base: {ref: .base.ref, repo: {full_name: .base.repo.full_name}},
    labels: [.labels[]? | {name}], updated_at
  })`;
  const apiRows = async (endpoint: string, projection: string): Promise<unknown[]> => {
    const rows: unknown[] = [];
    const separator = endpoint.includes("?") ? "&" : "?";
    for (let page = 1; ; page++) {
      const stdout = await run(
        ghPath,
        ["api", `${endpoint}${separator}per_page=100&page=${page}`, "--jq", projection],
        timeoutMs,
      );
      const parsed: unknown = JSON.parse(stdout);
      if (!Array.isArray(parsed)) return rows;
      rows.push(...parsed);
      if (parsed.length < 100) return rows;
    }
  };
  const api = async (endpoint: string): Promise<GhComment[]> =>
    (await apiRows(endpoint, commentProjection)).map(toComment);

  return {
    async listOpenPullRequests(repo) {
      const rows = await apiRows(
        `repos/${repo}/pulls?state=open`,
        pullRequestProjection,
      );
      return rows.map(toPullRequest);
    },

    async getPullRequest(repo, number) {
      const stdout = await run(
        ghPath,
        ["api", `repos/${repo}/pulls/${number}`],
        timeoutMs,
      );
      return toPullRequest(JSON.parse(stdout));
    },

    async resolveMergeBase(repo, baseRef, headSha) {
      if (!baseRef || !headSha) {
        throw new Error("review base capture requires a base ref and head SHA");
      }
      // The base can be a branch for a full review or a pinned prior review SHA.
      const baseRefOid = (await run(
        ghPath,
        ["api", `repos/${repo}/compare/${encodeURIComponent(baseRef)}...${encodeURIComponent(headSha)}`,
          "--jq", ".merge_base_commit.sha // empty"],
        timeoutMs,
      )).trim();
      if (!/^[a-f0-9]{40}$/i.test(baseRefOid)) {
        throw new Error("GitHub compare did not return a valid review merge base SHA");
      }
      return baseRefOid;
    },

    async listFiles(repo, number) {
      const rows = await apiRows(
        `repos/${repo}/pulls/${number}/files`,
        "map({filename})",
      );
      return rows.map((row) => ({
        path: String(asRecord(row).filename ?? ""),
      }));
    },

    listIssueComments: (repo, number) =>
      api(`repos/${repo}/issues/${number}/comments`),
    listReviewComments: (repo, number) =>
      api(`repos/${repo}/pulls/${number}/comments`),
    listReviews: (repo, number) => api(`repos/${repo}/pulls/${number}/reviews`),

    async authenticatedLogin() {
      try {
        const stdout = await run(
          ghPath,
          ["api", "user", "--jq", ".login"],
          timeoutMs,
        );
        return stdout.trim() || null;
      } catch {
        // A GitHub App installation token has no `GET /user` — it is not a
        // user — so a bot deployment always lands here. Returning null would
        // silently disarm the account guard in `verifyLive`, which then counts
        // anyone's comment as possibly ours. A bot wrapper answers this
        // instead; plain `gh` fails it harmlessly and we fall through.
        try {
          const stdout = await run(ghPath, ["slopcop-login"], timeoutMs);
          return stdout.trim() || null;
        } catch {
          return null;
        }
      }
    },

    async request(method, endpoint, body) {
      const args = ["api", "--method", method, endpoint];
      const stdout =
        body === undefined
          ? await run(ghPath, args, timeoutMs)
          : await runWithStdin(
              ghPath,
              [...args, "--input", "-"],
              timeoutMs,
              JSON.stringify(body),
            );
      const trimmed = stdout.trim();
      return trimmed.length === 0 ? null : JSON.parse(trimmed);
    },
  };
}
