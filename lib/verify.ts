// Did the review actually land?
//
// The agent's transcript is never the source of truth. In live mode this polls
// GitHub's three comment surfaces and matches on the marker; in shadow mode
// there is nothing to poll, so it asserts the agent produced a well-formed body
// instead. Both paths converge on the same status vocabulary.
import {
  attributeBody,
  buildHeader,
  buildMarker,
  decorateBody,
  hasVisibleHeader,
  headerRuleName,
  isFenceClose,
  markerBelongsToRule,
  matchFenceOpen,
  OFF_DIFF_FINDINGS_HEADING,
  PRE_EXISTING_FINDINGS_HEADING,
  parseMarker,
  RESOLVED_FINDINGS_HEADING,
  restampMarker,
  type FenceState,
} from "./marker";
import { CARRIED_SUFFIX, citesLineAt, findingKey, findSection, hasNonBlockingBaselineEvidence, summaryFindings, type CarriedFinding } from "./carry";
import type { GhClient, GhComment } from "./gh";
import type { CommentKind, RunComment, RunStatus } from "./types";

export interface VerifyResult {
  status: RunStatus;
  detail: string | null;
  comments: RunComment[];
}

function excerpt(body: string, limit = 240): string {
  const stripped = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/🚨\s*(\*\*)?\s*SLOP\s*COP\s*(\*\*)?\s*🚨[^\n]*/i, "")
    .replace(/🚨\s*`?slopcop\/[^`]*`?\s*—?/i, "")
    .trim()
    .replace(/\s+/g, " ");
  return stripped.length > limit
    ? `${stripped.slice(0, limit - 1)}…`
    : stripped;
}

function toRunComment(
  comment: GhComment,
  runId: string,
  fallbackKind: CommentKind,
  attribution: "marker" | "header" | "account",
): RunComment {
  const marker = parseMarker(comment.body);
  return {
    runId,
    githubId: comment.id,
    kind: marker?.kind ?? fallbackKind,
    path: comment.path,
    line: comment.line,
    url: comment.url,
    bodyExcerpt: excerpt(comment.body),
    attribution,
  };
}

/**
 * Live verification. Sweeps all three surfaces because GitHub keeps top-level
 * comments, inline review comments, and review bodies in separate endpoints —
 * reading only one would under-count a normal multi-comment review.
 */
/** Why `bb slopcop verify` must not run this row. Null means it may. */
export function liveVerifyBlockReason(run: {
  mode: string;
  status: string;
  finishedAt: number | null;
}): string | null {
  if (run.mode === "shadow") {
    return "shadow runs post nothing, so there is nothing on GitHub to verify";
  }
  if (run.finishedAt === null) {
    return "run is still in flight — wait for the thread to finish";
  }
  if (run.status === "skipped") {
    return "skipped runs never dispatched a review";
  }
  if (run.status === "no_pr_changes") {
    return "no PR-owned changes required review, so there are no review comments to verify";
  }
  // Verification would rewrite a cancellation as `no_comment`, which dedupes
  // the PR away from the re-review the cancelled status exists to allow.
  if (run.status === "cancelled") {
    return "cancelled runs never reached a verdict — dispatch a new review instead";
  }
  if (run.status === "incomplete") {
    return "incomplete runs never reached a verdict — dispatch a new review instead";
  }
  return null;
}

export async function verifyLive(options: {
  gh: GhClient;
  repo: string;
  prNumber: number;
  ruleName: string;
  /** The names of the repo's other rules, whose headers this run must not claim. */
  otherRuleNames: string[];
  /** True for a run id SlopCop has recorded, so a marker naming it is that run's. */
  isRecordedRun: (runId: string) => boolean;
  runId: string;
  startedAt: number;
  authenticatedLogin: string | null;
}): Promise<VerifyResult> {
  const {
    gh,
    repo,
    prNumber,
    ruleName,
    otherRuleNames,
    isRecordedRun,
    runId,
    startedAt,
    authenticatedLogin,
  } = options;

  const [issueComments, reviewComments, reviews] = await Promise.all([
    gh.listIssueComments(repo, prNumber),
    gh.listReviewComments(repo, prNumber),
    gh.listReviews(repo, prNumber),
  ]);

  const sources: { comments: GhComment[]; kind: CommentKind }[] = [
    { comments: issueComments, kind: "summary" },
    { comments: reviewComments, kind: "inline" },
    { comments: reviews, kind: "summary" },
  ];

  const matched: RunComment[] = [];
  const headerOnly: RunComment[] = [];
  const unattributed: RunComment[] = [];

  for (const source of sources) {
    for (const comment of source.comments) {
      // GitHub creates an empty-bodied review object as the envelope for a
      // batch of inline comments. It is not a comment, and counting it as an
      // unattributed one turns a perfectly clean review into a false
      // "commented_partial".
      if (comment.body.trim().length === 0) continue;
      const attribution = attributeBody(comment.body, runId);
      if (attribution === "marker") {
        matched.push(toRunComment(comment, runId, source.kind, "marker"));
        continue;
      }
      // Every rule posts from the same account, so another rule's review on
      // this PR also carries the header. Its marker names its own rule, and
      // without a marker its header still does.
      // An overlapping run of this rule, on an earlier or later head, marks
      // its comments with its own recorded run id.
      const marker = parseMarker(comment.body);
      if (marker !== null && !markerBelongsToRule(marker, ruleName)) continue;
      if (marker !== null && isRecordedRun(marker.run)) continue;
      const headerRule = headerRuleName(comment.body);
      if (marker === null && headerRule !== null && otherRuleNames.includes(headerRule)) {
        continue;
      }
      // Only bodies this run could plausibly have created are considered:
      // ours by account, and newer than the run started.
      const isRecentOwn =
        comment.createdAt >= startedAt &&
        (authenticatedLogin === null || comment.author === authenticatedLogin);
      if (!isRecentOwn) continue;
      if (attribution === "header" || hasVisibleHeader(comment.body)) {
        headerOnly.push(toRunComment(comment, runId, source.kind, "header"));
      } else {
        unattributed.push(toRunComment(comment, runId, source.kind, "account"));
      }
    }
  }

  if (matched.length > 0 && headerOnly.length + unattributed.length === 0) {
    return {
      status: "commented",
      detail: null,
      comments: matched,
    };
  }
  if (matched.length > 0) {
    return {
      status: "commented_partial",
      detail: `${matched.length} comment(s) carried the marker, ${
        headerOnly.length + unattributed.length
      } did not`,
      comments: [...matched, ...headerOnly, ...unattributed],
    };
  }
  if (headerOnly.length > 0) {
    return {
      status: "commented_unmarked",
      detail:
        "comments carry the SlopCop header but no marker — the agent dropped the required marker",
      comments: headerOnly,
    };
  }
  if (unattributed.length > 0) {
    return {
      status: "commented_unattributed",
      detail: `${unattributed.length} new comment(s) from the authenticated account, but none are provably SlopCop's`,
      comments: unattributed,
    };
  }
  return {
    status: "no_comment",
    detail: "the review thread finished without posting anything to the PR",
    comments: [],
  };
}

