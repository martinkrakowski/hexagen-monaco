-- Migration 0007: the table of encrypted user keys (ADR-0030, amendment of
-- 2026-12-23). One live row per user and provider; a revoked row keeps its
-- dates and last four characters and an empty ciphertext. The tables of 0003
-- stay, unused by this table; nothing is copied from them.
CREATE TABLE byok_keys (
  key_id         text PRIMARY KEY,
  user_id        text NOT NULL,
  provider       text NOT NULL,
  ciphertext     text NOT NULL,
  secret_version integer NOT NULL,
  last_four      text NOT NULL,
  created_at     timestamptz NOT NULL,
  last_used_at   timestamptz,
  revoked_at     timestamptz,
  -- A live row holds an encrypted value, a revoked row holds none.
  CONSTRAINT byok_keys_value_only_while_live
    CHECK ((revoked_at IS NULL) = (ciphertext <> ''))
);
CREATE UNIQUE INDEX idx_byok_keys_live
  ON byok_keys (user_id, provider) WHERE revoked_at IS NULL;
-- Revoked rows are read by user too.
CREATE INDEX idx_byok_keys_user ON byok_keys (user_id);
