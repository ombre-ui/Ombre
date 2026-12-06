// A5.2a Phase 1 integration test against the REAL local Postgres (opt-in, like the A5.2 parity test).
//
//   supabase start
//   supabase db reset            # applies every migration, including the two A5.2a ones
//   LEDGER_PARITY=1 node --test tests/integration/ai-control-plane.test.js
//   (optional) LEDGER_PARITY_DB_CONTAINER=<name from: docker ps --format '{{.Names}}' | grep supabase_db>
//
// Skipped (never silently passed) unless LEDGER_PARITY=1. Every script runs inside a transaction that is ROLLED BACK,
// uses only throwaway fixture keys, and deletes nothing that outlives it. Rows are printed as "R|label|value".
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { canonicalLedgerMessage, canonicalSelfcheckMessage, signLedgerToken, signSelfcheckToken } from '../../api/_lib/ai/ledgerToken.js'
import { FIXTURE_SECRET, OTHER_FIXTURE_SECRET, VECTORS } from '../api/ledger-token-vectors.js'

const ENABLED = process.env.LEDGER_PARITY === '1'
const CONTAINER = process.env.LEDGER_PARITY_DB_CONTAINER || 'supabase_db_ombre'
const skip = ENABLED ? false : 'set LEDGER_PARITY=1 with the local Supabase stack running'

const lit = (value) => `'${String(value).replaceAll("'", "''")}'`
const TABLES = ['ai_runtime_state', 'ai_plan_limits', 'ai_paid_mentors', 'provider_pricing', 'ai_budget_periods', 'user_entitlements', 'generation_events']

function psql(script, vars = {}) {
  const args = ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-X', '-q', '-A', '-t', '-F', '|', '-v', 'ON_ERROR_STOP=1']
  for (const [k, v] of Object.entries(vars)) args.push('-v', `${k}=${v}`)
  args.push('-f', '-')
  const run = spawnSync('docker', args, { input: script, encoding: 'utf8' })
  assert.equal(run.status, 0, `psql via docker exec failed (container "${CONTAINER}"): ${run.stderr || run.error}`)
  const rows = new Map()
  for (const line of run.stdout.split('\n')) {
    if (!line.startsWith('R|')) continue
    const first = line.indexOf('|', 2)
    rows.set(line.slice(2, first), line.slice(first + 1))
  }
  return rows
}

// A script wrapper: transaction, a temp result table, optional Vault fixture, always rolled back.
function script({ key = null, body }) {
  return [
    'begin;',
    "delete from vault.secrets where name = 'ai_ledger_hmac_key';", // deterministic: local fixture only, rolled back
    key === null ? '' : "select vault.create_secret(:'key', 'ai_ledger_hmac_key');",
    'create temp table res (label text primary key, val text);',
    body,
    "select 'R', label, val from res order by label;",
    'rollback;',
  ].join('\n')
}

const record = (label, expr) => `insert into pg_temp.res values (${lit(label)}, ${expr});`
// Runs `sql` in a sub-transaction and records its SQLSTATE ('NO_ERROR' when it succeeds).
const expectState = (label, sql) =>
  `do $$ begin begin ${sql}; insert into pg_temp.res values (${lit(label)}, 'NO_ERROR'); exception when others then insert into pg_temp.res values (${lit(label)}, sqlstate); end; end $$;`

// ---- argument builders that mirror ai_reserve / ai_settle token fields (same as the A5.2 parity test) ----
function canonicalArgs(domain, f) {
  if (domain === 'reserve') {
    return [
      `${lit(f.userId)}::uuid`, `${lit(f.conversationId)}::uuid`, `${lit(f.userMessageId)}::uuid`, `${lit(f.requestId)}::uuid`,
      f.mentorId === null ? 'null::text' : `${lit(f.mentorId)}::text`, `${lit(f.provider)}::text`, `${lit(f.model)}::text`,
      `${f.promptChars}::int`, `${f.estIn}::int`, `${f.estOut}::int`, `${f.iat}::bigint`, `${f.exp}::bigint`,
    ]
  }
  return [
    `${lit(f.userId)}::uuid`, `${lit(f.eventId)}::uuid`, `${lit(f.requestId)}::uuid`, `${lit(f.outcome)}::text`,
    `${f.usageIn}::int`, `${f.usageOut}::int`, f.usageKnown ? 'true' : 'false', `${f.latencyMs}::int`, `${f.replyChars}::int`,
    `${f.iat}::bigint`, `${f.exp}::bigint`,
  ]
}
const canonicalExpr = (domain, f) => `private.ledger_canonical_${domain}(${canonicalArgs(domain, f).join(', ')})`
const verifyExpr = (domain, f, sig) => `coalesce(private.ledger_verify(${canonicalExpr(domain, f)}, ${lit(sig)}, ${f.iat}, ${f.exp}), 'OK')`

