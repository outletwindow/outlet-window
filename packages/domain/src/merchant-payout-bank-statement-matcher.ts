export interface MerchantPayoutBankStatementLine {
  tenantId: string;
  bankAccountId: string;
  transactionId: string;
  direction: "debit" | "credit";
  amountMinor: number;
  currency: string;
  bankReference: string | null;
  bookedAtUtc: string;
}

export interface MerchantPayoutBankMatchCandidate {
  tenantId: string;
  bankAccountId: string;
  outboxId: string;
  providerReference: string;
  amountMinor: number;
  currency: string;
  payoutStatus: "confirmed" | "submitted" | "failed" | "reconciliation_required";
}

export type MerchantPayoutBankMatchStatus =
  | "matched"
  | "bank_reference_missing"
  | "payout_not_found"
  | "ambiguous_payout_reference"
  | "amount_mismatch"
  | "currency_mismatch"
  | "bank_direction_mismatch"
  | "payout_not_confirmed"
  | "duplicate_statement_transaction"
  | "duplicate_payout_match";

export interface MerchantPayoutBankMatch {
  transactionId: string;
  outboxId: string | null;
  status: MerchantPayoutBankMatchStatus;
}

/**
 * Deterministic, read-only matching of bank statement debits to already-confirmed
 * merchant payouts. It deliberately performs no fuzzy matching and never posts
 * accounting entries; a separate dual-control workflow must approve bank evidence.
 */
export function matchMerchantPayoutBankStatement(input: {
  lines: MerchantPayoutBankStatementLine[];
  payouts: MerchantPayoutBankMatchCandidate[];
}): MerchantPayoutBankMatch[] {
  const transactionIds = new Set<string>();
  const payoutMatches = new Set<string>();

  for (const line of input.lines) {
    if (!line.tenantId.trim() || !line.bankAccountId.trim() || !line.transactionId.trim() ||
        !Number.isSafeInteger(line.amountMinor) || line.amountMinor <= 0 ||
        !/^[A-Z]{3}$/.test(line.currency) ||
        !Number.isFinite(Date.parse(line.bookedAtUtc))) {
      throw new Error("invalid_merchant_payout_bank_statement_line");
    }
  }
  for (const payout of input.payouts) {
    if (!payout.tenantId.trim() || !payout.bankAccountId.trim() || !payout.outboxId.trim() ||
        !payout.providerReference.trim() || !Number.isSafeInteger(payout.amountMinor) ||
        payout.amountMinor <= 0 || !/^[A-Z]{3}$/.test(payout.currency)) {
      throw new Error("invalid_merchant_payout_bank_match_candidate");
    }
  }

  return input.lines.map(line => {
    if (transactionIds.has(line.transactionId)) {
      return { transactionId: line.transactionId, outboxId: null, status: "duplicate_statement_transaction" };
    }
    transactionIds.add(line.transactionId);

    if (line.direction !== "debit") {
      return { transactionId: line.transactionId, outboxId: null, status: "bank_direction_mismatch" };
    }
    if (!line.bankReference?.trim()) {
      return { transactionId: line.transactionId, outboxId: null, status: "bank_reference_missing" };
    }

    const referenceCandidates = input.payouts.filter(payout =>
      payout.tenantId === line.tenantId &&
      payout.bankAccountId === line.bankAccountId &&
      payout.providerReference === line.bankReference
    );
    if (referenceCandidates.length === 0) {
      return { transactionId: line.transactionId, outboxId: null, status: "payout_not_found" };
    }
    if (referenceCandidates.length > 1) {
      return { transactionId: line.transactionId, outboxId: null, status: "ambiguous_payout_reference" };
    }

    const payout = referenceCandidates[0]!;
    if (payoutMatches.has(payout.outboxId)) {
      return { transactionId: line.transactionId, outboxId: payout.outboxId, status: "duplicate_payout_match" };
    }
    if (payout.amountMinor !== line.amountMinor) {
      return { transactionId: line.transactionId, outboxId: payout.outboxId, status: "amount_mismatch" };
    }
    if (payout.currency !== line.currency) {
      return { transactionId: line.transactionId, outboxId: payout.outboxId, status: "currency_mismatch" };
    }
    if (payout.payoutStatus !== "confirmed") {
      return { transactionId: line.transactionId, outboxId: payout.outboxId, status: "payout_not_confirmed" };
    }

    payoutMatches.add(payout.outboxId);
    return { transactionId: line.transactionId, outboxId: payout.outboxId, status: "matched" };
  });
}
