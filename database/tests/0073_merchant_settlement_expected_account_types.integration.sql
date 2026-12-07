\set ON_ERROR_STOP on
BEGIN;

INSERT INTO merchants (id,tenant_id,legal_name,display_name,country_code,status)
VALUES ('type-merchant','type-tenant','Type LLC','Type Merchant','SA','active');
INSERT INTO financial_accounts
(id,tenant_id,account_code,account_name,account_type,currency)
VALUES
 ('type-revenue','type-tenant','PLATFORM_FEE_REVENUE','Platform fee','revenue','SAR'),
 ('type-expense','type-tenant','PLATFORM_FEE_EXPENSE','Platform fee expense','expense','SAR');

INSERT INTO merchant_settlement_policy_snapshots
(id,tenant_id,merchant_id,currency,contract_reference,policy_version,
 policy_sha256,policy_payload,approved_by,approved_at)
VALUES ('type-policy','type-tenant','type-merchant','SAR','type-contract','v1',
 repeat('b',64),'{}'::jsonb,'finance-approver','2026-12-01T08:00:00Z');

DO $checks$
BEGIN
  INSERT INTO merchant_settlement_deduction_account_mappings
  (id,tenant_id,policy_snapshot_id,merchant_id,currency,contract_reference,
   deduction_code,account_id,expected_account_type)
  VALUES ('type-map-ok','type-tenant','type-policy','type-merchant','SAR',
   'type-contract','platform_fee','type-revenue','revenue');

  BEGIN
    INSERT INTO merchant_settlement_deduction_account_mappings
    (id,tenant_id,policy_snapshot_id,merchant_id,currency,contract_reference,
     deduction_code,account_id,expected_account_type)
    VALUES ('type-map-bad','type-tenant','type-policy','type-merchant','SAR',
     'type-contract','platform_fee_tax','type-expense','bank_account');
    RAISE EXCEPTION 'unsupported expected account type unexpectedly accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO merchant_settlement_deduction_account_mappings
    (id,tenant_id,policy_snapshot_id,merchant_id,currency,contract_reference,
     deduction_code,account_id)
    VALUES ('type-map-null','type-tenant','type-policy','type-merchant','SAR',
     'type-contract','platform_fee_refund','type-expense');
    RAISE EXCEPTION 'missing expected account type unexpectedly accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END
$checks$;

ROLLBACK;
