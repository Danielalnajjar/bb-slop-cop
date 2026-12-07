import { expect, it, vi } from "vitest";
import { parseFindingBullet } from "./carry";
import { decorateBody } from "./marker";
import { settleReviewThreads } from "./review-threads";

const opening = "a".repeat(40);
const head = "b".repeat(40);
const rule = "review";
const login = "example[bot]";
const fixed = parseFindingBullet(`- \`src/a.ts:2\` — **Reject missing rows.** Fixed: see \`${head}:src/a.ts:2\`.`)!;
const inline = {
  id: "42", body: decorateBody("**Reject missing rows.**", "inline", { rule, run: "earlier", sha: opening, kind: "inline" }),
  path: "src/a.ts", line: 10, author: login, createdAt: 1, url: null,
};

function setup(options: { authorType?: string; shadow?: boolean; latest?: string } = {}) {
  const thread = {
    id: "PRRT_42", isResolved: false, viewerCanResolve: true,
    comments: { nodes: [{ fullDatabaseId: "42", replyTo: null, author: { __typename: options.authorType ?? "Bot", login: "example" } }] },
  };
  const request = vi.fn(async (_method: string, _endpoint: string, payload: { query: string; variables: Record<string, unknown> }) => {
    if (payload.query.includes("resolveReviewThread")) {
      thread.isResolved = true;
      return { data: { resolveReviewThread: { thread } } };
    }
    return { data: { repository: { pullRequest: { reviewThreads: {
      nodes: [thread], pageInfo: { hasNextPage: false, endCursor: null },
    } } } } };
  });
  const getPullRequest = vi.fn(async () => ({ headRefOid: options.latest ?? head, isClosed: false }));
  const settle = () => settleReviewThreads({
    gh: { request, getPullRequest } as never, repo: "acme/widgets", prNumber: 10, rule, login, head,
    runId: "current", inline: [inline], fixed: [fixed], shadow: options.shadow ?? false, onError: vi.fn(),
  });
  return { settle, thread, request };
}

it("resolves only the GitHub thread rooted in the authenticated bot's finding and does not repeat the mutation", async () => {
  const { settle, thread, request } = setup();
  expect(await settle()).toEqual(new Set([fixed.text]));
  expect(thread.isResolved).toBe(true);
  expect(await settle()).toEqual(new Set([fixed.text]));
  expect(request.mock.calls.filter(call => call[2].query.includes("resolveReviewThread"))).toHaveLength(1);
});

it.each([{ authorType: "User" }, { latest: "c".repeat(40) }])("keeps a human-rooted thread or stale head open: %j", async options => {
  const { settle, thread } = setup(options);
  expect(await settle()).toEqual(new Set());
  expect(thread.isResolved).toBe(false);
});

it("shows a would-resolve decision in shadow mode without mutating GitHub", async () => {
  const { settle, thread } = setup({ shadow: true });
  expect(await settle()).toEqual(new Set([fixed.text]));
  expect(thread.isResolved).toBe(false);
});
