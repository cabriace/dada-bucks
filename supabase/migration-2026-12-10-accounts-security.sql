-- ============================================================================
-- Dada Bucks migration — 2026-12-10 accounts + security hardening,
--                      with MULTI-FAMILY v1 folded in (2026-12-11)
-- ----------------------------------------------------------------------------
-- ONE paste, one transaction. This file upgrades the live Dec 9 database
-- (single-family, permissive family-wide policies) to the final model.
-- Nothing in here has been applied yet; Cesar runs it exactly once.
-- Re-running it after success is safe (guards throughout) but pointless.
--
-- WHAT THIS DOES
--   * MULTI-FAMILY: a person can belong to several families, with a role
--     per family (admin 'parent' here, co-parent there, child in both
--     households). New public.memberships table is AUTHORITATIVE for
--     family/role/link_status. profiles becomes identity (display_name /
--     avatar / phone); its legacy family_id/role/link_status columns are
--     KEPT and mirrored by the RPCs to the person's primary (earliest)
--     membership for back-compat, but nothing server-side trusts them.
--   * Separate economies per household (locked decision): child_state,
--     daily_state and task_progress gain family_id; a child has one
--     pocket (balance + savings) PER family. Vault, tasks, treats,
--     linking code and history were already per family. There are no
--     transfers between pockets in v1.
--   * Families get a name (families.name, backfilled "<admin>'s family",
--     admin-editable via dada_rename_family). A child can label their
--     pocket per family (memberships.pocket_label, e.g. "Dad's house";
--     default display = family name). dada_my_memberships() is the
--     client's one call for "my families": name + linking code are only
--     revealed to ACTIVE members, and the code only to active grown-ups
--     (a pending member learns neither; children never see the code).
--   * Signed-in grown-ups can create an additional family
--     (dada_create_additional_family; refused if every membership they
--     hold is as a child) or join one by code
--     (dada_join_additional_family, lands pending, throttled like the
--     sign-up join). Sign-up create/join keep working unchanged.
--   * Every family-scoped dada_* RPC gains p_family_id as its LAST
--     parameter (default null). Null resolves the caller's primary
--     (earliest-created) active membership of the right role — the
--     single-family back-compat path. A provided family_id is validated
--     against the caller's membership + role in THAT family.
--   * Family admin model: the founding parent (role 'parent') is the
--     admin. Co-parents joining by linking code land PENDING like
--     children and need the admin's yes (children need any grown-up's);
--     nobody joins on the code alone. Existing active co-parents are
--     unaffected.
--   * Co-parent permissions, per family: anything the admin set up, a
--     co-parent cannot change or delete. Vault max + Reset Bucks &
--     history are ADMIN-ONLY. Tasks/treats carry created_by (backfilled
--     to the family admin; NULL counts as admin-owned): co-parents add
--     their own and edit/delete only their own; the admin edits/deletes
--     all. Strike reset and removing a child stay open to co-parents.
--   * Removal semantics (dada_remove_member; the old
--     dada_delete_child_account / dada_remove_coparent are wrappers):
--     removing a child returns that pocket's Bucks (spend + savings) to
--     that family's vault and deletes the pocket, daily/strike state,
--     task progress and any PENDING spend request in that family.
--     Resolved requests and transaction history stay as family history
--     while the account exists. Declining a pending child runs the same
--     pocket cleanup (Bucks back to the vault) minus account deletion.
--     Removing a co-parent makes their
--     tasks/treats admin-owned. If the person has no other memberships,
--     their account is deleted entirely (the leaked-code stranger case);
--     otherwise only the membership goes and their other families are
--     untouched. The admin cannot be removed; nobody removes themselves
--     through this RPC. Declining a pending member deletes just the
--     membership (and the profile too if it was their only one; the auth
--     account remains and may re-apply with the code + a fresh yes).
--   * dada_delete_my_account refuses if you are the admin of a family
--     with other members, or the only grown-up where children are
--     linked, in ANY of your families. Otherwise your child pockets'
--     Bucks return to their vaults, families where you were the sole
--     member are deleted, and the account goes.
--   * Preflight + normalization: the migration first REFUSES to run
--     (nothing changed, message says what to fix) on unexpected triggers
--     on the app tables/auth.users, wrong profiles FK delete actions,
--     invalid role/link_status values, orphan pocket/strike/progress
--     rows, dangling family_ids, duplicate pending requests, or existing
--     data breaking the new checks (linking-code format, name/phone
--     length). It then normalizes family composition: a pending
--     'parent' is demoted to pending co-parent; with several active
--     parents the earliest-created stays admin and the rest become
--     co-parents; a family with members but no active parent promotes
--     its earliest active co-parent (families with only children/pending
--     members are left as-is with a NOTICE). Memberless families are
--     deleted only when they hold no transactions/requests/pockets
--     (orphan shells); otherwise kept with a NOTICE. Watch the SQL
--     Editor output for those NOTICEs.
--   * Role-aware Row Level Security, per family: pending members see
--     only their own profile + membership; active children read only
--     their own pocket/requests/history in families where they are an
--     active child, plus that family's catalog and vault; linking codes
--     and member profile lists (incl. phone numbers) are grown-up-only.
--   * All economy/account WRITES move into security-definer RPCs that
--     check membership + role server-side and run as single Postgres
--     transactions with locks (no client read-modify-write races:
--     double-approve, double pending request, double interest credit).
--     One pending spend request per child PER FAMILY.
--   * Direct INSERT/UPDATE/DELETE on economy tables is revoked from
--     `authenticated`; profile edits stay direct but own-row-only and a
--     trigger forbids changing id/family_id/role/link_status.
--   * New families get 8-character linking codes (existing 6-character
--     codes keep working); join attempts are throttled per account
--     (sign-up join and additional-family join share the throttle);
--     grown-ups can rotate their family's linking code.
--   * Extra CHECK constraints (NOT VALID: existing rows not re-checked,
--     every new write enforced).
--
-- HOW TO RUN (Mr Cesar, once)
--   1. Supabase Dashboard -> project "dada-bucks" -> SQL Editor -> New query.
--   2. Paste this WHOLE file and click Run.
--   3. Success looks like: "Success. No rows returned" and no red error.
--      The whole file runs in ONE transaction: if anything fails, NOTHING
--      is applied and the app keeps working exactly as before (the client
--      falls back to the old direct-write path when these RPCs are absent).
--   4. After it succeeds, hard-refresh the app on each device (close and
--      reopen the tab) so no device keeps running the pre-migration code.
--   Preflight: the first block refuses to run on the data problems
--   listed above, each with a message naming the problem and count. If
--   it stops there, fix that first and re-run — nothing was changed.
--
-- ROLLBACK / LIMITS (honest notes)
--   * Validated against a scratch Postgres seeded like the Dec 9 schema
--     (backfill, re-run, multi-family isolation, removal semantics) —
--     NOT against the live database. The transaction wrapper is the
--     safety net: failure = no change.
--   * There is no automatic rollback script. Existing balances, history
--     and linking codes are preserved by this migration; account
--     deletions performed through the new RPCs are, by design, not
--     reversible.
--   * Do NOT run schema.sql on this database, before or after: schema.sql
--     is the fresh-install equivalent of Dec 9 base + this migration,
--     for a brand-new project only. This database takes this file only.
--   * Email codes are a dashboard setting, not SQL: the client supports
--     sign-up confirmation + password reset by emailed 6-digit code.
--     Turning that on needs Confirm email ON, {{ .Token }} in the
--     'Confirm signup' / 'Reset password' templates, and custom SMTP for
--     delivery beyond team addresses — exact steps in README. Existing
--     accounts are unaffected either way.
-- ============================================================================

begin;

create extension if not exists pgcrypto;  -- gen_random_uuid() / gen_random_bytes()

-- ----------------------------------------------------------------------------
-- Preflight: refuse (changing nothing) on data this migration cannot
-- safely interpret. Every message names the problem; fix and re-run.
-- ----------------------------------------------------------------------------
do $$
declare
  v_list text;
  v_a bigint;
  v_b bigint;
  v_c bigint;
begin
  if exists (
    select 1 from public.spend_requests
    where status = 'pending'
    group by family_id, child_id having count(*) > 1
  ) then
    raise exception 'Preflight failed: a child has more than one pending spend request in a family. Approve or deny the extras in the app, then re-run this migration.';
  end if;

  -- Unexpected triggers (the profile guard is expected on re-runs).
  select string_agg(x, ', ' order by x) into v_list from (
    select format('%s.%s (%s)', n.nspname, c.relname, t.tgname) as x
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
    where not t.tgisinternal
      and ((n.nspname = 'public' and c.relname in (
              'families', 'profiles', 'memberships', 'family_state',
              'child_state', 'tasks', 'spend_items', 'task_progress',
              'daily_state', 'spend_requests', 'spend_request_lines',
              'transactions', 'join_attempts'))
           or (n.nspname = 'auth' and c.relname = 'users'))
      and not (n.nspname = 'public' and c.relname = 'profiles'
               and t.tgname = 'dada_guard_profile_update')
  ) s;
  if v_list is not null then
    raise exception 'Preflight failed: unexpected trigger(s): %. This migration expects no triggers on the app tables or auth.users (except its own profile guard on re-run). Review/remove them, then re-run; nothing was changed.', v_list;
  end if;

  -- Account deletion relies on these exact FK delete actions.
  select count(*) into v_a
  from pg_constraint con
  join pg_attribute a on a.attrelid = con.conrelid
                     and a.attnum = any (con.conkey)
  where con.contype = 'f'
    and con.conrelid = 'public.profiles'::regclass
    and con.confrelid = 'auth.users'::regclass
    and a.attname = 'id' and con.confdeltype = 'c';
  if v_a = 0 then
    raise exception 'Preflight failed: profiles.id must reference auth.users ON DELETE CASCADE (account deletion relies on it). It does not in this database; fix the foreign key, then re-run.';
  end if;
  select count(*) into v_a
  from pg_constraint con
  join pg_attribute a on a.attrelid = con.conrelid
                     and a.attnum = any (con.conkey)
  where con.contype = 'f'
    and con.conrelid = 'public.profiles'::regclass
    and con.confrelid = 'public.families'::regclass
    and a.attname = 'family_id' and con.confdeltype = 'n';
  if v_a = 0 then
    raise exception 'Preflight failed: profiles.family_id must reference families ON DELETE SET NULL. It does not in this database; fix the foreign key, then re-run.';
  end if;

  -- Invalid role / link_status values.
  select count(*) into v_a from public.profiles
  where role not in ('parent', 'coparent', 'child')
     or link_status not in ('active', 'pending');
  if v_a > 0 then
    raise exception 'Preflight failed: % profile(s) have an invalid role or link_status. Fix them to parent/coparent/child and active/pending, then re-run.', v_a;
  end if;
  if to_regclass('public.memberships') is not null then
    execute 'select count(*) from public.memberships
             where role not in (''parent'', ''coparent'', ''child'')
                or link_status not in (''active'', ''pending'')'
      into v_a;
    if v_a > 0 then
      raise exception 'Preflight failed: % membership(s) have an invalid role or link_status. Fix them, then re-run.', v_a;
    end if;
  end if;

  -- Orphan pocket/strike/progress rows.
  select
    (select count(*) from public.child_state cs
      where not exists (select 1 from public.profiles p where p.id = cs.child_id))
    + (select count(*) from public.daily_state ds
      where not exists (select 1 from public.profiles p where p.id = ds.child_id))
    + (select count(*) from public.task_progress tp
      where not exists (select 1 from public.profiles p where p.id = tp.child_id)
         or not exists (select 1 from public.tasks t where t.id = tp.task_id))
    into v_a;
  if v_a > 0 then
    raise exception 'Preflight failed: % orphan pocket/strike/progress row(s) point at a missing profile or task. Delete or repair them, then re-run.', v_a;
  end if;

  -- Dangling family references.
  select
    (select count(*) from public.profiles p
      where p.family_id is not null
        and not exists (select 1 from public.families f where f.id = p.family_id))
    + (select count(*) from public.tasks t
      where not exists (select 1 from public.families f where f.id = t.family_id))
    + (select count(*) from public.spend_items si
      where not exists (select 1 from public.families f where f.id = si.family_id))
    + (select count(*) from public.family_state fs
      where not exists (select 1 from public.families f where f.id = fs.family_id))
    + (select count(*) from public.spend_requests r
      where not exists (select 1 from public.families f where f.id = r.family_id))
    + (select count(*) from public.transactions tx
      where not exists (select 1 from public.families f where f.id = tx.family_id))
    into v_a;
  if v_a > 0 then
    raise exception 'Preflight failed: % row(s) reference a family that does not exist. Delete or repair them, then re-run.', v_a;
  end if;

  -- Existing data that would break the new checks.
  select count(*) into v_a from public.families
  where not (linking_code ~ '^[A-Z2-9]{6}$'
             or linking_code ~ '^[A-Z2-9]{8}$');
  select count(*) into v_b from public.profiles
  where display_name is not null and length(display_name) > 60;
  select count(*) into v_c from public.profiles
  where phone is not null and length(phone) > 30;
  if v_a + v_b + v_c > 0 then
    raise exception 'Preflight failed: existing data breaks the new limits — % linking code(s) not in the 6/8-char unambiguous format, % display name(s) over 60 chars, % phone(s) over 30 chars. Fix those rows, then re-run.', v_a, v_b, v_c;
  end if;

  -- Pocket/strike rows must be assignable to a household (first run).
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'child_state'
      and column_name = 'family_id'
  ) then
    if exists (
      select 1 from public.child_state cs
      join public.profiles p on p.id = cs.child_id
      where p.family_id is null
    ) or exists (
      select 1 from public.daily_state ds
      join public.profiles p on p.id = ds.child_id
      where p.family_id is null
    ) then
      raise exception 'Preflight failed: a child pocket/strike row belongs to a profile with no family, so it cannot be assigned to a household. Fix that profile first, then re-run this migration.';
    end if;
  end if;
end $$;

-- Savings columns (in case this runs on a pre-savings database).
alter table public.child_state
  add column if not exists savings int not null default 0 check (savings >= 0);
