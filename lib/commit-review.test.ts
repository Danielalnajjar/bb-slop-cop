import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  buildCommitFinderPrompt,
  buildCommitPrompt,
  buildCommitVerifierPrompt,
  buildFinderFormatRepairPrompt,
  buildFormatRepairPrompt,
  buildZeroCandidatePassBody,
  commitMarker,
  commitPolicy,
  createCommitReviewStore,
  parseCommitVerdict,
  parseFinderCandidates,
  type CommitReview,
  findingsInDeletedFiles,
  verifyCommitBaseline,
  verifyCommitBranch,
} from "./commit-review";
import { MIGRATIONS } from "./db";
import type { Rule } from "./types";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const REVIEW = { id: "commit_1", headSha: HEAD, baseSha: BASE, priorReviewId: null, interdiffTree: null, files: ["src/a.ts", "src/b.ts"] };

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
  it("reads a pass, keeping notes as findings that never block", () => {
    const body = message({ notes: ["- `src/a.ts:3` — **Name it.** A note, not a must-fix."] });
    expect(parseCommitVerdict(body, REVIEW)).toEqual({ status: "pass", body, findings: [{
      id: "commit_1.N1", severity: "note", state: "open", path: "src/a.ts:3", title: "Name it",
      text: "`src/a.ts:3` — **Name it.** A note, not a must-fix.", raisedIn: "commit_1",
    }] });
  });

  it("checks that a Pre-existing note cites readable source at the pinned base before passing land", async () => {
    const note = `- \`src/a.ts:3\` — **Pre-existing (none): Keep the original error.** \`${BASE}:src/a.ts:2\` Unchanged impact: this patch does not change error handling.`;
    const outcome = parseCommitVerdict(message({ notes: [note] }), REVIEW);
    const actual = async (sha: string, path: string) =>
      sha === BASE && path === "src/a.ts" ? ["import { read } from './file';", "return null;"] : null;
    expect(await verifyCommitBaseline(outcome, REVIEW, actual)).toMatchObject({ status: "pass" });
    expect(await verifyCommitBaseline(outcome, REVIEW, async () => null)).toMatchObject({ status: "incomplete" });
  });

  it("accepts a pinned line span as the baseline citation", async () => {
    const note = `- \`src/a.ts:3\` — **Pre-existing (none): Keep the original error.** \`${BASE}:src/a.ts:2-4\` Unchanged impact: this patch does not change error handling.`;
    const outcome = parseCommitVerdict(message({ notes: [note] }), REVIEW);
    expect(outcome.status).toBe("pass");
    const actual = async (sha: string, path: string) =>
      sha === BASE && path === "src/a.ts" ? ["import { read } from './file';", "return null;", "export {};"] : null;
    expect(await verifyCommitBaseline(outcome, REVIEW, actual)).toMatchObject({ status: "pass" });
  });

  it("accepts a note that is not a Pre-existing defect", () => {
    const hyphenated = "- `src/a.ts:3` — **Pre-existing-path branch is a deferred cleanup.** The branch stays until the next cleanup.";
    const bare = "- Pre-existing: none proven.";
    const bold = `- **Pre-existing:** none proven at the pinned base \`${BASE}\`.`;
    expect(parseCommitVerdict(message({ notes: [hyphenated] }), REVIEW).status).toBe("pass");
    expect(parseCommitVerdict(message({ notes: [bare] }), REVIEW).status).toBe("pass");
    expect(parseCommitVerdict(message({ notes: [bold] }), REVIEW).status).toBe("pass");
  });

  it("still refuses a Pre-existing defect note without class none and a pinned line", () => {
    const note = "- `src/a.ts:3` — **Pre-existing: stores the email.** The repeat row keeps it.";
    expect(parseCommitVerdict(message({ notes: [note] }), REVIEW)).toMatchObject({
      status: "incomplete",
      detail: expect.stringContaining("class none"),
    });
  });

  it("keeps a verified Pre-existing privacy finding blocking land", async () => {
    const finding = `- \`src/a.ts:3\` — **Pre-existing (privacy): Authenticate the read.** \`${BASE}:src/a.ts:1\` Unchanged impact: the same route still reads the record before checking access.`;
    const outcome = parseCommitVerdict(message({ verdict: "findings", mustFix: [finding] }), REVIEW);
    expect(await verifyCommitBaseline(outcome, REVIEW, async () => ["return readRecord();"])).toMatchObject({
      status: "findings", findings: [{ severity: "must-fix", state: "open" }],
    });
    const wrongSection = parseCommitVerdict(message({ notes: [finding] }), REVIEW);
    expect(wrongSection).toMatchObject({ status: "incomplete" });
  });

  it("gives each must-fix finding a stable ID", () => {
    const body = message({ verdict: "findings", mustFix: [
      "- `src/a.ts:9` — **Charge once.** It double-charges.",
      "  The retry path repeats the charge.",
      "- `src/b.ts` — **Check the owner.** Anyone can delete.",
    ] });
    expect(parseCommitVerdict(body, REVIEW)).toEqual({ status: "findings", body, findings: [
      { id: "commit_1.F1", severity: "must-fix", state: "open", path: "src/a.ts:9", title: "Charge once",
        text: "`src/a.ts:9` — **Charge once.** It double-charges.\nThe retry path repeats the charge.", raisedIn: "commit_1" },
      { id: "commit_1.F2", severity: "must-fix", state: "open", path: "src/b.ts", title: "Check the owner",
        text: "`src/b.ts` — **Check the owner.** Anyone can delete.", raisedIn: "commit_1" },
    ] });
  });

  it("accepts backticked paths in the reviewed-files list", () => {
    const body = message({ files: ["`src/a.ts`", "`src/b.ts`"] });
    expect(parseCommitVerdict(body, REVIEW).status).toBe("pass");
  });

  it.each([
    ["a pass that lists a must-fix", message({ mustFix: ["- `src/a.ts:1` — **Bad.** Fix it."] }), "pass verdict with 1 open", false],
    ["a findings verdict with no must-fix", message({ verdict: "findings" }), "no open must-fix", false],
    ["prose in the must-fix section on findings", message({ verdict: "findings", mustFix: ["Nothing serious."] }), "bullets or only 'None.'", true],
    ["a follow-up marker on a full review", message({ marker: commitMarker({ ...REVIEW, priorReviewId: "commit_0", interdiffTree: "d".repeat(40) }, "pass") }), "names prior commit_0", false],
    ["a verdict line that disagrees with the marker", message({ markerVerdict: "findings" }), "the verdict line says 'pass'", false],
    ["a heading before the verdict line on pass", message({ preface: "# Summary" }), "before the first section heading", false],
    ["another run's marker", message({ marker: commitMarker({ ...REVIEW, id: "commit_2" }, "pass") }), "names run commit_2", false],
    ["another head", message({ marker: commitMarker({ ...REVIEW, headSha: "c".repeat(40) }, "pass") }), "names head", false],
    ["another base", message({ marker: commitMarker({ ...REVIEW, baseSha: "c".repeat(40) }, "pass") }), "names base", false],
    ["an unknown verdict", message({ verdict: "clean" }), "marker verdict is clean", false],
    ["no marker", message({ marker: "" }), "found 0", false],
    ["raw prose with no marker", "I could not read the patch file.", "found 0", false],
    ["delayed Review incomplete line after preamble", "I checked inputs.\nReview incomplete: worktree is dirty", "found 0", false],
    ["stray heading hiding a missing reviewed path", `SlopCop commit verdict: pass\n\n### Summary\n\n## Reviewed files\n\n- src/a.ts\n\n${commitMarker(REVIEW, "pass")}`, "unexpected heading '### Summary'", false],
    ["a missing reviewed-files section", message().replace("## Reviewed files\n\n- src/a.ts\n- src/b.ts\n\n", ""), "reviewed-files section is missing", false],
    ["a marker that is not last", `${message()}\nThanks!`, "the last line is not exactly the marker", true],
    ["text after the marker on its line", message().replace(/ -->$/, " --> ok"), "the last line is not exactly the marker", false],
    ["a repeated marker field", message({ marker: commitMarker(REVIEW, "pass").replace(" verdict=", ` head=${HEAD} verdict=`) }), "the marker repeats head", false],
    ["an unknown marker field", message({ marker: commitMarker(REVIEW, "pass").replace(" verdict=", " scope=all verdict=") }), "unexpected field 'scope=all'", false],
    ["an unexpected heading on pass", message({ notes: ["None."] }).replace("## Notes", "## Summary"), "unexpected heading '## Summary'", false],
    ["an unexpected deeper heading on pass", message().replace("## Reviewed files", "### Aside\n\n## Reviewed files"), "unexpected heading '### Aside'", false],
    ["a conflicting verdict phrase between the verdict line and the first section", message().replace("## Must-fix findings", "Verdict: findings\n\n## Must-fix findings"), "conflicting verdict", false],
    ["blocking must-fix prose smuggled before verdict (probe B)", message({ preface: "Must fix: a.ts:1 deletes user data!" }), "conflicting verdict", false],
    ["hyphens-only verdict phrase in preamble", message({ preface: "Final verdict - findings remain" }), "conflicting verdict", false],
    ["blocking findings prose between verdict and section (probe A)", message().replace("## Must-fix findings", "Actually there is a blocking bug in a.ts; findings.\n\n## Must-fix findings"), "conflicting verdict", false],
    ["critical-bug must-fix prose in preamble (probe J)", message({ preface: "Critical bug in src/a.ts that must be fixed." }), "conflicting verdict", false],
    ["bold Review incomplete in preamble (probe D)", message({ preface: "**Review incomplete:** could not read src/b.ts" }), "conflicting verdict", false],
    ["quoted Review incomplete in preamble (probe M)", message({ preface: "> Review incomplete: could not read src/b.ts" }), "conflicting verdict", false],
    ["fenced must-fix bullet under Must-fix section on pass (probe C)", message({ mustFix: ["```", "- `src/a.ts:3` — **Charge once.** Double charge.", "```"] }), "bullets or only 'None.'", false],
    ["a bullet list smuggled in the preamble (probe L)", message().replace("## Must-fix findings", "- `src/a.ts:1` — **Bug.** Fix it.\n\n## Must-fix findings"), "finding bullet in preamble", false],
    ["a pass whose preamble says the review is partial", message().replace("## Must-fix findings", "This review is not a full-range review.\n\n## Must-fix findings"), "review is incomplete", false],
    ["a pass whose preamble names a path it did not read", message({ preface: "I did not read src/b.ts." }), "review is incomplete", false],
    ["a blocker beside an unrelated negation", message({ preface: "There is no doubt this is a blocker." }), "conflicting verdict", false],
    ["a blocker followed by a negation", message({ preface: "This is a must-fix because the check does not run." }), "conflicting verdict", false],
    ["an unclosed code fence", message({ notes: ["- `src/a.ts:1` — **Example.** Like this:", "  ```"] }), "an unclosed code fence", false],
    ["prose in the notes", message({ notes: ["Looks fine overall."] }), "notes", true],
    ["a blocking note in the preamble", message({ preface: "One blocking note." }), "conflicting verdict", false],
    ["a denied non-blocking note", message({ preface: "This is not non-blocking." }), "conflicting verdict", false],
    ["a contracted denial of a non-blocking note", message({ preface: "This isn’t a non-blocking note." }), "conflicting verdict", false],
    ["a finding that is no longer non-blocking", message({ preface: "The bug is no longer non-blocking." }), "conflicting verdict", false],
    ["a repeated pass marker after a findings marker", `${message({ markerVerdict: "findings" })}\n${commitMarker(REVIEW, "pass")}\n${commitMarker(REVIEW, "pass")}`, "found 2", false],
    ["a repeated marker for another head", `${message({ marker: commitMarker({ ...REVIEW, headSha: "c".repeat(40) }, "pass") })}\n${commitMarker({ ...REVIEW, headSha: "c".repeat(40) }, "pass")}`, "names head", false],
    ["a repeated marker with an unknown verdict", `${message({ verdict: "clean" })}\n${commitMarker(REVIEW, "clean")}`, "marker verdict is clean", false],
    ["a fenced copy of the marker", `${message({ marker: `\`\`\`\n${commitMarker(REVIEW, "pass")}\n\`\`\`` })}\n${commitMarker(REVIEW, "pass")}`, "found 2", false],
    ["two markers", message({ notes: [commitMarker(REVIEW, "pass")] }), "found 2", false],
    ["a path outside the range on pass (probe I)", message({ files: [...REVIEW.files, "src/c.ts"] }), "outside the range", false],
    ["prose in the reviewed-files list", message({ files: REVIEW.files }).replace("- src/b.ts", "- src/b.ts\nAll reviewed."), "not a path bullet", true],
  ])("refuses %s", (_name, body, detail, repairable) => {
    const outcome = parseCommitVerdict(body, REVIEW);
    expect(outcome.status).toBe("incomplete");
    expect(outcome).toMatchObject({ body: body.trim(), repairable });
    expect((outcome as { detail: string }).detail).toContain(detail);
  });

  it.each([
    ["a non-blocking note named in the preamble", message({ preface: "One non-blocking note." })],
    ["an identical final marker printed twice", `${message()}\n${commitMarker(REVIEW, "pass")}`],
    ["harmless text before the verdict line", message({ preface: "Here is my review." })],
    ["a sentence that mentions writing the verdict", message({ preface: "Checks are done. Writing the SlopCop verdict now." })],
    ["a ruled-out candidate explained at length", message().replace("## Must-fix findings", `Input checks passed. The one candidate does not meet the must-fix bar. ${"It has a caller. ".repeat(60)}

