import { describe, expect, it, vi } from "vitest";
import type { PostgresPool } from "./postgres-iam-store.js";
import { PostgresMerchantBankStatementImporter } from "./postgres-merchant-bank-statement-importer.js";

const csv = [
  "transaction_id,direction,amount,currency,booked_at,reference",
  "bank-tx-001,debit,125.40,SAR,2026-12-01T10:15:00+03:00,payout-ref-001",
  "bank-tx-002,credit,20.00,SAR,2026-12-01T11:15:00+03:00,deposit-002"
].join("\n");
const input = {
  mappingId:"mapping-1",actorId:"finance-1",
  actorRole:"finance" as const,periodStartUtc:"2026-12-01T00:00:00Z",
  periodEndUtc:"2026-12-02T00:00:00Z",sourceFilename:"statement.csv",
  bytes:new TextEncoder().encode(csv),
  columns:{transactionId:"transaction_id",direction:"direction",amount:"amount",
    currency:"currency",bookedAt:"booked_at",bankReference:"reference"},
  currencyMinorUnits:{SAR:2}
};

function fakePool(options: {
  mapping?: boolean; duplicate?: boolean; failAt?: "row" | "audit";
} = {}) {
  const calls: string[] = [];
  let rowInserts = 0;
  const client = {
    query: vi.fn(async (sql: string) => {
      calls.push(sql);
      if (sql.includes("FROM merchant_payout_bank_account_mappings m") && sql.includes("bank.is_active") && sql.includes("clearing.is_active")) {
        return {rows:options.mapping===false?[]:[{
          id:"mapping-1",tenant_id:"tenant-1",bank_account_id:"bank-cash-1",currency:"SAR"
        }],rowCount:options.mapping===false?0:1};
      }
      if (sql.startsWith("INSERT INTO merchant_payout_bank_statement_batches")) {
        return {rows:options.duplicate?[]:[{id:"batch-1"}],rowCount:options.duplicate?0:1};
      }
      if (sql.startsWith("SELECT b.id, count(r.id)")) {
        return {rows:[{id:"batch-existing",row_count:"2"}],rowCount:1};
      }
      if (sql.startsWith("INSERT INTO merchant_payout_bank_statement_rows")) {
        rowInserts += 1;
        if (options.failAt==="row") throw Object.assign(new Error("unique conflict"),{code:"23505"});
        return {rows:[],rowCount:1};
      }
      if (sql.startsWith("INSERT INTO audit_events")) {
        if (options.failAt==="audit") throw new Error("audit unavailable");
        return {rows:[],rowCount:1};
      }
      return {rows:[],rowCount:0};
    }),
    release:vi.fn()
  };
  const pool = {connect:vi.fn(async()=>client)} as unknown as PostgresPool;
  return {pool,client,calls,get rowInserts(){return rowInserts;}};
}

describe("Postgres merchant bank statement importer", () => {
  it("persists all rows and audit evidence in one transaction", async () => {
    const fake = fakePool();
    const ids = ["batch-new","row-1","row-2","audit-1","correlation-1"];
    const importer = new PostgresMerchantBankStatementImporter(fake.pool,()=>ids.shift()!);
    const result = await importer.import(input);
    expect(result).toMatchObject({outcome:"imported",batchId:"batch-1",rowCount:2});
    expect(fake.calls[0]).toBe("BEGIN");
    expect(fake.calls[1]).toContain("FOR SHARE OF m,bank,clearing");
    expect(fake.client.query).toHaveBeenCalledWith(expect.stringContaining("FROM merchant_payout_bank_account_mappings m"),["mapping-1"]);
    expect(fake.calls.at(-1)).toBe("COMMIT");
    expect(fake.rowInserts).toBe(2);
    expect(fake.calls.filter(sql=>sql.startsWith("INSERT INTO audit_events"))).toHaveLength(1);
    expect(fake.client.release).toHaveBeenCalledOnce();
  });

  it("returns the existing batch on an idempotent same-file retry", async () => {
    const fake = fakePool({duplicate:true});
    const ids = ["unused-batch","duplicate-audit","duplicate-correlation"];
    const importer = new PostgresMerchantBankStatementImporter(fake.pool,()=>ids.shift()!);
    const result = await importer.import(input);
    expect(result).toMatchObject({outcome:"duplicate",batchId:"batch-existing",rowCount:2});
    expect(fake.rowInserts).toBe(0);
    expect(fake.calls.at(-1)).toBe("COMMIT");
  });

  it("fails closed when the bank account has no approved payout-clearing mapping", async () => {
    const fake = fakePool({mapping:false});
    const importer = new PostgresMerchantBankStatementImporter(fake.pool,()=> "id-1");
    await expect(importer.import(input)).rejects.toThrow("approved_active_bank_account_mapping_required");
    expect(fake.calls.at(-1)).toBe("ROLLBACK");
    expect(fake.rowInserts).toBe(0);
  });

  it("rolls back the entire batch if a transaction ID already exists", async () => {
    const fake = fakePool({failAt:"row"});
    const importer = new PostgresMerchantBankStatementImporter(fake.pool,()=> "id-1");
    await expect(importer.import(input)).rejects.toThrow("statement_transaction_already_imported");
    expect(fake.calls.at(-1)).toBe("ROLLBACK");
    expect(fake.calls.some(sql=>sql==="COMMIT")).toBe(false);
  });

  it("rolls back evidence when the audit event cannot be written", async () => {
    const fake = fakePool({failAt:"audit"});
    const importer = new PostgresMerchantBankStatementImporter(fake.pool,()=> "id-1");
    await expect(importer.import(input)).rejects.toThrow("audit unavailable");
    expect(fake.calls.at(-1)).toBe("ROLLBACK");
  });

  it("rejects impossible calendar dates in the declared statement period", async () => {
    const fake = fakePool();
    const importer = new PostgresMerchantBankStatementImporter(fake.pool,()=> "id-1");
    await expect(importer.import({
      ...input,periodStartUtc:"2026-02-30T00:00:00Z"
    })).rejects.toThrow("invalid_merchant_bank_statement_import");
    expect(fake.pool.connect).not.toHaveBeenCalled();
  });

  it("rolls back when a parsed row falls outside the declared statement period", async () => {
    const fake = fakePool();
    const importer = new PostgresMerchantBankStatementImporter(fake.pool,()=> "id-1");
    await expect(importer.import({
      ...input,periodStartUtc:"2026-12-01T08:00:00Z",periodEndUtc:"2026-12-01T09:00:00Z"
    })).rejects.toThrow("statement_row_outside_declared_period");
    expect(fake.pool.connect).toHaveBeenCalledOnce();
    expect(fake.calls[0]).toBe("BEGIN");
    expect(fake.calls.at(-1)).toBe("ROLLBACK");
    expect(fake.rowInserts).toBe(0);
    expect(fake.calls.some(sql=>sql.startsWith("INSERT INTO merchant_payout_bank_statement_batches"))).toBe(false);
  });
});
