create table public.budget_item_years (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  budget_item_id uuid not null,
  budget_year integer not null check (budget_year between 2000 and 2100),
  annual_budget numeric(14, 2) not null default 0 check (annual_budget >= 0),
  month_01 numeric(14, 2),
  month_02 numeric(14, 2),
  month_03 numeric(14, 2),
  month_04 numeric(14, 2),
  month_05 numeric(14, 2),
  month_06 numeric(14, 2),
  month_07 numeric(14, 2),
  month_08 numeric(14, 2),
  month_09 numeric(14, 2),
  month_10 numeric(14, 2),
  month_11 numeric(14, 2),
  month_12 numeric(14, 2),
  plan_status text not null default 'draft' check (plan_status in ('draft', 'complete')),
  label_override text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (household_id, budget_item_id, budget_year),
  foreign key (household_id, budget_item_id) references public.budget_items(household_id, id)
);

create index budget_item_years_household_year_idx on public.budget_item_years(household_id, budget_year);
alter table public.budget_item_years enable row level security;
revoke all on public.budget_item_years from anon;
grant select, update on public.budget_item_years to authenticated;

create policy budget_item_years_member_select on public.budget_item_years
  for select to authenticated using (app_private.is_household_member(household_id));
create policy budget_item_years_member_update on public.budget_item_years
  for update to authenticated using (app_private.is_household_member(household_id))
  with check (app_private.is_household_member(household_id));

insert into public.budget_item_years (
  household_id, budget_item_id, budget_year, annual_budget,
  month_01, month_02, month_03, month_04, month_05, month_06,
  month_07, month_08, month_09, month_10, month_11, month_12, plan_status
)
select household_id, id, 2026, annual_budget,
  month_01, month_02, month_03, month_04, month_05, month_06,
  month_07, month_08, month_09, month_10, month_11, month_12, 'complete'
from public.budget_items
on conflict (household_id, budget_item_id, budget_year) do nothing;

insert into public.budget_items (
  household_id, budget_group_id, name, display_order, legacy_code, legacy_name
)
select household_id, budget_group_id, '個人 3C／數位產品', 39, 39, '39. 個人 3C／數位產品'
from public.budget_items
where legacy_code = 26 and household_id = 'ad465329-34a8-43a8-8b89-198de2d0cec4'
on conflict (household_id, budget_group_id, name) do nothing;

insert into public.budget_item_years(household_id, budget_item_id, budget_year, annual_budget, plan_status)
select household_id, id, 2026, 0, 'complete'
from public.budget_items where legacy_code = 39
on conflict (household_id, budget_item_id, budget_year) do nothing;

-- Annual figures from the 2027 draft. Monthly allocations remain null until scheduled.
with draft(legacy_code, annual_budget) as (
  values
    (1, 280000::numeric), (2, 144000), (3, 120000), (4, 34000),
    (5, 20000), (6, 14400), (7, 2280), (8, 29000), (9, 15000),
    (10, 30000), (11, 50000), (12, 30000), (13, 6000), (14, 10000),
    (15, 5000), (16, 16000), (17, 5000), (18, 20000),
    (19, 30000), (20, 20000), (21, 7000), (22, 4000),
    (23, 40000), (24, 120000), (25, 6000), (26, 5000),
    (27, 18000), (28, 6000), (30, 8000), (31, 8000),
    (32, 20000), (33, 50000), (34, 4000), (35, 9500),
    (36, 16000), (38, 15000), (39, 10000)
)
insert into public.budget_item_years(household_id, budget_item_id, budget_year, annual_budget)
select b.household_id, b.id, 2027, draft.annual_budget
from public.budget_items b
join draft on draft.legacy_code = b.legacy_code
where b.household_id = 'ad465329-34a8-43a8-8b89-198de2d0cec4'
on conflict (household_id, budget_item_id, budget_year) do nothing;

update public.budget_item_years y
set label_override = '其他娛樂消費'
from public.budget_items b
where y.budget_item_id = b.id and y.budget_year = 2027 and b.legacy_code = 26
  and b.household_id = 'ad465329-34a8-43a8-8b89-198de2d0cec4';

insert into public.budget_item_years(household_id, budget_item_id, budget_year, annual_budget)
select household_id, id, 2027, 0
from public.budget_items
where household_id = 'ad465329-34a8-43a8-8b89-198de2d0cec4'
on conflict (household_id, budget_item_id, budget_year) do nothing;
