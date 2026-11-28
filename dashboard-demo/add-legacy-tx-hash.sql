-- Run this once in the Supabase SQL editor before running
-- scripts/reissue_certificates.js (contract migration after the old deployer
-- wallet was compromised).
-- legacy_tx_hash / legacy_token_id keep the certificate's original on-chain
-- reference so links already shared (certificate/?id=<old tx hash>) still load.
-- Safe to run more than once.
alter table public.participants
  add column if not exists legacy_tx_hash text,
  add column if not exists legacy_token_id text;

alter table public.evaluations
  add column if not exists legacy_tx_hash text,
  add column if not exists legacy_token_id text;

alter table public.resource_persons
  add column if not exists legacy_tx_hash text,
  add column if not exists legacy_token_id text;
