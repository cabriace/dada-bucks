-- Dada Bucks repair (Dec 14, 2026): strike reset restores forfeited pending.
-- Paste WHOLE file into Supabase -> dada-bucks -> SQL Editor -> New query -> Run.
-- Expect: "Success. No rows returned". Idempotent; safe to re-run.
-- After running: close/reopen the app, tap Reset strikes again -- today's
-- forfeited pending comes back, then task - / + work as normal.
begin;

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

revoke all on function public.dada_reset_strikes(uuid, date, uuid)
  from public, anon;
grant execute on function public.dada_reset_strikes(uuid, date, uuid)
  to authenticated;

commit;

notify pgrst, 'reload schema';
