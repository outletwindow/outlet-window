import type { PostgresPool } from "./postgres-iam-store.js";

export type MerchantBankStatementMatchOutcome = "matched" | "exception";

export interface MerchantBankStatementMatchRow {
  matchId: string | null;
  tenantId: string;
  batchId: string;
  bankAccountId: string;
  sourceFilename: string | null;
  statementRowId: string;
  transactionId: string;
  direction: "debit" | "credit";
  amountMinor: number;
  currency: string;
  bankReference: string | null;
  bookedAtUtc: string;
  outcome: MerchantBankStatementMatchOutcome | "unmatched";
  exceptionCode: string | null;
  candidateOutboxId: string | null;
  matchedOutboxId: string | null;
  evaluatedBy: string | null;
  evaluatedAtUtc: string | null;
}

type Row = {
  tenant_id: string; batch_id: string; bank_account_id: string; source_filename: string | null;
  statement_row_id: string; transaction_id: string; direction: "debit" | "credit";
  amount_minor: string | number; currency: string; bank_reference: string | null;
  booked_at: Date | string; match_id: string | null; outcome: MerchantBankStatementMatchOutcome | null;
  exception_code: string | null; candidate_outbox_id: string | null; matched_outbox_id: string | null;
  evaluated_by: string | null; evaluated_at: Date | string | null;
};

function safeMinor(value: string | number): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error("invalid_bank_statement_match_amount");
  return parsed;
}
function iso(value: Date | string, field: string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error(`invalid_bank_statement_match_${field}`);
  return date.toISOString();
}

/** Read-only, tenant-filterable projection of imported bank evidence and immutable match outcomes. */
export class PostgresMerchantBankStatementMatchReader {
  constructor(private readonly pool: PostgresPool) {}

  async list(input: {
    tenantId?: string;
    outcome?: MerchantBankStatementMatchOutcome | "unmatched";
    limit?: number;
  } = {}): Promise<MerchantBankStatementMatchRow[]> {
    const limit = input.limit ?? 100;
    const outcomes = ["matched", "exception", "unmatched"] as const;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 ||
        (input.tenantId !== undefined && !/^[A-Za-z0-9._:-]{1,160}$/.test(input.tenantId)) ||
        (input.outcome !== undefined && !outcomes.includes(input.outcome))) {
      throw new Error("invalid_bank_statement_match_query");
    }

    const result = await this.pool.query<Row>(
      `SELECT r.tenant_id,r.batch_id,r.bank_account_id,b.source_filename,
              r.id AS statement_row_id,r.transaction_id,r.direction,r.amount_minor,
              r.currency,r.bank_reference,r.booked_at,
              m.id AS match_id,m.outcome,m.exception_code,m.candidate_outbox_id,
              m.matched_outbox_id,m.evaluated_by,m.evaluated_at
       FROM merchant_payout_bank_statement_rows r
       JOIN merchant_payout_bank_statement_batches b
         ON b.tenant_id=r.tenant_id AND b.id=r.batch_id
       LEFT JOIN merchant_payout_bank_statement_matches m
         ON m.tenant_id=r.tenant_id AND m.statement_row_id=r.id
       WHERE ($1::text IS NULL OR r.tenant_id=$1)
         AND ($2::text IS NULL OR COALESCE(m.outcome,'unmatched')=$2)
       ORDER BY r.booked_at DESC,r.id DESC
       LIMIT $3`,
      [input.tenantId ?? null, input.outcome ?? null, limit]
    );

    return result.rows.map(row => ({
      matchId: row.match_id,
      tenantId: row.tenant_id,
      batchId: row.batch_id,
      bankAccountId: row.bank_account_id,
      sourceFilename: row.source_filename,
      statementRowId: row.statement_row_id,
      transactionId: row.transaction_id,
      direction: row.direction,
      amountMinor: safeMinor(row.amount_minor),
      currency: row.currency,
      bankReference: row.bank_reference,
      bookedAtUtc: iso(row.booked_at, "booked_at"),
      outcome: row.outcome ?? "unmatched",
      exceptionCode: row.exception_code,
      candidateOutboxId: row.candidate_outbox_id,
      matchedOutboxId: row.matched_outbox_id,
      evaluatedBy: row.evaluated_by,
      evaluatedAtUtc: row.evaluated_at === null ? null : iso(row.evaluated_at, "evaluated_at")
    }));
  }
}
