// GitHub Checks API — the merge-box row next to CI.
//
// Start before spawn: thread.idle / thread.failed already run finishRun
// concurrently. Complete prefers start's POST id: the check-run list can
// lag, which would leave that in_progress row unpatched.
import type { GhClient } from "./gh";
import type { GateRunStatus, RunStatus } from "./types";

export const CHECK_NAME = "SlopCop";
const MAX_CHECK_SUMMARY_CHARS = 60_000;

export type CheckConclusion =
  | "success"
  | "failure"
  | "neutral"
  | "cancelled";

export type CheckRequest = GhClient["request"];

export interface StartCheckInput {
  repo: string;
  sha: string;
  runId: string;
  ruleName: string;
  prNumber: number;
}

export interface CompleteCheckInput extends StartCheckInput {
  status: RunStatus;
  commentCount: number;
  detail: string | null;
  checkRunId?: number | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function prUrl(repo: string, prNumber: number): string {
  return `https://github.com/${repo}/pull/${prNumber}`;
}

/**
 * Posted reviews are `success` even with findings: the comments are the
 * findings. A red X would block merges the way required CI does, and it is
 * reserved for a review that produced a result and then failed on it — a run
 * that never reached a verdict is `cancelled`, which is what GitHub shows for
 * work that stopped.
 */
export function conclusionFor(status: RunStatus): CheckConclusion | null {
  switch (status) {
    case "commented":
    case "commented_partial":
    case "commented_unmarked":
    case "no_pr_changes":
      return "success";
    case "no_comment":
    case "commented_unattributed":
    case "skipped":
      return "neutral";
    case "failed":
      return "failure";
    case "cancelled":
    case "incomplete":
      return "cancelled";
    case "waiting":
    case "shadowed":
    case "dispatched":
    case "reviewing":
      return null;
  }
}

export function outputFor(input: CompleteCheckInput): {
  title: string;
  summary: string;
} {
  const { status, ruleName, prNumber, commentCount, detail } = input;
  const extra = detail !== null && detail.length > 0 ? `\n\n${detail}` : "";
  switch (status) {
    case "commented":
      return {
        title: "Review posted",
        summary: `SlopCop finished \`${ruleName}\` on PR #${prNumber} and posted ${commentCount} comment(s).${extra}`,
      };
    case "commented_partial":
    case "commented_unmarked":
      return {
        title: "Review posted with attribution drift",
        summary: `SlopCop posted on PR #${prNumber}, but some comments were missing the required marker.${extra}`,
      };
    case "no_comment":
      return {
        title: "Review finished without a comment",
        summary: `SlopCop ran \`${ruleName}\` on PR #${prNumber} but posted nothing.${extra}`,
      };
    case "no_pr_changes":
      return {
        title: "No PR-owned changes",
        summary: detail ?? "No PR-owned changes since the last verified review.",
      };
    case "commented_unattributed":
      return {
        title: "Review not attributable",
        summary: `A comment landed on PR #${prNumber} but could not be proven as SlopCop's.${extra}`,
      };
    case "skipped":
      return {
        title: "Review skipped",
        summary: `SlopCop did not run \`${ruleName}\` on PR #${prNumber}.${extra}`,
      };
    case "failed":
      return {
        title: "Review failed",
        summary: `SlopCop failed while reviewing PR #${prNumber} with \`${ruleName}\`.`,
      };
    case "cancelled":
    case "incomplete":
      return {
        title: status === "incomplete" ? "Review incomplete" : "Review cancelled",
        summary: `SlopCop did not reach a verdict for \`${ruleName}\` on PR #${prNumber}; ${commentCount > 0 ? `${commentCount} comment(s) recorded, review incomplete.` : "no findings recorded."}${extra}`,
      };
    default:
      return {
        title: "SlopCop",
        summary: `Rule \`${ruleName}\` on PR #${prNumber}: ${status}.${extra}`,
      };
  }
}

function checkId(value: unknown): number | null {
  const id = asRecord(value).id;
  return typeof id === "number" ? id : null;
}

async function findCheckRunId(
  request: CheckRequest,
  input: Pick<StartCheckInput, "repo" | "sha" | "runId">,
  checkName = CHECK_NAME,
): Promise<number | null> {
  const payload = await request(
    "GET",
    `repos/${input.repo}/commits/${input.sha}/check-runs?check_name=${encodeURIComponent(checkName)}&filter=all&per_page=100`,
  );
  const rows = asRecord(payload).check_runs;
  if (!Array.isArray(rows)) return null;
  const ours = rows.filter(
    (row) => asRecord(row).external_id === input.runId,
  );
  const inProgress = ours.find(
    (row) => ["in_progress", "queued"].includes(String(asRecord(row).status)),
  );
  return checkId(inProgress ?? ours[0] ?? null);
}

export async function startCheckRun(
  request: CheckRequest,
  input: StartCheckInput,
  options: { queued?: boolean; checkRunId?: number | null; recover?: boolean } = {},
): Promise<number | null> {
  const id = options.checkRunId ?? (options.recover ? await findCheckRunId(request, input) : null);
  if (options.queued && id !== null) return id;
  const body = {
    name: CHECK_NAME,
    status: options.queued ? "queued" : "in_progress",
    details_url: prUrl(input.repo, input.prNumber),
    ...(options.queued ? {} : { started_at: new Date().toISOString() }),
    output: options.queued
      ? { title: "Waiting to settle", summary: `SlopCop is waiting for the head of PR #${input.prNumber} to settle before running \`${input.ruleName}\`.` }
      : { title: "Reviewing", summary: `SlopCop is running \`${input.ruleName}\` on PR #${input.prNumber}.` },
  };
  if (id !== null) {
    await request("PATCH", `repos/${input.repo}/check-runs/${id}`, body);
    return id;
  }
  const created = await request("POST", `repos/${input.repo}/check-runs`, {
    ...body, head_sha: input.sha, external_id: input.runId,
  });
  return checkId(created);
}

export async function completeCheckRun(
  request: CheckRequest,
  input: CompleteCheckInput,
): Promise<void> {
  const conclusion = conclusionFor(input.status);
  if (conclusion === null) return;

  const at = new Date().toISOString();
  const body = {
    name: CHECK_NAME,
    status: "completed",
    conclusion,
    completed_at: at,
    details_url: prUrl(input.repo, input.prNumber),
    output: outputFor(input),
  };

  const existing = input.checkRunId ?? (await findCheckRunId(request, input));
  if (existing !== null) {
    await request(
      "PATCH",
      `repos/${input.repo}/check-runs/${existing}`,
      body,
    );
    return;
  }

  await request("POST", `repos/${input.repo}/check-runs`, {
    ...body,
    head_sha: input.sha,
    external_id: input.runId,
    started_at: at,
  });
}

export interface StartGateCheckInput {
  checkName: string;
  repo: string;
  sha: string;
  runId: string;
  prNumber: number;
  reuseExisting?: boolean;
}

export interface CompleteGateCheckInput extends StartGateCheckInput {
  status: GateRunStatus;
  exitCode: number | null;
  outputText: string;
  checkRunId?: number | null;
}

export function gateConclusionFor(status: GateRunStatus): CheckConclusion | null {
  switch (status) {
    case "passed":
      return "success";
    case "failed":
      return "failure";
    case "error":
      return "cancelled";
    case "running":
    case "skipped":
      return null;
  }
}

export function gateOutputFor(input: CompleteGateCheckInput): {
  title: string;
  summary: string;
} {
  const trimmed = input.outputText.trim();
  const clipped =
    trimmed.length > MAX_CHECK_SUMMARY_CHARS
      ? `${trimmed.slice(0, MAX_CHECK_SUMMARY_CHARS)}\n… [truncated]`
      : trimmed;
  const block = clipped.length > 0 ? `\n\n\`\`\`text\n${clipped.replace(/```/g, "'''")}\n\`\`\`` : "";
  switch (input.status) {
    case "passed":
      return {
        title: "Check passed",
        summary: `\`${input.checkName}\` passed on PR #${input.prNumber}.${block}`,
      };
    case "failed":
      return {
        title: `Check failed${input.exitCode === null ? "" : ` (exit ${input.exitCode})`}`,
        summary: `\`${input.checkName}\` failed on PR #${input.prNumber}.${block}`,
      };
    default:
      return {
        title: "Check cancelled",
        summary: `\`${input.checkName}\` could not complete on PR #${input.prNumber}.${block}`,
      };
  }
}

