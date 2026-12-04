# Merchant settlement details API

## List settlement batches

`GET /api/v1/merchants/:merchantId/settlements?status=draft|approved&limit=50`

Returns a merchant-scoped list of settlement batch summaries, including currency, period, status, line count, and gross/deductions/net totals. The optional status filter accepts only `draft` or `approved`; the optional limit is an integer from 1 to 100 and defaults to 50. The response shape is `{ "batches": [...] }`.

The same authentication, merchant role, tenant resolution, and `merchant.settlement:read` authorization rules apply.

## Read a settlement batch

`GET /api/v1/merchants/:merchantId/settlements/:batchId`

Returns a read-only projection of one merchant settlement batch and its settlement lines.

### Authorization and privacy

- Requires an authenticated `merchant_owner` or `merchant_admin` actor.
- Requires the `merchant.settlement` resource with the `read` action scoped to the requested `merchantId`.
- The API resolves the merchant's tenant from trusted persistence; it does not accept a tenant ID from the client.
- The database lookup is scoped by tenant, merchant, and batch ID.
- A missing batch and a batch outside the merchant scope both return `404 not_found`.
- Merchant employees and branch managers cannot read settlement details through this endpoint, even if another broad grant is present.
- Amounts are returned as integer minor currency units. Unsafe integer values are rejected rather than rounded.

### Response

The response includes batch identity, currency, period, status, creation/approval timestamps, and `lines`.

Each line includes:
- order, suborder, and branch references
- contract reference
- gross, deductions, and net minor-unit amounts
- deduction breakdown entries with a code and amount

Draft batches without lines return an empty `lines` array.

### HTTP outcomes

| Status | Meaning |
| --- | --- |
| `200` | Settlement details returned |
| `401` | Unauthenticated |
| `403` | Missing scoped grant or insufficient merchant role |
| `404` | Merchant or batch not found in the authorized scope |
| `503` | Reader or merchant-tenant resolver is not configured |

## Safety boundary

This endpoint is read-only. It does not create or approve settlement batches, post accounting journals, initiate bank transfers, or confirm merchant payouts. Approval and payout execution remain separate controlled workflows.


## Platform dual-control approval endpoints

These routes are for authenticated platform staff, not merchant accounts:

### Request accounting authorization

`POST /api/v1/platform/settlements/:batchId/approval-requests`

- Requires the `platform.merchant_settlement:create` platform-scoped grant.
- Requester roles: `operations`, `finance`, `platform_admin`, or `platform_owner`.
- The API derives requester identity and role from the authenticated session. Client-supplied identity, role, tenant or merchant values are ignored.
- The database locks the batch, requires `draft`, snapshots line count and totals, and appends the audit event in the same transaction.
- A second pending request for the same batch is rejected.

### Record an independent decision

`POST /api/v1/platform/settlement-approval-requests/:requestId/decision`

Example body:

```json
{ "decision": "authorize_accounting", "reason": "Reviewed supporting settlement evidence" }
```

Use `reject` to decline the request. Approver roles are `finance`, `platform_admin`, or `platform_owner`. The requester cannot approve their own request. The database rechecks the snapshot and atomically records the decision, updates the request state and appends its audit event.

A successful `authorize_accounting` result means only `authorized_for_accounting`. It does not approve the settlement batch, post a journal, or initiate a payout. The current endpoints intentionally do not perform those actions.

### List pending approvals

`GET /api/v1/platform/settlement-approval-requests?limit=50`

Returns pending review requests ordered oldest-first. Requires the platform-scoped `platform.merchant_settlement:read` grant and a `finance`, `platform_admin`, or `platform_owner` role. The limit is an integer from 1 to 100 and defaults to 50. Operations requesters cannot browse the finance review queue.


## Payout provider entity registry

Platform administrators can register the immutable mapping between a local active merchant and the provider's platform merchant/entity identifiers:

- `GET /api/v1/platform/payout-provider-entities?tenantId=...` lists mappings (platform admin/owner only).
- `POST /api/v1/platform/payout-provider-entities` registers a mapping using `tenantId`, `merchantId`, `providerKey=moyasar`, `providerMerchantId`, and `providerEntityId`.
- `POST /api/v1/platform/payout-provider-entities/:entityId/revoke` revokes an active mapping. Revocation is terminal; create a new mapping after correcting provider-side identity.

The API records audit events and rejects duplicate active merchant/provider identities. These identifiers are routing metadata, not bank credentials. Registration does not enable transfers or create a payout instruction.

