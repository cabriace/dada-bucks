-- Dada Bucks migration — 2026-12-09
-- Adds: child Savings + daily interest tracking, and an editable vault cap.
-- Run once in the Supabase SQL Editor (project: dada-bucks). Safe to run
-- on the live database; existing rows get the defaults (savings 0,
-- vault cap 1000), so nothing about current families changes.

alter table public.child_state
  add column if not exists savings int not null default 0 check (savings >= 0);

alter table public.child_state
  add column if not exists interest_through date;

alter table public.family_state
  add column if not exists vault_cap int not null default 1000 check (vault_cap > 0);