- The comment at \`src/a.ts:3\` names the caller.
- **Second path (\`src/b.ts:4\`):** the same caller covers it.

## Must-fix findings`)],
    ["review-type summary between verdict and first section", message().replace("## Must-fix findings", "Restraint review: no adversarial categories touched.\n\n## Must-fix findings")],
    ["bold and leading spaces around the verdict line", `\n  **SlopCop commit verdict: pass**  \n\n${message().split("\n").slice(2).join("\n")}`],
  ])("tolerates %s", (_name, body) => {
    expect(parseCommitVerdict(body, REVIEW)).toMatchObject({ status: "pass" });
  });

  it("counts a listed path one directory off for the only changed path it can mean", () => {
    const review = { ...REVIEW, files: ["shared/skills/qa/src/services/browser.ts", "src/a.ts"] };
    const body = message({ files: ["shared/plugins/qa/src/services/browser.ts", "src/a.ts"] })
      .replace(commitMarker(REVIEW, "pass"), commitMarker(review, "pass"));
    expect(parseCommitVerdict(body, review).status).toBe("pass");
  });

  it.each([
    ["a different basename", ["src/a.ts", "src/c.ts"], ["src/a.ts", "src/b.ts"]],
    ["two directories off", ["src/a.ts", "lib/x/b.ts"], ["src/a.ts", "src/y/b.ts"]],
    ["a stray that could mean two changed paths", ["x/a.ts", "z/b.ts"], ["src/b.ts", "lib/b.ts"]],
    ["two strays for one changed path", ["src/a.ts", "x/b.ts", "y/b.ts"], ["src/a.ts", "src/b.ts"]],
  ])("still refuses a mistyped reviewed path with %s", (_name, listed, files) => {
    const review = { ...REVIEW, files };
    const body = message({ files: listed }).replace(commitMarker(REVIEW, "pass"), commitMarker(review, "pass"));
    expect(parseCommitVerdict(body, review)).toMatchObject({ status: "incomplete", detail: expect.stringContaining("did not cover") });
  });

  it("names the changed paths the review did not list and does not trigger format repair", () => {
    expect(parseCommitVerdict(message({ files: ["src/a.ts"] }), REVIEW)).toMatchObject({
      status: "incomplete",
      detail: "the review did not cover 1 of 2 changed paths: src/b.ts",
      repairable: false,
    });
  });

  it("ignores section headings inside code fences", () => {
    const body = message({ notes: ["- `src/a.ts:1` — **Example.** Like this:", "  ```", "## Reviewed files", "  - src/z.ts", "  ```"] });
    expect(parseCommitVerdict(body, REVIEW).status).toBe("pass");
  });

  it("tracks CommonMark fence char and length so nested fences cannot close an outer fence early", () => {
    const fourTickBody = message({
      notes: [
        "- `src/a.ts:1` — **Nested markdown.** Example:",
        "  ````markdown",
        "  ```",
        "  SlopCop commit verdict: findings",
        "  ## Reviewed files",
        "  - src/z.ts",
        "  ```",
        "  ````",
      ],
    });
    expect(parseCommitVerdict(fourTickBody, REVIEW).status).toBe("pass");

    const tildeBody = message({
      notes: [
        "- `src/a.ts:1` — **Tilde fence.** Example:",
        "  ~~~",
        "  ```",
        "  SlopCop commit verdict: findings",
        "  ## Unexpected heading",
        "  ```",
        "  ~~~",
      ],
    });
    expect(parseCommitVerdict(tildeBody, REVIEW).status).toBe("pass");

    const infoStringNotClose = message({
      notes: [
        "- `src/a.ts:1` — **Unclosed fence.** Example:",
        "  ```ts",
        "  const x = 1;",
        "  ```ts",
      ],
    });
    expect(parseCommitVerdict(infoStringNotClose, REVIEW)).toMatchObject({
      status: "incomplete",
      detail: expect.stringContaining("an unclosed code fence"),
      repairable: false,
    });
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
      repairable: false,
    });
    expect(parseCommitVerdict(null, REVIEW)).toMatchObject({ status: "incomplete", body: null, repairable: false });
    expect(parseCommitVerdict("  ", REVIEW)).toMatchObject({ status: "incomplete", body: null, repairable: false });
  });
});

