export interface MoyasarTransferEvidence {
  providerTransferId: string;
  recipientType: string;
  recipientId: string;
  currency: string;
  amountMinor: number;
  feeMinor: number;
  taxMinor: number;
  reference: string | null;
  transactionCount: number;
  createdAtUtc: string;
}

export interface MoyasarTransferLineEvidence {
  paymentId: string;
  lineType: string;
  amountMinor: number;
  feeMinor: number;
  taxMinor: number;
}

export interface MoyasarPageMetadata {
  currentPage: number;
  nextPage: number | null;
  previousPage: number | null;
  totalPages: number;
  totalCount: number;
}

export interface MoyasarTransferPage {
  transfers: MoyasarTransferEvidence[];
  page: MoyasarPageMetadata;
}

export interface MoyasarTransferLinesPage {
  lines: MoyasarTransferLineEvidence[];
  page: MoyasarPageMetadata;
}

function record(value: unknown, code: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(code);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, code: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(code);
  return value;
}

function integer(value: unknown, code: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error(code);
  return value;
}

function nullableText(value: unknown, code: string): string | null {
  return value === null || value === undefined ? null : text(value, code);
}

function timestamp(value: unknown): string {
  const raw = text(value, "invalid_moyasar_transfer_timestamp");
  const parsed = new Date(raw);
  if (!Number.isFinite(parsed.getTime())) throw new Error("invalid_moyasar_transfer_timestamp");
  return parsed.toISOString();
}

function pageMetadata(value: unknown): MoyasarPageMetadata {
  const meta = record(value, "invalid_moyasar_transfer_page_meta");
  const currentPage = integer(meta.current_page, "invalid_moyasar_transfer_current_page");
  const totalPages = integer(meta.total_pages, "invalid_moyasar_transfer_total_pages");
  const totalCount = integer(meta.total_count, "invalid_moyasar_transfer_total_count");
  const nextPage = meta.next_page === null || meta.next_page === undefined ? null : integer(meta.next_page, "invalid_moyasar_transfer_next_page");
  const previousPage = meta.prev_page === null || meta.prev_page === undefined ? null : integer(meta.prev_page, "invalid_moyasar_transfer_previous_page");
  if (currentPage < 1 || totalPages < 1 || currentPage > totalPages ||
      (nextPage !== null && nextPage !== currentPage + 1) ||
      (previousPage !== null && previousPage !== currentPage - 1) ||
      (currentPage === totalPages && nextPage !== null) ||
      (currentPage === 1 && previousPage !== null)) {
    throw new Error("inconsistent_moyasar_transfer_pagination");
  }
  return { currentPage, nextPage, previousPage, totalPages, totalCount };
}

/**
 * Strictly decodes a Moyasar aggregation-merchant transfer-list response.
 * This is provider evidence only: it does not prove bank receipt, post journals,
 * approve settlements, or initiate payouts. Raw payload retention belongs to a
 * separately authorized immutable evidence store.
 */
export function parseMoyasarTransferPage(payload: unknown): MoyasarTransferPage {
  const root = record(payload, "invalid_moyasar_transfer_page");
  if (!Array.isArray(root.transfers)) throw new Error("invalid_moyasar_transfer_list");
  const seen = new Set<string>();
  const transfers = root.transfers.map((value): MoyasarTransferEvidence => {
    const row = record(value, "invalid_moyasar_transfer");
    const providerTransferId = text(row.id, "invalid_moyasar_transfer_id");
    if (seen.has(providerTransferId)) throw new Error("duplicate_moyasar_transfer_id");
    seen.add(providerTransferId);
    const currency = text(row.currency, "invalid_moyasar_transfer_currency");
    if (!/^[A-Z]{3}$/.test(currency)) throw new Error("invalid_moyasar_transfer_currency");
    return {
      providerTransferId,
      recipientType: text(row.recipient_type, "invalid_moyasar_transfer_recipient_type"),
      recipientId: text(row.recipient_id, "invalid_moyasar_transfer_recipient_id"),
      currency,
      amountMinor: integer(row.amount, "invalid_moyasar_transfer_amount"),
      feeMinor: integer(row.fee, "invalid_moyasar_transfer_fee"),
      taxMinor: integer(row.tax, "invalid_moyasar_transfer_tax"),
      reference: nullableText(row.reference, "invalid_moyasar_transfer_reference"),
      transactionCount: integer(row.transaction_count, "invalid_moyasar_transfer_transaction_count"),
      createdAtUtc: timestamp(row.created_at)
    };
  });
  return { transfers, page: pageMetadata(root.meta) };
}

