-- Revalidate active bank and clearing accounts during evaluation, and serialize
-- bank-statement matching per payout before checking whether it has already been matched.
-- The unique index remains the final integrity guard.
-- This migration changes evidence matching only; it never posts journals or
-- changes provider payout status.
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

  -- Revalidate both linked ledger accounts at evaluation time. A mapping
  -- approved while accounts were active must not authorize matching after
  -- either the bank-cash or payout-clearing account has been deactivated.
  -- Row locks serialize this check against concurrent account deactivation.
  SELECT m.* INTO bank_mapping
  FROM merchant_payout_bank_account_mappings m
  JOIN financial_accounts bank
    ON bank.tenant_id=m.tenant_id AND bank.id=m.bank_account_id AND bank.currency=m.currency
  JOIN financial_accounts clearing
    ON clearing.tenant_id=m.tenant_id
   AND clearing.id=m.payout_clearing_account_id AND clearing.currency=m.currency
  WHERE m.tenant_id=p_tenant_id
    AND m.bank_account_id=statement_row.bank_account_id
    AND m.currency=statement_row.currency
    AND bank.account_type='asset' AND bank.account_code='BANK_CASH' AND bank.is_active
    AND clearing.account_type='asset' AND clearing.account_code='PAYOUT_CLEARING' AND clearing.is_active
  FOR SHARE OF m,bank,clearing;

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
      -- FOR UPDATE is intentional: two transactions matching different bank
      -- rows to the same payout must serialize here. Under READ COMMITTED, the
      -- second transaction resumes after the first commits and its following
      -- EXISTS query observes the first durable match. The partial unique index
      -- remains a defensive constraint against any alternate write path.
      SELECT * INTO candidate
      FROM merchant_payout_provider_outbox
      WHERE tenant_id=p_tenant_id
        AND provider_reference=statement_row.bank_reference
      FOR UPDATE;

      IF NOT FOUND THEN
        result_code := 'payout_not_found';
      ELSE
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
