import { describe, expect, it } from "vitest";
import { parseMoyasarTransferLinesPage, parseMoyasarTransferPage } from "./moyasar-transfer-settlement-evidence.js";

const meta = { current_page: 1, next_page: null, prev_page: null, total_pages: 1, total_count: 1 };
const transfer = {
  id: "22745f84-c648-5d39-b81a-66066c293d54",
  recipient_type: "Entity",
  recipient_id: "3a83ae78-bcd9-51fe-bd23-69cdbc8b212f",
  currency: "SAR",
  amount: 120000,
  fee: 0,
  tax: 0,
  reference: "bank_ref_789",
  transaction_count: 4,
  created_at: "2026-11-30T10:00:00.000Z"
};

describe("Moyasar transfer settlement evidence decoder", () => {
  it("decodes documented transfer summaries without exposing destination data", () => {
    const result = parseMoyasarTransferPage({ transfers: [transfer], meta });
    expect(result.transfers[0]).toEqual({
      providerTransferId: transfer.id,
      recipientType: "Entity",
      recipientId: transfer.recipient_id,
      currency: "SAR",
      amountMinor: 120000,
      feeMinor: 0,
      taxMinor: 0,
      reference: "bank_ref_789",
      transactionCount: 4,
      createdAtUtc: "2026-11-30T10:00:00.000Z"
    });
    expect(JSON.stringify(result)).not.toContain("iban");
  });

  it("rejects unsafe amounts, malformed currencies, and duplicate transfer IDs", () => {
    expect(() => parseMoyasarTransferPage({ transfers: [{ ...transfer, amount: Number.MAX_SAFE_INTEGER + 1 }], meta }))
      .toThrow("invalid_moyasar_transfer_amount");
    expect(() => parseMoyasarTransferPage({ transfers: [{ ...transfer, currency: "sar" }], meta }))
      .toThrow("invalid_moyasar_transfer_currency");
    expect(() => parseMoyasarTransferPage({ transfers: [transfer, transfer], meta }))
      .toThrow("duplicate_moyasar_transfer_id");
  });

  it("rejects inconsistent pagination instead of silently skipping pages", () => {
    expect(() => parseMoyasarTransferPage({
      transfers: [transfer],
      meta: { ...meta, current_page: 2, total_pages: 3, next_page: 3, prev_page: null }
    })).toThrow("inconsistent_moyasar_transfer_pagination");
  });

  it("decodes transfer lines and preserves provider line types", () => {
    const result = parseMoyasarTransferLinesPage({
      lines: [{ payment_id: "53e1ddbc-8280-51aa-9077-918dd3dff0bc", type: "payment", amount: 10000, fee: 150, tax: 22.5 }],
      meta
    });
    expect(result.lines[0]).toEqual({
      paymentId: "53e1ddbc-8280-51aa-9077-918dd3dff0bc",
      lineType: "payment",
      amountMinor: 10000,
      feeMinor: 150,
      taxMinor: 22.5
    });
  });

  it("rejects malformed transfer line amounts and missing pagination", () => {
    expect(() => parseMoyasarTransferLinesPage({
      lines: [{ payment_id: "payment-1", type: "payment", amount: -1, fee: 0, tax: 0 }],
      meta
    })).toThrow("invalid_moyasar_transfer_line_amount");
    expect(() => parseMoyasarTransferLinesPage({ lines: [] }))
      .toThrow("invalid_moyasar_transfer_page_meta");
  });
});