/**
 * Strictly decodes one page of payment lines for a known provider transfer.
 * Currency is inherited from the parent transfer and is intentionally not
 * fabricated here because the line endpoint does not include a currency field.
 */
export function parseMoyasarTransferLinesPage(payload: unknown): MoyasarTransferLinesPage {
  const root = record(payload, "invalid_moyasar_transfer_lines_page");
  if (!Array.isArray(root.lines)) throw new Error("invalid_moyasar_transfer_lines");
  const lines = root.lines.map((value): MoyasarTransferLineEvidence => {
    const row = record(value, "invalid_moyasar_transfer_line");
    return {
      paymentId: text(row.payment_id, "invalid_moyasar_transfer_payment_id"),
      lineType: text(row.type, "invalid_moyasar_transfer_line_type"),
      amountMinor: integer(row.amount, "invalid_moyasar_transfer_line_amount"),
      feeMinor: integer(row.fee, "invalid_moyasar_transfer_line_fee"),
      taxMinor: integer(row.tax, "invalid_moyasar_transfer_line_tax")
    };
  });
  return { lines, page: pageMetadata(root.meta) };
}


export interface MoyasarSettlementEvidence {
  settlementId: string;
  recipientType: string;
  recipientId: string;
  currency: string;
  sourceCurrency: string;
  invoicingCurrency: string;
  amountMinor: number;
  feeMinor: number;
  taxMinor: number;
  invoicingFeeMinor: number;
  invoicingTaxMinor: number;
  reference: string | null;
  transactionCount: number;
  createdAtUtc: string;
}

export interface MoyasarSettlementLineEvidence {
  paymentId: string;
  lineType: string;
  currency: string;
  sourceCurrency: string;
  invoicingCurrency: string;
  paymentAmountMinor: number;
  netAmountMinor: number;
  settlementAmountMinor: number;
  feeMinor: number;
  taxMinor: number;
  invoicingFeeMinor: number;
  invoicingTaxMinor: number;
  referenceNumber: string | null;
  transactedAtUtc: string;
}

function signedInteger(value: unknown, code: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error(code);
  return value;
}

/**
 * Decoder for Moyasar's /settlements API (distinct from aggregation-only
 * /transfers). Only non-sensitive reconciliation fields are retained.
 */
export function parseMoyasarSettlementPage(payload: unknown): {
  settlements: MoyasarSettlementEvidence[];
  page: MoyasarPageMetadata;
} {
  const root = record(payload, "invalid_moyasar_settlement_page");
  if (!Array.isArray(root.settlements)) throw new Error("invalid_moyasar_settlement_list");
  const seen = new Set<string>();
  const settlements = root.settlements.map((value): MoyasarSettlementEvidence => {
    const row = record(value, "invalid_moyasar_settlement");
    const settlementId = text(row.id, "invalid_moyasar_settlement_id");
    if (seen.has(settlementId)) throw new Error("duplicate_moyasar_settlement_id");
    seen.add(settlementId);
    const currency = text(row.currency, "invalid_moyasar_settlement_currency");
    const sourceCurrency = text(row.source_currency, "invalid_moyasar_settlement_source_currency");
    const invoicingCurrency = text(row.invoicing_currency, "invalid_moyasar_settlement_invoicing_currency");
    for (const code of [currency, sourceCurrency, invoicingCurrency]) {
      if (!/^[A-Z]{3}$/.test(code)) throw new Error("invalid_moyasar_settlement_currency");
    }
    return {
      settlementId,
      recipientType: text(row.recipient_type, "invalid_moyasar_settlement_recipient_type"),
      recipientId: text(row.recipient_id, "invalid_moyasar_settlement_recipient_id"),
      currency,
      sourceCurrency,
      invoicingCurrency,
      amountMinor: integer(row.amount, "invalid_moyasar_settlement_amount"),
      feeMinor: integer(row.fee, "invalid_moyasar_settlement_fee"),
      taxMinor: integer(row.tax, "invalid_moyasar_settlement_tax"),
      invoicingFeeMinor: integer(row.invoicing_fee, "invalid_moyasar_settlement_invoicing_fee"),
      invoicingTaxMinor: integer(row.invoicing_tax, "invalid_moyasar_settlement_invoicing_tax"),
      reference: nullableText(row.reference, "invalid_moyasar_settlement_reference"),
      transactionCount: integer(row.settlement_count, "invalid_moyasar_settlement_count"),
      createdAtUtc: timestamp(row.created_at)
    };
  });
  return { settlements, page: pageMetadata(root.meta) };
}

