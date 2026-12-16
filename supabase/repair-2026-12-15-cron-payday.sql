-- ============================================================================
-- Dada Bucks — 9 PM cron payday (Dec 15, 2026)
-- Paste whole file into Supabase SQL Editor -> Run. Idempotent.
-- Expect: "Success. No rows returned."
--
-- Why: payday + savings interest were LAZY — they posted on the next
-- app load at/after 9 PM family-local. On days Sophia isn't here,
-- nothing opens the app, so pending/interest sat stale and landed in
-- a catch-up lump later. This adds a pg_cron job (hourly, minute 0)
-- that pays on schedule whether anyone opens the app or not.
--
-- Semantics are IDENTICAL to the lazy path (same eligibility, one
-- Payday transaction per day, strike-forfeited pending excluded
-- because forfeit already zeroed it, same interest compounding/caps/
-- baseline). The lazy client path stays as backup; row locks +
-- pending zeroing / interest_through advancing in the same
-- transaction make double-pay impossible whichever runs first.
--
-- dada_cron_payday() is internal: EXECUTE revoked from public, anon,
-- and authenticated. Only the cron job (running as the job owner)
-- calls it. It duplicates the core loops of dada_payout_pending /
-- dada_apply_interest minus their auth checks, because those are
-- caller-scoped (membership resolution) and cron has no caller.
-- ============================================================================
begin;

create extension if not exists pg_cron;

create or replace function public.dada_cron_payday()
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  fam record;
  kid record;
  rec record;
  v_now timestamp;
  v_today date;
  v_vault int;
  v_savings int;
  v_days int;
  v_paid int;
  v_pay int;
  i int;
  v_families int := 0;
  v_paydays int := 0;
  v_payday_total int := 0;
  v_interest_total int := 0;
begin
  for fam in select id from public.families loop
    v_now := public.dada_family_local_now(fam.id);
    v_today := v_now::date;
    v_families := v_families + 1;

    -- Lock order matches the rest of the economy: family_state,
    -- then child_state, then daily_state.
    select vault into v_vault from public.family_state
      where family_id = fam.id for update;
    if not found then
      continue;
    end if;

    for kid in
      select child_id, balance, savings, interest_through
      from public.child_state
      where family_id = fam.id
      order by child_id
      for update
    loop
      -- ---- Payday: every eligible unpaid day, one txn per day ----
      -- Eligible: a past family-local day (any hour — catch-up), or
      -- today once local time is 21:00+. Same rule as lazy payout.
      for rec in
        select day, pending from public.daily_state
        where family_id = fam.id and child_id = kid.child_id
          and pending > 0
          and (day < v_today
               or (day = v_today and v_now::time >= time '21:00'))
        order by day
        for update
      loop
        update public.child_state set balance = balance + rec.pending
          where family_id = fam.id and child_id = kid.child_id;
        update public.daily_state
          set pending = 0, paid_out = true, paid_at = now()
          where family_id = fam.id and child_id = kid.child_id
            and day = rec.day;
        insert into public.transactions
          (family_id, child_id, amount, label, kind)
        values (fam.id, kid.child_id, rec.pending,
                case when rec.day = v_today then 'Payday 💸'
                     else 'Payday 💸 (' ||
                          to_char(rec.day, 'Mon FMDD') || ')'
                end,
                'payday');
        v_paydays := v_paydays + 1;
        v_payday_total := v_payday_total + rec.pending;
      end loop;

      -- ---- Savings interest through family-local today ----
      -- Same rules as dada_apply_interest: null baseline = start
      -- today, no back-pay; +floor(savings/100)/day compounding,
      -- capped by vault, max 366 days, one aggregated transaction.
      if kid.interest_through is null then
        update public.child_state set interest_through = v_today
          where family_id = fam.id and child_id = kid.child_id;
      else
        v_days := least(v_today - kid.interest_through, 366);
        if v_days > 0 then
          v_savings := kid.savings;
          v_paid := 0;
          for i in 1..v_days loop
            v_pay := least(v_savings / 100, v_vault);
            exit when v_pay <= 0;
            v_savings := v_savings + v_pay;
            v_vault := v_vault - v_pay;
            v_paid := v_paid + v_pay;
          end loop;
          update public.child_state
            set savings = v_savings, interest_through = v_today
            where family_id = fam.id and child_id = kid.child_id;
          if v_paid > 0 then
            update public.family_state set vault = v_vault
              where family_id = fam.id;
            insert into public.transactions
              (family_id, child_id, amount, label)
            values (fam.id, kid.child_id, v_paid,
                    'Savings interest 🌱');
            v_interest_total := v_interest_total + v_paid;
          end if;
        end if;
      end if;
    end loop;
  end loop;

  return jsonb_build_object(
    'ok', true,
    'families', v_families,
    'paydays', v_paydays,
    'payday_total', v_payday_total,
    'interest_total', v_interest_total);
end;
$$;

revoke all on function public.dada_cron_payday()
  from public, anon, authenticated;

-- Schedule hourly at minute 0 (UTC). Family-local 21:00 always lands
-- on a UTC hour boundary for whole-hour-offset zones incl. Denver
-- (21:00 MST = 04:00 UTC, 21:00 MDT = 03:00 UTC), so payday posts
-- within the 9 PM hour. Idempotent: drop any prior job of this name.
do $$
begin
  if exists (select 1 from cron.job where jobname = 'dada-payday-hourly') then
    perform cron.unschedule('dada-payday-hourly');
  end if;
  perform cron.schedule(
    'dada-payday-hourly',
    '0 * * * *',
    $job$select public.dada_cron_payday()$job$);
end $$;

commit;

-- Verify later (run separately, not part of the paste):
--   select jobname, schedule, active from cron.job
--     where jobname = 'dada-payday-hourly';
--   select start_time, status, return_message
--     from cron.job_run_details
--     order by start_time desc limit 5;
-- Turn it off:
--   select cron.unschedule('dada-payday-hourly');
