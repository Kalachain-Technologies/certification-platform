-- Run this once in the Supabase SQL editor before issuing Fine Arts certificates.
-- category: 'main' (Kalachain-branded, all existing records) or 'fine_arts'
--           (host-university branded portrait certificate).
-- Safe to run more than once.
alter table public.participants
  add column if not exists category text not null default 'main',
  add column if not exists host_university text,
  add column if not exists venue text,
  add column if not exists art_disciplines text;

alter table public.evaluations
  add column if not exists category text not null default 'main',
  add column if not exists host_university text,
  add column if not exists venue text,
  add column if not exists art_disciplines text,
  add column if not exists artwork_category text;

alter table public.resource_persons
  add column if not exists category text not null default 'main',
  add column if not exists host_university text,
  add column if not exists venue text,
  add column if not exists art_disciplines text;
