import type { CarriedFinding } from "./carry";
import type { GhClient } from "./gh";

/** A review citation is an immutable snapshot, not a moving PR line anchor. */
export function citedLines(text: string, sha: string): { path: string; line: number }[] {
  return [...text.matchAll(/`([^`\r\n]+)`/g)].flatMap((match) => {
    const location = match[1]!;
    if (!location.startsWith(`${sha}:`)) return [];
    const parsed = /^(.+):([1-9]\d*)$/.exec(location.slice(sha.length + 1));
    return parsed === null ? [] : [{ path: parsed[1]!, line: Number(parsed[2]) }];
  });
}

/** Read each cited file once per finalization, without treating its bytes as instructions. */
export function snapshotFiles(gh: Pick<GhClient, "request">, repo: string) {
  const cache = new Map<string, Promise<string[] | null>>();
  return async (sha: string, path: string): Promise<string[] | null> => {
    const parts = path.split("/");
    if (parts.some(part => part === "" || part === "." || part === "..")) return null;
    const key = `${sha}:${path}`;
    if (!cache.has(key)) {
      const endpoint = `repos/${repo}/contents/${parts.map(encodeURIComponent).join("/")}?ref=${sha}`;
      cache.set(key, gh.request("GET", endpoint).then(value => {
        const file = value as { type?: string; encoding?: string; content?: string } | null;
        if (file?.type !== "file" || file.encoding !== "base64" || typeof file.content !== "string") return null;
        const source = Buffer.from(file.content, "base64").toString("utf8");
        if (source.includes("\0") || source.includes("\uFFFD")) return null;
        return source.replace(/\r?\n$/, "").split(/\r?\n/);
      }).catch(() => null));
    }
    return (await cache.get(key)) ?? null;
  };
}

export type ReadSnapshotFile = ReturnType<typeof snapshotFiles>;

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
  for (const { path, line } of citedLines(finding.text, head)) {
    const current = (await read(head, path))?.[line - 1]?.trim();
    if (!current) continue;
    if (origin === undefined) return true;
    // Same source at a different line (or in a renamed file) is not a fix.
    // Cite the changed guard, caller, or other code that prevents the fault.
    const originalFile = await read(origin, original.path);
    if (originalFile === null) continue;
    const previousFile = path === original.path ? originalFile : await read(origin, path);
    if (!originalFile.some(text => text.trim() === current) &&
        !previousFile?.some(text => text.trim() === current)) return true;
  }
  return false;
}
