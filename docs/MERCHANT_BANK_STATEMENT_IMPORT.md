# Merchant Bank Statement Import Contract

Status: Implementation in progress — sandbox/test data only; no live bank connection.

## Safety boundary

Statement import stores immutable evidence only. It must not confirm payouts, change settlement status, post journals, initiate transfers, or resolve exceptions automatically.

## Implemented in this branch

- Strict UTF-8 CSV parser with bounded bytes, rows and field lengths.
- Explicit versioned column mapping; no guessing bank formats.
- ISO-8601 transaction timestamps require an explicit timezone; local bank timestamps must be normalized by a bank-specific adapter first.
- Exact integer minor-unit arithmetic; rejects negative, zero, malformed, excessive precision and unsafe amounts without rounding.
- Currency must match the approved account currency and a configured currency precision.
- Duplicate transaction IDs inside a file are rejected.
- Original file SHA-256 and canonical normalized row SHA-256 are calculated.
- PostgreSQL importer accepts only an approved mapping ID, resolves tenant/account/currency from the database, locks the mapping and both ledger accounts, and requires the bank-cash and payout-clearing accounts to remain active before persisting batch, rows and audit in one transaction.
- Match evaluation revalidates both mapped ledger accounts as active bank-cash/payout-clearing assets and locks them while recording immutable match evidence; a mapping approved before account deactivation cannot authorize a later match.
- Finance-only `POST /api/v1/platform/bank-statements/import` accepts `text/csv` and an approved `mappingId`; tenant, bank account and currency are never accepted as trusted import scope from the client. Actor identity and role come from the authenticated session.
- The PostgreSQL app composition root wires a canonical CSV adapter with `transaction_id,direction,amount,currency,booked_at,bank_reference` headers and common two-decimal currencies; alternative bank layouts require an explicitly configured column mapping.
- Finance-only tenant-scoped read endpoints list imported batches and return normalized transaction rows; they do not return original file bytes.
- The original CSV file is not retained by this implementation. Only its SHA-256 digest, filename metadata and normalized immutable rows are stored.
- Same-file retries return the existing batch as an idempotent duplicate.
- A transaction-ID conflict from another source file fails the entire transaction; no prior evidence is overwritten.
- Rows outside the declared statement period are rejected before any evidence is inserted; the transaction is rolled back.

## Required API boundary

The API must derive tenant and actor identity from the verified server session. It must require a dedicated finance-only import grant and verify the finance/platform reviewer role. Never accept tenant ID, actor ID, role, bank account ID, currency or permission as trusted caller-provided values. Resolve import scope from the approved mapping ID and verify both linked financial accounts are active under row locks.

The API must enforce a maximum upload size, content type, row count and explicit bank adapter configuration. It must not log statement contents, full bank references, personal data or raw file bytes.

## Remaining work

1. Add a sanitized fixture and explicit adapter for the selected Saudi bank CSV layout and timezone rule.
2. Decide whether original statement files must be retained in encrypted object storage, with an approved retention schedule.
3. Add exception-specific import reporting and a review workflow for conflicting bank transaction IDs.
4. Review the complete stacked branch sequence and obtain finance/accounting approval before production activation.

## Not enabled

No live bank connector, original-file object storage, payout confirmation, accounting journal posting or money movement is enabled by this work.