/** An explicit input-check failure is no verdict, not a clean review body. */
export function incompleteReviewReason(finalMessage: string | null): string | null {
  const match = /^Review incomplete:\s*([\s\S]*)$/u.exec((finalMessage ?? "").trim());
  return match === null ? null : `review inputs incomplete: ${match[1].trim() || "input check failed"}`;
}

/**
 * The Conversation body SlopCop posts. The agent supplies its content and
 * rule; SlopCop stamps the recorded run id and head before publishing.
 *
 * `carried` holds the off-diff findings still open from earlier summaries. Any
 * the body neither re-lists nor resolves is appended to the off-diff section,
 * and with no usable body SlopCop writes the summary itself, so a carried
 * finding can only leave the latest summary through a reviewer's resolution.
 */
const ATX_NOTES_HEADING =
  /^(#{1,6})\s+(?:follow-up notes|non-blocking notes|notes(?:\s+outside\s+[^:\n]*)?)(?:\s*[:—-].*|\s*\([^)]*\)\s*:?)?\s*$/i;
const BOLD_NOTES_HEADING =
  /^\*\*(?:follow-up notes|non-blocking notes|notes(?:\s+outside\s+[^*:\n]*)?):?\*\*(?:\s*[:—-].*|\s*\([^)]*\)\s*:?)?\s*$/i;

