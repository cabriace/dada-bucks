-- ============================================================================
-- Dada Bucks — Supabase schema + Row Level Security
-- ----------------------------------------------------------------------------
-- Paste this whole file ONCE into the Supabase SQL Editor
-- (Dashboard → SQL Editor → New query → Run). It is safe to run on a fresh
-- project. It creates:
--   * the families / profiles / economy tables,
--   * helper functions (linking codes, current_family_id, is_family_child),
--   * Row Level Security on every table, scoped to the user's own family,
--   * realtime publication entries for spend_requests / child_state / profiles.
--
-- ⚠️ HARDENING: after running this file, also run
-- migration-2026-12-10-accounts-security.sql (same SQL Editor). This
-- base schema alone has the Dec 9 family-wide policies; the migration
-- installs role-aware RLS + atomic RPC writes. See README "Security
-- model".
--
-- Design notes:
--   * All currency is 100% pretend. No real money lives here, ever.
--   * A "family" is created by a Parent at sign-up (that parent is the
--     family ADMIN) and gets a linking code. Co-parents and children
--     join by entering that code.
--   * Children AND co-parents who join start link_status = 'pending'
--     and cannot use the app until confirmed: children by any grown-up,
--     co-parents by the admin only (enforced by the migration's RPCs;
--     this base schema alone is the permissive Dec 9 model).
--   * There is deliberately NO trigger on auth.users: the client inserts
--     the profile row itself right after sign-up (see js/store.js), which
--     the "profiles_insert_own" policy below allows.
-- ============================================================================

create extension if not exists pgcrypto;  -- gen_random_uuid()

-- ----------------------------------------------------------------------------
-- Tables
-- ----------------------------------------------------------------------------

create table if not exists public.families (
  id           uuid primary key default gen_random_uuid(),
  linking_code text unique not null,
  created_at   timestamptz not null default now()
);

create table if not exists public.profiles (
  id           uuid primary key references auth.users on delete cascade,
  family_id    uuid references public.families on delete set null,
  role         text not null check (role in ('parent', 'coparent', 'child')),
  display_name text,
  avatar       text,
  phone        text,  -- optional, notifications only
  link_status  text not null default 'active' check (link_status in ('active', 'pending')),
  created_at   timestamptz not null default now()
);

-- The shared Vault for a family (starts full at 1000 pretend Bucks).
-- vault_cap is the family's total supply of Bucks; the family ADMIN can
-- raise or lower it in Settings (never below the Bucks already in
-- circulation) — co-parents see it read-only.
create table if not exists public.family_state (
  family_id uuid primary key references public.families on delete cascade,
  vault     int not null default 1000 check (vault >= 0),
  vault_cap int not null default 1000 check (vault_cap > 0)
);

-- One row per child: their spendable stash, plus their Savings.
-- Savings grows by "interest": every full 100 DB saved earns 1 DB per
-- day, paid from the vault (see Store.applyInterest in js/store.js).
-- interest_through is the last date interest was credited through.
create table if not exists public.child_state (
  child_id         uuid primary key references public.profiles on delete cascade,
  balance          int not null default 0 check (balance >= 0),
  savings          int not null default 0 check (savings >= 0),
  interest_through date
);

