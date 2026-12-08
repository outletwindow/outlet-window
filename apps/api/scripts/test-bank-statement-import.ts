import { createHash } from "node:crypto";
import { Pool } from "pg";
import { PostgresMerchantBankStatementImporter } from "../../../packages/domain/src/postgres-merchant-bank-statement-importer.js";

const databaseUrl=process.env.DATABASE_URL;
if(!databaseUrl) throw new Error("DATABASE_URL is required");

const pool=new Pool({
  connectionString:databaseUrl,max:3,connectionTimeoutMillis:5000,
  query_timeout:15000,statement_timeout:15000,
  application_name:"merchant-bank-statement-import-integration"
});
const csv=[
  "transaction_id,direction,amount,currency,booked_at,bank_reference",
  "import-bank-tx-001,debit,50.25,SAR,2026-11-26T11:00:00Z,provider-payout-ref-1"
].join("\n");
const bytes=new TextEncoder().encode(csv);
const sourceSha256=createHash("sha256").update(bytes).digest("hex");
const importer=new PostgresMerchantBankStatementImporter(pool);
const fixtureTenantId="payout-outbox-tenant";
const fixtureBankAccountId="payout-outbox-bank-cash";
const commonBase={
  actorId:"finance-import-integration",actorRole:"finance" as const,
  periodStartUtc:"2026-11-01T00:00:00Z",periodEndUtc:"2026-12-01T00:00:00Z",
  sourceFilename:"sanitized-bank-statement.csv",bytes,
  columns:{transactionId:"transaction_id",direction:"direction",amount:"amount",
    currency:"currency",bookedAt:"booked_at",bankReference:"bank_reference"},
  currencyMinorUnits:{SAR:2}
};

try {
  const fixture=await pool.query<{id:string}>(
    `SELECT m.id
     FROM merchant_payout_bank_account_mappings m
     JOIN financial_accounts bank
       ON bank.tenant_id=m.tenant_id AND bank.id=m.bank_account_id AND bank.currency=m.currency
     JOIN financial_accounts clearing
       ON clearing.tenant_id=m.tenant_id AND clearing.id=m.payout_clearing_account_id AND clearing.currency=m.currency
     WHERE m.tenant_id=$1 AND m.bank_account_id=$2 AND m.currency='SAR'
       AND bank.is_active AND clearing.is_active`,
    [fixtureTenantId,fixtureBankAccountId]
  );
  if(fixture.rowCount!==1||!fixture.rows[0]) throw new Error("bank_statement_import_fixture_missing_run_payout_outbox_seed_first");
  const common={...commonBase,mappingId:fixture.rows[0].id};

  const imported=await importer.import(common);
  if(imported.outcome!=="imported"||imported.rowCount!==1)
    throw new Error("valid_bank_statement_was_not_imported");

  const repeated=await importer.import(common);
  if(repeated.outcome!=="duplicate"||repeated.batchId!==imported.batchId||repeated.rowCount!==1)
    throw new Error("same_statement_file_retry_was_not_idempotent");

  const conflictingBytes=new TextEncoder().encode(csv.replace("import-bank-tx-001","bank-tx-001"));
  const conflictingDigest=createHash("sha256").update(conflictingBytes).digest("hex");
  let duplicateTransactionRejected=false;
  try {
    await importer.import({...common,bytes:conflictingBytes,sourceFilename:"different-source.csv"});
  } catch(error) {
    duplicateTransactionRejected=error instanceof Error&&
      error.message==="statement_transaction_already_imported";
  }
  if(!duplicateTransactionRejected) throw new Error("cross-file_duplicate_bank_transaction_was_not_rejected");

  const [batchRows,statementRows,payout,journals,audit,matches] = await Promise.all([
    pool.query("SELECT count(*)::int AS count FROM merchant_payout_bank_statement_batches WHERE tenant_id=$1 AND source_sha256=$2",[fixtureTenantId,sourceSha256]),
    pool.query("SELECT count(*)::int AS count FROM merchant_payout_bank_statement_rows WHERE tenant_id=$1 AND batch_id=$2",[fixtureTenantId,imported.batchId]),
    pool.query("SELECT status FROM merchant_payout_provider_outbox WHERE tenant_id=$1 AND id=$2",[fixtureTenantId,"payout-outbox-row"]),
    pool.query("SELECT count(*)::int AS count FROM financial_journals WHERE tenant_id=$1 AND source_type='bank_statement_reconciliation'",[fixtureTenantId]),
    pool.query("SELECT count(*)::int AS count FROM audit_events WHERE tenant_id=$1 AND resource_id=$2 AND event_type IN ('merchant.bank_statement.imported','merchant.bank_statement.import_duplicate')",[fixtureTenantId,imported.batchId]),
    pool.query("SELECT count(*)::int AS count FROM merchant_payout_bank_statement_matches WHERE tenant_id=$1 AND statement_row_id IN (SELECT id FROM merchant_payout_bank_statement_rows WHERE tenant_id=$1 AND batch_id=$2)",[fixtureTenantId,imported.batchId])
  ]);
  const conflictBatch=await pool.query(
    "SELECT count(*)::int AS count FROM merchant_payout_bank_statement_batches WHERE tenant_id=$1 AND source_sha256=$2",
    [fixtureTenantId,conflictingDigest]
  );

  if(batchRows.rows[0]?.count!==1||statementRows.rows[0]?.count!==1)
    throw new Error("imported_statement_evidence_count_mismatch");
  if(conflictBatch.rows[0]?.count!==0)
    throw new Error("failed_import_left_partial_batch_evidence");
  if(payout.rows[0]?.status!=="confirmed")
    throw new Error("statement_import_changed_payout_confirmation_state");
  if(journals.rows[0]?.count!==0)
    throw new Error("statement_import_posted_a_financial_journal");
  if(audit.rows[0]?.count!==2)
    throw new Error("statement_import_audit_events_missing");
  if(matches.rows[0]?.count!==0)
    throw new Error("statement_import_automatically_evaluated_matches");

  console.log("Bank statement CSV import integration passed: atomic evidence, idempotent retry, duplicate transaction rollback, audit, and no payout/journal side effects.");
} finally {
  await pool.end();
}
