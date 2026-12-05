import { describe, expect, it, vi } from "vitest";
import type { PostgresPool } from "./postgres-iam-store.js";
import { PostgresMerchantBankStatementMatchReader } from "./postgres-merchant-bank-statement-match-reader.js";

const base = {
  tenant_id: "tenant-1", batch_id: "batch-1", bank_account_id: "bank-1",
  source_filename: "statement.csv", statement_row_id: "row-1", transaction_id: "tx-1",
  direction: "debit" as const, amount_minor: "12500", currency: "SAR",
  bank_reference: "payout-ref-1", booked_at: "2026-12-01T10:00:00.000Z",
  match_id: "match-1", outcome: "matched" as const, exception_code: null,
  candidate_outbox_id: "outbox-1", matched_outbox_id: "outbox-1",
  evaluated_by: "finance-1", evaluated_at: "2026-12-01T10:01:00.000Z"
};

function fixture(rows: unknown[]) {
  const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows, rowCount: rows.length }));
  return {
    reader: new PostgresMerchantBankStatementMatchReader({ query } as unknown as PostgresPool),
    query
  };
}

describe("PostgresMerchantBankStatementMatchReader", () => {
  it("returns immutable match evidence with normalized timestamps and minor units", async () => {
    const f = fixture([base]);
    const rows = await f.reader.list({ tenantId: "tenant-1", outcome: "matched", limit: 25 });
    expect(rows[0]).toEqual({
      matchId: "match-1", tenantId: "tenant-1", batchId: "batch-1",
      bankAccountId: "bank-1", sourceFilename: "statement.csv", statementRowId: "row-1",
      transactionId: "tx-1", direction: "debit", amountMinor: 12500, currency: "SAR",
      bankReference: "payout-ref-1", bookedAtUtc: "2026-12-01T10:00:00.000Z",
      outcome: "matched", exceptionCode: null, candidateOutboxId: "outbox-1",
      matchedOutboxId: "outbox-1", evaluatedBy: "finance-1",
      evaluatedAtUtc: "2026-12-01T10:01:00.000Z"
    });
    expect(f.query.mock.calls[0]?.[1]).toEqual(["tenant-1", "matched", 25]);
    expect(f.query.mock.calls[0]?.[0]).toContain("LEFT JOIN merchant_payout_bank_statement_matches");
    expect(f.query.mock.calls[0]?.[0]).not.toMatch(/INSERT|UPDATE|DELETE/i);
  });

  it("labels rows without a match as unmatched", async () => {
    const f = fixture([{ ...base, match_id: null, outcome: null, exception_code: null,
      candidate_outbox_id: null, matched_outbox_id: null, evaluated_by: null, evaluated_at: null }]);
    const rows = await f.reader.list({ outcome: "unmatched" });
    expect(rows[0]?.outcome).toBe("unmatched");
    expect(rows[0]?.matchId).toBeNull();
    expect(rows[0]?.evaluatedAtUtc).toBeNull();
    expect(f.query.mock.calls[0]?.[0]).toContain("COALESCE(m.outcome,'unmatched')");
  });

  it("rejects invalid limits, tenant identifiers and outcomes", async () => {
    const f = fixture([]);
    await expect(f.reader.list({ limit: 201 })).rejects.toThrow("invalid_bank_statement_match_query");
    await expect(f.reader.list({ tenantId: "bad tenant" })).rejects.toThrow("invalid_bank_statement_match_query");
    await expect(f.reader.list({ outcome: "paid" as never })).rejects.toThrow("invalid_bank_statement_match_query");
  });

  it("rejects unsafe amounts and invalid timestamps rather than rounding", async () => {
    const badAmount = fixture([{ ...base, amount_minor: "9007199254740993" }]);
    await expect(badAmount.reader.list()).rejects.toThrow("invalid_bank_statement_match_amount");
    const badDate = fixture([{ ...base, booked_at: "not-a-date" }]);
    await expect(badDate.reader.list()).rejects.toThrow("invalid_bank_statement_match_booked_at");
  });
});
