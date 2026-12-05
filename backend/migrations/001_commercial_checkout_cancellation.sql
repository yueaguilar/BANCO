BEGIN;

ALTER TABLE commercial_payment_authorizations
  DROP CONSTRAINT IF EXISTS commercial_payment_authorizations_status_check;
ALTER TABLE commercial_payment_authorizations
  ADD CONSTRAINT commercial_payment_authorizations_status_check
  CHECK (status IN ('pending', 'approved', 'consumed', 'rejected', 'expired', 'cancelled'));

ALTER TABLE commercial_payment_authorizations
  DROP CONSTRAINT IF EXISTS commercial_payment_authorizations_check;
ALTER TABLE commercial_payment_authorizations
  ADD CONSTRAINT commercial_payment_authorizations_check
  CHECK (
    (status = 'pending' AND approved_at IS NULL AND authorization_code_hash IS NULL)
    OR (status IN ('approved', 'consumed') AND approved_at IS NOT NULL AND authorization_code_hash IS NOT NULL)
    OR status IN ('rejected', 'expired', 'cancelled')
  );

COMMIT;