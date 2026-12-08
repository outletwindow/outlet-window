import { describe, expect, it } from "vitest";
import { parseMerchantBankStatementCsv } from "./merchant-bank-statement-csv-import.js";

const columns = {
  transactionId: "transaction_id",
  direction: "direction",
  amount: "amount",
  currency: "currency",
  bookedAt: "booked_at",
  bankReference: "reference"
};
const options = { expectedCurrency: "SAR", currencyMinorUnits: { SAR: 2 }, columns };
function bytes(value: string): Uint8Array { return new TextEncoder().encode(value); }
const valid = [
  "transaction_id,direction,amount,currency,booked_at,reference",
  "bank-tx-001,debit,125.40,SAR,2026-12-01T10:15:00+03:00,payout-ref-001"
].join("\n");

describe("merchant bank statement CSV import parser", () => {
  it("parses a valid statement using exact minor-unit arithmetic and UTC timestamps", () => {
    const parsed = parseMerchantBankStatementCsv({ ...options, bytes: bytes(valid) });
    expect(parsed.currency).toBe("SAR");
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]).toMatchObject({
      transactionId: "bank-tx-001",
      direction: "debit",
      amountMinor: 12540,
      currency: "SAR",
      bankReference: "payout-ref-001",
      bookedAtUtc: "2026-12-01T07:15:00.000Z",
      sourceLine: 2
    });
    expect(parsed.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(parsed.rows[0]!.sourceRowSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("supports quoted commas and escaped quotes without changing transaction identity", () => {
    const csv = [
      "transaction_id,direction,amount,currency,booked_at,reference",
      '"bank,tx ""7""",debit,10.25,SAR,2026-12-01T10:15:00Z,"ref,7"'
    ].join("\n");
    const parsed = parseMerchantBankStatementCsv({ ...options, bytes: bytes(csv) });
    expect(parsed.rows[0]?.transactionId).toBe('bank,tx "7"');
    expect(parsed.rows[0]?.bankReference).toBe("ref,7");
  });

  it("rejects malformed UTF-8", () => {
    expect(() => parseMerchantBankStatementCsv({
      ...options, bytes: new Uint8Array([0xc3, 0x28])
    })).toThrow("statement_csv_invalid_utf8");
  });

  it("rejects timezone-less bank timestamps", () => {
    const csv = valid.replace("2026-12-01T10:15:00+03:00", "2026-12-01 10:15:00");
    expect(() => parseMerchantBankStatementCsv({ ...options, bytes: bytes(csv) }))
      .toThrow("statement_timestamp_requires_explicit_timezone");
  });

  it("rejects impossible calendar dates and invalid clock or offset values", () => {
    for (const timestamp of [
      "2026-02-30T10:15:00Z",
      "2026-13-01T10:15:00Z",
      "2026-12-01T24:00:00Z",
      "2026-12-01T10:60:00Z",
      "2026-12-01T10:15:00+14:30",
      "2026-12-01T10:15:00-00:00"
    ]) {
      const csv = valid.replace("2026-12-01T10:15:00+03:00", timestamp);
      expect(() => parseMerchantBankStatementCsv({ ...options, bytes: bytes(csv) }))
        .toThrow("invalid_statement_timestamp");
    }
  });

  it("rejects timestamp precision that JavaScript would silently truncate", () => {
    const csv = valid.replace("2026-12-01T10:15:00+03:00", "2026-12-01T10:15:00.123456Z");
    expect(() => parseMerchantBankStatementCsv({ ...options, bytes: bytes(csv) }))
      .toThrow("statement_timestamp_requires_explicit_timezone");
  });

  it("rejects amounts with excess fractional precision rather than rounding", () => {
    const csv = valid.replace("125.40", "125.401");
    expect(() => parseMerchantBankStatementCsv({ ...options, bytes: bytes(csv) }))
      .toThrow("statement_amount_fraction_exceeds_currency_precision");
  });

  it("rejects zero, negative, malformed and unsafe amounts", () => {
    for (const amount of ["0", "-1.00", "1e3", "90071992547409.92"]) {
      const csv = valid.replace("125.40", amount);
      expect(() => parseMerchantBankStatementCsv({ ...options, bytes: bytes(csv) })).toThrow();
    }
  });

  it("rejects a statement currency that differs from the approved account currency", () => {
    const csv = valid.replace(",SAR,", ",USD,");
    expect(() => parseMerchantBankStatementCsv({ ...options, bytes: bytes(csv) }))
      .toThrow("statement_currency_mapping_mismatch");
  });

  it("rejects duplicate transaction identifiers inside one file", () => {
    const csv = valid + "\nbank-tx-001,credit,125.40,SAR,2026-12-01T10:16:00+03:00,another-ref";
    expect(() => parseMerchantBankStatementCsv({ ...options, bytes: bytes(csv) }))
      .toThrow("duplicate_statement_transaction_id");
  });

  it("rejects a row with missing or extra columns", () => {
    const csv = valid + "\nsecond,debit,10.00,SAR,2026-12-01T10:16:00Z";
    expect(() => parseMerchantBankStatementCsv({ ...options, bytes: bytes(csv) }))
      .toThrow("statement_csv_column_count_mismatch");
  });

  it("enforces byte and row limits before returning any rows", () => {
    expect(() => parseMerchantBankStatementCsv({
      ...options, bytes: bytes(valid), maxBytes: 10
    })).toThrow("invalid_merchant_bank_statement_csv_input");
    expect(() => parseMerchantBankStatementCsv({
      ...options, bytes: bytes(valid), maxRows: 0
    })).toThrow("invalid_merchant_bank_statement_csv_input");
  });

  it("rejects duplicate or empty headers and unterminated quotes", () => {
    expect(() => parseMerchantBankStatementCsv({
      ...options, bytes: bytes(valid.replace("reference", "amount"))
    })).toThrow("statement_csv_headers_invalid_or_duplicated");
    expect(() => parseMerchantBankStatementCsv({
      ...options, bytes: bytes(valid + '\n"unfinished')
    })).toThrow("unterminated_csv_quote");
  });

  it("rejects non-debit rows only at the matching stage, preserving credit evidence", () => {
    const csv = valid.replace("debit", "credit");
    const parsed = parseMerchantBankStatementCsv({ ...options, bytes: bytes(csv) });
    expect(parsed.rows[0]?.direction).toBe("credit");
  });
});
