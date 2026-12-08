\set ON_ERROR_STOP on
\if :{?payout_match_concurrency_seed}
\else
\set payout_match_concurrency_seed false
\endif
BEGIN;

INSERT INTO merchants (id,tenant_id,legal_name,display_name,country_code,status)
VALUES ('payout-outbox-merchant','payout-outbox-tenant','Outbox LLC','Outbox Merchant','SA','active');
INSERT INTO financial_accounts
(id,tenant_id,account_code,account_name,account_type,currency)
VALUES ('payout-outbox-held','payout-outbox-tenant','CUSTOMER_FUNDS_HELD','Customer funds held','liability','SAR'),
       ('payout-outbox-payable','payout-outbox-tenant','MERCHANT_PAYABLE','Merchant payable','liability','SAR'),
       ('payout-outbox-clearing','payout-outbox-tenant','PAYOUT_CLEARING','Payout clearing','asset','SAR');
INSERT INTO merchant_branches (id,merchant_id,display_name,city_code,status)
VALUES ('payout-outbox-branch','payout-outbox-merchant','Outbox Branch','JUB','active');
INSERT INTO customer_orders (id,tenant_id,customer_id,idempotency_key,status,currency,total_minor)
VALUES ('payout-outbox-order','payout-outbox-tenant','payout-outbox-customer','payout-outbox-order-key','pending_validation','SAR',5000);
INSERT INTO merchant_suborders (id,tenant_id,order_id,merchant_id,branch_id,status,subtotal_minor)
VALUES ('payout-outbox-suborder','payout-outbox-tenant','payout-outbox-order','payout-outbox-merchant','payout-outbox-branch','delivered',5000);
INSERT INTO financial_journals
(id,tenant_id,idempotency_key,source_type,source_reference,currency,description,status,occurred_at)
VALUES ('payout-outbox-settlement-journal','payout-outbox-tenant','payout-outbox-settlement-journal-key',
 'merchant_settlement','payout-outbox-batch','SAR','Settlement posting fixture','draft','2026-11-25T08:00:00Z');
INSERT INTO financial_journal_lines
(id,tenant_id,journal_id,account_id,currency,line_number,debit_minor,credit_minor,memo)
VALUES ('payout-outbox-journal-line-1','payout-outbox-tenant','payout-outbox-settlement-journal','payout-outbox-held','SAR',1,5000,0,'Held'),
       ('payout-outbox-journal-line-2','payout-outbox-tenant','payout-outbox-settlement-journal','payout-outbox-payable','SAR',2,0,5000,'Payable');
UPDATE financial_journals SET status='posted' WHERE id='payout-outbox-settlement-journal';

INSERT INTO merchant_settlement_batches
(id,tenant_id,merchant_id,currency,period_start,period_end)
VALUES ('payout-outbox-batch','payout-outbox-tenant','payout-outbox-merchant','SAR',
 '2026-11-01T00:00:00Z','2026-11-15T00:00:00Z');
INSERT INTO merchant_settlement_lines
(id,tenant_id,batch_id,merchant_id,currency,order_id,suborder_id,branch_id,
 contract_reference,gross_minor,deductions_minor,net_minor,deduction_breakdown)
VALUES ('payout-outbox-line','payout-outbox-tenant','payout-outbox-batch','payout-outbox-merchant','SAR',
 'payout-outbox-order','payout-outbox-suborder','payout-outbox-branch','payout-outbox-contract',5000,0,5000,'[]'::jsonb);
UPDATE merchant_settlement_batches
SET journal_id='payout-outbox-settlement-journal',status='approved'
WHERE tenant_id='payout-outbox-tenant' AND id='payout-outbox-batch';

INSERT INTO merchant_payout_intents
(id,tenant_id,merchant_id,currency,settlement_batch_id,amount_minor,idempotency_key,requested_by,requester_role)
VALUES ('payout-outbox-intent','payout-outbox-tenant','payout-outbox-merchant','SAR',
 'payout-outbox-batch',5000,'payout-outbox-idem-1','payout-outbox-ops','operations');
