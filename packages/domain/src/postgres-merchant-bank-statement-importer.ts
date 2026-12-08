import { randomUUID } from "node:crypto";
import { createAuditEvent } from "./audit.js";
import type { PostgresPool } from "./postgres-iam-store.js";
import {
  parseMerchantBankStatementCsv,
  parseMerchantBankStatementTimestamp,
  type MerchantBankStatementColumnMapping
} from "./merchant-bank-statement-csv-import.js";

export interface MerchantBankStatementImportInput {
  mappingId: string; actorId: string;
  actorRole: "finance" | "platform_admin" | "platform_owner";
  periodStartUtc: string; periodEndUtc: string; sourceFilename?: string;
  bytes: Uint8Array; columns: MerchantBankStatementColumnMapping;
  currencyMinorUnits: Readonly<Record<string, number>>;
  maxBytes?: number; maxRows?: number;
}
export type MerchantBankStatementImportResult =
  | { outcome: "imported"; batchId: string; rowCount: number; sourceSha256: string }
  | { outcome: "duplicate"; batchId: string; rowCount: number; sourceSha256: string };

/** Atomically stores immutable statement evidence and its audit event. It never evaluates matches, changes payout state, or posts a journal. */
export class PostgresMerchantBankStatementImporter {
  constructor(private readonly pool: PostgresPool, private readonly createId: () => string = randomUUID) {}

