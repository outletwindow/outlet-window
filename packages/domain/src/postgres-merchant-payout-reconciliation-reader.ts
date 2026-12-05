import type { PostgresPool } from "./postgres-iam-store.js";

export type MerchantPayoutReconciliationStatus =
  | "matched"
  | "awaiting_provider_confirmation"
  | "provider_event_missing"
  | "amount_mismatch"
  | "currency_mismatch"
  | "manual_review";

export interface MerchantPayoutReconciliationRow {
  outboxId: string;
  payoutIntentId: string;
  tenantId: string;
  merchantId: string;
  settlementBatchId: string;
  providerKey: string;
  providerReference: string | null;
  platformAmountMinor: number;
  platformCurrency: string;
  outboxStatus: string;
  providerEventId: string | null;
  providerEventType: string | null;
  providerAmountMinor: number | null;
  providerCurrency: string | null;
  signatureVerified: boolean | null;
  reconciliationStatus: MerchantPayoutReconciliationStatus;
  createdAtUtc: string;
}

type Row = {
  outbox_id: string; payout_intent_id: string; tenant_id: string; merchant_id: string;
  settlement_batch_id: string; provider_key: string; provider_reference: string | null;
  platform_amount_minor: string | number; platform_currency: string; outbox_status: string;
  provider_event_id: string | null; provider_event_type: string | null;
  provider_amount_minor: string | number | null; provider_currency: string | null;
  signature_verified: boolean | null; reconciliation_status: MerchantPayoutReconciliationStatus; created_at: Date | string;
};

function minor(value: string | number | null, field: string): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`invalid_payout_reconciliation_${field}`);
  return parsed;
}
function timestamp(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error("invalid_payout_reconciliation_timestamp");
  return date.toISOString();
}
/**
 * Read-only comparison of the platform payout outbox with signed provider webhook evidence.
 * This is not a bank-statement reconciliation and never changes payout or journal state.
 */
export class PostgresMerchantPayoutReconciliationReader {
  constructor(private readonly pool: PostgresPool) {}

  async list(input: { status?: MerchantPayoutReconciliationStatus; limit?: number } = {}): Promise<MerchantPayoutReconciliationRow[]> {
    const limit = input.limit ?? 100;
    const statuses: MerchantPayoutReconciliationStatus[] = [
      "matched", "awaiting_provider_confirmation", "provider_event_missing",
      "amount_mismatch", "currency_mismatch", "manual_review"
    ];
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 ||
        (input.status !== undefined && !statuses.includes(input.status))) {
      throw new Error("invalid_payout_reconciliation_query");
    }
    const result = await this.pool.query<Row>(
      `WITH evidence AS (
         SELECT o.id AS outbox_id,o.payout_intent_id,o.tenant_id,o.merchant_id,
                i.settlement_batch_id,o.provider_key,o.provider_reference,
                o.amount_minor AS platform_amount_minor,o.currency AS platform_currency,
                o.status AS outbox_status,e.provider_event_id,e.event_type AS provider_event_type,
                e.amount_minor AS provider_amount_minor,e.currency AS provider_currency,
                e.signature_verified,o.created_at,
                CASE
                  WHEN o.status IN ('reconciliation_required','failed') THEN 'manual_review'
                  WHEN e.provider_event_id IS NULL AND o.status='confirmed' THEN 'provider_event_missing'
                  WHEN e.provider_event_id IS NULL THEN 'awaiting_provider_confirmation'
                  WHEN e.signature_verified IS DISTINCT FROM true THEN 'manual_review'
                  WHEN e.amount_minor IS DISTINCT FROM o.amount_minor THEN 'amount_mismatch'
                  WHEN e.currency IS DISTINCT FROM o.currency THEN 'currency_mismatch'
                  WHEN o.status='confirmed' AND e.event_type='payout_confirmed' THEN 'matched'
                  ELSE 'manual_review'
                END AS reconciliation_status
         FROM merchant_payout_provider_outbox o
         JOIN merchant_payout_intents i
           ON i.tenant_id=o.tenant_id AND i.id=o.payout_intent_id
         LEFT JOIN LATERAL (
           SELECT event.provider_event_id,event.event_type,event.amount_minor,event.currency,event.signature_verified
           FROM merchant_payout_provider_events event
           WHERE event.tenant_id=o.tenant_id AND event.outbox_id=o.id
           ORDER BY event.received_at DESC,event.id DESC LIMIT 1
         ) e ON true
       )
       SELECT * FROM evidence
       WHERE ($1::text IS NULL OR reconciliation_status=$1)
       ORDER BY created_at DESC,outbox_id DESC
       LIMIT $2`,
      [input.status ?? null, limit]
    );
    return result.rows.map(row => ({
      outboxId: row.outbox_id, payoutIntentId: row.payout_intent_id,
      tenantId: row.tenant_id, merchantId: row.merchant_id,
      settlementBatchId: row.settlement_batch_id, providerKey: row.provider_key,
      providerReference: row.provider_reference,
      platformAmountMinor: minor(row.platform_amount_minor, "platform_amount")!,
      platformCurrency: row.platform_currency, outboxStatus: row.outbox_status,
      providerEventId: row.provider_event_id, providerEventType: row.provider_event_type,
      providerAmountMinor: minor(row.provider_amount_minor, "provider_amount"),
      providerCurrency: row.provider_currency, signatureVerified: row.signature_verified,
      reconciliationStatus: row.reconciliation_status, createdAtUtc: timestamp(row.created_at)
    }));
  }
}
