# Merchant Bank Statement Import Contract

Status: Implementation contract — no live bank connection enabled.

## Goal

Persist bank-provided statement files and normalized transaction rows as immutable, tenant-scoped evidence. Importing evidence must never confirm a payout, approve a settlement, post a journal, or initiate a transfer.

## Existing database boundary

Migrations 0084–0086 already provide:
- Immutable statement batches keyed by tenant, bank account, currency and source SHA-256.
- Immutable normalized statement rows with transaction identity, debit/credit direction, positive minor-unit amount, currency, bank reference, booking timestamp and source-row digest.
- Immutable exact-match outcomes and one-to-one payout matching protections.
- Serialized evaluation against a confirmed payout outbox row.

The importer must use these existing tables and must not create a second statement-evidence model.

## Import API contract

Add a finance-only import operation. The server must derive tenant and actor identity from the verified session and enforce a dedicated statement-import permission. Never accept a trusted tenant ID, actor ID, bank account ID or permission from an untrusted body.

Required inputs:
- Approved bank-account mapping identifier (resolved server-side to tenant, bank cash account and currency).
- Statement period start and end.
- Original filename as display metadata only.
- File bytes.

The API must enforce a configured maximum file size, supported content type and bounded row count before persistence. Reject archives, macros, executable content and unsupported formats. Do not log statement contents, account numbers, personal data or raw file bytes.

## Parsing and normalization

Start with a deterministic CSV adapter; add other bank formats only through explicit adapters and fixtures.

- Decode UTF-8 strictly; reject malformed encoding rather than silently replacing bytes.
- Require an explicit, versioned column mapping for date, transaction ID, direction, amount, currency and bank reference.
- Parse dates with an explicit bank timezone/offset rule; persist UTC timestamps.
- Parse decimal amounts into integer minor units without floating-point arithmetic or rounding.
- Require a supported ISO currency and exact match to the approved bank-account mapping.
- Normalize direction to debit or credit; never infer it from amount sign alone unless the bank adapter explicitly defines that rule.
- Preserve the original bank transaction ID and reference exactly after safe whitespace normalization; do not fuzzy-match references.
- Reject duplicate transaction IDs within the file and conflicts with already-imported tenant/bank-account transaction IDs.
- Calculate SHA-256 for the original file and each canonical normalized row. Re-import of the same file for the same tenant/account must return an idempotent duplicate result, not duplicate rows.
- Validate every row before writing. A malformed file must not leave a partially imported batch.

## Atomic persistence

Within one database transaction:
1. Verify the approved bank-account mapping is active and matches tenant/currency.
2. Insert the immutable statement batch using the source file digest as its idempotency key.
3. Insert all normalized immutable rows.
4. Append an audit event with actor, tenant, bank account reference, batch ID, file digest, row count and import adapter/version.
5. Commit only if every row and audit event succeeds.

On a unique conflict for an existing source digest, return the existing batch identity as an idempotent duplicate. On a conflicting transaction ID with a different source file, fail the entire import and raise a reconciliation exception; do not overwrite prior evidence.

## Match evaluation boundary

Import and match evaluation are separate operations. Import does not automatically mark a row matched. A separately authorized finance operator evaluates eligible rows through the existing database matcher. Exact reference, debit direction, amount, currency, tenant and confirmed payout checks remain mandatory. Ambiguous or unmatched cases remain exceptions for review.

## Audit and access

- Require separate read, import and evaluate permissions.
- Enforce tenant isolation on every read and write.
- Keep original files in encrypted object storage with restricted retention and access; store only an opaque object reference if retention of the source file is approved. Never store raw bank credentials.
- Record who imported, when, adapter version, source digest, row count and result.
- Do not allow updates, deletes or truncation of evidence.
- Do not expose full bank references or account identifiers to merchant-facing roles unless explicitly authorized.

## Required tests

- Valid CSV import and exact minor-unit conversion.
- Invalid UTF-8, malformed CSV, missing columns and unsupported currency.
- Invalid/ambiguous date and timezone handling.
- Negative, zero, excessive and fractional-minor-unit amounts.
- Duplicate transaction IDs within one file and across imports.
- Same-file idempotent retry.
- Cross-tenant and wrong-bank-account rejection.
- Currency mismatch against bank-account mapping.
- Atomic rollback when any row or audit insertion fails.
- File-size and row-count limits.
- No partial persistence and no sensitive-data logging.
- Import permission versus read/evaluate permission separation.
- Verify import does not alter payout status, settlement status, journal rows or provider outbox state.

## Rollout gates

No production import activation until:
- A bank-specific CSV format and timezone are documented with sanitized fixtures.
- Object-storage retention and encryption are configured if original-file retention is required.
- Finance permissions and audit event type are registered and tested.
- PostgreSQL integration, API tests, typecheck, lint and build pass.
- Finance operations approve the reconciliation exception workflow.

This contract does not certify a bank integration or enable money movement.