const nowSeconds = () => Math.floor(Date.now() / 1000)
const retimed = (v, iat = nowSeconds()) => ({ ...v.fields, iat, exp: iat + 300 })
const sign = (domain, fields, secret = FIXTURE_SECRET) => signLedgerToken(domain, fields, secret, { now: fields.iat })

const ALT = {
  reserve: {
    userId: '99999999-9999-4999-8999-999999999999', conversationId: '99999999-9999-4999-8999-999999999998',
    userMessageId: '99999999-9999-4999-8999-999999999997', requestId: '99999999-9999-4999-8999-999999999996',
    mentorId: 'bug-hunter', provider: 'cloudflare', model: 'another-model', promptChars: (f) => f.promptChars + 1,
    estIn: (f) => f.estIn + 1, estOut: (f) => f.estOut - 1,
  },
  settle: {
    userId: '99999999-9999-4999-8999-999999999999', eventId: '99999999-9999-4999-8999-999999999995',
    requestId: '99999999-9999-4999-8999-999999999996', outcome: 'truncated', usageIn: (f) => f.usageIn + 1,
    usageOut: (f) => f.usageOut + 1, usageKnown: (f) => !f.usageKnown, latencyMs: (f) => f.latencyMs + 1, replyChars: (f) => f.replyChars + 1,
  },
}
const altered = (domain, fields, name) => {
  const alt = ALT[domain][name]
  const value = typeof alt === 'function' ? alt(fields) : alt
  // a tamper that changes nothing would verify as OK and silently test nothing
  if (JSON.stringify(value) === JSON.stringify(fields[name])) throw new Error(`tamper value for ${domain}.${name} equals the vector value`)
  return { ...fields, [name]: value }
}

// ---------------------------------------------------------------------------------------------------------------
test('A5.2a structure: the seven tables, seeds, RLS, zero client privileges, and no usage_daily/usage_rolling', { skip }, () => {
  const rows = psql(
    script({
      body: [
        `insert into pg_temp.res select 'rls:' || c.relname, c.relrowsecurity::text from pg_class c where c.relnamespace = 'private'::regnamespace and c.relname = any (array[${TABLES.map(lit).join(',')}]);`,
        `insert into pg_temp.res select 'priv:' || t || ':' || r || ':' || p, has_table_privilege(r, 'private.' || t, p)::text
           from unnest(array[${TABLES.map(lit).join(',')}]) t, unnest(array['anon','authenticated']) r,
                unnest(array['select','insert','update','delete','truncate','references','trigger']) p;`,
        record('schema:authenticated_usage', "has_schema_privilege('authenticated', 'private', 'usage')::text"),
        record('schema:anon_usage', "has_schema_privilege('anon', 'private', 'usage')::text"),
        record('policies', "(select count(*) from pg_policies where schemaname = 'private')::text"),
        record('seed:limits', "(select string_agg(tier || ':' || daily_in || ',' || rolling3h_in || ',' || daily_out || ',' || rolling3h_out || ',' || request_in_tokens || ',' || request_out_tokens || ',' || max_chars, ';' order by tier) from private.ai_plan_limits)"),
        record('seed:paid_mentors', "(select string_agg(mentor_id, ',' order by mentor_id) from private.ai_paid_mentors)"),
        record('seed:pricing', "(select string_agg(provider || ':' || model || ':' || metric || ':' || usd_micros_per_million_tokens, ',' order by metric) from private.provider_pricing)"),
        record('seed:runtime_enabled', '(select enabled::text from private.ai_runtime_state)'),
        record('seed:runtime_rows', '(select count(*) from private.ai_runtime_state)::text'),
        record('seed:lease', '(select lease_seconds::text from private.ai_runtime_state)'),
        record('seed:budget_rows', '(select count(*) from private.ai_budget_periods)::text'),
        record('seed:entitlement_rows', '(select count(*) from private.user_entitlements)::text'),
        record('seed:event_rows', '(select count(*) from private.generation_events)::text'),
        record('no_usage_daily', "coalesce(to_regclass('public.usage_daily')::text, 'none') || '/' || coalesce(to_regclass('private.usage_daily')::text, 'none')"),
        record('no_usage_rolling', "coalesce(to_regclass('public.usage_rolling')::text, 'none') || '/' || coalesce(to_regclass('private.usage_rolling')::text, 'none')"),
      ].join('\n'),
    }),
  )
  for (const table of TABLES) assert.equal(rows.get(`rls:${table}`), 'true', `${table} has RLS`)
  const priv = [...rows].filter(([k]) => k.startsWith('priv:'))
  assert.equal(priv.length, TABLES.length * 2 * 7)
  for (const [k, v] of priv) assert.equal(v, 'false', k)
  assert.equal(rows.get('schema:authenticated_usage'), 'false')
  assert.equal(rows.get('schema:anon_usage'), 'false')
  assert.equal(rows.get('policies'), '0')
  assert.equal(rows.get('seed:limits'), 'free:50000,13000,5000,2000,13000,1400,60000;paid:150000,30000,15000,5000,30000,1400,60000')
  assert.equal(rows.get('seed:paid_mentors'), 'business-model-mentor,engineering-architect,movement-builder,planning-architect')
  assert.equal(rows.get('seed:pricing'), 'fake:*:input_token:0,fake:*:output_token:0')
  assert.equal(rows.get('seed:runtime_enabled'), 'false')
  assert.equal(rows.get('seed:runtime_rows'), '1')
  assert.equal(rows.get('seed:lease'), '150')
  for (const k of ['seed:budget_rows', 'seed:entitlement_rows', 'seed:event_rows']) assert.equal(rows.get(k), '0', k)
  assert.equal(rows.get('no_usage_daily'), 'none/none')
  assert.equal(rows.get('no_usage_rolling'), 'none/none')
})