describe("parseCommitVerdict for a follow-up", () => {
  const TREE = "d".repeat(40);
  const FOLLOW = { ...REVIEW, id: "commit_2", priorReviewId: "commit_1", interdiffTree: TREE, files: ["src/a.ts"], mode: "follow-up" as const };
  const EARLIER = [
    { id: "commit_1.F1", severity: "must-fix" as const, state: "open" as const, path: "src/a.ts:9", title: "Charge once", text: "x", raisedIn: "commit_1" },
    { id: "commit_0.F2", severity: "must-fix" as const, state: "open" as const, path: "src/b.ts", title: "Owner", text: "y", raisedIn: "commit_0" },
  ];
  function followUp(verdict: string, earlier: string[], mustFix: string[] = ["None."], addEvidence = true) {
    const rows = addEvidence ? earlier.map((line, index) => {
      if (!/ — resolved(?: — |: )/.test(line)) return line;
      if (line.endsWith(" —")) return line;
      return `${line} \`${FOLLOW.headSha}:src/a.ts:${index + 1}\``;
    }) : earlier;
    return [
      `SlopCop commit verdict: ${verdict}`, "", "## Earlier findings", "", ...rows, "",
      "## Must-fix findings", "", ...mustFix, "", "## Reviewed files", "", "- src/a.ts", "",
      commitMarker(FOLLOW, verdict),
    ].join("\n");
  }

  it("passes when every earlier finding is resolved, keeping their IDs", () => {
    const body = followUp("pass", ["- commit_1.F1 — resolved — charges once now", "- `commit_0.F2` — resolved: checks the owner"]);
    expect(parseCommitVerdict(body, FOLLOW, EARLIER)).toEqual({ status: "pass", body, findings: [
      { ...EARLIER[0], state: "resolved" }, { ...EARLIER[1], state: "resolved" },
    ] });
  });

  it("keeps an open earlier finding under its original ID and numbers new ones under this run", () => {
    const body = followUp("findings", ["- commit_1.F1 — open — still charges twice", "- commit_0.F2 — resolved — fixed"],
      ["- `src/a.ts:20` — **Null check.** The fix dereferences null."]);
    const outcome = parseCommitVerdict(body, FOLLOW, EARLIER);
    expect(outcome.status).toBe("findings");
    expect((outcome as { findings: { id: string; state: string }[] }).findings.map(({ id, state }) => [id, state])).toEqual([
      ["commit_1.F1", "open"], ["commit_0.F2", "resolved"], ["commit_2.F1", "open"],
    ]);
  });

  it.each([
    ["an earlier finding left out", followUp("pass", ["- commit_1.F1 — resolved — ok"]), "not settled: commit_0.F2"],
    ["an earlier finding listed twice", followUp("pass", ["- commit_1.F1 — resolved — a", "- commit_1.F1 — resolved — b", "- commit_0.F2 — resolved — c"]), "listed twice"],
    ["an unknown finding ID", followUp("pass", ["- commit_9.F1 — resolved — a", "- commit_1.F1 — resolved — b", "- commit_0.F2 — resolved — c"]), "unknown finding commit_9.F1"],
    ["an earlier finding without a state", followUp("pass", ["- commit_1.F1 — fixed", "- commit_0.F2 — resolved — fixed"]), "not marked resolved or open"],
    ["a pass with an earlier finding still open", followUp("pass", ["- commit_1.F1 — open — no", "- commit_0.F2 — resolved — fixed"]), "pass verdict with 1 open"],
    ["a state with no reason", followUp("pass", ["- commit_1.F1 — resolved", "- commit_0.F2 — resolved — b"]), "not marked resolved or open: commit_1.F1 — resolved"],
    ["a questioned state", followUp("pass", ["- commit_1.F1 — resolved? No; I did not check.", "- commit_0.F2 — resolved — b"]), "not marked resolved or open: commit_1.F1 — resolved?"],
    ["a state word run on", followUp("pass", ["- commit_1.F1 — resolvedish — b", "- commit_0.F2 — resolved — b"]), "not marked resolved or open"],
    ["a missing earlier-findings section", followUp("pass", []).replace("## Earlier findings\n", ""), "earlier-findings section is missing"],
    ["another replay tree", followUp("pass", ["- commit_1.F1 — resolved — a", "- commit_0.F2 — resolved — b"]).replace(`tree=${TREE}`, `tree=${"e".repeat(40)}`), "names tree"],
    ["another prior review", followUp("pass", ["- commit_1.F1 — resolved — a", "- commit_0.F2 — resolved — b"]).replace("prior=commit_1", "prior=commit_8"), "names prior commit_8"],
  ])("refuses %s", (_name, body, detail) => {
    const outcome = parseCommitVerdict(body, FOLLOW, EARLIER);
    expect(outcome.status).toBe("incomplete");
    expect((outcome as { detail: string }).detail).toContain(detail);
  });

  it("accepts a reason continued on the next line", () => {
    const body = followUp("pass", ["- commit_1.F1 — resolved —", `  charges once now at \`${FOLLOW.headSha}:src/a.ts:1\`.`, "- commit_0.F2 — resolved: fixed"]);
    expect(parseCommitVerdict(body, FOLLOW, EARLIER).status).toBe("pass");
  });

  it("accepts a resolved finding that cites a new-head line span", () => {
    const body = followUp("pass", [
      `- commit_1.F1 — resolved — \`${FOLLOW.headSha}:src/a.ts:121-126\` sets isDone from the last page.`,
      `- commit_0.F2 — resolved — \`${FOLLOW.headSha}:src/b.ts:4\` checks the owner.`,
    ], ["None."], false);
    expect(parseCommitVerdict(body, FOLLOW, EARLIER).status).toBe("pass");
  });

  it("accepts a resolved finding that names the new head and cites a path line separately", () => {
    const body = followUp("pass", [
      `- commit_1.F1 — resolved — \`src/a.ts:17\` now returns row numbers. The words are gone from \`${FOLLOW.headSha}:src/a.ts\`.`,
      `- commit_0.F2 — resolved — \`${FOLLOW.headSha}:src/b.ts:2\` checks the owner.`,
    ], ["None."], false);
    expect(parseCommitVerdict(body, FOLLOW, EARLIER).status).toBe("pass");
  });

  it.each([
    ["in backticks", (id: string) => `\`${id}:src/a.ts:17\``],
    ["without backticks", (id: string) => `(${id}:src/a.ts:17, 21)`],
    ["apart from its path line", (id: string) => `\`src/a.ts:17\` at ${id}`],
  ])("accepts a short new-head ID %s and refuses another commit's", (_name, cite) => {
    const head = "0123456789".repeat(4);
    const review = { ...FOLLOW, headSha: head };
    const outcome = (id: string) => parseCommitVerdict(
      followUp("pass", [`- commit_1.F1 — resolved — ${cite(id)} charges once.`], ["None."], false)
        .replace(commitMarker(FOLLOW, "pass"), commitMarker(review, "pass")),
      review, [EARLIER[0]!],
    ).status;
    expect(outcome(head.slice(0, 9))).toBe("pass");
    expect(outcome(head)).toBe("pass");
    expect(outcome("012345678f")).toBe("incomplete");
    expect(outcome(head.slice(0, 6))).toBe("incomplete");
  });

  it("still refuses a resolved finding that cites a path line without the new head", () => {
    const body = followUp("pass", [
      "- commit_1.F1 — resolved — `src/a.ts:17` now returns row numbers.",
      `- commit_0.F2 — resolved — \`${FOLLOW.headSha}:src/b.ts:2\` checks the owner.`,
    ], ["None."], false);
    expect(parseCommitVerdict(body, FOLLOW, EARLIER)).toMatchObject({
      status: "incomplete",
      detail: expect.stringContaining("commit_1.F1 has no new-head line citation"),
    });
  });

  it("does not close from an author claim without a pinned-head citation", () => {
    const body = followUp("pass", [
      "- commit_1.F1 — resolved — Author says it is fixed.",
      "- commit_0.F2 — open — Still open.",
    ], ["None."], false);
    expect(parseCommitVerdict(body, FOLLOW, EARLIER)).toMatchObject({
      status: "incomplete", detail: expect.stringContaining("has no new-head line citation"), repairable: false,
    });
  });

  it("accepts a resolved finding without a head line when the range deleted its file", async () => {
    const body = followUp("pass", [
      "- commit_1.F1 — resolved — the fix deleted src/a.ts.",
      `- commit_0.F2 — resolved — \`${FOLLOW.headSha}:src/b.ts:2\` checks the owner.`,
    ], ["None."], false);
    const asked: string[] = [];
    const stateAt = async (sha: string, path: string) => { asked.push(`${sha}:${path}`); return "absent" as const; };
    const deleted = await findingsInDeletedFiles(stateAt, FOLLOW, EARLIER, () => null);
    expect(asked).toEqual([`${HEAD}:src/a.ts`]);
    expect(parseCommitVerdict(body, FOLLOW, EARLIER, deleted).status).toBe("pass");
    for (const state of ["present", "unreadable"] as const) {
      expect(parseCommitVerdict(body, FOLLOW, EARLIER, await findingsInDeletedFiles(async () => state, FOLLOW, EARLIER, () => null))).toMatchObject({
        status: "incomplete", detail: expect.stringContaining("commit_1.F1 has no new-head line citation"),
      });
    }
  });

  it("does not excuse a finding whose deleted file is outside the reviewed range", async () => {
    const body = followUp("pass", [
      `- commit_1.F1 — resolved — \`${FOLLOW.headSha}:src/a.ts:3\` charges once.`,
      "- commit_0.F2 — resolved — src/b.ts is gone.",
    ], ["None."], false);
    const deleted = await findingsInDeletedFiles(async () => "absent", FOLLOW, EARLIER, () => ({ headSha: BASE, files: ["src/b.ts"] }));
    expect([...deleted]).toEqual(["commit_1.F1"]);
    expect(parseCommitVerdict(body, FOLLOW, EARLIER, deleted)).toMatchObject({
      status: "incomplete", detail: expect.stringContaining("commit_0.F2 has no new-head line citation"),
    });
  });

  it.each([
    ["was removed after the review that raised it", "present", "absent", ["src/b.ts"], "pass"],
    ["was already absent when reviewed", "absent", "absent", ["src/b.ts"], "incomplete"],
    ["cannot be read at the raising review", "unreadable", "absent", ["src/b.ts"], "incomplete"],
    ["cannot be read at the head", "present", "unreadable", ["src/b.ts"], "incomplete"],
    ["is still at the head", "present", "present", ["src/b.ts"], "incomplete"],
    ["was not covered by the raising review", "present", "absent", ["src/a.ts"], "incomplete"],
  ] as const)("a full review settles an uncited finding only when its branch-only file is gone: it %s", async (_name, then, now, files, status) => {
    const raisedHead = "f".repeat(40);
    const full = { ...FOLLOW, mode: "full" as const };
    const body = followUp("pass", [
      `- commit_1.F1 — resolved — \`${HEAD}:src/a.ts:3\` charges once.`,
      "- commit_0.F2 — resolved — src/b.ts is gone.",
    ], ["None."], false);
    const deleted = await findingsInDeletedFiles(
      async (sha, path) => path !== "src/b.ts" ? "present" : sha === raisedHead ? then : now,
      full, EARLIER, id => id === "commit_0" ? { headSha: raisedHead, files: [...files] } : null,
    );
    expect(parseCommitVerdict(body, full, EARLIER, deleted).status).toBe(status);
  });

  it("reads an earlier ID whose commit_ prefix is misspelled when its run token and number match one finding", () => {
    const earlier = [
      { ...EARLIER[0]!, id: "commit_cxacirw3mxm04kva.F1" },
      { ...EARLIER[1]!, id: "commit_cxacirw3mxm04kva.F2" },
    ];
    const body = followUp("pass", ["- commn_cxacirw3mxm04kva.F1 — resolved — a", "- commit_cxacirw3mxm04kva.F2 — resolved — b"]);
    expect(parseCommitVerdict(body, FOLLOW, earlier)).toMatchObject({ status: "pass", findings: [
      { id: "commit_cxacirw3mxm04kva.F1", state: "resolved" }, { id: "commit_cxacirw3mxm04kva.F2", state: "resolved" },
    ] });
    const wrongToken = followUp("pass", ["- commit_cxacirw3mxm04kvb.F1 — resolved — a", "- commit_cxacirw3mxm04kva.F2 — resolved — b"]);
    expect(parseCommitVerdict(wrongToken, FOLLOW, earlier)).toMatchObject({
      status: "incomplete", detail: expect.stringContaining("unknown finding commit_cxacirw3mxm04kvb.F1"),
    });
  });

  it("accepts None. when there were no earlier must-fix findings", () => {
    expect(parseCommitVerdict(followUp("pass", ["None."]), FOLLOW, []).status).toBe("pass");
  });
});

