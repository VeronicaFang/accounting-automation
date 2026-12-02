create function public.create_monthly_fixed_income(
  p_household_id uuid,
  p_start_month text,
  p_day_of_month integer,
  p_repeat_count integer,
  p_income_item text,
  p_income_amount numeric,
  p_source text default null,
  p_notes text default null
)
returns integer
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_start_date date;
  v_month_start date;
  v_income_date date;
  v_income_month text;
  v_batch_id text := gen_random_uuid()::text;
  v_index integer;
begin
  if not app_private.is_household_member(p_household_id) then
    raise exception 'Household access denied';
  end if;
  if p_start_month is null or p_start_month !~ '^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$' then
    raise exception 'Invalid start month';
  end if;
  if p_day_of_month is null or p_day_of_month not between 1 and 31 then
    raise exception 'Invalid day of month';
  end if;
  if p_repeat_count is null or p_repeat_count not between 1 and 120 then
    raise exception 'Invalid repeat count';
  end if;
  if nullif(btrim(p_income_item), '') is null then
    raise exception 'Income item is required';
  end if;
  if p_income_amount is null or p_income_amount <= 0 or p_income_amount <> round(p_income_amount, 2) then
    raise exception 'Income amount must be a positive currency value';
  end if;

  v_start_date := make_date(split_part(p_start_month, '-', 1)::integer, split_part(p_start_month, '-', 2)::integer, 1);

  for v_index in 0..p_repeat_count - 1 loop
    v_month_start := (v_start_date + make_interval(months => v_index))::date;
    v_income_month := to_char(v_month_start, 'YYYY-MM');
    v_income_date := v_month_start + least(
      p_day_of_month,
      extract(day from (v_month_start + interval '1 month - 1 day'))::integer
    ) - 1;

    if exists (
      select 1 from public.income_schedules existing
      where existing.household_id = p_household_id
        and existing.income_date = v_income_date
        and existing.income_item = btrim(p_income_item)
        and existing.income_amount = p_income_amount
    ) then
      raise exception 'Income already exists for %: %', v_income_date, p_income_item;
    end if;

    insert into public.income_schedules (
      household_id, user_id, income_date, income_month, income_item,
      income_amount, income_status, source, source_system, source_table,
      source_row_id, legacy_id, imported_at, notes
    ) values (
      p_household_id, auth.uid(), v_income_date, v_income_month, btrim(p_income_item),
      p_income_amount, 'estimated', nullif(btrim(p_source), ''), 'vercel_web', 'monthly_fixed_income',
      'WEB_FIXED_INCOME_' || v_batch_id || '_' || v_index,
      'WEB_FIXED_INCOME_' || v_batch_id || '_' || v_index,
      now(), nullif(btrim(p_notes), '')
    );

    perform public.apply_payment_summary_delta(p_household_id, v_income_month::char(7), p_income_amount);
  end loop;

  return p_repeat_count;
end;
$$;

revoke all on function public.create_monthly_fixed_income(uuid, text, integer, integer, text, numeric, text, text) from public, anon;
grant execute on function public.create_monthly_fixed_income(uuid, text, integer, integer, text, numeric, text, text) to authenticated;
