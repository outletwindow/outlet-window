import { describe, expect, it, vi } from "vitest";
import type { PostgresPool } from "./postgres-iam-store.js";
import { PostgresMerchantPayoutReconciliationReader } from "./postgres-merchant-payout-reconciliation-reader.js";

const base = {
  outbox_id:"outbox-1",payout_intent_id:"intent-1",tenant_id:"tenant-1",merchant_id:"merchant-1",
  settlement_batch_id:"batch-1",provider_key:"moyasar",provider_reference:"provider-ref",
  platform_amount_minor:"12500",platform_currency:"SAR",outbox_status:"confirmed",
  provider_event_id:"event-1",provider_event_type:"payout_confirmed",
  provider_amount_minor:"12500",provider_currency:"SAR",signature_verified:true,
  reconciliation_status:"matched",created_at:"2026-11-30T10:00:00.000Z"
};
function reader(rows: unknown[]) {
 const query=vi.fn(async (_sql:string,_values?:readonly unknown[])=>({rows,rowCount:rows.length}));
 return {instance:new PostgresMerchantPayoutReconciliationReader({query} as unknown as PostgresPool),query};
}
describe("PostgresMerchantPayoutReconciliationReader",()=>{
 it("matches a confirmed payout only against matching signed provider evidence",async()=>{
  const f=reader([base]);
  const result=await f.instance.list();
  expect(result[0]?.reconciliationStatus).toBe("matched");
  expect(f.query.mock.calls[0]?.[1]).toEqual([null, 100]);
  expect(result[0]?.platformAmountMinor).toBe(12500);
 });
 it("classifies amount and currency discrepancies without mutating records",async()=>{
  const f=reader([{...base,provider_amount_minor:"12499",reconciliation_status:"amount_mismatch"} ,{...base,outbox_id:"outbox-2",provider_currency:"USD",reconciliation_status:"currency_mismatch"}]);
  const result=await f.instance.list();
  expect(result.map(x=>x.reconciliationStatus)).toEqual(["amount_mismatch","currency_mismatch"]);
  expect(f.query.mock.calls[0]?.[1]).toEqual([null, 100]);
  expect(f.query.mock.calls[0]?.[0]).toContain("SELECT o.id AS outbox_id");
  expect(f.query.mock.calls[0]?.[0]).not.toMatch(/UPDATE|INSERT|DELETE/i);
 });
 it("applies status filtering in SQL before the bounded limit",async()=>{
  const f=reader([base]);
  await f.instance.list({status:"matched",limit:25});
  expect(f.query.mock.calls[0]?.[0]).toContain("WHERE ($1::text IS NULL OR reconciliation_status=$1)");
  expect(f.query.mock.calls[0]?.[1]).toEqual(["matched",25]);
 });
 it("keeps submitted payouts pending until a signed confirmation is recorded",async()=>{
  const f=reader([{...base,outbox_status:"submitted",provider_event_id:null,provider_event_type:null,
    provider_amount_minor:null,provider_currency:null,signature_verified:null,reconciliation_status:"awaiting_provider_confirmation"}]);
  const result=await f.instance.list();
  expect(result[0]?.reconciliationStatus).toBe("awaiting_provider_confirmation");
 });
 it("rejects invalid limits and status filters",async()=>{
  const f=reader([]);
  await expect(f.instance.list({limit:201})).rejects.toThrow("invalid_payout_reconciliation_query");
  await expect(f.instance.list({status:"unknown" as never})).rejects.toThrow("invalid_payout_reconciliation_query");
 });
});
