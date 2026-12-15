-- Dada Bucks repair — drag-and-drop task order (Dec 15, 2026)
-- Run ONCE in the Supabase SQL Editor. Safe to re-run.
--
-- Task order already lives in tasks.sort (seeded 0..n, every list
-- reads it), so no new column is needed. This adds the reorder RPC
-- and makes dada_add_task append at max(sort)+1 (so a new task never
-- collides with an existing position after deletes/reorders).
--
-- Reordering is ADMIN-ONLY (family setup follows the admin-set-it
-- principle; co-parents see no drag handles and this refuses them).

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

revoke all on function public.dada_reorder_tasks(uuid[], uuid)
  from public, anon;
grant execute on function public.dada_reorder_tasks(uuid[], uuid)
  to authenticated;

-- Append new tasks at the end, even after deletes/reorders.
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

revoke all on function public.dada_add_task(text, text, int, int, uuid)
  from public, anon;
grant execute on function public.dada_add_task(text, text, int, int, uuid)
  to authenticated;