  async import(input: MerchantBankStatementImportInput): Promise<MerchantBankStatementImportResult> {
    let periodStartUtc: string;
    let periodEndUtc: string;
    try {
      periodStartUtc = parseMerchantBankStatementTimestamp(input.periodStartUtc);
      periodEndUtc = parseMerchantBankStatementTimestamp(input.periodEndUtc);
    } catch {
      throw new Error("invalid_merchant_bank_statement_import");
    }
    if (!/^[A-Za-z0-9._:-]{1,160}$/.test(input.mappingId) ||
        !/^[A-Za-z0-9._:-]{1,160}$/.test(input.actorId) ||
        !["finance", "platform_admin", "platform_owner"].includes(input.actorRole) ||
        Date.parse(periodEndUtc) <= Date.parse(periodStartUtc) ||
        (input.sourceFilename !== undefined &&
          (input.sourceFilename.trim().length < 1 || input.sourceFilename.trim().length > 240))) {
      throw new Error("invalid_merchant_bank_statement_import");
    }

    const client = await this.pool.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;

      const mapping = await client.query<{
        id: string; tenant_id: string; bank_account_id: string; currency: string;
      }>(
        `SELECT m.id,m.tenant_id,m.bank_account_id,m.currency
         FROM merchant_payout_bank_account_mappings m
         JOIN financial_accounts bank
           ON bank.tenant_id=m.tenant_id AND bank.id=m.bank_account_id AND bank.currency=m.currency
         JOIN financial_accounts clearing
           ON clearing.tenant_id=m.tenant_id AND clearing.id=m.payout_clearing_account_id AND clearing.currency=m.currency
         WHERE m.id=$1
           AND bank.account_type='asset' AND bank.account_code='BANK_CASH' AND bank.is_active
           AND clearing.account_type='asset' AND clearing.account_code='PAYOUT_CLEARING' AND clearing.is_active
         FOR SHARE OF m,bank,clearing`,
        [input.mappingId]
      );
      const resolvedMapping = mapping.rows[0];
      if (mapping.rows.length !== 1 || !resolvedMapping) {
        throw new Error("approved_active_bank_account_mapping_required");
      }
      const tenantId = resolvedMapping.tenant_id;
      const bankAccountId = resolvedMapping.bank_account_id;
      const currency = resolvedMapping.currency;

      const parsed = parseMerchantBankStatementCsv({
        bytes: input.bytes, expectedCurrency: currency,
        currencyMinorUnits: input.currencyMinorUnits, columns: input.columns,
        ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
        ...(input.maxRows === undefined ? {} : { maxRows: input.maxRows })
      });
      const start = Date.parse(input.periodStartUtc);
      const end = Date.parse(input.periodEndUtc);
      if (parsed.rows.some(row => {
        const bookedAt = Date.parse(row.bookedAtUtc);
        return bookedAt < start || bookedAt >= end;
      })) throw new Error("statement_row_outside_declared_period");

      const proposedBatchId = this.createId();
      const insertedBatch = await client.query<{ id: string }>(
        "INSERT INTO merchant_payout_bank_statement_batches (id,tenant_id,bank_account_id,currency,source_sha256,source_filename,period_start,period_end,imported_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (tenant_id,bank_account_id,source_sha256) DO NOTHING RETURNING id",
        [proposedBatchId,tenantId,bankAccountId,currency,parsed.sourceSha256,
          input.sourceFilename?.trim() ?? null,periodStartUtc,periodEndUtc,input.actorId]
      );

      const duplicate = insertedBatch.rows.length === 0;
      let batchId = insertedBatch.rows[0]?.id;
      if (duplicate) {
        const existing = await client.query<{ id: string; row_count: string | number }>(
          "SELECT b.id, count(r.id)::bigint AS row_count FROM merchant_payout_bank_statement_batches b LEFT JOIN merchant_payout_bank_statement_rows r ON r.tenant_id=b.tenant_id AND r.batch_id=b.id WHERE b.tenant_id=$1 AND b.bank_account_id=$2 AND b.source_sha256=$3 GROUP BY b.id",
          [tenantId,bankAccountId,parsed.sourceSha256]
        );
        if (!existing.rows[0]) throw new Error("duplicate_statement_batch_not_found");
        batchId = existing.rows[0].id;
        const rowCount = Number(existing.rows[0].row_count);
        await this.insertAudit(client, createAuditEvent({
          id:this.createId(),type:"merchant.bank_statement.import_duplicate",category:"finance",
          occurredAt:new Date().toISOString(),
          actor:{id:input.actorId,type:"platform_user",role:input.actorRole},
          action:"import_duplicate",outcome:"success",
          resourceType:"merchant_payout_bank_statement_batch",resourceId:batchId,
          tenantId:tenantId,correlationId:this.createId(),source:"api",severity:"info",
          metadata:{bankAccountId:bankAccountId,sourceSha256:parsed.sourceSha256,rowCount}
        }));
        await client.query("COMMIT"); transactionOpen=false;
        return {outcome:"duplicate",batchId,rowCount,sourceSha256:parsed.sourceSha256};
      }

      if (!batchId) throw new Error("statement_batch_insert_failed");
      for (const row of parsed.rows) {
        await client.query(
          "INSERT INTO merchant_payout_bank_statement_rows (id,tenant_id,batch_id,bank_account_id,transaction_id,direction,amount_minor,currency,bank_reference,booked_at,source_row_sha256) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
          [this.createId(),tenantId,batchId,bankAccountId,row.transactionId,
            row.direction,row.amountMinor,row.currency,row.bankReference,row.bookedAtUtc,row.sourceRowSha256]
        );
      }
      await this.insertAudit(client, createAuditEvent({
        id:this.createId(),type:"merchant.bank_statement.imported",category:"finance",
        occurredAt:new Date().toISOString(),
        actor:{id:input.actorId,type:"platform_user",role:input.actorRole},
        action:"import",outcome:"success",
        resourceType:"merchant_payout_bank_statement_batch",resourceId:batchId,
        tenantId:tenantId,correlationId:this.createId(),source:"api",severity:"info",
        metadata:{bankAccountId:bankAccountId,sourceSha256:parsed.sourceSha256,
          rowCount:parsed.rows.length,adapter:"csv-v1"}
      }));
      await client.query("COMMIT"); transactionOpen=false;
      return {outcome:"imported",batchId,rowCount:parsed.rows.length,sourceSha256:parsed.sourceSha256};
    } catch (error) {
      if (transactionOpen) await client.query("ROLLBACK");
      if (typeof error === "object" && error !== null && "code" in error &&
          (error as {code?:unknown}).code === "23505") {
        throw new Error("statement_transaction_already_imported");
      }
      throw error;
    } finally {
      client.release();
    }
  }

  private async insertAudit(
    client: { query<Row = Record<string, unknown>>(text:string,values?:readonly unknown[]):Promise<{rows:Row[];rowCount:number|null}> },
    event: ReturnType<typeof createAuditEvent>
  ): Promise<void> {
    await client.query(
      "INSERT INTO audit_events (id,schema_version,event_type,category,occurred_at,actor_id,actor_type,actor_role,action,outcome,resource_type,resource_id,tenant_id,correlation_id,source,severity,metadata) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb)",
      [event.id,event.schemaVersion,event.type,event.category,event.occurredAt,
        event.actor.id,event.actor.type,event.actor.role??null,event.action,event.outcome,
        event.resourceType??null,event.resourceId??null,event.tenantId??null,
        event.correlationId,event.source,event.severity,JSON.stringify(event.metadata)]
    );
  }
}
