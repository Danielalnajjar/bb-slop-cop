import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCommitVerdict, type CommitFinding } from "./commit-review";

interface Replay {
  id: string;
  after: "pass" | "findings";
  detailBefore: string;
  headSha: string;
  baseSha: string;
  priorReviewId: string | null;
  interdiffTree: string | null;
  filesChanged: number;
  earlierIds: string[];
  body: string;
}

const replays = JSON.parse(readFileSync(new URL("./commit-review-replay.fixtures.json", import.meta.url), "utf8")) as Replay[];

function reviewedFiles(body: string): string[] {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === "## Reviewed files");
  const files: string[] = [];
  for (const line of lines.slice(start + 1, -1)) {
    if (line.trim() === "") continue;
    const bullet = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (bullet === null) throw new Error(`not a path bullet: ${line}`);
    files.push(bullet[1]!.trim().replace(/^`(.*)`$/, "$1"));
  }
  return files;
}

function earlierFindings(replay: Replay): CommitFinding[] {
  const raisedIn = replay.priorReviewId ?? replay.id;
  return replay.earlierIds.map(id => ({
    id,
    severity: "must-fix" as const,
    state: "open" as const,
    path: "src/a.ts",
    title: "Prior",
    text: "prior",
    raisedIn,
  }));
}

function reviewOf(replay: Replay, files: string[]) {
  return {
    id: replay.id,
    headSha: replay.headSha,
    baseSha: replay.baseSha,
    priorReviewId: replay.priorReviewId,
    interdiffTree: replay.interdiffTree,
    files,
  };
}

describe("recorded unreadable verdicts", () => {
  it.each(replays.map(replay => [replay.id, replay] as const))("%s parses as its real verdict", (_id, replay) => {
    const files = reviewedFiles(replay.body);
    expect(files).toHaveLength(replay.filesChanged);
    const outcome = parseCommitVerdict(replay.body, reviewOf(replay, files), earlierFindings(replay));
    expect(outcome.status).toBe(replay.after);
    if (outcome.status !== "pass" && outcome.status !== "findings") return;
    const open = outcome.findings.filter(finding => finding.severity === "must-fix" && finding.state === "open");
    if (replay.after === "pass") expect(open).toEqual([]);
    else expect(open.length).toBeGreaterThan(0);
  });

  it("still refuses a recorded pass whose resolved finding cites no new-head line", () => {
    const replay = replays.find(item => item.id === "commit_1ruz4srimxf0thpu");
    if (replay === undefined) throw new Error("missing replay");
    const body = replay.body.replace(/`[0-9a-f]{40}:[^`]+`/g, "the page cap is gone");
    const files = reviewedFiles(body);
    expect(parseCommitVerdict(body, reviewOf(replay, files), earlierFindings(replay))).toMatchObject({
      status: "incomplete",
      detail: expect.stringContaining("has no new-head line citation"),
    });
  });

  it("still refuses a recorded pass that skips a changed path", () => {
    const replay = replays.find(item => item.id === "commit_jybmf5e6mxf2qiff");
    if (replay === undefined) throw new Error("missing replay");
    const files = [...reviewedFiles(replay.body), "src/skipped.ts"];
    expect(parseCommitVerdict(replay.body, reviewOf(replay, files), [])).toMatchObject({
      status: "incomplete",
      detail: expect.stringContaining("did not cover"),
    });
  });
});
