import { spawnSync } from "node:child_process";
import { Pool } from "pg";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");

console.log("Seeding committed payout matching fixtures for independent PostgreSQL sessions.");
const seed = spawnSync(
  "psql",
  [
    databaseUrl,
    "-v",
    "payout_match_concurrency_seed=true",
    "-f",
    "../../database/tests/0075_merchant_payout_provider_outbox.integration.sql",
  ],
  { stdio: "inherit", timeout: 30_000 },
);
if (seed.error) throw seed.error;
if (seed.status !== 0) {
  throw new Error(`Could not seed payout bank matching concurrency fixture (exit ${seed.status}, signal ${seed.signal ?? "none"})`);
}

const pool = new Pool({
  connectionString: databaseUrl,
  max: 4,
  connectionTimeoutMillis: 5_000,
  query_timeout: 20_000,
  statement_timeout: 20_000,
  application_name: "payout-bank-match-concurrency",
});
const blocker = await pool.connect();
const first = await pool.connect();
const second = await pool.connect();

try {
  console.log("Acquiring the payout outbox row lock before launching two independent matches.");
  await blocker.query("BEGIN");
  await blocker.query(
    "SELECT id FROM merchant_payout_provider_outbox WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
    ["payout-outbox-tenant", "payout-outbox-row"],
  );

  await first.query("BEGIN");
  await second.query("BEGIN");

  // Commit each matching transaction as soon as its function call completes.
  // The second matcher must acquire the outbox row lock after the first commits;
  // awaiting both queries before either commit would deadlock.
  const firstMatch = first.query(
    "SELECT evaluate_merchant_payout_bank_statement_match($1,$2,$3,$4) AS id",
    ["payout-bank-concurrent-match-a", "payout-outbox-tenant", "payout-bank-statement-row-1", "finance-matcher-a"],
  ).then(async (result) => {
    await first.query("COMMIT");
    return result;
  });
  const secondMatch = second.query(
    "SELECT evaluate_merchant_payout_bank_statement_match($1,$2,$3,$4) AS id",
    ["payout-bank-concurrent-match-b", "payout-outbox-tenant", "payout-bank-statement-row-duplicate-payout", "finance-matcher-b"],
  ).then(async (result) => {
    await second.query("COMMIT");
    return result;
  });

  console.log("Waiting for both matching sessions to queue on the same payout row lock.");
  const waitDeadline = Date.now() + 10_000;
  let waiting = 0;
  while (Date.now() < waitDeadline) {
    const result = await blocker.query(
      `SELECT count(*)::int AS count
       FROM pg_stat_activity
       WHERE datname=current_database()
         AND wait_event_type='Lock'
         AND application_name='payout-bank-match-concurrency'
         AND query ILIKE '%evaluate_merchant_payout_bank_statement_match%'`,
    );
    waiting = result.rows[0]?.count ?? 0;
    if (waiting >= 2) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (waiting < 2) {
    const activity = await blocker.query(
      `SELECT application_name, state, wait_event_type, wait_event, left(query, 180) AS query
       FROM pg_stat_activity
       WHERE datname=current_database()
         AND application_name='payout-bank-match-concurrency'`,
    );
    throw new Error(`Expected both matching transactions to wait on the payout row lock; observed ${waiting}. Sessions: ${JSON.stringify(activity.rows)}`);
  }

  console.log("Both sessions are blocked as expected; releasing the blocker.");
  await blocker.query("COMMIT");
  const [firstResult, secondResult] = await Promise.all([firstMatch, secondMatch]);
  await Promise.all([first.query("COMMIT"), second.query("COMMIT")]);

  const matches = await pool.query(
    `SELECT id, outcome, exception_code, matched_outbox_id
     FROM merchant_payout_bank_statement_matches
     WHERE tenant_id=$1
       AND id IN ('payout-bank-concurrent-match-a','payout-bank-concurrent-match-b')`,
    ["payout-outbox-tenant"],
  );
  const matched = matches.rows.filter((row) => row.outcome === "matched");
  const duplicates = matches.rows.filter(
    (row) => row.outcome === "exception" && row.exception_code === "duplicate_payout_match",
  );

  if (matches.rowCount !== 2 || matched.length !== 1 || duplicates.length !== 1) {
    throw new Error(`Unexpected concurrent match outcomes: ${JSON.stringify(matches.rows)}`);
  }
  if (matched[0].matched_outbox_id !== "payout-outbox-row") {
    throw new Error("Concurrent match selected an unexpected payout outbox row");
  }
  if (firstResult.rows[0]?.id !== "payout-bank-concurrent-match-a"
      || secondResult.rows[0]?.id !== "payout-bank-concurrent-match-b") {
    throw new Error("Concurrent matching did not return the persisted match IDs");
  }

  console.log("Concurrent payout bank matching serialized correctly: one match and one duplicate exception.");
} finally {
  await Promise.allSettled([blocker.query("ROLLBACK"), first.query("ROLLBACK"), second.query("ROLLBACK")]);
  blocker.release();
  first.release();
  second.release();
  await pool.end();
}