describe("verifyCommitBranch", () => {
  function github(ref?: unknown) {
    const calls: string[] = [];
    const request = async (_method: string, endpoint: string) => {
      calls.push(endpoint);
      return ref ?? { ref: "refs/heads/land-review/x-1", object: { sha: HEAD, type: "commit" } };
    };
    return { calls, request: request as never };
  }
  const target = { repo: "acme/widgets", headSha: HEAD, branch: "land-review/x-1" };

  it("accepts a branch whose tip is head, with one read", async () => {
    const { calls, request } = github();
    await expect(verifyCommitBranch(request, target)).resolves.toBeUndefined();
    expect(calls).toEqual(["repos/acme/widgets/git/ref/heads/land-review/x-1"]);
  });

  it.each([
    ["a branch at another commit", { ref: "refs/heads/land-review/x-1", object: { sha: "c".repeat(40), type: "commit" } }, "not head"],
    ["a prefix match from GitHub's ref lookup", { ref: "refs/heads/land-review/x-10", object: { sha: HEAD, type: "commit" } }, "was not found"],
    ["a ref to a tag object", { ref: "refs/heads/land-review/x-1", object: { sha: HEAD, type: "tag" } }, "was not found"],
    ["GitHub's list answer for an ambiguous ref", [{ ref: "refs/heads/land-review/x-1", object: { sha: HEAD, type: "commit" } }], "was not found"],
  ])("refuses %s", async (_name, ref, detail) => {
    await expect(verifyCommitBranch(github(ref).request, target)).rejects.toThrow(detail);
  });

  it.each(["refs/heads/x", "origin/x", " "])("refuses %j in place of a branch name", async branch => {
    const { calls, request } = github();
    await expect(verifyCommitBranch(request, { ...target, branch })).rejects.toThrow("--branch");
    expect(calls).toEqual([]);
  });
});

