-- Explicit ledger classification for every settlement deduction mapping.
-- NOT VALID permits legacy rows to remain visible for remediation, while all new
-- rows and updates must provide one of the supported financial account types.
ALTER TABLE merchant_settlement_deduction_account_mappings
  ADD COLUMN expected_account_type text;

ALTER TABLE merchant_settlement_deduction_account_mappings
  ADD CONSTRAINT merchant_settlement_deduction_expected_account_type_check
  CHECK (expected_account_type IS NOT NULL AND expected_account_type IN ('asset','liability','equity','revenue','expense'))
  NOT VALID;

CREATE INDEX merchant_settlement_deduction_expected_type_idx
  ON merchant_settlement_deduction_account_mappings
    (tenant_id,policy_snapshot_id,deduction_code,expected_account_type);
