-- Reference SQL builder for the A5.2 ledger token canonical message and MAC (temporary objects only).
-- It mirrors the A5.0 probe (a5_probe_private.canonical / mac) for the two ledger layouts. It is a TEST FIXTURE:
-- the real verifier is a later migration, and must build the message exactly like these functions do.
-- Used by tests/integration/ledger-token-parity.test.js, which wraps it in a transaction that is rolled back.
create function pg_temp.ledger_canonical_reserve(
  p_user uuid, p_conv uuid, p_msg uuid, p_req uuid, p_mentor text, p_provider text, p_model text,
  p_prompt_chars int, p_est_in int, p_est_out int, p_iat bigint, p_exp bigint
) returns text language sql immutable as $fn$
  select concat_ws(E'\n',
    'ombre.ai.ledger.reserve.v1',
    p_user::text, p_conv::text, p_msg::text, p_req::text,
    coalesce(p_mentor, ''), p_provider, p_model,
    p_prompt_chars::text, p_est_in::text, p_est_out::text,
    p_iat::text, p_exp::text)
$fn$;

create function pg_temp.ledger_canonical_settle(
  p_user uuid, p_event uuid, p_req uuid, p_outcome text,
  p_usage_in int, p_usage_out int, p_known boolean, p_latency_ms int, p_reply_chars int,
  p_iat bigint, p_exp bigint
) returns text language sql immutable as $fn$
  select concat_ws(E'\n',
    'ombre.ai.ledger.settle.v1',
    p_user::text, p_event::text, p_req::text, p_outcome,
    p_usage_in::text, p_usage_out::text, case when p_known then '1' else '0' end,
    p_latency_ms::text, p_reply_chars::text,
    p_iat::text, p_exp::text)
$fn$;

-- The key bytes are the UTF-8 bytes of the key text, like the probe's get_key() (convert_to(text, 'UTF8')).
create function pg_temp.ledger_mac(p_canonical text, p_key text) returns text language sql immutable as $fn$
  select encode(extensions.hmac(convert_to(p_canonical, 'UTF8'), convert_to(p_key, 'UTF8'), 'sha256'), 'hex')
$fn$;
