import { findingKey, inlineFinding, type CarriedFinding } from "./carry";
import { toComment, type GhClient, type GhComment } from "./gh";
import { fixedAt, hasCanonicalMarker, markerBelongsToRule, parseMarker } from "./marker";

function fixedBody(body: string, sha: string, reason: string): string | null {
  const markerIndex = body.lastIndexOf("<!-- slopcop:");
  if (markerIndex === -1) return null;
  return `${body.slice(0, markerIndex).trimEnd()}\n\n**Fixed in \`${sha.slice(0, 12)}\`.** ${reason}\n\n<!-- slopcop-fixed:head=${sha} -->\n${body.slice(markerIndex).trimEnd()}`;
}

/** Marks a verified source fix on SlopCop's original review comment without resolving the GitHub thread. */
export async function markFixedComments(options: {
  gh: Pick<GhClient, "request" | "getPullRequest">;
  repo: string;
  prNumber: number;
  rule: string;
  runId: string;
  head: string;
  login: string;
  inline: GhComment[];
  fixed: CarriedFinding[];
  shadow: boolean;
  isRecordedInline: (runId: string, commentId: string, sha: string) => boolean;
  onError: (error: unknown) => void;
}): Promise<Set<string>> {
  const { gh, repo, prNumber, rule, runId, head, login } = options;
  const byKey = new Map<string, GhComment[]>();
  for (const comment of options.inline) {
    const marker = parseMarker(comment.body);
    if (comment.author !== login || comment.inReplyTo != null || marker?.kind !== "inline" ||
        marker.run === runId || marker.sha === head || !markerBelongsToRule(marker, rule)) continue;
    const finding = inlineFinding(comment, rule);
    if (finding === null) continue;
    const key = findingKey(finding);
    const matches = byKey.get(key) ?? [];
    matches.push(comment);
    byKey.set(key, matches);
  }
  const accepted = new Set<string>();
  if (options.fixed.length === 0) return accepted;
  const isCurrent = async () => {
    const pr = await gh.getPullRequest(repo, prNumber);
    return pr.headRefOid === head && !pr.isClosed;
  };
  if (!await isCurrent()) return accepted;

  for (const finding of options.fixed) {
    const matches = byKey.get(findingKey(finding)) ?? [];
    // Real duplicates may share a title even though they point at different code.
    const pending = matches.filter(comment => fixedAt(comment.body) === null);
    if (pending.length === 0) {
      accepted.add(finding.text);
      continue;
    }
    const anchor = (comment: GhComment) => JSON.stringify([comment.path, comment.line, comment.body.split("<!-- slopcop:")[0]?.trim()]);
    if (!pending.every(comment => anchor(comment) === anchor(pending[0]!))) continue;
    const reason = finding.text.split(/\bFixed:\s+/).at(-1)?.replace(/\s+/g, " ").trim();
    if (!reason) continue;
    let edited = 0;
    for (const candidate of pending) {
      const marker = parseMarker(candidate.body);
      if (marker === null || !hasCanonicalMarker(candidate.body, { ...marker, kind: "inline" }) ||
          !options.isRecordedInline(marker.run, candidate.id, marker.sha)) continue;
      try {
        const endpoint = `repos/${repo}/pulls/comments/${candidate.id}`;
        const current = toComment(await gh.request("GET", endpoint));
        if (current.id !== candidate.id || current.author !== login || current.inReplyTo != null ||
            current.body !== candidate.body || !current.pullRequestUrl?.endsWith(`/repos/${repo}/pulls/${prNumber}`)) continue;
        const body = fixedBody(current.body, head, reason);
        if (body === null || !await isCurrent()) return new Set();
        if (!options.shadow) {
          const updated = toComment(await gh.request("PATCH", endpoint, { body }));
          if (updated.id !== current.id || updated.author !== login || updated.body.trim() !== body.trim()) {
            options.onError(new Error(`GitHub did not confirm the edit to SlopCop comment ${current.id}`));
            continue;
          }
        }
        edited++;
      } catch (error) {
        options.onError(error);
      }
    }
    if (edited === pending.length) accepted.add(finding.text);
  }
  return accepted;
}
