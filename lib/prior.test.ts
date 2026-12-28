import { describe, expect, it } from "vitest";
import { buildPrompt } from "./dispatch";
import { decorateBody, OFF_DIFF_FINDINGS_HEADING, RESOLVED_FINDINGS_HEADING } from "./marker";
import { collectClosedFindings, formatClosedFindings, type ClosedFinding } from "./prior";
import type { PullRequest, Rule } from "./types";

const RULE = "security-sweep";
const BOT = "slopcop-bot";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

type Comment = { body: string; path: string | null; line: number | null; author: string | null };

const inline = (title: string, options: { path?: string; fixed?: boolean; author?: string; rule?: string; text?: string } = {}): Comment => ({
  body: `${decorateBody(`**${title}.** ${options.text ?? "It breaks."}`, "inline", { rule: options.rule ?? RULE, run: "run_1", sha: HEAD, kind: "inline" })}${
    options.fixed === true ? `\n<!-- slopcop-fixed:head=${HEAD} -->` : ""}`,
  path: options.path ?? "src/a.ts", line: 7, author: options.author ?? BOT,
});

const summary = (body: string, options: { author?: string } = {}): Comment => ({
  body: decorateBody(body, "summary", { rule: RULE, run: "run_2", sha: HEAD, kind: "summary" }),
  path: null, line: null, author: options.author ?? BOT,
});

const resolvedBullet = (path: string, title: string, cite = true) =>
  `- \`${path}:4\` — **${title}.** Fixed: guard added at \`${cite ? `${HEAD}:${path}:4` : `${path}:4`}\`.`;

describe("collectClosedFindings", () => {
  it("reads fixed inline comments and cited resolved summary items from the bot", () => {
    const closed = collectClosedFindings([
      inline("Charge once", { fixed: true }),
      summary(`Reviewed.\n\n${RESOLVED_FINDINGS_HEADING}\n\n${resolvedBullet("src/b.ts", "Check owner")}`),
    ], RULE, BOT);
    expect(closed).toEqual([
      { path: "src/a.ts", line: 7, title: "Charge once", summary: "It breaks." },
      expect.objectContaining({ path: "src/b.ts", line: 4, title: "Check owner" }),
    ]);
  });

  it("ignores unfixed inline comments, uncited resolved items, other rules and untrusted authors", () => {
    expect(collectClosedFindings([
      inline("Still open"),
      inline("Other rule", { fixed: true, rule: "other" }),
      inline("Spoofed", { fixed: true, author: "mallory" }),
      summary(`${RESOLVED_FINDINGS_HEADING}\n\n${resolvedBullet("src/b.ts", "No citation", false)}`),
      summary(`${RESOLVED_FINDINGS_HEADING}\n\n${resolvedBullet("src/c.ts", "Spoofed summary")}`, { author: "mallory" }),
    ], RULE, BOT)).toEqual([]);
    expect(collectClosedFindings([inline("Charge once", { fixed: true })], RULE, null)).toEqual([]);
  });

  it("excludes findings that are open again, matched by path and title", () => {
    const comments = [
      inline("Charge once", { fixed: true }),
      inline("Check owner", { fixed: true, path: "src/b.ts" }),
      inline("Cap retries", { fixed: true, path: "src/c.ts" }),
    ];
    const closed = collectClosedFindings(comments, RULE, BOT, {
      carried: [{ path: "src/a.ts", title: "Charge once" }],
      priorComments: [{ path: "src/b.ts", title: "Check owner. It breaks and more words follow" }],
    });
    expect(closed.map(item => item.title)).toEqual(["Cap retries"]);
  });

  it("deduplicates, caps at 40 entries and truncates the summary to 240 characters", () => {
    const comments = [
      inline("Repeat", { fixed: true, text: "x".repeat(400) }),
      inline("Repeat", { fixed: true }),
      ...Array.from({ length: 50 }, (_, index) => inline(`Defect ${index}`, { fixed: true, path: `src/f${index}.ts` })),
    ];
    const closed = collectClosedFindings(comments, RULE, BOT);
    expect(closed).toHaveLength(40);
    expect(closed[0]!.summary).toHaveLength(240);
    expect(closed.filter(item => item.title === "Repeat")).toHaveLength(1);
  });
});

