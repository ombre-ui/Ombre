-- A5.2a migration D: the reserve / provider / settle lifecycle (Phase 2).
--
-- public.ai_reserve   admits ONE generation: verifies the signed token, checks the runtime switch, serialises the user,
--                     expires stale reservations, enforces idempotency / duplicates / attempts / entitlement / request
--                     ceilings / in-flight / burst / UTC-day and rolling-3h quotas / the monthly global budget, then
--                     inserts the reservation. The provider is called only after it returns status 'reserved'.
-- public.ai_settle   records the outcome ONCE (idempotent on event_id): replaces the estimate with the charged usage,
--                     moves the budget counter, and only then tries to persist the reply in a nested block, so a
--                     persistence failure never undoes the settlement. Late settlement of an expired reservation
--                     reconciles the estimate that was charged at expiry (no double charge).
-- The old public.append_assistant_message is DROPPED: its body lives on as private.append_assistant_message_core, which
-- only ai_settle (SECURITY DEFINER) can reach, so an assistant message can only come from a signed settlement.
--
-- Lock order everywhere: per-user advisory lock -> generation_events row(s) -> budget period row -> conversation row.
-- Every function here has an empty search_path. Nothing is granted to a client except ai_reserve and ai_settle.

-- ---------------------------------------------------------------------------------------------------------------
-- Pure helpers
-- ---------------------------------------------------------------------------------------------------------------
create function private.ai_utc_day_start(p_at timestamptz) returns timestamptz
language sql
immutable
set search_path = ''
as $$ select (date_trunc('day', p_at at time zone 'UTC')) at time zone 'UTC' $$;

-- Deterministic USD-micros cost: ceil(tokens * rate / 1,000,000), computed in numeric (no overflow, no float).
create function private.ai_cost_micros(p_tokens bigint, p_rate bigint) returns bigint
language sql
immutable
set search_path = ''
as $$ select ceil((p_tokens::numeric * p_rate::numeric) / 1000000)::bigint $$;

-- 0 below 80%, 1 at 80% (monitor), 2 at 90% (restrict expensive), 3 at 95% (aggressively restrict nonessential), 4 at 100%.
create function private.ai_budget_level(p_total bigint, p_limit bigint) returns smallint
language sql
immutable
set search_path = ''
as $$
  select (case
    when p_total >= p_limit then 4
    when p_total * 100 >= p_limit * 95 then 3
    when p_total * 100 >= p_limit * 90 then 2
    when p_total * 100 >= p_limit * 80 then 1
    else 0
  end)::smallint
$$;

-- What a settled generation is charged. Mirrors chargeUsage() in api/_lib/ai/estimate.js exactly (parity-tested):
--   known usage (not 0/0) -> actual; released_unsent with unknown usage -> zero; otherwise the reserved estimate
--   (success: output bounded by the reply length; every other outcome: the whole reserved output estimate).
create function private.ai_charge(
  p_outcome text, p_usage_known boolean, p_usage_in integer, p_usage_out integer,
  p_est_in integer, p_est_out integer, p_reply_chars integer
) returns table (charged_in integer, charged_out integer, basis text)
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_usage_known and (p_usage_in > 0 or p_usage_out > 0) then
    return query select p_usage_in, p_usage_out, 'actual'::text;
    return;
  end if;
  if p_outcome = 'released_unsent' then
    return query select 0, 0, 'none'::text;
    return;
  end if;
  return query select
    p_est_in,
    case
      when p_outcome = 'success' then
        case when p_reply_chars = 0 then greatest(p_est_out, 1) else least(p_reply_chars, greatest(p_est_out, 1)) end
      else p_est_out
    end,
    'estimated'::text;
end;
$$;

-- Paid when an entitlement is valid at p_at and holds at least one CURRENT paid mentor (intersection with ai_paid_mentors).
create function private.ai_effective_tier(p_uid uuid, p_at timestamptz) returns text
language sql
stable
set search_path = ''
as $$
  select case when exists (
    select 1
    from private.user_entitlements e
    where e.user_id = p_uid
      and e.valid_from <= p_at
      and e.valid_until > p_at
      and exists (
        select 1 from unnest(e.mentor_ids) as m(id) join private.ai_paid_mentors pm on pm.mentor_id = m.id
      )
  ) then 'paid' else 'free' end
$$;