-- created_by = the grown-up who made the task/treat (co-parent
-- permissions: co-parents edit/delete only their own; the admin edits/
-- deletes all; NULL — creator removed — counts as admin-owned). The
-- Dec 10 migration adds/backfills this column on existing databases
-- and enforces the rule in its RPCs.
create table if not exists public.tasks (
  id         uuid primary key default gen_random_uuid(),
  family_id  uuid not null references public.families on delete cascade,
  name       text not null,
  icon       text not null default '⭐',
  payout     int not null check (payout > 0),
  daily_max  int not null check (daily_max > 0),
  sort       int not null default 0,
  active     bool not null default true,
  created_by uuid references public.profiles on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists public.spend_items (
  id         uuid primary key default gen_random_uuid(),
  family_id  uuid not null references public.families on delete cascade,
  name       text not null,
  icon       text not null default '🎁',
  price      int not null check (price > 0),
  unit_label text not null default 'each',
  max_qty    int,  -- null = no per-request cap
  created_by uuid references public.profiles on delete set null,
  created_at timestamptz not null default now()
);

-- Task completions, keyed by calendar day so a new day starts fresh.
create table if not exists public.task_progress (
  child_id uuid not null references public.profiles on delete cascade,
  task_id  uuid not null references public.tasks on delete cascade,
  day      date not null,
  count    int not null default 0,
  primary key (child_id, task_id, day)
);

-- Per-child, per-day strike + earnings state (drives the strike-3 forfeit).
create table if not exists public.daily_state (
  child_id     uuid not null references public.profiles on delete cascade,
  day          date not null,
  strikes      int not null default 0,
  earned_today int not null default 0,
  forfeited    bool not null default false,
  primary key (child_id, day)
);

create table if not exists public.spend_requests (
  id         uuid primary key default gen_random_uuid(),
  family_id  uuid not null references public.families on delete cascade,
  child_id   uuid not null references public.profiles on delete cascade,
  status     text not null default 'pending' check (status in ('pending', 'approved', 'denied')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);

create table if not exists public.spend_request_lines (
  id         uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.spend_requests on delete cascade,
  item_name  text not null,
  unit_price int not null,
  qty        int not null check (qty > 0)
);

create table if not exists public.transactions (
  id         uuid primary key default gen_random_uuid(),
  family_id  uuid not null references public.families on delete cascade,
  child_id   uuid not null references public.profiles on delete cascade,
  amount     int not null,  -- positive = earned, negative = spent/forfeited
  label      text not null,
  created_at timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- Helper functions
-- ----------------------------------------------------------------------------

-- Generate a unique 6-character linking code from unambiguous characters
-- (no 0/O, 1/I/L — easy to read aloud and type on a kid's iPad).
create or replace function public.generate_linking_code()
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  alphabet constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  code text;
  i int;
begin
  loop
    code := '';
    for i in 1..6 loop
      code := code || substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1);
    end loop;
    exit when not exists (select 1 from public.families where linking_code = code);
  end loop;
  return code;
end;
$$;

-- Look up a family by its linking code. Security definer because a user who
-- is JOINING a family is not a member yet, so RLS would hide the row. This
-- only ever returns the family's id — nothing else about the family leaks.
create or replace function public.family_id_for_code(p_code text)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select id from public.families where linking_code = upper(trim(p_code));
$$;

-- The family of the currently signed-in user (null when they have no
-- profile yet). Security definer so policies can read profiles without
-- recursing into profiles' own RLS.
create or replace function public.current_family_id()
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select family_id from public.profiles where id = auth.uid();
$$;

-- True when p_child belongs to the signed-in user's family.
create or replace function public.is_family_child(p_child uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = p_child and family_id = public.current_family_id()
  );
$$;

-- ----------------------------------------------------------------------------
-- Row Level Security
-- ----------------------------------------------------------------------------
-- Every policy is `to authenticated` and family-scoped: a signed-in user can
-- only ever see or change rows belonging to their own family. (Anonymous
-- users get nothing at all.)

alter table public.families            enable row level security;
alter table public.profiles            enable row level security;
alter table public.family_state        enable row level security;
alter table public.child_state         enable row level security;
alter table public.tasks               enable row level security;
alter table public.spend_items         enable row level security;
alter table public.task_progress       enable row level security;
alter table public.daily_state         enable row level security;
alter table public.spend_requests      enable row level security;
alter table public.spend_request_lines enable row level security;
alter table public.transactions        enable row level security;

-- families: members can read their own family; any signed-in user may create
-- one (a founding parent creates the family BEFORE their profile exists).
create policy "families_select_own" on public.families
  for select to authenticated
  using (id = public.current_family_id());
create policy "families_insert" on public.families
  for insert to authenticated
  with check (true);

-- profiles: read your own row, or any profile in your family (parents need
-- to see pending children to confirm them). Insert your own row only
-- (id must be you). Update/delete within your family (parent confirming or
-- declining a pending child; keeping it family-wide rather than parent-only
-- is a deliberate simplification — see README).
create policy "profiles_select" on public.profiles
  for select to authenticated
  using (id = auth.uid() or family_id = public.current_family_id());
create policy "profiles_insert_own" on public.profiles
  for insert to authenticated
  with check (id = auth.uid());
create policy "profiles_update" on public.profiles
  for update to authenticated
  using (id = auth.uid() or family_id = public.current_family_id())
  with check (id = auth.uid() or family_id = public.current_family_id());
create policy "profiles_delete_family" on public.profiles
  for delete to authenticated
  using (family_id = public.current_family_id());

-- family_state: one row per family, family members only. (Insert happens
-- right after the founding parent's profile exists, so current_family_id()
-- already resolves.)
create policy "family_state_all" on public.family_state
  for all to authenticated
  using (family_id = public.current_family_id())
  with check (family_id = public.current_family_id());

-- child_state: the child themselves, or anyone in the family (parents move
-- the balance when approving/earning; the parent confirming a child inserts
-- the child's starting row, which is_family_child() allows because the
-- child's profile already points at the family).
create policy "child_state_all" on public.child_state
  for all to authenticated
  using (child_id = auth.uid() or public.is_family_child(child_id))
  with check (child_id = auth.uid() or public.is_family_child(child_id));

-- tasks & spend_items: family catalog, family members only.
create policy "tasks_all" on public.tasks
  for all to authenticated
  using (family_id = public.current_family_id())
  with check (family_id = public.current_family_id());
create policy "spend_items_all" on public.spend_items
  for all to authenticated
  using (family_id = public.current_family_id())
  with check (family_id = public.current_family_id());

-- task_progress & daily_state: keyed by child — the child, or family members
-- acting for that child (parents record earnings/strikes from their page).
create policy "task_progress_all" on public.task_progress
  for all to authenticated
  using (child_id = auth.uid() or public.is_family_child(child_id))
  with check (child_id = auth.uid() or public.is_family_child(child_id));
create policy "daily_state_all" on public.daily_state
  for all to authenticated
  using (child_id = auth.uid() or public.is_family_child(child_id))
  with check (child_id = auth.uid() or public.is_family_child(child_id));

-- spend_requests: family-scoped (children create them, parents resolve them).
create policy "spend_requests_all" on public.spend_requests
  for all to authenticated
  using (family_id = public.current_family_id())
  with check (family_id = public.current_family_id());

-- spend_request_lines: visible/mutable when their parent request belongs to
-- your family.
create policy "spend_request_lines_all" on public.spend_request_lines
  for all to authenticated
  using (exists (
    select 1 from public.spend_requests r
    where r.id = request_id and r.family_id = public.current_family_id()
  ))
  with check (exists (
    select 1 from public.spend_requests r
    where r.id = request_id and r.family_id = public.current_family_id()
  ));

-- transactions: family history — read/append/clear (Settings reset) within
-- the family; no updates (history is append-only in practice).
create policy "transactions_select" on public.transactions
  for select to authenticated
  using (family_id = public.current_family_id());
create policy "transactions_insert" on public.transactions
  for insert to authenticated
  with check (family_id = public.current_family_id());
create policy "transactions_delete" on public.transactions
  for delete to authenticated
  using (family_id = public.current_family_id());

-- ----------------------------------------------------------------------------
-- Grants (Supabase usually sets these via default privileges; being explicit
-- is harmless). RLS above is what actually gates access.
-- ----------------------------------------------------------------------------
grant select, insert, update, delete on
  public.families, public.profiles, public.family_state, public.child_state,
  public.tasks, public.spend_items, public.task_progress, public.daily_state,
  public.spend_requests, public.spend_request_lines, public.transactions
  to authenticated;
grant execute on function public.generate_linking_code() to authenticated;
grant execute on function public.family_id_for_code(text) to authenticated;
grant execute on function public.current_family_id() to authenticated;
grant execute on function public.is_family_child(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- Realtime: let open pages react live (parent hears about new requests,
-- the kid hears about approvals). RLS still applies to realtime events.
-- ----------------------------------------------------------------------------
alter publication supabase_realtime add table public.spend_requests;
alter publication supabase_realtime add table public.child_state;
alter publication supabase_realtime add table public.profiles;