INSERT INTO merchant_payout_decisions
(id,tenant_id,payout_intent_id,decision,actor_id,actor_role)
VALUES ('payout-outbox-decision','payout-outbox-tenant','payout-outbox-intent','authorize',
 'payout-outbox-finance','finance');

  INSERT INTO merchant_payout_provider_entities
    (id,tenant_id,merchant_id,provider_key,provider_merchant_id,provider_entity_id,created_by)
  VALUES ('payout-provider-entity-map','payout-outbox-tenant','payout-outbox-merchant',
    'sandbox-provider','provider-merchant-123','provider-entity-456','payout-outbox-finance');

INSERT INTO merchant_payout_destinations
(id,tenant_id,merchant_id,provider_key,currency,vault_reference,verification_status,provider_entity_registry_id,created_by)
VALUES ('payout-outbox-destination','payout-outbox-tenant','payout-outbox-merchant',
 'sandbox-provider','SAR','vault://tenant/merchant/payout','pending','payout-provider-entity-map',
 'payout-outbox-destination-creator');
UPDATE merchant_payout_destinations
SET verification_status='verified',verified_by='payout-outbox-finance',verified_at=now()
WHERE tenant_id='payout-outbox-tenant' AND id='payout-outbox-destination';

DO $checks$
DECLARE
  queued_id text;
  duplicate_id text;
  posted_journal_id text;
  duplicate_journal_id text;
  approval_mutation_rejected boolean;
  approval_reset_rejected boolean;
