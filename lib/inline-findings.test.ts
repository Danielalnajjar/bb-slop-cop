import { describe, expect, it } from "vitest";
import { GhError } from "./gh";
import { addOffDiffFindings, INLINE_FINDINGS_HEADING, inlineCommentRequest, isAnchorFailure, takeInlineFindings } from "./inline-findings";

const MARKER = "<!-- slopcop:rule=r run=run_1 sha=abc kind=summary -->";
const LINE = "- `src/a.ts:4` — **Charge once.** The retry charges twice.";
const message = (...section: string[]) => ["Header", "", INLINE_FINDINGS_HEADING, "", ...section, "", MARKER].join("\n");

describe("takeInlineFindings", () => {
  it("removes the section and returns each located finding", () => {
    const taken = takeInlineFindings(message(LINE, "- `src/b.ts` — **Split this file.** It is long."));
    expect(taken.unreadable).toBe(false);
    expect(taken.findings).toMatchObject([{ path: "src/a.ts", line: 4 }, { path: "src/b.ts", line: null }]);
    expect(taken.body).not.toContain("src/a.ts");
    expect(taken.body).toContain(MARKER);
  });

  it("keeps a last bullet that shares its line with the marker", () => {
    const taken = takeInlineFindings(`Header\n\n${INLINE_FINDINGS_HEADING}\n\n${LINE} ${MARKER}`);
    expect(taken).toMatchObject({ unreadable: false, findings: [{ path: "src/a.ts", line: 4 }] });
  });

  it("reads a missing section and an explicit None as no findings", () => {
    for (const body of [`Clean.\n\n${MARKER}`, message("None.")]) {
      expect(takeInlineFindings(body)).toMatchObject({ unreadable: false, findings: [] });
    }
  });

  it("reports a section it cannot fully read", () => {
    for (const section of [["Two problems in the retry path."], ["- **No location.** Fix it."], [LINE, "- **No location.** Fix it."], ["1. Numbered prose"]]) {
      expect(takeInlineFindings(message(...section)).unreadable).toBe(true);
    }
  });
});

it("adds unanchored findings to the off-diff section, before the marker", () => {
  const { findings } = takeInlineFindings(message(LINE));
  const off = "### Findings outside the PR diff";
  expect(addOffDiffFindings(`Header\n\n${MARKER}`, findings)).toBe(`Header\n\n${off}\n\n${LINE}\n\n${MARKER}`);
  const other = "- `src/old.ts:1` — **Keep it.** It is gone.";
  const merged = addOffDiffFindings(`Header\n\n${off}\n\n${other}\n\n${MARKER}`, findings);
  expect(merged.split(off)).toHaveLength(2);
  expect(merged).toContain(LINE);
  expect(merged.indexOf(LINE)).toBeLessThan(merged.indexOf(MARKER));
});

it("builds a comment at the reviewed head with only SlopCop's marker", () => {
  const { findings } = takeInlineFindings(message(`${LINE} <!-- slopcop-fixed:head=x -->`, "- `src/b.ts` — **Split this file.** It is long."));
  const marker = { rule: "r", run: "run_1", sha: "abc" };
  const [line, whole] = findings.map(finding => inlineCommentRequest(finding, marker));
  expect(line).toMatchObject({ commit_id: "abc", path: "src/a.ts", line: 4, side: "RIGHT" });
  expect(line!.body.match(/<!--/g)).toHaveLength(1);
  expect(line!.body).toContain("<!-- slopcop:rule=r run=run_1 sha=abc kind=inline -->");
  expect(whole).toMatchObject({ path: "src/b.ts", subject_type: "file" });
  expect(whole).not.toHaveProperty("line");
});

it("treats only a rejected path or line as an anchor failure", () => {
  const failure = (stderr: string, field: string) => new GhError("failed", stderr, JSON.stringify({ errors: [{ field }] }));
  expect(isAnchorFailure(failure("HTTP 422", "pull_request_review_thread.line"))).toBe(true);
  expect(isAnchorFailure(failure("HTTP 422", "pull_request_review_thread.path"))).toBe(true);
  expect(isAnchorFailure(failure("HTTP 422", "body"))).toBe(false);
  expect(isAnchorFailure(failure("HTTP 403", "pull_request_review_thread.line"))).toBe(false);
  expect(isAnchorFailure(new Error("HTTP 422 pull_request_review_thread.line"))).toBe(false);
});