-- Deterministic price selection at p_at: an exact-model row beats the fake-only wildcard; the applicable set must be
-- exactly ONE row. Zero rows (missing) or two or more (ambiguous) return NO row, and the caller fails closed.
create function private.ai_price(p_provider text, p_model text, p_metric text, p_at timestamptz)
returns table (pricing_id uuid, rate bigint)
language plpgsql
stable
set search_path = ''
as $$
declare
  v_exact integer;
  v_wild integer;
begin
  select count(*) into v_exact
  from private.provider_pricing p
  where p.provider = p_provider and p.metric = p_metric and p.model = p_model
    and p.effective_from <= p_at and (p.effective_to is null or p.effective_to > p_at);
  if v_exact > 1 then
    return;
  end if;
  if v_exact = 1 then
    return query
      select p.id, p.usd_micros_per_million_tokens
      from private.provider_pricing p
      where p.provider = p_provider and p.metric = p_metric and p.model = p_model
        and p.effective_from <= p_at and (p.effective_to is null or p.effective_to > p_at);
    return;
  end if;
  select count(*) into v_wild
  from private.provider_pricing p
  where p.provider = p_provider and p.metric = p_metric and p.model = '*'
    and p.effective_from <= p_at and (p.effective_to is null or p.effective_to > p_at);
  if v_wild = 1 then
    return query
      select p.id, p.usd_micros_per_million_tokens
      from private.provider_pricing p
      where p.provider = p_provider and p.metric = p_metric and p.model = '*'
        and p.effective_from <= p_at and (p.effective_to is null or p.effective_to > p_at);
  end if;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Per-user usage, derived from the ledger. Settled rows count their charged tokens; reserved AND expired rows count
-- their estimates. Daily = UTC calendar day of p_at; rolling = the 3 hours before p_at, both by reserve time.
-- ---------------------------------------------------------------------------------------------------------------
create function private.ai_usage_snapshot(p_uid uuid, p_at timestamptz)
returns table (day_start timestamptz, day_in bigint, day_out bigint, roll_in bigint, roll_out bigint)
language plpgsql
stable
set search_path = ''
as $$
declare
  v_day timestamptz := private.ai_utc_day_start(p_at);
  v_roll timestamptz := p_at - interval '3 hours';
begin
  return query
    select
      v_day,
      coalesce(sum(x.c_in) filter (where x.created_at >= v_day), 0)::bigint,
      coalesce(sum(x.c_out) filter (where x.created_at >= v_day), 0)::bigint,
      coalesce(sum(x.c_in) filter (where x.created_at > v_roll), 0)::bigint,
      coalesce(sum(x.c_out) filter (where x.created_at > v_roll), 0)::bigint
    from (
      select e.created_at,
             case when e.status = 'settled' then e.charged_in else e.est_in end as c_in,
             case when e.status = 'settled' then e.charged_out else e.est_out end as c_out
      from private.generation_events e
      where e.user_id = p_uid
        and e.created_at >= least(v_day, v_roll)
        and e.created_at <= p_at
    ) x;
end;
$$;