Each payout destination must reference the immutable provider-entity registry row for the same tenant, merchant, and provider. The database rejects new or newly verified destinations without an active mapping, and the provider submission outbox rejects destinations whose mapping has been revoked. The payout worker also rechecks that mapping while claiming work; revocation therefore blocks future submissions even if a destination still carries a historical `verified` status. Legacy destinations without a mapping remain stored for audit/history but cannot be newly verified or submitted. Re-registering an entity does not silently rebind an old destination; a new destination must be registered against the new mapping.

These controls validate local identity linkage only. They do not verify a bank account with Moyasar, create or send a transfer, or confirm money movement.


## Merchant payout destination administration

Platform staff manage payout destinations through these routes:

- `GET /api/v1/platform/payout-destinations?tenantId=...&merchantId=...` lists safe destination summaries. Requires `platform.merchant_payout_destination:read` and a `finance`, `platform_admin`, or `platform_owner` role.
- `POST /api/v1/platform/payout-destinations` registers a destination. Required fields: `tenantId`, `merchantId`, `providerKey=moyasar`, `currency`, `providerEntityRegistryId`, and `vaultReference`. Platform admin/owner only. New destinations always start as `pending`.
- `POST /api/v1/platform/payout-destinations/:destinationId/verify` independently approves a pending destination. Requires the `approve` grant and a `finance`, `platform_admin`, or `platform_owner` role. The creator cannot approve their own destination.
- `POST /api/v1/platform/payout-destinations/:destinationId/revoke` permanently revokes a destination. Platform admin/owner only.

The database enforces creator attribution, pending-on-create, independent approval, immutable destination identity, and terminal revocation. Revocation requires an authenticated actor and timestamp (`revoked_by`, `revoked_at`); the actor and timestamp are immutable, and a revoked destination cannot be reactivated. A destination can be verified only while its linked provider entity remains active.

### Vault reference privacy

`vaultReference` is an opaque pointer supplied by a trusted vault integration or operator. This API stores it only for internal payout-worker resolution. It is never included in destination list/create/verify responses or audit metadata. No raw IBAN, bank account number, bank credentials, or provider secrets are accepted or stored by these endpoints. A vault service integration is not provided by this API surface; supplying a reference does not prove that the referenced secret exists or is valid.

The payout outbox also rejects a direct transition from `submitted` to `confirmed` unless the same transaction has first recorded a matching, signature-verified `payout_confirmed` provider event. The event table does not grant ordinary application roles insert/update/delete access; the trusted reconciliation function records the event and posts the balanced journal atomically. A provider acceptance response remains `submitted`, never `confirmed`.


### Failed, canceled, and returned payout reconciliation

The database now provides a trusted persistence function for verified `payout_failed`, `payout_canceled`, and `payout_returned` events. When invoked by a provider adapter after signature verification and exact event decoding, it records immutable provider evidence and opens a case in `merchant_payout_exception_cases`. The Moyasar exception adapter now verifies the same signed body and event headers as the paid path, then accepts only `merchant_payout_failed`, `merchant_payout_canceled`, and `merchant_payout_returned` with matching payout status. It persists cases through the trusted database function after exact provider merchant/entity, outbox, reference, amount, currency, and status matching. The endpoint is `POST /api/v1/webhooks/payouts/moyasar/exceptions`; it uses the existing `MOYASAR_PAYOUT_WEBHOOK_SECRET` and `MOYASAR_EXPECT_LIVE` settings. Failed/canceled events require an outbox in `submitted`; returned requires an already `confirmed` outbox. The adapter deliberately leaves the outbox and financial journal unchanged pending finance review. The case starts as `open`; review status may progress to `under_review` and then `resolved`, with a resolution code, actor, and timestamp required for closure. Resolved cases are terminal.

The database function `record_verified_merchant_payout_exception` exact-matches the tenant, outbox, provider, provider reference, amount, currency, and expected outbox state. Re-delivery of the same verified provider event returns the original case; conflicting reuse of an event ID is rejected. A `payout_returned` event is accepted only for an already-confirmed payout.


### Finance review and independent case resolution

Platform finance reviewers can list exception cases with `GET /api/v1/platform/payout-exception-cases?status=open|under_review|resolved`. A reviewer starts a case using `POST /api/v1/platform/payout-exception-cases/:caseId/review`; this records the authenticated actor and timestamp. A different finance/platform administrator may close it using `POST /api/v1/platform/payout-exception-cases/:caseId/resolve` with a controlled `resolutionCode` and optional note. The database rejects resolution by the same actor who started the review, requires attribution, and makes resolved cases terminal. All actions require finance/platform-admin/platform-owner authorization and are audited. Resolution is an administrative disposition only: the response explicitly reports `accountingReversalPosted: false`; it does not create a journal, move funds, or enable payout execution.

