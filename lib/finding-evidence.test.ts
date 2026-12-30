import { expect, it, vi } from "vitest";
import { parseFindingBullet, uniqueFixClaims } from "./carry";
import { hasBaselineEvidence, hasFixEvidence, snapshotFiles, snapshotTree } from "./finding-evidence";
import { OFF_DIFF_FINDINGS_HEADING, PRE_EXISTING_FINDINGS_HEADING, decorateBody } from "./marker";
import { summaryToPost } from "./verify";

const base = "a".repeat(40);
const head = "b".repeat(40);
const path = "src/records.ts";
const claim = (body: string) => parseFindingBullet(`- \`${path}:3\` — ${body}`)!;

it("publishes an evidenced sensitive baseline tag in blocking findings, but not a fabricated citation", async () => {
  const request = vi.fn(async () => ({
    type: "file", encoding: "base64",
    content: Buffer.from("export function read() {\n  return records;\n}\n").toString("base64"),
  }));
  const read = snapshotFiles({ request }, "acme/widgets");
  const actual = claim(`**Pre-existing (privacy): P1 Deny anonymous reads.** \`${base}:${path}:2\` Unchanged impact: This PR changes only an authenticated caller.`);
  const missing = claim(`**Pre-existing (none): Incorrect other behavior.** \`${base}:${path}:700\` Unchanged impact: The PR never calls it.`);
  expect(await hasBaselineEvidence(read, base, actual)).toBe(true);
  expect(await hasBaselineEvidence(read, base, missing)).toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
  const result = summaryToPost({
    rule: "review", runId: "run", sha: head, baseSha: base,
    finalMessage: decorateBody(`${PRE_EXISTING_FINDINGS_HEADING}\n\n${actual.text}\n${missing.text.replace(" — ", " - ")}`,
      "summary", { rule: "review", run: "run", sha: head, kind: "summary" }),
    evidence: { baseline: new Set([actual.text]), resolved: new Set() },
  });
  expect(result?.hasOffDiffFindings).toBe(true);
  expect(result?.body).toContain(`${OFF_DIFF_FINDINGS_HEADING}\n\n${actual.text}`);
  expect(result?.body).toContain("**Incorrect other behavior.**");
  expect(result?.body).not.toContain("Pre-existing (none)");
});

it("rejects a moved-but-unfixed line and accepts changed code that prevents the original failure", async () => {
  const original = { ...claim("**Reject missing owners.**"), originSha: base };
  const moved = claim(`**Reject missing owners.** Fixed: moved at \`${head}:src/moved.ts:3\`.`);
  const fixed = claim(`**Reject missing owners.** Fixed: a guard rejects missing owners at \`${head}:src/moved.ts:2\`.`);
  const snapshots: Record<string, string[]> = {
    [`${base}:${path}`]: ["export function getOwner(id) {", "  return owners[id];", "}"],
    [`${head}:src/moved.ts`]: ["export function getOwner(id) {", "  if (!id) throw new Error();", "  return owners[id];", "}"],
  };
  const read = async (sha: string, file: string) => snapshots[`${sha}:${file}`] ?? null;
  expect(await hasFixEvidence(read, head, moved, original)).toBe(false);
  expect(await hasFixEvidence(read, head, fixed, original)).toBe(true);
  expect(uniqueFixClaims([original], [fixed], [original])).toEqual([]);
});

it("reports a path absent only from a tree listing that was read and does not name it", async () => {
  const trees: Record<string, unknown> = {
    [head]: { tree: [{ path: "src", type: "tree", sha: "t1" }, { path: "README.md", type: "blob", sha: "b0" }] },
    t1: { tree: [{ path: "kept.ts", type: "blob", sha: "b1" }] },
  };
  const request = vi.fn(async (_method: string, endpoint: string) => trees[endpoint.split("/").pop()!] ?? null);
  const stateAt = snapshotTree({ request }, "acme/widgets");
  expect(await stateAt(head, "src/gone.ts")).toBe("absent");
  expect(await stateAt(head, "lib/gone.ts")).toBe("absent");
  expect(await stateAt(head, "README.md/x.ts")).toBe("absent");
  expect(await stateAt(head, "src/kept.ts")).toBe("present");
  expect(await stateAt(head, "src/../x.ts")).toBe("unreadable");
  expect(request).toHaveBeenCalledWith("GET", `repos/acme/widgets/git/trees/${head}`);

  const truncated = snapshotTree({ request: async () => ({ truncated: true, tree: [] }) }, "acme/widgets");
  expect(await truncated(head, "src/gone.ts")).toBe("unreadable");
  const failing = snapshotTree({ request: async () => { throw new Error("HTTP 404"); } }, "acme/widgets");
  expect(await failing(head, "src/gone.ts")).toBe("unreadable");
  const unreadable = snapshotTree({ request: async () => [] }, "acme/widgets");
  expect(await unreadable(head, "src/gone.ts")).toBe("unreadable");
});
