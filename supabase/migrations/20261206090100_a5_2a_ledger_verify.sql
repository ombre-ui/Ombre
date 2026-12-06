-- A5.2a migration B: ledger token verification (verify-only) and the selfcheck RPC.
--
-- The database VERIFIES tokens; it never mints them. There is no function that signs, and none that returns a MAC:
-- the HMAC is computed inside private.ledger_verify and only compared, and the function returns a fixed reason code
-- (or NULL when the token is valid). The key is read from Supabase Vault (secret name 'ai_ledger_hmac_key'); it is
-- provisioned by an operator, never by a migration, and is never stored in a table, logged or returned.
-- The canonical builders mirror api/_lib/ai/ledgerToken.js field for field (LF-joined, lowercase uuid text,
-- decimal integers, '1'/'0' flag, empty string for no mentor).

create function private.ledger_canonical_reserve(
  p_user_id uuid, p_conversation_id uuid, p_user_message_id uuid, p_request_id uuid, p_mentor_id text,
  p_provider text, p_model text, p_prompt_chars integer, p_est_in integer, p_est_out integer, p_iat bigint, p_exp bigint
) returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case
    when p_user_id is null or p_conversation_id is null or p_user_message_id is null or p_request_id is null
      or p_provider is null or p_model is null or p_prompt_chars is null or p_est_in is null or p_est_out is null
      or p_iat is null or p_exp is null then null
    else concat_ws(E'\n', 'ombre.ai.ledger.reserve.v1', p_user_id::text, p_conversation_id::text, p_user_message_id::text,
      p_request_id::text, coalesce(p_mentor_id, ''), p_provider, p_model, p_prompt_chars::text, p_est_in::text,
      p_est_out::text, p_iat::text, p_exp::text)
  end
$$;

create function private.ledger_canonical_settle(
  p_user_id uuid, p_event_id uuid, p_request_id uuid, p_outcome text, p_usage_in integer, p_usage_out integer,
  p_usage_known boolean, p_latency_ms integer, p_reply_chars integer, p_iat bigint, p_exp bigint
) returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case
    when p_user_id is null or p_event_id is null or p_request_id is null or p_outcome is null or p_usage_in is null
      or p_usage_out is null or p_usage_known is null or p_latency_ms is null or p_reply_chars is null
      or p_iat is null or p_exp is null then null
    else concat_ws(E'\n', 'ombre.ai.ledger.settle.v1', p_user_id::text, p_event_id::text, p_request_id::text, p_outcome,
      p_usage_in::text, p_usage_out::text, case when p_usage_known then '1' else '0' end, p_latency_ms::text,
      p_reply_chars::text, p_iat::text, p_exp::text)
  end
$$;

create function private.ledger_canonical_selfcheck(p_user_id uuid, p_iat bigint, p_exp bigint) returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case
    when p_user_id is null or p_iat is null or p_exp is null then null
    else concat_ws(E'\n', 'ombre.ai.ledger.selfcheck.v1', p_user_id::text, p_iat::text, p_exp::text)
  end
$$;

-- Returns NULL when the token is valid, otherwise a fixed reason code. Window rules and their order match
-- ledgerWindowProblem() in Node: iat at most 60 s ahead, exp after iat, lifetime at most 600 s, exp not past.
-- Raises P0001 when the Vault key is missing (fail closed) and only after the window is valid.
create function private.ledger_verify(p_message text, p_sig text, p_iat bigint, p_exp bigint) returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now bigint := floor(extract(epoch from clock_timestamp()))::bigint;
  v_key text;
  v_expected bytea;
begin
  if p_message is null or p_sig is null or p_iat is null or p_exp is null then return 'bad_arguments'; end if;
  if p_iat > v_now + 60 then return 'iat_in_future'; end if;
  if p_exp <= p_iat then return 'exp_not_after_iat'; end if;
  if p_exp - p_iat > 600 then return 'lifetime_too_long'; end if;
  if p_exp <= v_now then return 'expired'; end if;
  if p_sig !~ '^[0-9a-f]{64}$' then return 'bad_signature'; end if;

  select s.decrypted_secret into v_key from vault.decrypted_secrets s where s.name = 'ai_ledger_hmac_key' limit 1;
  if v_key is null or v_key = '' then
    raise exception 'ledger key unavailable' using errcode = 'P0001';
  end if;

  v_expected := extensions.hmac(convert_to(p_message, 'UTF8'), convert_to(v_key, 'UTF8'), 'sha256');
  -- compare digests of both values so the comparison does not depend on where the first differing byte is
  if extensions.digest(v_expected, 'sha256') = extensions.digest(decode(p_sig, 'hex'), 'sha256') then
    return null;
  end if;
  return 'bad_signature';
end;
$$;

-- The selfcheck proves the server's HMAC key equals the Vault key, and reports the runtime switch. It writes nothing.
-- Returns { key_ok, enabled }; a wrong key is key_ok=false (and enabled=false), a malformed or stale token raises 22023,
-- a missing Vault key raises P0001, no signed-in user raises 28000.
create function public.ai_ledger_selfcheck(p_iat bigint, p_exp bigint, p_sig text) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_problem text;
  v_enabled boolean;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '28000';
  end if;
  v_problem := private.ledger_verify(private.ledger_canonical_selfcheck(v_uid, p_iat, p_exp), p_sig, p_iat, p_exp);
  if v_problem is null then
    select s.enabled into v_enabled from private.ai_runtime_state s where s.id;
    return jsonb_build_object('key_ok', true, 'enabled', coalesce(v_enabled, false));
  end if;
  if v_problem = 'bad_signature' then
    return jsonb_build_object('key_ok', false, 'enabled', false);
  end if;
  raise exception 'ledger token rejected' using errcode = '22023';
end;
$$;

revoke all on function private.ledger_canonical_reserve(uuid, uuid, uuid, uuid, text, text, text, integer, integer, integer, bigint, bigint) from public, anon, authenticated;
revoke all on function private.ledger_canonical_settle(uuid, uuid, uuid, text, integer, integer, boolean, integer, integer, bigint, bigint) from public, anon, authenticated;
revoke all on function private.ledger_canonical_selfcheck(uuid, bigint, bigint) from public, anon, authenticated;
revoke all on function private.ledger_verify(text, text, bigint, bigint) from public, anon, authenticated;
revoke all on function public.ai_ledger_selfcheck(bigint, bigint, text) from public, anon, authenticated;
grant execute on function public.ai_ledger_selfcheck(bigint, bigint, text) to authenticated;