alter table public.child_state
  add column if not exists interest_through date;
alter table public.family_state
  add column if not exists vault_cap int not null default 1000 check (vault_cap > 0);

-- Family name (multi-family: switcher + kid pocket labels default to it).
alter table public.families
  add column if not exists name text;

-- 9 PM Payday + gifts (Dec 13): family-local clock, pending reserved
-- earnings, transaction kind. See repair-2026-12-13-payday-gifts.sql.
alter table public.families
  add column if not exists timezone text not null default 'America/Denver';
alter table public.daily_state
  add column if not exists pending int not null default 0,
  add column if not exists paid_out bool not null default false,
  add column if not exists paid_at timestamptz,
  add column if not exists forfeited_amount int not null default 0;
alter table public.transactions
  add column if not exists kind text;

-- Catalog ownership (co-parent permissions). created_by points at the
-- grown-up who made the task/treat; ON DELETE SET NULL so removing a
-- co-parent never cascade-deletes their tasks/treats — the row stays,
-- and a NULL creator counts as admin-owned from then on.
alter table public.tasks
  add column if not exists created_by uuid
    references public.profiles on delete set null;
alter table public.spend_items
  add column if not exists created_by uuid
    references public.profiles on delete set null;

-- ----------------------------------------------------------------------------
-- Memberships: the authoritative person x family x role table.
-- Backfilled from the legacy profile columns; created_at carries over so
-- "primary membership" (earliest) matches the family people already have.
-- ----------------------------------------------------------------------------
create table if not exists public.memberships (
  id           uuid primary key default gen_random_uuid(),
  family_id    uuid not null references public.families on delete cascade,
  user_id      uuid not null references public.profiles on delete cascade,
  role         text not null check (role in ('parent', 'coparent', 'child')),
  link_status  text not null default 'pending'
                 check (link_status in ('active', 'pending')),
  pocket_label text check (pocket_label is null or length(pocket_label) <= 40),
  created_at   timestamptz not null default now(),
  unique (family_id, user_id)
);
alter table public.memberships enable row level security;

insert into public.memberships (family_id, user_id, role, link_status, created_at)
  select family_id, id, role, link_status, created_at
  from public.profiles
  where family_id is not null
  on conflict (family_id, user_id) do nothing;

-- Normalize family composition so every family has at most one admin
-- and, where possible, exactly one (see header). NOTICEs report every
-- change; on a healthy database this block does nothing.
do $$
declare
  r record;
  v_n int;
  v_has_data boolean;
begin
  update public.memberships set role = 'coparent'
  where role = 'parent' and link_status = 'pending';
  get diagnostics v_n = row_count;
  if v_n > 0 then
    raise notice 'Normalized: demoted % pending parent(s) to pending co-parent.', v_n;
  end if;

  with ranked as (
    select id, row_number() over (
             partition by family_id order by created_at, id) as rn
    from public.memberships
    where role = 'parent' and link_status = 'active'
  )
  update public.memberships m set role = 'coparent'
  from ranked where ranked.id = m.id and ranked.rn > 1;
  get diagnostics v_n = row_count;
  if v_n > 0 then
    raise notice 'Normalized: % extra active parent(s) demoted to co-parent (earliest-created stays admin).', v_n;
  end if;

  with need as (
    select f.id from public.families f
    where exists (select 1 from public.memberships m where m.family_id = f.id)
      and not exists (select 1 from public.memberships m
                      where m.family_id = f.id and m.role = 'parent'
                        and m.link_status = 'active')
  ),
  cand as (
    select distinct on (m.family_id) m.id
    from public.memberships m
    join need on need.id = m.family_id
    where m.role = 'coparent' and m.link_status = 'active'
    order by m.family_id, m.created_at, m.id
  )
  update public.memberships set role = 'parent'
  where id in (select id from cand);
  get diagnostics v_n = row_count;
  if v_n > 0 then
    raise notice 'Normalized: promoted % earliest active co-parent(s) to admin in families that had none.', v_n;
  end if;

  -- Keep the legacy profile mirror in step with any change above.
  update public.profiles p
    set role = m.role, link_status = m.link_status
  from public.memberships m
  where m.user_id = p.id and m.family_id = p.family_id
    and (p.role <> m.role or p.link_status <> m.link_status);

  for r in
    select f.id, f.name from public.families f
    where exists (select 1 from public.memberships m where m.family_id = f.id)
      and not exists (select 1 from public.memberships m
                      where m.family_id = f.id and m.role = 'parent'
                        and m.link_status = 'active')
  loop
    raise notice 'Family % (%) has members but no active grown-up admin (only children/pending). Left as-is; a grown-up must join and be confirmed, or the family stays read-only for its kids.', r.id, coalesce(r.name, 'unnamed');
  end loop;

  for r in
    select f.id, f.name from public.families f
    where not exists (select 1 from public.memberships m where m.family_id = f.id)
  loop
    v_has_data := exists (select 1 from public.transactions tx where tx.family_id = r.id)
               or exists (select 1 from public.spend_requests sr where sr.family_id = r.id);
    if not v_has_data and exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = 'child_state'
        and column_name = 'family_id'
    ) then
      execute 'select exists (select 1 from public.child_state where family_id = $1)'
        into v_has_data using r.id;
    end if;
    if v_has_data then
      raise notice 'Memberless family % (%) still holds history/pockets; kept. Delete it manually if it is truly abandoned.', r.id, coalesce(r.name, 'unnamed');
    else
      delete from public.families where id = r.id;
      raise notice 'Deleted memberless family % (%) with no history (orphan shell; its catalog/vault rows cascaded).', r.id, coalesce(r.name, 'unnamed');
    end if;
  end loop;
end $$;

