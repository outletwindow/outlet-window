import { describe,expect,it,vi } from "vitest";
import type { PostgresPool } from "./postgres-iam-store.js";
import { PostgresMerchantBankStatementImportReader } from "./postgres-merchant-bank-statement-import-reader.js";

describe("Postgres merchant bank statement import reader",()=>{
  it("lists batches with tenant and optional bank-account scope",async()=>{
    const query=vi.fn(async()=>({rows:[{
      id:"batch-1",tenant_id:"tenant-1",bank_account_id:"bank-1",currency:"SAR",
      source_sha256:"a".repeat(64),source_filename:"statement.csv",
      period_start:new Date("2026-12-01T00:00:00Z"),period_end:new Date("2026-12-02T00:00:00Z"),
      imported_by:"finance-1",imported_at:new Date("2026-12-02T01:00:00Z"),row_count:"2"
    }],rowCount:1}));
    const reader=new PostgresMerchantBankStatementImportReader({query} as unknown as PostgresPool);
    const rows=await reader.list({tenantId:"tenant-1",bankAccountId:"bank-1",limit:20});
    expect(rows[0]).toMatchObject({
      batchId:"batch-1",tenantId:"tenant-1",bankAccountId:"bank-1",currency:"SAR",
      rowCount:2,importedBy:"finance-1",sourceFilename:"statement.csv"
    });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("WHERE b.tenant_id=$1"),["tenant-1","bank-1",20]);
  });

  it("returns batch details and normalized rows without source-file bytes",async()=>{
    const query=vi.fn()
      .mockResolvedValueOnce({rows:[{
        id:"batch-1",tenant_id:"tenant-1",bank_account_id:"bank-1",currency:"SAR",
        source_sha256:"a".repeat(64),source_filename:"statement.csv",
        period_start:"2026-12-01T00:00:00Z",period_end:"2026-12-02T00:00:00Z",
        imported_by:"finance-1",imported_at:"2026-12-02T01:00:00Z",row_count:"1"
      }],rowCount:1})
      .mockResolvedValueOnce({rows:[{
        id:"row-1",transaction_id:"bank-tx-1",direction:"debit",amount_minor:"12540",
        currency:"SAR",bank_reference:"payout-ref-1",booked_at:"2026-12-01T07:15:00Z"
      }],rowCount:1});
    const reader=new PostgresMerchantBankStatementImportReader({query} as unknown as PostgresPool);
    const details=await reader.get({tenantId:"tenant-1",batchId:"batch-1"});
    expect(details?.batch.rowCount).toBe(1);
    expect(details?.rows[0]).toMatchObject({
      statementRowId:"row-1",transactionId:"bank-tx-1",direction:"debit",
      amountMinor:12540,currency:"SAR",bankReference:"payout-ref-1",
      bookedAtUtc:"2026-12-01T07:15:00.000Z"
    });
    expect(JSON.stringify(details)).not.toContain("bytes");
    expect(query).toHaveBeenNthCalledWith(2,expect.stringContaining("WHERE tenant_id=$1 AND batch_id=$2"),["tenant-1","batch-1"]);
  });

  it("does not reveal a batch belonging to another tenant",async()=>{
    const query=vi.fn(async()=>({rows:[],rowCount:0}));
    const reader=new PostgresMerchantBankStatementImportReader({query} as unknown as PostgresPool);
    await expect(reader.get({tenantId:"tenant-other",batchId:"batch-1"})).resolves.toBeNull();
    expect(query).toHaveBeenCalledOnce();
  });

  it("rejects unsafe query limits and malformed identifiers",async()=>{
    const query=vi.fn();
    const reader=new PostgresMerchantBankStatementImportReader({query} as unknown as PostgresPool);
    await expect(reader.list({tenantId:"tenant-1",limit:201})).rejects.toThrow("invalid_bank_statement_import_query");
    await expect(reader.get({tenantId:"bad tenant",batchId:"batch-1"})).rejects.toThrow("invalid_bank_statement_import_query");
    expect(query).not.toHaveBeenCalled();
  });
});
