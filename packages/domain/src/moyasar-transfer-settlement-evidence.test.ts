import { describe, expect, it } from "vitest";
import { combineMoyasarEvidencePages, parseMoyasarSettlementLinesPage, parseMoyasarSettlementPage, parseMoyasarTransferLinesPage, parseMoyasarTransferPage } from "./moyasar-transfer-settlement-evidence.js";
import type { MoyasarPageMetadata } from "./moyasar-transfer-settlement-evidence.js";

const meta = { current_page: 1, next_page: null, prev_page: null, total_pages: 1, total_count: 1 };
const evidencePage = (overrides: Partial<MoyasarPageMetadata> = {}): MoyasarPageMetadata => ({
  currentPage: 1, nextPage: null, previousPage: null, totalPages: 1, totalCount: 1, ...overrides
});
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
      meta: { ...meta, current_page: 2, total_pages: 3, next_page: 4, prev_page: 1 }
    })).toThrow("inconsistent_moyasar_transfer_pagination");
  });

  it("decodes transfer lines and preserves provider line types", () => {
    const result = parseMoyasarTransferLinesPage({
      lines: [{ payment_id: "53e1ddbc-8280-51aa-9077-918dd3dff0bc", type: "payment", amount: 10000, fee: 150, tax: 23 }],
      meta
    });
    expect(result.lines[0]).toEqual({
      paymentId: "53e1ddbc-8280-51aa-9077-918dd3dff0bc",
      lineType: "payment",
      amountMinor: 10000,
      feeMinor: 150,
      taxMinor: 23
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


const settlement = {
  id: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  recipient_type: "Entity",
  recipient_id: "c5c57597-0d06-4583-9da5-c755c4943ede",
  currency: "SAR",
  source_currency: "SAR",
  invoicing_currency: "SAR",
  amount: 24209,
  fee: 46,
  tax: 6,
  invoicing_fee: 46,
  invoicing_tax: 6,
  reference: null,
  settlement_count: 1,
  created_at: "2026-11-30T10:00:00.000Z"
};

describe("Moyasar merchant settlement API decoder", () => {
  it("decodes settlement summaries without retaining document URLs", () => {
    const result = parseMoyasarSettlementPage({ settlements: [{ ...settlement, invoice_url: "https://private.example/invoice.pdf" }], meta });
    expect(result.settlements[0]).toEqual({
      settlementId: settlement.id,
      recipientType: "Entity",
      recipientId: settlement.recipient_id,
      currency: "SAR",
      sourceCurrency: "SAR",
      invoicingCurrency: "SAR",
      amountMinor: 24209,
      feeMinor: 46,
      taxMinor: 6,
      invoicingFeeMinor: 46,
      invoicingTaxMinor: 6,
      reference: null,
      transactionCount: 1,
      createdAtUtc: "2026-11-30T10:00:00.000Z"
    });
    expect(JSON.stringify(result)).not.toContain("private.example");
  });

  it("preserves negative settlement line amounts and all documented operation types", () => {
    const result = parseMoyasarSettlementLinesPage({
      lines: [{
        payment_id: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
        type: "refund",
        currency: "SAR",
        source_currency: "SAR",
        invoicing_currency: "SAR",
        payment_amount: 25000,
        amount: -24209,
        settlement_amount: -24209,
        fee: 791,
        tax: 103,
        invoicing_fee: 0,
        invoicing_tax: 0,
        reference_number: "433115207925",
        transacted_at: "2026-11-30T10:00:00.000Z"
      }],
      meta
    });
    expect(result.lines[0]?.netAmountMinor).toBe(-24209);
    expect(result.lines[0]?.lineType).toBe("refund");
  });

  it("rejects duplicate settlement IDs, invalid currencies, and unsafe signed amounts", () => {
    expect(() => parseMoyasarSettlementPage({ settlements: [settlement, settlement], meta }))
      .toThrow("duplicate_moyasar_settlement_id");
    expect(() => parseMoyasarSettlementPage({ settlements: [{ ...settlement, currency: "sar" }], meta }))
      .toThrow("invalid_moyasar_settlement_currency");
    expect(() => parseMoyasarSettlementLinesPage({
      lines: [{
        payment_id: "payment-1", type: "chargeback", currency: "SAR", source_currency: "SAR",
        invoicing_currency: "SAR", payment_amount: 1, amount: Number.MAX_SAFE_INTEGER + 1,
        settlement_amount: 0, fee: 0, tax: 0, invoicing_fee: 0, invoicing_tax: 0,
        reference_number: null, transacted_at: "2026-11-30T10:00:00.000Z"
      }], meta
    })).toThrow("invalid_moyasar_settlement_net_amount");
  });
});


describe("Moyasar evidence pagination completeness", () => {
  it("combines all pages in order and verifies the declared total count", () => {
    const second = evidencePage({ currentPage: 2, previousPage: 1, totalPages: 2, totalCount: 2 });
    const first = evidencePage({ nextPage: 2, totalPages: 2, totalCount: 2 });
    const result = combineMoyasarEvidencePages<{ id: string }>([
      { page: second, items: [{ id: "b" }] },
      { page: first, items: [{ id: "a" }] }
    ], item => item.id);
    expect(result.map(item => item.id)).toEqual(["a", "b"]);
  });

  it("rejects missing pages, duplicate identities, and total-count mismatches", () => {
    expect(() => combineMoyasarEvidencePages<{ id: string }>([{ page: evidencePage({ totalPages: 2, totalCount: 2 }), items: [{ id: "a" }] }], item => item.id))
      .toThrow("moyasar_evidence_pages_incomplete");
    expect(() => combineMoyasarEvidencePages<{ id: string }>([{ page: evidencePage(), items: [{ id: "a" }, { id: "a" }] }], item => item.id))
      .toThrow("moyasar_evidence_duplicate_identity");
    expect(() => combineMoyasarEvidencePages<{ id: string }>([{ page: evidencePage(), items: [] }], item => item.id))
      .toThrow("moyasar_evidence_total_count_mismatch");
  });
});
