// Pure rule evaluation: does this PR match this rule, and if not, why not?
//
// Every rejection carries a human-readable reason, because "why didn't SlopCop
// review my PR?" is the question this plugin will be asked most often. The
// reasons surface in `bb slopcop check` and on skipped runs in the panel.
import {
  TRUSTED_ASSOCIATIONS,
  type AuthorAssociation,
  type Condition,
  type PullRequest,
  type Rule,
  type Trigger,
} from "./types";

/**
 * Which triggers a PR fires on this poll pass.
 *
 * The subtlety is telling a genuinely new PR apart from one that merely existed
 * before SlopCop started watching the repo. Both look like "never seen before",
 * so a naive first-sighting-is-not-a-trigger rule silently ignores every PR
 * opened directly as ready-for-review — which is most of them. The per-repo
 * `bootstrapped` watermark resolves it: the first pass over a repo records the
 * backlog without firing, and everything unseen after that is genuinely new.
 */
export function computeTriggers(input: {
  seen: { headSha: string; wasDraft: boolean } | null;
  isDraft: boolean;
  headSha: string;
  repoBootstrapped: boolean;
}): Trigger[] {
  if (input.isDraft) return [];
  const { seen } = input;
  if (seen === null) {
    // Unseen during the bootstrap pass = pre-existing backlog, not a trigger.
    return input.repoBootstrapped ? ["ready_for_review"] : [];
  }
  if (seen.wasDraft) return ["ready_for_review"];
  return seen.headSha !== input.headSha ? ["new_commits"] : [];
}

export type MatchResult =
  | { matched: true }
  | { matched: false; reason: string; blockedByTrust?: boolean };

/**
 * Glob matching for paths and branch names.
 * `**` crosses separators, `*` and `?` do not.
 */
export function matchGlob(pattern: string, value: string): boolean {
  let expression = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    // `/**` makes the whole tail optional so `src/auth/**` matches the
    // directory `src/auth` itself, not only files beneath it.
    if (char === "/" && pattern[index + 1] === "*" && pattern[index + 2] === "*") {
      expression += "(?:/.*)?";
      index += 2;
      continue;
    }
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        expression += ".*";
        index += 1;
        // `**/` may also match nothing at all, so `**/x.ts` matches `x.ts`.
        if (pattern[index + 1] === "/") index += 1;
      } else {
        expression += "[^/]*";
      }
    } else if (char === "?") {
      expression += "[^/]";
    } else {
      expression += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${expression}$`).test(value);
}

function matchesAnyGlob(patterns: string[], value: string): boolean {
  return patterns.some((pattern) => matchGlob(pattern.trim(), value));
}

export function isTrustedAuthor(
  association: string,
  trust: Rule["authorTrust"],
): boolean {
  return (TRUSTED_ASSOCIATIONS[trust] as readonly string[]).includes(
    association,
  );
}

function describeCondition(condition: Condition): string {
  switch (condition.kind) {
    case "paths":
      return `no changed file matches ${condition.globs.join(", ")}`;
    case "base_branch":
      return `base branch is not ${condition.globs.join(", ")}`;
    case "has_label":
      return `missing required label ${condition.labels.join(", ")}`;
    case "missing_label":
      return `carries excluded label ${condition.labels.join(", ")}`;
    case "author":
      return `author is not in ${condition.logins.join(", ")}`;
    case "title_matches":
      return `title does not match /${condition.regex}/`;
    case "max_changed_files":
      return `changes more than ${condition.value} files`;
  }
}

function evaluateCondition(
  condition: Condition,
  pullRequest: PullRequest,
): boolean {
  switch (condition.kind) {
    case "paths":
      return pullRequest.files.some((file) =>
        matchesAnyGlob(condition.globs, file.path),
      );
    case "base_branch":
      return matchesAnyGlob(condition.globs, pullRequest.baseRefName);
    case "has_label":
      return pullRequest.labels.some((label) =>
        condition.labels.includes(label.name),
      );
    case "missing_label":
      return !pullRequest.labels.some((label) =>
        condition.labels.includes(label.name),
      );
    case "author":
      return condition.logins.includes(pullRequest.author?.login ?? "");
    case "title_matches":
      try {
        return new RegExp(condition.regex).test(pullRequest.title);
      } catch {
        // A malformed regex must not match everything by accident.
        return false;
      }
    case "max_changed_files":
      return pullRequest.files.length <= condition.value;
  }
}

/**
 * Evaluates a rule against a PR. Checks run cheapest-and-most-decisive first,
 * with the trust gate ahead of the conditions so the reason reported for an
 * untrusted PR is always the trust gate rather than an incidental path miss.
 * `includeDraft` lifts only the draft gate, for a caller that wants a draft
 * reviewed (`--include-draft`); trust and conditions still decide. Polling
 * never passes it. A run it starts counts for dedupe like any other run.
 */
export function evaluateRule(
  rule: Rule,
  pullRequest: PullRequest,
  trigger: Trigger,
  options: { includeDraft?: boolean } = {},
): MatchResult {
  if (!rule.enabled) {
    return { matched: false, reason: "rule is disabled" };
  }
  if (trigger !== "manual" && !rule.triggers.includes(trigger)) {
    return { matched: false, reason: `rule does not listen for ${trigger}` };
  }
  if (pullRequest.isDraft && options.includeDraft !== true) {
    return { matched: false, reason: "pull request is a draft" };
  }
  if (needsIsolation(rule)) {
    return { matched: false, blockedByTrust: true, reason: ISOLATION_REQUIRED };
  }
  if (!isTrustedAuthor(pullRequest.authorAssociation, rule.authorTrust)) {
    const login = pullRequest.author?.login ?? "unknown";
    return {
      matched: false,
      blockedByTrust: true,
      reason: `author @${login} is ${pullRequest.authorAssociation}, and this rule only reviews ${describeTrust(rule.authorTrust)}`,
    };
  }
  for (const condition of rule.conditions) {
    if (!evaluateCondition(condition, pullRequest)) {
      return { matched: false, reason: describeCondition(condition) };
    }
  }
  return { matched: true };
}

export function describeTrust(trust: Rule["authorTrust"]): string {
  switch (trust) {
    case "write_access":
      return "authors with write access (OWNER, MEMBER, COLLABORATOR)";
    case "past_contributors":
      return "authors with write access or a previously merged commit";
    case "anyone":
      return "any author";
  }
}

/**
 * An `anyone` rule reviews a stranger's code, and an agent can run commands in
 * every BB permission mode (full | auto | accept-edits). It may only run in a
 * fresh isolated VM (README, "Rules for any author"). SlopCop cannot start one
 * yet, so such a rule never starts a review, whatever its mode or `--force`.
 */
export function needsIsolation(rule: Pick<Rule, "authorTrust">): boolean {
  return rule.authorTrust === "anyone";
}

export const ISOLATION_REQUIRED =
  "a rule for any author needs an isolated disposable VM, which SlopCop cannot start yet; it never runs on a review machine";

/** Associations that would newly qualify if the trust level were loosened. */
export function wouldQualifyAt(
  association: AuthorAssociation | string,
  trust: Rule["authorTrust"],
): boolean {
  return isTrustedAuthor(association, trust);
}
