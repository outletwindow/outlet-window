import { describe, expect, it, vi } from "vitest";
import type { PostgresPool, PostgresClient, PostgresQueryResult } from "./postgres-iam-store.js";
import { PostgresMerchantSettlementAccountingService } from "./postgres-merchant-settlement-accounting-service.js";

function poolWith(handler: (sql: string, values: readonly unknown[]) => PostgresQueryResult<unknown> | Promise<PostgresQueryResult<unknown>>) {
  const statements: string[] = [];
  const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
  const client: PostgresClient = {
    release: vi.fn(),
    async query<Row>(sql: string, values: readonly unknown[] = []) {
      statements.push(sql);
      calls.push({ sql, values });
      return await handler(sql, values) as PostgresQueryResult<Row>;
    }
  };
  const pool = { connect: async () => client, query: client.query.bind(client) } as unknown as PostgresPool;
  return { pool, statements, calls, client };
}

const batch = {
  id: "batch-1", tenant_id: "tenant-1", merchant_id: "merchant-1", currency: "SAR",
  status: "draft", journal_id: null, policy_snapshot_id: "policy-1"
};
const line = {
  gross_minor: "12000", deductions_minor: "1000", net_minor: "11000",
  deduction_breakdown: [{ code: "platform_fee", amountMinor: 1000 }]
};

