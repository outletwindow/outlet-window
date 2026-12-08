import { createHash } from "node:crypto";

export interface MerchantBankStatementColumnMapping {
  transactionId: string;
  direction: string;
  amount: string;
  currency: string;
  bookedAt: string;
  bankReference?: string;
}

export interface ParsedMerchantBankStatementRow {
  transactionId: string;
  direction: "debit" | "credit";
  amountMinor: number;
  currency: string;
  bankReference: string | null;
  bookedAtUtc: string;
  sourceRowSha256: string;
  sourceLine: number;
}

export interface ParsedMerchantBankStatement {
  sourceSha256: string;
  currency: string;
  rows: ParsedMerchantBankStatementRow[];
}

export interface ParseMerchantBankStatementCsvInput {
  bytes: Uint8Array;
  expectedCurrency: string;
  currencyMinorUnits: Readonly<Record<string, number>>;
  columns: MerchantBankStatementColumnMapping;
  maxBytes?: number;
  maxRows?: number;
  maxFieldLength?: number;
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_ROWS = 20_000;
const DEFAULT_MAX_FIELD_LENGTH = 2_000;
const MAX_SAFE_MINOR = BigInt(Number.MAX_SAFE_INTEGER);

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function parseCsv(text: string, maxFieldLength: number): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let afterQuote = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;

    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
          afterQuote = true;
        }
      } else {
        field += char;
      }
    } else if (afterQuote) {
      if (char === ",") {
        row.push(field);
        field = "";
        afterQuote = false;
      } else if (char === "\n" || char === "\r") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
        afterQuote = false;
        if (char === "\r" && text[i + 1] === "\n") i += 1;
      } else if (char !== " " && char !== "\t") {
        throw new Error("invalid_csv_character_after_closing_quote");
      }
    } else if (char === '"') {
      if (field.length !== 0) throw new Error("invalid_csv_quote_position");
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      if (char === "\r" && text[i + 1] === "\n") i += 1;
    } else {
      field += char;
    }

    if (field.length > maxFieldLength) throw new Error("csv_field_too_long");
  }

  if (quoted) throw new Error("unterminated_csv_quote");
  if (field.length > 0 || row.length > 0 || afterQuote) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function requiredColumn(headers: string[], name: string): number {
  const index = headers.indexOf(name.trim());
  if (!name.trim() || index < 0) throw new Error("required_csv_column_missing");
  return index;
}

function parseMinorUnits(value: string, fractionDigits: number): number {
  const normalized = value.trim();
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(normalized);
  if (!match) throw new Error("invalid_statement_amount");
  const fraction = match[2] ?? "";
  if (fraction.length > fractionDigits) throw new Error("statement_amount_fraction_exceeds_currency_precision");
  const scale = 10n ** BigInt(fractionDigits);
  const whole = BigInt(match[1]!);
  const fractional = BigInt((fraction + "0".repeat(fractionDigits)).slice(0, fractionDigits) || "0");
  const minor = whole * scale + fractional;
  if (minor <= 0n || minor > MAX_SAFE_MINOR) throw new Error("statement_amount_out_of_range");
  return Number(minor);
}

