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
  maxFileRatio?: number,
) {
  const input: CommitPrepareInput = {
    repo: "Acme/Widgets",
    sourcePath,
    head: target.head,
    base: target.base,
    prior: target.prior ?? null,
    maxLines,
    ...(maxFileRatio === undefined ? {} : { maxFileRatio }),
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

  it("scopes base conflicts to conflicted plus newly modified paths within caps", async () => {
    const { checkout, commit } = repos();
    const b1 = commit(null, {
      "a.txt": lines(10),
      "b1.ts": "b1\n", "b2.ts": "b2\n", "b3.ts": "b3\n", "b4.ts": "b4\n",
      "routes/[id].tsx": "old\n",
    });
    const h1 = commit(b1, {
      "a.txt": lines(10).replace("line 3", "mine 3"),
      "b1.ts": "pr-b1\n", "b2.ts": "pr-b2\n", "b3.ts": "pr-b3\n", "b4.ts": "pr-b4\n",
    });
    const b2 = commit(b1, { "a.txt": lines(10).replace("line 3", "theirs 3"), "master.ts": "unrelated\n" });
    const h2 = commit(b2, {
      "a.txt": lines(10).replace("line 3", "merged 3"),
      "b1.ts": "pr-b1\n", "b2.ts": "pr-b2\n", "b3.ts": "pr-b3\n", "b4.ts": "pr-b4\n",
      "routes/[id].tsx": "new\n",
    });
    const result = await prepare(checkout, { head: h2, base: b2, prior: { head: h1, base: b1 } }, 600, 0.4);
    expect(result).toMatchObject({
      kind: "ready",
      follow: {
        kind: "fix",
        files: ["a.txt", "routes/[id].tsx"],
        conflictedFiles: ["a.txt"],
        lines: 4,
      },
    });
    const patch = decode((result as { follow: { patchBase64: string } }).follow.patchBase64);
    expect(patch).toContain("+merged 3");
    expect(patch).toContain("routes/[id].tsx");
    expect(patch).not.toContain("pr-b1");
    expect(patch).not.toContain("<<<<<<<");
    expect(patch).not.toContain("master.ts");
  });

  it("keeps conflicted files reverted to base in scoped files and marks revertedConflictedFiles", async () => {
    const { checkout, commit } = repos();
    const b1 = commit(null, { "a.txt": lines(6), "b1.ts": "1\n", "b2.ts": "2\n", "b3.ts": "3\n", "b4.ts": "4\n" });
    const h1 = commit(b1, { "a.txt": lines(6).replace("line 2", "mine"), "b1.ts": "x1\n", "b2.ts": "x2\n", "b3.ts": "x3\n", "b4.ts": "x4\n" });
    const b2 = commit(b1, { "a.txt": lines(6).replace("line 2", "theirs") });
    // Keep branch b1..b4 changes, revert a.txt to b2 verbatim.
    const h2 = commit(b2, { "b1.ts": "x1\n", "b2.ts": "x2\n", "b3.ts": "x3\n", "b4.ts": "x4\n" });
    expect(await prepare(checkout, { head: h2, base: b2, prior: { head: h1, base: b1 } }, 600, 0.4)).toMatchObject({
      kind: "ready",
      follow: {
        kind: "fix",
        files: ["a.txt"],
        conflictedFiles: ["a.txt"],
        revertedConflictedFiles: ["a.txt"],
        lines: 2,
        patchBase64: null,
      },
    });
    // Massive (>maxLines) reverted conflict must fall back to full rather than bypassing the cap.
    const big1 = commit(b1, { "a.txt": lines(650, "big"), "b1.ts": "x1\n", "b2.ts": "x2\n", "b3.ts": "x3\n", "b4.ts": "x4\n" });
    expect(await prepare(checkout, { head: h2, base: b2, prior: { head: big1, base: b1 } }, 600, 0.4)).toMatchObject({
      kind: "ready",
      follow: { kind: "full", reason: "large_fix" },
    });
  });

  it("falls back to full when a base conflict touches more than 40% of branch files or hits a dir/file conflict", async () => {
    const { checkout, git, commit } = repos();
    const b1 = commit(null, { "a.txt": lines(5), "b.txt": lines(5), "c.txt": "c\n", "d.txt": "d\n" });
    const h1 = commit(b1, { "a.txt": lines(5).replace("line 1", "m1"), "b.txt": lines(5).replace("line 1", "m2"), "c.txt": "c1\n", "d.txt": "d1\n" });
    const b2 = commit(b1, { "a.txt": lines(5).replace("line 1", "t1"), "b.txt": lines(5).replace("line 1", "t2") });
    const h2 = commit(b2, { "a.txt": lines(5).replace("line 1", "r1"), "b.txt": lines(5).replace("line 1", "r2"), "c.txt": "c1\n", "d.txt": "d1\n" });
    // 2 of 4 branch files = 50% > 40%
    expect(await prepare(checkout, { head: h2, base: b2, prior: { head: h1, base: b1 } }, 600, 0.4)).toMatchObject({
      kind: "ready", follow: { kind: "full", reason: "base_conflict" },
    });

    // Directory/file conflict where base adds a file at the same path prior created a directory -> outside branch diff (~oid)
    const d1 = commit(null, { "x.ts": "1\n", "p1.ts": "1\n", "p2.ts": "2\n", "p3.ts": "3\n", "p4.ts": "4\n" });
    const dh1 = commit(d1, { "slot/leaf.ts": "dir\n", "p1.ts": "a\n", "p2.ts": "b\n", "p3.ts": "c\n", "p4.ts": "d\n" });
    const db2 = commit(d1, { "slot": "file\n" });
    git("checkout", "-q", "--detach", db2);
    git("rm", "-qf", "slot");
    const dh2 = commit(null, { "slot/leaf.ts": "resolved\n", "p1.ts": "a\n", "p2.ts": "b\n", "p3.ts": "c\n", "p4.ts": "d\n" });
    expect(await prepare(checkout, { head: dh2, base: db2, prior: { head: dh1, base: d1 } }, 600, 0.4)).toMatchObject({
      kind: "ready", follow: { kind: "full", reason: "base_conflict" },
    });
  });

  it("enforces 600 non-test lines and 40% file ratio cleanly", async () => {
    const { checkout, commit } = repos();
    const baseFiles = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`src/f${i}.ts`, "base\n"]));
    const b1 = commit(null, baseFiles);
    const prFiles = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`src/f${i}.ts`, "pr\n"]));
    const h1 = commit(b1, prFiles);

    // 250 lines across 6 of 15 branch files = 40.0% -> allowed follow-up
    const sixUpdates = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`src/f${i}.ts`, lines(42)]));
    const hExact40 = commit(h1, sixUpdates);
    expect(await prepare(checkout, { head: hExact40, base: b1, prior: { head: h1, base: b1 } }, 600, 0.4)).toMatchObject({
      kind: "ready", follow: { kind: "fix" },
    });

    // >40% boundary (7 of 15 = 46.7%) formats ratio with one decimal place -> full (large_fix)
    const sevenUpdates = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`src/f${i}.ts`, lines(36)]));
    const hOverRatio = commit(h1, sevenUpdates);
    expect(await prepare(checkout, { head: hOverRatio, base: b1, prior: { head: h1, base: b1 } }, 600, 0.4)).toMatchObject({
      kind: "ready", follow: { kind: "full", reason: "large_fix", detail: expect.stringContaining("46.7%, max 40%") },
    });

    // >600 lines across 2 of 15 branch files (13.3%) -> full (large_fix)
    const hOverLines = commit(h1, { "src/f0.ts": lines(305), "src/f1.ts": lines(305) });
    expect(await prepare(checkout, { head: hOverLines, base: b1, prior: { head: h1, base: b1 } }, 600, 0.4)).toMatchObject({
      kind: "ready", follow: { kind: "full", reason: "large_fix" },
    });
  });

  it("builds a deterministic committed pre-pack with imports and callers without touching the working tree", async () => {
    const { checkout, git, commit } = repos();
    const base = commit(null, {
      "src/app.ts": "import { chargeCard } from './billing';\nimport { ab } from './ab';\nimport { idx } from './index';\nexport const run = () => [chargeCard(), ab, idx];\n",
      "src/billing.ts": "export function chargeCard() { return 1; }\n",
      "src/old.ts": "export const legacy = true;\n",
    });
    git("rm", "-q", "src/old.ts");
    const head = commit(null, {
      "src/billing.ts": "import { log } from './logger';\nexport function chargeCard() { log('ok'); return 2; }\n",
      "src/ab.ts": "export const ab = 1;\n",
      "src/index.ts": "export const idx = 2;\n",
      "src/billing.test.ts": "import { chargeCard } from './billing';\n",
      "dist/bundle.min.js": "import { ignored } from './nope';\n",
      "assets/logo.bin": Buffer.concat([Buffer.from("billing"), Buffer.from([0, 1, 2, 3, 255])]),
      "src/isolated.ts": "export const lone = 42;\n",
    });
    // Dirty the working tree; pre-pack must read strictly from committed `head` and leave working tree untouched.
    writeFileSync(join(checkout, "src/billing.ts"), "import { dirtyUncommitted } from './dirty';\n");

    const withoutPrepack = await prepareCommitReview(
      { repo: "Acme/Widgets", sourcePath: checkout, head, base, prior: null, maxLines: 600 },
      new AbortController().signal,
    );
    expect(withoutPrepack).toMatchObject({ kind: "ready" });
    expect("prepackBase64" in withoutPrepack).toBe(false);

    const first = await prepareCommitReview(
      { repo: "Acme/Widgets", sourcePath: checkout, head, base, prior: null, maxLines: 600, includePrepack: true },
      new AbortController().signal,
    );
    const second = await prepareCommitReview(
      { repo: "Acme/Widgets", sourcePath: checkout, head, base, prior: null, maxLines: 600, includePrepack: true },
      new AbortController().signal,
    );
    expect(first.kind).toBe("ready");
    expect(second.kind).toBe("ready");
    if (first.kind !== "ready" || second.kind !== "ready") return;
    expect(typeof first.prepackBase64).toBe("string");
    expect(first.prepackBase64).toBe(second.prepackBase64);

    const md = Buffer.from(first.prepackBase64!, "base64").toString("utf8");
    expect(md).toContain("## Changed files");
    expect(md).toContain("- `src/billing.ts`");
    expect(md).toContain("- `src/old.ts`");
    expect(md).toContain("## Imports");
    expect(md).toContain("import { log } from './logger';");
    expect(md).not.toContain("dirtyUncommitted");
    expect(md).not.toContain("dist/bundle.min.js` (");
    expect(md).not.toContain("import { ignored }");
    expect(md).toContain("## Direct callers");
    expect(md).toContain("src/app.ts:1:import { chargeCard } from './billing';");
    // Short (<4 char) stems, index.ts, and binary files are excluded from caller grep.
    expect(md).not.toContain("### `src/ab.ts` (query:");
    expect(md).not.toContain("### `src/index.ts` (query:");
    expect(md).not.toContain("assets/logo.bin:");
    // Working tree remained untouched (still has the dirty edit).
    expect(git("status", "--porcelain")).toContain("M src/billing.ts");
  });

  it("caps pre-pack output at 64 KiB of valid UTF-8", async () => {
    const { checkout, commit } = repos();
    const base = commit(null, { "README.md": "init\n" });
    const files: Record<string, string> = {};
    for (let i = 0; i < 25; i++) {
      const imports = Array.from({ length: 40 }, (_, j) => `import { fn_${i}_${j}_é } from './very/long/module/path/segment_${i}_${j}_${"x".repeat(80)}';`).join("\n");
      files[`src/mod_${String(i).padStart(2, "0")}.ts`] = `${imports}\nexport const v${i} = ${i};\n`;
    }
    const head = commit(base, files);
    const res = await prepareCommitReview(
      { repo: "Acme/Widgets", sourcePath: checkout, head, base, prior: null, maxLines: 600, includePrepack: true },
      new AbortController().signal,
    );
    expect(res.kind).toBe("ready");
    if (res.kind !== "ready") return;
    const raw = Buffer.from(res.prepackBase64!, "base64");
    expect(raw.length).toBeLessThanOrEqual(64 * 1024);
    const decoded = raw.toString("utf8");
    expect(decoded.includes("\uFFFD")).toBe(false);
    expect(decoded).toContain("...(truncated to 64 KiB)");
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

describe("prepareCommitReview with a test-growth advisory", () => {
  const advisoryFor = (base: string, head: string, tree: string, body = "net +894 executable test lines") =>
    `Base: ${base}\nHead: ${head}\nTree: ${tree}\n${body}`;
  const prepack = async (
    checkout: string,
    target: { head: string; base: string; prior?: { head: string; base: string } },
    testGrowth?: string,
  ) => {
    const result = await prepareCommitReview(
      {
        repo: "Acme/Widgets", sourcePath: checkout, head: target.head, base: target.base,
        prior: target.prior ?? null, maxLines: 600, includePrepack: true,
        ...(testGrowth === undefined ? {} : { testGrowth }),
      },
      new AbortController().signal,
    );
    if (result.kind !== "ready") throw new Error(result.detail);
    return { result, markdown: result.prepackBase64 == null ? null : decode(result.prepackBase64) };
  };

  it("appends the advisory for the exact pinned base, head and tree and leaves the rest of the pre-pack unchanged", async () => {
    const { checkout, git, commit } = repos();
    const base = commit(null, { "src/a.ts": "export const a = 1;\n" });
    const head = commit(base, { "src/a.ts": "export const a = 2;\n", "src/a.test.ts": "x\n" });
    const tree = git("rev-parse", `${head}^{tree}`);
    const plain = (await prepack(checkout, { head, base })).markdown!;
    const withAdvisory = (await prepack(checkout, { head, base }, advisoryFor(base, head, tree))).markdown!;
    expect(withAdvisory.startsWith(plain)).toBe(true);
    expect(withAdvisory.slice(plain.length)).toContain("## Land test-growth advisory");
    expect(withAdvisory).toContain("net +894 executable test lines");
  });

  it.each([
    ["base", (b: string, h: string, t: string) => advisoryFor("1".repeat(40), h, t)],
    ["head", (b: string, h: string, t: string) => advisoryFor(b, "1".repeat(40), t)],
    ["tree", (b: string, h: string) => advisoryFor(b, h, "1".repeat(40))],
    ["header", (_b: string, _h: string, _t: string) => "net +1 executable test line"],
  ])("adds nothing when the advisory's %s does not match", async (_name, make) => {
    const { checkout, git, commit } = repos();
    const base = commit(null, { "src/a.ts": "export const a = 1;\n" });
    const head = commit(base, { "src/a.ts": "export const a = 2;\n" });
    const advisory = make(base, head, git("rev-parse", `${head}^{tree}`));
    const plain = await prepack(checkout, { head, base });
    expect(await prepack(checkout, { head, base }, advisory)).toEqual(plain);
  });

  it("is not built without a pre-pack, and not added to a follow-up or carried review", async () => {
    const { checkout, git, commit } = repos();
    const b1 = commit(null, { "a.txt": lines(10), "c.txt": "c\n" });
    const h1 = commit(b1, { "a.txt": lines(10).replace("line 3", "changed 3") });
    const b2 = commit(b1, { "b.txt": "unrelated\n" });
    const same = commit(b2, { "a.txt": lines(10).replace("line 3", "changed 3") });
    const fixed = commit(b2, { "a.txt": lines(10).replace("line 3", "changed 3").replace("line 7", "fixed 7") });
    const noPrepack = await prepareCommitReview(
      { repo: "Acme/Widgets", sourcePath: checkout, head: same, base: b2, prior: null, maxLines: 600,
        testGrowth: advisoryFor(b2, same, git("rev-parse", `${same}^{tree}`)) },
      new AbortController().signal,
    );
    expect("prepackBase64" in noPrepack).toBe(false);
    const prior = { head: h1, base: b1 };
    const carried = await prepack(checkout, { head: same, base: b2, prior }, advisoryFor(b2, same, git("rev-parse", `${same}^{tree}`)));
    expect(carried.result).toMatchObject({ follow: { kind: "unchanged" }, prepackBase64: null });
    const followUp = await prepack(checkout, { head: fixed, base: b2, prior }, advisoryFor(b2, fixed, git("rev-parse", `${fixed}^{tree}`)));
    expect(followUp.result).toMatchObject({ follow: { kind: "fix" } });
    expect(followUp.markdown).not.toContain("test-growth");
  });

  it("keeps the whole pre-pack within 64 KiB when the base pre-pack alone would fill it", async () => {
    const { checkout, git, commit } = repos();
    const base = commit(null, { "README.md": "init\n" });
    const files: Record<string, string> = {};
    for (let i = 0; i < 25; i++) {
      const imports = Array.from({ length: 40 }, (_, j) => `import { fn_${i}_${j} } from './very/long/module/path/segment_${i}_${j}_${"x".repeat(80)}';`).join("\n");
      files[`src/mod_${String(i).padStart(2, "0")}.ts`] = `${imports}\n`;
    }
    const head = commit(base, files);
    const { markdown } = await prepack(checkout, { head, base }, advisoryFor(base, head, git("rev-parse", `${head}^{tree}`)));
    expect(Buffer.byteLength(markdown!, "utf8")).toBeLessThanOrEqual(64 * 1024);
    expect(markdown).toContain("...(truncated to 64 KiB)");
    expect(markdown!.trimEnd().endsWith("```")).toBe(true);
    expect(markdown).toContain("net +894 executable test lines");
  });
});
