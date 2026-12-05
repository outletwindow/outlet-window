-- Persist deterministic exact-match outcomes for imported bank statement rows.
-- This stage is evidence-only: no payout status changes and no journal posting.
CREATE TABLE merchant_payout_bank_account_mappings (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  bank_account_id text NOT NULL,
  payout_clearing_account_id text NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  approved_by text NOT NULL CHECK (length(trim(approved_by)) BETWEEN 1 AND 160),
  approved_at timestamptz NOT NULL,
  FOREIGN KEY (tenant_id,bank_account_id,currency)
    REFERENCES financial_accounts(tenant_id,id,currency) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,payout_clearing_account_id,currency)
    REFERENCES financial_accounts(tenant_id,id,currency) ON DELETE RESTRICT,
  UNIQUE (tenant_id,bank_account_id,currency),
  UNIQUE (tenant_id,id),
  CHECK (bank_account_id<>payout_clearing_account_id)
);

CREATE OR REPLACE FUNCTION validate_merchant_payout_bank_account_mapping()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM financial_accounts
    WHERE tenant_id=NEW.tenant_id AND id=NEW.bank_account_id
      AND currency=NEW.currency AND account_type='asset'
      AND account_code='BANK_CASH' AND is_active
  ) OR NOT EXISTS (
    SELECT 1 FROM financial_accounts
    WHERE tenant_id=NEW.tenant_id AND id=NEW.payout_clearing_account_id
      AND currency=NEW.currency AND account_type='asset'
      AND account_code='PAYOUT_CLEARING' AND is_active
  ) THEN
    RAISE EXCEPTION 'bank_statement_account_mapping_invalid' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER merchant_payout_bank_account_mapping_validate
BEFORE INSERT ON merchant_payout_bank_account_mappings
FOR EACH ROW EXECUTE FUNCTION validate_merchant_payout_bank_account_mapping();
CREATE TRIGGER merchant_payout_bank_account_mapping_immutable
BEFORE UPDATE OR DELETE ON merchant_payout_bank_account_mappings
FOR EACH ROW EXECUTE FUNCTION prevent_merchant_payout_bank_statement_mutation();
CREATE TRIGGER merchant_payout_bank_account_mappings_no_truncate
BEFORE TRUNCATE ON merchant_payout_bank_account_mappings
FOR EACH STATEMENT EXECUTE FUNCTION prevent_merchant_payout_bank_statement_truncate();

CREATE TABLE merchant_payout_bank_statement_matches (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  statement_row_id text NOT NULL,
  candidate_outbox_id text,
  matched_outbox_id text,
  payout_clearing_account_id text,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  outcome text NOT NULL CHECK (outcome IN ('matched','exception')),
  exception_code text CHECK (exception_code IS NULL OR exception_code IN (
    'bank_account_mapping_missing','bank_reference_missing','payout_not_found',
    'ambiguous_payout_reference','amount_mismatch','currency_mismatch',
    'bank_direction_mismatch','payout_not_confirmed','duplicate_payout_match'
  )),
  evaluated_by text NOT NULL CHECK (length(trim(evaluated_by)) BETWEEN 1 AND 160),
  evaluated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id,statement_row_id)
    REFERENCES merchant_payout_bank_statement_rows(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,candidate_outbox_id)
    REFERENCES merchant_payout_provider_outbox(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,matched_outbox_id)
    REFERENCES merchant_payout_provider_outbox(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,payout_clearing_account_id,currency)
    REFERENCES financial_accounts(tenant_id,id,currency) ON DELETE RESTRICT,
  UNIQUE (tenant_id,statement_row_id),
  CHECK (
    (outcome='matched' AND exception_code IS NULL AND matched_outbox_id IS NOT NULL
      AND candidate_outbox_id=matched_outbox_id AND payout_clearing_account_id IS NOT NULL)
    OR
    (outcome='exception' AND exception_code IS NOT NULL AND matched_outbox_id IS NULL
      AND payout_clearing_account_id IS NULL)
  )
);

CREATE UNIQUE INDEX merchant_payout_bank_statement_match_one_per_payout_idx
  ON merchant_payout_bank_statement_matches(tenant_id,matched_outbox_id)
  WHERE outcome='matched';
CREATE INDEX merchant_payout_bank_statement_matches_review_idx
  ON merchant_payout_bank_statement_matches(tenant_id,outcome,exception_code,evaluated_at);

CREATE OR REPLACE FUNCTION prevent_merchant_payout_bank_statement_match_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'merchant_payout_bank_statement_match_is_immutable'
    USING ERRCODE='55000';
END $$;

CREATE TRIGGER merchant_payout_bank_statement_matches_immutable
BEFORE UPDATE OR DELETE ON merchant_payout_bank_statement_matches
FOR EACH ROW EXECUTE FUNCTION prevent_merchant_payout_bank_statement_match_mutation();
CREATE TRIGGER merchant_payout_bank_statement_matches_no_truncate
BEFORE TRUNCATE ON merchant_payout_bank_statement_matches
FOR EACH STATEMENT EXECUTE FUNCTION prevent_merchant_payout_bank_statement_truncate();