/**
 * Settlement line net amounts may be negative (refunds/chargebacks).
 * Preserve signed values and line types; never collapse them into payments.
 */
export function parseMoyasarSettlementLinesPage(payload: unknown): {
  lines: MoyasarSettlementLineEvidence[];
  page: MoyasarPageMetadata;
} {
  const root = record(payload, "invalid_moyasar_settlement_lines_page");
  if (!Array.isArray(root.lines)) throw new Error("invalid_moyasar_settlement_lines");
  const lines = root.lines.map((value): MoyasarSettlementLineEvidence => {
    const row = record(value, "invalid_moyasar_settlement_line");
    const currency = text(row.currency, "invalid_moyasar_settlement_line_currency");
    const sourceCurrency = text(row.source_currency, "invalid_moyasar_settlement_line_source_currency");
    const invoicingCurrency = text(row.invoicing_currency, "invalid_moyasar_settlement_line_invoicing_currency");
    for (const code of [currency, sourceCurrency, invoicingCurrency]) {
      if (!/^[A-Z]{3}$/.test(code)) throw new Error("invalid_moyasar_settlement_line_currency");
    }
    return {
      paymentId: text(row.payment_id, "invalid_moyasar_settlement_payment_id"),
      lineType: text(row.type, "invalid_moyasar_settlement_line_type"),
      currency,
      sourceCurrency,
      invoicingCurrency,
      paymentAmountMinor: integer(row.payment_amount, "invalid_moyasar_settlement_payment_amount"),
      netAmountMinor: signedInteger(row.amount, "invalid_moyasar_settlement_net_amount"),
      settlementAmountMinor: signedInteger(row.settlement_amount, "invalid_moyasar_settlement_amount"),
      feeMinor: integer(row.fee, "invalid_moyasar_settlement_line_fee"),
      taxMinor: integer(row.tax, "invalid_moyasar_settlement_line_tax"),
      invoicingFeeMinor: integer(row.invoicing_fee, "invalid_moyasar_settlement_invoicing_fee"),
      invoicingTaxMinor: integer(row.invoicing_tax, "invalid_moyasar_settlement_invoicing_tax"),
      referenceNumber: nullableText(row.reference_number, "invalid_moyasar_settlement_reference_number"),
      transactedAtUtc: timestamp(row.transacted_at)
    };
  });
  return { lines, page: pageMetadata(root.meta) };
}


/**
 * Combines already-decoded pages only when the complete page sequence is present.
 * The caller supplies the page items and a stable provider identity extractor.
 * No partial page set can be mistaken for a complete settlement import.
 */
export function combineMoyasarEvidencePages<T>(
  pages: Array<{ page: MoyasarPageMetadata; items: T[] }>,
  identity: (item: T) => string
): T[] {
  if (pages.length === 0) throw new Error("moyasar_evidence_pages_missing");
  const firstPage = pages[0];
  if (!firstPage) throw new Error("moyasar_evidence_pages_missing");
  const first = firstPage.page;
  if (pages.length !== first.totalPages) throw new Error("moyasar_evidence_pages_incomplete");
  const ordered = [...pages].sort((a, b) => a.page.currentPage - b.page.currentPage);
  const all: T[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < ordered.length; index += 1) {
    const current = ordered[index];
    if (!current) throw new Error("moyasar_evidence_pagination_inconsistent");
    if (current.page.currentPage !== index + 1 ||
        current.page.totalPages !== first.totalPages ||
        current.page.totalCount !== first.totalCount) {
      throw new Error("moyasar_evidence_pagination_inconsistent");
    }
    for (const item of current.items) {
      const key = identity(item);
      if (typeof key !== "string" || key.trim().length === 0) {
        throw new Error("moyasar_evidence_identity_missing");
      }
      if (seen.has(key)) throw new Error("moyasar_evidence_duplicate_identity");
      seen.add(key);
      all.push(item);
    }
  }
  if (all.length !== first.totalCount) throw new Error("moyasar_evidence_total_count_mismatch");
  return all;
}