BEGIN
  IF to_regclass('public.merchant_payout_provider_events') IS NULL THEN
    RAISE EXCEPTION 'merchant payout provider events table missing';
  END IF;
  IF to_regclass('public.merchant_payout_provider_entities') IS NULL THEN
    RAISE EXCEPTION 'merchant payout provider entity mapping table missing';
  END IF;
  IF to_regprocedure('public.enqueue_merchant_payout_provider_submission(text,text,text,text,text,text,text)') IS NULL THEN
    RAISE EXCEPTION 'payout provider enqueue function missing';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) acl
    WHERE p.oid='public.enqueue_merchant_payout_provider_submission(text,text,text,text,text,text,text)'::regprocedure
      AND acl.grantee=0 AND acl.privilege_type='EXECUTE'
  ) THEN RAISE EXCEPTION 'payout enqueue function must not be executable by PUBLIC'; END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='merchant_payout_destinations'
      AND column_name IN ('iban','account_number','bank_account_number','raw_credentials')
  ) THEN RAISE EXCEPTION 'raw payout destination data column must not exist'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid='public.merchant_payout_provider_outbox'::regclass
      AND tgname='merchant_payout_provider_outbox_guard' AND NOT tgisinternal
  ) THEN RAISE EXCEPTION 'payout outbox immutable transition guard missing'; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid='public.merchant_payout_destinations'::regclass
      AND tgname='merchant_payout_destination_dual_control' AND NOT tgisinternal
  ) THEN RAISE EXCEPTION 'payout destination dual-control guard missing'; END IF;

  INSERT INTO merchant_payout_destinations
    (id,tenant_id,merchant_id,provider_key,currency,vault_reference,
     verification_status,provider_entity_registry_id,created_by)
  VALUES ('payout-outbox-self-approve-destination','payout-outbox-tenant',
    'payout-outbox-merchant','sandbox-provider','SAR',
    'vault://tenant/merchant/self-approval','pending','payout-provider-entity-map',
    'payout-outbox-destination-creator');

  BEGIN
    UPDATE merchant_payout_destinations
    SET verification_status='verified',verified_by='payout-outbox-destination-creator',verified_at=now()
    WHERE id='payout-outbox-self-approve-destination';
    RAISE EXCEPTION 'destination creator unexpectedly approved their own destination';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  INSERT INTO merchant_payout_destinations
    (id,tenant_id,merchant_id,provider_key,currency,vault_reference,verification_status,provider_entity_registry_id,created_by)
  VALUES ('payout-outbox-revocation-test','payout-outbox-tenant','payout-outbox-merchant',
    'sandbox-provider','SAR','vault://tenant/merchant/revoke-test','pending',
    'payout-provider-entity-map','payout-outbox-revoke-creator');
  UPDATE merchant_payout_destinations SET verification_status='verified',verified_by='payout-outbox-finance',verified_at=now()
  WHERE id='payout-outbox-revocation-test';
  BEGIN
    UPDATE merchant_payout_destinations SET verification_status='revoked'
    WHERE id='payout-outbox-revocation-test';
    RAISE EXCEPTION 'destination revocation without actor unexpectedly accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  UPDATE merchant_payout_destinations
  SET verification_status='revoked',revoked_by='payout-outbox-admin',revoked_at=now()
  WHERE id='payout-outbox-revocation-test';
  IF NOT EXISTS (SELECT 1 FROM merchant_payout_destinations WHERE id='payout-outbox-revocation-test'
    AND verification_status='revoked' AND revoked_by='payout-outbox-admin' AND revoked_at IS NOT NULL) THEN
    RAISE EXCEPTION 'destination revocation actor was not persisted';
  END IF;

  -- A verified destination is terminal until explicitly revoked. Its approval
  -- actor and timestamp are immutable, even for otherwise valid administrators.
  approval_mutation_rejected := false;
  BEGIN
    UPDATE merchant_payout_destinations
    SET verified_by='different-finance-admin'
    WHERE id='payout-outbox-destination';
  EXCEPTION WHEN SQLSTATE '55000' THEN
    approval_mutation_rejected := true;
  END;
  IF NOT approval_mutation_rejected THEN
    RAISE EXCEPTION 'verified destination approval attribution was mutable';
  END IF;

  approval_reset_rejected := false;
  BEGIN
    UPDATE merchant_payout_destinations
    SET verification_status='pending'
    WHERE id='payout-outbox-destination';
  EXCEPTION WHEN SQLSTATE '55000' THEN
    approval_reset_rejected := true;
  END;
  IF NOT approval_reset_rejected THEN
    RAISE EXCEPTION 'verified destination unexpectedly returned to pending';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM merchant_payout_destinations
    WHERE id='payout-outbox-destination' AND verification_status='verified'
      AND verified_by='payout-outbox-finance' AND verified_at IS NOT NULL) THEN
    RAISE EXCEPTION 'destination approval evidence changed after rejected mutation';
  END IF;
  BEGIN
    UPDATE merchant_payout_destinations SET verification_status='verified'
    WHERE id='payout-outbox-revocation-test';
    RAISE EXCEPTION 'revoked destination unexpectedly reactivated';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;

  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname='public' AND tablename='merchant_payout_provider_outbox'
      AND indexname='merchant_payout_provider_outbox_due_idx'
  ) THEN RAISE EXCEPTION 'payout outbox due index missing'; END IF;

  queued_id := enqueue_merchant_payout_provider_submission(
    'payout-outbox-row','payout-outbox-tenant','payout-outbox-intent',
    'payout-outbox-destination','sandbox-provider','payout-provider-idem-1','payout-outbox-finance'
  );
  IF NOT EXISTS (
    SELECT 1 FROM merchant_payout_provider_outbox
    WHERE id=queued_id AND status='queued' AND amount_minor=5000
      AND currency='SAR' AND idempotency_key='payout-provider-idem-1'
  ) THEN RAISE EXCEPTION 'payout outbox did not copy exact authorized amount'; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM merchant_payout_provider_entities
    WHERE tenant_id='payout-outbox-tenant' AND merchant_id='payout-outbox-merchant'
      AND provider_key='sandbox-provider' AND provider_merchant_id='provider-merchant-123'
      AND provider_entity_id='provider-entity-456' AND status='active'
  ) THEN RAISE EXCEPTION 'provider merchant/entity mapping was not persisted'; END IF;
  BEGIN
    UPDATE merchant_payout_provider_entities
    SET provider_entity_id='provider-entity-tampered'
    WHERE id='payout-provider-entity-map';
    RAISE EXCEPTION 'provider entity mapping identity unexpectedly mutable';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;

  duplicate_id := enqueue_merchant_payout_provider_submission(
    'payout-outbox-row-duplicate','payout-outbox-tenant','payout-outbox-intent',
    'payout-outbox-destination','sandbox-provider','payout-provider-idem-1','payout-outbox-finance'
  );
  IF duplicate_id<>queued_id THEN RAISE EXCEPTION 'duplicate enqueue did not return original outbox id'; END IF;

  BEGIN
    PERFORM enqueue_merchant_payout_provider_submission(
      'payout-outbox-row-collision','payout-outbox-tenant','payout-outbox-intent',
      'payout-outbox-destination','sandbox-provider','payout-provider-idem-different','payout-outbox-finance'
    );
    RAISE EXCEPTION 'idempotency collision unexpectedly accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  IF (SELECT count(*) FROM merchant_payout_provider_outbox
      WHERE tenant_id='payout-outbox-tenant' AND payout_intent_id='payout-outbox-intent')<>1 THEN
    RAISE EXCEPTION 'more than one payout outbox row exists for one payout intent';
  END IF;

  INSERT INTO merchant_payout_account_mappings
    (id,tenant_id,currency,merchant_payable_account_id,payout_clearing_account_id,approved_by,approved_at)
  VALUES ('payout-outbox-account-map','payout-outbox-tenant','SAR',
    'payout-outbox-payable','payout-outbox-clearing','payout-outbox-finance',now());

  UPDATE merchant_payout_provider_outbox
  SET status='processing',lease_owner='payout-worker-test',
      lease_expires_at=now()+interval '1 minute',attempt_count=1
  WHERE tenant_id='payout-outbox-tenant' AND id=queued_id AND status='queued';
  UPDATE merchant_payout_provider_outbox
  SET status='submitted',provider_reference='provider-payout-ref-1',
      submitted_at=now(),lease_owner=NULL,lease_expires_at=NULL
  WHERE tenant_id='payout-outbox-tenant' AND id=queued_id AND status='processing';

  -- A direct status update must not manufacture a successful provider transfer.
  BEGIN
    UPDATE merchant_payout_provider_outbox
    SET status='confirmed',confirmed_at=now()
    WHERE tenant_id='payout-outbox-tenant' AND id=queued_id;
    RAISE EXCEPTION 'direct payout confirmation without provider event unexpectedly accepted';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  IF NOT EXISTS (
    SELECT 1 FROM merchant_payout_provider_outbox
    WHERE tenant_id='payout-outbox-tenant' AND id=queued_id AND status='submitted'
  ) THEN
    RAISE EXCEPTION 'rejected direct confirmation changed payout state';
  END IF;

  posted_journal_id := post_confirmed_merchant_payout(
    'payout-provider-event-1','payout-outbox-tenant',queued_id,'sandbox-provider',
    'provider-event-1','provider-payout-ref-1',5000,'SAR','payout-outbox-finance'
  );
  IF NOT EXISTS (
    SELECT 1 FROM merchant_payout_provider_outbox
    WHERE tenant_id='payout-outbox-tenant' AND id=queued_id
      AND status='confirmed' AND confirmed_at IS NOT NULL
  ) THEN RAISE EXCEPTION 'verified payout confirmation did not confirm outbox'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM financial_journals
    WHERE tenant_id='payout-outbox-tenant' AND id=posted_journal_id
      AND status='posted' AND source_type='merchant_payout'
  ) THEN RAISE EXCEPTION 'confirmed payout journal was not posted'; END IF;
  IF (SELECT SUM(debit_minor) FROM financial_journal_lines
      WHERE tenant_id='payout-outbox-tenant' AND journal_id=posted_journal_id)<>5000
     OR (SELECT SUM(credit_minor) FROM financial_journal_lines
      WHERE tenant_id='payout-outbox-tenant' AND journal_id=posted_journal_id)<>5000 THEN
    RAISE EXCEPTION 'payout journal is not balanced';
  END IF;
  duplicate_journal_id := post_confirmed_merchant_payout(
    'payout-provider-event-duplicate','payout-outbox-tenant',queued_id,'sandbox-provider',
    'provider-event-1','provider-payout-ref-1',5000,'SAR','payout-outbox-finance'
  );
  IF duplicate_journal_id<>posted_journal_id THEN
    RAISE EXCEPTION 'duplicate provider event did not return the original journal';
  END IF;
  IF (SELECT count(*) FROM financial_journals
      WHERE tenant_id='payout-outbox-tenant' AND source_type='merchant_payout')<>1 THEN
    RAISE EXCEPTION 'duplicate payout confirmation created a second journal';
  END IF;

  -- A verified returned event opens a controlled exception case; it does not
  -- silently reverse or rewrite the already-posted payout journal.
  IF record_verified_merchant_payout_exception(
    'payout-return-case-1','payout-return-event-row-1','payout-outbox-tenant',
    queued_id,'sandbox-provider','provider-return-event-1','provider-payout-ref-1',
    'payout_returned',5000,'SAR'
  ) <> 'payout-return-case-1' THEN
    RAISE EXCEPTION 'returned payout event did not create its reconciliation case';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM merchant_payout_exception_cases
    WHERE id='payout-return-case-1' AND review_status='open'
      AND event_type='payout_returned' AND amount_minor=5000 AND currency='SAR'
  ) THEN
    RAISE EXCEPTION 'returned payout reconciliation case was not persisted';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM merchant_payout_provider_events
    WHERE tenant_id='payout-outbox-tenant' AND provider_event_id='provider-return-event-1'
      AND event_type='payout_returned' AND signature_verified=true
  ) THEN
    RAISE EXCEPTION 'verified returned provider event evidence was not persisted';
  END IF;
  IF (SELECT count(*) FROM financial_journals
      WHERE tenant_id='payout-outbox-tenant' AND source_type='merchant_payout')<>1 THEN
    RAISE EXCEPTION 'returned event unexpectedly created an automatic reversal journal';
  END IF;
  IF record_verified_merchant_payout_exception(
    'payout-return-case-duplicate','payout-return-event-row-duplicate','payout-outbox-tenant',
    queued_id,'sandbox-provider','provider-return-event-1','provider-payout-ref-1',
    'payout_returned',5000,'SAR'
  ) <> 'payout-return-case-1' THEN
    RAISE EXCEPTION 'duplicate returned event did not return original exception case';
  END IF;
  BEGIN
    UPDATE merchant_payout_exception_cases
    SET provider_reference='tampered-reference'
    WHERE id='payout-return-case-1';
    RAISE EXCEPTION 'payout exception evidence unexpectedly mutable';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;

  UPDATE merchant_payout_exception_cases
  SET review_status='under_review',review_started_by='finance-reviewer-1',review_started_at=now()
  WHERE id='payout-return-case-1';
  BEGIN
    UPDATE merchant_payout_exception_cases
    SET review_status='resolved',resolution_code='BANK_RETURN_CONFIRMED',
      resolved_by='finance-reviewer-1',resolved_at=now()
    WHERE id='payout-return-case-1';
    RAISE EXCEPTION 'reviewer unexpectedly resolved own payout exception';
  EXCEPTION WHEN SQLSTATE '23514' THEN NULL;
  END;
  IF (SELECT review_status FROM merchant_payout_exception_cases
      WHERE id='payout-return-case-1')<>'under_review' THEN
    RAISE EXCEPTION 'self-resolution attempt changed payout exception state';
  END IF;
  UPDATE merchant_payout_exception_cases
  SET review_status='resolved',resolution_code='BANK_RETURN_CONFIRMED',
    resolution_note='Provider and bank evidence checked',resolved_by='finance-reviewer-2',resolved_at=now()
  WHERE id='payout-return-case-1';
  IF NOT EXISTS (SELECT 1 FROM merchant_payout_exception_cases
      WHERE id='payout-return-case-1' AND review_status='resolved'
        AND review_started_by='finance-reviewer-1' AND resolved_by='finance-reviewer-2') THEN
    RAISE EXCEPTION 'independent payout exception resolution was not attributed';
  END IF;
  BEGIN
    UPDATE merchant_payout_exception_cases SET review_status='under_review'
    WHERE id='payout-return-case-1';
    RAISE EXCEPTION 'resolved payout exception was reopened';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;

  -- A revoked provider identity must not accept a new payout submission,
  -- even when the old destination remains marked verified.
  UPDATE merchant_payout_provider_entities
  SET status='revoked',revoked_at=now()
  WHERE tenant_id='payout-outbox-tenant' AND id='payout-provider-entity-map';
  BEGIN
    INSERT INTO merchant_payout_provider_outbox
      (id,tenant_id,payout_intent_id,merchant_id,destination_id,provider_key,
       currency,amount_minor,idempotency_key)
    VALUES ('payout-outbox-revoked-entity-blocked','payout-outbox-tenant',
      'payout-outbox-intent','payout-outbox-merchant','payout-outbox-destination',
      'sandbox-provider','SAR',5000,'payout-provider-revoked-idem');
    RAISE EXCEPTION 'revoked provider entity unexpectedly accepted a payout';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END
