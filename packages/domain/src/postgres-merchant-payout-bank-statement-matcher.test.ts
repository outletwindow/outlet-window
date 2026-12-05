import { describe, expect, it, vi } from "vitest";
import type { PostgresPool } from "./postgres-iam-store.js";
import { PostgresMerchantPayoutBankStatementMatcher } from "./postgres-merchant-payout-bank-statement-matcher.js";

function fixture(rows: Array<{ match_id: string }>, createId = () => "match-1") {
  const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({
    rows, rowCount: rows.length
  }));
  return {
    matcher: new PostgresMerchantPayoutBankStatementMatcher(
      { query } as unknown as PostgresPool, createId
    ),
    query
  };
}

describe("PostgresMerchantPayoutBankStatementMatcher", () => {
  it("delegates the immutable evaluation to the database and returns its durable id", async () => {
    const f = fixture([{ match_id: "existing-match-1" }]);
    await expect(f.matcher.evaluate({
      tenantId: "tenant-1", statementRowId: "statement-row-1", actorId: "finance-1"
    })).resolves.toEqual({ matchId: "existing-match-1" });
    expect(f.query).toHaveBeenCalledWith(
      "SELECT evaluate_merchant_payout_bank_statement_match($1,$2,$3,$4) AS match_id",
      ["match-1", "tenant-1", "statement-row-1", "finance-1"]
    );
  });

  it("rejects invalid identifiers before querying", async () => {
    const f = fixture([{ match_id: "match-1" }]);
    await expect(f.matcher.evaluate({
      tenantId: "bad tenant", statementRowId: "row-1", actorId: "finance-1"
    })).rejects.toThrow("invalid_merchant_payout_bank_statement_evaluation");
    expect(f.query).not.toHaveBeenCalled();
  });

  it("rejects an invalid generated match id", async () => {
    const f = fixture([{ match_id: "match-1" }], () => "bad id");
    await expect(f.matcher.evaluate({
      tenantId: "tenant-1", statementRowId: "row-1", actorId: "finance-1"
    })).rejects.toThrow("invalid_merchant_payout_bank_statement_match_id");
    expect(f.query).not.toHaveBeenCalled();
  });

  it("fails closed when the database returns no durable match id", async () => {
    const f = fixture([]);
    await expect(f.matcher.evaluate({
      tenantId: "tenant-1", statementRowId: "row-1", actorId: "finance-1"
    })).rejects.toThrow("merchant_payout_bank_statement_evaluation_returned_no_match");
  });
});