**No automatic reversal is posted.** A returned transfer remains a finance reconciliation case until the underlying bank/provider movement and accounting treatment are independently reviewed. Any reversal journal must be a separate, balanced, approved accounting operation; this migration does not alter the original posted payout journal or claim that returned funds have been recovered.

These endpoints administer records only. They do not verify a bank account with Moyasar, initiate a transfer, or enable live payouts.

### Finance dashboard: payout exception cases

The static administration console in `apps/admin-web` includes a bilingual (Arabic/English) payout-exception section. After connecting with an authorized finance, platform-admin, or platform-owner session, staff can:

- Filter cases by `open`, `under_review`, and `resolved`.
- Start review for an open case; the API records the authenticated reviewer.
- Submit a controlled resolution code and optional note for an under-review case. The API/database require a different authenticated actor from the reviewer.
- Inspect the provider event, payout reference, merchant tenant, amount, currency, and resolution attribution without exposing payout destination vault references.

The console uses the existing authenticated API routes above. Configure its API base URL through the `outlet-window-api-base-url` meta element in `apps/admin-web/src/index.html` (or enter it in the connection form). The session token is held in page memory and cleared on disconnect; serve the console over HTTPS outside local development. The static build is produced by `pnpm --filter @outlet-window/admin-web build`.

The dashboard does not provide a transfer, refund, reversal, or bank-destination editing action. A resolved case remains an administrative disposition only; reconciliation and any accounting adjustment must follow a separately approved workflow.


### Read-only payout reconciliation and finance dashboard

The platform finance dashboard exposes `GET /api/v1/platform/payout-reconciliation?status=...&limit=...` for a bounded comparison of each payout outbox record with the latest provider event stored for that same tenant and outbox. Supported classifications are `matched`, `awaiting_provider_confirmation`, `provider_event_missing`, `amount_mismatch`, `currency_mismatch`, and `manual_review`. Access is restricted to finance, platform-admin, and platform-owner roles.

A payout is classified as matched only when the outbox is confirmed and the matching provider event is a signature-verified `payout_confirmed` event with identical amount and currency. Submitted records without a confirmation remain awaiting confirmation. Failed, quarantined, unsigned, or otherwise inconsistent records require manual review. The reader is tenant/outbox scoped when joining provider events and is strictly read-only.

The bilingual admin console renders this comparison alongside payout exception cases. It shows the outbox and settlement batch identifiers, provider reference, platform/provider amounts, event type, and signature evidence. It does not accept or fabricate provider statements, and it does not currently reconcile against a bank statement or a downloadable Moyasar settlement report. Such external statement ingestion requires a separately verified provider export/API contract and immutable import evidence.

This feature does not post accounting journals, close exception cases, initiate transfers, or change payout states. A matched webhook is evidence of the provider event, not proof of independent bank-statement settlement.


### Provider evidence boundary: Moyasar payouts vs. acquirer settlement statements

The provider evidence sources must not be treated as interchangeable:

- The standard Moyasar Payouts API documents a paginated `GET /payouts` listing with payout ID, source account ID, sequence number, status, amount, currency, destination, timestamps, and metadata. Its documented statuses include `queued`, `initiated`, `paid`, `failed`, `canceled`, and `returned`. This can support a future read-only payout-status synchronization adapter, subject to account eligibility, credentials, and exact response validation.
- Moyasar's Payouts introduction explicitly says that this API does not transfer the merchant's existing Moyasar balance to a bank account; settlements are handled separately. Outlet Window must not infer that a payout source account is funded by the payment-gateway settlement balance.
- Moyasar's End-of-Day statement API is documented for registered acquirers and requires acquirer API-key permissions `eod_list` and `eod_read`. It is not evidence that an ordinary merchant account has access to an equivalent payout-account bank statement.

References:
- https://docs.moyasar.com/guides/payouts/introduction
- https://docs.moyasar.com/api/payouts/05-list-payouts
- https://mpg-acquirer-docs.moyasar.com/guides/eod/rest-api

