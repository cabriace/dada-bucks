-- ============================================================================
-- Dada Bucks — 9 PM Payday + gift transfers (Dec 13, 2026)
-- Paste whole file into Supabase SQL Editor -> Run. Idempotent, one
-- transaction, existing balances/history untouched.
--
-- Model: task earnings RESERVE Bucks out of the vault into
-- daily_state.pending (not spendable, no per-task transaction). At/after
-- 9:00 PM family-local time (families.timezone, default America/Denver)
-- the next app load/refresh pays each unpaid day's pending into balance
-- as ONE "Payday" transaction (lazy catch-up, one per day, no cron).
-- Invariant: vault + pending + balances + savings = vault_cap.
-- Strike 3 forfeits pending back to vault (paid Bucks are never clawed
-- back); resetting strikes does not restore forfeited pending, new
-- earns after a reset count fresh. Gifts credit balance immediately
-- from the vault as their own transaction.
-- ============================================================================
begin;

alter table public.families
  add column if not exists timezone text not null default 'America/Denver';
alter table public.daily_state
  add column if not exists pending int not null default 0,
  add column if not exists paid_out bool not null default false,
  add column if not exists paid_at timestamptz,
  add column if not exists forfeited_amount int not null default 0;
alter table public.transactions
  add column if not exists kind text;

do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'daily_state_pending_range') then
    alter table public.daily_state
      add constraint daily_state_pending_range check (pending >= 0);
  end if;
  if not exists (select 1 from pg_constraint
                 where conname = 'daily_state_forfeited_amount_range') then
    alter table public.daily_state
      add constraint daily_state_forfeited_amount_range
      check (forfeited_amount >= 0);
  end if;
end $$;

-- Family-local clock; unknown timezone names fall back to Denver so a
-- bad value can never break payday.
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

-- Pay every eligible unpaid day for one child/pocket. Eligible: a past
-- family-local day, or today once local time is 21:00+. Safe to call on
-- every load: row locks + pending zeroed in the same transaction mean
-- a day can never pay twice. Earnings after 9 PM form a new pending
-- batch that pays on the next load (still one transaction per batch).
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

-- Earn: reserve from vault into pending. No balance change, no
-- per-task transaction — payday is the transaction.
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

-- Undo: pending portion returns to vault silently; any already-paid
-- portion comes out of balance with an Undo transaction (refused if
-- those Bucks were already spent). Forfeited earnings can't be undone.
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

-- Strike 3 forfeits today's PENDING back to the vault. Bucks already
-- paid (payday/gift/spendable balance) are never clawed back.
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

-- Custom gift transfer: any active grown-up (admin or co-parent) sends
-- Bucks from the vault straight into the child's spendable balance,
-- with an optional note. Its own transaction, sender named.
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

-- Pocket cleanup returns pending too (removal / leave / decline).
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

-- Vault cap floor counts pending as Bucks in circulation.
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

-- Account deletion returns pending too.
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

revoke all on function
  public.dada_payout_pending(uuid, uuid),
  public.dada_gift_bucks(uuid, int, text, uuid)
  from public, anon;
grant execute on function
  public.dada_payout_pending(uuid, uuid),
  public.dada_gift_bucks(uuid, int, text, uuid)
  to authenticated;

commit;

notify pgrst, 'reload schema';
