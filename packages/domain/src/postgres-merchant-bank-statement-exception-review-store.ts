import type { PostgresPool } from "./postgres-iam-store.js";

export type MerchantBankStatementExceptionReviewStatus = "open" | "under_review" | "resolved";
export interface MerchantBankStatementExceptionReview {
  tenantId: string;
  matchId: string;
  statementRowId: string;
  exceptionCode: string;
  reviewStatus: MerchantBankStatementExceptionReviewStatus;
  reviewStartedBy: string | null;
  reviewStartedAtUtc: string | null;
  resolutionCode: string | null;
  resolutionNote: string | null;
  resolvedBy: string | null;
  resolvedAtUtc: string | null;
  createdAtUtc: string;
}
type Row = {
  tenant_id: string; match_id: string; statement_row_id: string; exception_code: string;
  review_status: MerchantBankStatementExceptionReviewStatus;
  review_started_by: string | null; review_started_at: Date | string | null;
  resolution_code: string | null; resolution_note: string | null;
  resolved_by: string | null; resolved_at: Date | string | null; created_at: Date | string;
};
function iso(value: Date | string | null, field: string): string | null {
  if (value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error(`invalid_bank_statement_exception_${field}`);
  return date.toISOString();
}
function map(row: Row): MerchantBankStatementExceptionReview {
  const createdAtUtc = iso(row.created_at, "created_at");
  if (!createdAtUtc) throw new Error("invalid_bank_statement_exception_created_at");
  return {
    tenantId: row.tenant_id, matchId: row.match_id, statementRowId: row.statement_row_id,
    exceptionCode: row.exception_code, reviewStatus: row.review_status,
    reviewStartedBy: row.review_started_by, reviewStartedAtUtc: iso(row.review_started_at, "review_started_at"),
    resolutionCode: row.resolution_code, resolutionNote: row.resolution_note,
    resolvedBy: row.resolved_by, resolvedAtUtc: iso(row.resolved_at, "resolved_at"), createdAtUtc
  };
}
const projection = `r.tenant_id,m.id AS match_id,m.statement_row_id,m.exception_code,
  r.review_status,r.review_started_by,r.review_started_at,r.resolution_code,r.resolution_note,
  r.resolved_by,r.resolved_at,r.created_at`;

export type ExceptionReviewMutation =
  | { outcome: "updated"; review: MerchantBankStatementExceptionReview }
  | { outcome: "not_found" | "not_open" | "not_under_review" | "reviewer_cannot_resolve" };

export class PostgresMerchantBankStatementExceptionReviewStore {
  constructor(private readonly pool: PostgresPool) {}

  async list(input: {
    tenantId?: string; status?: MerchantBankStatementExceptionReviewStatus; limit?: number;
  } = {}): Promise<MerchantBankStatementExceptionReview[]> {
    const limit = input.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 ||
      (input.tenantId !== undefined && !/^[A-Za-z0-9._:-]{1,160}$/.test(input.tenantId)) ||
      (input.status !== undefined && !["open", "under_review", "resolved"].includes(input.status))) {
      throw new Error("invalid_bank_statement_exception_review_query");
    }
    const result = await this.pool.query<Row>(
      `SELECT ${projection}
       FROM merchant_payout_bank_statement_exception_reviews r
       JOIN merchant_payout_bank_statement_matches m
         ON m.tenant_id=r.tenant_id AND m.id=r.match_id
       WHERE ($1::text IS NULL OR r.tenant_id=$1)
         AND ($2::text IS NULL OR r.review_status=$2)
       ORDER BY CASE r.review_status WHEN 'open' THEN 0 WHEN 'under_review' THEN 1 ELSE 2 END,
         r.created_at,r.match_id LIMIT $3`,
      [input.tenantId ?? null, input.status ?? null, limit]
    );
    return result.rows.map(map);
  }

  async startReview(input: { tenantId: string; matchId: string; actorId: string }): Promise<ExceptionReviewMutation> {
    this.validateIdentity(input);
    const updated = await this.pool.query<Row>(
      `UPDATE merchant_payout_bank_statement_exception_reviews
       SET review_status='under_review',review_started_by=$3,review_started_at=now()
       WHERE tenant_id=$1 AND match_id=$2 AND review_status='open'
       RETURNING tenant_id,match_id,NULL::text AS statement_row_id,NULL::text AS exception_code,
         review_status,review_started_by,review_started_at,resolution_code,resolution_note,
         resolved_by,resolved_at,created_at`,
      [input.tenantId, input.matchId, input.actorId]
    );
    if (updated.rows[0]) {
      const detail = await this.pool.query<Row>(
        `SELECT ${projection} FROM merchant_payout_bank_statement_exception_reviews r
         JOIN merchant_payout_bank_statement_matches m ON m.tenant_id=r.tenant_id AND m.id=r.match_id
         WHERE r.tenant_id=$1 AND r.match_id=$2`, [input.tenantId, input.matchId]
      );
      if (!detail.rows[0]) throw new Error("bank_statement_exception_review_disappeared");
      return { outcome: "updated", review: map(detail.rows[0]) };
    }
    const existing = await this.pool.query<{ review_status: string }>(
      "SELECT review_status FROM merchant_payout_bank_statement_exception_reviews WHERE tenant_id=$1 AND match_id=$2",
      [input.tenantId, input.matchId]
    );
    if (!existing.rows[0]) return { outcome: "not_found" };
    return { outcome: "not_open" };
  }

  async resolve(input: {
    tenantId: string; matchId: string; actorId: string; resolutionCode: string; resolutionNote?: string;
  }): Promise<ExceptionReviewMutation> {
    this.validateIdentity(input);
    if (!/^[A-Z0-9_.:-]{1,100}$/.test(input.resolutionCode) ||
      (input.resolutionNote !== undefined && input.resolutionNote.length > 2000)) {
      throw new Error("invalid_bank_statement_exception_resolution");
    }
    const updated = await this.pool.query(
      `UPDATE merchant_payout_bank_statement_exception_reviews
       SET review_status='resolved',resolution_code=$4,resolution_note=$5,resolved_by=$3,resolved_at=now()
       WHERE tenant_id=$1 AND match_id=$2 AND review_status='under_review' AND review_started_by<>$3
       RETURNING match_id`,
      [input.tenantId, input.matchId, input.actorId, input.resolutionCode, input.resolutionNote ?? null]
    );
    if (updated.rowCount) {
      const detail = await this.pool.query<Row>(
        `SELECT ${projection} FROM merchant_payout_bank_statement_exception_reviews r
         JOIN merchant_payout_bank_statement_matches m ON m.tenant_id=r.tenant_id AND m.id=r.match_id
         WHERE r.tenant_id=$1 AND r.match_id=$2`, [input.tenantId, input.matchId]
      );
      if (!detail.rows[0]) throw new Error("bank_statement_exception_review_disappeared");
      return { outcome: "updated", review: map(detail.rows[0]) };
    }
    const existing = await this.pool.query<{ review_status: string; review_started_by: string | null }>(
      "SELECT review_status,review_started_by FROM merchant_payout_bank_statement_exception_reviews WHERE tenant_id=$1 AND match_id=$2",
      [input.tenantId, input.matchId]
    );
    if (!existing.rows[0]) return { outcome: "not_found" };
    if (existing.rows[0].review_status !== "under_review") return { outcome: "not_under_review" };
    return { outcome: "reviewer_cannot_resolve" };
  }

  private validateIdentity(input: { tenantId: string; matchId: string; actorId: string }): void {
    if (!/^[A-Za-z0-9._:-]{1,160}$/.test(input.tenantId) ||
      !/^[A-Za-z0-9._:-]{1,160}$/.test(input.matchId) ||
      !/^[A-Za-z0-9._:-]{1,160}$/.test(input.actorId)) {
      throw new Error("invalid_bank_statement_exception_review_identity");
    }
  }
}