describe("buildCommitPrompt", () => {
  it("keeps the rule prompt verbatim and binds the result to run, head and base", () => {
    const review = { ...REVIEW, repo: "acme/widgets", branch: "land-review/x-1", mode: "full" } as CommitReview;
    const prompt = buildCommitPrompt({ name: "pr-review", prompt: "  Flag money bugs.\n" } as Rule, review, null, "slopcop-commit_1.patch");
    expect(prompt).toContain("\nFlag money bugs.\n");
    expect(prompt).toContain(commitMarker(review, "pass"));
    expect(prompt).toContain(`git -c core.quotePath=false diff --name-only --no-renames --no-ext-diff --no-textconv --ignore-submodules=none ${BASE} ${HEAD}\` must print exactly 2 paths`);
    expect(prompt).toContain("`git for-each-ref refs/replace/` must produce no output");
    expect(prompt).toContain(`git --no-replace-objects -c merge.conflictStyle=merge -c merge.renames=true -c merge.directoryRenames=conflict show ${HEAD}:PATH`);
    expect(prompt).toContain("The attached `slopcop-commit_1.patch` must be readable");
    expect(prompt).not.toContain("gh api repos/");
  });

  it("sends the reviewer to Git when the patch was too large to attach", () => {
    const review = { ...REVIEW, repo: "acme/widgets", branch: "land-review/x-1", mode: "full" } as CommitReview;
    const prompt = buildCommitPrompt({ name: "pr-review", prompt: "Flag money bugs." } as Rule, review, null, null);
    expect(prompt).toContain(`diff --binary --no-renames --no-ext-diff --no-textconv --ignore-submodules=none ${BASE} ${HEAD} --`);
    expect(prompt).toContain("`git --no-replace-objects ");
    expect(prompt).not.toContain("attached");
  });

  it("explains conflict-scoped follow-ups and builds concise format repair prompts", () => {
    const TREE = "d".repeat(40);
    const prior = {
      ...REVIEW, id: "commit_0", repo: "acme/widgets", branch: "b", mode: "full", status: "findings", verdict: "findings",
      findings: [
        { id: "commit_0.F1", severity: "must-fix", state: "open", path: "src/a.ts", title: "A", text: "Fix A", raisedIn: "commit_0" },
        { id: "commit_0.F2", severity: "must-fix", state: "open", path: "src/b.ts", title: "B", text: "Fix B", raisedIn: "commit_0" },
      ],
    } as unknown as CommitReview;
    const review = {
      ...REVIEW, repo: "acme/widgets", branch: "b", mode: "follow-up", priorReviewId: "commit_0",
      interdiffTree: TREE, files: ["src/a.ts", "src/b.ts"],
    } as CommitReview;
    const prompt = buildCommitPrompt(
      { name: "pr-review", prompt: "Flag bugs." } as Rule,
      review,
      prior,
      "slopcop-commit_1.patch",
      { conflictedFiles: ["src/a.ts"], revertedConflictedFiles: ["src/a.ts"] },
    );
    expect(prompt).toContain("conflict-scoped incremental");
    expect(prompt).toContain("merge-tree --write-tree --name-only --no-messages");
    expect(prompt).toContain("must exit 1 (expected conflict)");
    expect(prompt).toContain("Conflicted reverted to");
    const repair = buildFormatRepairPrompt(
      { ...review, startedAt: 1_700_000_000_000 },
      prior,
      "unreadable verdict: notes",
      "findings",
      1_700_000_000_000 + 4 * 60_000,
    );
    expect(repair).toContain("(elapsed 4m; format repair retry 1 of 1): unreadable verdict: notes");
    expect(repair).toContain("list only the exact paths you already reviewed");
    expect(repair).toContain("- commit_0.F1 — resolved|open");
    expect(repair).toContain("- commit_0.F2 — resolved|open");
    expect(repair).toContain("Preserve your `findings` verdict");
    expect(repair).not.toContain("- src/a.ts");
    expect(repair).toContain(commitMarker(review, "findings"));
  });
});

