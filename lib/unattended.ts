// The contract for a review nobody is watching: requests are refused, time is
// bounded, and evidence that could not be read ends the review `incomplete`.

/** How long one reviewer may work, from its first turn through every stage, retry and repair. */
export const REVIEW_DEADLINE_MS = 15 * 60_000;
export const DEADLINE_DETAIL = `the review did not finish within ${REVIEW_DEADLINE_MS / 60_000} minutes`;

export const REFUSAL_ACK = "Refused requests: required evidence read another way";
const ACK_LINE = /^[\s>*_`-]*refused requests:\s*required evidence read another way[\s.*_`]*$/i;

/** Splits off the reviewer's statement that a refused request cost it no evidence. */
export function splitRefusalAck(finalMessage: string | null): { acknowledged: boolean; message: string | null } {
  const lines = (finalMessage ?? "").trimStart().split(/\r?\n/);
  if (!ACK_LINE.test(lines[0]!)) return { acknowledged: false, message: finalMessage };
  return { acknowledged: true, message: lines.slice(1).join("\n").trimStart() };
}

export interface PendingRequest {
  id: string;
  threadId: string;
  status: string;
  payload: { kind: string; reason?: string | null; availableDecisions?: readonly string[]; subject?: { kind?: string; command?: string | null } | null };
}

/** One bounded line naming what was refused, for the run's detail. */
export function describeRequest({ payload }: PendingRequest): string {
  const subject = payload.subject?.command ?? payload.reason ?? payload.subject?.kind ?? "";
  return `${payload.kind.replace(/_/g, " ")}${subject === "" ? "" : `: ${subject.replace(/\s+/g, " ").trim()}`}`.slice(0, 200);
}

export function unattendedInstructions(): string {
  return `## UNATTENDED RUN

No person watches this review. SlopCop refuses every approval request and every
question at once, including those from subagents, and stops the review ${REVIEW_DEADLINE_MS / 60_000} minutes
after it started.

- Read long output from Git in small parts (\`--stat\` first, then per path or line
  range). Do not save output to a file outside the worktree and open it again.
- Do not repeat a refused request. Read the same evidence another way.
- Give each subagent these rules, and have it report every refused request to you.
- If a request was refused and you still read all required evidence, make this the
  first line of your final message. SlopCop removes it before it reads the rest:

      ${REFUSAL_ACK}

- If any required diff, base or source stays unreadable, end with
  \`Review incomplete: <what could not be read>\` and nothing else. Never report a
  clean review without that evidence.`;
}

/** For a format-repair turn, whose message is read on its own. */
export const REPAIR_ACK_NOTE = `If your previous message started with \`${REFUSAL_ACK}\`, keep that line first.`;
