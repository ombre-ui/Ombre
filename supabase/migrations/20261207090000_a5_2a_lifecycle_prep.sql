-- A5.2a migration C: preparation for the reserve / settle lifecycle (Phase 2).
--
-- 1. generation_events keeps a SNAPSHOT of the prices used at reserve time (both price ids and both rates), so settlement
--    computes cost from the same rates the reservation used and can never fail or change because of a later price edit.
--    The columns are nullable on purpose: only public.ai_reserve writes them.
-- 2. ai_budget_periods must be exactly one UTC calendar month (first day, end = first day of the next month).
-- 3. provider_pricing windows for the same (provider, model, metric) may not overlap. Exact duplicates still fall through
--    to the table's unique constraint (23505); the lookup in the next migration also fails closed on any ambiguity.

alter table private.generation_events
  add column pricing_out_id uuid references private.provider_pricing (id),
  add column rate_in_micros_per_mtok bigint check (rate_in_micros_per_mtok is null or rate_in_micros_per_mtok >= 0),
  add column rate_out_micros_per_mtok bigint check (rate_out_micros_per_mtok is null or rate_out_micros_per_mtok >= 0);

alter table private.ai_budget_periods
  add constraint ai_budget_periods_utc_month check (
    extract(day from period_start) = 1
    and period_end = (period_start + interval '1 month')::date
  );

create function private.validate_pricing_window() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.effective_to is not null and new.effective_to <= new.effective_from then
    return new; -- the table CHECK reports an inverted window
  end if;
  if exists (
    select 1
    from private.provider_pricing p
    where p.id <> new.id
      and p.provider = new.provider
      and p.model = new.model
      and p.metric = new.metric
      and p.effective_from <> new.effective_from
      and tstzrange(p.effective_from, p.effective_to, '[)') && tstzrange(new.effective_from, new.effective_to, '[)')
  ) then
    raise exception 'overlapping pricing window' using errcode = '23P01';
  end if;
  return new;
end;
$$;

create trigger provider_pricing_no_overlap
  before insert or update on private.provider_pricing
  for each row execute function private.validate_pricing_window();

revoke all on function private.validate_pricing_window() from public, anon, authenticated;