describe("closed earlier findings and follow-up rules", () => {
  const TREE = "d".repeat(40);
  const rule = { name: "pr-review", prompt: "Flag bugs." } as Rule;
  const finding = (id: string, title: string, state: "open" | "resolved", path = "src/a.ts:3", severity: "must-fix" | "note" = "must-fix") => ({
    id, severity, state, path, title, text: `\`${path}\` — **${title}.** Fix it.`, raisedIn: id.split(".")[0]!,
  });
  const policy = commitPolicy({ prompt: "p", request: null });
  function storeWith(rows: { id: string; startedAt: number; status?: string; key?: string; policy?: string; findings: ReturnType<typeof finding>[] }[]) {
    const db = new Database(":memory:");
    for (const sql of MIGRATIONS) db.exec(sql);
    const store = createCommitReviewStore(db as never);
    for (const row of rows) {
      store.insert({
        id: row.id, ruleId: "rule_1", ruleName: "pr-review", repo: "acme/widgets", changeKey: row.key ?? "branch-a",
        policy: row.policy ?? policy, patchId: null, headSha: HEAD, baseSha: BASE, branch: "branch-a", mode: "full",
        priorReviewId: null, interdiffTree: null, scopeNote: null, files: ["src/a.ts"], diffDelivery: "attached",
        status: (row.status ?? "findings") as never, verdict: null, findings: row.findings as never, body: null, detail: null,
        threadId: null, provider: null, model: null, modelSource: null, repairAttempted: false, repairMinVerdict: null,
        repairRequestedAt: null, startedAt: row.startedAt, finishedAt: row.startedAt,
      } as CommitReview);
    }
    return store;
  }

  it("lists resolved must-fix findings across a change's chain, minus open, other-key, other-policy and running rows", () => {
    const store = storeWith([
      { id: "c1", startedAt: 1, findings: [finding("c1.F1", "Charge once", "open"), finding("c1.F2", "Check owner", "open", "src/b.ts:9"), finding("c1.N1", "Name it", "open", "src/a.ts:1", "note")] },
      { id: "c2", startedAt: 2, findings: [finding("c1.F1", "Charge once", "resolved"), finding("c1.F2", "Check owner", "open", "src/b.ts:9")] },
      { id: "c3", startedAt: 3, status: "running", findings: [finding("c9.F1", "Running only", "resolved")] },
      { id: "c4", startedAt: 4, key: "other", findings: [finding("c4.F1", "Other change", "resolved")] },
      { id: "c5", startedAt: 5, policy: "other-policy", findings: [finding("c5.F1", "Other policy", "resolved")] },
    ]);
    const closed = store.listClosedMustFix("rule_1", "branch-a", policy, [finding("c1.F2", "Check owner", "open", "src/b.ts:9")] as never);
    expect(closed.map(item => item.id)).toEqual(["c1.F1"]);
  });

  it("drops a closed finding that a later round reopened or that is open again under the same path and title", () => {
    const store = storeWith([
      { id: "c1", startedAt: 1, findings: [finding("c1.F1", "Charge once", "open"), finding("c1.F2", "Check owner", "open", "src/b.ts:9")] },
      { id: "c2", startedAt: 2, findings: [finding("c1.F1", "Charge once", "resolved"), finding("c1.F2", "Check owner", "resolved", "src/b.ts:9")] },
      { id: "c3", startedAt: 3, findings: [finding("c1.F1", "Charge once", "open")] },
    ]);
    expect(store.listClosedMustFix("rule_1", "branch-a", policy).map(item => item.id)).toEqual(["c1.F2"]);
    const reraised = [finding("c3.F1", "Check owner.", "open", "src/b.ts:40")] as never;
    expect(store.listClosedMustFix("rule_1", "branch-a", policy, reraised)).toEqual([]);
  });

  it("deduplicates by path and title and caps the list at 40", () => {
    const many = Array.from({ length: 45 }, (_, index) => finding(`c1.F${index}`, `Defect ${index}`, "resolved", `src/f${index}.ts:1`));
    const duplicate = finding("c2.F1", "Defect 0", "resolved", "src/f0.ts:77");
    const store = storeWith([{ id: "c1", startedAt: 1, findings: many }, { id: "c2", startedAt: 2, findings: [duplicate] }]);
    const closed = store.listClosedMustFix("rule_1", "branch-a", policy);
    expect(closed).toHaveLength(40);
    expect(new Set(closed.map(item => item.title)).size).toBe(40);
  });

  it("keeps the newest 40 closed findings when more accumulate", () => {
    const many = Array.from({ length: 45 }, (_, index) => finding(`c1.F${index}`, `Defect ${index}`, "resolved", `src/f${index}.ts:1`));
    const closed = storeWith([{ id: "c1", startedAt: 1, findings: many }]).listClosedMustFix("rule_1", "branch-a", policy);
    expect(closed.map(item => item.id)).toEqual(many.slice(5).map(item => item.id));
  });

  it("bounds each closed finding's text in every prompt that lists it and gives the finder the same block", () => {
    const long = { ...finding("commit_0.F1", "Charge once", "resolved"), text: "y".repeat(500) } as never;
    const prompt = buildCommitPrompt(rule, followUp, prior, null, { closedEarlier: [long] });
    expect(prompt).toContain(`"text":"${"y".repeat(240)}"`);
    expect(prompt).not.toContain("y".repeat(241));
    const review = { ...REVIEW, repo: "acme/widgets", branch: "b", mode: "full", priorReviewId: "commit_0" } as CommitReview;
    const finder = buildCommitFinderPrompt(rule, review, prior, null, null, [long]);
    expect(finder).toContain("## CLOSED EARLIER FINDINGS (DO NOT REOPEN)");
    expect(finder).toContain(`"id":"commit_0.F1"`);
    expect(finder).toContain("Never reopen");
    expect(finder).not.toContain("y".repeat(241));
    expect(finder).toContain('{"candidates":[]}');
    for (const absent of [buildCommitFinderPrompt(rule, review, prior, null, null), buildCommitFinderPrompt(rule, review, prior, null, null, [])]) {
      expect(absent).not.toContain("CLOSED EARLIER FINDINGS");
    }
  });

  const prior = {
    ...REVIEW, id: "commit_0", repo: "acme/widgets", branch: "b", mode: "full", status: "findings", verdict: "findings",
    findings: [finding("commit_0.F2", "Check owner", "open", "src/b.ts:9")],
  } as unknown as CommitReview;
  const followUp = { ...REVIEW, repo: "acme/widgets", branch: "b", mode: "follow-up", priorReviewId: "commit_0", interdiffTree: TREE } as CommitReview;
  const full = { ...REVIEW, repo: "acme/widgets", branch: "b", mode: "full", priorReviewId: "commit_0" } as CommitReview;
  const closedEarlier = [finding("commit_0.F1", "Charge once", "resolved")] as never;

  it("tells a follow-up to review only the delta, skip closed findings, comment once per pattern and ignore nits", () => {
    const prompt = buildCommitPrompt(rule, followUp, prior, "slopcop-commit_1.patch", { closedEarlier });
    expect(prompt).toContain("## CLOSED EARLIER FINDINGS (DO NOT REOPEN)");
    expect(prompt).toContain('"id":"commit_0.F1"');
    expect(prompt).toContain("Never reopen");
    expect(prompt).toContain("## FOLLOW-UP RULES");
    expect(prompt).toContain("Review only the new delta");
    expect(prompt).toContain("Comment once per pattern");
    expect(prompt).toContain("Ignore nits and non-blocking pre-existing code");
    expect(prompt).toContain("Write no `## Notes` section");
    expect(prompt).not.toContain("    ## Notes");
    expect(prompt).toContain("Pre-existing (money|access|deletion|privacy)");
    expect(prompt).toContain("- commit_0.F2 — ");
  });

  it("omits closed findings when none exist, and the follow-up rules on a full review", () => {
    const noneClosed = buildCommitPrompt(rule, followUp, prior, null, { closedEarlier: [] });
    expect(noneClosed).not.toContain("CLOSED EARLIER FINDINGS");
    expect(noneClosed).toContain("## FOLLOW-UP RULES");
    const fullPrompt = buildCommitPrompt(rule, full, prior, null, { closedEarlier });
    expect(fullPrompt).toContain("## CLOSED EARLIER FINDINGS (DO NOT REOPEN)");
    expect(fullPrompt).not.toContain("## FOLLOW-UP RULES");
    expect(fullPrompt).toContain("    ## Notes");
    expect(fullPrompt).toContain("`## Notes` is optional");
    const first = buildCommitPrompt(rule, { ...REVIEW, repo: "acme/widgets", branch: "b", mode: "full" } as CommitReview, null, null);
    expect(first).not.toContain("CLOSED EARLIER FINDINGS");
    expect(first).not.toContain("FOLLOW-UP RULES");
  });

  it("asks the Stage 1 finder to consolidate repeated defect patterns into one candidate", () => {
    const finder = buildCommitFinderPrompt(rule, { ...REVIEW, repo: "acme/widgets", branch: "b", mode: "full" } as CommitReview, null, null, null);
    expect(finder).toContain("same defect pattern as one candidate that cites the other affected locations");
    expect(finder).toContain('{"candidates":[]}');
  });
});