/** Drops non-must-fix notes blocks outside code fences on follow-up summaries. */
export function stripFollowUpNotes(
  lines: string[],
  markerText: string,
  rule: string,
  allowEmpty: boolean,
): string[] {
  const markerLineIndex = lines.findIndex(line => line.includes(markerText));
  const headEnd = markerLineIndex === -1 ? lines.length : markerLineIndex;
  const kept: string[] = [];
  let fence: FenceState | null = null;
  let skippingNotes = false;
  let notesHeading: { isBold: boolean; level: number } | null = null;

  for (const line of lines.slice(0, headEnd)) {
    const trimmed = line.trim();
    if (fence !== null) {
      if (isFenceClose(trimmed, fence)) fence = null;
      if (!skippingNotes) kept.push(line);
      continue;
    }
    const open = matchFenceOpen(trimmed);
    if (open !== null) {
      fence = open;
      if (!skippingNotes) kept.push(line);
      continue;
    }
    const atxNotes = ATX_NOTES_HEADING.exec(trimmed);
    if (atxNotes !== null) {
      const level = atxNotes[1]!.length;
      if (!skippingNotes || notesHeading === null || level <= notesHeading.level) {
        notesHeading = { isBold: false, level };
      }
      skippingNotes = true;
      continue;
    }
    if (BOLD_NOTES_HEADING.test(trimmed)) {
      if (!skippingNotes) notesHeading = { isBold: true, level: 3 };
      skippingNotes = true;
      continue;
    }
    if (skippingNotes) {
      const heading = /^(#{1,6})\s+\S/.exec(trimmed);
      const endsByHeading =
        heading !== null && heading[1]!.length <= (notesHeading!.isBold ? 2 : notesHeading!.level);
      if (
        trimmed === OFF_DIFF_FINDINGS_HEADING ||
        trimmed === RESOLVED_FINDINGS_HEADING ||
        trimmed === PRE_EXISTING_FINDINGS_HEADING ||
        endsByHeading
      ) {
        skippingNotes = false;
        notesHeading = null;
      } else {
        continue;
      }
    }
    kept.push(line);
  }

  const collapsed: string[] = [];
  let collapseFence: FenceState | null = null;
  for (const line of kept) {
    const trimmed = line.trim();
    if (collapseFence !== null) {
      if (isFenceClose(trimmed, collapseFence)) collapseFence = null;
      collapsed.push(line);
      continue;
    }
    const open = matchFenceOpen(trimmed);
    if (open !== null) {
      collapseFence = open;
      collapsed.push(line);
      continue;
    }
    if (trimmed === "" && (collapsed.length === 0 || collapsed.at(-1)!.trim() === "")) continue;
    collapsed.push(line);
  }
  while (collapsed.length > 0 && collapsed.at(-1)!.trim() === "") collapsed.pop();

  const hasBodyContent = collapsed.some(line => {
    const t = line.trim();
    return t !== "" && !(t.startsWith("🚨") && hasVisibleHeader(t)) && !t.startsWith("<!--");
  });
  if (!hasBodyContent && !allowEmpty) {
    if (collapsed.length === 0) collapsed.push(buildHeader("summary", rule));
    collapsed.push("", "No must-fix issues found.");
  }

  if (markerLineIndex === -1) return collapsed;
  const markerLine = lines[markerLineIndex]!;
  const tailLines = skippingNotes
    ? [markerLine.slice(markerLine.indexOf(markerText)), ...lines.slice(markerLineIndex + 1)]
    : lines.slice(markerLineIndex);
  return [...collapsed, ...(collapsed.length === 0 ? [] : [""]), ...tailLines];
}

export function summaryToPost(options: {
  rule: string;
  runId: string;
  sha: string;
  baseSha?: string | null;
  finalMessage: string | null;
  carried?: CarriedFinding[];
  isFollowUp?: boolean;
  /** Evidence checked by the finalizer at the GitHub snapshot. */
  evidence?: { baseline: Set<string>; resolved: Set<string> };
}): { body: string; hasOffDiffFindings: boolean; hasPreExistingFindings: boolean; appended: number } | null {
  if (incompleteReviewReason(options.finalMessage) !== null) return null;
  const carried = options.carried ?? [];
  const body = (options.finalMessage ?? "").trim();
  const marker = parseMarker(body);
  const canonicalMarker = {
    rule: options.rule,
    run: options.runId,
    sha: options.sha,
    kind: "summary" as const,
  };
  if (marker === null || !markerBelongsToRule(marker, options.rule) || marker.kind !== "summary") {
    if (carried.length === 0) return null;
    return {
      body: decorateBody(
        `${OFF_DIFF_FINDINGS_HEADING}\n\n${carried.map(withCarriedSuffix).join("\n")}`,
        "summary",
        canonicalMarker,
      ),
      hasOffDiffFindings: true,
      hasPreExistingFindings: false,
      appended: carried.length,
    };
  }
  const markerText = buildMarker(canonicalMarker);
  const rawLines = restampMarker(body, canonicalMarker).split(/\r?\n/);
  const filteredLines = options.isFollowUp === true
    ? stripFollowUpNotes(rawLines, markerText, options.rule, carried.length > 0)
    : rawLines;
  const evidencedLines = keepVerifiedResolutions(filteredLines, markerText, options.sha, carried, options.evidence?.resolved);
  const classifiedLines = classifyBaselineFindings(evidencedLines, markerText, options.baseSha, options.evidence?.baseline);
  const { lines, appended } = appendUnaccounted(
    classifiedLines,
    markerText,
    carried,
  );
  const markerLine = lines.findIndex(line => line.includes(markerText));
  const hasPreExistingFindings = (findSection(lines, PRE_EXISTING_FINDINGS_HEADING, markerLine)?.items.length ?? 0) > 0;
  return { ...normalizeSummary(lines, options.rule, markerText), hasPreExistingFindings, appended };
}

/** Do not let a sensitive or unevidenced finding become non-blocking by its heading. */
function classifyBaselineFindings(
  lines: string[], markerText: string, base: string | null | undefined, accepted?: Set<string>,
): string[] {
  const marker = lines.findIndex(line => line.includes(markerText));
  const section = findSection(lines, PRE_EXISTING_FINDINGS_HEADING, marker);
  if (section === null) return lines;
  const invalid = section.items.filter(item => !hasNonBlockingBaselineEvidence(item.text, base) ||
    (accepted !== undefined && !accepted.has(item.text)));
  if (invalid.length === 0) return lines;
  const invalidSet = new Set(invalid);
  const valid = section.items.filter(item => !invalidSet.has(item));
  const replacement = valid.length === 0 ? [] : [PRE_EXISTING_FINDINGS_HEADING, "", ...valid.map(item => item.text)];
  const next = [...lines.slice(0, section.heading), ...replacement, ...lines.slice(section.end)];
  const open = findSection(next, OFF_DIFF_FINDINGS_HEADING, next.findIndex(line => line.includes(markerText)));
  const blocking = invalid.map(item => accepted !== undefined && !accepted.has(item.text)
    ? item.text.replace(/^(.*?)(?:Pre-existing \([^\r\n)]*\):\s*)/i, "$1") : item.text);
  if (open === null) next.splice(section.heading, 0, OFF_DIFF_FINDINGS_HEADING, "", ...blocking, "");
  else next.splice(open.end, 0, ...blocking);
  return next;
}

