-- Run this once in the Supabase SQL editor before using the "Team" section.
-- Stores Certificate of Merit (team) and Certificate of Internship records.
create table if not exists public.team_certificates (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  certificate_type text not null default 'merit',  -- 'merit' | 'internship'
  salutation text,
  name text not null,
  email text not null,
  designation text not null,                       -- shown in the gold pill, e.g. "Website Developer"
  pronoun text not null default 'their',           -- 'her' | 'his' | 'their', used in the recognition line
  contribution text not null,                      -- "...significant contribution to <this>."
  issue_date date,
  internship_start date,
  internship_end date,
  wallet_address text,
  certificate_status text not null default 'NotIssued',
  token_id text,
  tx_hash text,
  verification_link text
);

-- The dashboard server and the public certificate page both use the anon key,
-- so anon needs the same read/insert/update access as the other tables.
alter table public.team_certificates enable row level security;

drop policy if exists "team_certificates_select" on public.team_certificates;
create policy "team_certificates_select" on public.team_certificates
  for select to anon, authenticated using (true);

drop policy if exists "team_certificates_insert" on public.team_certificates;
create policy "team_certificates_insert" on public.team_certificates
  for insert to anon, authenticated with check (true);

drop policy if exists "team_certificates_update" on public.team_certificates;
create policy "team_certificates_update" on public.team_certificates
  for update to anon, authenticated using (true) with check (true);