Implementation boundary:
- Do not label a payout-list API snapshot as a bank statement or independent bank settlement.
- Any future API synchronization must preserve the raw provider response (or a protected immutable source artifact), its digest, provider account/source ID, page/cursor metadata, retrieval actor or service identity, retrieval timestamp, environment, and schema/version identifier.
- Validate provider payout IDs, status, amount in minor units, currency, timestamps, and stable references before matching. Detect duplicate IDs, conflicting repeated IDs, missing pages, unsupported statuses, and out-of-order updates.
- A provider status of `paid` is provider-side payout evidence only. It must not silently close a finance exception, post a reversal, or claim bank-statement settlement.
- Keep the current read-only reconciliation endpoint unchanged until an eligible provider account and a documented integration contract are confirmed. No payout API credentials, acquirer credentials, or live transfers are configured by this documentation change.


### Moyasar aggregation settlement transfer evidence

Moyasar documents a separate settlement-transfer API for aggregation merchants:

- `GET /v1/transfers?page=N` lists settlement transfers; the documented page size is 40.
- A transfer summary includes provider transfer ID, recipient type and ID, currency, amount, fee, tax, bank reference, transaction count, and creation time.
- `GET /v1/transfers/:transferId/lines?page=N` lists the payment lines belonging to one transfer; the documented page size is 40. Each line includes payment ID, line type, amount, fee, and tax.
- The documented settlement guide says aggregation-merchant settlement reports are delivered by email (CSV/PDF/invoice) and API; the API returns JSON rather than the invoice or PDF.

The new `moyasar-transfer-settlement-evidence` decoder validates transfer and line response shapes, non-negative safe-integer minor-unit amounts, three-letter uppercase currencies, timestamps, duplicate transfer IDs within a page, and pagination continuity. It intentionally does not persist raw responses, call Moyasar, infer bank receipt, or post journals. The line endpoint does not provide currency, so the decoder does not invent one; callers must associate a line with its parent transfer before interpreting currency.

Eligibility remains an explicit prerequisite: Moyasar documents these transfer endpoints as aggregation-merchant-only. A failed authorization or unavailable endpoint must be treated as unavailable evidence, not as an empty settlement. Do not enable a live API client until Moyasar confirms Outlet Window's merchant classification, API access, and the exact production account scope.

Official references:
- https://docs.moyasar.com/api/other/transfers/list-transfers
- https://docs.moyasar.com/api/other/transfers/list-transfer-lines
- https://docs.moyasar.com/guides/settlements/settlement-introduction


### Merchant bank-account settlement API (distinct from aggregation transfers)

The current Moyasar Settlement API is the relevant documented read-only source for settlements transferred to a merchant's bank account:

- `GET /v1/settlements?page=N` lists settlement summaries and supports optional settlement ID and creation-time filters.
- `GET /v1/settlements/:settlementId/lines?page=N` lists the individual payment, refund, void, fee, duties, chargeback, and installment lines.
- Settlement summaries include settlement ID, recipient, settlement/source/invoicing currencies, amount, settlement fee, VAT, invoicing fee/tax, settlement reference, transaction count, and creation time.
- Settlement lines include payment ID, operation type, currencies, payment amount, net settled amount, settlement-currency amount, fees/tax, reference number, and transaction timestamp. The documented line `amount` can be negative, so the decoder preserves signed values rather than rejecting refunds or chargebacks.
- Pagination returns 40 records per page. A complete import must prove every page was read; a missing/unauthorized page is an incomplete import, never an empty settlement.

The domain module now has separate decoders for the aggregation-only `/transfers` endpoints and the merchant `/settlements` endpoints. Settlement decoders intentionally discard invoice/CSV/PDF URLs, retain only the minimum non-sensitive reconciliation fields, and do not treat a provider line as an Outlet Window order until an independently verified payment-to-order mapping exists.

Official references:
- https://docs.moyasar.com/api/settlements/01-list-settlements
- https://docs.moyasar.com/api/settlements/03-list-settlement-lines
- https://docs.moyasar.com/guides/settlements/settlement-introduction

The Settlement API is documented for aggregation merchants. Confirm Outlet Window's account classification and access with Moyasar before enabling credentials or scheduling imports. A provider settlement report is evidence of a provider transfer to the merchant account; it is not proof that Outlet Window has independently reconciled its own merchant payable ledger.


The domain evidence module also provides a page-set combiner that refuses partial page sequences, inconsistent page totals, missing identities, duplicate provider identities, and total-count mismatches. Import orchestration must call this guard before treating any settlement or its line set as complete. It remains a pure validation step; it does not persist, reconcile, or mutate financial records.
