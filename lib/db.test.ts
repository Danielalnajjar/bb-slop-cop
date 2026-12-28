import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { createStore, MIGRATIONS } from "./db";

it("resumes reviews queued before review bases were recorded without their cached inputs", () => {
  // The schema as PR #31 left it: every statement before the five PR #32 appended
  // and the scope note added after them.
  const db = new Database(":memory:");
  const split = MIGRATIONS.findIndex(sql => sql.includes("ADD COLUMN was_draft")) + 1;
  const before = MIGRATIONS.slice(0, split);
  for (const sql of before) db.exec(sql);
  db.prepare(`INSERT INTO runs (id, rule_id, rule_name, repo, pr_number, pr_title, pr_author, head_sha, status, mode, started_at)
    VALUES ('run_queued', 'rule_1', 'rule', 'acme/widgets', 7, 't', 'dana', ?, 'waiting', 'live', 1)`).run("b".repeat(40));
  db.prepare(`INSERT INTO review_provisioning (run_id, host_id, waiting_options) VALUES ('run_queued', 'host_a', ?)`)
    .run(JSON.stringify({
      trigger: "new_commits",
      reviewInputs: {
        baseRefOid: "7".repeat(40), previousVerifiedHead: "a".repeat(40),
        incremental: { tree: "d".repeat(40), patch: { type: "localFile", path: "p.patch" }, projectId: "project" },
      },
    }));
  for (const sql of MIGRATIONS.slice(split)) db.exec(sql);
  const store = createStore(db as never);
  expect(store.listProvisioning()).toEqual([
    expect.objectContaining({ hostId: "host_a", waiting: { trigger: "new_commits" } }),
  ]);
  store.insertRun({
    id: "run_prev",
    ruleId: "rule_1",
    ruleName: "rule",
    repo: "acme/widgets",
    prNumber: 7,
    prTitle: "t",
    prAuthor: "dana",
    headSha: "a".repeat(40),
    status: "commented",
    mode: "live",
    detail: null,
    scopeNote: null,
    previousVerifiedHead: null,
    threadId: null,
    commentCount: 1,
    startedAt: 2,
    finishedAt: 3,
  });
  store.insertRun({
    id: "run_follow",
    ruleId: "rule_1",
    ruleName: "rule",
    repo: "acme/widgets",
    prNumber: 7,
    prTitle: "t",
    prAuthor: "dana",
    headSha: "c".repeat(40),
    status: "commented_partial",
    mode: "live",
    detail: null,
    scopeNote: null,
    previousVerifiedHead: "a".repeat(40),
    threadId: null,
    commentCount: 1,
    startedAt: 4,
    finishedAt: 5,
  });
  expect(store.getRun("run_follow")?.previousVerifiedHead).toBe("a".repeat(40));
  expect(store.latestVerifiedReview("rule_1", "acme/widgets", 7)).toEqual({
    id: "run_follow",
    ruleName: "rule",
    headSha: "c".repeat(40),
    baseSha: null,
    status: "commented_partial",
    finishedAt: 5,
  });
});

it("uses partial indexes for hot-poll run, provisioning, and commit-review queries", () => {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS) db.exec(sql);
  // Idempotent re-application of the appended index migrations.
  for (const sql of MIGRATIONS.filter(sql => sql.startsWith("CREATE INDEX IF NOT EXISTS"))) db.exec(sql);

  const insertRun = db.prepare(
    `INSERT INTO runs (id, rule_id, rule_name, repo, pr_number, head_sha, status, mode, detail, started_at, finished_at)
     VALUES (?, 'rule_1', 'rule', 'acme/widgets', 1, 'abc', ?, 'live', ?, ?, ?)`,
  );
  db.transaction(() => {
    for (let i = 0; i < 500; i++) insertRun.run(`done_${i}`, "commented", null, i, i + 1);
    insertRun.run("active_1", "reviewing", null, 501, null);
    insertRun.run("waiting_active", "waiting", null, 502, null);
    insertRun.run("waiting_queued", "waiting", null, 503, null);
    insertRun.run("cleanup_skip", "skipped", null, 504, null);
    insertRun.run("cleanup_cancel", "cancelled", "superseded by newer head def", 505, null);
    insertRun.run("not_cleanup_cancel", "cancelled", "manual", 506, null);
    db.prepare(`INSERT INTO review_provisioning (run_id, host_id, waiting_options) VALUES ('waiting_active', 'h1', NULL)`).run();
    db.prepare(`INSERT INTO review_provisioning (run_id, host_id, waiting_options) VALUES ('waiting_queued', 'h1', '{}')`).run();
    db.prepare(`INSERT INTO review_provisioning (run_id, host_id, waiting_options) VALUES ('done_0', 'h1', NULL)`).run();
  })();

  const store = createStore(db as never);
  expect(store.listUnfinishedRuns().map((r) => r.id)).toEqual([
    "done_0",
    "active_1",
    "waiting_active",
    "cleanup_skip",
    "cleanup_cancel",
    "not_cleanup_cancel",
  ]);
  expect(store.listReviewCleanupRuns().map((r) => r.id).sort()).toEqual([
    "cleanup_cancel",
    "cleanup_skip",
  ]);

  const plans: { sql: string; params?: unknown[] }[] = [];
  const storeWithExplain = createStore({
    transaction: db.transaction.bind(db),
    prepare(sql: string) {
      plans.push({ sql });
      return db.prepare(sql);
    },
  } as never);
  storeWithExplain.listUnfinishedRuns();
  storeWithExplain.listReviewCleanupRuns();
  const explain = (sql: string, params: unknown[] = []) =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[])
      .map((row) => row.detail);

  const unfinishedPlan = explain(plans[0]!.sql);
  expect(unfinishedPlan.some((d) => d.includes("idx_runs_unfinished"))).toBe(true);
  expect(unfinishedPlan.some((d) => d.includes("idx_review_provisioning_active"))).toBe(true);
  expect(unfinishedPlan.some((d) => d === "SCAN runs")).toBe(false);

  const cleanupPlan = explain(plans[1]!.sql, ["superseded by newer head %", "cancelled by operator while waiting"]);
  expect(cleanupPlan.some((d) => d.includes("idx_runs_unfinished"))).toBe(true);
  expect(cleanupPlan.some((d) => d === "SCAN runs")).toBe(false);

  const commitRunningPlan = explain(`SELECT * FROM commit_reviews WHERE status = 'running'`);
  expect(commitRunningPlan.some((d) => d.includes("idx_commit_reviews_running"))).toBe(true);
});
