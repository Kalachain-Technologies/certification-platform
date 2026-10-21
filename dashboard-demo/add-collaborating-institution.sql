-- Run this once in the Supabase SQL editor before using the "Collaborating University / Institution" field.
alter table public.participants
  add column if not exists collaborating_institution text;

alter table public.evaluations
  add column if not exists collaborating_institution text;
