import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeCommitInterdiff } from "./commit-interdiff";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A repo whose origin names acme/widgets, with helpers to build squashed candidates. */
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "slopcop-interdiff-"));
  dirs.push(dir);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "git@github.com:acme/widgets.git");
  /** Commits `files` on top of `parent` (detached) and returns the commit. */
  const commit = (parent: string | null, files: Record<string, string | Buffer>) => {
    if (parent !== null) git("checkout", "-q", "--detach", parent);
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    git("add", "-A");
    git("commit", "-q", "-m", "c");
    return git("rev-parse", "HEAD");
  };
  return { dir, git, commit };
}

const lines = (count: number, prefix = "line") => Array.from({ length: count }, (_, i) => `${prefix} ${i}`).join("\n") + "\n";

function interdiff(dir: string, shas: { priorHead: string; priorBase: string; base: string; head: string }, maxLines = 200) {
  return computeCommitInterdiff({ repo: "acme/widgets", sourcePath: dir, maxLines, ...shas }, new AbortController().signal);
}

describe("computeCommitInterdiff", () => {
  it("finds an unchanged change replayed onto a later base", async () => {
    const { dir, commit } = repo();
    const b1 = commit(null, { "a.txt": lines(10) });
    const p1 = commit(b1, { "a.txt": lines(10).replace("line 3", "changed 3") });
    const b2 = commit(b1, { "b.txt": "unrelated\n" });
    const h2 = commit(b2, { "a.txt": lines(10).replace("line 3", "changed 3") });
    expect(await interdiff(dir, { priorHead: p1, priorBase: b1, base: b2, head: h2 })).toMatchObject({ kind: "unchanged" });
  });

  it("returns the fix alone, without the base's own changes", async () => {
    const { dir, commit } = repo();
    const b1 = commit(null, { "a.txt": lines(10), "c.txt": "c\n" });
    const p1 = commit(b1, { "a.txt": lines(10).replace("line 3", "changed 3") });
    const b2 = commit(b1, { "b.txt": "unrelated\n" });
    const h2 = commit(b2, { "a.txt": lines(10).replace("line 3", "changed 3").replace("line 7", "fixed 7"), "c.txt": "c2\n" });
    expect(await interdiff(dir, { priorHead: p1, priorBase: b1, base: b2, head: h2 })).toMatchObject({
      kind: "fix", files: ["a.txt", "c.txt"], lines: 4,
    });
  });

  it("compares directly when the base did not move", async () => {
    const { dir, commit } = repo();
    const b1 = commit(null, { "a.txt": lines(10) });
    const p1 = commit(b1, { "a.txt": lines(10).replace("line 3", "changed 3") });
    const h2 = commit(b1, { "a.txt": lines(10).replace("line 3", "changed 3"), "d.txt": "new\n" });
    expect(await interdiff(dir, { priorHead: p1, priorBase: b1, base: b1, head: h2 })).toMatchObject({
      kind: "fix", files: ["d.txt"], lines: 1,
    });
  });

  it("asks for a full review when the fix is larger than the limit", async () => {
    const { dir, commit } = repo();
    const b1 = commit(null, { "a.txt": lines(10) });
    const p1 = commit(b1, { "a.txt": lines(10).replace("line 3", "changed 3") });
    const h2 = commit(b1, { "a.txt": lines(10).replace("line 3", "changed 3"), "big.txt": lines(5) });
    expect(await interdiff(dir, { priorHead: p1, priorBase: b1, base: b1, head: h2 }, 4)).toEqual({
      kind: "full", reason: "large_fix", detail: "the fix changes 5 lines, more than 4",
    });
  });

  it("asks for a full review when the fix changes a binary file", async () => {
    const { dir, commit } = repo();
    const b1 = commit(null, { "a.txt": lines(3) });
    const p1 = commit(b1, { "a.txt": lines(3, "x") });
    const h2 = commit(b1, { "a.txt": lines(3, "x"), "blob.bin": Buffer.from([0, 1, 2, 0, 255]) });
    expect(await interdiff(dir, { priorHead: p1, priorBase: b1, base: b1, head: h2 })).toMatchObject({ kind: "full", reason: "binary_fix" });
  });

  it("asks for a full review when the earlier change conflicts with the new base", async () => {
    const { dir, commit } = repo();
    const b1 = commit(null, { "a.txt": lines(10) });
    const p1 = commit(b1, { "a.txt": lines(10).replace("line 3", "mine 3") });
    const b2 = commit(b1, { "a.txt": lines(10).replace("line 3", "theirs 3") });
    const h2 = commit(b2, { "a.txt": lines(10).replace("line 3", "merged 3") });
    expect(await interdiff(dir, { priorHead: p1, priorBase: b1, base: b2, head: h2 })).toMatchObject({ kind: "full", reason: "base_conflict" });
  });

  it("asks for a full review when the earlier base is not behind the new one", async () => {
    const { dir, commit } = repo();
    const b1 = commit(null, { "a.txt": lines(10) });
    const p1 = commit(b1, { "a.txt": lines(10).replace("line 3", "changed 3") });
    const other = commit(b1, { "z.txt": "z\n" });
    const b2 = commit(b1, { "b.txt": "b\n" });
    const h2 = commit(b2, { "a.txt": lines(10).replace("line 3", "changed 3") });
    expect(await interdiff(dir, { priorHead: p1, priorBase: other, base: b2, head: h2 })).toMatchObject({ kind: "full", reason: "history_changed" });
  });

  it("refuses a checkout of another repository", async () => {
    const { dir, git, commit } = repo();
    const b1 = commit(null, { "a.txt": "a\n" });
    git("remote", "set-url", "origin", "git@github.com:acme/other.git");
    expect(await interdiff(dir, { priorHead: b1, priorBase: b1, base: b1, head: b1 })).toMatchObject({ kind: "full", reason: "git_error" });
  });
});
