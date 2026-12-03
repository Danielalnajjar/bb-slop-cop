import { describe, expect, it } from "vitest";
import {
  buildCommitPrompt,
  commitMarker,
  parseCommitVerdict,
  readCommitTarget,
  type CommitReview,
} from "./commit-review";
import type { Rule } from "./types";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const REVIEW = { id: "commit_1", headSha: HEAD, baseSha: BASE, files: ["src/a.ts", "src/b.ts"] };

function message(options: {
  verdict?: string;
  markerVerdict?: string;
  mustFix?: string[];
  notes?: string[];
  files?: string[];
  marker?: string;
  preface?: string;
} = {}): string {
  const verdict = options.verdict ?? "pass";
  return [
    ...(options.preface === undefined ? [] : [options.preface, ""]),
    `SlopCop commit verdict: ${verdict}`,
    "",
    "## Must-fix findings",
    "",
    ...(options.mustFix ?? ["None."]),
    "",
    ...(options.notes === undefined ? [] : ["## Notes", "", ...options.notes, ""]),
    "## Reviewed files",
    "",
    ...(options.files ?? REVIEW.files).map(path => `- ${path}`),
    "",
    options.marker ?? commitMarker(REVIEW, options.markerVerdict ?? verdict),
  ].join("\n");
}

describe("parseCommitVerdict", () => {
  it("reads a pass, keeping notes in the body", () => {
    const body = message({ notes: ["- `src/a.ts:3` — **Name it.** A note, not a must-fix."] });
    expect(parseCommitVerdict(body, REVIEW)).toEqual({ status: "pass", body });
  });

  it("reads findings when a must-fix is listed", () => {
    const body = message({ verdict: "findings", mustFix: ["- `src/a.ts:9` — **Charge once.** It double-charges."] });
    expect(parseCommitVerdict(body, REVIEW)).toEqual({ status: "findings", body });
  });

  it("accepts backticked paths in the reviewed-files list", () => {
    const body = message({ files: ["`src/a.ts`", "`src/b.ts`"] });
    expect(parseCommitVerdict(body, REVIEW).status).toBe("pass");
  });

  it.each([
    ["a pass that lists a must-fix", message({ mustFix: ["- `src/a.ts:1` — **Bad.** Fix it."] }), "only 'None.'"],
    ["a findings verdict with no must-fix", message({ verdict: "findings" }), "lists no must-fix"],
    ["a verdict line that disagrees with the marker", message({ markerVerdict: "findings" }), "the verdict line says 'pass'"],
    ["text before the verdict line", message({ preface: "Here is my review." }), "not the first line"],
    ["another run's marker", message({ marker: commitMarker({ ...REVIEW, id: "commit_2" }, "pass") }), "names run commit_2"],
    ["another head", message({ marker: commitMarker({ ...REVIEW, headSha: "c".repeat(40) }, "pass") }), "names head"],
    ["another base", message({ marker: commitMarker({ ...REVIEW, baseSha: "c".repeat(40) }, "pass") }), "names base"],
    ["an unknown verdict", message({ verdict: "clean" }), "marker verdict is clean"],
    ["no marker", message({ marker: "" }), "found 0"],
    ["a marker that is not last", `${message()}\nThanks!`, "not the last line"],
    ["two markers", message({ notes: [commitMarker(REVIEW, "pass")] }), "found 2"],
    ["a path outside the range", message({ files: [...REVIEW.files, "src/c.ts"] }), "outside the range"],
    ["prose in the reviewed-files list", message({ files: REVIEW.files }).replace("- src/b.ts", "- src/b.ts\nAll reviewed."), "not a path bullet"],
  ])("refuses %s", (_name, body, detail) => {
    const outcome = parseCommitVerdict(body, REVIEW);
    expect(outcome.status).toBe("incomplete");
    expect(outcome).toMatchObject({ body: body.trim() });
    expect((outcome as { detail: string }).detail).toContain(detail);
  });

  it("names the changed paths the review did not list", () => {
    expect(parseCommitVerdict(message({ files: ["src/a.ts"] }), REVIEW)).toMatchObject({
      status: "incomplete",
      detail: "the review did not cover 1 of 2 changed paths: src/b.ts",
    });
  });

  it("ignores section headings inside code fences", () => {
    const body = message({ notes: ["```", "## Reviewed files", "- src/z.ts", "```"] });
    expect(parseCommitVerdict(body, REVIEW).status).toBe("pass");
  });

  it("refuses a repeated section", () => {
    const body = message().replace("## Reviewed files", "## Must-fix findings\n\nNone.\n\n## Reviewed files");
    expect(parseCommitVerdict(body, REVIEW)).toMatchObject({ status: "incomplete" });
  });

  it("records a failed input check and an empty message as incomplete", () => {
    expect(parseCommitVerdict("Review incomplete: HEAD is wrong", REVIEW)).toEqual({
      status: "incomplete",
      detail: "review inputs incomplete: HEAD is wrong",
      body: "Review incomplete: HEAD is wrong",
    });
    expect(parseCommitVerdict(null, REVIEW)).toMatchObject({ status: "incomplete", body: null });
    expect(parseCommitVerdict("  ", REVIEW)).toMatchObject({ status: "incomplete", body: null });
  });
});