test('A5.2a functions: execute rights, verify-only (hmac in exactly one function, no signing function)', { skip }, () => {
  const fn = (sig) => `to_regprocedure('${sig}')`
  const functions = {
    reserve: 'private.ledger_canonical_reserve(uuid,uuid,uuid,uuid,text,text,text,integer,integer,integer,bigint,bigint)',
    settle: 'private.ledger_canonical_settle(uuid,uuid,uuid,text,integer,integer,boolean,integer,integer,bigint,bigint)',
    selfcheckCanon: 'private.ledger_canonical_selfcheck(uuid,bigint,bigint)',
    verify: 'private.ledger_verify(text,text,bigint,bigint)',
    trigger: 'private.validate_entitlement_mentors()',
    selfcheck: 'public.ai_ledger_selfcheck(bigint,bigint,text)',
  }
  const rows = psql(
    script({
      body: [
        ...Object.entries(functions).flatMap(([name, sig]) => [
          record(`exists:${name}`, `(${fn(sig)} is not null)::text`),
          ...['anon', 'authenticated'].map((role) => record(`exec:${name}:${role}`, `has_function_privilege('${role}', ${fn(sig)}, 'execute')::text`)),
          record(`exec:${name}:public`, `(select coalesce(bool_or(a.grantee = 0), false) from pg_proc p cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = ${fn(sig)})::text`),
          record(`secdef:${name}`, `(select prosecdef::text from pg_proc where oid = ${fn(sig)})`),
          record(`path:${name}`, `(select coalesce(array_to_string(proconfig, ','), '') from pg_proc where oid = ${fn(sig)})`),
        ]),
        record('hmac_users', "(select string_agg(n.nspname || '.' || p.proname, ',' order by p.proname) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public','private') and p.prokind = 'f' and pg_get_functiondef(p.oid) ~* 'hmac\\s*\\(')"),
        record('signing_names', "(select coalesce(string_agg(n.nspname || '.' || p.proname, ','), 'none') from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public','private') and p.proname ~* '(^|_)(sign|mint|issue)')"),
        record('verify_returns', "(select pg_get_function_result(oid) from pg_proc where oid = to_regprocedure('private.ledger_verify(text,text,bigint,bigint)'))"),
        record('key_mentions', "(select string_agg(n.nspname || '.' || p.proname, ',' order by p.proname) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public','private') and p.prokind = 'f' and pg_get_functiondef(p.oid) like '%ai_ledger_hmac_key%')"),
      ].join('\n'),
    }),
  )
  for (const name of Object.keys(functions)) {
    assert.equal(rows.get(`exists:${name}`), 'true', `${name} exists`)
    assert.equal(rows.get(`exec:${name}:public`), 'false', `${name}: PUBLIC has no execute`)
    assert.equal(rows.get(`exec:${name}:anon`), 'false', `${name}: anon`)
    assert.equal(rows.get(`exec:${name}:authenticated`), name === 'selfcheck' ? 'true' : 'false', `${name}: authenticated`)
    assert.match(rows.get(`path:${name}`), /search_path=""/, `${name}: empty search_path`)
  }
  assert.equal(rows.get('secdef:verify'), 'true')
  assert.equal(rows.get('secdef:selfcheck'), 'true')
  assert.equal(rows.get('hmac_users'), 'private.ledger_verify', 'hmac() is used by exactly one function')
  assert.equal(rows.get('signing_names'), 'none', 'no function that signs, mints or issues')
  assert.equal(rows.get('verify_returns'), 'text', 'verify returns a reason code, never a MAC')
  assert.equal(rows.get('key_mentions'), 'private.ledger_verify', 'the Vault key name is read only inside ledger_verify')
})

