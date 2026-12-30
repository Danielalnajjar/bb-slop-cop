// Who is reviewing now. A review whose reviewer never starts, runs out of time or
// ends without a verdict goes on once with the rule's fallback reviewer. Commit
// reviews and PR runs share this record; its key is the review's own ID.
import type { Database } from "./db";
import type { Rule, ThreadRequest } from "./types";

/** How long a review thread may wait for its first turn while another reviewer is left. A normal start takes 5-15 seconds. */
export const START_LIMIT_MS = 90_000;
/** The same for the last reviewer, whose machine may still recover. */
export const LAST_START_LIMIT_MS = 5 * 60_000;
/** Ends the title of a fallback reviewer's thread, so a lookup by title never finds the reviewer it replaced. */
export const FALLBACK_TAG = " (fallback)";

/** What a reviewer was asked, so that the next one can be asked the same. */
export interface ReviewerBrief {
  title: string;
  prompt?: string;
  input?: unknown[];
}

export interface Attempt {
  attempt: 1 | 2;
  /** Provider and model, for the outcome's text. */
  reviewer: string;
  brief: ReviewerBrief;
  spawnedAt: number;
  /** When the current thread's first turn started; null while it still waits. */
  workingSince: number | null;
  /** Work time an earlier stage of this attempt used. */
  workedMs: number;
  /** What the first reviewer met, once a second one took over. */
  met: string | null;
}

export const reviewerName = (request: ThreadRequest): string => `${request.providerId} ${request.model}`;

/** The rule's agent request with its fallback reviewer in place of the first one. */
export function fallbackRequest(rule: Rule): ThreadRequest | null {
  if (rule.request === null || rule.fallback == null) return null;
  const { hostId, ...reviewer } = rule.fallback;
  return {
    projectId: rule.request.projectId,
    permissionMode: rule.request.permissionMode,
    environment: hostId === undefined ? rule.request.environment : {
      type: "provider", environmentProviderId: "git-worktree", machine: { type: "existing", hostId },
    },
    ...reviewer,
  };
}

type Row = Record<string, unknown>;
const BRIEF_KEPT_MS = 24 * 60 * 60_000;

export function createAttemptStore(db: Database) {
  return {
    get(id: string): Attempt | null {
      const row = db.prepare(`SELECT * FROM review_attempts WHERE review_id = ?`).get(id) as Row | undefined;
      return row === undefined ? null : {
        attempt: row.attempt === 2 ? 2 : 1,
        reviewer: String(row.reviewer),
        brief: JSON.parse(String(row.brief)) as ReviewerBrief,
        spawnedAt: Number(row.spawned_at),
        workingSince: row.working_since === null ? null : Number(row.working_since),
        workedMs: Number(row.worked_ms),
        met: row.met === null ? null : String(row.met),
      };
    },
    /** Records a stage's reviewer just before its thread is created. A later stage keeps the time already worked. */
    begin(id: string, reviewer: string, brief: ReviewerBrief, met: string | null = null, now = Date.now()): void {
      db.prepare(`UPDATE review_attempts SET brief = '{}' WHERE spawned_at < ? AND brief != '{}'`).run(now - BRIEF_KEPT_MS);
      db.prepare(
        `INSERT INTO review_attempts (review_id, attempt, reviewer, brief, spawned_at, met) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(review_id) DO UPDATE SET
           worked_ms = worked_ms + excluded.spawned_at - COALESCE(working_since, excluded.spawned_at),
           brief = excluded.brief, spawned_at = excluded.spawned_at, working_since = NULL`,
      ).run(id, met === null ? 1 : 2, reviewer, JSON.stringify(brief), now, met);
    },
    /** Starts the clock, unless another thread took over since `spawnedAt` was read. */
    started(id: string, spawnedAt: number, at: number): void {
      db.prepare(`UPDATE review_attempts SET working_since = ? WHERE review_id = ? AND spawned_at = ?`).run(at, id, spawnedAt);
    },
    /** Claims the one change of reviewer. False when it was already used. */
    goOn(id: string, reviewer: string, met: string, now = Date.now()): boolean {
      return (db.prepare(
        `UPDATE review_attempts SET attempt = 2, reviewer = ?, met = ?, spawned_at = ?, working_since = NULL, worked_ms = 0
         WHERE review_id = ? AND attempt = 1`,
      ).run(reviewer, met, now, id) as { changes: number }).changes > 0;
    },
  };
}