describe("PostgresMerchantSettlementAccountingService", () => {
  it("posts the mapped balanced journal, approves the batch, and audits in one transaction", async () => {
    const fake = poolWith(sql => {
      if (sql.includes("FROM merchant_settlement_batches") && sql.includes("FOR UPDATE")) return { rows: [batch], rowCount: 1 };
      if (sql.includes("FROM merchant_settlement_approval_requests")) return { rows: [{ id: "approval-1", status: "authorized_for_accounting", requested_by: "merchant-owner-1", reviewed_by: "finance-1", reviewer_role: "finance" }], rowCount: 1 };
      if (sql.includes("FROM merchant_settlement_lines") && sql.includes("ORDER BY id")) return { rows: [line], rowCount: 1 };
      if (sql.includes("FROM merchant_settlement_policy_snapshots")) return { rows: [{ contract_reference: "contract-1" }], rowCount: 1 };
      if (sql.includes("SELECT DISTINCT contract_reference")) return { rows: [{ contract_reference: "contract-1" }], rowCount: 1 };
      if (sql.includes("FROM merchant_settlement_deduction_account_mappings")) return { rows: [{ deduction_code: "platform_fee", account_id: "fee-account", expected_account_type: "revenue" }], rowCount: 1 };
      if (sql.includes("FROM financial_accounts") && sql.includes("account_code IN")) return { rows: [
        { id: "held-account", account_code: "CUSTOMER_FUNDS_HELD", account_type: "liability" },
        { id: "payable-account", account_code: "MERCHANT_PAYABLE", account_type: "liability" }
      ], rowCount: 2 };
      if (sql.includes("FROM financial_accounts") && sql.includes("id=ANY")) return { rows: [
        { id: "fee-account", account_code: "PLATFORM_FEE", account_type: "revenue" }
      ], rowCount: 1 };
      if (sql.includes("INSERT INTO financial_journals")) return { rows: [{ id: "journal-1" }], rowCount: 1 };
      if (sql.includes("UPDATE financial_journals")) return { rows: [{ id: "journal-1" }], rowCount: 1 };
      if (sql.includes("UPDATE merchant_settlement_batches")) return { rows: [{ id: "batch-1" }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    });
    let id = 0;
    const service = new PostgresMerchantSettlementAccountingService(fake.pool, () => `id-${++id}`);
    await expect(service.post({ tenantId: "tenant-1", batchId: "batch-1", actorId: "finance-poster-1", actorRole: "finance" })).resolves.toEqual({
      outcome: "posted", batchId: "batch-1", journalId: "id-1"
    });
    expect(fake.statements[0]).toBe("BEGIN");
    expect(fake.statements.filter(sql => sql.includes("INSERT INTO financial_journal_lines"))).toHaveLength(3);
    expect(fake.statements.some(sql => sql.includes("INSERT INTO audit_events"))).toBe(true);
    const auditCall = fake.calls.find(call => call.sql.includes("INSERT INTO audit_events"));
    expect(auditCall?.values[1]).toBe("finance-poster-1");
    expect(auditCall?.values[2]).toBe("finance");
    expect(fake.statements.at(-1)).toBe("COMMIT");
    expect(fake.client.release).toHaveBeenCalledOnce();
  });

  it("refuses to post when a mapped account type differs from the immutable policy expectation", async () => {
    const fake = poolWith(sql => {
      if (sql.includes("FROM merchant_settlement_batches") && sql.includes("FOR UPDATE")) return { rows: [batch], rowCount: 1 };
      if (sql.includes("FROM merchant_settlement_approval_requests")) return { rows: [{
        id: "approval-1", status: "authorized_for_accounting", requested_by: "merchant-owner-1",
        reviewed_by: "finance-1", reviewer_role: "finance"
      }], rowCount: 1 };
      if (sql.includes("FROM merchant_settlement_lines") && sql.includes("ORDER BY id")) return { rows: [line], rowCount: 1 };
      if (sql.includes("FROM merchant_settlement_policy_snapshots")) return { rows: [{ contract_reference: "contract-1" }], rowCount: 1 };
      if (sql.includes("SELECT DISTINCT contract_reference")) return { rows: [{ contract_reference: "contract-1" }], rowCount: 1 };
      if (sql.includes("FROM merchant_settlement_deduction_account_mappings")) return { rows: [{
        deduction_code: "platform_fee", account_id: "fee-account", expected_account_type: "revenue"
      }], rowCount: 1 };
      if (sql.includes("FROM financial_accounts") && sql.includes("account_code IN")) return { rows: [
        { id: "held-account", account_code: "CUSTOMER_FUNDS_HELD", account_type: "liability" },
        { id: "payable-account", account_code: "MERCHANT_PAYABLE", account_type: "liability" }
      ], rowCount: 2 };
      if (sql.includes("FROM financial_accounts") && sql.includes("id=ANY")) return { rows: [
        { id: "fee-account", account_code: "PLATFORM_FEE", account_type: "expense" }
      ], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    });
    const service = new PostgresMerchantSettlementAccountingService(fake.pool);
    await expect(service.post({ tenantId: "tenant-1", batchId: "batch-1", actorId: "finance-poster-1", actorRole: "finance" }))
      .rejects.toThrow("SETTLEMENT_DEDUCTION_ACCOUNT_INVALID");
    expect(fake.statements).toContain("ROLLBACK");
    expect(fake.statements.some(sql => sql.includes("INSERT INTO financial_journals"))).toBe(false);
  });

  it("fails closed when a deduction code has no policy account mapping", async () => {
    const fake = poolWith(sql => {
      if (sql.includes("FROM merchant_settlement_batches") && sql.includes("FOR UPDATE")) return { rows: [batch], rowCount: 1 };
      if (sql.includes("FROM merchant_settlement_approval_requests")) return { rows: [{ id: "approval-1", status: "authorized_for_accounting", requested_by: "merchant-owner-1", reviewed_by: "finance-1", reviewer_role: "finance" }], rowCount: 1 };
      if (sql.includes("FROM merchant_settlement_lines") && sql.includes("ORDER BY id")) return { rows: [line], rowCount: 1 };
      if (sql.includes("FROM merchant_settlement_policy_snapshots")) return { rows: [{ contract_reference: "contract-1" }], rowCount: 1 };
      if (sql.includes("SELECT DISTINCT contract_reference")) return { rows: [{ contract_reference: "contract-1" }], rowCount: 1 };
      if (sql.includes("FROM merchant_settlement_deduction_account_mappings")) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    });
    const service = new PostgresMerchantSettlementAccountingService(fake.pool);
    await expect(service.post({ tenantId: "tenant-1", batchId: "batch-1", actorId: "finance-poster-1", actorRole: "finance" })).resolves.toEqual({ outcome: "mapping_missing" });
    expect(fake.statements).toContain("ROLLBACK");
    expect(fake.statements.some(sql => sql.includes("INSERT INTO financial_journals"))).toBe(false);
  });

  it("does not post a batch without an authorized two-person review", async () => {
    const fake = poolWith(sql => {
      if (sql.includes("FROM merchant_settlement_batches") && sql.includes("FOR UPDATE")) return { rows: [batch], rowCount: 1 };
      if (sql.includes("FROM merchant_settlement_approval_requests")) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    });
    const service = new PostgresMerchantSettlementAccountingService(fake.pool);
    await expect(service.post({ tenantId: "tenant-1", batchId: "batch-1", actorId: "finance-poster-1", actorRole: "finance" })).resolves.toEqual({ outcome: "not_authorized" });
    expect(fake.statements).toContain("ROLLBACK");
  });
  it("rejects the requester as the accounting poster even after approval", async () => {
    const fake = poolWith(sql => {
      if (sql.includes("FROM merchant_settlement_batches") && sql.includes("FOR UPDATE")) return { rows: [batch], rowCount: 1 };
      if (sql.includes("FROM merchant_settlement_approval_requests")) return { rows: [{
        id: "approval-1", status: "authorized_for_accounting",
        requested_by: "finance-poster-1", reviewed_by: "finance-reviewer-1", reviewer_role: "finance"
      }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const service = new PostgresMerchantSettlementAccountingService(fake.pool);
    await expect(service.post({
      tenantId: "tenant-1", batchId: "batch-1", actorId: "finance-poster-1", actorRole: "finance"
    })).resolves.toEqual({ outcome: "not_authorized" });
    expect(fake.statements).toContain("ROLLBACK");
    expect(fake.statements.some(sql => sql.includes("INSERT INTO financial_journals"))).toBe(false);
  });

  it("rejects the independent reviewer as the accounting poster", async () => {
    const fake = poolWith(sql => {
      if (sql.includes("FROM merchant_settlement_batches") && sql.includes("FOR UPDATE")) return { rows: [batch], rowCount: 1 };
      if (sql.includes("FROM merchant_settlement_approval_requests")) return { rows: [{
        id: "approval-1", status: "authorized_for_accounting",
        requested_by: "merchant-owner-1", reviewed_by: "finance-poster-1", reviewer_role: "finance"
      }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const service = new PostgresMerchantSettlementAccountingService(fake.pool);
    await expect(service.post({
      tenantId: "tenant-1", batchId: "batch-1", actorId: "finance-poster-1", actorRole: "finance"
    })).resolves.toEqual({ outcome: "not_authorized" });
    expect(fake.statements).toContain("ROLLBACK");
    expect(fake.statements.some(sql => sql.includes("INSERT INTO financial_journals"))).toBe(false);
  });

  it("does not disclose an already-posted journal to the original requester on duplicate retry", async () => {
    const approvedBatch = { ...batch, status: "approved", journal_id: "journal-existing" };
    const fake = poolWith(sql => {
      if (sql.includes("FROM merchant_settlement_batches") && sql.includes("FOR UPDATE")) return { rows: [approvedBatch], rowCount: 1 };
      if (sql.includes("FROM merchant_settlement_approval_requests")) return { rows: [{
        id: "approval-1", status: "authorized_for_accounting",
        requested_by: "finance-poster-1", reviewed_by: "finance-reviewer-1", reviewer_role: "finance"
      }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const service = new PostgresMerchantSettlementAccountingService(fake.pool);
    await expect(service.post({
      tenantId: "tenant-1", batchId: "batch-1", actorId: "finance-poster-1", actorRole: "finance"
    })).resolves.toEqual({ outcome: "not_authorized" });
    expect(fake.statements).toContain("ROLLBACK");
    expect(fake.statements.some(sql => sql.includes("INSERT INTO financial_journals"))).toBe(false);
  });

  it("rejects an unsupported posting role inside the domain service before database access", async () => {
    const fake = poolWith(() => ({ rows: [], rowCount: 0 }));
    const service = new PostgresMerchantSettlementAccountingService(fake.pool);
    await expect(service.post({
      tenantId: "tenant-1", batchId: "batch-1", actorId: "poster-1",
      actorRole: "operations" as never
    })).resolves.toEqual({ outcome: "not_authorized" });
    await expect(service.postForPlatform(
      "batch-1", "poster-1", "operations" as never
    )).resolves.toEqual({ outcome: "not_authorized" });
    expect(fake.statements).toHaveLength(0);
  });

});