function keepVerifiedResolutions(
  lines: string[],
  markerText: string,
  head: string,
  carried: CarriedFinding[],
  accepted?: Set<string>,
): string[] {
  const section = findSection(lines, RESOLVED_FINDINGS_HEADING, lines.findIndex(line => line.includes(markerText)));
  if (section === null) return lines;
  const known = new Set(carried.map(findingKey));
  const verified = section.items.filter(item => known.has(findingKey(item)) && citesLineAt(item.text, head) &&
    (accepted === undefined || accepted.has(item.text)));
  const replacement = verified.length === 0
    ? []
    : [RESOLVED_FINDINGS_HEADING, "", ...verified.map(item => item.text)];
  return [...lines.slice(0, section.heading), ...replacement, ...lines.slice(section.end)];
}

function withCarriedSuffix(finding: CarriedFinding): string {
  return `${finding.text} ${CARRIED_SUFFIX}`;
}

/** Adds each carried finding the body does not account for to its off-diff section. */
function appendUnaccounted(
  lines: string[],
  markerText: string,
  carried: CarriedFinding[],
): { lines: string[]; appended: number } {
  if (carried.length === 0) return { lines, appended: 0 };
  const markerLine = lines.findIndex(line => line.includes(markerText));
  const open = findSection(lines, OFF_DIFF_FINDINGS_HEADING, markerLine);
  const listed = summaryFindings(lines.join("\n"));
  const accounted = new Set([...listed.open, ...listed.resolved].map(findingKey));
  const missing = carried.filter(finding => !accounted.has(findingKey(finding))).map(withCarriedSuffix);
  if (missing.length === 0) return { lines, appended: 0 };
  const next = [...lines];
  if (open !== null) {
    next.splice(open.end, 0, ...(open.items.length === 0 ? ["", ...missing] : missing));
  } else {
    // Normalizing below moves the new section to the first content line.
    const header = lines.slice(0, markerLine).findIndex(line => line.trim().startsWith("🚨") && hasVisibleHeader(line));
    if (header === -1) next.unshift(OFF_DIFF_FINDINGS_HEADING, "", ...missing, "");
    else next.splice(header + 1, 0, "", OFF_DIFF_FINDINGS_HEADING, "", ...missing);
  }
  return { lines: next, appended: missing.length };
}

