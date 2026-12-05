import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { prepareCommitReview, unlistablePath, type CommitPrepareInput } from "./commit-prepare";

const dirs: string[] = [];
const saved: Record<string, string | undefined> = {};
const TEST_ENV = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_SSH_COMMAND", "SLOPCOP_TEST_ORIGIN"];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

beforeAll(() => {
  // `git@github.com:acme/widgets.git` is served from a local bare repository,
  // so fetches by SHA run for real without the network or the host's config.
  const bin = tempDir("slopcop-ssh-");
  const ssh = join(bin, "fake-ssh");
  writeFileSync(ssh, "#!/bin/sh\nexec git-upload-pack \"$SLOPCOP_TEST_ORIGIN\"\n");
  chmodSync(ssh, 0o755);
  for (const key of TEST_ENV) saved[key] = process.env[key];
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_SSH_COMMAND: ssh });
});

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const key of TEST_ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

afterEach(() => {
  for (const dir of dirs.splice(1)) rmSync(dir, { recursive: true, force: true });
});

/**
 * An origin for acme/widgets and the review machine's checkout of it. Commits
 * are authored in `work`; `publish` puts them on origin only.
 */
function repos() {
  const origin = tempDir("slopcop-origin-");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  execFileSync("git", ["-C", origin, "config", "uploadpack.allowAnySHA1InWant", "true"]);
  process.env.SLOPCOP_TEST_ORIGIN = origin;
  const gitIn = (dir: string) => (...args: string[]) =>
    execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
  const checkout = tempDir("slopcop-checkout-");
  const git = gitIn(checkout);
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "git@github.com:acme/widgets.git");
  const work = tempDir("slopcop-work-");
  const workGit = gitIn(work);
  workGit("init", "-q", "-b", "main");
  /** Commits `files` on top of `parent` in `dir` and returns the commit. */
  const commitIn = (dir: string, run: (...args: string[]) => string) =>
    (parent: string | null, files: Record<string, string | Buffer>) => {
      if (parent !== null) run("checkout", "-q", "--detach", parent);
      for (const [name, content] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), content);
      }
      run("add", "-A");
      run("commit", "-q", "--allow-empty", "-m", "c");
      return run("rev-parse", "HEAD");
    };
  const publish = (sha: string) => workGit("push", "-q", origin, `${sha}:refs/heads/c-${sha.slice(0, 8)}`);
  return { checkout, git, commit: commitIn(checkout, git), workCommit: commitIn(work, workGit), publish };
}

const lines = (count: number, prefix = "line") => Array.from({ length: count }, (_, i) => `${prefix} ${i}`).join("\n") + "\n";

function prepare(
  sourcePath: string,
  target: { head: string; base: string; prior?: { head: string; base: string } },
  maxLines = 200,
) {
  const input: CommitPrepareInput = {
    repo: "Acme/Widgets", sourcePath, head: target.head, base: target.base, prior: target.prior ?? null, maxLines,
  };
  return prepareCommitReview(input, new AbortController().signal);
}

const decode = (patch: string | null) => Buffer.from(patch ?? "", "base64").toString("utf8");

