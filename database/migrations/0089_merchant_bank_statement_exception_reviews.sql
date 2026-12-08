-- Bank statement exceptions have their own review lifecycle.
-- The original match/evaluation evidence remains immutable and is never rewritten.
ALTER TABLE merchant_payout_bank_statement_matches
  ADD CONSTRAINT merchant_payout_bank_statement_matches_tenant_id_key
  UNIQUE (tenant_id,id);

CREATE TABLE merchant_payout_bank_statement_exception_reviews (
  tenant_id text NOT NULL,
  match_id text NOT NULL,
  review_status text NOT NULL DEFAULT 'open'
    CHECK (review_status IN ('open','under_review','resolved')),
  review_started_by text,
  review_started_at timestamptz,
  resolution_code text
    CHECK (resolution_code IS NULL OR resolution_code ~ '^[A-Z0-9_.:-]{1,100}$'),
  resolution_note text
    CHECK (resolution_note IS NULL OR length(resolution_note) <= 2000),
  resolved_by text,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,match_id),
  FOREIGN KEY (tenant_id,match_id)
    REFERENCES merchant_payout_bank_statement_matches(tenant_id,id) ON DELETE RESTRICT,
  CHECK (
    (review_status='open' AND review_started_by IS NULL AND review_started_at IS NULL
      AND resolution_code IS NULL AND resolution_note IS NULL
      AND resolved_by IS NULL AND resolved_at IS NULL)
    OR
    (review_status='under_review' AND review_started_by IS NOT NULL AND review_started_at IS NOT NULL
      AND resolution_code IS NULL AND resolved_by IS NULL AND resolved_at IS NULL)
    OR
    (review_status='resolved' AND review_started_by IS NOT NULL AND review_started_at IS NOT NULL
      AND resolution_code IS NOT NULL AND resolved_by IS NOT NULL AND resolved_at IS NOT NULL
      AND resolved_by<>review_started_by)
  )
);

CREATE INDEX merchant_bank_statement_exception_reviews_queue_idx
  ON merchant_payout_bank_statement_exception_reviews(review_status,created_at,match_id);

CREATE OR REPLACE FUNCTION guard_merchant_bank_statement_exception_review()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'merchant_bank_statement_exception_review_is_immutable'
      USING ERRCODE='55000';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.match_id IS DISTINCT FROM OLD.match_id
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'merchant_bank_statement_exception_review_identity_is_immutable'
      USING ERRCODE='55000';
  END IF;
  IF OLD.review_status='resolved' THEN
    RAISE EXCEPTION 'merchant_bank_statement_exception_review_is_terminal'
      USING ERRCODE='55000';
  END IF;
  IF OLD.review_status='open' AND NEW.review_status NOT IN ('open','under_review') THEN
    RAISE EXCEPTION 'merchant_bank_statement_exception_review_transition_invalid'
      USING ERRCODE='55000';
  END IF;
  IF OLD.review_status='under_review' AND NEW.review_status NOT IN ('under_review','resolved') THEN
    RAISE EXCEPTION 'merchant_bank_statement_exception_review_transition_invalid'
      USING ERRCODE='55000';
  END IF;
  IF OLD.review_status='open' AND NEW.review_status='under_review' THEN
    IF NEW.review_started_by IS NULL OR NEW.review_started_at IS NULL THEN
      RAISE EXCEPTION 'merchant_bank_statement_exception_review_attribution_required'
        USING ERRCODE='23514';
    END IF;
  ELSIF OLD.review_status='open' THEN
    IF NEW.review_started_by IS NOT NULL OR NEW.review_started_at IS NOT NULL THEN
      RAISE EXCEPTION 'merchant_bank_statement_exception_review_not_started'
        USING ERRCODE='23514';
    END IF;
  ELSIF NEW.review_started_by IS DISTINCT FROM OLD.review_started_by
    OR NEW.review_started_at IS DISTINCT FROM OLD.review_started_at THEN
    RAISE EXCEPTION 'merchant_bank_statement_exception_review_attribution_is_immutable'
      USING ERRCODE='55000';
  END IF;
  IF NEW.review_status='resolved' THEN
    IF NEW.resolution_code IS NULL OR NEW.resolved_by IS NULL OR NEW.resolved_at IS NULL
      OR NEW.resolved_by=NEW.review_started_by THEN
      RAISE EXCEPTION 'merchant_bank_statement_exception_independent_resolution_required'
        USING ERRCODE='23514';
    END IF;
  ELSIF NEW.resolution_code IS NOT NULL OR NEW.resolution_note IS NOT NULL
    OR NEW.resolved_by IS NOT NULL OR NEW.resolved_at IS NOT NULL THEN
    RAISE EXCEPTION 'merchant_bank_statement_exception_resolution_not_final'
      USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER merchant_bank_statement_exception_review_guard
BEFORE UPDATE OR DELETE ON merchant_payout_bank_statement_exception_reviews
FOR EACH ROW EXECUTE FUNCTION guard_merchant_bank_statement_exception_review();

CREATE OR REPLACE FUNCTION create_merchant_bank_statement_exception_review()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.outcome='exception' THEN
    INSERT INTO merchant_payout_bank_statement_exception_reviews(tenant_id,match_id)
    VALUES (NEW.tenant_id,NEW.id)
    ON CONFLICT (tenant_id,match_id) DO NOTHING;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER merchant_bank_statement_exception_review_create
AFTER INSERT ON merchant_payout_bank_statement_matches
FOR EACH ROW EXECUTE FUNCTION create_merchant_bank_statement_exception_review();

INSERT INTO merchant_payout_bank_statement_exception_reviews(tenant_id,match_id)
SELECT tenant_id,id
FROM merchant_payout_bank_statement_matches
WHERE outcome='exception'
ON CONFLICT (tenant_id,match_id) DO NOTHING;

CREATE OR REPLACE FUNCTION prevent_merchant_bank_statement_exception_review_truncate()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'merchant_bank_statement_exception_reviews_cannot_be_truncated'
    USING ERRCODE='55000';
END $$;

CREATE TRIGGER merchant_bank_statement_exception_reviews_no_truncate
BEFORE TRUNCATE ON merchant_payout_bank_statement_exception_reviews
FOR EACH STATEMENT EXECUTE FUNCTION prevent_merchant_bank_statement_exception_review_truncate();
