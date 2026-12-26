-- Run this once in the Supabase SQL editor before using the "Prizes" section.
-- Stores First / Second / Third Prize and Participation certificates. The host
-- university's logo and signature come from fine_arts_branding (run
-- add-fine-arts-branding.sql first if you have not already).
-- Safe to run more than once.
create table if not exists public.prize_certificates (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  host_university text not null,          -- shown at the top; matches fine_arts_branding.host_university
  venue text,
  event_name text not null,
  name text not null,
  email text not null,
  event_date date,
  event_end_date date,
  prize text not null default 'participation',  -- 'first' | 'second' | 'third' | 'participation'
  audio_feedback_url text,                -- voice note (Pinata link)
  wallet_address text,
  certificate_status text not null default 'NotIssued',
  token_id text,
  tx_hash text,
  verification_link text
);

-- The dashboard server and the public certificate page both use the anon key.
alter table public.prize_certificates enable row level security;

drop policy if exists "prize_certificates_select" on public.prize_certificates;
create policy "prize_certificates_select" on public.prize_certificates
  for select to anon, authenticated using (true);

drop policy if exists "prize_certificates_insert" on public.prize_certificates;
create policy "prize_certificates_insert" on public.prize_certificates
  for insert to anon, authenticated with check (true);

drop policy if exists "prize_certificates_update" on public.prize_certificates;
create policy "prize_certificates_update" on public.prize_certificates
  for update to anon, authenticated using (true) with check (true);