export function parseMerchantBankStatementTimestamp(value: string): string {
  const normalized = value.trim();
  // A timezone designator is mandatory; local bank timestamps must be mapped
  // to an explicit offset by a bank-specific adapter before reaching this parser.
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/.exec(normalized);
  if (!match) throw new Error("statement_timestamp_requires_explicit_timezone");

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[10] === undefined ? 0 : Number(match[10]);
  const offsetMinute = match[11] === undefined ? 0 : Number(match[11]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

  if (month < 1 || month > 12 || day < 1 || day > daysInMonth[month - 1]! ||
      hour > 23 || minute > 59 || second > 59 ||
      offsetHour > 14 || offsetMinute > 59 ||
      (offsetHour === 14 && offsetMinute !== 0) ||
      (match[8] !== "Z" && match[9] === "-" && offsetHour === 0 && offsetMinute === 0)) {
    throw new Error("invalid_statement_timestamp");
  }

  const timestamp = Date.parse(normalized);
  if (!Number.isFinite(timestamp)) throw new Error("invalid_statement_timestamp");
  return new Date(timestamp).toISOString();
}

export function parseMerchantBankStatementCsv(
  input: ParseMerchantBankStatementCsvInput
): ParsedMerchantBankStatement {
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRows = input.maxRows ?? DEFAULT_MAX_ROWS;
  const maxFieldLength = input.maxFieldLength ?? DEFAULT_MAX_FIELD_LENGTH;

  if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength === 0 ||
      !Number.isInteger(maxBytes) || maxBytes < 1 || input.bytes.byteLength > maxBytes ||
      !Number.isInteger(maxRows) || maxRows < 1 ||
      !Number.isInteger(maxFieldLength) || maxFieldLength < 1 ||
      !/^[A-Z]{3}$/.test(input.expectedCurrency)) {
    throw new Error("invalid_merchant_bank_statement_csv_input");
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  let csv: string;
  try {
    csv = decoder.decode(input.bytes);
  } catch {
    throw new Error("statement_csv_invalid_utf8");
  }
  if (csv.includes("\0")) throw new Error("statement_csv_contains_nul");
  if (csv.charCodeAt(0) === 0xfeff) csv = csv.slice(1);

  const records = parseCsv(csv, maxFieldLength);
  while (records.length > 0 && records[records.length - 1]!.length === 1 &&
         records[records.length - 1]![0] === "") records.pop();
  if (records.length < 2) throw new Error("statement_csv_has_no_data_rows");
  if (records.length - 1 > maxRows) throw new Error("statement_csv_row_limit_exceeded");

  const headers = records[0]!.map(header => header.trim());
  if (headers.some(header => !header) || new Set(headers).size !== headers.length) {
    throw new Error("statement_csv_headers_invalid_or_duplicated");
  }

  const indexes = {
    transactionId: requiredColumn(headers, input.columns.transactionId),
    direction: requiredColumn(headers, input.columns.direction),
    amount: requiredColumn(headers, input.columns.amount),
    currency: requiredColumn(headers, input.columns.currency),
    bookedAt: requiredColumn(headers, input.columns.bookedAt),
    bankReference: input.columns.bankReference
      ? requiredColumn(headers, input.columns.bankReference)
      : -1
  };
  const fractionDigits = input.currencyMinorUnits[input.expectedCurrency];
  if (!Number.isInteger(fractionDigits) || fractionDigits! < 0 || fractionDigits! > 4) {
    throw new Error("statement_currency_precision_not_configured");
  }

  const seenTransactions = new Set<string>();
  const rows: ParsedMerchantBankStatementRow[] = [];
  for (let i = 1; i < records.length; i += 1) {
    const record = records[i]!;
    if (record.length !== headers.length) throw new Error("statement_csv_column_count_mismatch");
    const transactionId = record[indexes.transactionId]!.trim();
    const directionValue = record[indexes.direction]!.trim().toLowerCase();
    const currency = record[indexes.currency]!.trim().toUpperCase();
    const bankReferenceRaw = indexes.bankReference < 0 ? "" : record[indexes.bankReference]!.trim();

    if (!transactionId || transactionId.length > 240) throw new Error("invalid_statement_transaction_id");
    if (seenTransactions.has(transactionId)) throw new Error("duplicate_statement_transaction_id");
    seenTransactions.add(transactionId);
    if (directionValue !== "debit" && directionValue !== "credit") {
      throw new Error("invalid_statement_direction");
    }
    if (currency !== input.expectedCurrency) throw new Error("statement_currency_mapping_mismatch");

    const amountMinor = parseMinorUnits(record[indexes.amount]!, fractionDigits!);
    const bookedAtUtc = parseMerchantBankStatementTimestamp(record[indexes.bookedAt]!);
    const bankReference = bankReferenceRaw || null;
    if (bankReference !== null && bankReference.length > 240) throw new Error("invalid_statement_bank_reference");

    const canonical = JSON.stringify({
      transactionId, direction: directionValue, amountMinor, currency,
      bankReference, bookedAtUtc
    });
    rows.push({
      transactionId,
      direction: directionValue,
      amountMinor,
      currency,
      bankReference,
      bookedAtUtc,
      sourceRowSha256: sha256(canonical),
      sourceLine: i + 1
    });
  }

  return {
    sourceSha256: sha256(input.bytes),
    currency: input.expectedCurrency,
    rows
  };
}