$checks$;


-- Bank statement import persists immutable evidence only; it never confirms payouts or posts journals.
INSERT INTO financial_accounts
(id,tenant_id,account_code,account_name,account_type,currency)
VALUES ('payout-outbox-bank-cash','payout-outbox-tenant','BANK_CASH','Operating bank cash','asset','SAR');

INSERT INTO merchant_payout_bank_statement_batches
(id,tenant_id,bank_account_id,currency,source_sha256,source_filename,
 period_start,period_end,imported_by)
VALUES ('payout-bank-statement-batch-1','payout-outbox-tenant','payout-outbox-bank-cash','SAR',
 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
 'bank-statement-2026-11.csv','2026-11-01T00:00:00Z','2026-12-01T00:00:00Z','finance-importer');

INSERT INTO merchant_payout_bank_account_mappings
(id,tenant_id,bank_account_id,payout_clearing_account_id,currency,approved_by,approved_at)
VALUES ('payout-bank-account-map','payout-outbox-tenant','payout-outbox-bank-cash',
 'payout-outbox-clearing','SAR','payout-outbox-finance',now());

INSERT INTO merchant_payout_bank_statement_rows
(id,tenant_id,batch_id,bank_account_id,transaction_id,direction,amount_minor,currency,
 bank_reference,booked_at,source_row_sha256)