-- Backfill family names from the admin's display name ("Cesar's family").
update public.families f
  set name = coalesce(
    (select left(nullif(trim(p.display_name), ''), 71) || '''s family'
     from public.memberships m
     join public.profiles p on p.id = m.user_id
     where m.family_id = f.id and m.role = 'parent' and m.link_status = 'active'
     order by m.created_at, m.id
     limit 1),
    'My family')
  where f.name is null;

-- Existing catalog rows (seeded lists, anything pre-migration) belong to
-- the family admin, so they are admin-owned under co-parent permissions.
update public.tasks t
  set created_by = (
    select m.user_id from public.memberships m
    where m.family_id = t.family_id and m.role = 'parent' and m.link_status = 'active'
    order by m.created_at, m.id limit 1)
  where t.created_by is null;
update public.spend_items s
  set created_by = (
    select m.user_id from public.memberships m
    where m.family_id = s.family_id and m.role = 'parent' and m.link_status = 'active'
    order by m.created_at, m.id limit 1)
  where s.created_by is null;

-- ----------------------------------------------------------------------------
-- Per-family pockets: child_state / daily_state / task_progress gain
-- family_id (backfilled from the child's profile / the task's family),
-- then their primary keys become family-scoped. Rows are preserved
-- exactly; only the key widens.
-- ----------------------------------------------------------------------------
alter table public.child_state  add column if not exists family_id uuid;
alter table public.daily_state  add column if not exists family_id uuid;
alter table public.task_progress add column if not exists family_id uuid;

update public.child_state cs
  set family_id = p.family_id
  from public.profiles p
  where p.id = cs.child_id and cs.family_id is null;
update public.daily_state ds
  set family_id = p.family_id
  from public.profiles p
  where p.id = ds.child_id and ds.family_id is null;
update public.task_progress tp
  set family_id = t.family_id
  from public.tasks t
  where t.id = tp.task_id and tp.family_id is null;

alter table public.child_state   alter column family_id set not null;
alter table public.daily_state   alter column family_id set not null;
alter table public.task_progress alter column family_id set not null;

do $$
declare
  r record;
begin
  for r in
    select * from (values
      ('child_state',   'child_state_family_id_fkey'),
      ('daily_state',   'daily_state_family_id_fkey'),
      ('task_progress', 'task_progress_family_id_fkey')
    ) as t(tbl, con)
  loop
    if not exists (
      select 1 from pg_constraint
      where conname = r.con and conrelid = ('public.' || r.tbl)::regclass
    ) then
      execute format(
        'alter table public.%I add constraint %I '
        'foreign key (family_id) references public.families on delete cascade',
        r.tbl, r.con);
    end if;
  end loop;
end $$;

do $$
declare
  r record;
  v_pk text;
  v_cols text[];
begin
  for r in
    select * from (values
      ('child_state',   array['family_id', 'child_id']),
      ('daily_state',   array['family_id', 'child_id', 'day']),
      ('task_progress', array['family_id', 'child_id', 'task_id', 'day'])
    ) as t(tbl, cols)
  loop
    v_pk := null;
    v_cols := null;
    select c.conname, array_agg(a.attname::text order by k.ord)
      into v_pk, v_cols
    from pg_constraint c
    join lateral unnest(c.conkey) with ordinality as k(attnum, ord) on true
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
    where c.conrelid = ('public.' || r.tbl)::regclass and c.contype = 'p'
    group by c.conname;
    if v_cols is distinct from r.cols then
      if v_pk is not null then
        execute format('alter table public.%I drop constraint %I', r.tbl, v_pk);
      end if;
      execute format('alter table public.%I add primary key (%s)',
                     r.tbl, array_to_string(r.cols, ', '));
    end if;
  end loop;
end $$;

-- Backfill any state rows a pre-migration partial failure may have
-- missed, and repair vaults whose total (vault + Bucks already out in
-- pockets) exceeds the cap by raising the cap to that total — balances
-- themselves are never touched. A missing family_state row is rebuilt
-- so the family total stays 1000 where possible.
insert into public.child_state (family_id, child_id, balance)
  select m.family_id, m.user_id, 0
  from public.memberships m
  where m.role = 'child' and m.link_status = 'active'
  on conflict (family_id, child_id) do nothing;
insert into public.family_state (family_id, vault, vault_cap)
  select f.id,
         greatest(0, 1000 - coalesce(o.outstanding, 0)),
         greatest(1000, coalesce(o.outstanding, 0))
  from public.families f
  left join (
    select family_id, sum(balance + savings) as outstanding
    from public.child_state group by family_id
  ) o on o.family_id = f.id
  on conflict (family_id) do nothing;
with outstanding as (
  select family_id, sum(balance + savings) as amt
  from public.child_state group by family_id
)
update public.family_state fs
  set vault_cap = fs.vault + coalesce(o.amt, 0)
  from public.families f
  left join outstanding o on o.family_id = f.id
  where f.id = fs.family_id
    and fs.vault + coalesce(o.amt, 0) > fs.vault_cap;

-- Join-attempt throttling (only the security-definer join RPCs touch it).
create table if not exists public.join_attempts (
  user_id      uuid primary key references auth.users on delete cascade,
  attempts     int not null default 0,
  window_start timestamptz not null default now(),
  locked_until timestamptz
);
alter table public.join_attempts enable row level security;
-- No policies on purpose: authenticated/anon get nothing; RPC owner only.

-- ==== SHARED-FINAL-STATE-BEGIN ====
-- Everything below this marker is mirrored verbatim in schema.sql (the
-- fresh-install file), which supplies the final tables directly instead
-- of the backfills above. Keep the two in sync by regenerating schema.sql
-- from this section, not by hand-editing both.

-- ----------------------------------------------------------------------------
-- Drop pre-multi-family function signatures. Adding p_family_id creates a
-- new overload; the old one must not stay callable beside it. (On the
-- live Dec 9 database these never existed — the drops are for re-runs and
-- for any database that took an intermediate build.)
-- ----------------------------------------------------------------------------
drop function if exists public.dada_require_parent();
drop function if exists public.dada_require_admin();
drop function if exists public.dada_create_family(text, text);
drop function if exists public.dada_confirm_member(uuid);
drop function if exists public.dada_decline_member(uuid);
drop function if exists public.dada_confirm_child(uuid);
drop function if exists public.dada_decline_child(uuid);
drop function if exists public.dada_rotate_linking_code();
drop function if exists public.dada_delete_child_account(uuid);
drop function if exists public.dada_remove_coparent(uuid);
drop function if exists public.dada_apply_interest(uuid, date);
drop function if exists public.dada_move_savings(uuid, int, text);
drop function if exists public.dada_earn(uuid, uuid, date);
drop function if exists public.dada_unearn(uuid, uuid, date);
drop function if exists public.dada_add_strike(uuid, date);
drop function if exists public.dada_reset_strikes(uuid, date);
drop function if exists public.dada_create_spend_request(jsonb);
drop function if exists public.dada_approve_request(uuid);
drop function if exists public.dada_deny_request(uuid);
drop function if exists public.dada_add_task(text, text, int, int);
drop function if exists public.dada_update_task(uuid, text, text, int, int);
drop function if exists public.dada_delete_task(uuid);
drop function if exists public.dada_add_spend_item(text, text, int, text, int);
drop function if exists public.dada_update_spend_item(uuid, text, text, int, text, int, boolean);
drop function if exists public.dada_delete_spend_item(uuid);
drop function if exists public.dada_set_vault_cap(int);
drop function if exists public.dada_reset_economy();

-- ----------------------------------------------------------------------------
-- Internal helpers (not callable by clients; see revokes at the end)
-- ----------------------------------------------------------------------------

-- Unambiguous alphabet (no 0/O, 1/I/L). Rejection-sampled random bytes.
create or replace function public.dada_new_linking_code(p_len int)
returns text
language plpgsql
volatile
security definer
set search_path = public, extensions  -- pgcrypto may live in extensions on Supabase
as $$
declare
  alphabet constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  code text := '';
  b int;
begin
  while length(code) < p_len loop
    b := get_byte(gen_random_bytes(1), 0);
    if b < 248 then  -- 248 = 31 * 8, avoids modulo bias (31-char alphabet)
      code := code || substr(alphabet, 1 + (b % 31), 1);
    end if;
  end loop;
  return code;
end;
$$;

create or replace function public.dada_unique_linking_code(p_len int)
returns text
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  code text;
begin
  loop
    code := public.dada_new_linking_code(p_len);
    exit when not exists (select 1 from public.families where linking_code = code);
  end loop;
  return code;
end;
$$;

-- Serialize all mutations within one family (deadlock/race guard).
-- Taken first in every family-scoped RPC; released at transaction end.
create or replace function public.dada_family_lock(p_family_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  if p_family_id is not null then
    perform pg_advisory_xact_lock(hashtextextended(p_family_id::text, 0));
  end if;
end;
$$;

-- The caller's profile row, or raise. p_active_only also requires at
-- least one ACTIVE membership (pending members get nothing but their
-- own profile/membership).
create or replace function public.dada_my_profile(p_active_only boolean)
returns public.profiles
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  prof public.profiles;
begin
  if auth.uid() is null then
    raise exception 'You are signed out.';
  end if;
  select * into prof from public.profiles where id = auth.uid();
  if not found then
    raise exception 'Finish setting up your account first.';
  end if;
  if p_active_only and not exists (
    select 1 from public.memberships
    where user_id = prof.id and link_status = 'active'
  ) then
    raise exception 'This account still needs to be confirmed by the family.';
  end if;
  return prof;
end;
$$;

-- THE membership gate every family-scoped RPC goes through.
--   p_family_id given: the caller must hold an ACTIVE membership in that
--     family with one of p_roles, or this raises.
--   p_family_id null: resolves the caller's PRIMARY membership — the
--     earliest-created active membership with one of p_roles (the
--     single-family back-compat path for older clients).
-- Takes the family lock before re-reading the membership, so a removal
-- racing this call cannot leave the caller acting on a family they just
-- left (removal takes the same lock).
create or replace function public.dada_resolve_membership(
  p_family_id uuid, p_roles text[])
returns public.memberships
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_family_id uuid;
  m public.memberships;
  i int;
begin
  if v_uid is null then
    raise exception 'You are signed out.';
  end if;
  if not exists (select 1 from public.profiles where id = v_uid) then
    raise exception 'Finish setting up your account first.';
  end if;

  if p_family_id is not null then
    perform public.dada_family_lock(p_family_id);
    select * into m from public.memberships
    where user_id = v_uid and family_id = p_family_id;
    if not found then
      raise exception 'You are not a member of that family.';
    end if;
    if m.link_status <> 'active' then
      raise exception 'This account still needs to be confirmed by the family.';
    end if;
    if not (m.role = any (p_roles)) then
      if p_roles = array['parent'] then
        raise exception 'Only the family admin can do that.';
      elsif p_roles = array['child'] then
        raise exception 'Only a child can do that.';
      else
        raise exception 'Only a grown-up can do that.';
      end if;
    end if;
    return m;
  end if;

  -- Null family: pick the primary, lock it, then re-pick under the lock.
  -- If the primary shifted (a membership change raced us), lock the new
  -- family and re-verify; never act on a family we have not locked and
  -- re-checked membership in.
  for i in 1..10 loop
    select family_id into v_family_id
    from public.memberships
    where user_id = v_uid and link_status = 'active'
      and role = any (p_roles)
    order by created_at, id
    limit 1;
    exit when v_family_id is null;
    perform public.dada_family_lock(v_family_id);
    select * into m
    from public.memberships
    where user_id = v_uid and link_status = 'active'
      and role = any (p_roles)
    order by created_at, id
    limit 1;
    if found and m.family_id = v_family_id then
      return m;
    end if;
  end loop;
  -- Primary kept shifting: lock wherever it landed and verify the
  -- membership row itself under that lock before returning it.
  select * into m
  from public.memberships
  where user_id = v_uid and link_status = 'active'
    and role = any (p_roles)
  order by created_at, id
  limit 1;
  if found then
    v_family_id := m.family_id;
    perform public.dada_family_lock(v_family_id);
    select * into m from public.memberships
    where user_id = v_uid and family_id = v_family_id
      and link_status = 'active' and role = any (p_roles);
    if found then
      return m;
    end if;
  end if;
  if exists (
    select 1 from public.memberships
    where user_id = v_uid and link_status = 'pending'
      and role = any (p_roles)
  ) then
    raise exception 'This account still needs to be confirmed by the family.';
  end if;
  if p_roles = array['parent'] then
    raise exception 'Only the family admin can do that.';
  elsif p_roles = array['child'] then
    raise exception 'Only a child can do that.';
  else
    raise exception 'Only a grown-up can do that.';
  end if;
end;
$$;

-- The child must be an ACTIVE child member of the given family.
-- Returns the child's profile (identity) for convenience.
create or replace function public.dada_require_family_child(
  p_family_id uuid, p_child_id uuid)
returns public.profiles
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  child public.profiles;
begin
  select p.* into child
  from public.profiles p
  join public.memberships m on m.user_id = p.id
  where p.id = p_child_id and m.family_id = p_family_id
    and m.role = 'child' and m.link_status = 'active';
  if not found then
    raise exception 'That child is not linked to your family.';
  end if;
  return child;
end;
$$;

-- Keep the legacy profile columns mirrored to the person's primary
-- membership (the membership matching the current legacy family if it
-- still exists, else the earliest remaining one). Memberships stay
-- authoritative; this is only so older clients keep reading sane values.
create or replace function public.dada_sync_legacy_mirror(p_user_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  m public.memberships;
begin
  select * into prof from public.profiles where id = p_user_id;
  if not found then
    return;
  end if;
  -- Keep the current mirror while it is still an active membership;
  -- otherwise prefer the earliest ACTIVE membership, else earliest
  -- pending (a waiting screen should point at a real family if the
  -- person is active anywhere).
  select * into m from public.memberships
  where user_id = p_user_id and family_id = prof.family_id
    and link_status = 'active';
  if not found then
    select * into m from public.memberships
    where user_id = p_user_id and link_status = 'active'
    order by created_at, id
    limit 1;
  end if;
  if not found then
    select * into m from public.memberships
    where user_id = p_user_id
    order by created_at, id
    limit 1;
  end if;
  if found then
    update public.profiles
      set family_id = m.family_id, role = m.role, link_status = m.link_status
      where id = p_user_id
        and (family_id is distinct from m.family_id
             or role is distinct from m.role
             or link_status is distinct from m.link_status);
  else
    update public.profiles set family_id = null
      where id = p_user_id and family_id is not null;
  end if;
end;
$$;

create or replace function public.dada_default_family_name(p_display_name text)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    left(nullif(trim(coalesce(p_display_name, '')), ''), 71) || '''s family',
    'My family');
$$;

-- Seed a brand-new family: full vault + the starter tasks/treats, owned
-- by the founding admin (co-parent permissions).
create or replace function public.dada_seed_family(
  p_family_id uuid, p_creator uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  insert into public.family_state (family_id, vault, vault_cap)
  values (p_family_id, 1000, 1000)
  on conflict (family_id) do nothing;

  insert into public.tasks
    (family_id, name, icon, payout, daily_max, sort, created_by) values
    (p_family_id, 'Clean up after yourself', '🧸', 2, 5, 0, p_creator),
    (p_family_id, 'Make bed', '🛏️', 3, 1, 1, p_creator),
    (p_family_id, 'Workbook page', '📚', 5, 7, 2, p_creator),
    (p_family_id, 'Read a page', '📖', 3, 7, 3, p_creator),
    (p_family_id, 'Help with laundry', '🧺', 3, 3, 4, p_creator),
    (p_family_id, 'Pooper scoop', '💩', 10, 1, 5, p_creator),
    (p_family_id, 'Wash dishes', '🍽️', 2, 3, 6, p_creator),
    (p_family_id, 'Wipe table', '🧽', 2, 5, 7, p_creator),
    (p_family_id, 'Wash hands', '🧼', 1, 10, 8, p_creator),
    (p_family_id, 'Brush teeth AM', '☀️', 5, 1, 9, p_creator),
    (p_family_id, 'Brush teeth PM', '🌙', 5, 1, 10, p_creator);

  insert into public.spend_items
    (family_id, name, icon, price, unit_label, max_qty, created_by) values
    (p_family_id, 'Watch a movie', '🎬', 40, 'each', null, p_creator),
    (p_family_id, 'Watch TV episode', '📺', 20, 'each', null, p_creator),
    (p_family_id, 'iPad time', '📱', 1, 'per minute', 30, p_creator),
    (p_family_id, 'Junk food', '🍟', 5, 'per serving', null, p_creator),
    (p_family_id, 'Games', '🎮', 20, 'per 30 minutes', null, p_creator);
end;
$$;

-- Join throttling, shared by the sign-up join and the additional-family
-- join. begin() returns a refusal reason or null; the row lock it takes
-- is held to transaction end. Wrong codes must RETURN (not raise) in the
-- callers so the fail() counter commits.
create or replace function public.dada_join_throttle_begin()
returns text
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  att public.join_attempts;
begin
  insert into public.join_attempts (user_id) values (auth.uid())
    on conflict (user_id) do nothing;
  select * into att from public.join_attempts
    where user_id = auth.uid() for update;
  if att.locked_until is not null and att.locked_until > now() then
    return 'Too many tries with that code — wait a while and try again, or ask a grown-up to check the code.';
  end if;
  if att.window_start < now() - interval '1 hour' then
    update public.join_attempts
      set attempts = 0, window_start = now(), locked_until = null
      where user_id = auth.uid();
  end if;
  return null;
end;
$$;

create or replace function public.dada_join_throttle_fail()
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  update public.join_attempts
    set attempts = attempts + 1,
        locked_until = case when attempts + 1 >= 10
                            then now() + interval '1 hour' else null end
    where user_id = auth.uid();
end;
$$;

create or replace function public.dada_join_throttle_clear()
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  delete from public.join_attempts where user_id = auth.uid();
end;
$$;

-- Client passes its local calendar day (family timezone). Allow a small
-- window around the server date; refuse wild back/forward dating.
create or replace function public.dada_check_day(p_day date)
returns date
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if p_day is null or p_day < current_date - 2 or p_day > current_date + 2 then
    raise exception 'That date looks off — check the device clock and try again.';
  end if;
  return p_day;
end;
$$;

-- Policy helpers (granted to authenticated below; RLS needs EXECUTE).
-- Security definer so policies can read memberships without recursing
-- into memberships' own RLS.
create or replace function public.dada_is_member(
  p_family_id uuid, p_roles text[], p_active_only boolean)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.memberships
    where user_id = auth.uid() and family_id = p_family_id
      and role = any (p_roles)
      and (not p_active_only or link_status = 'active')
  );
$$;

-- The caller's ACTIVE role in a family, or null (not a member / pending).
create or replace function public.dada_my_role(p_family_id uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select role from public.memberships
  where user_id = auth.uid() and family_id = p_family_id
    and link_status = 'active';
$$;

-- True when the caller is an active grown-up in some family the given
-- person belongs to (any status — grown-ups see pending link requests).
create or replace function public.dada_can_see_profile(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.memberships m
    join public.memberships mine on mine.family_id = m.family_id
    where m.user_id = p_user_id
      and mine.user_id = auth.uid()
      and mine.link_status = 'active'
      and mine.role in ('parent', 'coparent')
  );
$$;

-- Legacy single-family helpers, redefined over memberships: "my family"
-- is the primary (earliest-created) active membership's family.
create or replace function public.dada_my_family_id()
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select family_id from public.memberships
  where user_id = auth.uid() and link_status = 'active'
  order by created_at, id
  limit 1;
$$;

create or replace function public.dada_is_parent()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.memberships
    where user_id = auth.uid() and link_status = 'active'
      and role in ('parent', 'coparent')
  );
$$;

create or replace function public.dada_is_active_member()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.memberships
    where user_id = auth.uid() and link_status = 'active'
  );
$$;

-- True when p_child is an active child in a family where the caller is
-- an active grown-up.
create or replace function public.dada_child_in_my_family(p_child uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.memberships c
    join public.memberships mine on mine.family_id = c.family_id
    where c.user_id = p_child and c.role = 'child'
      and c.link_status = 'active'
      and mine.user_id = auth.uid() and mine.link_status = 'active'
      and mine.role in ('parent', 'coparent')
  );
$$;

create or replace function public.current_family_id()
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select public.dada_my_family_id();
$$;