describe("prepareCommitReview", () => {
  it("lists every changed path and produces the patch the reviewer receives", async () => {
    const { checkout, commit } = repos();
    const base = commit(null, { "a.txt": lines(3), "old.txt": "moved\n" });
    const head = commit(base, { "a.txt": lines(3, "x"), "dir/b c.ts": "spaced\n", "é.ts": "accent\n" });
    execFileSync("git", ["-C", checkout, "mv", "old.txt", "new.txt"]);
    const renamed = commit(head, {});
    const result = await prepare(checkout, { head: renamed, base });
    expect(result).toMatchObject({
      kind: "ready", follow: null,
      files: ["a.txt", "dir/b c.ts", "new.txt", "old.txt", "é.ts"],
    });
    const patch = decode((result as { patchBase64: string }).patchBase64);
    expect(patch).toContain("+x 0");
    expect(patch).toContain("deleted file mode");
  });

  it("fetches head and base from origin by SHA when the checkout lacks them", async () => {
    const { checkout, workCommit, publish } = repos();
    const base = workCommit(null, { "a.txt": "a\n" });
    const head = workCommit(base, { "a.txt": "b\n" });
    publish(head);
    expect(await prepare(checkout, { head, base })).toMatchObject({ kind: "ready", files: ["a.txt"] });
  });

  it("refuses a commit origin does not have", async () => {
    const { checkout, workCommit } = repos();
    const base = workCommit(null, { "a.txt": "a\n" });
    const head = workCommit(base, { "a.txt": "b\n" });
    expect(await prepare(checkout, { head, base })).toEqual({
      kind: "refused", detail: `commit ${head} is not available from origin on the review machine`,
    });
  });

  it("refuses a checkout of another repository", async () => {
    const { checkout, git, commit } = repos();
    const base = commit(null, { "a.txt": "a\n" });
    const head = commit(base, { "a.txt": "b\n" });
    git("remote", "set-url", "origin", "git@github.com:acme/other.git");
    expect(await prepare(checkout, { head, base })).toMatchObject({ kind: "refused", detail: expect.stringContaining("not a clone") });
  });

  it("refuses a base that is not an ancestor of head", async () => {
    const { checkout, commit } = repos();
    const root = commit(null, { "a.txt": "a\n" });
    const base = commit(root, { "b.txt": "b\n" });
    const head = commit(root, { "c.txt": "c\n" });
    expect(await prepare(checkout, { head, base })).toMatchObject({ kind: "refused", detail: expect.stringContaining("not an ancestor") });
  });

  it("refuses a range that changes no files", async () => {
    const { checkout, commit } = repos();
    const base = commit(null, { "a.txt": "a\n" });
    const head = commit(base, {});
    expect(await prepare(checkout, { head, base })).toMatchObject({ kind: "refused", detail: expect.stringContaining("changes no files") });
  });

  it.each(["tab\there.ts", "quote\".ts", " lead.ts", "back\\slash.ts"])("refuses a path a reviewer cannot list verbatim: %j", async name => {
    const { checkout, commit } = repos();
    const base = commit(null, { "a.txt": "a\n" });
    const head = commit(base, { [name]: "x\n" });
    expect(await prepare(checkout, { head, base })).toMatchObject({ kind: "refused", detail: expect.stringContaining("cannot list verbatim") });
  });

  it("lists and patches a submodule update even when the checkout's config hides submodules", async () => {
    const { checkout, git, commit } = repos();
    git("config", "diff.ignoreSubmodules", "all");
    const base = commit(null, { "a.txt": "a\n" });
    git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/lib`);
    git("commit", "-q", "-m", "gitlink");
    const head = git("rev-parse", "HEAD");
    const result = await prepare(checkout, { head, base });
    expect(result).toMatchObject({ kind: "ready", files: ["vendor/lib"] });
    expect(decode((result as { patchBase64: string }).patchBase64)).toContain(`+Subproject commit ${"1".repeat(40)}`);
  });

  it("refuses a checkout with replacement refs, which would show other contents in the worktree", async () => {
    const { checkout, git, commit } = repos();
    const base = commit(null, { "a.txt": "a\n" });
    const head = commit(base, { "a.txt": "b\n" });
    const decoy = commit(base, { "a.txt": "decoy\n" });
    git("replace", head, decoy);
    expect(await prepare(checkout, { head, base })).toMatchObject({
      kind: "refused", detail: expect.stringContaining("replacement refs"),
    });
  });

  it("attaches nothing when the patch is larger than an attachment", async () => {
    const { checkout, commit } = repos();
    const base = commit(null, { "a.txt": "a\n" });
    const head = commit(base, { "big.txt": lines(200_000) });
    expect(await prepare(checkout, { head, base })).toMatchObject({ kind: "ready", files: ["big.txt"], patchBase64: null });
  });
});

describe("prepareCommitReview against an earlier candidate", () => {
  it("finds an unchanged change replayed onto a later base", async () => {
    const { checkout, commit } = repos();
    const b1 = commit(null, { "a.txt": lines(10) });
    const h1 = commit(b1, { "a.txt": lines(10).replace("line 3", "changed 3") });
    const b2 = commit(b1, { "b.txt": "unrelated\n" });
    const h2 = commit(b2, { "a.txt": lines(10).replace("line 3", "changed 3") });
    expect(await prepare(checkout, { head: h2, base: b2, prior: { head: h1, base: b1 } })).toMatchObject({
      kind: "ready", follow: { kind: "unchanged" },
    });
  });

  it("returns the fix alone, with its own patch, without the base's changes", async () => {
    const { checkout, commit } = repos();
    const b1 = commit(null, { "a.txt": lines(10), "c.txt": "c\n" });
    const h1 = commit(b1, { "a.txt": lines(10).replace("line 3", "changed 3") });
    const b2 = commit(b1, { "b.txt": "unrelated\n" });
    const h2 = commit(b2, { "a.txt": lines(10).replace("line 3", "changed 3").replace("line 7", "fixed 7"), "c.txt": "c2\n" });
    const result = await prepare(checkout, { head: h2, base: b2, prior: { head: h1, base: b1 } });
    expect(result).toMatchObject({
      kind: "ready", files: ["a.txt", "c.txt"],
      follow: { kind: "fix", files: ["a.txt", "c.txt"], lines: 4 },
    });
    const fix = decode((result as { follow: { patchBase64: string } }).follow.patchBase64);
    expect(fix).toContain("+fixed 7");
    expect(fix).not.toContain("unrelated");
  });

  it("keeps a 50-line code fix with 300 changed test lines incremental", async () => {
    const { checkout, commit } = repos();
    const base = commit(null, { "a.txt": "base\n" });
    const earlier = commit(base, { "a.txt": "candidate\n" });
    const testFiles = ["src/a.test.ts", "src/a.spec.ts", "pkg/test/a.ts", "pkg/tests/a.ts", "pkg/__tests__/a.ts", "pkg/e2e/a.ts"];
    const head = commit(earlier, {
      "src/fix.ts": lines(50),
      ...Object.fromEntries(testFiles.map(path => [path, lines(50)])),
    });
    expect(await prepare(checkout, { head, base, prior: { head: earlier, base } })).toMatchObject({
      kind: "ready", follow: { kind: "fix", files: [...testFiles, "src/fix.ts"].sort(), lines: 50 },
    });
  });

  it("reviews in full when the fix changes more than 200 non-test lines", async () => {
    const { checkout, commit } = repos();
    const base = commit(null, { "a.txt": "base\n" });
    const earlier = commit(base, { "a.txt": "candidate\n" });
    const head = commit(earlier, { "src/contest/fix.ts": lines(201) });
    expect(await prepare(checkout, { head, base, prior: { head: earlier, base } })).toMatchObject({
      kind: "ready", follow: { kind: "full", reason: "large_fix" },
    });
  });

  it("fetches the earlier candidate from origin", async () => {
    const { checkout, workCommit, publish } = repos();
    const b1 = workCommit(null, { "a.txt": lines(10) });
    const h1 = workCommit(b1, { "a.txt": lines(10).replace("line 3", "changed 3") });
    const h2 = workCommit(b1, { "a.txt": lines(10).replace("line 3", "changed 3"), "d.txt": "new\n" });
    publish(h1);
    publish(h2);
    expect(await prepare(checkout, { head: h2, base: b1, prior: { head: h1, base: b1 } })).toMatchObject({
      kind: "ready", follow: { kind: "fix", files: ["d.txt"], lines: 1 },
    });
  });

  it.each([
    ["the fix is larger than the limit", "large_fix", 4],
    ["the fix changes a binary test file", "binary_fix", 200],
  ])("reviews in full when %s", async (_name, reason, maxLines) => {
    const { checkout, commit } = repos();
    const b1 = commit(null, { "a.txt": lines(10) });
    const h1 = commit(b1, { "a.txt": lines(10).replace("line 3", "changed 3") });
    const extra = reason === "binary_fix" ? { "tests/blob.bin": Buffer.from([0, 1, 2, 0, 255]) } : { "big.txt": lines(5) };
    const h2 = commit(b1, { "a.txt": lines(10).replace("line 3", "changed 3"), ...extra });
    expect(await prepare(checkout, { head: h2, base: b1, prior: { head: h1, base: b1 } }, maxLines)).toMatchObject({
      kind: "ready", follow: { kind: "full", reason },
    });
  });

  it("counts a submodule update in the fix even when the checkout's config hides submodules", async () => {
    const { checkout, git, commit } = repos();
    git("config", "diff.ignoreSubmodules", "all");
    const b1 = commit(null, { "a.txt": "a\n" });
    const h1 = commit(b1, { "a.txt": "b\n" });
    git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/lib`);
    git("commit", "-q", "-m", "gitlink");
    const h2 = git("rev-parse", "HEAD");
    expect(await prepare(checkout, { head: h2, base: b1, prior: { head: h1, base: b1 } })).toMatchObject({
      kind: "ready", follow: { kind: "fix", files: ["vendor/lib"], lines: 1 },
    });
  });

  it("reviews in full when the earlier change conflicts with the new base", async () => {
    const { checkout, commit } = repos();
    const b1 = commit(null, { "a.txt": lines(10) });
    const h1 = commit(b1, { "a.txt": lines(10).replace("line 3", "mine 3") });
    const b2 = commit(b1, { "a.txt": lines(10).replace("line 3", "theirs 3") });
    const h2 = commit(b2, { "a.txt": lines(10).replace("line 3", "merged 3") });
    expect(await prepare(checkout, { head: h2, base: b2, prior: { head: h1, base: b1 } })).toMatchObject({
      kind: "ready", follow: { kind: "full", reason: "base_conflict" },
    });
  });

  it("reviews in full when the earlier base is not behind the new one", async () => {
    const { checkout, commit } = repos();
    const b1 = commit(null, { "a.txt": lines(10) });
    const other = commit(b1, { "z.txt": "z\n" });
    const h1 = commit(other, { "a.txt": lines(10).replace("line 3", "changed 3") });
    const b2 = commit(b1, { "b.txt": "b\n" });
    const h2 = commit(b2, { "a.txt": lines(10).replace("line 3", "changed 3") });
    expect(await prepare(checkout, { head: h2, base: b2, prior: { head: h1, base: other } })).toMatchObject({
      kind: "ready", follow: { kind: "full", reason: "history_changed" },
    });
  });

  it("reviews in full when the earlier candidate is gone from origin", async () => {
    const { checkout, commit, workCommit } = repos();
    const b1 = commit(null, { "a.txt": "a\n" });
    const h2 = commit(b1, { "a.txt": "b\n" });
    const gone = workCommit(null, { "z.txt": "z\n" });
    expect(await prepare(checkout, { head: h2, base: b1, prior: { head: gone, base: b1 } })).toMatchObject({
      kind: "ready", follow: { kind: "full", reason: "git_error", detail: expect.stringContaining(gone) },
    });
  });

  it("reviews in full when the fix touches a path a reviewer cannot list", async () => {
    const { checkout, commit } = repos();
    const b1 = commit(null, { "a.txt": "a\n", "odd\".ts": "1\n" });
    const h1 = commit(b1, { "a.txt": "b\n", "odd\".ts": "2\n" });
    // The new candidate drops the earlier edit to the odd path, so only the fix changes it.
    const h2 = commit(b1, { "a.txt": "b\n" });
    expect(await prepare(checkout, { head: h2, base: b1, prior: { head: h1, base: b1 } })).toMatchObject({
      kind: "ready", files: ["a.txt"], follow: { kind: "full", reason: "unlisted_path" },
    });
  });
});

describe("unlistablePath", () => {
  it.each([
    ["src/a.ts", false], ["dir/a b.ts", false], ["é.ts", false],
    ["a\tb", true], ["a\nb", true], ["a\"b", true], ["a\\b", true], ["a`b", true], [" a", true], ["a ", true], ["a�b", true],
  ])("%j -> %s", (path, expected) => {
    expect(unlistablePath(path)).toBe(expected);
  });
});
