CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  totp_secret text,
  totp_pending_secret text,
  totp_enabled boolean NOT NULL DEFAULT false,
  totp_last_step bigint,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS refresh_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE, expires_at timestamptz NOT NULL, revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS refresh_sessions_user_idx ON refresh_sessions(user_id) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS auth_lockouts (
  email text PRIMARY KEY, failed_count integer NOT NULL DEFAULT 0,
  locked_until timestamptz, last_failed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id),
  name text NOT NULL DEFAULT 'Main account',
  currency char(3) NOT NULL DEFAULT 'KES',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_account_id uuid REFERENCES accounts(id),
  recipient_account_id uuid NOT NULL REFERENCES accounts(id),
  amount bigint NOT NULL CHECK (amount > 0),
  description text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed','flagged')),
  risk_score numeric(5,4) NOT NULL DEFAULT 0,
  risk_reasons text[] NOT NULL DEFAULT '{}',
  idempotency_key text,
  request_fingerprint text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS payment_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id),
  provider text NOT NULL DEFAULT 'mpesa',
  phone_number text NOT NULL,
  amount_kes bigint NOT NULL CHECK (amount_kes > 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','completed','failed')),
  idempotency_key text NOT NULL,
  merchant_request_id text,
  checkout_request_id text UNIQUE,
  receipt_number text UNIQUE,
  result_code text,
  result_description text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE(account_id,idempotency_key)
);
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS source_payment_id uuid REFERENCES payment_intents(id);
CREATE UNIQUE INDEX IF NOT EXISTS transaction_source_payment_idx ON transactions(source_payment_id) WHERE source_payment_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS ledger_entries (
  id bigserial PRIMARY KEY,
  transaction_id uuid NOT NULL REFERENCES transactions(id),
  account_id uuid NOT NULL REFERENCES accounts(id),
  amount bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS outbox_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
CREATE INDEX IF NOT EXISTS outbox_pending_idx ON outbox_events(created_at) WHERE published_at IS NULL;
CREATE TABLE IF NOT EXISTS audit_log (
  event_id uuid PRIMARY KEY,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS savings_goals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  target_amount bigint NOT NULL CHECK (target_amount > 0),
  saved_amount bigint NOT NULL DEFAULT 0 CHECK (saved_amount >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ledger_account_idx ON ledger_entries(account_id);
CREATE INDEX IF NOT EXISTS tx_created_idx ON transactions(created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS transaction_idempotency_idx ON transactions(sender_account_id,idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), event_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL, body text NOT NULL, read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(event_id,user_id)
);
CREATE INDEX IF NOT EXISTS notifications_user_created_idx ON notifications(user_id,created_at DESC);
CREATE OR REPLACE FUNCTION reject_ledger_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'ledger entries are append-only'; END;
$$;
DROP TRIGGER IF EXISTS ledger_no_update_delete ON ledger_entries;
CREATE TRIGGER ledger_no_update_delete BEFORE UPDATE OR DELETE ON ledger_entries
FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
CREATE OR REPLACE FUNCTION ensure_balanced_ledger_transaction() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE entry_count integer; net_amount bigint;
BEGIN
  SELECT count(*),COALESCE(sum(amount),0) INTO entry_count,net_amount FROM ledger_entries WHERE transaction_id=NEW.transaction_id;
  IF entry_count<2 OR net_amount<>0 THEN RAISE EXCEPTION 'ledger transaction % must have at least two balanced entries',NEW.transaction_id; END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS ledger_transaction_balanced ON ledger_entries;
CREATE CONSTRAINT TRIGGER ledger_transaction_balanced AFTER INSERT ON ledger_entries
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ensure_balanced_ledger_transaction();
INSERT INTO accounts (id, user_id, name, currency)
VALUES ('00000000-0000-4000-8000-000000000001', NULL, 'M-Pesa clearing account', 'KES')
ON CONFLICT (id) DO NOTHING;
