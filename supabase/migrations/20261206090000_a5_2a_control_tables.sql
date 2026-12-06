-- A5.2a migration A: the AI control-plane tables.
--
-- Everything lives in the "private" schema (not exposed through PostgREST). Every table has row level security
-- enabled and NO policy and NO grant for public, anon or authenticated: the only readers and writers are the
-- SECURITY DEFINER ledger functions added by later A5.2a migrations, plus an operator using the SQL editor.
-- No usage_daily / usage_rolling tables: per-user usage is derived from private.generation_events.
-- No Gemini pricing is seeded (a separate activation migration does that after verifying current official prices).
-- The runtime switch is seeded OFF. Nothing here enables generation.

-- ---------------------------------------------------------------------------------------------------------------
-- Runtime switch and settings (single row)
-- ---------------------------------------------------------------------------------------------------------------
create table private.ai_runtime_state (
  id boolean primary key default true check (id),
  enabled boolean not null default false,
  budget_limit_micros bigint not null default 0 check (budget_limit_micros >= 0),
  -- LOCKED: 150 seconds. A reservation that is never settled (for example a killed function) is released after this
  -- lease. The server's provider timeout can be configured up to 120 s, so the lease must exceed that plus a safety
  -- margin; a shorter lease (for example 60 s) would let a legitimate provider request outlive its reservation. The
  -- check makes any value below 130 s (120 s + 10 s margin) impossible, not just the default.
  lease_seconds integer not null default 150 check (lease_seconds between 130 and 600),
  updated_at timestamptz not null default now()
);
insert into private.ai_runtime_state (id) values (true);

-- ---------------------------------------------------------------------------------------------------------------
-- Plan limits (locked product numbers) and request ceilings
-- ---------------------------------------------------------------------------------------------------------------
create table private.ai_plan_limits (
  tier text primary key check (tier in ('free', 'paid')),
  daily_in integer not null check (daily_in > 0),
  rolling3h_in integer not null check (rolling3h_in > 0),
  daily_out integer not null check (daily_out > 0),
  rolling3h_out integer not null check (rolling3h_out > 0),
  request_in_tokens integer not null check (request_in_tokens > 0),
  request_out_tokens integer not null check (request_out_tokens between 1 and 1400),
  max_chars integer not null check (max_chars between 1 and 60000),
  max_in_flight integer not null check (max_in_flight >= 1),
  burst_per_min integer not null check (burst_per_min >= 1),
  constraint ai_plan_limits_window_order check (rolling3h_in <= daily_in and rolling3h_out <= daily_out),
  -- A request that can never fit the rolling window can never be admitted: the per-request ceilings may not exceed it.
  constraint ai_plan_limits_request_fits check (request_in_tokens <= rolling3h_in and request_out_tokens <= rolling3h_out)
);
insert into private.ai_plan_limits
  (tier, daily_in, rolling3h_in, daily_out, rolling3h_out, request_in_tokens, request_out_tokens, max_chars, max_in_flight, burst_per_min)
values
  ('free',  50000, 13000,  5000, 2000, 13000, 1400, 60000, 1, 6),
  ('paid', 150000, 30000, 15000, 5000, 30000, 1400, 60000, 3, 6);

-- ---------------------------------------------------------------------------------------------------------------
-- The four paid mentors (exactly these; every other catalog mentor and General AI are free)
-- ---------------------------------------------------------------------------------------------------------------
create table private.ai_paid_mentors (
  mentor_id text primary key check (mentor_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(mentor_id) <= 64)
);
insert into private.ai_paid_mentors (mentor_id) values
  ('business-model-mentor'),
  ('engineering-architect'),
  ('planning-architect'),
  ('movement-builder');

