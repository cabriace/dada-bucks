-- Dada Bucks repair/addition (2026-12-11, second of the day):
--   1. LEAVE FAMILY — dada_leave_family(): leave a household yourself
--      (co-parent who joined the wrong family, child closing a pocket,
--      or withdrawing a pending request) instead of needing the admin
--      to remove you. Admins cannot leave.
--   2. INSTANT UPDATES — strikes/task counts/vault/catalog/history
--      join the realtime publication. They were missing, which is why
--      earnings (child_state) appeared instantly on the kid device but
--      strikes (daily_state) needed a page reload.
--
-- Paste the WHOLE file into Supabase dashboard -> SQL Editor ->
-- New query -> Run. Success = "Success. No rows returned", no red
-- error. Idempotent: safe to re-run. One transaction: a failure
-- applies nothing. This does NOT touch family data — it adds one
-- function, its grants, and realtime publication entries. RLS still
-- scopes every realtime event to rows the subscriber may SELECT, so
-- no family hears another family's changes.
--
-- After running: close/reopen the app on each device, then check
--   * add a strike on the grown-up device -> it appears on the kid
--     device by itself, no reload;
--   * Settings -> Family -> My families shows Leave next to families
--     where you are co-parent (not where you are admin).

begin;

-- Leave ONE family yourself: the self-service counterpart of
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

-- Signed-in users only; never anon/PUBLIC (leaving requires an account,
-- and the function must not be probeable anonymously).
revoke execute on function public.dada_leave_family(uuid)
  from public, anon;
grant execute on function public.dada_leave_family(uuid)
  to authenticated;

-- Instant updates: deletes must carry family_id/child_id so realtime
-- filters still match the old row.
alter table public.family_state replica identity full;
alter table public.tasks replica identity full;
alter table public.spend_items replica identity full;
alter table public.task_progress replica identity full;
alter table public.daily_state replica identity full;
alter table public.transactions replica identity full;

-- Realtime publication (idempotent). RLS still applies to realtime
-- events, so a subscriber only hears about rows they could SELECT.
-- daily_state/task_progress: strikes + task counts; family_state:
-- vault; tasks/spend_items: catalog edits; transactions: history.
-- (spend_requests, child_state, profiles, memberships, families were
-- already added by the Dec 10/11 migration; re-asserted here so this
-- file is complete on its own. spend_request_lines stay out — the
-- spend_requests row event covers the request.)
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

commit;

-- Refresh PostgREST's schema cache so the new RPC is callable at once
-- (outside the transaction).
notify pgrst, 'reload schema';
