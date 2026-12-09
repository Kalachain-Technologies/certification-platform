-- Run this once in the Supabase SQL editor.
-- Fine Arts certificates show the host university's logo in the header and the
-- signatures of the Authorised Signatory and the Exhibition/Programme Coordinator.
-- They are stored once per university (as small image data URLs) and every
-- Fine Arts certificate with that host_university picks them up, including
-- certificates that were already issued.
-- Safe to run more than once.
create table if not exists public.fine_arts_branding (
  host_university text primary key,       -- must match the certificate's Host University exactly
  logo text,                              -- data:image/... URL
  signatory_signature text,               -- (Authorised Signatory)
  coordinator_signature text,             -- (Exhibition Coordinator / Programme Coordinator)
  updated_at timestamptz not null default now()
);

-- The dashboard server and the public certificate page both use the anon key.
alter table public.fine_arts_branding enable row level security;

drop policy if exists "fine_arts_branding_select" on public.fine_arts_branding;
create policy "fine_arts_branding_select" on public.fine_arts_branding
  for select to anon, authenticated using (true);

drop policy if exists "fine_arts_branding_insert" on public.fine_arts_branding;
create policy "fine_arts_branding_insert" on public.fine_arts_branding
  for insert to anon, authenticated with check (true);

drop policy if exists "fine_arts_branding_update" on public.fine_arts_branding;
create policy "fine_arts_branding_update" on public.fine_arts_branding
  for update to anon, authenticated using (true) with check (true);