VALUES ('payout-bank-statement-row-1','payout-outbox-tenant','payout-bank-statement-batch-1',
 'payout-outbox-bank-cash','bank-tx-001','debit',5000,'SAR','provider-payout-ref-1',
 '2026-11-26T10:00:00Z',
 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');


INSERT INTO merchant_payout_bank_statement_rows
(id,tenant_id,batch_id,bank_account_id,transaction_id,direction,amount_minor,currency,bank_reference,booked_at)
VALUES
('payout-bank-statement-row-amount-mismatch','payout-outbox-tenant','payout-bank-statement-batch-1',
 'payout-outbox-bank-cash','bank-tx-002','debit',4500,'SAR','provider-payout-ref-1','2026-11-26T10:01:00Z'),
('payout-bank-statement-row-direction-mismatch','payout-outbox-tenant','payout-bank-statement-batch-1',
 'payout-outbox-bank-cash','bank-tx-003','credit',5000,'SAR','provider-payout-ref-1','2026-11-26T10:02:00Z'),
('payout-bank-statement-row-no-reference','payout-outbox-tenant','payout-bank-statement-batch-1',
 'payout-outbox-bank-cash','bank-tx-004','debit',5000,'SAR',NULL,'2026-11-26T10:03:00Z'),
('payout-bank-statement-row-duplicate-payout','payout-outbox-tenant','payout-bank-statement-batch-1',
 'payout-outbox-bank-cash','bank-tx-005','debit',5000,'SAR','provider-payout-ref-1','2026-11-26T10:04:00Z');

\if :payout_match_concurrency_seed
\else
DO $bank_statement_checks$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM merchant_payout_bank_statement_rows
    WHERE tenant_id='payout-outbox-tenant' AND transaction_id='bank-tx-001'
      AND bank_reference='provider-payout-ref-1' AND amount_minor=5000 AND direction='debit'
  ) THEN RAISE EXCEPTION 'bank statement evidence was not persisted'; END IF;

  BEGIN
    INSERT INTO merchant_payout_bank_statement_batches
    (id,tenant_id,bank_account_id,currency,source_sha256,period_start,period_end,imported_by)
    VALUES ('payout-bank-statement-duplicate-import','payout-outbox-tenant','payout-outbox-bank-cash',
      'SAR','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      '2026-11-01T00:00:00Z','2026-12-01T00:00:00Z','finance-importer');
    RAISE EXCEPTION 'duplicate statement file import unexpectedly accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO merchant_payout_bank_statement_rows
    (id,tenant_id,batch_id,bank_account_id,transaction_id,direction,amount_minor,currency,booked_at)
    VALUES ('payout-bank-statement-row-duplicate','payout-outbox-tenant',
      'payout-bank-statement-batch-1','payout-outbox-bank-cash','bank-tx-001',
      'debit',5000,'SAR','2026-11-26T10:00:00Z');
    RAISE EXCEPTION 'duplicate bank transaction unexpectedly accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  BEGIN
    UPDATE merchant_payout_bank_statement_rows SET amount_minor=1
    WHERE id='payout-bank-statement-row-1';
    RAISE EXCEPTION 'bank statement row evidence unexpectedly mutable';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;

  BEGIN
    DELETE FROM merchant_payout_bank_statement_batches
    WHERE id='payout-bank-statement-batch-1';
    RAISE EXCEPTION 'bank statement batch unexpectedly deletable';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;

  IF (SELECT status FROM merchant_payout_provider_outbox
      WHERE id='payout-outbox-row')<>'confirmed' THEN
    RAISE EXCEPTION 'bank statement import unexpectedly changed provider payout status';
  END IF;
  IF (SELECT count(*) FROM financial_journals
      WHERE tenant_id='payout-outbox-tenant' AND source_type='bank_statement_reconciliation')<>0 THEN
    RAISE EXCEPTION 'bank statement import unexpectedly posted accounting journal';
  END IF;

  -- Exact matching binds only a confirmed payout in the same tenant and stores exceptions durably.
  IF evaluate_merchant_payout_bank_statement_match(
    'payout-bank-match-amount','payout-outbox-tenant',
    'payout-bank-statement-row-amount-mismatch','finance-matcher'
  )<>'payout-bank-match-amount' THEN
    RAISE EXCEPTION 'amount mismatch match id was not persisted';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM merchant_payout_bank_statement_matches
    WHERE id='payout-bank-match-amount' AND outcome='exception'
      AND exception_code='amount_mismatch'
  ) THEN
    RAISE EXCEPTION 'amount mismatch quarantine details: outcome %, exception %, candidate %, matched %',
      (SELECT outcome FROM merchant_payout_bank_statement_matches WHERE id='payout-bank-match-amount'),
      (SELECT exception_code FROM merchant_payout_bank_statement_matches WHERE id='payout-bank-match-amount'),
      (SELECT candidate_outbox_id FROM merchant_payout_bank_statement_matches WHERE id='payout-bank-match-amount'),
      (SELECT matched_outbox_id FROM merchant_payout_bank_statement_matches WHERE id='payout-bank-match-amount');
  END IF;

  IF evaluate_merchant_payout_bank_statement_match(
    'payout-bank-match-1','payout-outbox-tenant',
    'payout-bank-statement-row-1','finance-matcher'
  )<>'payout-bank-match-1' THEN RAISE EXCEPTION 'bank statement match id mismatch'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM merchant_payout_bank_statement_matches
    WHERE id='payout-bank-match-1' AND outcome='matched'
      AND matched_outbox_id='payout-outbox-row' AND exception_code IS NULL
  ) THEN RAISE EXCEPTION 'exact confirmed payout was not matched'; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM merchant_payout_bank_statement_matches
    WHERE id='payout-bank-match-1'
      AND payout_clearing_account_id='payout-outbox-clearing'
  ) THEN RAISE EXCEPTION 'matched bank row did not retain clearing account scope'; END IF;

  PERFORM evaluate_merchant_payout_bank_statement_match(
    'payout-bank-match-duplicate-payout','payout-outbox-tenant',
    'payout-bank-statement-row-duplicate-payout','finance-matcher');
  IF NOT EXISTS (SELECT 1 FROM merchant_payout_bank_statement_matches
    WHERE id='payout-bank-match-duplicate-payout'
      AND exception_code='duplicate_payout_match') THEN
    RAISE EXCEPTION 'duplicate payout match was not quarantined'; END IF;

  PERFORM evaluate_merchant_payout_bank_statement_match(
    'payout-bank-match-direction','payout-outbox-tenant',
    'payout-bank-statement-row-direction-mismatch','finance-matcher');
  IF NOT EXISTS (SELECT 1 FROM merchant_payout_bank_statement_matches
    WHERE id='payout-bank-match-direction' AND exception_code='bank_direction_mismatch') THEN
    RAISE EXCEPTION 'credit direction was not quarantined'; END IF;

  PERFORM evaluate_merchant_payout_bank_statement_match(
    'payout-bank-match-no-reference','payout-outbox-tenant',
    'payout-bank-statement-row-no-reference','finance-matcher');
  IF NOT EXISTS (SELECT 1 FROM merchant_payout_bank_statement_matches
    WHERE id='payout-bank-match-no-reference' AND exception_code='bank_reference_missing') THEN
    RAISE EXCEPTION 'missing bank reference was not quarantined'; END IF;

  IF evaluate_merchant_payout_bank_statement_match(
    'ignored-new-match-id','payout-outbox-tenant',
    'payout-bank-statement-row-1','finance-matcher')<>'payout-bank-match-1' THEN
    RAISE EXCEPTION 'bank statement matching is not idempotent'; END IF;

  BEGIN
    UPDATE merchant_payout_bank_statement_matches
    SET outcome='exception',matched_outbox_id=NULL,exception_code='payout_not_found'
    WHERE id='payout-bank-match-1';
    RAISE EXCEPTION 'bank statement match evidence unexpectedly mutable';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;

  IF (SELECT status FROM merchant_payout_provider_outbox
      WHERE id='payout-outbox-row')<>'confirmed' THEN
    RAISE EXCEPTION 'bank statement matching unexpectedly changed payout status';
  END IF;
  IF (SELECT count(*) FROM financial_journals
      WHERE tenant_id='payout-outbox-tenant' AND source_type='bank_statement_reconciliation')<>0 THEN
    RAISE EXCEPTION 'bank statement matching unexpectedly posted accounting journal';
  END IF;

  -- A mapping approved while both accounts were active must stop authorizing
  -- new matches after its payout-clearing account is deactivated.
  INSERT INTO merchant_payout_bank_statement_rows
    (id,tenant_id,batch_id,bank_account_id,transaction_id,direction,amount_minor,
     currency,bank_reference,booked_at)
  VALUES ('payout-bank-statement-row-inactive-clearing','payout-outbox-tenant',
    'payout-bank-statement-batch-1','payout-outbox-bank-cash',
    'bank-tx-inactive-clearing','debit',5000,'SAR','provider-payout-ref-1',
    '2026-11-26T10:05:00Z');
  UPDATE financial_accounts SET is_active=false
    WHERE tenant_id='payout-outbox-tenant' AND id='payout-outbox-clearing';
  PERFORM evaluate_merchant_payout_bank_statement_match(
    'payout-bank-match-inactive-clearing','payout-outbox-tenant',
    'payout-bank-statement-row-inactive-clearing','finance-matcher');
  IF NOT EXISTS (
    SELECT 1 FROM merchant_payout_bank_statement_matches
    WHERE id='payout-bank-match-inactive-clearing'
      AND outcome='exception' AND exception_code='bank_account_mapping_missing'
      AND matched_outbox_id IS NULL AND payout_clearing_account_id IS NULL
  ) THEN
    RAISE EXCEPTION 'inactive payout-clearing account unexpectedly authorized a bank match';
  END IF;
END
$bank_statement_checks$;
\endif

\if :payout_match_concurrency_seed
COMMIT;
\else
ROLLBACK;
\endif

