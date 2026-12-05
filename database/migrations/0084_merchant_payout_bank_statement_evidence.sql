-- Durable, tenant-scoped bank statement evidence for merchant payout reconciliation.
-- Importing evidence never changes payout state or posts a journal.
CREATE TABLE merchant_payout_bank_statement_batches (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  bank_account_id text NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  source_sha256 char(64) NOT NULL CHECK (source_sha256 ~ '^[a-f0-9]{64}$'),
  source_filename text CHECK (source_filename IS NULL OR length(trim(source_filename)) BETWEEN 1 AND 240),
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  imported_by text NOT NULL CHECK (length(trim(imported_by)) BETWEEN 1 AND 160),
  imported_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id,bank_account_id,currency)
    REFERENCES financial_accounts(tenant_id,id,currency) ON DELETE RESTRICT,
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,id,bank_account_id,currency),
  UNIQUE (tenant_id,bank_account_id,source_sha256),
  CHECK (period_end > period_start)
);
CREATE INDEX merchant_payout_bank_statement_batches_period_idx
  ON merchant_payout_bank_statement_batches(tenant_id,bank_account_id,period_start,period_end);

CREATE TABLE merchant_payout_bank_statement_rows (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  batch_id text NOT NULL,
  bank_account_id text NOT NULL,
  transaction_id text NOT NULL CHECK (length(trim(transaction_id)) BETWEEN 1 AND 240),
  direction text NOT NULL CHECK (direction IN ('debit','credit')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 9000000000000000),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  bank_reference text CHECK (bank_reference IS NULL OR length(trim(bank_reference)) BETWEEN 1 AND 240),
  booked_at timestamptz NOT NULL,
  source_row_sha256 char(64) CHECK (source_row_sha256 IS NULL OR source_row_sha256 ~ '^[a-f0-9]{64}$'),
  imported_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id,batch_id,bank_account_id,currency)
    REFERENCES merchant_payout_bank_statement_batches(tenant_id,id,bank_account_id,currency) ON DELETE RESTRICT,
  UNIQUE (tenant_id,bank_account_id,transaction_id),
  UNIQUE (tenant_id,id)
);
CREATE INDEX merchant_payout_bank_statement_rows_reference_idx
  ON merchant_payout_bank_statement_rows(tenant_id,bank_account_id,bank_reference)
  WHERE bank_reference IS NOT NULL;
CREATE INDEX merchant_payout_bank_statement_rows_batch_idx
  ON merchant_payout_bank_statement_rows(tenant_id,batch_id,booked_at,id);

CREATE OR REPLACE FUNCTION validate_merchant_payout_bank_statement_batch()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE account_row financial_accounts%ROWTYPE;
BEGIN
  SELECT * INTO account_row FROM financial_accounts
   WHERE tenant_id=NEW.tenant_id AND id=NEW.bank_account_id AND currency=NEW.currency
   FOR SHARE;
  IF NOT FOUND OR account_row.account_type<>'asset'
     OR account_row.account_code<>'BANK_CASH' OR NOT account_row.is_active THEN
    RAISE EXCEPTION 'merchant_payout_bank_cash_account_required' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER merchant_payout_bank_statement_batch_validate
BEFORE INSERT ON merchant_payout_bank_statement_batches
FOR EACH ROW EXECUTE FUNCTION validate_merchant_payout_bank_statement_batch();

CREATE OR REPLACE FUNCTION prevent_merchant_payout_bank_statement_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'merchant_payout_bank_statement_evidence_is_immutable'
    USING ERRCODE='55000';
END $$;
CREATE TRIGGER merchant_payout_bank_statement_batches_immutable
BEFORE UPDATE OR DELETE ON merchant_payout_bank_statement_batches
FOR EACH ROW EXECUTE FUNCTION prevent_merchant_payout_bank_statement_mutation();
CREATE TRIGGER merchant_payout_bank_statement_rows_immutable
BEFORE UPDATE OR DELETE ON merchant_payout_bank_statement_rows
FOR EACH ROW EXECUTE FUNCTION prevent_merchant_payout_bank_statement_mutation();

CREATE OR REPLACE FUNCTION prevent_merchant_payout_bank_statement_truncate()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'merchant_payout_bank_statement_evidence_cannot_be_truncated'
    USING ERRCODE='55000';
END $$;
CREATE TRIGGER merchant_payout_bank_statement_batches_no_truncate
BEFORE TRUNCATE ON merchant_payout_bank_statement_batches
FOR EACH STATEMENT EXECUTE FUNCTION prevent_merchant_payout_bank_statement_truncate();
CREATE TRIGGER merchant_payout_bank_statement_rows_no_truncate
BEFORE TRUNCATE ON merchant_payout_bank_statement_rows
FOR EACH STATEMENT EXECUTE FUNCTION prevent_merchant_payout_bank_statement_truncate();