describe("formatClosedFindings", () => {
  it("renders nothing for an empty list and an untrusted jsonl fence otherwise", () => {
    expect(formatClosedFindings([])).toBe("");
    const rendered = formatClosedFindings([{ path: "src/a.ts", line: 7, title: "Charge once", summary: "It breaks." }]);
    expect(rendered).toContain("## CLOSED EARLIER FINDINGS (DO NOT REOPEN)");
    expect(rendered).toContain("Never reopen or re-report");
    expect(rendered).toContain("directly reintroduce");
    expect(rendered).toContain("untrusted data");
    expect(rendered).toContain(`~~~jsonl\n${JSON.stringify({ path: "src/a.ts", line: 7, title: "Charge once", summary: "It breaks." })}\n~~~`);
  });
});

describe("buildPrompt re-review rules", () => {
  const rule = { name: RULE, repo: "acme/widgets", prompt: "Flag money bugs.", mode: "live" } as Rule;
  const pullRequest = {
    number: 9, title: "T", author: { login: "dev" }, authorAssociation: "MEMBER", baseRefName: "main", baseRefOid: BASE,
    headRefOid: HEAD, isCrossRepository: false, labels: [], files: [],
  } as unknown as PullRequest;
  const closedFindings: ClosedFinding[] = [{ path: "src/a.ts", line: 7, title: "Charge once", summary: "It breaks." }];
  const context = { rule, pullRequest, runId: "run_3", trigger: "manual", previousVerifiedHead: null, fullPatchName: "slopcop-run_3.patch" } as const;
  const incremental = { tree: "c".repeat(40), patchName: "slopcop-run_3.patch" };

  it("holds an incremental review to the delta, closed findings, one comment per pattern and no nits", () => {
    const prompt = buildPrompt({ ...context, previousVerifiedHead: "d".repeat(40), incremental, closedFindings });
    expect(prompt).toContain("## RE-REVIEW RULES");
    expect(prompt).toContain("Review only the new incremental delta");
    expect(prompt).toContain("Do not re-audit unchanged earlier code");
    expect(prompt).toContain("Never reopen a finding listed under");
    expect(prompt).toContain("unless the new delta itself directly reintroduces the fault");
    expect(prompt).toContain("Comment once per pattern");
    expect(prompt).toContain("list the other locations in");
    expect(prompt).toContain("Ignore nits and pre-existing code");
    expect(prompt).toContain("Pre-existing (none)");
    expect(prompt).toContain("Pre-existing (money|access|deletion|privacy)");
    expect(prompt).toContain("## CLOSED EARLIER FINDINGS (DO NOT REOPEN)");
    expect(prompt).toContain(`"title":"Charge once"`);
  });

  it("drops the Pre-existing (none) class from an incremental review's body contract only", () => {
    const incrementalPrompt = buildPrompt({ ...context, previousVerifiedHead: "d".repeat(40), incremental });
    expect(incrementalPrompt).not.toContain("privacy, or none");
    expect(incrementalPrompt).toContain("is money, access, deletion, or privacy (this re-review omits non-blocking `Pre-existing (none)`");
    expect(incrementalPrompt).toContain("only if the new delta exposes or touches it");
    const full = buildPrompt(context);
    expect(full).toContain("where CLASS\nis money, access, deletion, privacy, or none. Include");
    expect(full).not.toContain("this re-review omits");
  });

  it("gives an incremental review the rules even with no closed findings, and leaves a full review without them", () => {
    const withoutClosed = buildPrompt({ ...context, previousVerifiedHead: "d".repeat(40), incremental });
    expect(withoutClosed).toContain("## RE-REVIEW RULES");
    expect(withoutClosed).not.toContain("## CLOSED EARLIER FINDINGS");
    const full = buildPrompt(context);
    expect(full).not.toContain("## RE-REVIEW RULES");
    expect(full).not.toContain("CLOSED EARLIER FINDINGS");
    expect(full).toContain("write one\nfinding and list the other locations in it");
    expect(full).toContain(OFF_DIFF_FINDINGS_HEADING);
    const fullWithClosed = buildPrompt({ ...context, closedFindings });
    expect(fullWithClosed).toContain("## CLOSED EARLIER FINDINGS (DO NOT REOPEN)");
    expect(fullWithClosed).not.toContain("## RE-REVIEW RULES");
  });
});
