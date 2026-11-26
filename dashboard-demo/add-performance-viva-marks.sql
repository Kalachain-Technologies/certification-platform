-- Run this once in the Supabase SQL editor before using the "Performance" and "Viva" marks fields.
-- Performance is scored out of 70 and Viva out of 30; marks_total stores their sum (out of 100).
alter table public.evaluations
  add column if not exists performance_marks integer check (performance_marks between 0 and 70),
  add column if not exists viva_marks integer check (viva_marks between 0 and 30);