-- Admission: used + active reservations + this estimate must fit all four limits. When it does not, the exact time at
-- which it would fit (the latest of every violated window's own reset) and the seconds until then.
create function private.ai_quota_check(p_uid uuid, p_tier text, p_at timestamptz, p_est_in integer, p_est_out integer)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_lim private.ai_plan_limits;
  v_s record;
  v_reset timestamptz := p_at;
  v_bad boolean := false;
  v_excess bigint;
  v_t timestamptz;
begin
  select * into v_lim from private.ai_plan_limits l where l.tier = p_tier;
  if not found then
    raise exception 'plan limits missing' using errcode = 'P0001';
  end if;
  select * into v_s from private.ai_usage_snapshot(p_uid, p_at);

  if v_s.day_in + p_est_in > v_lim.daily_in or v_s.day_out + p_est_out > v_lim.daily_out then
    v_bad := true;
    v_reset := greatest(v_reset, v_s.day_start + interval '1 day');
  end if;

  if v_s.roll_in + p_est_in > v_lim.rolling3h_in then
    v_bad := true;
    v_excess := v_s.roll_in + p_est_in - v_lim.rolling3h_in;
    select min(w.t) into v_t
    from (
      select e.created_at + interval '3 hours' as t,
             sum(case when e.status = 'settled' then e.charged_in else e.est_in end) over (order by e.created_at, e.id) as cum
      from private.generation_events e
      where e.user_id = p_uid and e.created_at > p_at - interval '3 hours' and e.created_at <= p_at
    ) w
    where w.cum >= v_excess;
    v_reset := greatest(v_reset, coalesce(v_t, p_at + interval '3 hours'));
  end if;

  if v_s.roll_out + p_est_out > v_lim.rolling3h_out then
    v_bad := true;
    v_excess := v_s.roll_out + p_est_out - v_lim.rolling3h_out;
    select min(w.t) into v_t
    from (
      select e.created_at + interval '3 hours' as t,
             sum(case when e.status = 'settled' then e.charged_out else e.est_out end) over (order by e.created_at, e.id) as cum
      from private.generation_events e
      where e.user_id = p_uid and e.created_at > p_at - interval '3 hours' and e.created_at <= p_at
    ) w
    where w.cum >= v_excess;
    v_reset := greatest(v_reset, coalesce(v_t, p_at + interval '3 hours'));
  end if;

  if not v_bad then
    return pg_catalog.jsonb_build_object('ok', true);
  end if;
  return pg_catalog.jsonb_build_object(
    'ok', false,
    'reset_at', v_reset,
    'retry_after_seconds', greatest(1, ceil(extract(epoch from (v_reset - p_at)))::integer)
  );
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Lazy / swept expiry. A reservation whose lease has passed becomes 'expired' and is CHARGED its estimate:
-- the budget counter moves reserved -> spent by the estimated cost (the provider may have been billed).
-- p_user_id null = every user (an operator / scheduled sweep); skip locked so it never waits on a settlement.
-- ---------------------------------------------------------------------------------------------------------------
create function private.ai_expire_stale(p_user_id uuid default null, p_limit integer default 500) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_n integer;
begin
  with picked as (
    select e.id
    from private.generation_events e
    where e.status = 'reserved'
      and e.lease_expires_at <= clock_timestamp()
      and (p_user_id is null or e.user_id = p_user_id)
    order by e.lease_expires_at
    limit p_limit
    for update skip locked
  ),
  upd as (
    update private.generation_events e
       set status = 'expired', outcome = 'expired'
      from picked
     where e.id = picked.id
    returning e.budget_period_id as pid, e.est_cost_micros as c
  ),
  agg as (
    select upd.pid, sum(upd.c)::bigint as total from upd group by upd.pid
  ),
  bud as (
    update private.ai_budget_periods b
       set reserved_micros = greatest(b.reserved_micros - agg.total, 0),
           spent_micros = b.spent_micros + agg.total,
           updated_at = clock_timestamp()
      from agg
     where b.id = agg.pid
    returning 1
  )
  select count(*)::integer into v_n from upd;
  return v_n;
end;
$$;

-- Read-only reconciliation of a budget period against the ledger (operations and tests).
-- reserved = sum of est_cost of reserved rows; spent = cost of settled rows + est_cost of expired rows.
create function private.ai_budget_reconcile(p_period_id uuid) returns jsonb
language sql
stable
set search_path = ''
as $$
  select pg_catalog.jsonb_build_object(
    'reserved_counter', b.reserved_micros,
    'spent_counter', b.spent_micros,
    'reserved_ledger', coalesce((select sum(e.est_cost_micros) from private.generation_events e where e.budget_period_id = b.id and e.status = 'reserved'), 0),
    'spent_ledger', coalesce((select sum(case when e.status = 'settled' then e.cost_micros else e.est_cost_micros end)
                              from private.generation_events e where e.budget_period_id = b.id and e.status in ('settled', 'expired')), 0)
  )
  from private.ai_budget_periods b
  where b.id = p_period_id
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- The assistant-message writer, moved from public.append_assistant_message. Same invariants (ownership, user
-- target, latest-message-or-replay, save_history for both paths, table CHECKs and the insert trigger), but the caller is a
-- parameter, not auth.uid(): it is reachable only from ai_settle.
-- ---------------------------------------------------------------------------------------------------------------
create function private.append_assistant_message_core(p_user_id uuid, p_conversation_id uuid, p_user_message_id uuid, p_content text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
  v_target public.messages;
  v_message public.messages;
  v_replayed boolean := false;
begin
  if p_user_id is null or p_conversation_id is null or p_user_message_id is null or p_content is null then
    raise exception 'invalid arguments' using errcode = '22023';
  end if;

  select c.message_count into v_count
    from public.conversations c
   where c.id = p_conversation_id and c.user_id = p_user_id
     for update;
  if not found then
    raise exception 'conversation not found' using errcode = '23503';
  end if;

  select m.* into v_target
    from public.messages m
   where m.id = p_user_message_id and m.conversation_id = p_conversation_id and m.user_id = p_user_id;
  if not found then
    raise exception 'message not found' using errcode = '23503';
  end if;

  if v_target.role <> 'user' or v_target.is_demo then
    raise exception 'target is not a user message' using errcode = 'OL002', hint = 'wrong_target';
  end if;

  if not exists (select 1 from public.user_settings s where s.user_id = p_user_id and s.save_history) then
    raise exception 'history is off' using errcode = '42501';
  end if;

  if v_count = v_target.seq then
    insert into public.messages (conversation_id, user_id, role, content, is_demo)
    values (p_conversation_id, p_user_id, 'assistant', p_content, false)
    returning * into v_message;
  else
    select m.* into v_message
      from public.messages m
     where m.conversation_id = p_conversation_id and m.user_id = p_user_id
       and m.seq = v_target.seq + 1 and m.role = 'assistant' and not m.is_demo;
    if not found then
      raise exception 'target is not the latest message' using errcode = 'OL002', hint = 'stale_target';
    end if;
    v_replayed := true;
  end if;

  return pg_catalog.jsonb_build_object(
    'replayed', v_replayed,
    'message', pg_catalog.jsonb_build_object(
      'id', v_message.id,
      'conversation_id', v_message.conversation_id,
      'seq', v_message.seq,
      'role', v_message.role,
      'content', v_message.content,
      'is_demo', v_message.is_demo,
      'created_at', v_message.created_at
    )
  );
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- public.ai_reserve
-- Returns jsonb { status, ... } for every expected outcome (the BFF maps them); raises for tampering / bad input:
--   28000 no user or bad signature   22023 bad argument or token window   23503 conversation / message not found
--   23505 request id reused with different parameters   P0001 pricing or plan limits unavailable (fail closed)
-- ---------------------------------------------------------------------------------------------------------------
create function public.ai_reserve(
  p_conversation_id uuid, p_user_message_id uuid, p_request_id uuid, p_mentor_id text, p_provider text, p_model text,
  p_prompt_chars integer, p_est_in integer, p_est_out integer, p_iat bigint, p_exp bigint, p_sig text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_now timestamptz;
  v_problem text;
  v_state private.ai_runtime_state;
  v_conv_mentor text;
  v_existing private.generation_events;
  v_live private.generation_events;
  v_assistant uuid;
  v_attempts integer;
  v_tier text;
  v_lim private.ai_plan_limits;
  v_in_flight integer;
  v_min_lease timestamptz;
  v_recent integer;
  v_t timestamptz;
  v_q jsonb;
  v_pin_id uuid;
  v_pout_id uuid;
  v_rate_in bigint;
  v_rate_out bigint;
  v_est_cost bigint;
  v_pstart date;
  v_bp private.ai_budget_periods;
  v_level smallint;
  v_event_id uuid;
  v_lease timestamptz;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  if p_conversation_id is null or p_user_message_id is null or p_request_id is null or p_provider is null
     or p_model is null or p_prompt_chars is null or p_est_in is null or p_est_out is null then
    raise exception 'invalid arguments' using errcode = '22023';
  end if;
  if p_prompt_chars < 0 or p_est_in < 0 or p_est_out < 1 then
    raise exception 'invalid arguments' using errcode = '22023';
  end if;

  -- 1. the signed token binds the user, ids, estimates and window (verification only; the key never leaves ledger_verify)
  v_problem := private.ledger_verify(
    private.ledger_canonical_reserve(v_uid, p_conversation_id, p_user_message_id, p_request_id, p_mentor_id,
                                     p_provider, p_model, p_prompt_chars, p_est_in, p_est_out, p_iat, p_exp),
    p_sig, p_iat, p_exp);
  if v_problem = 'bad_signature' then
    raise exception 'ledger signature rejected' using errcode = '28000';
  elsif v_problem is not null then
    raise exception 'ledger token rejected' using errcode = '22023';
  end if;

  -- 2. runtime switch (fail closed: a missing row is off)
  select * into v_state from private.ai_runtime_state s where s.id;
  if not found or not v_state.enabled then
    return pg_catalog.jsonb_build_object('status', 'disabled');
  end if;

  -- 3. serialise this user's admission, settlement and expiry
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ombre.ai.user:' || v_uid::text, 0));
  -- the lifecycle clock is read only once this user's lock is held, so every row committed by a transaction that held
  -- the lock earlier has created_at <= v_now and is counted by the usage snapshot
  v_now := clock_timestamp();

  -- 4. release stale reservations (charged at their estimate) before anything is counted
  perform private.ai_expire_stale(v_uid, 100);

  -- 5. ownership: the conversation is the caller's and its mentor is the signed one; the target is a real user message
  select c.mentor_id into v_conv_mentor from public.conversations c where c.id = p_conversation_id and c.user_id = v_uid;
  if not found then
    raise exception 'conversation not found' using errcode = '23503';
  end if;
  if v_conv_mentor is distinct from p_mentor_id then
    raise exception 'mentor mismatch' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.messages m
    where m.id = p_user_message_id and m.conversation_id = p_conversation_id and m.user_id = v_uid
      and m.role = 'user' and not m.is_demo
  ) then
    raise exception 'message not found' using errcode = '23503';
  end if;

  -- 6. idempotency on (user, request id)
  select * into v_existing from private.generation_events e where e.user_id = v_uid and e.request_id = p_request_id;
  if found then
    if v_existing.conversation_id <> p_conversation_id or v_existing.user_message_id <> p_user_message_id
       or v_existing.mentor_id is distinct from p_mentor_id or v_existing.provider <> p_provider
       or v_existing.model <> p_model or v_existing.prompt_chars <> p_prompt_chars
       or v_existing.est_in <> p_est_in or v_existing.est_out <> p_est_out then
      raise exception 'request id reused with different parameters' using errcode = '23505';
    end if;
    if v_existing.status = 'reserved' then
      return pg_catalog.jsonb_build_object('status', 'reserved', 'event_id', v_existing.id,
        'lease_expires_at', v_existing.lease_expires_at, 'tier', v_existing.tier, 'attempt', v_existing.attempt);
    end if;
    if v_existing.status = 'settled' and v_existing.outcome = 'success' and v_existing.persisted then
      return pg_catalog.jsonb_build_object('status', 'already_generated', 'assistant_message_id', v_existing.assistant_message_id);
    end if;
    raise exception 'request id already used' using errcode = '23505';
  end if;

  -- 7. duplicate protection for the message: one live reservation, one persisted success, at most 3 attempts
  select * into v_live from private.generation_events e
   where e.user_id = v_uid and e.user_message_id = p_user_message_id and e.status = 'reserved' limit 1;
  if found then
    return pg_catalog.jsonb_build_object('status', 'in_flight',
      'retry_after_seconds', greatest(1, ceil(extract(epoch from (v_live.lease_expires_at - v_now)))::integer));
  end if;
  select e.assistant_message_id into v_assistant from private.generation_events e
   where e.user_id = v_uid and e.user_message_id = p_user_message_id and e.outcome = 'success' and e.persisted limit 1;
  if found then
    return pg_catalog.jsonb_build_object('status', 'already_generated', 'assistant_message_id', v_assistant);
  end if;
  select count(*)::integer into v_attempts from private.generation_events e
   where e.user_id = v_uid and e.user_message_id = p_user_message_id;
  if v_attempts >= 3 then
    return pg_catalog.jsonb_build_object('status', 'attempts_exceeded');
  end if;

  -- 8. tier and paid-mentor gating, evaluated NOW against current entitlements and the current paid set
  v_tier := private.ai_effective_tier(v_uid, v_now);
  if p_mentor_id is not null and exists (select 1 from private.ai_paid_mentors pm where pm.mentor_id = p_mentor_id) then
    if not exists (
      select 1 from private.user_entitlements e
      where e.user_id = v_uid and e.valid_from <= v_now and e.valid_until > v_now and p_mentor_id = any (e.mentor_ids)
    ) then
      return pg_catalog.jsonb_build_object('status', 'mentor_locked');
    end if;
  end if;

  -- 9. request ceilings for the tier
  select * into v_lim from private.ai_plan_limits l where l.tier = v_tier;
  if not found then
    raise exception 'plan limits missing' using errcode = 'P0001';
  end if;
  if p_prompt_chars > v_lim.max_chars or p_est_in > v_lim.request_in_tokens or p_est_out > v_lim.request_out_tokens then
    return pg_catalog.jsonb_build_object('status', 'request_too_large');
  end if;

  -- 10. concurrent generations and burst
  select count(*)::integer, min(e.lease_expires_at) into v_in_flight, v_min_lease
    from private.generation_events e where e.user_id = v_uid and e.status = 'reserved';
  if v_in_flight >= v_lim.max_in_flight then
    return pg_catalog.jsonb_build_object('status', 'rate_limited',
      'retry_after_seconds', greatest(1, ceil(extract(epoch from (v_min_lease - v_now)))::integer));
  end if;
  select count(*)::integer into v_recent from private.generation_events e
   where e.user_id = v_uid and e.created_at > v_now - interval '60 seconds';
  if v_recent >= v_lim.burst_per_min then
    select e.created_at into v_t from private.generation_events e
     where e.user_id = v_uid and e.created_at > v_now - interval '60 seconds'
     order by e.created_at desc offset (v_lim.burst_per_min - 1) limit 1;
    return pg_catalog.jsonb_build_object('status', 'rate_limited',
      'retry_after_seconds', greatest(1, ceil(extract(epoch from (v_t + interval '60 seconds' - v_now)))::integer));
  end if;

  -- 11. quota: used + active reservations + this estimate must fit the daily (UTC) and rolling-3h limits
  v_q := private.ai_quota_check(v_uid, v_tier, v_now, p_est_in, p_est_out);
  if not (v_q->>'ok')::boolean then
    return pg_catalog.jsonb_build_object('status', 'quota_exceeded',
      'retry_after_seconds', (v_q->>'retry_after_seconds')::integer, 'reset_at', v_q->>'reset_at');
  end if;

  -- 12. pricing (fail closed on missing or ambiguous) and the estimated cost
  select p.pricing_id, p.rate into v_pin_id, v_rate_in from private.ai_price(p_provider, p_model, 'input_token', v_now) p;
  if not found then
    raise exception 'pricing unavailable' using errcode = 'P0001';
  end if;
  select p.pricing_id, p.rate into v_pout_id, v_rate_out from private.ai_price(p_provider, p_model, 'output_token', v_now) p;
  if not found then
    raise exception 'pricing unavailable' using errcode = 'P0001';
  end if;
  v_est_cost := private.ai_cost_micros(p_est_in, v_rate_in) + private.ai_cost_micros(p_est_out, v_rate_out);

  -- 13. monthly global budget (UTC month): reserved + spent + this cost must stay within the limit
  v_pstart := (date_trunc('month', v_now at time zone 'UTC'))::date;
  insert into private.ai_budget_periods (period_start, period_end, limit_micros)
  values (v_pstart, (v_pstart + interval '1 month')::date, v_state.budget_limit_micros)
  on conflict (period_start) do nothing;
  select * into v_bp from private.ai_budget_periods b where b.period_start = v_pstart for update;
  if v_bp.limit_micros <> v_state.budget_limit_micros then
    update private.ai_budget_periods b set limit_micros = v_state.budget_limit_micros, updated_at = v_now where b.id = v_bp.id;
    v_bp.limit_micros := v_state.budget_limit_micros;
  end if;
  if v_bp.reserved_micros + v_bp.spent_micros + v_est_cost > v_bp.limit_micros then
    return pg_catalog.jsonb_build_object('status', 'budget_blocked',
      'retry_after_seconds', greatest(1, ceil(extract(epoch from ((v_bp.period_end::timestamp at time zone 'UTC') - v_now)))::integer));
  end if;
  v_level := private.ai_budget_level(v_bp.reserved_micros + v_bp.spent_micros + v_est_cost, v_bp.limit_micros);
  update private.ai_budget_periods b
     set reserved_micros = b.reserved_micros + v_est_cost, level = v_level, updated_at = v_now
   where b.id = v_bp.id;

  -- 14. the reservation itself
  insert into private.generation_events (
    user_id, conversation_id, user_message_id, request_id, mentor_id, provider, model, tier, attempt,
    prompt_chars, est_in, est_out, est_cost_micros, pricing_id, pricing_out_id,
    rate_in_micros_per_mtok, rate_out_micros_per_mtok, budget_period_id, created_at, lease_expires_at
  ) values (
    v_uid, p_conversation_id, p_user_message_id, p_request_id, p_mentor_id, p_provider, p_model, v_tier, v_attempts + 1,
    p_prompt_chars, p_est_in, p_est_out, v_est_cost, v_pin_id, v_pout_id,
    v_rate_in, v_rate_out, v_bp.id, v_now, v_now + pg_catalog.make_interval(secs => v_state.lease_seconds)
  ) returning id, lease_expires_at into v_event_id, v_lease;

  return pg_catalog.jsonb_build_object('status', 'reserved', 'event_id', v_event_id, 'lease_expires_at', v_lease,
    'tier', v_tier, 'attempt', v_attempts + 1, 'budget_level', v_level);
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- public.ai_settle
-- Idempotent on event_id. Order inside the transaction: event row (the billing record) first, then the nested
-- persistence attempt, then the budget counter (last, so its row lock is held for the shortest time).
-- Returns { settled, persisted, assistant_message_id, message, already_settled, persist_error }.
-- ---------------------------------------------------------------------------------------------------------------
create function public.ai_settle(
  p_event_id uuid, p_request_id uuid, p_outcome text, p_usage_in integer, p_usage_out integer, p_usage_known boolean,
  p_latency_ms integer, p_reply_chars integer, p_iat bigint, p_exp bigint, p_sig text, p_content text default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_now timestamptz;
  v_problem text;
  v_ev private.generation_events;
  v_bp private.ai_budget_periods;
  v_cin integer;
  v_cout integer;
  v_basis text;
  v_cost bigint;
  v_was_expired boolean;
  v_persisted boolean := false;
  v_msg_id uuid;
  v_msg jsonb;
  v_pr jsonb;
  v_perr text;
  v_reserved bigint;
  v_spent bigint;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  if p_event_id is null or p_request_id is null or p_outcome is null or p_usage_in is null or p_usage_out is null
     or p_usage_known is null or p_latency_ms is null or p_reply_chars is null then
    raise exception 'invalid arguments' using errcode = '22023';
  end if;
  if p_outcome not in ('success', 'truncated', 'malformed', 'refused', 'timeout', 'unavailable',
                       'rate_limited', 'aborted', 'output_invalid', 'released_unsent') then
    raise exception 'invalid outcome' using errcode = '22023';
  end if;
  if p_usage_in < 0 or p_usage_out < 0 or p_latency_ms < 0 or p_reply_chars < 0
     or (not p_usage_known and (p_usage_in <> 0 or p_usage_out <> 0))
     or (p_content is not null and p_outcome <> 'success') then
    raise exception 'invalid arguments' using errcode = '22023';
  end if;

  v_problem := private.ledger_verify(
    private.ledger_canonical_settle(v_uid, p_event_id, p_request_id, p_outcome, p_usage_in, p_usage_out,
                                    p_usage_known, p_latency_ms, p_reply_chars, p_iat, p_exp),
    p_sig, p_iat, p_exp);
  if v_problem = 'bad_signature' then
    raise exception 'ledger signature rejected' using errcode = '28000';
  elsif v_problem is not null then
    raise exception 'ledger token rejected' using errcode = '22023';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ombre.ai.user:' || v_uid::text, 0));
  v_now := clock_timestamp();

  select * into v_ev from private.generation_events e
   where e.id = p_event_id and e.user_id = v_uid and e.request_id = p_request_id for update;
  if not found then
    raise exception 'event not found' using errcode = '23503';
  end if;

  -- a repeated settle returns the stored result and changes nothing
  if v_ev.status = 'settled' then
    if v_ev.assistant_message_id is not null then
      select pg_catalog.jsonb_build_object('id', m.id, 'conversation_id', m.conversation_id, 'seq', m.seq, 'role', m.role,
                                           'content', m.content, 'is_demo', m.is_demo, 'created_at', m.created_at)
        into v_msg from public.messages m where m.id = v_ev.assistant_message_id;
    end if;
    return pg_catalog.jsonb_build_object('settled', true, 'persisted', v_ev.persisted,
      'assistant_message_id', v_ev.assistant_message_id, 'message', v_msg, 'already_settled', true, 'persist_error', null);
  end if;

  v_was_expired := v_ev.status = 'expired';

  -- estimate -> charged usage, cost from the price snapshot taken at reserve time
  select c.charged_in, c.charged_out, c.basis into v_cin, v_cout, v_basis
    from private.ai_charge(p_outcome, p_usage_known, p_usage_in, p_usage_out, v_ev.est_in, v_ev.est_out, p_reply_chars) c;
  v_cost := private.ai_cost_micros(v_cin, coalesce(v_ev.rate_in_micros_per_mtok, 0))
          + private.ai_cost_micros(v_cout, coalesce(v_ev.rate_out_micros_per_mtok, 0));

  update private.generation_events e
     set status = 'settled', outcome = p_outcome, usage_known = p_usage_known, usage_in = p_usage_in, usage_out = p_usage_out,
         charged_in = v_cin, charged_out = v_cout, cost_micros = v_cost, cost_basis = v_basis,
         reply_chars = p_reply_chars, latency_ms = p_latency_ms, late = v_was_expired, settled_at = v_now
   where e.id = v_ev.id;

  -- persistence in a nested block: a failure here rolls back only the append, never the settlement above
  if p_outcome = 'success' and p_content is not null then
    begin
      v_pr := private.append_assistant_message_core(v_uid, v_ev.conversation_id, v_ev.user_message_id, p_content);
      v_msg := v_pr->'message';
      v_msg_id := (v_msg->>'id')::uuid;
      update private.generation_events e set persisted = true, assistant_message_id = v_msg_id where e.id = v_ev.id;
      v_persisted := true;
    exception when others then
      v_perr := sqlstate;
      v_persisted := false;
      v_msg := null;
      v_msg_id := null;
    end;
  end if;

  -- budget counter last: reserved -> spent (or, for a late settle, replace the estimate charged at expiry)
  select * into v_bp from private.ai_budget_periods b where b.id = v_ev.budget_period_id for update;
  if found then
    if v_was_expired then
      v_reserved := v_bp.reserved_micros;
      v_spent := greatest(v_bp.spent_micros - v_ev.est_cost_micros, 0) + v_cost;
    else
      v_reserved := greatest(v_bp.reserved_micros - v_ev.est_cost_micros, 0);
      v_spent := v_bp.spent_micros + v_cost;
    end if;
    update private.ai_budget_periods b
       set reserved_micros = v_reserved, spent_micros = v_spent,
           level = private.ai_budget_level(v_reserved + v_spent, v_bp.limit_micros), updated_at = v_now
     where b.id = v_bp.id;
  end if;

  return pg_catalog.jsonb_build_object('settled', true, 'persisted', v_persisted, 'assistant_message_id', v_msg_id,
    'message', v_msg, 'already_settled', false, 'persist_error', v_perr);
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Privileges: nothing for any client role except the two RPCs. The old public writer is dropped.
-- ---------------------------------------------------------------------------------------------------------------
drop function public.append_assistant_message(uuid, uuid, text);

revoke all on function private.ai_utc_day_start(timestamptz) from public, anon, authenticated;
revoke all on function private.ai_cost_micros(bigint, bigint) from public, anon, authenticated;
revoke all on function private.ai_budget_level(bigint, bigint) from public, anon, authenticated;
revoke all on function private.ai_charge(text, boolean, integer, integer, integer, integer, integer) from public, anon, authenticated;
revoke all on function private.ai_effective_tier(uuid, timestamptz) from public, anon, authenticated;
revoke all on function private.ai_price(text, text, text, timestamptz) from public, anon, authenticated;
revoke all on function private.ai_usage_snapshot(uuid, timestamptz) from public, anon, authenticated;
revoke all on function private.ai_quota_check(uuid, text, timestamptz, integer, integer) from public, anon, authenticated;
revoke all on function private.ai_expire_stale(uuid, integer) from public, anon, authenticated;
revoke all on function private.ai_budget_reconcile(uuid) from public, anon, authenticated;
revoke all on function private.append_assistant_message_core(uuid, uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.ai_reserve(uuid, uuid, uuid, text, text, text, integer, integer, integer, bigint, bigint, text) from public, anon, authenticated;
revoke all on function public.ai_settle(uuid, uuid, text, integer, integer, boolean, integer, integer, bigint, bigint, text, text) from public, anon, authenticated;
grant execute on function public.ai_reserve(uuid, uuid, uuid, text, text, text, integer, integer, integer, bigint, bigint, text) to authenticated;
grant execute on function public.ai_settle(uuid, uuid, text, integer, integer, boolean, integer, integer, bigint, bigint, text, text) to authenticated;