describe("commitReviewStore extensions", () => {
  it("claims repair once, finds exact SHA verdicts across change keys, and counts active policy priors", () => {
    const db = new Database(":memory:");
    for (const sql of MIGRATIONS) db.exec(sql);
    const store = createCommitReviewStore(db as never);
    const policy = commitPolicy({ prompt: "p", request: null });
    const now = Date.now();
    store.insert({
      id: "commit_exact", ruleId: "rule_1", ruleName: "pr-review", repo: "acme/widgets",
      changeKey: "branch-a", policy, patchId: null, headSha: HEAD, baseSha: BASE, branch: "branch-a",
      mode: "full", priorReviewId: null, interdiffTree: null, scopeNote: null, files: ["src/a.ts"],
      diffDelivery: "attached", status: "running", verdict: null, findings: [], body: null, detail: null,
      threadId: "thr_1", provider: "codex", model: "gpt-test", modelSource: "requested",
      repairAttempted: false, repairMinVerdict: null, repairRequestedAt: null, startedAt: now, finishedAt: null,
    });
    expect(store.claimRepair("commit_exact", "findings", "hash1", 12345)).toBe(true);
    expect(store.claimRepair("commit_exact", "findings", "hash2", 99999)).toBe(false);
    expect(store.get("commit_exact")).toMatchObject({ repairAttempted: true, repairMinVerdict: "findings", repairRequestedAt: 12345, repairSourceHash: "hash1" });
    expect(store.findExactVerdict("rule_1", "acme/widgets", policy, BASE, HEAD)).toBeNull();
    store.finish("commit_exact", { status: "pass", body: "ok", findings: [] }, { provider: "codex", model: "gpt-test", modelSource: "requested" });
    expect(store.claimRepair("commit_exact")).toBe(false);
    expect(store.findExactVerdict("rule_1", "acme/widgets", policy, BASE, HEAD)?.id).toBe("commit_exact");
    expect(store.findExactVerdict("rule_1", "acme/other", policy, BASE, HEAD)).toBeNull();
    expect(store.countActivePolicyPriors("rule_1", policy)).toEqual({ changeKeys: 1, reviews: 1 });
  });

  it("keeps commitPolicy identical for single and distinct for finder-verifier", () => {
    const legacy = commitPolicy({ prompt: "Flag bugs.", request: null });
    const explicitSingle = commitPolicy({ prompt: "Flag bugs.", request: null, pipeline: "single" });
    const finderVerifier = commitPolicy({ prompt: "Flag bugs.", request: null, pipeline: "finder-verifier" });
    expect(explicitSingle).toBe(legacy);
    expect(finderVerifier).not.toBe(legacy);
  });

  it("persists stage and finderCandidates and atomically advances finder -> verifier once", () => {
    const db = new Database(":memory:");
    for (const sql of MIGRATIONS) db.exec(sql);
    const store = createCommitReviewStore(db as never);
    const policy = commitPolicy({ prompt: "p", request: null, pipeline: "finder-verifier" });
    const startedAt = 1_700_000_000_000;
    const stageStartedAt = 1_700_000_200_000;
    store.insert({
      id: "commit_fv", ruleId: "rule_1", ruleName: "pr-review", repo: "acme/widgets",
      changeKey: "branch-fv", policy, patchId: null, headSha: HEAD, baseSha: BASE, branch: "branch-fv",
      mode: "full", priorReviewId: null, interdiffTree: null, scopeNote: null, files: ["src/a.ts"],
      diffDelivery: "attached", status: "running", verdict: null, findings: [], body: null, detail: null,
      threadId: "thr_finder", provider: "codex", model: "gpt-test", modelSource: "requested",
      repairAttempted: false, repairMinVerdict: null, repairRequestedAt: null,
      stage: "finder", finderCandidates: null, stageStartedAt: null, startedAt, finishedAt: null,
    });
    expect(store.get("commit_fv")).toMatchObject({ stage: "finder", finderCandidates: null, threadId: "thr_finder", stageStartedAt: null });
    const candidates = [{ file: "src/a.ts", line: 10, title: "Double charge", mechanism: "Retry loops without idempotency", quote: "charge()" }];
    expect(store.advanceToVerifier("commit_fv", candidates, null, stageStartedAt)).toBe(true);
    expect(store.advanceToVerifier("commit_fv", candidates, null, stageStartedAt + 1)).toBe(false);
    expect(store.get("commit_fv")).toMatchObject({ stage: "verifier", finderCandidates: candidates, threadId: null, startedAt, stageStartedAt });
  });
});

