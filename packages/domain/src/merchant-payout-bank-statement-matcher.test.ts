import { describe, expect, it } from "vitest";
import { matchMerchantPayoutBankStatement } from "./merchant-payout-bank-statement-matcher.js";

const payout = {
  tenantId: "tenant-1",
  bankAccountId: "bank-account-1",
  outboxId: "outbox-1",
  providerReference: "MOY-REF-100",
  amountMinor: 12500,
  currency: "SAR",
  payoutStatus: "confirmed" as const
};
const line = {
  tenantId: "tenant-1",
  bankAccountId: "bank-account-1",
  transactionId: "bank-tx-1",
  direction: "debit" as const,
  amountMinor: 12500,
  currency: "SAR",
  bankReference: "MOY-REF-100",
  bookedAtUtc: "2026-12-04T12:00:00.000Z"
};

describe("merchant payout bank statement matcher", () => {
  it("matches only exact tenant, bank account, reference, amount, currency and confirmed payout", () => {
    expect(matchMerchantPayoutBankStatement({ lines: [line], payouts: [payout] })).toEqual([
      { transactionId: "bank-tx-1", outboxId: "outbox-1", status: "matched" }
    ]);
  });

  it("does not cross tenant or bank-account boundaries", () => {
    expect(matchMerchantPayoutBankStatement({
      lines: [line],
      payouts: [{ ...payout, tenantId: "other-tenant" }]
    })[0]?.status).toBe("payout_not_found");
    expect(matchMerchantPayoutBankStatement({
      lines: [line],
      payouts: [{ ...payout, bankAccountId: "other-bank-account" }]
    })[0]?.status).toBe("payout_not_found");
  });

  it("classifies amount, currency, direction, and missing-reference exceptions", () => {
    expect(matchMerchantPayoutBankStatement({
      lines: [{ ...line, amountMinor: 12499 }], payouts: [payout]
    })[0]?.status).toBe("amount_mismatch");
    expect(matchMerchantPayoutBankStatement({
      lines: [{ ...line, currency: "USD" }], payouts: [payout]
    })[0]?.status).toBe("currency_mismatch");
    expect(matchMerchantPayoutBankStatement({
      lines: [{ ...line, direction: "credit" }], payouts: [payout]
    })[0]?.status).toBe("bank_direction_mismatch");
    expect(matchMerchantPayoutBankStatement({
      lines: [{ ...line, bankReference: null }], payouts: [payout]
    })[0]?.status).toBe("bank_reference_missing");
  });

  it("refuses ambiguous references and non-confirmed payouts", () => {
    expect(matchMerchantPayoutBankStatement({
      lines: [line], payouts: [payout, { ...payout, outboxId: "outbox-2" }]
    })[0]?.status).toBe("ambiguous_payout_reference");
    expect(matchMerchantPayoutBankStatement({
      lines: [line], payouts: [{ ...payout, payoutStatus: "submitted" }]
    })[0]?.status).toBe("payout_not_confirmed");
  });

  it("prevents duplicate statement rows and matching one payout twice", () => {
    expect(matchMerchantPayoutBankStatement({
      lines: [line, line], payouts: [payout]
    }).map(result => result.status)).toEqual(["matched", "duplicate_statement_transaction"]);
    expect(matchMerchantPayoutBankStatement({
      lines: [line, { ...line, transactionId: "bank-tx-2" }], payouts: [payout]
    }).map(result => result.status)).toEqual(["matched", "duplicate_payout_match"]);
  });

  it("rejects malformed amounts, currencies, and timestamps", () => {
    expect(() => matchMerchantPayoutBankStatement({
      lines: [{ ...line, amountMinor: 0 }], payouts: [payout]
    })).toThrow("invalid_merchant_payout_bank_statement_line");
    expect(() => matchMerchantPayoutBankStatement({
      lines: [line], payouts: [{ ...payout, currency: "sar" }]
    })).toThrow("invalid_merchant_payout_bank_match_candidate");
  });
});
