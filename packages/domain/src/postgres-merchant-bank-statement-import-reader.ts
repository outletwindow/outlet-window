import type { PostgresPool } from "./postgres-iam-store.js";

export interface MerchantBankStatementImportBatchSummary {
  batchId:string;
  tenantId:string;
  bankAccountId:string;
  currency:string;
  sourceSha256:string;
  sourceFilename:string|null;
  periodStartUtc:string;
  periodEndUtc:string;
  importedBy:string;
  importedAtUtc:string;
  rowCount:number;
}
export interface MerchantBankStatementImportRow {
  statementRowId:string;
  transactionId:string;
  direction:"debit"|"credit";
  amountMinor:number;
  currency:string;
  bankReference:string|null;
  bookedAtUtc:string;
}
export interface MerchantBankStatementImportDetails {
  batch:MerchantBankStatementImportBatchSummary;
  rows:MerchantBankStatementImportRow[];
}
type BatchRow={
  id:string;tenant_id:string;bank_account_id:string;currency:string;source_sha256:string;
  source_filename:string|null;period_start:Date|string;period_end:Date|string;
  imported_by:string;imported_at:Date|string;row_count:string|number;
};
type StatementRow={
  id:string;transaction_id:string;direction:"debit"|"credit";
  amount_minor:string|number;currency:string;bank_reference:string|null;booked_at:Date|string;
};
function iso(value:Date|string,field:string):string {
  const date=value instanceof Date?value:new Date(value);
  if(!Number.isFinite(date.getTime())) throw new Error(`invalid_bank_statement_import_${field}`);
  return date.toISOString();
}
function safeCount(value:string|number):number {
  const parsed=Number(value);
  if(!Number.isSafeInteger(parsed)||parsed<0) throw new Error("invalid_bank_statement_import_row_count");
  return parsed;
}
function safeMinor(value:string|number):number {
  const parsed=Number(value);
  if(!Number.isSafeInteger(parsed)||parsed<=0) throw new Error("invalid_bank_statement_import_amount");
  return parsed;
}
function batchFromRow(row:BatchRow):MerchantBankStatementImportBatchSummary {
  return {
    batchId:row.id,tenantId:row.tenant_id,bankAccountId:row.bank_account_id,
    currency:row.currency,sourceSha256:row.source_sha256,sourceFilename:row.source_filename,
    periodStartUtc:iso(row.period_start,"period_start"),periodEndUtc:iso(row.period_end,"period_end"),
    importedBy:row.imported_by,importedAtUtc:iso(row.imported_at,"imported_at"),
    rowCount:safeCount(row.row_count)
  };
}

/** Finance-only, tenant-scoped read projection for immutable imported statement evidence. */
export class PostgresMerchantBankStatementImportReader {
  constructor(private readonly pool:PostgresPool) {}

  async list(input:{tenantId:string;bankAccountId?:string;limit?:number}):Promise<MerchantBankStatementImportBatchSummary[]> {
    const limit=input.limit??100;
    if(!/^[A-Za-z0-9._:-]{1,160}$/.test(input.tenantId)||
      (input.bankAccountId!==undefined&&!/^[A-Za-z0-9._:-]{1,160}$/.test(input.bankAccountId))||
      !Number.isInteger(limit)||limit<1||limit>200) {
      throw new Error("invalid_bank_statement_import_query");
    }
    const result=await this.pool.query<BatchRow>(
      `SELECT b.id,b.tenant_id,b.bank_account_id,b.currency,b.source_sha256,b.source_filename,
              b.period_start,b.period_end,b.imported_by,b.imported_at,count(r.id)::bigint AS row_count
       FROM merchant_payout_bank_statement_batches b
       LEFT JOIN merchant_payout_bank_statement_rows r
         ON r.tenant_id=b.tenant_id AND r.batch_id=b.id
       WHERE b.tenant_id=$1 AND ($2::text IS NULL OR b.bank_account_id=$2)
       GROUP BY b.id
       ORDER BY b.imported_at DESC,b.id DESC
       LIMIT $3`,
      [input.tenantId,input.bankAccountId??null,limit]
    );
    return result.rows.map(batchFromRow);
  }

  async get(input:{tenantId:string;batchId:string}):Promise<MerchantBankStatementImportDetails|null> {
    if(!/^[A-Za-z0-9._:-]{1,160}$/.test(input.tenantId)||
      !/^[A-Za-z0-9._:-]{1,160}$/.test(input.batchId)) {
      throw new Error("invalid_bank_statement_import_query");
    }
    const batchResult=await this.pool.query<BatchRow>(
      `SELECT b.id,b.tenant_id,b.bank_account_id,b.currency,b.source_sha256,b.source_filename,
              b.period_start,b.period_end,b.imported_by,b.imported_at,count(r.id)::bigint AS row_count
       FROM merchant_payout_bank_statement_batches b
       LEFT JOIN merchant_payout_bank_statement_rows r
         ON r.tenant_id=b.tenant_id AND r.batch_id=b.id
       WHERE b.tenant_id=$1 AND b.id=$2
       GROUP BY b.id`,
      [input.tenantId,input.batchId]
    );
    const batch=batchResult.rows[0];
    if(!batch) return null;
    const rowResult=await this.pool.query<StatementRow>(
      `SELECT id,transaction_id,direction,amount_minor,currency,bank_reference,booked_at
       FROM merchant_payout_bank_statement_rows
       WHERE tenant_id=$1 AND batch_id=$2
       ORDER BY booked_at ASC,id ASC`,
      [input.tenantId,input.batchId]
    );
    return {
      batch:batchFromRow(batch),
      rows:rowResult.rows.map(row=>({
        statementRowId:row.id,transactionId:row.transaction_id,direction:row.direction,
        amountMinor:safeMinor(row.amount_minor),currency:row.currency,
        bankReference:row.bank_reference,bookedAtUtc:iso(row.booked_at,"booked_at")
      }))
    };
  }
}