export async function startGateCheckRun(
  request: CheckRequest,
  input: StartGateCheckInput,
): Promise<number | null> {
  if (input.reuseExisting === true) {
    const prior = await findCheckRunId(request, input, input.checkName);
    if (prior !== null) return prior;
  }
  const created = await request("POST", `repos/${input.repo}/check-runs`, {
    name: input.checkName,
    head_sha: input.sha,
    status: "in_progress",
    external_id: input.runId,
    details_url: prUrl(input.repo, input.prNumber),
    started_at: new Date().toISOString(),
    output: {
      title: "Running check",
      summary: `Running \`${input.checkName}\` on PR #${input.prNumber}.`,
    },
  });
  return checkId(created);
}

export async function completeGateCheckRun(
  request: CheckRequest,
  input: CompleteGateCheckInput,
): Promise<void> {
  const conclusion = gateConclusionFor(input.status);
  if (conclusion === null) return;

  const at = new Date().toISOString();
  const body = {
    name: input.checkName,
    status: "completed",
    conclusion,
    completed_at: at,
    details_url: prUrl(input.repo, input.prNumber),
    output: gateOutputFor(input),
  };

  const existing =
    input.checkRunId ??
    (await findCheckRunId(request, input, input.checkName));
  if (existing !== null) {
    await request("PATCH", `repos/${input.repo}/check-runs/${existing}`, body);
    return;
  }

  await request("POST", `repos/${input.repo}/check-runs`, {
    ...body,
    head_sha: input.sha,
    external_id: input.runId,
    started_at: at,
  });
}