// ---------------------------------------------------------------------------------------------------------------
test('A5.2a constraints: entitlements, ledger rows, pricing, limits, runtime row', { skip }, () => {
  const uid = '11111111-1111-4111-8111-111111111111'
  const base = (over = {}) => {
    const v = {
      user_id: uid, conversation_id: '22222222-2222-4222-8222-222222222222', user_message_id: '33333333-3333-4333-8333-333333333333',
      request_id: '44444444-4444-4444-8444-444444444444', mentor_id: null, provider: 'fake', model: 'm', tier: 'free', attempt: 1,
      prompt_chars: 10, est_in: 10, est_out: 1400, est_cost_micros: 0, ...over,
    }
    const cols = Object.keys(v)
    const vals = cols.map((c) => (v[c] === null ? 'null' : typeof v[c] === 'number' ? String(v[c]) : lit(v[c])))
    return `insert into private.generation_events (${cols.join(', ')}, lease_expires_at) values (${vals.join(', ')}, now() + interval '150 seconds')`
  }
  const ID = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`
  const settledRow = (over) => base({ status: 'settled', outcome: 'success', ...over })
  const body = [
    `insert into auth.users (id, email) values (${lit(uid)}, 'a5-2a-test@example.test');`,
    // entitlements
    expectState('ent:valid', `insert into private.user_entitlements (user_id, mentor_ids, valid_until) values (${lit(uid)}, array['business-model-mentor','movement-builder'], now() + interval '30 days')`),
    expectState('ent:duplicate_user', `insert into private.user_entitlements (user_id, mentor_ids, valid_until) values (${lit(uid)}, array['planning-architect'], now() + interval '30 days')`),
    expectState('ent:garbage_mentor', `update private.user_entitlements set mentor_ids = array['not-a-mentor'] where user_id = ${lit(uid)}`),
    expectState('ent:free_mentor', `update private.user_entitlements set mentor_ids = array['bug-hunter'] where user_id = ${lit(uid)}`),
    expectState('ent:duplicate_ids', `update private.user_entitlements set mentor_ids = array['movement-builder','movement-builder'] where user_id = ${lit(uid)}`),
    expectState('ent:null_element', `update private.user_entitlements set mentor_ids = array[null,'movement-builder']::text[] where user_id = ${lit(uid)}`),
    expectState('ent:empty', `update private.user_entitlements set mentor_ids = array[]::text[] where user_id = ${lit(uid)}`),
    expectState('ent:five_ids', `update private.user_entitlements set mentor_ids = array['business-model-mentor','engineering-architect','planning-architect','movement-builder','movement-builder'] where user_id = ${lit(uid)}`),
    expectState('ent:all_four', `update private.user_entitlements set mentor_ids = array['business-model-mentor','engineering-architect','planning-architect','movement-builder'] where user_id = ${lit(uid)}`),
    expectState('ent:window_inverted', `update private.user_entitlements set valid_until = valid_from where user_id = ${lit(uid)}`),
    expectState('ent:expired_is_storable', `update private.user_entitlements set valid_from = now() - interval '2 days', valid_until = now() - interval '1 day' where user_id = ${lit(uid)}`),
    expectState('ent:unknown_user', `insert into private.user_entitlements (user_id, mentor_ids, valid_until) values (${lit(ID(9))}, array['movement-builder'], now() + interval '1 day')`),
    // ledger rows
    expectState('evt:base', base()),
    expectState('evt:same_request_id', base({ user_message_id: ID(5) })),
    expectState('evt:second_live_same_message', base({ request_id: ID(6) })),
    expectState('evt:other_user_same_ids_ok', base({ user_id: ID(7) })),
    expectState('evt:est_out_1401', base({ request_id: ID(1), user_message_id: ID(1), est_out: 1401 })),
    expectState('evt:prompt_60001', base({ request_id: ID(2), user_message_id: ID(2), prompt_chars: 60001 })),
    expectState('evt:attempt_4', base({ request_id: ID(3), user_message_id: ID(3), attempt: 4 })),
    expectState('evt:attempt_0', base({ request_id: ID(4), user_message_id: ID(4), attempt: 0 })),
    expectState('evt:bad_tier', base({ request_id: ID(8), user_message_id: ID(8), tier: 'gold' })),
    expectState('evt:bad_mentor', base({ request_id: ID(1), user_message_id: ID(1), mentor_id: 'Bad_ID' })),
    expectState('evt:bad_provider', base({ request_id: ID(1), user_message_id: ID(1), provider: 'has space' })),
    expectState('evt:settled_without_fields', base({ request_id: ID(1), user_message_id: ID(1), status: 'settled' })),
    expectState('evt:outcome_while_reserved', base({ request_id: ID(1), user_message_id: ID(1), outcome: 'success' })),
    expectState('evt:expired_ok', base({ request_id: ID(1), user_message_id: ID(1), status: 'expired', outcome: 'expired' })),
    expectState('evt:expired_wrong_outcome', base({ request_id: ID(2), user_message_id: ID(2), status: 'expired', outcome: 'success' })),
    expectState('evt:persisted_needs_message', base({ request_id: ID(2), user_message_id: ID(2), persisted: true })),
    // a settled success that is persisted, then a second persisted success for the same message
    expectState('evt:settled_persisted_ok', `insert into private.generation_events (user_id, conversation_id, user_message_id, request_id, provider, model, tier, attempt, prompt_chars, est_in, est_out, est_cost_micros, lease_expires_at, status, outcome, settled_at, charged_in, charged_out, cost_micros, cost_basis, persisted, assistant_message_id) values (${lit(uid)}, ${lit(ID(1))}, ${lit(ID(3))}, ${lit(ID(3))}, 'fake', 'm', 'free', 1, 1, 1, 1, 0, now(), 'settled', 'success', now(), 1, 1, 0, 'actual', true, ${lit(ID(4))})`),
    expectState('evt:second_persisted_success', `insert into private.generation_events (user_id, conversation_id, user_message_id, request_id, provider, model, tier, attempt, prompt_chars, est_in, est_out, est_cost_micros, lease_expires_at, status, outcome, settled_at, charged_in, charged_out, cost_micros, cost_basis, persisted, assistant_message_id) values (${lit(uid)}, ${lit(ID(1))}, ${lit(ID(3))}, ${lit(ID(5))}, 'fake', 'm', 'free', 2, 1, 1, 1, 0, now(), 'settled', 'success', now(), 1, 1, 0, 'actual', true, ${lit(ID(6))})`),
    expectState('evt:unpersisted_success_ok', `insert into private.generation_events (user_id, conversation_id, user_message_id, request_id, provider, model, tier, attempt, prompt_chars, est_in, est_out, est_cost_micros, lease_expires_at, status, outcome, settled_at, charged_in, charged_out, cost_micros, cost_basis, persisted) values (${lit(uid)}, ${lit(ID(1))}, ${lit(ID(3))}, ${lit(ID(7))}, 'fake', 'm', 'free', 2, 1, 1, 1, 0, now(), 'settled', 'success', now(), 1, 1, 0, 'actual', false)`),
    // pricing
    expectState('price:wildcard_real_provider', "insert into private.provider_pricing (provider, model, metric, usd_micros_per_million_tokens, effective_from) values ('gemini', '*', 'input_token', 1, now())"),
    expectState('price:duplicate', "insert into private.provider_pricing (provider, model, metric, usd_micros_per_million_tokens, effective_from) values ('fake', '*', 'input_token', 0, '2026-01-01T00:00:00Z')"),
    expectState('price:inverted_window', "insert into private.provider_pricing (provider, model, metric, usd_micros_per_million_tokens, effective_from, effective_to) values ('fake', 'x', 'input_token', 0, now(), now() - interval '1 day')"),
    expectState('price:negative', "insert into private.provider_pricing (provider, model, metric, usd_micros_per_million_tokens, effective_from) values ('fake', 'x', 'input_token', -1, now())"),
    expectState('price:bad_metric', "insert into private.provider_pricing (provider, model, metric, usd_micros_per_million_tokens, effective_from) values ('fake', 'x', 'research_unit', 1, now())"),
    // limits, runtime row, budget
    expectState('limits:request_exceeds_window', "update private.ai_plan_limits set request_in_tokens = 13001 where tier = 'free'"),
    expectState('limits:out_ceiling_1401', "update private.ai_plan_limits set request_out_tokens = 1401 where tier = 'paid'"),
    expectState('limits:chars_60001', "update private.ai_plan_limits set max_chars = 60001 where tier = 'paid'"),
    expectState('limits:window_order', "update private.ai_plan_limits set rolling3h_in = 50001 where tier = 'free'"),
    expectState('runtime:second_row', 'insert into private.ai_runtime_state (id) values (false)'),
    expectState('runtime:lease_too_short', 'update private.ai_runtime_state set lease_seconds = 10'),
    expectState('runtime:lease_60', 'update private.ai_runtime_state set lease_seconds = 60'),
    expectState('runtime:lease_129', 'update private.ai_runtime_state set lease_seconds = 129'),
    expectState('runtime:lease_130', 'update private.ai_runtime_state set lease_seconds = 130'),
    expectState('runtime:lease_601', 'update private.ai_runtime_state set lease_seconds = 601'),
    expectState('budget:negative', "insert into private.ai_budget_periods (period_start, period_end, limit_micros, reserved_micros) values ('2027-01-01', '2027-02-01', 100, -1)"),
    expectState('budget:level_5', "insert into private.ai_budget_periods (period_start, period_end, limit_micros, level) values ('2027-01-01', '2027-02-01', 100, 5)"),
    expectState('budget:range', "insert into private.ai_budget_periods (period_start, period_end, limit_micros) values ('2027-02-01', '2027-02-01', 100)"),
  ].join('\n')
  const rows = psql(script({ body }))
  const states = {
    'ent:valid': 'NO_ERROR', 'ent:duplicate_user': '23505', 'ent:garbage_mentor': '23514', 'ent:free_mentor': '23514', 'ent:duplicate_ids': '23514',
    'ent:null_element': '23514', 'ent:empty': '23514', 'ent:five_ids': '23514', 'ent:all_four': 'NO_ERROR', 'ent:window_inverted': '23514',
    'ent:expired_is_storable': 'NO_ERROR', 'ent:unknown_user': '23503',
    'evt:base': 'NO_ERROR', 'evt:same_request_id': '23505', 'evt:second_live_same_message': '23505', 'evt:other_user_same_ids_ok': 'NO_ERROR',
    'evt:est_out_1401': '23514', 'evt:prompt_60001': '23514', 'evt:attempt_4': '23514', 'evt:attempt_0': '23514', 'evt:bad_tier': '23514',
    'evt:bad_mentor': '23514', 'evt:bad_provider': '23514', 'evt:settled_without_fields': '23514', 'evt:outcome_while_reserved': '23514',
    'evt:expired_ok': 'NO_ERROR', 'evt:expired_wrong_outcome': '23514', 'evt:persisted_needs_message': '23514',
    'evt:settled_persisted_ok': 'NO_ERROR', 'evt:second_persisted_success': '23505', 'evt:unpersisted_success_ok': 'NO_ERROR',
    'price:wildcard_real_provider': '23514', 'price:duplicate': '23505', 'price:inverted_window': '23514', 'price:negative': '23514', 'price:bad_metric': '23514',
    'limits:request_exceeds_window': '23514', 'limits:out_ceiling_1401': '23514', 'limits:chars_60001': '23514', 'limits:window_order': '23514',
    'runtime:second_row': '23514', 'runtime:lease_too_short': '23514', 'runtime:lease_60': '23514', 'runtime:lease_129': '23514', 'runtime:lease_130': 'NO_ERROR', 'runtime:lease_601': '23514',
    'budget:negative': '23514', 'budget:level_5': '23514', 'budget:range': '23514',
  }
  for (const [label, expected] of Object.entries(states)) assert.equal(rows.get(label), expected, label)
})

// ---------------------------------------------------------------------------------------------------------------
test('A5.2a verify parity: SQL canonical bytes equal Node for every vector, and the Node signature verifies in SQL', { skip }, () => {
  const live = VECTORS.map((v) => ({ v, fields: retimed(v) }))
  const body = [
    ...VECTORS.map((v) => record(`canon:${v.label}`, `encode(convert_to(${canonicalExpr(v.domain, v.fields)}, 'UTF8'), 'hex')`)),
    ...live.map(({ v, fields }) => record(`verify:${v.label}`, verifyExpr(v.domain, fields, sign(v.domain, fields)))),
    record('canon:selfcheck', `encode(convert_to(private.ledger_canonical_selfcheck(${lit(VECTORS[0].fields.userId)}::uuid, 1800000000, 1800000300), 'UTF8'), 'hex')`),
  ].join('\n')
  const rows = psql(script({ key: FIXTURE_SECRET, body }), { key: FIXTURE_SECRET })
  for (const v of VECTORS) {
    assert.equal(rows.get(`canon:${v.label}`), Buffer.from(canonicalLedgerMessage(v.domain, v.fields), 'utf8').toString('hex'), `${v.label}: canonical bytes`)
  }
  for (const { v } of live) assert.equal(rows.get(`verify:${v.label}`), 'OK', `${v.label}: signature verifies`)
  const selfcheck = canonicalSelfcheckMessage({ userId: VECTORS[0].fields.userId, iat: 1800000000, exp: 1800000300 })
  assert.equal(rows.get('canon:selfcheck'), Buffer.from(selfcheck, 'utf8').toString('hex'))
})

test('A5.2a verify negatives: tampered fields, wrong user, domain swap, wrong signature, window rules, null message', { skip }, () => {
  const reserve = VECTORS.find((v) => v.domain === 'reserve')
  const settle = VECTORS.find((v) => v.domain === 'settle')
  const iat = nowSeconds()
  const rf = retimed(reserve, iat)
  const sf = retimed(settle, iat)
  const rsig = sign('reserve', rf)
  const ssig = sign('settle', sf)
  const body = []
  for (const name of Object.keys(ALT.reserve)) body.push(record(`tamper:reserve:${name}`, verifyExpr('reserve', altered('reserve', rf, name), rsig)))
  for (const name of Object.keys(ALT.settle)) body.push(record(`tamper:settle:${name}`, verifyExpr('settle', altered('settle', sf, name), ssig)))
  body.push(record('tamper:reserve:iat', verifyExpr('reserve', { ...rf, iat: rf.iat + 1, exp: rf.exp + 1 }, rsig)))
  body.push(record('tamper:reserve:exp', verifyExpr('reserve', { ...rf, exp: rf.exp + 1 }, rsig)))
  body.push(record('tamper:settle:iat', verifyExpr('settle', { ...sf, iat: sf.iat + 1, exp: sf.exp + 1 }, ssig)))
  // a signature for one domain never verifies as another
  const swapped = { reserve: rsig, settle: ssig }
  body.push(record('swap:settle_sig_on_reserve_message', verifyExpr('reserve', rf, swapped.settle)))
  body.push(record('swap:reserve_sig_on_settle_message', verifyExpr('settle', sf, swapped.reserve)))
  const selfSig = signSelfcheckToken({ userId: rf.userId, iat, exp: iat + 300 }, FIXTURE_SECRET, { now: iat })
  body.push(record('swap:selfcheck_sig_on_reserve_message', verifyExpr('reserve', rf, selfSig)))
  // signature problems
  body.push(record('sig:other_key', verifyExpr('reserve', rf, sign('reserve', rf, OTHER_FIXTURE_SECRET))))
  body.push(record('sig:uppercase', verifyExpr('reserve', rf, rsig.toUpperCase())))
  body.push(record('sig:short', verifyExpr('reserve', rf, rsig.slice(0, 63))))
  body.push(record('sig:non_hex', verifyExpr('reserve', rf, 'z'.repeat(64))))
  body.push(record('sig:empty', verifyExpr('reserve', rf, '')))
  // window rules (the window is checked before the signature, so any 64-hex signature shows the window reason)
  const zero = '0'.repeat(64)
  const win = (a, b) => ({ ...rf, iat: a, exp: b })
  body.push(record('win:expired', verifyExpr('reserve', win(iat - 700, iat - 100), sign('reserve', win(iat - 700, iat - 100)))))
  body.push(record('win:future', verifyExpr('reserve', win(iat + 120, iat + 420), sign('reserve', win(iat + 120, iat + 420)))))
  body.push(record('win:too_long', verifyExpr('reserve', win(iat, iat + 601), zero)))
  body.push(record('win:exp_not_after_iat', verifyExpr('reserve', win(iat, iat), zero)))
  body.push(record('win:600_ok', verifyExpr('reserve', win(iat, iat + 600), sign('reserve', win(iat, iat + 600)))))
  body.push(record('win:skew_60_ok', verifyExpr('reserve', win(iat + 55, iat + 355), sign('reserve', win(iat + 55, iat + 355)))))
  body.push(record('null_message', `coalesce(private.ledger_verify(null, ${lit(rsig)}, ${rf.iat}, ${rf.exp}), 'OK')`))
  body.push(record('null_field_in_canonical', `coalesce(private.ledger_canonical_reserve(${lit(rf.userId)}::uuid, null, ${lit(rf.userMessageId)}::uuid, ${lit(rf.requestId)}::uuid, null, 'p', 'm', 1, 1, 1, ${iat}, ${iat + 300}), 'NULL')`))
  const rows = psql(script({ key: FIXTURE_SECRET, body: body.join('\n') }), { key: FIXTURE_SECRET })
  for (const [label, value] of rows) {
    if (label.startsWith('tamper:') || label.startsWith('swap:') || label.startsWith('sig:')) assert.equal(value, 'bad_signature', label)
  }
  assert.equal(rows.get('win:expired'), 'expired')
  assert.equal(rows.get('win:future'), 'iat_in_future')
  assert.equal(rows.get('win:too_long'), 'lifetime_too_long')
  assert.equal(rows.get('win:exp_not_after_iat'), 'exp_not_after_iat')
  assert.equal(rows.get('win:600_ok'), 'OK')
  assert.equal(rows.get('win:skew_60_ok'), 'OK')
  assert.equal(rows.get('null_message'), 'bad_arguments')
  assert.equal(rows.get('null_field_in_canonical'), 'NULL')
  assert.ok([...rows.keys()].filter((k) => k.startsWith('tamper:')).length >= 22)
})

test('A5.2a missing Vault key: verify raises P0001 for a valid window (fail closed) and the selfcheck raises too', { skip }, () => {
  const iat = nowSeconds()
  const f = { ...retimed(VECTORS.find((v) => v.domain === 'reserve'), iat) }
  const sig = sign('reserve', f)
  const uid = f.userId
  const selfSig = signSelfcheckToken({ userId: uid, iat, exp: iat + 300 }, FIXTURE_SECRET, { now: iat })
  const asUser = (label, call) =>
    `do $$ declare v text; begin perform set_config('request.jwt.claims', json_build_object('sub', ${lit(uid)}, 'role', 'authenticated')::text, true); set local role authenticated; begin v := ${call}::text; exception when others then v := 'ERR:' || sqlstate; end; reset role; insert into pg_temp.res values (${lit(label)}, v); end $$;`
  const body = [
    expectState('verify:missing_key', `perform ${verifyExpr('reserve', f, sig)}`),
    asUser('selfcheck:missing_key', `public.ai_ledger_selfcheck(${iat}, ${iat + 300}, ${lit(selfSig)})`),
  ].join('\n')
  const rows = psql(script({ key: null, body }))
  assert.equal(rows.get('verify:missing_key'), 'P0001')
  assert.equal(rows.get('selfcheck:missing_key'), 'ERR:P0001')
})

test('A5.2a selfcheck RPC: key match, runtime switch, wrong key, bad window, anonymous, anon role', { skip }, () => {
  const iat = nowSeconds()
  const uid = VECTORS[0].fields.userId
  const exp = iat + 300
  const good = signSelfcheckToken({ userId: uid, iat, exp }, FIXTURE_SECRET, { now: iat })
  const wrongKey = signSelfcheckToken({ userId: uid, iat, exp }, OTHER_FIXTURE_SECRET, { now: iat })
  const otherUser = signSelfcheckToken({ userId: '99999999-9999-4999-8999-999999999999', iat, exp }, FIXTURE_SECRET, { now: iat })
  const expired = signSelfcheckToken({ userId: uid, iat: iat - 700, exp: iat - 100 }, FIXTURE_SECRET, { now: iat - 700 })
  const future = signSelfcheckToken({ userId: uid, iat: iat + 120, exp: iat + 420 }, FIXTURE_SECRET, { now: iat + 120 })
  const call = (a, b, s) => `public.ai_ledger_selfcheck(${a}, ${b}, ${lit(s)})`
  const run = (label, call_, { role = 'authenticated', sub = uid } = {}) =>
    `do $$ declare v text; begin perform set_config('request.jwt.claims', ${sub === null ? "'{}'" : `json_build_object('sub', ${lit(sub)}, 'role', ${lit(role)})::text`}, true); set local role ${role}; begin v := ${call_}::text; exception when others then v := 'ERR:' || sqlstate; end; reset role; insert into pg_temp.res values (${lit(label)}, v); end $$;`
  const body = [
    run('sc:ok_disabled', call(iat, exp, good)),
    'update private.ai_runtime_state set enabled = true;',
    run('sc:ok_enabled', call(iat, exp, good)),
    run('sc:wrong_key', call(iat, exp, wrongKey)),
    run('sc:other_user_token', call(iat, exp, otherUser)),
    run('sc:expired', call(iat - 700, iat - 100, expired)),
    run('sc:future', call(iat + 120, iat + 420, future)),
    run('sc:too_long', call(iat, iat + 601, '0'.repeat(64))),
    run('sc:anonymous', call(iat, exp, good), { sub: null }),
    run('sc:anon_role', call(iat, exp, good), { role: 'anon' }),
    record('sc:no_row_written', '(select count(*) from private.generation_events)::text'),
  ].join('\n')
  const rows = psql(script({ key: FIXTURE_SECRET, body }), { key: FIXTURE_SECRET })
  const json = (label) => JSON.parse(rows.get(label))
  assert.deepEqual(json('sc:ok_disabled'), { key_ok: true, enabled: false })
  assert.deepEqual(json('sc:ok_enabled'), { key_ok: true, enabled: true })
  assert.deepEqual(json('sc:wrong_key'), { key_ok: false, enabled: false }, 'a wrong key never reports enabled')
  assert.deepEqual(json('sc:other_user_token'), { key_ok: false, enabled: false }, 'the user is bound in the token')
  assert.equal(rows.get('sc:expired'), 'ERR:22023')
  assert.equal(rows.get('sc:future'), 'ERR:22023')
  assert.equal(rows.get('sc:too_long'), 'ERR:22023')
  assert.equal(rows.get('sc:anonymous'), 'ERR:28000')
  assert.equal(rows.get('sc:anon_role'), 'ERR:42501')
  assert.equal(rows.get('sc:no_row_written'), '0')
})

test('A5.2a key mismatch: a token signed with a different key than Vault holds reports key_ok=false', { skip }, () => {
  const iat = nowSeconds()
  const uid = VECTORS[0].fields.userId
  const sig = signSelfcheckToken({ userId: uid, iat, exp: iat + 300 }, FIXTURE_SECRET, { now: iat })
  const body = `do $$ declare v text; begin perform set_config('request.jwt.claims', json_build_object('sub', ${lit(uid)}, 'role', 'authenticated')::text, true); set local role authenticated; v := public.ai_ledger_selfcheck(${iat}, ${iat + 300}, ${lit(sig)})::text; reset role; insert into pg_temp.res values ('sc:mismatch', v); end $$;`
  const rows = psql(script({ key: OTHER_FIXTURE_SECRET, body }), { key: OTHER_FIXTURE_SECRET })
  assert.deepEqual(JSON.parse(rows.get('sc:mismatch')), { key_ok: false, enabled: false })
})
