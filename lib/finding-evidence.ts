import type { CarriedFinding } from "./carry";
import type { GhClient } from "./gh";

/**
 * A review citation is an immutable snapshot, not a moving PR line anchor.
 * `sha:path:12-40` cites the first line of that span. A reversed span is not a citation.
 */
export function citedLines(text: string, sha: string): { path: string; line: number }[] {
  return [...text.matchAll(/`([^`\r\n]+)`/g)].flatMap((match) => {
    const location = match[1]!;
    if (!location.startsWith(`${sha}:`)) return [];
    const parsed = /^(.+):([1-9]\d*)(?:[-–]([1-9]\d*))?$/.exec(location.slice(sha.length + 1));
    if (parsed === null) return [];
    const line = Number(parsed[2]);
    const end = parsed[3] === undefined ? line : Number(parsed[3]);
    if (end < line) return [];
    return [{ path: parsed[1]!, line }];
  });
}

/** Read each cited file once per finalization, without treating its bytes as instructions. */
export function snapshotFiles(gh: Pick<GhClient, "request">, repo: string) {
  const cache = new Map<string, Promise<string[] | null>>();
  return async (sha: string, path: string): Promise<string[] | null> => {
    const parts = path.replace(/^\.\//, "").split("/");
    if (parts.some(part => part === "" || part === "." || part === "..")) return null;
    const key = `${sha}:${path}`;
    if (!cache.has(key)) {
      const endpoint = `repos/${repo}/contents/${parts.map(encodeURIComponent).join("/")}?ref=${sha}`;
      cache.set(key, (async () => {
        type Blob = { type?: string; sha?: string; encoding?: string; content?: string };
        let file = await gh.request("GET", endpoint) as Blob | null;
        if (file?.type !== "file") return null;
        if (file.encoding === "none" && /^[0-9a-f]{40}$/.test(file.sha ?? "")) {
          file = await gh.request("GET", `repos/${repo}/git/blobs/${file.sha}`) as Blob | null;
        }
        if (file?.encoding !== "base64" || typeof file.content !== "string") return null;
        const source = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(file.content, "base64"));
        if (source.includes("\0")) return null;
        return source.replace(/\r?\n$/, "").split(/\r?\n/);
      })().catch(() => null));
    }
    return (await cache.get(key)) ?? null;
  };
}

export type ReadSnapshotFile = ReturnType<typeof snapshotFiles>;

export type PathState = "present" | "absent" | "unreadable";

/**
 * Answers whether a commit's tree has a path, walking one directory listing per
 * segment. Only a listing that was read and does not name the path makes it
 * absent; a failed or truncated read is unreadable.
 */
export function snapshotTree(gh: Pick<GhClient, "request">, repo: string) {
  return async (sha: string, path: string): Promise<PathState> => {
    const parts = path.split("/");
    if (parts.some(part => part === "" || part === "." || part === "..")) return "unreadable";
    type Tree = { truncated?: boolean; tree?: { path?: string; type?: string; sha?: string }[] };
    try {
      let tree = sha;
      for (const [index, part] of parts.entries()) {
        const listing = await gh.request("GET", `repos/${repo}/git/trees/${tree}`) as Tree | null;
        if (!Array.isArray(listing?.tree)) return "unreadable";
        const entry = listing.tree.find(item => item.path === part);
        if (entry === undefined) return listing.truncated === true ? "unreadable" : "absent";
        if (index === parts.length - 1) return "present";
        if (entry.type !== "tree") return "absent";
        if (typeof entry.sha !== "string") return "unreadable";
        tree = entry.sha;
      }
      return "unreadable";
    } catch {
      return "unreadable";
    }
  };
}

export type PathStateAt = ReturnType<typeof snapshotTree>;

async function hasSourceLine(read: ReadSnapshotFile, sha: string, text: string): Promise<boolean> {
  for (const { path, line } of citedLines(text, sha)) {
    if ((await read(sha, path))?.[line - 1]?.trim()) return true;
  }
  return false;
}

export async function hasBaselineEvidence(
  read: ReadSnapshotFile, base: string | null, finding: CarriedFinding,
): Promise<boolean> {
  return base !== null && /^Pre-existing \((?:none|money|access|deletion|privacy)\): /i.test(finding.title) &&
    /\bUnchanged impact:\s+\S/i.test(finding.text) && await hasSourceLine(read, base, finding.text);
}

export async function hasFixEvidence(
  read: ReadSnapshotFile, head: string, finding: CarriedFinding, original: CarriedFinding,
): Promise<boolean> {
  if (!/\bFixed:\s+\S/i.test(finding.text)) return false;
  const origin = original.originSha;
  if (origin === undefined || origin === head) return false;
  for (const { path, line } of citedLines(finding.text, head)) {
    const current = await read(head, path);
    const text = current?.[line - 1]?.trim();
    if (!text || !/[\p{L}\p{N}_]/u.test(text)) continue;
    const oldAnchor = original.path === "" ? null : await read(origin, original.path);
    const oldCitation = path === original.path ? oldAnchor : await read(origin, path);
    if (oldAnchor === null && oldCitation === null) continue;
    // A finding's old anchor merely reappearing elsewhere is not evidence.
    if (original.line !== null && oldAnchor?.[original.line - 1]?.trim() === text) continue;
    if (oldCitation === null && oldAnchor?.some(value => value.trim() === text)) continue;
    const window = current!.slice(Math.max(0, line - 2), line + 1).map(value => value.trim());
    const repeats = (file: string[] | null) => file?.some((value, index) =>
      value.trim() === window[0] && window.every((part, offset) => file[index + offset]?.trim() === part));
    if (!repeats(oldAnchor) && !repeats(oldCitation)) return true;
  }
  return false;
}

export function baselineAttributionInstructions(reviewGit: string, base: string, head: string): string {
  return `## BASELINE ATTRIBUTION

To classify a finding as Pre-existing, show that the same trigger, behavior
and impact are present at the pinned merge base. Use
\`${reviewGit} --literal-pathspecs diff --no-ext-diff --no-textconv --unified=0 ${base} ${head} -- PATH\`
to map unchanged lines, then inspect the exact base code with
\`${reviewGit} show ${base}:PATH\`. An edit to the same file does not disqualify
a finding; nor does an unchanged line prove identical behavior. Trace callers
and dependencies as needed at both snapshots. If the PR introduces a new
route to the failure, worsens its impact, or the base evidence is uncertain,
report normally without tagging it. Do not use the incremental comparison tree
as the base. These targeted evidence reads do not expand new-finding review scope.`;
}