-- ---------------------------------------------------------------------------------------------------------------
-- Provider pricing with effective dates (USD micro-units per million tokens)
-- ---------------------------------------------------------------------------------------------------------------
create table private.provider_pricing (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider ~ '^[A-Za-z0-9._:/-]{1,64}$'),
  model text not null check (model = '*' or model ~ '^@?[A-Za-z0-9._:/-]{1,128}$'),
  metric text not null check (metric in ('input_token', 'output_token')),
  usd_micros_per_million_tokens bigint not null check (usd_micros_per_million_tokens >= 0),
  effective_from timestamptz not null,
  effective_to timestamptz,
  created_at timestamptz not null default now(),
  constraint provider_pricing_window check (effective_to is null or effective_to > effective_from),
  -- the wildcard model exists only for the fake provider; a real provider needs an exact model price
  constraint provider_pricing_wildcard_fake_only check (model <> '*' or provider = 'fake'),
  constraint provider_pricing_unique unique (provider, model, metric, effective_from)
);
insert into private.provider_pricing (provider, model, metric, usd_micros_per_million_tokens, effective_from) values
  ('fake', '*', 'input_token', 0, '2026-01-01T00:00:00Z'),
  ('fake', '*', 'output_token', 0, '2026-01-01T00:00:00Z');

-- ---------------------------------------------------------------------------------------------------------------
-- Global provider-cost budget, one row per UTC calendar month
-- level: 0 below 80%, 1 at 80% (monitor), 2 at 90% (restrict expensive operations),
--        3 at 95% (aggressively restrict nonessential expensive operations), 4 at 100% (stop expensive operations)
-- ---------------------------------------------------------------------------------------------------------------
create table private.ai_budget_periods (
  id uuid primary key default gen_random_uuid(),
  period_start date not null unique,
  period_end date not null,
  limit_micros bigint not null check (limit_micros >= 0),
  reserved_micros bigint not null default 0 check (reserved_micros >= 0),
  spent_micros bigint not null default 0 check (spent_micros >= 0),
  level smallint not null default 0 check (level between 0 and 4),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint ai_budget_periods_range check (period_end > period_start)
);

