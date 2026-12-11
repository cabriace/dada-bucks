-- ============================================================================
-- Dada Bucks migration — 2026-12-10 — accounts + security hardening
-- ----------------------------------------------------------------------------
-- WHAT THIS DOES
--   * Family admin model: the founding parent (role 'parent') is the
--     admin. Co-parents joining by linking code now land PENDING like
--     children and need the admin's yes (children need any grown-up's);
--     nobody joins on the code alone. The admin can remove a co-parent
--     account entirely (dada_remove_coparent), e.g. a stranger accepted
--     by mistake through a leaked code. Existing active co-parents are
--     unaffected.
--   * Co-parent permissions: anything the admin set up, a co-parent
--     cannot change or delete. Vault max + Reset Bucks & history are
--     ADMIN-ONLY (dada_set_vault_cap / dada_reset_economy require the
--     founding parent). Tasks/treats gain created_by (backfilled to the
--     family admin for existing rows; NULL — e.g. creator later removed
--     — counts as admin-owned): co-parents add their own and edit/delete
--     only their own; the admin edits/deletes all. Strike reset and
--     removing a child stay open to co-parents.
--   * Role-aware Row Level Security: pending members (child or co-parent)
--     see only their own profile; active children can read only their
--     own state/requests/
--     history plus the family catalog and vault; the linking code and
--     family profile list (incl. phone numbers) are grown-up-only.
--   * All economy/account WRITES move into security-definer RPC functions
--     that check the caller's role server-side and run as single Postgres
--     transactions with row locks (no more client read-modify-write races:
--     double-approve, double pending request, double interest credit).
--   * Direct INSERT/UPDATE/DELETE on economy tables is revoked from the
--     `authenticated` role; profile edits stay direct but own-row-only and
--     a trigger forbids changing id/family_id/role/link_status.
--   * New families get 8-character linking codes (existing 6-character
--     codes keep working); join attempts are throttled per account;
--     grown-ups can rotate the linking code.
--   * Account deletion RPCs (grown-up deletes own account with a
--     sole-grown-up guard; grown-up removes a child account, returning
--     the child's Bucks to the vault). Deleting the auth.users row
--     cascades: profiles.id -> auth.users ON DELETE CASCADE, and
--     child_state/task_progress/daily_state/spend_requests/transactions
--     all cascade from profiles (see schema.sql).
--   * Extra CHECK constraints (added NOT VALID so existing rows are not
--     re-checked; they still apply to every new write) and a partial
--     unique index enforcing ONE pending spend request per child.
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
--   Preflight: the first block refuses to run if a child somehow has more
--   than one pending spend request (the unique index would fail). If it
--   stops there, approve/deny the extra requests in the app and re-run.
--   Optional preflight you can run first, separately:
--     select child_id, count(*) from public.spend_requests
--      where status = 'pending' group by child_id having count(*) > 1;
--     -- expect: 0 rows
--
-- ROLLBACK / LIMITS (honest notes)
--   * This file has NOT been tested against a live database; it was
--     written and reviewed against schema.sql. The transaction wrapper is
--     the safety net: failure = no change.
--   * There is no automatic rollback script. Rolling back would mean
--     re-running the policy/grant section of schema.sql and dropping the
--     dada_* functions; existing data and linking codes are untouched by
--     this migration either way. Account deletions performed through the
--     new RPCs are, by design, not reversible.
--   * Do NOT re-run schema.sql after this migration: it would recreate
--     the permissive Dec 9 policies/grants alongside these.
--   * Email codes are a dashboard setting, not SQL: the client supports
--     sign-up confirmation + password reset by emailed 6-digit code.
--     Turning that on needs Confirm email ON, {{ .Token }} in the
--     'Confirm signup' / 'Reset password' templates, and custom SMTP for
--     delivery beyond team addresses — exact steps in README. Existing
--     accounts are unaffected either way.
-- ============================================================================

begin;

-- ----------------------------------------------------------------------------
-- Preflight: one pending request per child must already hold.
-- ----------------------------------------------------------------------------
do $$
begin
  if exists (
    select 1 from public.spend_requests
    where status = 'pending'
    group by child_id having count(*) > 1
  ) then
    raise exception 'Preflight failed: a child has more than one pending spend request. Approve or deny the extras in the app, then re-run this migration.';
  end if;
end $$;

-- Savings columns (in case this runs on a pre-savings database).
alter table public.child_state
  add column if not exists savings int not null default 0 check (savings >= 0);
alter table public.child_state
  add column if not exists interest_through date;
alter table public.family_state
  add column if not exists vault_cap int not null default 1000 check (vault_cap > 0);

-- Catalog ownership (co-parent permissions). created_by points at the
-- grown-up who made the task/treat; ON DELETE SET NULL so removing a
-- co-parent never cascade-deletes their tasks/treats — the row stays,
-- and a NULL creator counts as admin-owned from then on. Existing rows
-- (the seeded lists and anything added before this migration) are
-- backfilled to the family admin, so they are admin-owned too.
alter table public.tasks
  add column if not exists created_by uuid
    references public.profiles on delete set null;
alter table public.spend_items
  add column if not exists created_by uuid
    references public.profiles on delete set null;
update public.tasks t
  set created_by = (
    select p.id from public.profiles p
    where p.family_id = t.family_id and p.role = 'parent'
    order by p.created_at limit 1)
  where t.created_by is null;
update public.spend_items s
  set created_by = (
    select p.id from public.profiles p
    where p.family_id = s.family_id and p.role = 'parent'
    order by p.created_at limit 1)
  where s.created_by is null;

-- Backfill any state rows a pre-migration partial failure may have
-- missed, and repair a legacy vault that exceeds its cap (raise the cap
-- to cover Bucks already out there; balances themselves are untouched).
insert into public.family_state (family_id, vault, vault_cap)
  select id, 1000, 1000 from public.families
  on conflict (family_id) do nothing;
insert into public.child_state (child_id, balance)
  select id, 0 from public.profiles
  where role = 'child' and link_status = 'active'
  on conflict (child_id) do nothing;
update public.family_state fs
  set vault_cap = greatest(fs.vault_cap, fs.vault + coalesce((
    select sum(cs.balance + cs.savings) from public.child_state cs
    join public.profiles pr on pr.id = cs.child_id
    where pr.family_id = fs.family_id and pr.role = 'child'), 0))
  where fs.vault > fs.vault_cap;

-- Join-attempt throttling (only the security-definer join RPC touches it).
create table if not exists public.join_attempts (
  user_id      uuid primary key references auth.users on delete cascade,
  attempts     int not null default 0,
  window_start timestamptz not null default now(),
  locked_until timestamptz
);
alter table public.join_attempts enable row level security;
-- No policies on purpose: authenticated/anon get nothing; RPC owner only.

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

-- The caller's profile row, or raise. p_active_only also requires the
-- link to be confirmed (pending members get nothing but their profile).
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
  if p_active_only and prof.link_status <> 'active' then
    raise exception 'This account still needs to be confirmed by the family.';
  end if;
  return prof;
end;
$$;

create or replace function public.dada_require_parent()
returns public.profiles
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  prof public.profiles;
begin
  prof := public.dada_my_profile(true);
  if prof.role not in ('parent', 'coparent') then
    raise exception 'Only a grown-up can do that.';
  end if;
  return prof;
end;
$$;

-- The family ADMIN: the founding parent. Approves co-parents and can
-- remove a co-parent account. Co-parents do not pass this check.
create or replace function public.dada_require_admin()
returns public.profiles
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  prof public.profiles;
begin
  prof := public.dada_my_profile(true);
  if prof.role <> 'parent' then
    raise exception 'Only the family admin can do that.';
  end if;
  return prof;
end;
$$;

-- The child must be an ACTIVE child in the caller's family.
create or replace function public.dada_require_family_child(p_family_id uuid, p_child_id uuid)
returns public.profiles
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  child public.profiles;
begin
  select * into child from public.profiles
  where id = p_child_id and family_id = p_family_id
    and role = 'child' and link_status = 'active';
  if not found then
    raise exception 'That child is not linked to your family.';
  end if;
  return child;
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

-- Serialize all mutations within one family (deadlock/race guard).
-- Taken first in every economy/account RPC; released at transaction end.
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

-- Policy helpers (granted to authenticated below; RLS needs EXECUTE).
create or replace function public.dada_my_family_id()
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select family_id from public.profiles
  where id = auth.uid() and link_status = 'active';
$$;

create or replace function public.dada_is_parent()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and link_status = 'active'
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
    select 1 from public.profiles
    where id = auth.uid() and link_status = 'active' and family_id is not null
  );
