// Findings the reviewer wants on a line of the PR. The reviewer lists them in
// its final message; SlopCop posts them, so no agent writes to GitHub.
import { findSection, findingBody, type CarriedFinding } from "./carry";
import { GhError } from "./gh";
import { decorateBody, OFF_DIFF_FINDINGS_HEADING, type Marker } from "./marker";

export const INLINE_FINDINGS_HEADING = "### Findings to post inline";

const markerLine = (lines: string[]) => {
  const index = lines.findIndex(line => line.includes("<!-- slopcop:"));
  return index === -1 ? lines.length : index;
};

/** Takes the inline section out of a final message. `unreadable` means it held text that is not a located finding. */
export function takeInlineFindings(message: string): { findings: CarriedFinding[]; body: string; unreadable: boolean } {
  // A marker sharing the last bullet's line must not hide that bullet.
  const lines = message.replace(/<!--\s*slopcop:/, "\n$&").split(/\r?\n/);
  const section = findSection(lines, INLINE_FINDINGS_HEADING, markerLine(lines));
  if (section === null) return { findings: [], body: message, unreadable: false };
  const content = lines.slice(section.heading + 1, section.end).join("\n").trim();
  const none = /^(?:[-*+]\s+)?none\.?$/i.test(content);
  const findings = none ? [] : section.items;
  const listed = lines.slice(section.heading + 1, section.end).filter(line => /^\s{0,3}(?:[-*+]|\d+[.)])\s+\S/.test(line)).length;
  return {
    findings,
    body: [...lines.slice(0, section.heading), ...lines.slice(section.end)].join("\n"),
    unreadable: !none && (findings.length === 0 || findings.length !== listed || findings.some(finding => finding.path === "")),
  };
}

/** Lists findings GitHub could not anchor in the body's off-diff section. */
export function addOffDiffFindings(body: string, findings: CarriedFinding[]): string {
  if (findings.length === 0) return body;
  const items = findings.map(finding => finding.text);
  const lines = body.split(/\r?\n/);
  const marker = markerLine(lines);
  const open = findSection(lines, OFF_DIFF_FINDINGS_HEADING, marker);
  if (open === null) lines.splice(marker, 0, OFF_DIFF_FINDINGS_HEADING, "", ...items, "");
  else lines.splice(open.end, 0, ...(open.items.length === 0 ? ["", ...items] : items));
  return lines.join("\n");
}

/** The review-comment request for one finding, pinned to the reviewed head. */
export function inlineCommentRequest(finding: CarriedFinding, marker: Omit<Marker, "kind">): {
  commit_id: string; path: string; body: string; line?: number; side?: "RIGHT"; subject_type?: "file";
} {
  // Only SlopCop's own marker may be hidden in a body it posts.
  const text = findingBody(finding.text).replace(/<!--[\s\S]*?(?:-->|$)/g, "").trim();
  return {
    commit_id: marker.sha,
    path: finding.path,
    body: decorateBody(text, "inline", { ...marker, kind: "inline" }),
    ...(finding.line === null ? { subject_type: "file" as const } : { line: finding.line, side: "RIGHT" as const }),
  };
}

/** True when GitHub rejected only the place: the path or line is not in the PR diff. */
export function isAnchorFailure(error: unknown): boolean {
  return error instanceof GhError && /\bHTTP 422\b/.test(error.stderr) &&
    /pull_request_review_thread\.(?:path|line)\b/.test(`${error.stderr}\n${error.body}`);
}
