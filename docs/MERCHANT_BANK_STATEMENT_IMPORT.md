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
- PostgreSQL importer verifies a tenant/bank-account/currency mapping, persists batch and rows, and appends the audit event in one transaction.
- Finance-only `POST /api/v1/platform/bank-statements/import` accepts `text/csv`; tenant and bank account are explicit target selectors, while actor identity and role come from the authenticated session.
- The PostgreSQL app composition root wires a canonical CSV adapter with `transaction_id,direction,amount,currency,booked_at,bank_reference` headers and common two-decimal currencies; alternative bank layouts require an explicitly configured column mapping.
- Same-file retries return the existing batch as an idempotent duplicate.
- A transaction-ID conflict from another source file fails the entire transaction; no prior evidence is overwritten.
- Rows outside the declared statement period are rejected before opening a database transaction.

## Required API boundary

The API must derive tenant and actor identity from the verified server session. It must require a dedicated finance-only import grant and verify the finance/platform reviewer role. Never accept tenant ID, actor ID, role, bank account ID or permission as trusted caller-provided values.

The API must enforce a maximum upload size, content type, row count and explicit bank adapter configuration. It must not log statement contents, full bank references, personal data or raw file bytes.

## Remaining work

1. Add database integration tests against migrations 0084–0086.
2. Add sanitized fixtures for the selected bank's CSV layout and explicit timezone rule.
3. Add read-only import batch details and exception reporting.
4. Verify no changes to payout state, settlement state, financial journals or provider outbox during import.
5. Run full CI and review migration ordering against the complete settlement branch stack.

## Not enabled

No live bank connector, original-file object storage, payout confirmation, accounting journal posting or money movement is enabled by this work.