CREATE OR REPLACE FUNCTION evaluate_merchant_payout_bank_statement_match(
  p_match_id text,
  p_tenant_id text,
  p_statement_row_id text,
  p_evaluated_by text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE
  statement_row merchant_payout_bank_statement_rows%ROWTYPE;
  candidate merchant_payout_provider_outbox%ROWTYPE;
  candidate_count bigint;
  existing_match merchant_payout_bank_statement_matches%ROWTYPE;
  bank_mapping merchant_payout_bank_account_mappings%ROWTYPE;
  result_code text;
  result_outcome text;
  result_candidate_id text;
  result_matched_id text;
  result_clearing_account_id text;
  saved_match_id text;
BEGIN
  IF p_match_id IS NULL OR length(trim(p_match_id))=0
    OR p_tenant_id IS NULL OR length(trim(p_tenant_id))=0
    OR p_statement_row_id IS NULL OR length(trim(p_statement_row_id))=0
    OR p_evaluated_by IS NULL OR length(trim(p_evaluated_by))=0 THEN
    RAISE EXCEPTION 'bank_statement_match_input_invalid' USING ERRCODE='22023';
  END IF;

  SELECT * INTO statement_row
  FROM merchant_payout_bank_statement_rows
  WHERE tenant_id=p_tenant_id AND id=p_statement_row_id
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'bank_statement_row_not_found' USING ERRCODE='P0002';
  END IF;

  SELECT * INTO existing_match
  FROM merchant_payout_bank_statement_matches
  WHERE tenant_id=p_tenant_id AND statement_row_id=p_statement_row_id;
  IF FOUND THEN
    RETURN existing_match.id;
  END IF;

  result_code := NULL;
  result_candidate_id := NULL;
  result_matched_id := NULL;
  result_clearing_account_id := NULL;

  SELECT * INTO bank_mapping
  FROM merchant_payout_bank_account_mappings
  WHERE tenant_id=p_tenant_id
    AND bank_account_id=statement_row.bank_account_id
    AND currency=statement_row.currency
  FOR SHARE;

  IF NOT FOUND THEN
    result_code := 'bank_account_mapping_missing';
  ELSIF statement_row.bank_reference IS NULL THEN
    result_code := 'bank_reference_missing';
  ELSE
    SELECT count(*) INTO candidate_count
    FROM merchant_payout_provider_outbox
    WHERE tenant_id=p_tenant_id
      AND provider_reference=statement_row.bank_reference;

    IF candidate_count=0 THEN
      result_code := 'payout_not_found';
    ELSIF candidate_count>1 THEN
      result_code := 'ambiguous_payout_reference';
    ELSE
      SELECT * INTO candidate
      FROM merchant_payout_provider_outbox
      WHERE tenant_id=p_tenant_id
        AND provider_reference=statement_row.bank_reference
      FOR SHARE;
      result_candidate_id := candidate.id;

      IF statement_row.direction<>'debit' THEN
        result_code := 'bank_direction_mismatch';
      ELSIF statement_row.amount_minor<>candidate.amount_minor THEN
        result_code := 'amount_mismatch';
      ELSIF statement_row.currency<>candidate.currency THEN
        result_code := 'currency_mismatch';
      ELSIF candidate.status<>'confirmed' THEN
        result_code := 'payout_not_confirmed';
      ELSIF EXISTS (
        SELECT 1 FROM merchant_payout_bank_statement_matches
        WHERE tenant_id=p_tenant_id AND matched_outbox_id=candidate.id AND outcome='matched'
      ) THEN
        result_code := 'duplicate_payout_match';
      ELSE
        result_matched_id := candidate.id;
        result_clearing_account_id := bank_mapping.payout_clearing_account_id;
      END IF;
    END IF;
  END IF;

  result_outcome := CASE WHEN result_matched_id IS NOT NULL THEN 'matched' ELSE 'exception' END;
  INSERT INTO merchant_payout_bank_statement_matches
    (id,tenant_id,statement_row_id,candidate_outbox_id,matched_outbox_id,
     payout_clearing_account_id,currency,outcome,exception_code,evaluated_by)
  VALUES
    (p_match_id,p_tenant_id,p_statement_row_id,result_candidate_id,result_matched_id,
     result_clearing_account_id,statement_row.currency,result_outcome,result_code,p_evaluated_by)
  ON CONFLICT (tenant_id,statement_row_id) DO NOTHING
  RETURNING id INTO saved_match_id;

  IF saved_match_id IS NOT NULL THEN
    RETURN saved_match_id;
  END IF;

  SELECT id INTO saved_match_id
  FROM merchant_payout_bank_statement_matches
  WHERE tenant_id=p_tenant_id AND statement_row_id=p_statement_row_id;
  RETURN saved_match_id;
END $$;

REVOKE ALL ON FUNCTION evaluate_merchant_payout_bank_statement_match(text,text,text,text) FROM PUBLIC;