-- ---------------------------------------------------------------------------------------------------------------
-- Entitlements: which paid mentors a user has been granted, and for how long. A user is on the paid tier exactly
-- while an entitlement row is valid; the number of mentors changes price, never the quota tier. No client writes
-- and no client reads: grants are made by an operator (SQL editor) until billing exists.
-- ---------------------------------------------------------------------------------------------------------------
create table private.user_entitlements (
  user_id uuid primary key references auth.users (id) on delete cascade,
  mentor_ids text[] not null check (cardinality(mentor_ids) between 1 and 4),
  valid_from timestamptz not null default now(),
  valid_until timestamptz not null,
  source text not null default 'manual' check (source ~ '^[a-z0-9_.:-]{1,64}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint user_entitlements_window check (valid_until > valid_from)
);

create function private.validate_entitlement_mentors() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if exists (select 1 from unnest(new.mentor_ids) as m(id) where m.id is null) then
    raise exception 'mentor_ids must not contain null' using errcode = '23514';
  end if;
  if (select count(distinct m.id) from unnest(new.mentor_ids) as m(id)) <> cardinality(new.mentor_ids) then
    raise exception 'mentor_ids must not contain duplicates' using errcode = '23514';
  end if;
  if exists (
    select 1 from unnest(new.mentor_ids) as m(id)
    where not exists (select 1 from private.ai_paid_mentors p where p.mentor_id = m.id)
  ) then
    raise exception 'mentor_ids must all be paid mentors' using errcode = '23514';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

create trigger user_entitlements_validate_mentors
  before insert or update on private.user_entitlements
  for each row execute function private.validate_entitlement_mentors();

-- ---------------------------------------------------------------------------------------------------------------
-- The ledger and telemetry: one row per generation attempt. No prompt, no reply text, no secret, no key.
-- user_id / conversation_id / user_message_id are plain uuids with no foreign key on purpose: deleting a conversation
-- or an account must not erase recorded spend (the budget counter must keep reconciling to this table).
-- ---------------------------------------------------------------------------------------------------------------
create table private.generation_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  conversation_id uuid not null,
  user_message_id uuid not null,
  request_id uuid not null,
  mentor_id text check (mentor_id is null or mentor_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  provider text not null check (provider ~ '^[A-Za-z0-9._:/-]{1,64}$'),
  model text not null check (model ~ '^@?[A-Za-z0-9._:/-]{1,128}$'),
  tier text not null check (tier in ('free', 'paid')),
  status text not null default 'reserved' check (status in ('reserved', 'settled', 'expired')),
  outcome text check (outcome is null or outcome in (
    'success', 'truncated', 'malformed', 'refused', 'timeout', 'unavailable',
    'rate_limited', 'aborted', 'output_invalid', 'released_unsent', 'expired')),
  attempt smallint not null check (attempt between 1 and 3),
  prompt_chars integer not null check (prompt_chars between 0 and 60000),
  est_in integer not null check (est_in >= 0),
  est_out integer not null check (est_out between 0 and 1400),
  est_cost_micros bigint not null check (est_cost_micros >= 0),
  pricing_id uuid references private.provider_pricing (id),
  budget_period_id uuid references private.ai_budget_periods (id),
  usage_known boolean,
  usage_in integer check (usage_in is null or usage_in >= 0),
  usage_out integer check (usage_out is null or usage_out >= 0),
  charged_in integer check (charged_in is null or charged_in >= 0),
  charged_out integer check (charged_out is null or charged_out >= 0),
  cost_micros bigint check (cost_micros is null or cost_micros >= 0),
  cost_basis text check (cost_basis is null or cost_basis in ('actual', 'estimated', 'none')),
  reply_chars integer check (reply_chars is null or reply_chars >= 0),
  latency_ms integer check (latency_ms is null or latency_ms >= 0),
  persisted boolean not null default false,
  assistant_message_id uuid,
  late boolean not null default false,
  created_at timestamptz not null default clock_timestamp(),
  lease_expires_at timestamptz not null,
  settled_at timestamptz,
  constraint generation_events_state check (
    (status = 'reserved' and outcome is null and settled_at is null)
    or (status = 'settled' and outcome is not null and outcome <> 'expired' and settled_at is not null
        and charged_in is not null and charged_out is not null and cost_micros is not null and cost_basis is not null)
    or (status = 'expired' and outcome = 'expired')
  ),
  constraint generation_events_persisted_needs_message check (not persisted or assistant_message_id is not null)
);

-- idempotency: a repeated request id replays; one live reservation per user message; one persisted success per message
create unique index generation_events_request_uq on private.generation_events (user_id, request_id);
create unique index generation_events_live_uq on private.generation_events (user_id, user_message_id) where status = 'reserved';
create unique index generation_events_success_uq on private.generation_events (user_id, user_message_id) where outcome = 'success' and persisted;
-- per-user window sums (daily and rolling 3h) are derived from this index
create index generation_events_user_window_ix on private.generation_events (user_id, created_at desc)
  include (status, est_in, est_out, charged_in, charged_out);
create index generation_events_lease_ix on private.generation_events (lease_expires_at) where status = 'reserved';
-- budget reconciliation and operations
create index generation_events_created_ix on private.generation_events (created_at)
  include (budget_period_id, status, est_cost_micros, cost_micros);

-- ---------------------------------------------------------------------------------------------------------------
-- Lock everything down: RLS on, no policies, no grants.
-- ---------------------------------------------------------------------------------------------------------------
alter table private.ai_runtime_state enable row level security;
alter table private.ai_plan_limits enable row level security;
alter table private.ai_paid_mentors enable row level security;
alter table private.provider_pricing enable row level security;
alter table private.ai_budget_periods enable row level security;
alter table private.user_entitlements enable row level security;
alter table private.generation_events enable row level security;

revoke all on table private.ai_runtime_state from public, anon, authenticated;
revoke all on table private.ai_plan_limits from public, anon, authenticated;
revoke all on table private.ai_paid_mentors from public, anon, authenticated;
revoke all on table private.provider_pricing from public, anon, authenticated;
revoke all on table private.ai_budget_periods from public, anon, authenticated;
revoke all on table private.user_entitlements from public, anon, authenticated;
revoke all on table private.generation_events from public, anon, authenticated;

revoke all on function private.validate_entitlement_mentors() from public, anon, authenticated;
