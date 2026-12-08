import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Actor } from "../../../packages/domain/src/authorization.js";
import type { MerchantBankStatementImportInput } from "../../../packages/domain/src/postgres-merchant-bank-statement-importer.js";
import { buildApp } from "./app.js";

describe("merchant bank statement import API", () => {
  const apps: FastifyInstance[] = [];
  afterEach(async()=>{await Promise.all(apps.splice(0).map(app=>app.close()));});

  const finance: Actor={
    id:"finance-1",role:"finance",roles:["finance"],active:true,
    grants:[{resource:"platform.merchant_bank_statement_import",actions:["read","create"],scope:{platform:true}}]
  };
  const query="mappingId=approved-map-1&periodStartUtc=2026-12-01T00%3A00%3A00Z&periodEndUtc=2026-12-02T00%3A00%3A00Z&sourceFilename=statement.csv&tenantId=attacker-tenant&bankAccountId=attacker-bank&currency=USD";
  const csv=[
    "transaction_id,direction,amount,currency,booked_at,reference",
    "bank-tx-001,debit,125.40,SAR,2026-12-01T10:15:00+03:00,payout-ref-001"
  ].join("\n");

  it("allows finance to import CSV and explicitly reports that no money moved",async()=>{
    const importer=vi.fn(async(input:MerchantBankStatementImportInput)=>({
      outcome:"imported" as const,batchId:"batch-1",rowCount:1,sourceSha256:"a".repeat(64)
    }));
    const app=buildApp({
      resolveActor:async()=>finance,
      merchantBankStatementImporter:{import:importer},
      merchantBankStatementCsvConfig:{
        columns:{transactionId:"transaction_id",direction:"direction",amount:"amount",
          currency:"currency",bookedAt:"booked_at",bankReference:"reference"},
        currencyMinorUnits:{SAR:2}
      }
    });
    apps.push(app); await app.ready();
    const response=await app.inject({
      method:"POST",url:"/api/v1/platform/bank-statements/import?"+query,
      headers:{"content-type":"text/csv"},payload:Buffer.from(csv)
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      outcome:"imported",batchId:"batch-1",rowCount:1,
      moneyTransferred:false,payoutStateChanged:false,journalPosted:false
    });
    expect(importer).toHaveBeenCalledWith(expect.objectContaining({
      mappingId:"approved-map-1",actorId:"finance-1",actorRole:"finance"
    }));
    expect(importer.mock.calls[0]?.[0]).not.toHaveProperty("tenantId");
    expect(importer.mock.calls[0]?.[0]).not.toHaveProperty("bankAccountId");
    expect(importer.mock.calls[0]?.[0]).not.toHaveProperty("currency");
  });

  it("rejects a non-finance actor even if an import grant is present",async()=>{
    const operations:Actor={...finance,id:"ops-1",role:"operations",roles:["operations"]};
    const importer=vi.fn();
    const app=buildApp({resolveActor:async()=>operations,merchantBankStatementImporter:{import:importer},
      merchantBankStatementCsvConfig:{columns:{transactionId:"id",direction:"direction",amount:"amount",
        currency:"currency",bookedAt:"date"},currencyMinorUnits:{SAR:2}}});
    apps.push(app); await app.ready();
    const response=await app.inject({method:"POST",url:"/api/v1/platform/bank-statements/import?"+query,
      headers:{"content-type":"text/csv"},payload:Buffer.from(csv)});
    expect(response.statusCode).toBe(403);
    expect(importer).not.toHaveBeenCalled();
  });

  it("requires the bank adapter configuration and importer dependency",async()=>{
    const app=buildApp({resolveActor:async()=>finance});
    apps.push(app); await app.ready();
    const response=await app.inject({method:"POST",url:"/api/v1/platform/bank-statements/import?"+query,
      headers:{"content-type":"text/csv"},payload:Buffer.from(csv)});
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({error:"bank_statement_import_unavailable"});
  });


  it("lists imported batches only through the finance read permission and tenant selector",async()=>{
    const list=vi.fn(async()=>[{
      batchId:"batch-1",tenantId:"tenant-1",bankAccountId:"bank-cash-1",currency:"SAR",
      sourceSha256:"a".repeat(64),sourceFilename:"statement.csv",
      periodStartUtc:"2026-12-01T00:00:00.000Z",periodEndUtc:"2026-12-02T00:00:00.000Z",
      importedBy:"finance-1",importedAtUtc:"2026-12-02T01:00:00.000Z",rowCount:1
    }]);
    const app=buildApp({resolveActor:async()=>finance,merchantBankStatementImports:{
      list,get:async()=>null
    }});
    apps.push(app); await app.ready();
    const response=await app.inject({method:"GET",
      url:"/api/v1/platform/bank-statements?tenantId=tenant-1&bankAccountId=bank-cash-1",
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().batches[0]).toMatchObject({batchId:"batch-1",rowCount:1});
  });

  it("returns tenant-scoped batch details without exposing original file bytes",async()=>{
    const get=vi.fn(async()=>({
      batch:{batchId:"batch-1",tenantId:"tenant-1",bankAccountId:"bank-cash-1",
        currency:"SAR",sourceSha256:"a".repeat(64),sourceFilename:"statement.csv",
        periodStartUtc:"2026-12-01T00:00:00.000Z",periodEndUtc:"2026-12-02T00:00:00.000Z",
        importedBy:"finance-1",importedAtUtc:"2026-12-02T01:00:00.000Z",rowCount:1},
      rows:[{statementRowId:"row-1",transactionId:"bank-tx-1",direction:"debit" as const,
        amountMinor:12540,currency:"SAR",bankReference:"payout-ref-1",
        bookedAtUtc:"2026-12-01T07:15:00.000Z"}]
    }));
    const app=buildApp({resolveActor:async()=>finance,merchantBankStatementImports:{
      list:async()=>[],get
    }});
    apps.push(app); await app.ready();
    const response=await app.inject({method:"GET",
      url:"/api/v1/platform/bank-statements/batch-1?tenantId=tenant-1"
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().rows[0]).toMatchObject({transactionId:"bank-tx-1",amountMinor:12540});
    expect(get).toHaveBeenCalledWith({tenantId:"tenant-1",batchId:"batch-1"});
    expect(response.body).not.toContain("originalFileBytes");
  });

  it("rejects impossible statement period dates before invoking persistence",async()=>{
    const importer=vi.fn();
    const app=buildApp({resolveActor:async()=>finance,merchantBankStatementImporter:{import:importer},
      merchantBankStatementCsvConfig:{columns:{transactionId:"id",direction:"direction",amount:"amount",
        currency:"currency",bookedAt:"date"},currencyMinorUnits:{SAR:2}}});
    apps.push(app); await app.ready();
    const response=await app.inject({method:"POST",
      url:"/api/v1/platform/bank-statements/import?mappingId=approved-map-1&periodStartUtc=2026-02-30T00%3A00%3A00Z&periodEndUtc=2026-03-02T00%3A00%3A00Z",
      headers:{"content-type":"text/csv"},payload:Buffer.from(csv)});
    expect(response.statusCode).toBe(400);
    expect(importer).not.toHaveBeenCalled();
  });

  it("rejects invalid bank account metadata before invoking persistence",async()=>{
    const importer=vi.fn();
    const app=buildApp({resolveActor:async()=>finance,merchantBankStatementImporter:{import:importer},
      merchantBankStatementCsvConfig:{columns:{transactionId:"id",direction:"direction",amount:"amount",
        currency:"currency",bookedAt:"date"},currencyMinorUnits:{SAR:2}}});
    apps.push(app); await app.ready();
    const response=await app.inject({method:"POST",
      url:"/api/v1/platform/bank-statements/import?tenantId=tenant-1&bankAccountId=bank&currency=SAR&periodStartUtc=2026-12-01T00%3A00%3A00&periodEndUtc=2026-12-02T00%3A00%3A00",
      headers:{"content-type":"text/csv"},payload:Buffer.from(csv)});
    expect(response.statusCode).toBe(400);
    expect(importer).not.toHaveBeenCalled();
  });
});
