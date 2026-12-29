// The GitHub API client, invoked from the plugin backend.
//
// This is what makes verification independent of the agent: SlopCop reads PR
// and comment state itself rather than trusting a transcript. Uses direct HTTPS
// fetch with a cached token from env or `gh auth token` to avoid spawning a
// `gh` subprocess per poll, falling back to `gh` when token export is
// unavailable.
import { execFile, spawn } from "node:child_process";
import type { PullRequest } from "./types";

export class GhError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
    /** GitHub's JSON reply, which names the rejected fields. */
    readonly body = "",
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
const BEARER_TOKEN = /^[A-Za-z0-9._~+/=-]+$/;

function isPlainGh(ghPath: string): boolean {
  const name = ghPath.trim().toLowerCase();
  return name === "gh" || name === "gh.exe";
}

function githubHost(): { host: string; baseUrl: string; isDefault: boolean } {
  const raw = (process.env.GH_HOST ?? "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const host = raw.split("/")[0]?.trim() ?? "";
  if (!host || host.toLowerCase() === "github.com" || host.toLowerCase() === "api.github.com") {
    return { host: "github.com", baseUrl: "https://api.github.com/", isDefault: true };
  }
  return { host, baseUrl: `https://${host}/api/v3/`, isDefault: false };
}

function readEnvToken(isDefaultHost: boolean): string | null {
  const raw = (
    isDefaultHost
      ? process.env.GH_TOKEN || process.env.GITHUB_TOKEN
      : process.env.GH_ENTERPRISE_TOKEN ||
        process.env.GITHUB_ENTERPRISE_TOKEN ||
        process.env.GH_TOKEN ||
        process.env.GITHUB_TOKEN
  )?.trim();
  return raw && BEARER_TOKEN.test(raw) ? raw : null;
}

function httpError(
  method: string,
  endpoint: string,
  status: number,
  statusText: string,
  rawBody: string,
): GhError {
  let detail = "";
  const trimmed = rawBody.trim();
  if (trimmed.length > 0) {
    try {
      const message = asRecord(JSON.parse(trimmed)).message;
      detail = typeof message === "string" && message.trim().length > 0 ? message.trim() : trimmed;
    } catch {
      detail = trimmed;
    }
  }
  const head = statusText ? `HTTP ${status} ${statusText}` : `HTTP ${status}`;
  const stderr = detail ? `${head}: ${detail}` : head;
  return new GhError(`gh api ${method} ${endpoint} failed: ${stderr}`, stderr, rawBody);
}

function failFrom(
  args: string[],
  stderr: string,
  fallback: string,
  body = "",
): GhError {
  return new GhError(
    `gh ${args.slice(0, 3).join(" ")} failed: ${stderr.trim() || fallback}`,
    stderr,
    body,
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
          reject(failFrom(args, stderr, error.message, stdout));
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
      finish(failFrom(args, stderr, `exit ${code ?? "null"}`, stdout));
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
  // Token state lives per client instance. Custom wrappers (e.g. bot signers)
  // must never be bypassed by an operator GH_TOKEN/GITHUB_TOKEN in the environment.
  let tokenMode: "unknown" | "fetch" | "subprocess" = "unknown";
  let cachedToken: string | null = null;
  let tokenSource: "env" | "cli" | null = null;
  let inFlightToken: Promise<string | null> | null = null;

  const resolveToken = (failedToken?: string): Promise<string | null> => {
    if (tokenMode === "subprocess") return Promise.resolve(null);
    if (cachedToken !== null && cachedToken !== failedToken) {
      return Promise.resolve(cachedToken);
    }
    if (failedToken !== undefined && tokenSource === "env") {
      return Promise.resolve(null);
    }
    if (inFlightToken !== null) return inFlightToken;

    const load = (async (): Promise<string | null> => {
      const { host, isDefault } = githubHost();
      if (isPlainGh(ghPath)) {
        const envToken = readEnvToken(isDefault);
        if (envToken !== null) {
          if (failedToken !== undefined && envToken === failedToken) return null;
          cachedToken = envToken;
          tokenSource = "env";
          tokenMode = "fetch";
          return envToken;
        }
      }

      const args = isDefault ? ["auth", "token"] : ["auth", "token", "--hostname", host];
      let raw: string;
      try {
        raw = await run(ghPath, args, timeoutMs);
      } catch {
        if (failedToken === undefined) tokenMode = "subprocess";
        return null;
      }
      const token = raw.trim();
      if (!BEARER_TOKEN.test(token)) {
        if (failedToken === undefined) tokenMode = "subprocess";
        return null;
      }
      if (failedToken !== undefined && token === failedToken) return null;
      cachedToken = token;
      tokenSource = "cli";
      tokenMode = "fetch";
      return token;
    })().finally(() => {
      inFlightToken = null;
    });

    inFlightToken = load;
    return load;
  };

  const fetchJson = async (
    method: string,
    endpoint: string,
    body: unknown,
    token: string,
    retried = false,
  ): Promise<unknown> => {
    const { baseUrl } = githubHost();
    const url = new URL(endpoint.replace(/^\/+/, ""), baseUrl);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "bb-plugin-slopcop",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const detail = error instanceof Error
        ? error.name === "TimeoutError" ? "timed out" : error.message
        : String(error);
      throw new GhError(`gh api ${method} ${endpoint} failed: ${detail}`, detail);
    }

    if (response.status === 401 && !retried && tokenSource === "cli") {
      const refreshed = await resolveToken(token);
      if (refreshed !== null) {
        await response.body?.cancel().catch(() => undefined);
        return fetchJson(method, endpoint, body, refreshed, true);
      }
    }

    if (response.status === 204) return null;
    let rawBody: string;
    try {
      rawBody = await response.text();
    } catch (error) {
      const detail = error instanceof Error
        ? error.name === "TimeoutError" ? "timed out" : error.message
        : String(error);
      throw new GhError(`gh api ${method} ${endpoint} failed: ${detail}`, detail);
    }
    if (!response.ok) {
      throw httpError(method, endpoint, response.status, response.statusText, rawBody);
    }
    const trimmed = rawBody.trim();
    return trimmed.length === 0 ? null : JSON.parse(trimmed);
  };

  // Project in gh on subprocess fallback, before execFile buffers stdout: a
  // page of diff_hunk or file patch fields can itself exceed the output guard.
  const commentProjection = "map({id, body, html_url, in_reply_to_id, pull_request_url, user: {login: .user.login}, path, line, original_line, submitted_at, created_at})";
  const pullRequestProjection = `map({
    number, title, draft, user: {login: .user.login}, author_association,
    head: {sha: .head.sha, ref: .head.ref, repo: {full_name: .head.repo.full_name}},
    base: {ref: .base.ref, repo: {full_name: .base.repo.full_name}},
    labels: [.labels[]? | {name}], updated_at
  })`;
  const apiRows = async <T>(
    endpoint: string,
    projection: string,
    mapRow: (raw: unknown) => T,
  ): Promise<T[]> => {
    const rows: T[] = [];
    const separator = endpoint.includes("?") ? "&" : "?";
    for (let page = 1; ; page++) {
      const pageEndpoint = `${endpoint}${separator}per_page=100&page=${page}`;
      const token = await resolveToken();
      const parsed: unknown = token !== null
        ? await fetchJson("GET", pageEndpoint, undefined, token)
        : JSON.parse(await run(ghPath, ["api", pageEndpoint, "--jq", projection], timeoutMs));
      if (!Array.isArray(parsed)) {
        throw new GhError(`GitHub returned non-array JSON for ${endpoint} on page ${page}`, "");
      }
      for (const item of parsed) rows.push(mapRow(item));
      if (parsed.length < 100) return rows;
    }
  };
  const api = (endpoint: string): Promise<GhComment[]> =>
    apiRows(endpoint, commentProjection, toComment);

  return {
    listOpenPullRequests(repo) {
      return apiRows(
        `repos/${repo}/pulls?state=open`,
        pullRequestProjection,
        toPullRequest,
      );
    },

    async getPullRequest(repo, number) {
      const endpoint = `repos/${repo}/pulls/${number}`;
      const token = await resolveToken();
      const parsed = token !== null
        ? await fetchJson("GET", endpoint, undefined, token)
        : JSON.parse(await run(ghPath, ["api", endpoint], timeoutMs));
      return toPullRequest(parsed);
    },

    async resolveMergeBase(repo, baseRef, headSha) {
      if (!baseRef || !headSha) {
        throw new Error("review base capture requires a base ref and head SHA");
      }
      // The base can be a branch for a full review or a pinned prior review SHA.
      const endpoint = `repos/${repo}/compare/${encodeURIComponent(baseRef)}...${encodeURIComponent(headSha)}`;
      const token = await resolveToken();
      let baseRefOid: string;
      if (token !== null) {
        const parsed = await fetchJson("GET", endpoint, undefined, token);
        const sha = asRecord(asRecord(parsed).merge_base_commit).sha;
        baseRefOid = typeof sha === "string" ? sha.trim() : "";
      } else {
        baseRefOid = (await run(
          ghPath,
          ["api", endpoint, "--jq", ".merge_base_commit.sha // empty"],
          timeoutMs,
        )).trim();
      }
      if (!/^[a-f0-9]{40}$/i.test(baseRefOid)) {
        throw new Error("GitHub compare did not return a valid review merge base SHA");
      }
      return baseRefOid;
    },

    listFiles(repo, number) {
      return apiRows(
        `repos/${repo}/pulls/${number}/files`,
        "map({filename})",
        (row) => ({ path: String(asRecord(row).filename ?? "") }),
      );
    },

    listIssueComments: (repo, number) =>
      api(`repos/${repo}/issues/${number}/comments`),
    listReviewComments: (repo, number) =>
      api(`repos/${repo}/pulls/${number}/comments`),
    listReviews: (repo, number) => api(`repos/${repo}/pulls/${number}/reviews`),

    async authenticatedLogin() {
      try {
        const token = await resolveToken();
        if (token !== null) {
          const parsed = await fetchJson("GET", "user", undefined, token);
          const login = asRecord(parsed).login;
          return typeof login === "string" && login.trim().length > 0 ? login.trim() : null;
        }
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
      const token = await resolveToken();
      if (token !== null) {
        return fetchJson(method, endpoint, body, token);
      }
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