describe("finder-verifier helpers", () => {
  it("parses valid finder JSON and fails closed on malformed or incomplete output", () => {
    expect(parseFinderCandidates('{"candidates":[]}')).toEqual({ ok: true, candidates: [] });
    expect(parseFinderCandidates('```json\n{"candidates":[{"file":"src/a.ts","line":12,"title":"Leak","mechanism":"Never closed","quote":"open()"}]}\n```')).toEqual({
      ok: true,
      candidates: [{ file: "src/a.ts", line: 12, title: "Leak", mechanism: "Never closed", quote: "open()" }],
    });
    expect(parseFinderCandidates('{"candidates":[{"file":"src/a.ts","line":null,"title":"Missing guard","mechanism":"Unchecked","quote":"x"}]}')).toEqual({
      ok: true,
      candidates: [{ file: "src/a.ts", line: null, title: "Missing guard", mechanism: "Unchecked", quote: "x" }],
    });
    expect(parseFinderCandidates("")).toMatchObject({ ok: false });
    expect(parseFinderCandidates("Review incomplete: HEAD mismatch")).toMatchObject({ ok: false, detail: expect.stringContaining("HEAD mismatch") });
    expect(parseFinderCandidates("Sure! Here is the JSON:\n{\"candidates\":[]}")).toMatchObject({ ok: false });
    expect(parseFinderCandidates("{}")).toMatchObject({ ok: false });
    expect(parseFinderCandidates('{"candidates":[{"file":"src/a.ts"}]}')).toMatchObject({ ok: false });
    expect(parseFinderCandidates("[]")).toMatchObject({ ok: false });
  });

  it("builds Stage 1 finder, Stage 2 verifier, and zero-candidate pass bodies", () => {
    const review = {
      ...REVIEW, repo: "acme/widgets", branch: "b", mode: "full", stage: "finder", finderCandidates: null,
    } as CommitReview;
    const rule = { name: "pr-review", prompt: "Flag money bugs." } as Rule;
    const finderPrompt = buildCommitFinderPrompt(rule, review, null, "slopcop-commit_1.patch", "slopcop-commit_1-prepack.md");
    expect(finderPrompt).toContain("Stage 1 Finder");
    expect(finderPrompt).toContain("slopcop-commit_1.patch");
    expect(finderPrompt).toContain("slopcop-commit_1-prepack.md");
    expect(finderPrompt).toContain("The rule's posting instructions, shadow/live mode, and markdown verdict format do not apply to Stage 1; output ONLY the JSON result contract below.");
    expect(finderPrompt).toContain('{"candidates":[]}');

    const finderRepair = buildFinderFormatRepairPrompt("unreadable finder output: invalid JSON");
    expect(finderRepair).toContain("ONLY a single raw JSON object");
    expect(finderRepair).toContain('{"candidates":[]}');

    const verifierPrompt = buildCommitVerifierPrompt(rule, review, null, [
      { file: "src/a.ts", line: 4, title: "Double charge", mechanism: "Retry lacks key", quote: "charge()" },
    ]);
    expect(verifierPrompt).toContain("Stage 2 Verifier");
    expect(verifierPrompt).toContain("Do NOT re-scan the full diff");
    expect(verifierPrompt).toContain("Double charge");
    expect(verifierPrompt).not.toContain("slopcop-commit_1.patch");

    const passBody = buildZeroCandidatePassBody(REVIEW);
    expect(passBody).toContain("SlopCop commit verdict: pass");
    expect(passBody).toContain("## Must-fix findings\n\nNone.");
    expect(passBody).toContain("- src/a.ts");
    expect(passBody).toContain("- src/b.ts");
    expect(passBody).toContain("<!-- slopcop-pipeline: finder-verifier stage2=skipped candidates=0 -->");
    expect(passBody.endsWith(commitMarker(REVIEW, "pass"))).toBe(true);
  });
});