create or replace function public.is_family_child(p_child uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.dada_child_in_my_family(p_child);
$$;

-- Legacy code helpers: new codes are 8 chars. EXECUTE is revoked from
-- clients at the end of this file (the join/create RPCs replace them);
-- family_id_for_code as a client-callable oracle would bypass throttling.
create or replace function public.generate_linking_code()
returns text
language sql
volatile
security definer
set search_path = public, extensions
as $$
  select public.dada_unique_linking_code(8);
$$;

create or replace function public.family_id_for_code(p_code text)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select id from public.families where linking_code = upper(trim(p_code));
$$;

-- ----------------------------------------------------------------------------
-- Account RPCs
-- ----------------------------------------------------------------------------

-- Create a family + founding parent (admin) + seed lists, atomically.
-- Sign-up path: the caller must not have a profile yet. p_name is the
-- family name; null/blank defaults to "<display name>'s family".
create or replace function public.dada_create_family(
  p_display_name text, p_phone text, p_name text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_code text;
  v_family_id uuid;
  v_name text := nullif(trim(coalesce(p_display_name, '')), '');
  v_family_name text := nullif(trim(coalesce(p_name, '')), '');
  v_email text;
begin
  if v_uid is null then
    raise exception 'You are signed out.';
  end if;
  if exists (select 1 from public.profiles where id = v_uid) then
    raise exception 'This account already belongs to a family.';
  end if;
  if v_name is null then
    select email into v_email from auth.users where id = v_uid;
    v_name := initcap(replace(replace(replace(
      split_part(coalesce(v_email, 'grown-up'), '@', 1), '.', ' '), '_', ' '), '-', ' '));
    if trim(v_name) = '' then v_name := 'Grown-up'; end if;
  end if;
  v_family_name := left(coalesce(v_family_name,
    public.dada_default_family_name(v_name)), 80);

  v_code := public.dada_unique_linking_code(8);
  insert into public.families (linking_code, name) values (v_code, v_family_name)
    returning id into v_family_id;

  insert into public.profiles (id, family_id, role, display_name, phone, link_status)
  values (v_uid, v_family_id, 'parent', left(v_name, 60),
          nullif(left(trim(coalesce(p_phone, '')), 30), ''), 'active');
  insert into public.memberships (family_id, user_id, role, link_status)
  values (v_family_id, v_uid, 'parent', 'active');

  perform public.dada_seed_family(v_family_id, v_uid);

  return jsonb_build_object('ok', true, 'code', v_code,
    'family_id', v_family_id, 'name', v_family_name);
end;
$$;

-- Join a family by linking code (sign-up path: no profile yet). BOTH
-- children and co-parents land pending: children need any grown-up's
-- yes, co-parents the admin's. Wrong codes RETURN {ok:false} instead of
-- raising, so the throttle counter commits.
create or replace function public.dada_join_family(
  p_code text, p_role text, p_display_name text, p_avatar text, p_phone text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_family_id uuid;
  v_name text := nullif(trim(coalesce(p_display_name, '')), '');
  v_avatar text := nullif(trim(coalesce(p_avatar, '')), '');
  v_reason text;
  v_email text;
begin
  if v_uid is null then
    raise exception 'You are signed out.';
  end if;
  if p_role not in ('coparent', 'child') then
    raise exception 'That account type cannot join with a linking code.';
  end if;
  if exists (select 1 from public.profiles where id = v_uid) then
    raise exception 'This account already belongs to a family.';
  end if;
  if v_avatar is not null and v_avatar not in
    ('👸','🦸','🦄','🐶','🐱','🦊','🐼','🐯','🦁','🐸','🚀','🌟','🧒','👧','👦','🎨') then
    v_avatar := null;
  end if;
  if p_role = 'child' then
    if v_name is null then
      raise exception 'Tell us your name first!';
    end if;
    if v_avatar is null then
      v_avatar := '👸';
    end if;
  end if;

  v_reason := public.dada_join_throttle_begin();
  if v_reason is not null then
    return jsonb_build_object('ok', false, 'reason', v_reason);
  end if;

  select id into v_family_id from public.families
    where linking_code = upper(trim(coalesce(p_code, '')));
  if v_family_id is null then
    perform public.dada_join_throttle_fail();
    return jsonb_build_object('ok', false,
      'reason', 'That linking code doesn’t look right — check it and try again.');
  end if;

  if v_name is null then
    select email into v_email from auth.users where id = v_uid;
    v_name := initcap(replace(replace(replace(
      split_part(coalesce(v_email, 'grown-up'), '@', 1), '.', ' '), '_', ' '), '-', ' '));
    if trim(v_name) = '' then v_name := 'Grown-up'; end if;
  end if;

  perform public.dada_family_lock(v_family_id);
  -- The code may have been rotated between lookup and lock; re-check it
  -- now that rotation (same lock) cannot interleave.
  if not exists (
    select 1 from public.families
    where id = v_family_id
      and linking_code = upper(trim(coalesce(p_code, '')))
  ) then
    perform public.dada_join_throttle_fail();
    return jsonb_build_object('ok', false,
      'reason', 'That linking code doesn’t look right — check it and try again.');
  end if;
  insert into public.profiles (id, family_id, role, display_name, avatar, phone, link_status)
  values (v_uid, v_family_id, p_role, left(v_name, 60), v_avatar,
          nullif(left(trim(coalesce(p_phone, '')), 30), ''), 'pending');
  insert into public.memberships (family_id, user_id, role, link_status)
  values (v_family_id, v_uid, p_role, 'pending');

  perform public.dada_join_throttle_clear();
  return jsonb_build_object('ok', true, 'family_id', v_family_id,
    'link_status', 'pending');
end;
$$;

-- Create ANOTHER family as its admin (e.g. a co-parent here who runs her
-- own household there). Requires a profile; refused when every
-- membership the caller holds is as a child — a child account does not
-- found families. A pending co-parent qualifies (founding your own
-- family touches nobody else's). Seeds like sign-up create.
create or replace function public.dada_create_additional_family(
  p_name text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  v_code text;
  v_family_id uuid;
  v_family_name text := nullif(trim(coalesce(p_name, '')), '');
begin
  prof := public.dada_my_profile(false);
  if exists (select 1 from public.memberships where user_id = prof.id)
     and not exists (
       select 1 from public.memberships
       where user_id = prof.id and role in ('parent', 'coparent')) then
    raise exception 'Only a grown-up can create a family.';
  end if;
  v_family_name := left(coalesce(v_family_name,
    public.dada_default_family_name(prof.display_name)), 80);

  v_code := public.dada_unique_linking_code(8);
  insert into public.families (linking_code, name) values (v_code, v_family_name)
    returning id into v_family_id;
  insert into public.memberships (family_id, user_id, role, link_status)
  values (v_family_id, prof.id, 'parent', 'active');
  perform public.dada_seed_family(v_family_id, prof.id);
  perform public.dada_sync_legacy_mirror(prof.id);

  return jsonb_build_object('ok', true, 'family_id', v_family_id,
    'linking_code', v_code, 'name', v_family_name);
end;
$$;

-- Join ANOTHER family by linking code while signed in with a profile.
-- Lands pending (children: any grown-up confirms; co-parents: the admin).
-- The family name is NOT returned pre-approval. Duplicate memberships
-- (active or already waiting) are refused.
create or replace function public.dada_join_additional_family(
  p_code text, p_role text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  v_family_id uuid;
  v_reason text;
  existing public.memberships;
begin
  prof := public.dada_my_profile(false);
  if p_role not in ('coparent', 'child') then
    raise exception 'That account type cannot join with a linking code.';
  end if;

  v_reason := public.dada_join_throttle_begin();
  if v_reason is not null then
    return jsonb_build_object('ok', false, 'reason', v_reason);
  end if;

  select id into v_family_id from public.families
    where linking_code = upper(trim(coalesce(p_code, '')));
  if v_family_id is null then
    perform public.dada_join_throttle_fail();
    return jsonb_build_object('ok', false,
      'reason', 'That linking code doesn’t look right — check it and try again.');
  end if;

  perform public.dada_family_lock(v_family_id);
  -- The code may have been rotated between lookup and lock; re-check it
  -- now that rotation (same lock) cannot interleave.
  if not exists (
    select 1 from public.families
    where id = v_family_id
      and linking_code = upper(trim(coalesce(p_code, '')))
  ) then
    perform public.dada_join_throttle_fail();
    return jsonb_build_object('ok', false,
      'reason', 'That linking code doesn’t look right — check it and try again.');
  end if;
  select * into existing from public.memberships
  where family_id = v_family_id and user_id = prof.id;
  if found then
    if existing.link_status = 'pending' then
      raise exception 'You are already waiting for that family to confirm you.';
    end if;
    raise exception 'You already belong to that family.';
  end if;

  insert into public.memberships (family_id, user_id, role, link_status)
  values (v_family_id, prof.id, p_role, 'pending');
  perform public.dada_sync_legacy_mirror(prof.id);
  perform public.dada_join_throttle_clear();
  return jsonb_build_object('ok', true, 'family_id', v_family_id,
    'role', p_role, 'link_status', 'pending');
end;
$$;

-- The client's "my families" list, oldest membership first (the first
-- active one is the primary). Name only once active; linking code only
-- for active grown-ups — so a child can label pockets by family name
-- without ever seeing a code, and a pending member learns neither.
-- Signed out / no profile: empty array.
create or replace function public.dada_my_memberships()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(
    jsonb_build_object(
      'family_id', m.family_id,
      'name', case when m.link_status = 'active' then f.name end,
      'role', m.role,
      'link_status', m.link_status,
      'pocket_label', m.pocket_label,
      'linking_code', case
        when m.link_status = 'active' and m.role in ('parent', 'coparent')
        then f.linking_code end
    ) order by m.created_at, m.id), '[]'::jsonb)
  from public.memberships m
  join public.families f on f.id = m.family_id
  where m.user_id = auth.uid();
$$;

-- Rename a family (admin only). Null family = primary admin family.
create or replace function public.dada_rename_family(
  p_family_id uuid, p_name text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  v_name text := nullif(trim(coalesce(p_name, '')), '');
begin
  me := public.dada_resolve_membership(p_family_id, array['parent']);
  if v_name is null or length(v_name) > 80 then
    raise exception 'Give the family a name (up to 80 characters).';
  end if;
  update public.families set name = v_name where id = me.family_id;
  return jsonb_build_object('ok', true, 'family_id', me.family_id,
    'name', v_name);
end;
$$;

-- A child labels their own pocket in one family ("Dad's house").
-- Empty/blank clears back to the family name.
create or replace function public.dada_set_pocket_label(
  p_family_id uuid, p_label text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  v_label text := nullif(trim(coalesce(p_label, '')), '');
begin
  me := public.dada_resolve_membership(p_family_id, array['child']);
  if v_label is not null and length(v_label) > 40 then
    raise exception 'That label is a bit long — 40 characters max.';
  end if;
  update public.memberships set pocket_label = v_label where id = me.id;
  return jsonb_build_object('ok', true, 'family_id', me.family_id,
    'pocket_label', v_label);
end;
$$;

-- Confirm a pending member. Children: any active grown-up of that family
-- may approve. Co-parents: ONLY that family's admin, so a leaked
-- linking code can never quietly add another grown-up.
create or replace function public.dada_confirm_member(
  p_member_id uuid, p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  target public.memberships;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  select * into target from public.memberships
    where user_id = p_member_id and family_id = me.family_id
      and role in ('child', 'coparent') and link_status = 'pending'
    for update;
  if not found then
    raise exception 'That link request is no longer waiting.';
  end if;
  if target.role = 'coparent' and me.role <> 'parent' then
    raise exception 'Only the family admin can approve a co-parent.';
  end if;
  update public.memberships set link_status = 'active' where id = target.id;
  if target.role = 'child' then
    insert into public.child_state (family_id, child_id, balance)
    values (me.family_id, p_member_id, 0)
    on conflict (family_id, child_id) do nothing;
  end if;
  perform public.dada_sync_legacy_mirror(p_member_id);
  return jsonb_build_object('ok', true, 'role', target.role,
    'family_id', me.family_id);
end;
$$;

-- Decline a pending member: the membership goes. If it was their only
-- one, the profile goes too (the auth account remains and would need
-- the linking code again to re-apply, plus another yes); their other
-- families, if any, are untouched.
create or replace function public.dada_decline_member(
  p_member_id uuid, p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  target public.memberships;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  select * into target from public.memberships
    where user_id = p_member_id and family_id = me.family_id
      and role in ('child', 'coparent') and link_status = 'pending'
    for update;
  if not found then
    raise exception 'That link request is no longer waiting.';
  end if;
  if target.role = 'coparent' and me.role <> 'parent' then
    raise exception 'Only the family admin can decline a co-parent.';
  end if;
  if target.role = 'child' then
    -- Same pocket cleanup as removal (Bucks back to the vault), minus
    -- any account deletion: a declined child may re-apply.
    perform public.dada_cleanup_child_pocket(me.family_id, p_member_id);
  end if;
  delete from public.memberships where id = target.id;
  if not exists (
    select 1 from public.memberships where user_id = p_member_id
  ) then
    delete from public.profiles where id = p_member_id;
  else
    perform public.dada_sync_legacy_mirror(p_member_id);
  end if;
  return jsonb_build_object('ok', true, 'role', target.role,
    'family_id', me.family_id);
end;
$$;

-- Back-compat child-only wrappers (older client builds).
create or replace function public.dada_confirm_child(
  p_child_id uuid, p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  -- Resolve the caller first: a non-grown-up learns nothing about
  -- whether that child/link request exists.
  perform public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  if not exists (
    select 1 from public.memberships
    where user_id = p_child_id and role = 'child'
      and (p_family_id is null or family_id = p_family_id)
  ) then
    raise exception 'That link request is no longer waiting.';
  end if;
  return public.dada_confirm_member(p_child_id, p_family_id);
end;
$$;

create or replace function public.dada_decline_child(
  p_child_id uuid, p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  -- Resolve the caller first: a non-grown-up learns nothing about
  -- whether that child/link request exists.
  perform public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  if not exists (
    select 1 from public.memberships
    where user_id = p_child_id and role = 'child'
      and (p_family_id is null or family_id = p_family_id)
  ) then
    raise exception 'That link request is no longer waiting.';
  end if;
  return public.dada_decline_member(p_child_id, p_family_id);
end;
$$;

create or replace function public.dada_rotate_linking_code(
  p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  v_code text;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  v_code := public.dada_unique_linking_code(8);
  update public.families set linking_code = v_code where id = me.family_id;
  return jsonb_build_object('ok', true, 'code', v_code,
    'family_id', me.family_id);
end;
$$;

-- Return a child's pocket Bucks to the family vault and delete the
-- pocket/daily/progress/pending-request rows in that family. Shared by
-- removal and decline; resolved requests + history stay. Caller holds
-- the family lock.
create or replace function public.dada_cleanup_child_pocket(
  p_family_id uuid, p_child_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  cs public.child_state;
  v_pending int;
begin
  perform 1 from public.family_state
    where family_id = p_family_id for update;
  select * into cs from public.child_state
    where family_id = p_family_id and child_id = p_child_id for update;
  select coalesce(sum(pending), 0) into v_pending
    from public.daily_state
    where family_id = p_family_id and child_id = p_child_id;
  if (found and (cs.balance + cs.savings) > 0) or v_pending > 0 then
    update public.family_state
      set vault = vault + coalesce(cs.balance, 0)
                + coalesce(cs.savings, 0) + v_pending
      where family_id = p_family_id;
  end if;
  delete from public.spend_requests
    where family_id = p_family_id and child_id = p_child_id
      and status = 'pending';
  delete from public.task_progress
    where family_id = p_family_id and child_id = p_child_id;
  delete from public.daily_state
    where family_id = p_family_id and child_id = p_child_id;
  delete from public.child_state
    where family_id = p_family_id and child_id = p_child_id;
end;
$$;

-- Remove a member from ONE family.
--   * Child: any active grown-up of the family. Their pocket Bucks
--     (spend + savings) return to that family's vault; pocket, daily/
--     strike state, task progress and pending spend requests in that
--     family are deleted. Resolved requests + transaction history stay
--     as family history while the account exists.
--   * Co-parent: the family ADMIN only (e.g. a stranger accepted by
--     mistake through a leaked code). Their tasks/treats become
--     admin-owned.
--   * The admin cannot be removed; self-removal is refused (that is
--     dada_delete_my_account's job, with its guards).
-- If the person has no other memberships, the whole account is deleted
-- (auth row cascades profile + remaining rows) so they cannot sign back
-- in or re-apply without the code AND a fresh yes; otherwise only this
-- membership goes. Returns {ok, family_id, role, removed_account}.
create or replace function public.dada_remove_member(
  p_family_id uuid, p_user_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  target public.memberships;
  v_removed_account boolean;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  if p_user_id = auth.uid() then
    raise exception 'You cannot remove yourself here — use Delete my account in Settings.';
  end if;
  select * into target from public.memberships
    where family_id = me.family_id and user_id = p_user_id
    for update;
  if not found then
    raise exception 'That person is not linked to this family.';
  end if;
  if target.role = 'parent' then
    raise exception 'The family admin cannot be removed.';
  end if;
  if target.role = 'coparent' and me.role <> 'parent' then
    raise exception 'Only the family admin can remove a co-parent.';
  end if;

  if target.role = 'child' then
    perform public.dada_cleanup_child_pocket(me.family_id, p_user_id);
  end if;

  if target.role = 'coparent' then
    update public.tasks set created_by = null
      where family_id = me.family_id and created_by = p_user_id;
    update public.spend_items set created_by = null
      where family_id = me.family_id and created_by = p_user_id;
  end if;

  delete from public.memberships where id = target.id;
  if not exists (
    select 1 from public.memberships where user_id = p_user_id
  ) then
    delete from public.profiles where id = p_user_id;
    delete from auth.users where id = p_user_id;
    v_removed_account := true;
  else
    perform public.dada_sync_legacy_mirror(p_user_id);
    v_removed_account := false;
  end if;
  return jsonb_build_object('ok', true, 'family_id', me.family_id,
    'role', target.role, 'removed_account', v_removed_account);
end;
$$;

-- Grown-up removes a child from a family (wrapper over dada_remove_member;
-- the child's account itself is deleted only if this was their last
-- family — see removed_account in the result).
create or replace function public.dada_delete_child_account(
  p_child_id uuid, p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  if not exists (
    select 1 from public.memberships
    where family_id = me.family_id and user_id = p_child_id
      and role = 'child'
  ) then
    raise exception 'That child is not linked to your family.';
  end if;
  return public.dada_remove_member(me.family_id, p_child_id);
end;
$$;

-- Family ADMIN removes a co-parent from a family (wrapper over
-- dada_remove_member). Client then offers to rotate the linking code,
-- which they knew.
create or replace function public.dada_remove_coparent(
  p_member_id uuid, p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  if p_member_id = auth.uid() then
    raise exception 'You cannot remove your own admin account here.';
  end if;
  if not exists (
    select 1 from public.memberships
    where family_id = me.family_id and user_id = p_member_id
      and role = 'coparent'
  ) then
    raise exception 'That co-parent is not linked to your family.';
  end if;
  return public.dada_remove_member(me.family_id, p_member_id);
end;
$$;

-- Leave ONE family yourself (Dec 11): the self-service counterpart of
-- dada_remove_member, for the co-parent who joined the wrong household
-- or the child closing a pocket — no admin needed.
--   * Admin ('parent') cannot leave: adminship stays with the founder
--     until admin-transfer exists; delete-account guards apply instead.
--   * Pending membership: withdrawing the request — membership row
--     deleted, nothing else touched.
--   * Active child: pocket cleanup exactly like removal (stash +
--     savings return to that family's vault; pocket/daily/progress/
--     pending-request rows deleted; resolved requests + history stay).
--   * Active co-parent: their tasks/treats stay and become
--     admin-owned (created_by -> null), same as removal.
--   * The ACCOUNT is never deleted here, even when this was the last
--     membership: the person lands on finish-setup and can create or
--     re-join a family (with a fresh yes). Account deletion remains
--     dada_delete_my_account's job.
-- Returns {ok, family_id, role, link_status, remaining_memberships}.
create or replace function public.dada_leave_family(p_family_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  me public.memberships;
  v_remaining int;
begin
  if v_uid is null then
    raise exception 'Sign in first.';
  end if;
  if p_family_id is null then
    raise exception 'Which family do you want to leave?';
  end if;
  perform public.dada_family_lock(p_family_id);
  select * into me from public.memberships
    where family_id = p_family_id and user_id = v_uid
    for update;
  if not found then
    raise exception 'You are not a member of that family.';
  end if;
  if me.role = 'parent' then
    raise exception 'The family admin cannot leave this family.';
  end if;

  if me.link_status = 'active' and me.role = 'child' then
    perform public.dada_cleanup_child_pocket(p_family_id, v_uid);
  end if;
  if me.link_status = 'active' and me.role = 'coparent' then
    update public.tasks set created_by = null
      where family_id = p_family_id and created_by = v_uid;
    update public.spend_items set created_by = null
      where family_id = p_family_id and created_by = v_uid;
  end if;

  delete from public.memberships where id = me.id;
  select count(*) into v_remaining
    from public.memberships where user_id = v_uid;
  if v_remaining > 0 then
    perform public.dada_sync_legacy_mirror(v_uid);
  end if;
  return jsonb_build_object('ok', true, 'family_id', p_family_id,
    'role', me.role, 'link_status', me.link_status,
    'remaining_memberships', v_remaining);
end;
$$;

-- Delete the caller's own account, across ALL their families.
--   * Admin of a family with other members: refused (whole-family
--     deletion is a separate product decision, not a silent side effect).
--   * Only grown-up where children are linked, in any family: refused.
--   * Otherwise: child pockets' Bucks return to their vaults, families
--     where the caller was the sole member are deleted, and the auth
--     account goes (cascading profile, memberships and child rows).
create or replace function public.dada_delete_my_account()
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  r record;
begin
  if auth.uid() is null then
    raise exception 'You are signed out.';
  end if;
  select * into prof from public.profiles where id = auth.uid();
  if not found then
    -- Orphaned auth account (declined/interrupted onboarding): just go.
    delete from auth.users where id = auth.uid();
    return jsonb_build_object('ok', true);
  end if;

  -- Lock every family the caller belongs to, in a stable order.
  for r in
    select family_id from public.memberships
    where user_id = prof.id order by family_id
  loop
    perform public.dada_family_lock(r.family_id);
  end loop;

  if exists (
    select 1
    from public.memberships mine
    join public.memberships other
      on other.family_id = mine.family_id and other.user_id <> prof.id
    where mine.user_id = prof.id and mine.role = 'parent'
      and mine.link_status = 'active'
  ) then
    raise exception 'Other family members are still linked. Remove them first, or keep this account — deleting the whole family is not something this button does.';
  end if;
  if exists (
    select 1 from public.memberships mine
    where mine.user_id = prof.id and mine.link_status = 'active'
      and mine.role in ('parent', 'coparent')
      and exists (
        select 1 from public.memberships c
        where c.family_id = mine.family_id and c.role = 'child')
      and not exists (
        select 1 from public.memberships g
        where g.family_id = mine.family_id and g.user_id <> prof.id
          and g.link_status = 'active'
          and g.role in ('parent', 'coparent'))
  ) then
    raise exception 'You are the only grown-up linked to your kids, so this account cannot be deleted yet.';
  end if;

  -- Return every child pocket's Bucks to its own family's vault.
  update public.family_state fs
    set vault = vault + cs.balance + cs.savings + coalesce((
          select sum(d.pending) from public.daily_state d
          where d.family_id = fs.family_id and d.child_id = prof.id), 0)
    from public.child_state cs
    where cs.family_id = fs.family_id and cs.child_id = prof.id;

  -- Families where the caller was the sole member go with the account.
  delete from public.families f
  where exists (
      select 1 from public.memberships m
      where m.family_id = f.id and m.user_id = prof.id)
    and not exists (
      select 1 from public.memberships m2
      where m2.family_id = f.id and m2.user_id <> prof.id);

  delete from public.profiles where id = prof.id;
  delete from auth.users where id = prof.id;  -- cascades any remaining rows
  return jsonb_build_object('ok', true);
end;
$$;

-- ----------------------------------------------------------------------------
-- Economy RPCs (single transactions, row locks, server-side role checks)
-- Every one is scoped to ONE family: p_family_id, or the caller's
-- primary membership when null. Lock order where both are needed:
-- family_state, then child_state.
-- ----------------------------------------------------------------------------

create or replace function public.dada_apply_interest(
  p_child_id uuid, p_today date, p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  cs public.child_state;
  v_vault int;
  v_days int;
  v_savings int;
  v_paid int := 0;
  v_pay int;
  i int;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent', 'child']);
  if me.role = 'child' then
    if p_child_id <> me.user_id then
      raise exception 'You can only check your own savings.';
    end if;
  else
    perform public.dada_require_family_child(me.family_id, p_child_id);
  end if;
  p_today := public.dada_check_day(p_today);

  select vault into v_vault from public.family_state
    where family_id = me.family_id for update;
  if not found then
    return jsonb_build_object('ok', true, 'paid', 0);
  end if;
  select * into cs from public.child_state
    where family_id = me.family_id and child_id = p_child_id for update;
  if not found then
    return jsonb_build_object('ok', true, 'paid', 0);
  end if;
  if cs.interest_through is null then
    update public.child_state set interest_through = p_today
      where family_id = me.family_id and child_id = p_child_id;
    return jsonb_build_object('ok', true, 'paid', 0);
  end if;
  v_days := least(p_today - cs.interest_through, 366);
  if v_days <= 0 then
    return jsonb_build_object('ok', true, 'paid', 0);
  end if;

  v_savings := cs.savings;
  for i in 1..v_days loop
    v_pay := least(v_savings / 100, v_vault);  -- int division = floor for >= 0
    exit when v_pay <= 0;
    v_savings := v_savings + v_pay;
    v_vault := v_vault - v_pay;
    v_paid := v_paid + v_pay;
  end loop;

  update public.child_state
    set savings = v_savings, interest_through = p_today
    where family_id = me.family_id and child_id = p_child_id;
  if v_paid > 0 then
    update public.family_state set vault = v_vault
      where family_id = me.family_id;
    insert into public.transactions (family_id, child_id, amount, label)
    values (me.family_id, p_child_id, v_paid, 'Savings interest 🌱');
  end if;
  return jsonb_build_object('ok', true, 'paid', v_paid);
end;
$$;

create or replace function public.dada_move_savings(
  p_child_id uuid, p_amount int, p_direction text,
  p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  cs public.child_state;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent', 'child']);
  if me.role = 'child' then
    if p_child_id <> me.user_id then
      raise exception 'You can only move your own Bucks.';
    end if;
  else
    perform public.dada_require_family_child(me.family_id, p_child_id);
  end if;
  if p_amount is null or p_amount <= 0 then
    raise exception 'Pick how many Bucks first!';
  end if;
  if p_direction not in ('in', 'out') then
    raise exception 'That savings move does not make sense.';
  end if;
  select * into cs from public.child_state
    where family_id = me.family_id and child_id = p_child_id for update;
  if not found then
    raise exception 'That savings account is not open yet.';
  end if;
  if exists (select 1 from public.spend_requests
             where family_id = me.family_id and child_id = p_child_id
               and status = 'pending') then
    raise exception 'Wait until a grown-up answers your spend request first!';
  end if;
  if p_direction = 'in' then
    if p_amount > cs.balance then
      raise exception 'You only have % Bucks to save.', cs.balance;
    end if;
    update public.child_state
      set balance = balance - p_amount,
          savings = savings + p_amount,
          interest_through = coalesce(interest_through, current_date)
      where family_id = me.family_id and child_id = p_child_id;
    insert into public.transactions (family_id, child_id, amount, label)
    values (me.family_id, p_child_id, -p_amount, 'Put into savings 🐷');
  else
    if p_amount > cs.savings then
      raise exception 'You only have % Bucks in savings.', cs.savings;
    end if;
    update public.child_state
      set balance = balance + p_amount, savings = savings - p_amount
      where family_id = me.family_id and child_id = p_child_id;
    insert into public.transactions (family_id, child_id, amount, label)
    values (me.family_id, p_child_id, p_amount, 'Took out of savings 🐷');
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.dada_family_local_now(p_family_id uuid)
returns timestamp
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_tz text;
begin
  select timezone into v_tz from public.families where id = p_family_id;
  if v_tz is null or not exists (
       select 1 from pg_timezone_names where name = v_tz) then
    v_tz := 'America/Denver';
  end if;
  return now() at time zone v_tz;
end;
$$;

revoke all on function public.dada_family_local_now(uuid)
  from public, anon, authenticated;

create or replace function public.dada_payout_pending(
  p_child_id uuid, p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  v_now timestamp;
  v_today date;
  rec record;
  v_total int := 0;
  v_days int := 0;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent', 'child']);
  if me.role = 'child' then
    if p_child_id <> me.user_id then
      raise exception 'You can only check your own payday.';
    end if;
  else
    perform public.dada_require_family_child(me.family_id, p_child_id);
  end if;

  v_now := public.dada_family_local_now(me.family_id);
  v_today := v_now::date;

  perform 1 from public.child_state
    where family_id = me.family_id and child_id = p_child_id for update;
  if not found then
    return jsonb_build_object('ok', true, 'paid', 0, 'days', 0);
  end if;

  for rec in
    select day, pending from public.daily_state
    where family_id = me.family_id and child_id = p_child_id
      and pending > 0
      and (day < v_today
           or (day = v_today and v_now::time >= time '21:00'))
    order by day
    for update
  loop
    update public.child_state set balance = balance + rec.pending
      where family_id = me.family_id and child_id = p_child_id;
    update public.daily_state
      set pending = 0, paid_out = true, paid_at = now()
      where family_id = me.family_id and child_id = p_child_id
        and day = rec.day;
    insert into public.transactions (family_id, child_id, amount, label, kind)
    values (me.family_id, p_child_id, rec.pending,
            case when rec.day = v_today then 'Payday 💸'
                 else 'Payday 💸 (' || to_char(rec.day, 'Mon FMDD') || ')'
            end,
            'payday');
    v_total := v_total + rec.pending;
    v_days := v_days + 1;
  end loop;

  return jsonb_build_object('ok', true, 'paid', v_total, 'days', v_days);
end;
$$;

create or replace function public.dada_earn(
  p_child_id uuid, p_task_id uuid, p_day date,
  p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  task public.tasks;
  daily public.daily_state;
  v_count int;
  v_vault int;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  perform public.dada_require_family_child(me.family_id, p_child_id);
  p_day := public.dada_check_day(p_day);

  select * into task from public.tasks
    where id = p_task_id and family_id = me.family_id and active;
  if not found then
    raise exception 'Task not found.';
  end if;

  insert into public.daily_state (family_id, child_id, day)
    values (me.family_id, p_child_id, p_day)
    on conflict (family_id, child_id, day) do nothing;
  select * into daily from public.daily_state
    where family_id = me.family_id and child_id = p_child_id
      and day = p_day for update;
  if daily.forfeited or daily.strikes >= 3 then
    raise exception 'No more earning today — 3 strikes. A grown-up can reset strikes.';
  end if;

  insert into public.task_progress (family_id, child_id, task_id, day, count)
    values (me.family_id, p_child_id, p_task_id, p_day, 0)
    on conflict (family_id, child_id, task_id, day) do nothing;
  select count into v_count from public.task_progress
    where family_id = me.family_id and child_id = p_child_id
      and task_id = p_task_id and day = p_day for update;
  if v_count >= task.daily_max then
    raise exception 'All done for today! 🎉';
  end if;

  select vault into v_vault from public.family_state
    where family_id = me.family_id for update;
  if not found then
    raise exception 'The vault is not set up yet.';
  end if;
  if v_vault < task.payout then
    raise exception 'The vault is empty!';
  end if;
  perform 1 from public.child_state
    where family_id = me.family_id and child_id = p_child_id for update;
  if not found then
    raise exception 'That child''s stash is not open yet.';
  end if;

  update public.task_progress set count = v_count + 1
    where family_id = me.family_id and child_id = p_child_id
      and task_id = p_task_id and day = p_day;
  update public.family_state set vault = vault - task.payout
    where family_id = me.family_id;
  update public.daily_state
    set earned_today = earned_today + task.payout,
        pending = pending + task.payout
    where family_id = me.family_id and child_id = p_child_id and day = p_day;
  return jsonb_build_object('ok', true, 'payout', task.payout,
                            'pending', daily.pending + task.payout);
end;
$$;

create or replace function public.dada_unearn(
  p_child_id uuid, p_task_id uuid, p_day date,
  p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  task public.tasks;
  daily public.daily_state;
  v_count int;
  v_balance int;
  v_from_pending int;
  v_from_balance int;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  perform public.dada_require_family_child(me.family_id, p_child_id);
  p_day := public.dada_check_day(p_day);

  select * into task from public.tasks
    where id = p_task_id and family_id = me.family_id and active;
  if not found then
    raise exception 'Task not found.';
  end if;

  select * into daily from public.daily_state
    where family_id = me.family_id and child_id = p_child_id
      and day = p_day for update;
  if found and daily.forfeited then
    raise exception 'Today’s earnings were already forfeited — nothing to undo.';
  end if;
  if not found or daily.earned_today < task.payout then
    raise exception 'Those earnings were already forfeited — nothing to undo.';
  end if;
  select count into v_count from public.task_progress
    where family_id = me.family_id and child_id = p_child_id
      and task_id = p_task_id and day = p_day for update;
  if not found or v_count <= 0 then
    raise exception 'Nothing to undo.';
  end if;

  v_from_pending := least(daily.pending, task.payout);
  v_from_balance := task.payout - v_from_pending;

  perform 1 from public.family_state
    where family_id = me.family_id for update;
  select balance into v_balance from public.child_state
    where family_id = me.family_id and child_id = p_child_id for update;
  if not found or v_balance < v_from_balance then
    raise exception 'Those Bucks were already spent — cannot undo.';
  end if;

  update public.task_progress set count = v_count - 1
    where family_id = me.family_id and child_id = p_child_id
      and task_id = p_task_id and day = p_day;
  update public.family_state set vault = vault + task.payout
    where family_id = me.family_id;
  if v_from_balance > 0 then
    update public.child_state set balance = balance - v_from_balance
      where family_id = me.family_id and child_id = p_child_id;
    insert into public.transactions (family_id, child_id, amount, label, kind)
    values (me.family_id, p_child_id, -v_from_balance,
            'Undo: ' || task.name, 'undo');
  end if;
  update public.daily_state
    set earned_today = greatest(0, earned_today - task.payout),
        pending = pending - v_from_pending
    where family_id = me.family_id and child_id = p_child_id and day = p_day;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.dada_add_strike(
  p_child_id uuid, p_day date, p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  daily public.daily_state;
  v_forfeited int := 0;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  perform public.dada_require_family_child(me.family_id, p_child_id);
  p_day := public.dada_check_day(p_day);

  insert into public.daily_state (family_id, child_id, day)
    values (me.family_id, p_child_id, p_day)
    on conflict (family_id, child_id, day) do nothing;
  select * into daily from public.daily_state
    where family_id = me.family_id and child_id = p_child_id
      and day = p_day for update;
  if daily.strikes >= 3 then
    raise exception 'Already at 3 strikes today.';
  end if;
  daily.strikes := daily.strikes + 1;

  if daily.strikes >= 3 and not daily.forfeited then
    v_forfeited := daily.pending;
    if v_forfeited > 0 then
      perform 1 from public.family_state
        where family_id = me.family_id for update;
      update public.family_state set vault = vault + v_forfeited
        where family_id = me.family_id;
    end if;
    daily.forfeited := true;
  end if;

  update public.daily_state
    set strikes = daily.strikes, forfeited = daily.forfeited,
        pending = pending - v_forfeited,
        forfeited_amount = forfeited_amount + v_forfeited,
        earned_today = greatest(0, daily.earned_today - v_forfeited)
    where family_id = me.family_id and child_id = p_child_id and day = p_day;
  return jsonb_build_object('ok', true, 'strikes', daily.strikes,
                            'forfeited_amount', v_forfeited);
end;
$$;

create or replace function public.dada_reset_strikes(
  p_child_id uuid, p_day date, p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  daily public.daily_state;
  v_vault int := 0;
  v_restore int := 0;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  perform public.dada_require_family_child(me.family_id, p_child_id);
  p_day := public.dada_check_day(p_day);
  -- Strike-reset restore (Dec 14): resetting strikes returns any
  -- forfeited pending to the child (accidental strike-3 case), so a
  -- grown-up can then undo tasks or earn more. Works even when
  -- strikes were already reset under the old rule (strikes=0,
  -- forfeited=false) as long as forfeited_amount is still stored.
  -- Idempotent: a second reset restores 0.
  insert into public.daily_state (family_id, child_id, day, strikes, forfeited)
    values (me.family_id, p_child_id, p_day, 0, false)
    on conflict (family_id, child_id, day) do nothing;
  select * into daily from public.daily_state
    where family_id = me.family_id and child_id = p_child_id
      and day = p_day for update;
  select vault into v_vault from public.family_state
    where family_id = me.family_id for update;
  v_restore := least(coalesce(daily.forfeited_amount, 0),
                     greatest(coalesce(v_vault, 0), 0));
  if v_restore > 0 then
    update public.family_state set vault = vault - v_restore
      where family_id = me.family_id;
  end if;
  update public.daily_state
    set strikes = 0, forfeited = false,
        pending = pending + v_restore,
        earned_today = earned_today + v_restore,
        forfeited_amount = forfeited_amount - v_restore
    where family_id = me.family_id and child_id = p_child_id
      and day = p_day;
  return jsonb_build_object('ok', true,
    'restored_amount', v_restore,
    'forfeited_remaining', coalesce(daily.forfeited_amount, 0) - v_restore);
end;
$$;

create or replace function public.dada_gift_bucks(
  p_child_id uuid, p_amount int, p_note text default null,
  p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  v_vault int;
  v_note text;
  v_sender text;
  v_label text;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  perform public.dada_require_family_child(me.family_id, p_child_id);
  if p_amount is null or p_amount <= 0 or p_amount > 100000 then
    raise exception 'Pick an amount between 1 and 100,000 DB.';
  end if;
  v_note := nullif(btrim(coalesce(p_note, '')), '');
  if v_note is not null and length(v_note) > 80 then
    raise exception 'Keep the note under 80 characters.';
  end if;

  select vault into v_vault from public.family_state
    where family_id = me.family_id for update;
  if not found then
    raise exception 'The vault is not set up yet.';
  end if;
  if v_vault < p_amount then
    raise exception 'The vault only has % DB — that gift is too big.', v_vault;
  end if;
  perform 1 from public.child_state
    where family_id = me.family_id and child_id = p_child_id for update;
  if not found then
    raise exception 'That child''s stash is not open yet.';
  end if;

  select display_name into v_sender from public.profiles where id = me.user_id;
  v_label := coalesce(v_note, 'Gift 🎁') ||
    case when nullif(btrim(coalesce(v_sender, '')), '') is not null
         then ' — from ' || btrim(v_sender) else '' end;

  update public.family_state set vault = vault - p_amount
    where family_id = me.family_id;
  update public.child_state set balance = balance + p_amount
    where family_id = me.family_id and child_id = p_child_id;
  insert into public.transactions (family_id, child_id, amount, label, kind)
  values (me.family_id, p_child_id, p_amount, v_label, 'gift');
  return jsonb_build_object('ok', true, 'amount', p_amount, 'label', v_label);
end;
$$;

-- Child checkout, from one pocket. Prices/names always come from
-- spend_items, never the client.
create or replace function public.dada_create_spend_request(
  p_lines jsonb, p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  elem jsonb;
  v_total bigint;
  v_balance int;
  v_request_id uuid;
  v_agg_count int;
  v_item_count int;
begin
  me := public.dada_resolve_membership(p_family_id, array['child']);
  if p_lines is null or jsonb_typeof(p_lines) <> 'array'
     or jsonb_array_length(p_lines) = 0 or jsonb_array_length(p_lines) > 50 then
    raise exception 'Pick something first!';
  end if;
  for elem in select value from jsonb_array_elements(p_lines) loop
    if coalesce(elem->>'item_id', '') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
       or coalesce(elem->>'qty', '') !~ '^[0-9]{1,6}$' then
      raise exception 'That treat list does not look right — try again.';
    end if;
  end loop;

  select balance into v_balance from public.child_state
    where family_id = me.family_id and child_id = me.user_id for update;
  if not found then
    raise exception 'Your Bucks are not open yet.';
  end if;
  if exists (select 1 from public.spend_requests
             where family_id = me.family_id and child_id = me.user_id
               and status = 'pending') then
    raise exception 'A request is already waiting for a grown-up!';
  end if;

  with agg as (
    select (e->>'item_id')::uuid as item_id, sum((e->>'qty')::int) as qty
    from jsonb_array_elements(p_lines) as e
    group by 1
  )
  select count(*) into v_agg_count from agg;

  with agg as (
    select (e->>'item_id')::uuid as item_id, sum((e->>'qty')::int) as qty
    from jsonb_array_elements(p_lines) as e
    group by 1
  )
  select count(*), coalesce(sum(si.price * agg.qty), 0)
    into v_item_count, v_total
  from agg
  join public.spend_items si
    on si.id = agg.item_id and si.family_id = me.family_id
  where agg.qty > 0 and (si.max_qty is null or agg.qty <= si.max_qty);

  if v_item_count <> v_agg_count or v_total <= 0 then
    raise exception 'One of those treats is not available, or over its max — check your list.';
  end if;
  if v_total > v_balance then
    raise exception 'That costs % DB but you have % DB.', v_total, v_balance;
  end if;

  begin
    insert into public.spend_requests (family_id, child_id, status)
    values (me.family_id, me.user_id, 'pending')
    returning id into v_request_id;
  exception when unique_violation then
    raise exception 'A request is already waiting for a grown-up!';
  end;

  insert into public.spend_request_lines (request_id, item_name, unit_price, qty)
  select v_request_id, si.name, si.price, agg.qty
  from (
    select (e->>'item_id')::uuid as item_id, sum((e->>'qty')::int) as qty
    from jsonb_array_elements(p_lines) as e
    group by 1
  ) agg
  join public.spend_items si
    on si.id = agg.item_id and si.family_id = me.family_id;

  return jsonb_build_object('ok', true, 'total', v_total,
    'request_id', v_request_id, 'family_id', me.family_id);
end;
$$;

-- Approve/deny: the family comes from the request row; the caller must
-- be an active grown-up THERE. A p_family_id that disagrees with the
-- request, or a request in a family the caller is not a grown-up of,
-- reads as "No pending request" (no existence leak across households).
create or replace function public.dada_approve_request(
  p_request_id uuid, p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  req public.spend_requests;
  v_family_id uuid;
  v_total bigint;
  v_balance int;
  line record;
begin
  if auth.uid() is null then
    raise exception 'You are signed out.';
  end if;
  -- Lock the request's family FIRST, then re-read the request and
  -- the caller's membership under that lock, so a removal/resolution
  -- racing us cannot slip between check and act.
  select family_id into v_family_id
  from public.spend_requests where id = p_request_id;
  if not found then
    raise exception 'No pending request.';
  end if;
  perform public.dada_family_lock(v_family_id);
  select * into req from public.spend_requests
    where id = p_request_id for update;
  if not found or req.status <> 'pending'
     or (p_family_id is not null and p_family_id <> req.family_id)
     or not exists (
       select 1 from public.memberships
       where user_id = auth.uid() and family_id = req.family_id
         and link_status = 'active' and role in ('parent', 'coparent')) then
    raise exception 'No pending request.';
  end if;
  perform public.dada_require_family_child(req.family_id, req.child_id);

  select coalesce(sum(unit_price::bigint * qty), 0) into v_total
    from public.spend_request_lines where request_id = p_request_id;
  if v_total <= 0 then
    raise exception 'That request has nothing in it.';
  end if;

  perform 1 from public.family_state
    where family_id = req.family_id for update;
  if not found then
    raise exception 'The vault is not set up yet.';
  end if;
  select balance into v_balance from public.child_state
    where family_id = req.family_id and child_id = req.child_id for update;
  if not found or v_total > v_balance then
    raise exception 'Balance changed — not enough Bucks to approve this.';
  end if;

  update public.child_state set balance = balance - v_total::int
    where family_id = req.family_id and child_id = req.child_id;
  update public.family_state set vault = vault + v_total::int
    where family_id = req.family_id;
  for line in
    select item_name, unit_price, qty from public.spend_request_lines
    where request_id = p_request_id order by id
  loop
    insert into public.transactions (family_id, child_id, amount, label)
    values (req.family_id, req.child_id, -(line.unit_price * line.qty),
            line.item_name || case when line.qty > 1 then ' ×' || line.qty else '' end);
  end loop;
  update public.spend_requests
    set status = 'approved', resolved_at = now() where id = p_request_id;
  return jsonb_build_object('ok', true, 'total', v_total,
    'family_id', req.family_id);
end;
$$;

create or replace function public.dada_deny_request(
  p_request_id uuid, p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  req public.spend_requests;
  v_family_id uuid;
begin
  if auth.uid() is null then
    raise exception 'You are signed out.';
  end if;
  -- Lock the request's family FIRST, then re-read the request and
  -- the caller's membership under that lock, so a removal/resolution
  -- racing us cannot slip between check and act.
  select family_id into v_family_id
  from public.spend_requests where id = p_request_id;
  if not found then
    raise exception 'No pending request.';
  end if;
  perform public.dada_family_lock(v_family_id);
  select * into req from public.spend_requests
    where id = p_request_id for update;
  if not found or req.status <> 'pending'
     or (p_family_id is not null and p_family_id <> req.family_id)
     or not exists (
       select 1 from public.memberships
       where user_id = auth.uid() and family_id = req.family_id
         and link_status = 'active' and role in ('parent', 'coparent')) then
    raise exception 'No pending request.';
  end if;
  update public.spend_requests
    set status = 'denied', resolved_at = now() where id = p_request_id;
  return jsonb_build_object('ok', true, 'family_id', req.family_id);
end;
$$;

-- Catalog admin, per family. Grown-ups add their own tasks/treats
-- (stamped with created_by); editing/deleting is creator-or-admin only,
-- so a co-parent cannot change or delete what the admin set up. A NULL
-- created_by (creator removed, or a row the backfill could not assign)
-- counts as admin-owned.
create or replace function public.dada_add_task(
  p_name text, p_icon text, p_payout int, p_daily_max int,
  p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  v_id uuid;
  v_sort int;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  if nullif(trim(coalesce(p_name, '')), '') is null
     or p_payout is null or p_payout < 1 or p_payout > 100000
     or p_daily_max is null or p_daily_max < 1 or p_daily_max > 1000 then
    raise exception 'A task needs a name, payout and daily max.';
  end if;
  select coalesce(max(sort), -1) + 1 into v_sort from public.tasks
    where family_id = me.family_id and active;
  insert into public.tasks
    (family_id, name, icon, payout, daily_max, sort, created_by)
  values (me.family_id, left(trim(p_name), 80),
          left(coalesce(nullif(trim(coalesce(p_icon, '')), ''), '⭐'), 16),
          p_payout, p_daily_max, v_sort, me.user_id)
  returning id into v_id;
  return jsonb_build_object('ok', true, 'id', v_id,
    'family_id', me.family_id);
end;
$$;

create or replace function public.dada_update_task(
  p_id uuid, p_name text, p_icon text, p_payout int, p_daily_max int,
  p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  v_created_by uuid;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  if (p_payout is not null and (p_payout < 1 or p_payout > 100000))
     or (p_daily_max is not null and (p_daily_max < 1 or p_daily_max > 1000)) then
    raise exception 'That payout or daily max does not look right.';
  end if;
  select created_by into v_created_by from public.tasks
    where id = p_id and family_id = me.family_id;
  if not found then
    raise exception 'Task not found.';
  end if;
  if me.role <> 'parent'
     and (v_created_by is null or v_created_by <> me.user_id) then
    raise exception 'Only the grown-up who made that task (or the family admin) can change or delete it — ask them, or add your own.';
  end if;
  update public.tasks set
    name = coalesce(nullif(left(trim(coalesce(p_name, '')), 80), ''), name),
    icon = coalesce(nullif(left(trim(coalesce(p_icon, '')), 16), ''), icon),
    payout = coalesce(p_payout, payout),
    daily_max = coalesce(p_daily_max, daily_max)
  where id = p_id and family_id = me.family_id;
  if not found then
    raise exception 'Task not found.';
  end if;
  return jsonb_build_object('ok', true, 'family_id', me.family_id);
end;
$$;

create or replace function public.dada_delete_task(
  p_id uuid, p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  v_created_by uuid;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  select created_by into v_created_by from public.tasks
    where id = p_id and family_id = me.family_id;
  if not found then
    raise exception 'Task not found.';
  end if;
  if me.role <> 'parent'
     and (v_created_by is null or v_created_by <> me.user_id) then
    raise exception 'Only the grown-up who made that task (or the family admin) can change or delete it — ask them, or add your own.';
  end if;
  update public.tasks set active = false
    where id = p_id and family_id = me.family_id;
  if not found then
    raise exception 'Task not found.';
  end if;
  return jsonb_build_object('ok', true, 'family_id', me.family_id);
end;
$$;

create or replace function public.dada_reorder_tasks(
  p_task_ids uuid[], p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  v_count int;
begin
  me := public.dada_resolve_membership(p_family_id, array['parent']);
  if p_task_ids is null or coalesce(array_length(p_task_ids, 1), 0) = 0 then
    raise exception 'No tasks to reorder.';
  end if;
  if (select count(distinct x) from unnest(p_task_ids) as x)
       <> array_length(p_task_ids, 1) then
    raise exception 'That task list has duplicates.';
  end if;
  select count(*) into v_count from public.tasks
    where family_id = me.family_id and active and id = any (p_task_ids);
  if v_count <> array_length(p_task_ids, 1) then
    raise exception 'Those tasks do not all belong to this family.';
  end if;
  update public.tasks t
    set sort = pos.ord - 1
    from unnest(p_task_ids) with ordinality as pos(id, ord)
    where t.id = pos.id and t.family_id = me.family_id;
  return jsonb_build_object('ok', true, 'family_id', me.family_id,
    'count', v_count);
end;
$$;

create or replace function public.dada_add_spend_item(
  p_name text, p_icon text, p_price int, p_unit_label text, p_max_qty int,
  p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  v_id uuid;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  if nullif(trim(coalesce(p_name, '')), '') is null
     or p_price is null or p_price < 1 or p_price > 1000000
     or (p_max_qty is not null and (p_max_qty < 1 or p_max_qty > 1000)) then
    raise exception 'A treat needs a name and a price.';
  end if;
  insert into public.spend_items
    (family_id, name, icon, price, unit_label, max_qty, created_by)
  values (me.family_id, left(trim(p_name), 80),
          left(coalesce(nullif(trim(coalesce(p_icon, '')), ''), '🎁'), 16),
          p_price,
          left(coalesce(nullif(trim(coalesce(p_unit_label, '')), ''), 'each'), 30),
          p_max_qty, me.user_id)
  returning id into v_id;
  return jsonb_build_object('ok', true, 'id', v_id,
    'family_id', me.family_id);
end;
$$;

create or replace function public.dada_update_spend_item(
  p_id uuid, p_name text, p_icon text, p_price int,
  p_unit_label text, p_max_qty int, p_clear_max_qty boolean,
  p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  v_created_by uuid;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  if (p_price is not null and (p_price < 1 or p_price > 1000000))
     or (p_max_qty is not null and (p_max_qty < 1 or p_max_qty > 1000)) then
    raise exception 'That price or max quantity does not look right.';
  end if;
  select created_by into v_created_by from public.spend_items
    where id = p_id and family_id = me.family_id;
  if not found then
    raise exception 'Treat not found.';
  end if;
  if me.role <> 'parent'
     and (v_created_by is null or v_created_by <> me.user_id) then
    raise exception 'Only the grown-up who made that treat (or the family admin) can change or delete it — ask them, or add your own.';
  end if;
  update public.spend_items set
    name = coalesce(nullif(left(trim(coalesce(p_name, '')), 80), ''), name),
    icon = coalesce(nullif(left(trim(coalesce(p_icon, '')), 16), ''), icon),
    price = coalesce(p_price, price),
    unit_label = coalesce(nullif(left(trim(coalesce(p_unit_label, '')), 30), ''), unit_label),
    max_qty = case when coalesce(p_clear_max_qty, false) then null
                   else coalesce(p_max_qty, max_qty) end
  where id = p_id and family_id = me.family_id;
  if not found then
    raise exception 'Treat not found.';
  end if;
  return jsonb_build_object('ok', true, 'family_id', me.family_id);
end;
$$;

create or replace function public.dada_delete_spend_item(
  p_id uuid, p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  v_created_by uuid;
begin
  me := public.dada_resolve_membership(p_family_id,
    array['parent', 'coparent']);
  select created_by into v_created_by from public.spend_items
    where id = p_id and family_id = me.family_id;
  if not found then
    raise exception 'Treat not found.';
  end if;
  if me.role <> 'parent'
     and (v_created_by is null or v_created_by <> me.user_id) then
    raise exception 'Only the grown-up who made that treat (or the family admin) can change or delete it — ask them, or add your own.';
  end if;
  delete from public.spend_items
    where id = p_id and family_id = me.family_id;
  if not found then
    raise exception 'Treat not found.';
  end if;
  return jsonb_build_object('ok', true, 'family_id', me.family_id);
end;
$$;

-- Vault max is ADMIN-ONLY per family: co-parents see it read-only.
create or replace function public.dada_set_vault_cap(
  p_new_cap int, p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  fs public.family_state;
  v_out bigint;
  v_new_vault int;
begin
  me := public.dada_resolve_membership(p_family_id, array['parent']);
  if p_new_cap is null or p_new_cap < 1 or p_new_cap > 100000000 then
    raise exception 'The vault max needs to be at least 1 DB.';
  end if;
  select * into fs from public.family_state
    where family_id = me.family_id for update;
  if not found then
    raise exception 'The vault is not set up yet.';
  end if;
  select fs.vault
       + coalesce((select sum(balance + savings) from public.child_state
                   where family_id = me.family_id), 0)
       + coalesce((select sum(pending) from public.daily_state
                   where family_id = me.family_id), 0)
    into v_out;
  if p_new_cap < v_out then
    raise exception 'There are already % Bucks out there — the max can’t be lower than that.', v_out;
  end if;
  v_new_vault := fs.vault + (p_new_cap - v_out)::int;
  update public.family_state
    set vault = v_new_vault, vault_cap = p_new_cap
    where family_id = me.family_id;
  return jsonb_build_object('ok', true, 'vault', v_new_vault,
    'cap', p_new_cap, 'family_id', me.family_id);
end;
$$;

-- Reset Bucks & history is ADMIN-ONLY (it wipes that family's economy;
-- other households' pockets are untouched).
create or replace function public.dada_reset_economy(
  p_family_id uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me public.memberships;
  fs public.family_state;
begin
  me := public.dada_resolve_membership(p_family_id, array['parent']);
  select * into fs from public.family_state
    where family_id = me.family_id for update;
  if not found then
    raise exception 'The vault is not set up yet.';
  end if;
  delete from public.spend_requests where family_id = me.family_id;
  delete from public.transactions where family_id = me.family_id;
  delete from public.task_progress where family_id = me.family_id;
  delete from public.daily_state where family_id = me.family_id;
  update public.child_state
    set balance = 0, savings = 0, interest_through = null
    where family_id = me.family_id;
  update public.family_state set vault = fs.vault_cap
    where family_id = me.family_id;
  return jsonb_build_object('ok', true, 'family_id', me.family_id);
end;
$$;

-- ----------------------------------------------------------------------------
-- Profile column guard: direct profile updates (own row only, per RLS)
-- may change display_name / avatar / phone only. The legacy
-- family_id/role/link_status mirror columns are RPC-maintained and
-- cannot be forged directly. Security-definer RPCs run as the function
-- owner, not as `authenticated`, so confirm/decline/remove still work;
-- the SQL Editor (postgres) is likewise unaffected.
-- ----------------------------------------------------------------------------
-- NOTE: deliberately SECURITY INVOKER (the default): current_user is
-- 'authenticated' for direct API updates, but the function owner inside
-- security-definer RPCs, which is how the mirror sync stays allowed.
create or replace function public.dada_guard_profile_update()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user = 'authenticated' then
    if new.id is distinct from old.id
       or new.family_id is distinct from old.family_id
       or new.role is distinct from old.role
       or new.link_status is distinct from old.link_status
       or new.created_at is distinct from old.created_at then
      raise exception 'That part of a profile cannot be changed directly.';
    end if;
    if new.display_name is distinct from old.display_name
       and new.display_name is not null and length(new.display_name) > 60 then
      raise exception 'That name is too long.';
    end if;
    if new.phone is distinct from old.phone
       and new.phone is not null and length(new.phone) > 30 then
      raise exception 'That phone number is too long.';
    end if;
    if new.avatar is distinct from old.avatar
       and new.avatar is not null and new.avatar not in
      ('👸','🦸','🦄','🐶','🐱','🦊','🐼','🐯','🦁','🐸','🚀','🌟','🧒','👧','👦','🎨') then
      raise exception 'Pick one of the avatar pictures.';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists dada_guard_profile_update on public.profiles;
create trigger dada_guard_profile_update
  before update on public.profiles
  for each row execute function public.dada_guard_profile_update();

-- ----------------------------------------------------------------------------
-- Constraints + indexes. CHECKs are NOT VALID: enforced on every new
-- write, existing rows untouched. After confirming no legacy row breaks
-- one, it can be validated later, e.g.:
--   alter table public.daily_state validate constraint daily_state_strikes_range;
-- ----------------------------------------------------------------------------
drop index if exists public.spend_requests_one_pending_per_child;
create unique index if not exists spend_requests_one_pending_per_family_child
  on public.spend_requests (family_id, child_id) where status = 'pending';
create index if not exists memberships_user_idx
  on public.memberships (user_id, created_at);
create index if not exists memberships_family_role_idx
  on public.memberships (family_id, role, link_status);
create index if not exists profiles_family_role_idx
  on public.profiles (family_id, role, link_status);
create index if not exists transactions_child_created_idx
  on public.transactions (child_id, created_at desc);
create index if not exists transactions_family_child_created_idx
  on public.transactions (family_id, child_id, created_at desc);
create index if not exists spend_requests_family_status_idx
  on public.spend_requests (family_id, status);

do $$
declare
  c record;
begin
  for c in
    select * from (values
      ('families', 'families_linking_code_format',
       'linking_code ~ ''^[A-Z2-9]{6}$'' or linking_code ~ ''^[A-Z2-9]{8}$'''),
      ('families', 'families_name_len',
       'name is null or length(name) between 1 and 80'),
      ('profiles', 'profiles_display_name_len',
       'display_name is null or length(display_name) <= 60'),
      ('profiles', 'profiles_phone_len',
       'phone is null or length(phone) <= 30'),
      ('family_state', 'family_state_vault_within_cap',
       'vault <= vault_cap'),
      ('tasks', 'tasks_name_len', 'length(name) between 1 and 80'),
      ('tasks', 'tasks_payout_range', 'payout between 1 and 100000'),
      ('tasks', 'tasks_daily_max_range', 'daily_max between 1 and 1000'),
      ('spend_items', 'spend_items_name_len', 'length(name) between 1 and 80'),
      ('spend_items', 'spend_items_price_range', 'price between 1 and 1000000'),
      ('spend_items', 'spend_items_max_qty_range',
       'max_qty is null or max_qty between 1 and 1000'),
      ('task_progress', 'task_progress_count_range', 'count >= 0'),
      ('daily_state', 'daily_state_strikes_range', 'strikes between 0 and 3'),
      ('daily_state', 'daily_state_earned_range', 'earned_today >= 0'),
      ('spend_request_lines', 'spend_request_lines_price_range', 'unit_price > 0'),
      ('transactions', 'transactions_amount_nonzero', 'amount <> 0')
    ) as t(tbl, con, expr)
  loop
    if not exists (
      select 1 from pg_constraint
      where conname = c.con and conrelid = ('public.' || c.tbl)::regclass
    ) then
      execute format('alter table public.%I add constraint %I check (%s) not valid',
                     c.tbl, c.con, c.expr);
    end if;
  end loop;
end $$;

-- ----------------------------------------------------------------------------
-- Row Level Security: drop the Dec 9 family-wide policies, install
-- role-aware, per-family read policies. There are deliberately NO
-- insert/delete policies and no update policies except own-profile: all
-- other writes go through the RPCs above (which bypass RLS as security
-- definer and do their own membership checks).
-- ----------------------------------------------------------------------------
alter table public.families            enable row level security;
alter table public.profiles            enable row level security;
alter table public.memberships         enable row level security;
alter table public.family_state        enable row level security;
alter table public.child_state         enable row level security;
alter table public.tasks               enable row level security;
alter table public.spend_items         enable row level security;
alter table public.task_progress       enable row level security;
alter table public.daily_state         enable row level security;
alter table public.spend_requests      enable row level security;
alter table public.spend_request_lines enable row level security;
alter table public.transactions        enable row level security;
alter table public.join_attempts       enable row level security;

-- Drop EVERY existing policy on the app tables, whatever it is named
-- (Dec 9 family-wide policies, a previous run of this file, or anything
-- added by hand since) — the set below is the complete final set.
do $$
declare
  r record;
begin
  for r in
    select tablename, policyname from pg_policies
    where schemaname = 'public' and tablename in (
      'families', 'profiles', 'memberships', 'family_state',
      'child_state', 'tasks', 'spend_items', 'task_progress',
      'daily_state', 'spend_requests', 'spend_request_lines',
      'transactions', 'join_attempts')
  loop
    execute format('drop policy %I on public.%I', r.policyname, r.tablename);
  end loop;
end $$;

-- Linking code lives on families: active grown-ups of that family only.
-- Children get the family NAME via dada_my_memberships(), never this row.
create policy "families_select_parent" on public.families
  for select to authenticated
  using (public.dada_is_member(id, array['parent', 'coparent'], true));

-- Own memberships always (incl. pending — the waiting screen); active
-- grown-ups see every membership of their families (member list, link
-- requests). Children see only their own rows.
create policy "memberships_select" on public.memberships
  for select to authenticated
  using (user_id = auth.uid()
         or public.dada_is_member(family_id,
              array['parent', 'coparent'], true));

-- Own profile always; active grown-ups see profiles of members (any
-- status) of their families. Children never see other profiles, so
-- phone numbers stay private; pending members see only themselves.
create policy "profiles_select_own_or_parent" on public.profiles
  for select to authenticated
  using (id = auth.uid() or public.dada_can_see_profile(id));

create policy "profiles_update_own" on public.profiles
  for update to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

-- Catalog + vault: any active member of that family.
create policy "family_state_select_member" on public.family_state
  for select to authenticated
  using (public.dada_is_member(family_id,
           array['parent', 'coparent', 'child'], true));

create policy "tasks_select_member" on public.tasks
  for select to authenticated
  using (public.dada_is_member(family_id,
           array['parent', 'coparent', 'child'], true));

create policy "spend_items_select_member" on public.spend_items
  for select to authenticated
  using (public.dada_is_member(family_id,
           array['parent', 'coparent', 'child'], true));

-- Pocket-scoped rows: the child themselves in a family where they are
-- an active child, or an active grown-up of that family. A pocket in
-- the other household is invisible from here, and vice versa.
create policy "child_state_select" on public.child_state
  for select to authenticated
  using ((child_id = auth.uid()
          and public.dada_is_member(family_id, array['child'], true))
         or public.dada_is_member(family_id,
              array['parent', 'coparent'], true));

create policy "task_progress_select" on public.task_progress
  for select to authenticated
  using ((child_id = auth.uid()
          and public.dada_is_member(family_id, array['child'], true))
         or public.dada_is_member(family_id,
              array['parent', 'coparent'], true));

create policy "daily_state_select" on public.daily_state
  for select to authenticated
  using ((child_id = auth.uid()
          and public.dada_is_member(family_id, array['child'], true))
         or public.dada_is_member(family_id,
              array['parent', 'coparent'], true));

create policy "spend_requests_select" on public.spend_requests
  for select to authenticated
  using ((child_id = auth.uid()
          and public.dada_is_member(family_id, array['child'], true))
         or public.dada_is_member(family_id,
              array['parent', 'coparent'], true));

create policy "spend_request_lines_select" on public.spend_request_lines
  for select to authenticated
  using (exists (
    select 1 from public.spend_requests r
    where r.id = request_id
      and ((r.child_id = auth.uid()
            and public.dada_is_member(r.family_id, array['child'], true))
           or public.dada_is_member(r.family_id,
                array['parent', 'coparent'], true))
  ));

create policy "transactions_select_scoped" on public.transactions
  for select to authenticated
  using ((child_id = auth.uid()
          and public.dada_is_member(family_id, array['child'], true))
         or public.dada_is_member(family_id,
              array['parent', 'coparent'], true));

-- ----------------------------------------------------------------------------
-- Grants: read-only tables for authenticated (+ own-profile update).
-- Everything else is revoked, including from PUBLIC and anon.
-- ----------------------------------------------------------------------------
revoke all on
  public.families, public.profiles, public.memberships,
  public.family_state, public.child_state,
  public.tasks, public.spend_items, public.task_progress, public.daily_state,
  public.spend_requests, public.spend_request_lines, public.transactions,
  public.join_attempts
  from public, anon, authenticated;

grant select on
  public.families, public.profiles, public.memberships,
  public.family_state, public.child_state,
  public.tasks, public.spend_items, public.task_progress, public.daily_state,
  public.spend_requests, public.spend_request_lines, public.transactions
  to authenticated;
grant update on public.profiles to authenticated;

-- Function EXECUTE: revoke on EVERY function currently in the public
-- schema (ours, legacy helpers, the linking-code oracle, anything added
-- by hand) from PUBLIC/anon/authenticated, then grant back only the
-- allowlist below. Security-definer RPCs run as their owner, so
-- internal helpers stay callable from inside them; column defaults use
-- pg_catalog builtins (gen_random_uuid/now), unaffected by this.
-- Unknown views/materialized views/sequences in public likewise lose
-- all anon/authenticated/PUBLIC access.
do $$
declare
  r record;
begin
  for r in
    select p.oid::regprocedure as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind in ('f', 'p', 'a')
  loop
    execute format('revoke execute on function %s from public, anon, authenticated',
                   r.sig);
  end loop;
  for r in
    select c.relname, c.relkind
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('v', 'm', 'S')
  loop
    execute format('revoke all on %s public.%I from public, anon, authenticated',
                   case r.relkind when 'S' then 'sequence' else 'table' end,
                   r.relname);
  end loop;
end $$;

grant execute on function
  public.dada_is_member(uuid, text[], boolean),
  public.dada_my_role(uuid),
  public.dada_can_see_profile(uuid),
  public.dada_my_family_id(),
  public.dada_is_parent(),
  public.dada_is_active_member(),
  public.dada_child_in_my_family(uuid),
  public.current_family_id(),
  public.is_family_child(uuid),
  public.dada_create_family(text, text, text),
  public.dada_join_family(text, text, text, text, text),
  public.dada_create_additional_family(text),
  public.dada_join_additional_family(text, text),
  public.dada_my_memberships(),
  public.dada_rename_family(uuid, text),
  public.dada_set_pocket_label(uuid, text),
  public.dada_confirm_member(uuid, uuid),
  public.dada_decline_member(uuid, uuid),
  public.dada_confirm_child(uuid, uuid),
  public.dada_decline_child(uuid, uuid),
  public.dada_rotate_linking_code(uuid),
  public.dada_remove_member(uuid, uuid),
  public.dada_delete_child_account(uuid, uuid),
  public.dada_remove_coparent(uuid, uuid),
  public.dada_leave_family(uuid),
  public.dada_delete_my_account(),
  public.dada_apply_interest(uuid, date, uuid),
  public.dada_move_savings(uuid, int, text, uuid),
  public.dada_earn(uuid, uuid, date, uuid),
  public.dada_unearn(uuid, uuid, date, uuid),
  public.dada_add_strike(uuid, date, uuid),
  public.dada_reset_strikes(uuid, date, uuid),
  public.dada_create_spend_request(jsonb, uuid),
  public.dada_approve_request(uuid, uuid),
  public.dada_deny_request(uuid, uuid),
  public.dada_add_task(text, text, int, int, uuid),
  public.dada_update_task(uuid, text, text, int, int, uuid),
  public.dada_delete_task(uuid, uuid),
  public.dada_reorder_tasks(uuid[], uuid),
  public.dada_add_spend_item(text, text, int, text, int, uuid),
  public.dada_update_spend_item(uuid, text, text, int, text, int, boolean, uuid),
  public.dada_delete_spend_item(uuid, uuid),
  public.dada_set_vault_cap(int, uuid),
  public.dada_reset_economy(uuid),
  public.dada_payout_pending(uuid, uuid),
  public.dada_gift_bucks(uuid, int, text, uuid)
  to authenticated;

alter table public.profiles replica identity full;
alter table public.memberships replica identity full;
alter table public.spend_requests replica identity full;
alter table public.child_state replica identity full;
-- Instant updates (Dec 11): deletes must carry family_id/child_id so
-- realtime filters still match the old row.
alter table public.family_state replica identity full;
alter table public.tasks replica identity full;
alter table public.spend_items replica identity full;
alter table public.task_progress replica identity full;
alter table public.daily_state replica identity full;
alter table public.transactions replica identity full;

-- Realtime (idempotent): RLS above still applies to realtime events, so
-- a subscriber only ever hears about rows they could SELECT — no
-- cross-family leakage. families: name/code changes for grown-ups;
-- memberships: confirm/decline/remove/leave + pocket labels;
-- daily_state/task_progress: strikes + task counts (the Dec 11
-- "strikes need a reload" fix); family_state: vault; tasks/
-- spend_items: catalog edits; transactions: history. spend_request_
-- lines stay out — the spend_requests row event covers the request.
do $$
declare
  t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array[
      'spend_requests', 'child_state', 'profiles', 'memberships', 'families',
      'family_state', 'tasks', 'spend_items', 'task_progress',
      'daily_state', 'transactions'
    ] loop
      if not exists (
        select 1 from pg_publication_tables
        where pubname = 'supabase_realtime' and schemaname = 'public'
          and tablename = t
      ) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end $$;

-- ==== SHARED-FINAL-STATE-END ====

commit;

-- After running, verify (optional, separate query):
--   select proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--    where n.nspname = 'public' and proname like 'dada\_%' order by 1;
--   -- expect the dada_* RPCs/helpers listed, no error above.
--   select f.name, m.role, m.link_status, count(*)
--     from public.memberships m join public.families f on f.id = m.family_id
--    group by 1, 2, 3 order by 1, 2;
--   -- expect your family, named, with everyone in their current role.


-- Cron payday final state (Dec 15, 2026): see
-- repair-2026-12-15-cron-payday.sql for the paste. Summary: pg_cron
-- job dada-payday-hourly (0 * * * *) calls internal
-- dada_cron_payday() (execute revoked from public/anon/authenticated)
-- paying eligible pending + savings interest per family-local clock;
-- lazy client path remains backup, no double-pay.