describe("readCommitTarget", () => {
  function github(overrides: { ref?: unknown; compare?: unknown } = {}) {
    const calls: string[] = [];
    const request = async (_method: string, endpoint: string) => {
      calls.push(endpoint);
      if (endpoint.includes("/git/ref/heads/")) {
        return overrides.ref ?? { ref: "refs/heads/land-review/x-1", object: { sha: HEAD, type: "commit" } };
      }
      return overrides.compare ?? {
        status: "ahead",
        ahead_by: 1,
        base_commit: { sha: BASE },
        merge_base_commit: { sha: BASE },
        files: [
          { filename: "src/new.ts", previous_filename: "src/old.ts", status: "renamed" },
          { filename: "src/copy.ts", previous_filename: "src/source.ts", status: "copied" },
          { filename: "src/a.ts", status: "modified" },
        ],
      };
    };
    return { calls, request: request as never };
  }
  const target = { repo: "acme/widgets", headSha: HEAD, baseSha: BASE, branch: "land-review/x-1" };

  it("returns every path the range changes, both sides of a rename", async () => {
    const { calls, request } = github();
    await expect(readCommitTarget(request, target)).resolves.toEqual([
      "src/a.ts", "src/copy.ts", "src/new.ts", "src/old.ts",
    ]);
    expect(calls).toEqual([
      "repos/acme/widgets/git/ref/heads/land-review/x-1",
      `repos/acme/widgets/compare/${BASE}...${HEAD}`,
    ]);
  });

  it.each([
    ["a branch at another commit", { ref: { ref: "refs/heads/land-review/x-1", object: { sha: "c".repeat(40), type: "commit" } } }, "not head"],
    ["a prefix match from GitHub's ref lookup", { ref: { ref: "refs/heads/land-review/x-10", object: { sha: HEAD, type: "commit" } } }, "was not found"],
    ["a base that is not an ancestor", { compare: { status: "diverged", ahead_by: 1, base_commit: { sha: BASE }, merge_base_commit: { sha: "c".repeat(40) }, files: [] } }, "not an ancestor"],
    ["an empty range", { compare: { status: "identical", ahead_by: 0, base_commit: { sha: BASE }, merge_base_commit: { sha: BASE }, files: [] } }, "adds no commits"],
    ["a range GitHub cannot list in full", { compare: { status: "ahead", ahead_by: 1, base_commit: { sha: BASE }, merge_base_commit: { sha: BASE }, files: Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}` })) } }, "300 or more"],
    ["a range with commits but no file changes", { compare: { status: "ahead", ahead_by: 1, base_commit: { sha: BASE }, merge_base_commit: { sha: BASE }, files: [] } }, "changes no files"],
  ])("refuses %s", async (_name, overrides, detail) => {
    await expect(readCommitTarget(github(overrides).request, target)).rejects.toThrow(detail);
  });

  it("refuses a ref name in place of a branch", async () => {
    await expect(readCommitTarget(github().request, { ...target, branch: "refs/land-review/x" })).rejects.toThrow("--branch");
  });
});

describe("buildCommitPrompt", () => {
  it("keeps the rule prompt verbatim and binds the result to run, head and base", () => {
    const review = { ...REVIEW, repo: "acme/widgets", branch: "land-review/x-1" } as CommitReview;
    const prompt = buildCommitPrompt({ name: "pr-review", prompt: "  Flag money bugs.\n" } as Rule, review);
    expect(prompt).toContain("\nFlag money bugs.\n");
    expect(prompt).toContain(commitMarker(review, "pass"));
    expect(prompt).toContain(`git -c core.quotePath=false diff --name-only --no-renames ${BASE} ${HEAD}\` must print exactly 2 paths`);
    expect(prompt).not.toContain("gh api repos/");
  });
});
