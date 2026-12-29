import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGhClient, GhError } from "./gh";

const commentProjection = "map({id, body, html_url, in_reply_to_id, pull_request_url, user: {login: .user.login}, path, line, original_line, submitted_at, created_at})";

async function setup(count: number, bodySize = 0, hunkSize = 0, malformedPage = 0) {
  const dir = await mkdtemp(join(tmpdir(), "slopcop-gh-"));
  const executable = join(dir, "gh");
  const calls = join(dir, "calls.jsonl");
  await writeFile(executable, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
const endpoint = args.find(arg => arg.startsWith("repos/"));
const url = new URL(endpoint, "https://api.github.com/");
const page = Number(url.searchParams.get("page") ?? 1);
const size = Number(url.searchParams.get("per_page") ?? 30);
const start = args.includes("--paginate") ? 0 : (page - 1) * size;
const end = args.includes("--paginate") ? ${count} : Math.min(start + size, ${count});
const projected = args[args.indexOf("--jq") + 1] === ${JSON.stringify(commentProjection)};
const rows = Array.from({length: Math.max(0, end - start)}, (_, i) => ({
  id: start + i + 1, body: "x".repeat(${bodySize}),
  html_url: "https://github.com/comment/" + (start + i + 1),
  user: {login: "reviewer"}, path: "docs/large.md", line: null,
  original_line: 3000, created_at: "2026-10-15T00:00:00Z",
  ...(projected ? {} : {diff_hunk: "h".repeat(${hunkSize})}),
}));
process.stdout.write(JSON.stringify(page === ${malformedPage} ? {} : rows));
`, { mode: 0o755 });
  return {
    client: createGhClient(executable),
    calls: async () => (await readFile(calls, "utf8")).trim().split("\n")
      .map((line) => JSON.parse(line) as string[]),
    cleanup: () => rm(dir, { recursive: true }),
  };
}

it("rejects a non-array second page instead of returning partial comments", async () => {
  const { client, cleanup } = await setup(101, 0, 0, 2);
  try {
    await expect(client.listReviewComments("owner/repo", 867))
      .rejects.toThrow(/non-array.*page 2/);
  } finally {
    await cleanup();
  }
});

it("returns every comment when retained comment data totals over 16 MiB", async () => {
  const count = 250;
  const bodySize = 72_000;
  expect(count * bodySize).toBeGreaterThan(16 * 1024 * 1024);
  const { client, cleanup } = await setup(count, bodySize);
  try {
    const comments = await client.listReviewComments("owner/repo", 867);
    expect(comments.map((comment) => comment.id)).toEqual(
      Array.from({ length: count }, (_, i) => String(i + 1)),
    );
    expect(comments.every((comment) => comment.body.length === bodySize)).toBe(true);
  } finally {
    await cleanup();
  }
});

it("projects huge diff hunks out of each page before buffering stdout", async () => {
  const { client, calls, cleanup } = await setup(100, 10, 300_000);
  try {
    const comments = await client.listReviewComments("owner/repo", 867);
    expect(comments).toHaveLength(100);
    expect(comments[99]).toEqual({
      id: "100", body: "xxxxxxxxxx", url: "https://github.com/comment/100",
      author: "reviewer", path: "docs/large.md", line: 3000,
      createdAt: Date.parse("2026-10-15T00:00:00Z"),
    });
    const recorded = await calls();
    expect(recorded[0]).toEqual(["auth", "token"]);
    for (const args of recorded.slice(1)) {
      expect(args[args.indexOf("--jq") + 1]).toBe(commentProjection);
    }
  } finally {
    await cleanup();
  }
});

it("still rejects a single projected page larger than 16 MiB", async () => {
  const { client, cleanup } = await setup(1, 17 * 1024 * 1024);
  try {
    await expect(client.listReviewComments("owner/repo", 867))
      .rejects.toThrow("maxBuffer");
  } finally {
    await cleanup();
  }
});

it.each([
  { read: "single", mergeBase: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
  { read: "list", mergeBase: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
  { read: "single", mergeBase: "" },
  { read: "list", mergeBase: "" },
  { read: "single", mergeBase: "not-a-sha" },
])("captures the merge base without a stale fallback ($read, mergeBase=$mergeBase)", async ({ read, mergeBase }) => {
  const dir = await mkdtemp(join(tmpdir(), "slopcop-gh-base-"));
  try {
    const executable = join(dir, "gh");
    await writeFile(executable, `#!${process.execPath}
const args = process.argv.slice(2);
const endpoint = args[1];
const pr = {number: 7, base: {ref: "release/current", sha: "stale-base"}, head: {sha: "pinned-head"}};
if (endpoint === "repos/owner/repo/compare/release%2Fcurrent...pinned-head") {
  const comparison = {
    base_commit: {sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
    merge_base_commit: {sha: ${JSON.stringify(mergeBase)}},
  };
  const projection = args[args.indexOf("--jq") + 1];
  process.stdout.write(projection === ".merge_base_commit.sha // empty"
    ? comparison.merge_base_commit.sha + "\\n"
    : projection === ".base_commit.sha // empty"
      ? comparison.base_commit.sha + "\\n"
      : JSON.stringify(comparison));
} else if (endpoint === "repos/owner/repo/pulls/7") {
  process.stdout.write(JSON.stringify(pr));
} else if (endpoint === "repos/owner/repo/pulls?state=open&per_page=100&page=1") {
  process.stdout.write(JSON.stringify([pr]));
} else {
  process.stderr.write("Unexpected endpoint: " + endpoint);
  process.exitCode = 1;
}
`, { mode: 0o755 });
    const client = createGhClient(executable);
    const pr = read === "single"
      ? await client.getPullRequest("owner/repo", 7)
      : (await client.listOpenPullRequests("owner/repo"))[0];
    expect(pr.baseRefOid).toBe("");
    const result = client.resolveMergeBase("owner/repo", pr.baseRefName, pr.headRefOid);
    if (mergeBase !== "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb") {
      await expect(result).rejects.toThrow("GitHub compare did not return a valid review merge base SHA");
      return;
    }
    expect(await result).toBe("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(pr.headRefOid).toBe("pinned-head");
  } finally {
    await rm(dir, { recursive: true });
  }
});

describe("fetch transport", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  async function makeTokenGh(tokens: string[], extras = "") {
    const dir = await mkdtemp(join(tmpdir(), "slopcop-gh-tok-"));
    const executable = join(dir, "slopcop-gh");
    const calls = join(dir, "calls.jsonl");
    const state = join(dir, "idx.txt");
    await writeFile(state, "0");
    await writeFile(executable, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
if (args[0] === "auth" && args[1] === "token") {
  const idx = Number(fs.readFileSync(${JSON.stringify(state)}, "utf8"));
  const tokens = ${JSON.stringify(tokens)};
  const token = tokens[Math.min(idx, tokens.length - 1)];
  fs.writeFileSync(${JSON.stringify(state)}, String(idx + 1));
  process.stdout.write(token + "\\n");
  process.exit(0);
}
${extras}
process.stderr.write("unexpected gh call: " + args.join(" "));
process.exit(1);
`, { mode: 0o755 });
    return {
      executable,
      calls: async () => {
        try {
          return (await readFile(calls, "utf8")).trim().split("\n").filter(Boolean)
            .map((line) => JSON.parse(line) as string[]);
        } catch {
          return [];
        }
      },
      cleanup: () => rm(dir, { recursive: true }),
    };
  }

  it("caches one gh auth token call across paginated fetch requests and projects diff_hunk out", async () => {
    vi.stubEnv("GH_HOST", "");
    const { executable, calls, cleanup } = await makeTokenGh(["tok_cached"]);
    const seen: { url: string; auth: string | null }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, auth: new Headers(init?.headers).get("Authorization") });
      const page = Number(new URL(url).searchParams.get("page"));
      const count = page === 1 ? 100 : 2;
      const rows = Array.from({ length: count }, (_, i) => ({
        id: (page - 1) * 100 + i + 1,
        body: "ok",
        html_url: `https://github.com/comment/${i + 1}`,
        user: { login: "alice" },
        path: "a.ts",
        line: 10,
        created_at: "2026-10-15T00:00:00Z",
        diff_hunk: "h".repeat(300_000),
      }));
      return new Response(JSON.stringify(rows), { status: 200 });
    }));
    try {
      const client = createGhClient(executable);
      const comments = await client.listReviewComments("owner/repo", 9);
      const login = await client.authenticatedLogin();
      expect(comments).toHaveLength(102);
      expect(comments[0]).not.toHaveProperty("diff_hunk");
      expect(login).toBeNull();
      expect(await calls()).toEqual([["auth", "token"]]);
      expect(seen.map((s) => s.url)).toEqual([
        "https://api.github.com/repos/owner/repo/pulls/9/comments?per_page=100&page=1",
        "https://api.github.com/repos/owner/repo/pulls/9/comments?per_page=100&page=2",
        "https://api.github.com/user",
      ]);
      expect(seen.every((s) => s.auth === "Bearer tok_cached")).toBe(true);
    } finally {
      await cleanup();
    }
  });

  it("refreshes the cached token once on concurrent 401s and stops if token stays the same", async () => {
    vi.stubEnv("GH_HOST", "");
    const { executable, calls, cleanup } = await makeTokenGh(["tok_old", "tok_new"]);
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("Authorization");
      if (auth === "Bearer tok_old") {
        return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401, statusText: "Unauthorized" });
      }
      if (String(input).endsWith("/pulls/1")) {
        return new Response(JSON.stringify({ number: 1, title: "ok", head: { sha: "h1" }, base: { ref: "main" }, user: { login: "u" } }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: 7 }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = createGhClient(executable);
      const [pr, posted] = await Promise.all([
        client.getPullRequest("owner/repo", 1),
        client.request("POST", "/repos/owner/repo/issues/1/comments", { body: "hi" }),
      ]);
      expect(pr.number).toBe(1);
      expect(posted).toEqual({ id: 7 });
      expect(await calls()).toEqual([["auth", "token"], ["auth", "token"]]);
      const postCall = fetchMock.mock.calls.find(([url, init]) =>
        String(url).includes("/issues/1/comments") && new Headers(init?.headers).get("Authorization") === "Bearer tok_new",
      );
      expect(new Headers(postCall?.[1]?.headers).get("Content-Type")).toBe("application/json");
    } finally {
      await cleanup();
    }

    const stuck = await makeTokenGh(["tok_same", "tok_same"]);
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401, statusText: "Unauthorized" }),
    ));
    try {
      const client = createGhClient(stuck.executable);
      await expect(client.request("GET", "repos/owner/repo/pulls/1")).rejects.toThrow(GhError);
      expect(await stuck.calls()).toEqual([["auth", "token"], ["auth", "token"]]);
    } finally {
      await stuck.cleanup();
    }
  });

  it("uses GH_TOKEN for plain gh with zero spawns, ignores it for custom wrappers, and honors GH_HOST", async () => {
    vi.stubEnv("GH_TOKEN", "tok_from_env");
    vi.stubEnv("GH_HOST", "https://ghe.example.com/");
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://ghe.example.com/api/v3/repos/o/r/pulls/3");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer tok_from_env");
      return new Response(JSON.stringify({ number: 3, state: "open", head: { sha: "abc" }, base: { ref: "main" }, user: { login: "d" } }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const plain = createGhClient("gh");
    expect((await plain.getPullRequest("o/r", 3)).number).toBe(3);

    const wrapper = await makeTokenGh(["tok_bot"]);
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://ghe.example.com/api/v3/repos/o/r/pulls/3");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer tok_bot");
      return new Response(JSON.stringify({ number: 3, state: "open", head: { sha: "abc" }, base: { ref: "main" }, user: { login: "d" } }), { status: 200 });
    }));
    try {
      const botClient = createGhClient(wrapper.executable);
      expect((await botClient.getPullRequest("o/r", 3)).number).toBe(3);
      expect(await wrapper.calls()).toEqual([["auth", "token", "--hostname", "ghe.example.com"]]);
    } finally {
      await wrapper.cleanup();
    }
  });

  it("preserves GhError HTTP status, 204 null, merge base validation, and slopcop-login fallback", async () => {
    vi.stubEnv("GH_HOST", "");
    const { executable, cleanup } = await makeTokenGh(
      ["tok_bot"],
      `if (args[0] === "slopcop-login") { process.stdout.write("slopcop[bot]\\n"); process.exit(0); }`,
    );
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/user")) return new Response(JSON.stringify({ message: "Resource not accessible by integration" }), { status: 403, statusText: "Forbidden" });
      if (url.includes("/comments")) return new Response(JSON.stringify({ message: "Unprocessable" }), { status: 422, statusText: "Unprocessable Entity" });
      if (url.includes("/compare/")) return new Response(JSON.stringify({ merge_base_commit: { sha: "c".repeat(40) } }), { status: 200 });
      return new Response(null, { status: 204 });
    }));
    try {
      const client = createGhClient(executable);
      expect(await client.authenticatedLogin()).toBe("slopcop[bot]");
      await expect(client.request("POST", "repos/o/r/pulls/1/comments", { body: "x" }))
        .rejects.toMatchObject({ name: "GhError", stderr: "HTTP 422 Unprocessable Entity: Unprocessable" });
      expect(await client.request("PATCH", "repos/o/r/check-runs/1", { status: "completed" })).toBeNull();
      expect(await client.resolveMergeBase("o/r", "release/v1", "d".repeat(40))).toBe("c".repeat(40));
    } finally {
      await cleanup();
    }
  });

  it("falls back to subprocess mode once when auth token is refused", async () => {
    const dir = await mkdtemp(join(tmpdir(), "slopcop-gh-fallback-"));
    const executable = join(dir, "slopcop-gh");
    const calls = join(dir, "calls.jsonl");
    await writeFile(executable, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
if (args[0] === "auth") { process.stderr.write("only api\\n"); process.exit(125); }
process.stdout.write(JSON.stringify({ login: "fwd-user" }));
`, { mode: 0o755 });
    try {
      const client = createGhClient(executable);
      expect(await client.request("GET", "user")).toEqual({ login: "fwd-user" });
      expect(await client.request("GET", "user")).toEqual({ login: "fwd-user" });
      const recorded = (await readFile(calls, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as string[]);
      expect(recorded).toEqual([
        ["auth", "token"],
        ["api", "--method", "GET", "user"],
        ["api", "--method", "GET", "user"],
      ]);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
