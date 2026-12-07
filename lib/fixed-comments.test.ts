import { expect, it, vi } from "vitest";
import { parseFindingBullet } from "./carry";
import { toPullRequest } from "./gh";
import { decorateBody, fixedAt } from "./marker";
import { markFixedComments } from "./fixed-comments";

const opening = "a".repeat(40);
const head = "b".repeat(40);
const rule = "review";
const fixed = parseFindingBullet(`- \`src/a.ts:2\` — **Reject missing rows.** Fixed: see \`${head}:src/a.ts:2\`.`)!;
const body = decorateBody("**Reject missing rows.**", "inline", { rule, run: "earlier", sha: opening, kind: "inline" });

function setup(options: {
  login?: string; author?: string; shadow?: boolean; latest?: string; reply?: boolean; recorded?: boolean
} = {}) {
  const login = options.login ?? "example[bot]";
  const row = {
    id: "42", body, user: { login: options.author ?? login }, in_reply_to_id: options.reply ? "13" : null,
    pull_request_url: "https://api.github.com/repos/acme/widgets/pulls/10",
  };
  const request = vi.fn(async (method: string, endpoint: string, payload?: unknown) => {
    expect(endpoint).toBe("repos/acme/widgets/pulls/comments/42");
    if (method === "PATCH") row.body = (payload as { body: string }).body;
    return row;
  });
  const getPullRequest = vi.fn(async () => toPullRequest({ head: { sha: options.latest ?? head } }));
  const settle = () => markFixedComments({
    gh: { request, getPullRequest }, repo: "acme/widgets", prNumber: 10, rule, login, head, runId: "current",
    inline: [{ id: "42", body: row.body, path: "src/a.ts", line: 10, author: row.user.login, createdAt: 1, url: null,
      ...(row.in_reply_to_id === null ? {} : { inReplyTo: row.in_reply_to_id }) }],
    fixed: [fixed], shadow: options.shadow ?? false, isRecordedInline: () => options.recorded ?? true, onError: vi.fn(),
  });
  return { settle, row, request };
}

it.each(["example[bot]", "example"])("edits the recorded SlopCop root as %s and does not repeat the edit", async login => {
  const { settle, row, request } = setup({ login });
  expect(await settle()).toEqual(new Set([fixed.text]));
  expect(fixedAt(row.body)).toBe(head);
  expect(row.body).toContain("Fixed in `bbbbbbbbbbbb`");
  expect(await settle()).toEqual(new Set([fixed.text]));
  expect(request.mock.calls.filter(call => call[0] === "PATCH")).toHaveLength(1);
});

it.each([{ author: "human" }, { latest: "c".repeat(40) }, { reply: true }, { recorded: false }])(
  "does not edit an unowned comment, a reply, or a stale finding: %j", async options => {
    const { settle, row } = setup(options);
    await settle();
    expect(row.body).toBe(body);
  },
);

it("checks the real comment shape in shadow mode without changing GitHub", async () => {
  const { settle, row } = setup({ shadow: true });
  expect(await settle()).toEqual(new Set([fixed.text]));
  expect(row.body).toBe(body);
});
