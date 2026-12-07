import { findingKey, inlineFinding, type CarriedFinding } from "./carry";
import type { GhClient, GhComment } from "./gh";
import { hasCanonicalMarker, markerBelongsToRule, parseMarker } from "./marker";

interface ReviewThread {
  id: string;
  isResolved: boolean;
  viewerCanResolve: boolean;
  root: { fullDatabaseId: string | number; replyTo: { id: string } | null; author: { __typename: string; login: string } | null } | undefined;
}

interface ReviewThreadPage {
  data?: { repository?: { pullRequest?: { reviewThreads?: {
    nodes: {
      id: string;
      isResolved: boolean;
      viewerCanResolve: boolean;
      comments: { nodes: NonNullable<ReviewThread["root"]>[] };
    }[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  } } } };
}

const reviewThreadsQuery = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved viewerCanResolve
          comments(first: 1) { nodes { fullDatabaseId replyTo { id } author { __typename login } } }
        }
      }
    }
  }
}`;

async function listReviewThreads(gh: Pick<GhClient, "request">, repo: string, number: number) {
  const [owner, name] = repo.split("/");
  const threads: ReviewThread[] = [];
  let cursor: string | null = null;
  for (;;) {
    const response = await gh.request("POST", "graphql", {
      query: reviewThreadsQuery, variables: { owner, name, number, cursor },
    }) as ReviewThreadPage;
    const page = response?.data?.repository?.pullRequest?.reviewThreads;
    if (!page) throw new Error("GitHub did not return PR review threads");
    for (const { comments, ...thread } of page.nodes) threads.push({ ...thread, root: comments.nodes[0] });
    if (!page.pageInfo.hasNextPage) return threads;
    const next = page.pageInfo.endCursor;
    if (next === null || next === cursor) throw new Error("GitHub returned an invalid review-thread cursor");
    cursor = next;
  }
}

function isBotRoot(thread: ReviewThread | undefined, login: string): thread is ReviewThread {
  const root = thread?.root;
  return root?.replyTo === null && root.author?.__typename === "Bot" &&
    root.author.login === login.replace(/\[bot\]$/i, "");
}

/** GitHub is authoritative when an old summary said fixed but the thread is (re)opened. */
export async function restoreOpenInlineFindings(options: {
  gh: Pick<GhClient, "request">;
  repo: string;
  prNumber: number;
  rule: string;
  runId: string;
  login: string;
  inline: GhComment[];
  carried: CarriedFinding[];
}): Promise<CarriedFinding[]> {
  const { inline, rule, runId, login, carried } = options;
  const existing = new Set(carried.map(findingKey));
  const missing = new Map<string, CarriedFinding>();
  for (const comment of inline) {
    const source = botFinding(comment, rule, login, runId);
    if (source !== null && !existing.has(findingKey(source))) missing.set(comment.id, source);
  }
  if (missing.size === 0) return carried;
  const threads = await listReviewThreads(options.gh, options.repo, options.prNumber);
  const restored = [...carried];
  for (const thread of threads) {
    const source = missing.get(String(thread.root?.fullDatabaseId));
    if (source === undefined || thread.isResolved !== false || !isBotRoot(thread, login)) continue;
    const key = findingKey(source);
    if (existing.has(key)) continue;
    existing.add(key);
    restored.push(source);
  }
  return restored;
}

function botFinding(comment: GhComment, rule: string, login: string, runId: string): CarriedFinding | null {
  if (comment.author !== login) return null;
  const marker = parseMarker(comment.body);
  if (marker?.kind !== "inline" || marker.run === runId || !markerBelongsToRule(marker, rule) ||
      !hasCanonicalMarker(comment.body, { ...marker, kind: "inline" })) return null;
  const finding = inlineFinding(comment, rule);
  return finding === null ? null : { ...finding, originSha: marker.sha };
}

/** Match the REST finding to a GitHub thread root, never to an authored reply. */
function earlierInlineKeys(options: {
  inline: GhComment[]; rule: string; runId: string; head: string; login: string;
}): Map<string, string[]> {
  const matches = new Map<string, string[]>();
  for (const comment of options.inline) {
    const finding = botFinding(comment, options.rule, options.login, options.runId);
    if (finding === null || finding.originSha === options.head) continue;
    const key = findingKey(finding);
    const roots = matches.get(key) ?? [];
    roots.push(comment.id);
    matches.set(key, roots);
  }
  return matches;
}

const resolveMutation = `mutation($id: ID!) {
  resolveReviewThread(input: {threadId: $id}) { thread { id isResolved } }
}`;

/** Returns only resolutions safe to include in the published review. */
export async function settleReviewThreads(options: {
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
  onError: (error: unknown) => void;
}): Promise<Set<string>> {
  const { gh, repo, prNumber, head, login } = options;
  const earlier = earlierInlineKeys(options);
  const accepted = new Set(options.fixed.filter(item => !earlier.has(findingKey(item))).map(item => item.text));
  if (options.fixed.length === 0) return accepted;
  try {
    const current = await gh.getPullRequest(repo, prNumber);
    if (current.headRefOid !== head || current.isClosed) return new Set();
    if (accepted.size === options.fixed.length) return accepted;
    const threads = await listReviewThreads(gh, repo, prNumber);
    const byRoot = new Map(threads.map(thread => [String(thread.root?.fullDatabaseId), thread]));
    for (const finding of options.fixed) {
      const roots = earlier.get(findingKey(finding));
      if (roots?.length !== 1) continue;
      const thread = byRoot.get(roots[0]);
      if (!isBotRoot(thread, login)) continue;
      const current = await gh.getPullRequest(repo, prNumber);
      if (current.headRefOid !== head || current.isClosed) return new Set();
      if (thread.isResolved) {
        accepted.add(finding.text);
        continue;
      }
      if (thread.viewerCanResolve !== true) {
        options.onError(new Error(`GitHub does not permit this identity to resolve SlopCop thread ${thread.id}`));
        continue;
      }
      if (!options.shadow) {
        const response = await gh.request("POST", "graphql", {
          query: resolveMutation, variables: { id: thread.id },
        }) as { data?: { resolveReviewThread?: { thread?: { id: string; isResolved: boolean } } } };
        const resolved = response?.data?.resolveReviewThread?.thread;
        if (resolved?.id !== thread.id || resolved.isResolved !== true) {
          options.onError(new Error(`GitHub did not confirm resolution of SlopCop thread ${thread.id}`));
          continue;
        }
      }
      accepted.add(finding.text);
    }
  } catch (error) {
    options.onError(error);
  }
  return accepted;
}