function normalizeSummary(
  lines: string[],
  rule: string,
  markerText: string,
): { body: string; hasOffDiffFindings: boolean } {
  const stamped = lines.join("\n");
  const markerLineIndex = lines.findIndex(line => line.includes(markerText));
  if (markerLineIndex === -1) return { body: stamped, hasOffDiffFindings: false };
  // A must-fix off-diff summary must never be lost to layout drift: the
  // heading counts as its own complete line anywhere before the marker's
  // line, whatever wrapper text the model put above it. A heading quoted
  // inside a fenced block is an example, not the section itself.
  const headingIndex = findSection(lines, OFF_DIFF_FINDINGS_HEADING, markerLineIndex)?.heading ?? -1;
  if (headingIndex === -1) return { body: stamped, hasOffDiffFindings: false };
  // Normalize to one layout every consumer can parse: branding header,
  // heading with its findings and notes, any preface moved below them (kept,
  // not dropped, so no model-written text is lost), then the marker.
  const headerIndex = lines
    .slice(0, headingIndex)
    .findIndex(line => line.trim().startsWith("🚨") && hasVisibleHeader(line));
  const header = headerIndex === -1
    ? buildHeader("summary", rule)
    : lines[headerIndex]!.trim();
  const preface = lines
    .filter((_, index) => index < headingIndex && index !== headerIndex)
    .join("\n")
    .trim();
  const markerLine = lines[markerLineIndex]!;
  const markerStart = markerLine.indexOf(markerText);
  const beforeMarker = markerLine.slice(0, markerStart).trim();
  const rest = [
    OFF_DIFF_FINDINGS_HEADING,
    ...lines.slice(headingIndex + 1, markerLineIndex),
    ...(beforeMarker === "" ? [] : [beforeMarker]),
  ].join("\n").trim();
  const sections = [header, rest, ...(preface === "" ? [] : [preface])];
  // Anything after the marker stays after it: attribution reads the first
  // marker in a body, so moving a copied older marker ahead of the stamped
  // one would hand this summary to that older run.
  const trailing = [
    markerLine.slice(markerStart + markerText.length),
    ...lines.slice(markerLineIndex + 1),
  ].join("\n").trim();
  return {
    body: `${sections.join("\n\n")}\n\n${markerText}${trailing === "" ? "" : `\n\n${trailing}`}`,
    hasOffDiffFindings: true,
  };
}

/**
 * Shadow verification. Nothing was posted, so correctness means "the agent
 * produced a body we could have posted" — which is exactly what we want to
 * confirm before promoting a rule to live.
 */
export function verifyShadow(options: {
  runId: string;
  finalMessage: string | null;
}): VerifyResult {
  const body = options.finalMessage ?? "";
  if (body.trim().length === 0) {
    return {
      status: "no_comment",
      detail: "the review thread finished without producing a review",
      comments: [],
    };
  }

  const marker = parseMarker(body);
  const header = hasVisibleHeader(body);
  const comment: RunComment = {
    runId: options.runId,
    githubId: null,
    kind: marker?.kind ?? "summary",
    path: null,
    line: null,
    url: null,
    bodyExcerpt: excerpt(body, 2000),
    attribution: marker !== null ? "marker" : header ? "header" : "account",
  };

  if (marker !== null && marker.run === options.runId) {
    return { status: "shadowed", detail: null, comments: [comment] };
  }
  if (header) {
    return {
      status: "commented_unmarked",
      detail:
        "shadow review has the SlopCop header but no valid marker — it would post unattributably if promoted to live",
      comments: [comment],
    };
  }
  return {
    status: "commented_unattributed",
    detail:
      "shadow review is missing both the header and the marker — the prompt contract was not followed",
    comments: [comment],
  };
}