$$;

-- True when p_child is an active child in the caller's family.
create or replace function public.dada_child_in_my_family(p_child uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = p_child and role = 'child' and link_status = 'active'
      and family_id = public.dada_my_family_id()
  );
$$;

-- Legacy helpers kept for compatibility, tightened to active members.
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

-- Create a family + founding parent profile + seed lists, atomically.
create or replace function public.dada_create_family(p_display_name text, p_phone text)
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

  v_code := public.dada_unique_linking_code(8);
  insert into public.families (linking_code) values (v_code)
    returning id into v_family_id;

  insert into public.profiles (id, family_id, role, display_name, phone, link_status)
  values (v_uid, v_family_id, 'parent', left(v_name, 60),
          nullif(left(trim(coalesce(p_phone, '')), 30), ''), 'active');

  insert into public.family_state (family_id, vault, vault_cap)
  values (v_family_id, 1000, 1000);

  insert into public.tasks (family_id, name, icon, payout, daily_max, sort) values
    (v_family_id, 'Clean up after yourself', '🧸', 2, 5, 0),
    (v_family_id, 'Make bed', '🛏️', 3, 1, 1),
    (v_family_id, 'Workbook page', '📚', 5, 7, 2),
    (v_family_id, 'Read a page', '📖', 3, 7, 3),
    (v_family_id, 'Help with laundry', '🧺', 3, 3, 4),
    (v_family_id, 'Pooper scoop', '💩', 10, 1, 5),
    (v_family_id, 'Wash dishes', '🍽️', 2, 3, 6),
    (v_family_id, 'Wipe table', '🧽', 2, 5, 7),
    (v_family_id, 'Wash hands', '🧼', 1, 10, 8),
    (v_family_id, 'Brush teeth AM', '☀️', 5, 1, 9),
    (v_family_id, 'Brush teeth PM', '🌙', 5, 1, 10);

  insert into public.spend_items (family_id, name, icon, price, unit_label, max_qty) values
    (v_family_id, 'Watch a movie', '🎬', 40, 'each', null),
    (v_family_id, 'Watch TV episode', '📺', 20, 'each', null),
    (v_family_id, 'iPad time', '📱', 1, 'per minute', 30),
    (v_family_id, 'Junk food', '🍟', 5, 'per serving', null),
    (v_family_id, 'Games', '🎮', 20, 'per 30 minutes', null);

  -- Seeded lists belong to the founding admin (co-parent permissions).
  update public.tasks set created_by = v_uid where family_id = v_family_id;
  update public.spend_items set created_by = v_uid where family_id = v_family_id;

  return jsonb_build_object('ok', true, 'code', v_code, 'family_id', v_family_id);
end;
$$;

-- Join a family by linking code. BOTH children and co-parents land
-- pending: children need any grown-up's yes, co-parents the admin's.
-- Wrong codes RETURN {ok:false} instead of raising, so the throttle
-- counter commits (a raised exception would roll it back).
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
  att public.join_attempts;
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

  insert into public.join_attempts (user_id) values (v_uid)
    on conflict (user_id) do nothing;
  select * into att from public.join_attempts where user_id = v_uid for update;
  if att.locked_until is not null and att.locked_until > now() then
    return jsonb_build_object('ok', false,
      'reason', 'Too many tries with that code — wait a while and try again, or ask a grown-up to check the code.');
  end if;
  if att.window_start < now() - interval '1 hour' then
    update public.join_attempts
      set attempts = 0, window_start = now(), locked_until = null
      where user_id = v_uid;
    att.attempts := 0;
  end if;

  select id into v_family_id from public.families
    where linking_code = upper(trim(coalesce(p_code, '')));
  if v_family_id is null then
    update public.join_attempts
      set attempts = att.attempts + 1,
          locked_until = case when att.attempts + 1 >= 10
                              then now() + interval '1 hour' else null end
      where user_id = v_uid;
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
  insert into public.profiles (id, family_id, role, display_name, avatar, phone, link_status)
  values (v_uid, v_family_id, p_role, left(v_name, 60), v_avatar,
          nullif(left(trim(coalesce(p_phone, '')), 30), ''), 'pending');

  delete from public.join_attempts where user_id = v_uid;
  return jsonb_build_object('ok', true, 'family_id', v_family_id,
    'link_status', 'pending');
end;
$$;

-- Confirm a pending member. Children: any active grown-up may approve.
-- Co-parents: ONLY the family admin, so a leaked linking code can never
-- quietly add another grown-up to the family.
create or replace function public.dada_confirm_member(p_member_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  target public.profiles;
begin
  prof := public.dada_require_parent();
  perform public.dada_family_lock(prof.family_id);
  select * into target from public.profiles
    where id = p_member_id and family_id = prof.family_id
      and role in ('child', 'coparent') and link_status = 'pending'
    for update;
  if not found then
    raise exception 'That link request is no longer waiting.';
  end if;
  if target.role = 'coparent' and prof.role <> 'parent' then
    raise exception 'Only the family admin can approve a co-parent.';
  end if;
  update public.profiles set link_status = 'active' where id = p_member_id;
  if target.role = 'child' then
    insert into public.child_state (child_id, balance) values (p_member_id, 0)
      on conflict (child_id) do nothing;
  end if;
  return jsonb_build_object('ok', true, 'role', target.role);
end;
$$;

-- Decline = delete the profile row only; the auth account remains and
-- would need the linking code again to re-apply (and another yes).
create or replace function public.dada_decline_member(p_member_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  target public.profiles;
begin
  prof := public.dada_require_parent();
  perform public.dada_family_lock(prof.family_id);
  select * into target from public.profiles
    where id = p_member_id and family_id = prof.family_id
      and role in ('child', 'coparent') and link_status = 'pending'
    for update;
  if not found then
    raise exception 'That link request is no longer waiting.';
  end if;
  if target.role = 'coparent' and prof.role <> 'parent' then
    raise exception 'Only the family admin can decline a co-parent.';
  end if;
  delete from public.profiles where id = p_member_id;
  return jsonb_build_object('ok', true, 'role', target.role);
end;
$$;

-- Back-compat child-only wrappers (older client builds).
create or replace function public.dada_confirm_child(p_child_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.profiles
                 where id = p_child_id and role = 'child') then
    raise exception 'That link request is no longer waiting.';
  end if;
  return public.dada_confirm_member(p_child_id);
end;
$$;

create or replace function public.dada_decline_child(p_child_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.profiles
                 where id = p_child_id and role = 'child') then
    raise exception 'That link request is no longer waiting.';
  end if;
  return public.dada_decline_member(p_child_id);
end;
$$;

create or replace function public.dada_rotate_linking_code()
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  v_code text;
begin
  prof := public.dada_require_parent();
  perform public.dada_family_lock(prof.family_id);
  v_code := public.dada_unique_linking_code(8);
  update public.families set linking_code = v_code where id = prof.family_id;
  return jsonb_build_object('ok', true, 'code', v_code);
end;
$$;

-- Delete the caller's own account.
--   * Alone in the family: family + account are deleted.
--   * Co-parent with another grown-up present: account deleted, family stays.
--   * Founding parent with other members, or the only grown-up while
--     children are linked: refused (whole-family deletion is a separate
--     product decision, not a silent side effect).
--   * Child (no UI button; RPC completeness): Bucks return to the vault.
create or replace function public.dada_delete_my_account()
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  v_others int;
  v_children int;
  v_other_grownups int;
  cs public.child_state;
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
  perform public.dada_family_lock(prof.family_id);
  select count(*) into v_others from public.profiles
    where family_id = prof.family_id and id <> prof.id;
  select count(*) into v_children from public.profiles
    where family_id = prof.family_id and role = 'child';
  select count(*) into v_other_grownups from public.profiles
    where family_id = prof.family_id and id <> prof.id
      and role in ('parent', 'coparent') and link_status = 'active';

  if prof.role = 'parent' and v_others > 0 then
    raise exception 'Other family members are still linked. Remove them first, or keep this account — deleting the whole family is not something this button does.';
  end if;
  if prof.role in ('parent', 'coparent') and v_children > 0 and v_other_grownups = 0 then
    raise exception 'You are the only grown-up linked to your kids, so this account cannot be deleted yet.';
  end if;

  if prof.role = 'child' and prof.family_id is not null then
    perform 1 from public.family_state where family_id = prof.family_id for update;
    select * into cs from public.child_state where child_id = prof.id for update;
    if found and (cs.balance + cs.savings) > 0 then
      update public.family_state set vault = vault + cs.balance + cs.savings
        where family_id = prof.family_id;
    end if;
  end if;

  if v_others = 0 and prof.family_id is not null then
    delete from public.families where id = prof.family_id;
  end if;
  delete from auth.users where id = prof.id;  -- cascades profile + child rows
  return jsonb_build_object('ok', true);
end;
$$;

-- Grown-up removes a child account entirely; the child's Bucks
-- (spend + savings) return to the vault so the family total is preserved.
create or replace function public.dada_delete_child_account(p_child_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  child public.profiles;
  cs public.child_state;
begin
  prof := public.dada_require_parent();
  perform public.dada_family_lock(prof.family_id);
  select * into child from public.profiles
    where id = p_child_id and family_id = prof.family_id and role = 'child'
    for update;
  if not found then
    raise exception 'That child is not linked to your family.';
  end if;
  perform 1 from public.family_state where family_id = prof.family_id for update;
  select * into cs from public.child_state where child_id = p_child_id for update;
  if found and (cs.balance + cs.savings) > 0 then
    update public.family_state set vault = vault + cs.balance + cs.savings
      where family_id = prof.family_id;
  end if;
  delete from auth.users where id = p_child_id;  -- cascades profile + child rows
  return jsonb_build_object('ok', true);
end;
$$;

-- Family ADMIN removes a co-parent account entirely — e.g. a stranger
-- who joined through a leaked linking code and was accepted by mistake.
-- Deletes the auth.users row (cascades the profile), so they cannot sign
-- back in or re-apply without the code AND a fresh admin yes. The admin
-- cannot be removed this way, and co-parents cannot remove each other.
-- (Client then offers to rotate the linking code, which they knew.)
create or replace function public.dada_remove_coparent(p_member_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  target public.profiles;
begin
  prof := public.dada_require_admin();
  if p_member_id = prof.id then
    raise exception 'You cannot remove your own admin account here.';
  end if;
  perform public.dada_family_lock(prof.family_id);
  select * into target from public.profiles
    where id = p_member_id and family_id = prof.family_id and role = 'coparent'
    for update;
  if not found then
    raise exception 'That co-parent is not linked to your family.';
  end if;
  delete from auth.users where id = p_member_id;  -- cascades profile
  return jsonb_build_object('ok', true);
end;
$$;

-- ----------------------------------------------------------------------------
-- Economy RPCs (single transactions, row locks, server-side role checks)
-- Lock order where both are needed: family_state, then child_state.
-- ----------------------------------------------------------------------------

create or replace function public.dada_apply_interest(p_child_id uuid, p_today date)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  cs public.child_state;
  v_vault int;
  v_days int;
  v_savings int;
  v_paid int := 0;
  v_pay int;
  i int;
begin
  prof := public.dada_my_profile(true);
  perform public.dada_family_lock(prof.family_id);
  if prof.role = 'child' then
    if p_child_id <> prof.id then
      raise exception 'You can only check your own savings.';
    end if;
  else
    perform public.dada_require_family_child(prof.family_id, p_child_id);
  end if;
  p_today := public.dada_check_day(p_today);

  select vault into v_vault from public.family_state
    where family_id = prof.family_id for update;
  if not found then
    return jsonb_build_object('ok', true, 'paid', 0);
  end if;
  select * into cs from public.child_state where child_id = p_child_id for update;
  if not found then
    return jsonb_build_object('ok', true, 'paid', 0);
  end if;
  if cs.interest_through is null then
    update public.child_state set interest_through = p_today where child_id = p_child_id;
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
    where child_id = p_child_id;
  if v_paid > 0 then
    update public.family_state set vault = v_vault where family_id = prof.family_id;
    insert into public.transactions (family_id, child_id, amount, label)
    values (prof.family_id, p_child_id, v_paid, 'Savings interest 🌱');
  end if;
  return jsonb_build_object('ok', true, 'paid', v_paid);
end;
$$;

create or replace function public.dada_move_savings(
  p_child_id uuid, p_amount int, p_direction text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  cs public.child_state;
begin
  prof := public.dada_my_profile(true);
  perform public.dada_family_lock(prof.family_id);
  if prof.role = 'child' then
    if p_child_id <> prof.id then
      raise exception 'You can only move your own Bucks.';
    end if;
  else
    perform public.dada_require_family_child(prof.family_id, p_child_id);
  end if;
  if p_amount is null or p_amount <= 0 then
    raise exception 'Pick how many Bucks first!';
  end if;
  if p_direction not in ('in', 'out') then
    raise exception 'That savings move does not make sense.';
  end if;
  select * into cs from public.child_state where child_id = p_child_id for update;
  if not found then
    raise exception 'That savings account is not open yet.';
  end if;
  if exists (select 1 from public.spend_requests
             where child_id = p_child_id and status = 'pending') then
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
      where child_id = p_child_id;
    insert into public.transactions (family_id, child_id, amount, label)
    values (prof.family_id, p_child_id, -p_amount, 'Put into savings 🐷');
  else
    if p_amount > cs.savings then
      raise exception 'You only have % Bucks in savings.', cs.savings;
    end if;
    update public.child_state
      set balance = balance + p_amount, savings = savings - p_amount
      where child_id = p_child_id;
    insert into public.transactions (family_id, child_id, amount, label)
    values (prof.family_id, p_child_id, p_amount, 'Took out of savings 🐷');
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.dada_earn(p_child_id uuid, p_task_id uuid, p_day date)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  task public.tasks;
  daily public.daily_state;
  v_count int;
  v_vault int;
begin
  prof := public.dada_require_parent();
  perform public.dada_family_lock(prof.family_id);
  perform public.dada_require_family_child(prof.family_id, p_child_id);
  p_day := public.dada_check_day(p_day);

  select * into task from public.tasks
    where id = p_task_id and family_id = prof.family_id and active;
  if not found then
    raise exception 'Task not found.';
  end if;

  insert into public.daily_state (child_id, day) values (p_child_id, p_day)
    on conflict (child_id, day) do nothing;
  select * into daily from public.daily_state
    where child_id = p_child_id and day = p_day for update;
  if daily.forfeited or daily.strikes >= 3 then
    raise exception 'No more earning today — 3 strikes. A grown-up can reset strikes.';
  end if;

  insert into public.task_progress (child_id, task_id, day, count)
    values (p_child_id, p_task_id, p_day, 0)
    on conflict (child_id, task_id, day) do nothing;
  select count into v_count from public.task_progress
    where child_id = p_child_id and task_id = p_task_id and day = p_day for update;
  if v_count >= task.daily_max then
    raise exception 'All done for today! 🎉';
  end if;

  select vault into v_vault from public.family_state
    where family_id = prof.family_id for update;
  if not found then
    raise exception 'The vault is not set up yet.';
  end if;
  if v_vault < task.payout then
    raise exception 'The vault is empty!';
  end if;
  perform 1 from public.child_state where child_id = p_child_id for update;
  if not found then
    raise exception 'That child''s stash is not open yet.';
  end if;

  update public.task_progress set count = v_count + 1
    where child_id = p_child_id and task_id = p_task_id and day = p_day;
  update public.family_state set vault = vault - task.payout
    where family_id = prof.family_id;
  update public.child_state set balance = balance + task.payout
    where child_id = p_child_id;
  update public.daily_state set earned_today = earned_today + task.payout
    where child_id = p_child_id and day = p_day;
  insert into public.transactions (family_id, child_id, amount, label)
  values (prof.family_id, p_child_id, task.payout, task.name);
  return jsonb_build_object('ok', true, 'payout', task.payout);
end;
$$;

create or replace function public.dada_unearn(p_child_id uuid, p_task_id uuid, p_day date)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  task public.tasks;
  v_count int;
  v_balance int;
begin
  prof := public.dada_require_parent();
  perform public.dada_family_lock(prof.family_id);
  perform public.dada_require_family_child(prof.family_id, p_child_id);
  p_day := public.dada_check_day(p_day);

  select * into task from public.tasks
    where id = p_task_id and family_id = prof.family_id and active;
  if not found then
    raise exception 'Task not found.';
  end if;

  if exists (select 1 from public.daily_state
             where child_id = p_child_id and day = p_day and forfeited) then
    raise exception 'Today’s earnings were already forfeited — nothing to undo.';
  end if;
  select count into v_count from public.task_progress
    where child_id = p_child_id and task_id = p_task_id and day = p_day for update;
  if not found or v_count <= 0 then
    raise exception 'Nothing to undo.';
  end if;

  perform 1 from public.family_state where family_id = prof.family_id for update;
  select balance into v_balance from public.child_state
    where child_id = p_child_id for update;
  if not found or v_balance < task.payout then
    raise exception 'Those Bucks were already spent — cannot undo.';
  end if;

  update public.task_progress set count = v_count - 1
    where child_id = p_child_id and task_id = p_task_id and day = p_day;
  update public.family_state set vault = vault + task.payout
    where family_id = prof.family_id;
  update public.child_state set balance = balance - task.payout
    where child_id = p_child_id;
  insert into public.daily_state (child_id, day, earned_today)
    values (p_child_id, p_day, 0)
    on conflict (child_id, day) do update
      set earned_today = greatest(0, public.daily_state.earned_today - task.payout);
  insert into public.transactions (family_id, child_id, amount, label)
  values (prof.family_id, p_child_id, -task.payout, 'Undo: ' || task.name);
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.dada_add_strike(p_child_id uuid, p_day date)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  daily public.daily_state;
  v_forfeited int := 0;
  v_balance int;
begin
  prof := public.dada_require_parent();
  perform public.dada_family_lock(prof.family_id);
  perform public.dada_require_family_child(prof.family_id, p_child_id);
  p_day := public.dada_check_day(p_day);

  insert into public.daily_state (child_id, day) values (p_child_id, p_day)
    on conflict (child_id, day) do nothing;
  select * into daily from public.daily_state
    where child_id = p_child_id and day = p_day for update;
  if daily.strikes >= 3 then
    raise exception 'Already at 3 strikes today.';
  end if;
  daily.strikes := daily.strikes + 1;

  if daily.strikes >= 3 and not daily.forfeited then
    perform 1 from public.family_state where family_id = prof.family_id for update;
    select balance into v_balance from public.child_state
      where child_id = p_child_id for update;
    v_forfeited := least(daily.earned_today, coalesce(v_balance, 0));
    if v_forfeited > 0 then
      update public.child_state set balance = balance - v_forfeited
        where child_id = p_child_id;
      update public.family_state set vault = vault + v_forfeited
        where family_id = prof.family_id;
      insert into public.transactions (family_id, child_id, amount, label)
      values (prof.family_id, p_child_id, -v_forfeited,
              'Strike 3 — today''s earnings forfeited');
    end if;
    daily.forfeited := true;
  end if;

  update public.daily_state
    set strikes = daily.strikes, forfeited = daily.forfeited,
        earned_today = greatest(0, daily.earned_today - v_forfeited)
    where child_id = p_child_id and day = p_day;
  return jsonb_build_object('ok', true, 'strikes', daily.strikes,
                            'forfeited_amount', v_forfeited);
end;
$$;

create or replace function public.dada_reset_strikes(p_child_id uuid, p_day date)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
begin
  prof := public.dada_require_parent();
  perform public.dada_family_lock(prof.family_id);
  perform public.dada_require_family_child(prof.family_id, p_child_id);
  p_day := public.dada_check_day(p_day);
  insert into public.daily_state (child_id, day, strikes, forfeited)
    values (p_child_id, p_day, 0, false)
    on conflict (child_id, day) do update set strikes = 0, forfeited = false;
  return jsonb_build_object('ok', true);
end;
$$;

-- Child checkout. Prices/names always come from spend_items, never the client.
create or replace function public.dada_create_spend_request(p_lines jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  elem jsonb;
  v_total bigint;
  v_balance int;
  v_request_id uuid;
  v_agg_count int;
  v_item_count int;
begin
  prof := public.dada_my_profile(true);
  if prof.role <> 'child' then
    raise exception 'Only a child can send a spend request.';
  end if;
  perform public.dada_family_lock(prof.family_id);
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
    where child_id = prof.id for update;
  if not found then
    raise exception 'Your Bucks are not open yet.';
  end if;
  if exists (select 1 from public.spend_requests
             where child_id = prof.id and status = 'pending') then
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
    on si.id = agg.item_id and si.family_id = prof.family_id
  where agg.qty > 0 and (si.max_qty is null or agg.qty <= si.max_qty);

  if v_item_count <> v_agg_count or v_total <= 0 then
    raise exception 'One of those treats is not available, or over its max — check your list.';
  end if;
  if v_total > v_balance then
    raise exception 'That costs % DB but you have % DB.', v_total, v_balance;
  end if;

  begin
    insert into public.spend_requests (family_id, child_id, status)
    values (prof.family_id, prof.id, 'pending')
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
    on si.id = agg.item_id and si.family_id = prof.family_id;

  return jsonb_build_object('ok', true, 'total', v_total, 'request_id', v_request_id);
end;
$$;

create or replace function public.dada_approve_request(p_request_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  req public.spend_requests;
  v_total bigint;
  v_balance int;
  line record;
begin
  prof := public.dada_require_parent();
  perform public.dada_family_lock(prof.family_id);
  select * into req from public.spend_requests
    where id = p_request_id and family_id = prof.family_id for update;
  if not found or req.status <> 'pending' then
    raise exception 'No pending request.';
  end if;
  perform public.dada_require_family_child(prof.family_id, req.child_id);

  select coalesce(sum(unit_price::bigint * qty), 0) into v_total
    from public.spend_request_lines where request_id = p_request_id;
  if v_total <= 0 then
    raise exception 'That request has nothing in it.';
  end if;

  perform 1 from public.family_state where family_id = prof.family_id for update;
  if not found then
    raise exception 'The vault is not set up yet.';
  end if;
  select balance into v_balance from public.child_state
    where child_id = req.child_id for update;
  if not found or v_total > v_balance then
    raise exception 'Balance changed — not enough Bucks to approve this.';
  end if;

  update public.child_state set balance = balance - v_total::int
    where child_id = req.child_id;
  update public.family_state set vault = vault + v_total::int
    where family_id = prof.family_id;
  for line in
    select item_name, unit_price, qty from public.spend_request_lines
    where request_id = p_request_id order by id
  loop
    insert into public.transactions (family_id, child_id, amount, label)
    values (prof.family_id, req.child_id, -(line.unit_price * line.qty),
            line.item_name || case when line.qty > 1 then ' ×' || line.qty else '' end);
  end loop;
  update public.spend_requests
    set status = 'approved', resolved_at = now() where id = p_request_id;
  return jsonb_build_object('ok', true, 'total', v_total);
end;
$$;

create or replace function public.dada_deny_request(p_request_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  req public.spend_requests;
begin
  prof := public.dada_require_parent();
  perform public.dada_family_lock(prof.family_id);
  select * into req from public.spend_requests
    where id = p_request_id and family_id = prof.family_id for update;
  if not found or req.status <> 'pending' then
    raise exception 'No pending request.';
  end if;
  update public.spend_requests
    set status = 'denied', resolved_at = now() where id = p_request_id;
  return jsonb_build_object('ok', true);
end;
$$;

-- Catalog admin. Grown-ups add their own tasks/treats (stamped with
-- created_by); editing/deleting is creator-or-admin only, so a
-- co-parent cannot change or delete what the admin set up. A NULL
-- created_by (creator removed, or a row the backfill could not assign)
-- counts as admin-owned.
create or replace function public.dada_add_task(
  p_name text, p_icon text, p_payout int, p_daily_max int)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  v_id uuid;
  v_sort int;
begin
  prof := public.dada_require_parent();
  if nullif(trim(coalesce(p_name, '')), '') is null
     or p_payout is null or p_payout < 1 or p_payout > 100000
     or p_daily_max is null or p_daily_max < 1 or p_daily_max > 1000 then
    raise exception 'A task needs a name, payout and daily max.';
  end if;
  select count(*) into v_sort from public.tasks
    where family_id = prof.family_id and active;
  insert into public.tasks (family_id, name, icon, payout, daily_max, sort, created_by)
  values (prof.family_id, left(trim(p_name), 80),
          left(coalesce(nullif(trim(coalesce(p_icon, '')), ''), '⭐'), 16),
          p_payout, p_daily_max, v_sort, prof.id)
  returning id into v_id;
  return jsonb_build_object('ok', true, 'id', v_id);
end;
$$;

create or replace function public.dada_update_task(
  p_id uuid, p_name text, p_icon text, p_payout int, p_daily_max int)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  v_created_by uuid;
begin
  prof := public.dada_require_parent();
  if (p_payout is not null and (p_payout < 1 or p_payout > 100000))
     or (p_daily_max is not null and (p_daily_max < 1 or p_daily_max > 1000)) then
    raise exception 'That payout or daily max does not look right.';
  end if;
  select created_by into v_created_by from public.tasks
    where id = p_id and family_id = prof.family_id;
  if not found then
    raise exception 'Task not found.';
  end if;
  if prof.role <> 'parent' and (v_created_by is null or v_created_by <> prof.id) then
    raise exception 'Only the grown-up who made that task (or the family admin) can change or delete it — ask them, or add your own.';
  end if;
  update public.tasks set
    name = coalesce(nullif(left(trim(coalesce(p_name, '')), 80), ''), name),
    icon = coalesce(nullif(left(trim(coalesce(p_icon, '')), 16), ''), icon),
    payout = coalesce(p_payout, payout),
    daily_max = coalesce(p_daily_max, daily_max)
  where id = p_id and family_id = prof.family_id;
  if not found then
    raise exception 'Task not found.';
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.dada_delete_task(p_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  v_created_by uuid;
begin
  prof := public.dada_require_parent();
  select created_by into v_created_by from public.tasks
    where id = p_id and family_id = prof.family_id;
  if not found then
    raise exception 'Task not found.';
  end if;
  if prof.role <> 'parent' and (v_created_by is null or v_created_by <> prof.id) then
    raise exception 'Only the grown-up who made that task (or the family admin) can change or delete it — ask them, or add your own.';
  end if;
  update public.tasks set active = false
    where id = p_id and family_id = prof.family_id;
  if not found then
    raise exception 'Task not found.';
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.dada_add_spend_item(
  p_name text, p_icon text, p_price int, p_unit_label text, p_max_qty int)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  v_id uuid;
begin
  prof := public.dada_require_parent();
  if nullif(trim(coalesce(p_name, '')), '') is null
     or p_price is null or p_price < 1 or p_price > 1000000
     or (p_max_qty is not null and (p_max_qty < 1 or p_max_qty > 1000)) then
    raise exception 'A treat needs a name and a price.';
  end if;
  insert into public.spend_items (family_id, name, icon, price, unit_label, max_qty, created_by)
  values (prof.family_id, left(trim(p_name), 80),
          left(coalesce(nullif(trim(coalesce(p_icon, '')), ''), '🎁'), 16),
          p_price,
          left(coalesce(nullif(trim(coalesce(p_unit_label, '')), ''), 'each'), 30),
          p_max_qty, prof.id)
  returning id into v_id;
  return jsonb_build_object('ok', true, 'id', v_id);
end;
$$;

create or replace function public.dada_update_spend_item(
  p_id uuid, p_name text, p_icon text, p_price int,
  p_unit_label text, p_max_qty int, p_clear_max_qty boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  v_created_by uuid;
begin
  prof := public.dada_require_parent();
  if (p_price is not null and (p_price < 1 or p_price > 1000000))
     or (p_max_qty is not null and (p_max_qty < 1 or p_max_qty > 1000)) then
    raise exception 'That price or max quantity does not look right.';
  end if;
  select created_by into v_created_by from public.spend_items
    where id = p_id and family_id = prof.family_id;
  if not found then
    raise exception 'Treat not found.';
  end if;
  if prof.role <> 'parent' and (v_created_by is null or v_created_by <> prof.id) then
    raise exception 'Only the grown-up who made that treat (or the family admin) can change or delete it — ask them, or add your own.';
  end if;
  update public.spend_items set
    name = coalesce(nullif(left(trim(coalesce(p_name, '')), 80), ''), name),
    icon = coalesce(nullif(left(trim(coalesce(p_icon, '')), 16), ''), icon),
    price = coalesce(p_price, price),
    unit_label = coalesce(nullif(left(trim(coalesce(p_unit_label, '')), 30), ''), unit_label),
    max_qty = case when coalesce(p_clear_max_qty, false) then null
                   else coalesce(p_max_qty, max_qty) end
  where id = p_id and family_id = prof.family_id;
  if not found then
    raise exception 'Treat not found.';
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.dada_delete_spend_item(p_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  v_created_by uuid;
begin
  prof := public.dada_require_parent();
  select created_by into v_created_by from public.spend_items
    where id = p_id and family_id = prof.family_id;
  if not found then
    raise exception 'Treat not found.';
  end if;
  if prof.role <> 'parent' and (v_created_by is null or v_created_by <> prof.id) then
    raise exception 'Only the grown-up who made that treat (or the family admin) can change or delete it — ask them, or add your own.';
  end if;
  delete from public.spend_items
    where id = p_id and family_id = prof.family_id;
  if not found then
    raise exception 'Treat not found.';
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- Vault max is ADMIN-ONLY: co-parents see it read-only.
create or replace function public.dada_set_vault_cap(p_new_cap int)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  fs public.family_state;
  v_out bigint;
  v_new_vault int;
begin
  prof := public.dada_require_admin();
  perform public.dada_family_lock(prof.family_id);
  if p_new_cap is null or p_new_cap < 1 or p_new_cap > 100000000 then
    raise exception 'The vault max needs to be at least 1 DB.';
  end if;
  select * into fs from public.family_state
    where family_id = prof.family_id for update;
  if not found then
    raise exception 'The vault is not set up yet.';
  end if;
  select fs.vault + coalesce(sum(cs.balance + cs.savings), 0) into v_out
  from public.child_state cs
  join public.profiles p on p.id = cs.child_id
  where p.family_id = prof.family_id and p.role = 'child';
  if p_new_cap < v_out then
    raise exception 'There are already % Bucks out there — the max can’t be lower than that.', v_out;
  end if;
  v_new_vault := fs.vault + (p_new_cap - v_out)::int;
  update public.family_state
    set vault = v_new_vault, vault_cap = p_new_cap
    where family_id = prof.family_id;
  return jsonb_build_object('ok', true, 'vault', v_new_vault, 'cap', p_new_cap);
end;
$$;

-- Reset Bucks & history is ADMIN-ONLY (it wipes the whole economy).
create or replace function public.dada_reset_economy()
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  prof public.profiles;
  fs public.family_state;
begin
  prof := public.dada_require_admin();
  perform public.dada_family_lock(prof.family_id);
  select * into fs from public.family_state
    where family_id = prof.family_id for update;
  if not found then
    raise exception 'The vault is not set up yet.';
  end if;
  delete from public.spend_requests where family_id = prof.family_id;
  delete from public.transactions where family_id = prof.family_id;
  delete from public.task_progress tp
    using public.profiles p
    where tp.child_id = p.id and p.family_id = prof.family_id;
  delete from public.daily_state ds
    using public.profiles p
    where ds.child_id = p.id and p.family_id = prof.family_id;
  update public.child_state cs
    set balance = 0, savings = 0, interest_through = null
    from public.profiles p
    where cs.child_id = p.id and p.family_id = prof.family_id;
  update public.family_state set vault = fs.vault_cap
    where family_id = prof.family_id;
  return jsonb_build_object('ok', true);
end;
$$;

-- ----------------------------------------------------------------------------
-- Profile column guard: direct profile updates (own row only, per RLS)
-- may change display_name / avatar / phone only. Security-definer RPCs
-- run as the function owner, not as `authenticated`, so confirm/decline/
-- delete still work; the SQL Editor (postgres) is likewise unaffected.
-- ----------------------------------------------------------------------------
-- NOTE: deliberately SECURITY INVOKER (the default): current_user is
-- 'authenticated' for direct API updates, but the function owner inside
-- security-definer RPCs, which is how confirm/decline stay allowed.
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
create unique index if not exists spend_requests_one_pending_per_child
  on public.spend_requests (child_id) where status = 'pending';
create index if not exists profiles_family_role_idx
  on public.profiles (family_id, role, link_status);
create index if not exists transactions_child_created_idx
  on public.transactions (child_id, created_at desc);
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
-- role-aware read policies. There are deliberately NO insert/delete
-- policies and no update policies except own-profile: all other writes
-- go through the RPCs above (which bypass RLS as security definer and
-- do their own role checks).
-- ----------------------------------------------------------------------------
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

drop policy if exists "families_select_own" on public.families;
drop policy if exists "families_insert" on public.families;
drop policy if exists "profiles_select" on public.profiles;
drop policy if exists "profiles_insert_own" on public.profiles;
drop policy if exists "profiles_update" on public.profiles;
drop policy if exists "profiles_delete_family" on public.profiles;
drop policy if exists "family_state_all" on public.family_state;
drop policy if exists "child_state_all" on public.child_state;
drop policy if exists "tasks_all" on public.tasks;
drop policy if exists "spend_items_all" on public.spend_items;
drop policy if exists "task_progress_all" on public.task_progress;
drop policy if exists "daily_state_all" on public.daily_state;
drop policy if exists "spend_requests_all" on public.spend_requests;
drop policy if exists "spend_request_lines_all" on public.spend_request_lines;
drop policy if exists "transactions_select" on public.transactions;
drop policy if exists "transactions_insert" on public.transactions;
drop policy if exists "transactions_delete" on public.transactions;

-- Re-running this file: drop the new policies too before recreating.
drop policy if exists "families_select_parent" on public.families;
drop policy if exists "profiles_select_own_or_parent" on public.profiles;
drop policy if exists "profiles_update_own" on public.profiles;
drop policy if exists "family_state_select_member" on public.family_state;
drop policy if exists "child_state_select" on public.child_state;
drop policy if exists "tasks_select_member" on public.tasks;
drop policy if exists "spend_items_select_member" on public.spend_items;
drop policy if exists "task_progress_select" on public.task_progress;
drop policy if exists "daily_state_select" on public.daily_state;
drop policy if exists "spend_requests_select" on public.spend_requests;
drop policy if exists "spend_request_lines_select" on public.spend_request_lines;
drop policy if exists "transactions_select_scoped" on public.transactions;

-- Linking code lives on families: grown-ups only.
create policy "families_select_parent" on public.families
  for select to authenticated
  using (public.dada_is_parent() and id = public.dada_my_family_id());

-- Own profile always (pending child/co-parent sees their waiting state
-- and nothing else: dada_is_parent()/dada_my_family_id() require
-- link_status='active', so a pending co-parent gets no family row, no
-- member list, no catalog/vault/state — verified against every policy
-- below, all of which gate on active membership);
-- active grown-ups see the whole family (link requests, members list).
-- Children never see other profiles, so phone numbers stay private.
create policy "profiles_select_own_or_parent" on public.profiles
  for select to authenticated
  using (id = auth.uid()
         or (public.dada_is_parent() and family_id = public.dada_my_family_id()));

create policy "profiles_update_own" on public.profiles
  for update to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

create policy "family_state_select_member" on public.family_state
  for select to authenticated
  using (public.dada_is_active_member()
         and family_id = public.dada_my_family_id());

create policy "child_state_select" on public.child_state
  for select to authenticated
  using ((child_id = auth.uid() and public.dada_is_active_member())
         or (public.dada_is_parent()
             and public.dada_child_in_my_family(child_id)));

create policy "tasks_select_member" on public.tasks
  for select to authenticated
  using (public.dada_is_active_member()
         and family_id = public.dada_my_family_id());

create policy "spend_items_select_member" on public.spend_items
  for select to authenticated
  using (public.dada_is_active_member()
         and family_id = public.dada_my_family_id());

create policy "task_progress_select" on public.task_progress
  for select to authenticated
  using ((child_id = auth.uid() and public.dada_is_active_member())
         or (public.dada_is_parent()
             and public.dada_child_in_my_family(child_id)));

create policy "daily_state_select" on public.daily_state
  for select to authenticated
  using ((child_id = auth.uid() and public.dada_is_active_member())
         or (public.dada_is_parent()
             and public.dada_child_in_my_family(child_id)));

create policy "spend_requests_select" on public.spend_requests
  for select to authenticated
  using ((child_id = auth.uid() and public.dada_is_active_member())
         or (public.dada_is_parent() and family_id = public.dada_my_family_id()));

create policy "spend_request_lines_select" on public.spend_request_lines
  for select to authenticated
  using (exists (
    select 1 from public.spend_requests r
    where r.id = request_id
      and ((r.child_id = auth.uid() and public.dada_is_active_member())
           or (public.dada_is_parent() and r.family_id = public.dada_my_family_id()))
  ));

create policy "transactions_select_scoped" on public.transactions
  for select to authenticated
  using ((child_id = auth.uid() and public.dada_is_active_member())
         or (public.dada_is_parent() and family_id = public.dada_my_family_id()));

-- ----------------------------------------------------------------------------
-- Grants: read-only tables for authenticated (+ own-profile update).
-- Everything else is revoked, including from PUBLIC and anon.
-- ----------------------------------------------------------------------------
revoke all on
  public.families, public.profiles, public.family_state, public.child_state,
  public.tasks, public.spend_items, public.task_progress, public.daily_state,
  public.spend_requests, public.spend_request_lines, public.transactions,
  public.join_attempts
  from public, anon, authenticated;

grant select on
  public.families, public.profiles, public.family_state, public.child_state,
  public.tasks, public.spend_items, public.task_progress, public.daily_state,
  public.spend_requests, public.spend_request_lines, public.transactions
  to authenticated;
grant update on public.profiles to authenticated;

-- Function EXECUTE: nothing for PUBLIC/anon; clients get the RPCs and
-- the policy helpers; internal helpers and the legacy code oracle get
-- no client grant at all.
revoke execute on function
  public.dada_new_linking_code(int),
  public.dada_unique_linking_code(int),
  public.dada_my_profile(boolean),
  public.dada_require_parent(),
  public.dada_require_admin(),
  public.dada_require_family_child(uuid, uuid),
  public.dada_check_day(date),
  public.dada_family_lock(uuid),
  public.dada_my_family_id(),
  public.dada_is_parent(),
  public.dada_is_active_member(),
  public.dada_child_in_my_family(uuid),
  public.current_family_id(),
  public.is_family_child(uuid),
  public.generate_linking_code(),
  public.family_id_for_code(text),
  public.dada_create_family(text, text),
  public.dada_join_family(text, text, text, text, text),
  public.dada_confirm_member(uuid),
  public.dada_decline_member(uuid),
  public.dada_confirm_child(uuid),
  public.dada_decline_child(uuid),
  public.dada_rotate_linking_code(),
  public.dada_delete_my_account(),
  public.dada_delete_child_account(uuid),
  public.dada_remove_coparent(uuid),
  public.dada_apply_interest(uuid, date),
  public.dada_move_savings(uuid, int, text),
  public.dada_earn(uuid, uuid, date),
  public.dada_unearn(uuid, uuid, date),
  public.dada_add_strike(uuid, date),
  public.dada_reset_strikes(uuid, date),
  public.dada_create_spend_request(jsonb),
  public.dada_approve_request(uuid),
  public.dada_deny_request(uuid),
  public.dada_add_task(text, text, int, int),
  public.dada_update_task(uuid, text, text, int, int),
  public.dada_delete_task(uuid),
  public.dada_add_spend_item(text, text, int, text, int),
  public.dada_update_spend_item(uuid, text, text, int, text, int, boolean),
  public.dada_delete_spend_item(uuid),
  public.dada_set_vault_cap(int),
  public.dada_reset_economy(),
  public.dada_guard_profile_update()
  from public, anon, authenticated;

grant execute on function
  public.dada_my_family_id(),
  public.dada_is_parent(),
  public.dada_is_active_member(),
  public.dada_child_in_my_family(uuid),
  public.current_family_id(),
  public.is_family_child(uuid),
  public.dada_create_family(text, text),
  public.dada_join_family(text, text, text, text, text),
  public.dada_confirm_member(uuid),
  public.dada_decline_member(uuid),
  public.dada_confirm_child(uuid),
  public.dada_decline_child(uuid),
  public.dada_rotate_linking_code(),
  public.dada_delete_my_account(),
  public.dada_delete_child_account(uuid),
  public.dada_remove_coparent(uuid),
  public.dada_apply_interest(uuid, date),
  public.dada_move_savings(uuid, int, text),
  public.dada_earn(uuid, uuid, date),
  public.dada_unearn(uuid, uuid, date),
  public.dada_add_strike(uuid, date),
  public.dada_reset_strikes(uuid, date),
  public.dada_create_spend_request(jsonb),
  public.dada_approve_request(uuid),
  public.dada_deny_request(uuid),
  public.dada_add_task(text, text, int, int),
  public.dada_update_task(uuid, text, text, int, int),
  public.dada_delete_task(uuid),
  public.dada_add_spend_item(text, text, int, text, int),
  public.dada_update_spend_item(uuid, text, text, int, text, int, boolean),
  public.dada_delete_spend_item(uuid),
  public.dada_set_vault_cap(int),
  public.dada_reset_economy()
  to authenticated;

alter table public.profiles replica identity full;
alter table public.spend_requests replica identity full;
alter table public.child_state replica identity full;

-- Realtime (idempotent): RLS above still applies to realtime events.
do $$
declare
  t text;
begin
  foreach t in array array['spend_requests', 'child_state', 'profiles'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

commit;

-- After running, verify (optional, separate query):
--   select proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--    where n.nspname = 'public' and proname like 'dada\_%' order by 1;
--   -- expect the dada_* RPCs/helpers listed, no error above.
