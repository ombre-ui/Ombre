// Static guards over the A5.2a Phase 2 migrations (no database needed). Behaviour is proven by
// tests/integration/ai-lifecycle.test.js and tests/integration/ai-append-core.test.js against real Postgres.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const DIR = fileURLToPath(new URL('../../supabase/migrations/', import.meta.url))
const C = '20261207090000_a5_2a_lifecycle_prep.sql'
const D = '20261207090100_a5_2a_ai_lifecycle.sql'
const strip = (sql) => sql.replace(/--[^\n]*/g, '')
const codeC = strip(readFileSync(`${DIR}${C}`, 'utf8'))
const codeD = strip(readFileSync(`${DIR}${D}`, 'utf8'))
const all = readdirSync(DIR).filter((n) => n.endsWith('.sql')).map((n) => ({ name: n, code: strip(readFileSync(`${DIR}${n}`, 'utf8')) }))
const bodyOf = (name) => {
  const start = codeD.indexOf(`create function ${name}(`)
  assert.ok(start >= 0, `${name} exists`)
  const end = codeD.indexOf('\n$$;', start)
  return codeD.slice(start, end + 4)
}
const at = (text, needle) => {
  const i = text.indexOf(needle)
  assert.ok(i >= 0, `missing: ${needle}`)
  return i
}

test('Phase 2 migrations are ordered after Phase 1 and follow the naming rule', () => {
  for (const name of [C, D]) assert.match(name, /^[0-9]{14}_[a-z0-9_]+\.sql$/)
  assert.ok(C > '20261206090100_a5_2a_ledger_verify.sql')
  assert.ok(D > C)
})

test('D creates exactly the expected functions; every one has an empty search_path', () => {
  const names = [...codeD.matchAll(/create function\s+([a-z_.]+)\s*\(/gi)].map((m) => m[1]).sort()
  assert.deepEqual(names, [
    'private.ai_budget_level', 'private.ai_budget_reconcile', 'private.ai_charge', 'private.ai_cost_micros', 'private.ai_effective_tier',
    'private.ai_expire_stale', 'private.ai_price', 'private.ai_quota_check', 'private.ai_usage_snapshot', 'private.ai_utc_day_start',
    'private.append_assistant_message_core', 'public.ai_reserve', 'public.ai_settle',
  ])
  const chunks = codeD.split(/create function /i).slice(1)
  assert.equal(chunks.length, 13)
  for (const chunk of chunks) assert.match(chunk.split('$$')[0], /set search_path = ''/)
})

test('SECURITY DEFINER is used only where RLS must be bypassed: reserve, settle, expiry and the message writer', () => {
  const definers = codeD.split(/create function /i).slice(1).filter((c) => /security definer/i.test(c.split('$$')[0])).map((c) => c.split('(')[0].trim()).sort()
  assert.deepEqual(definers, ['private.ai_expire_stale', 'private.append_assistant_message_core', 'public.ai_reserve', 'public.ai_settle'])
})

test('privileges: every function revoked from public, anon, authenticated; only ai_reserve and ai_settle are granted, to authenticated', () => {
  const grants = [...codeD.matchAll(/\bgrant\b[^;]*;/gi)].map((m) => m[0].replace(/\s+/g, ' ')).sort()
  assert.deepEqual(grants, [
    'grant execute on function public.ai_reserve(uuid, uuid, uuid, text, text, text, integer, integer, integer, bigint, bigint, text) to authenticated;',
    'grant execute on function public.ai_settle(uuid, uuid, text, integer, integer, boolean, integer, integer, bigint, bigint, text, text) to authenticated;',
  ])
  const revoked = [...codeD.matchAll(/revoke all on function ([a-z_.]+)\(/g)].map((m) => m[1]).sort()
  assert.equal(revoked.length, 13)
  assert.deepEqual(revoked, [...codeD.matchAll(/create function\s+([a-z_.]+)\s*\(/gi)].map((m) => m[1]).sort())
  assert.ok(!/from public, anon, authenticated;\s*grant[^;]*append_assistant_message_core/i.test(codeD))
})

test('the public append path is dropped, so assistant messages exist only through the signed settlement', () => {
  assert.match(codeD, /drop function public\.append_assistant_message\(uuid, uuid, text\);/)
  assert.ok(!/create (or replace )?function public\.append_assistant_message/i.test(codeD))
  assert.match(codeD, /private\.append_assistant_message_core\(v_uid, v_ev\.conversation_id, v_ev\.user_message_id, p_content\)/)
  for (const { name, code } of all.filter((f) => f.name > D)) assert.ok(!/grant[^;]*append_assistant_message/i.test(code), name)
})

test('no key material, signing or runtime enabling is introduced by Phase 2', () => {
  for (const code of [codeC, codeD]) {
    assert.ok(!/\bhmac\s*\(/i.test(code) && !/ai_ledger_hmac_key/.test(code) && !/create_secret|vault\./i.test(code))
    assert.ok(!/ai_runtime_state\s+set\s+enabled|enabled\s*=\s*true/i.test(code))
    assert.ok(!/gemini|google/i.test(code))
  }
})

test('reserve runs its checks in the locked order, and inserts the reservation last', () => {
  const body = bodyOf('public.ai_reserve')
  const order = [
    'private.ledger_verify(', 'private.ai_runtime_state s where s.id', 'pg_advisory_xact_lock', 'private.ai_expire_stale(v_uid, 100)',
    "from public.conversations c where c.id = p_conversation_id", 'e.request_id = p_request_id', "e.status = 'reserved' limit 1",
    'v_attempts >= 3', 'private.ai_effective_tier', "status', 'mentor_locked'", "status', 'request_too_large'", 'v_in_flight >= v_lim.max_in_flight',
    'v_recent >= v_lim.burst_per_min', 'private.ai_quota_check(', "'input_token'", "'output_token'", 'insert into private.ai_budget_periods',
    '> v_bp.limit_micros', 'reserved_micros = b.reserved_micros + v_est_cost', 'insert into private.generation_events',
  ]
  const positions = order.map((needle) => at(body, needle))
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'checks appear in the locked order')
})

test('settle records billing first, persists in a nested block, and updates the budget last; it is idempotent on event_id', () => {
  const body = bodyOf('public.ai_settle')
  const order = ['private.ledger_verify(', 'pg_advisory_xact_lock', 'for update;', "v_ev.status = 'settled'", 'private.ai_charge(', "set status = 'settled'", 'begin\n      v_pr := private.append_assistant_message_core', 'exception when others then', 'update private.ai_budget_periods b']
  const positions = order.map((needle) => at(body, needle))
  assert.deepEqual([...positions].sort((a, b) => a - b), positions)
  assert.match(body, /v_perr := sqlstate;/)
  assert.ok(!/raise[^;]*v_perr/.test(body), 'a persistence failure is reported, never re-raised')
  assert.match(body, /v_spent := greatest\(v_bp\.spent_micros - v_ev\.est_cost_micros, 0\) \+ v_cost;/)
  assert.match(body, /late = v_was_expired/)
})

test('time is the UTC calendar day for quotas, UTC month for the budget, and one clock throughout', () => {
  assert.match(bodyOf('private.ai_utc_day_start'), /date_trunc\('day', p_at at time zone 'UTC'\)\) at time zone 'UTC'/)
  assert.match(codeD, /date_trunc\('month', v_now at time zone 'UTC'\)/)
  assert.ok(!/\bnow\(\)/.test(codeD) && !/current_date|current_timestamp|Asia\/Kolkata/i.test(codeD), 'only clock_timestamp() and parameters')
  assert.match(codeD, /interval '3 hours'/)
})

test('no product number is hard-coded in the lifecycle: limits come from ai_plan_limits, the lease from ai_runtime_state', () => {
  for (const n of ['50000', '13000', '5000', '2000', '150000', '30000', '15000', '60000', '1400']) assert.ok(!new RegExp(`\\b${n}\\b`).test(codeD), n)
  assert.match(codeD, /pg_catalog\.make_interval\(secs => v_state\.lease_seconds\)/)
  assert.match(codeD, /v_attempts >= 3/)
})

test('budget: limit check, 80/90/95/100 levels, monthly period and reconciliation function', () => {
  const level = bodyOf('private.ai_budget_level')
  for (const pct of ['95', '90', '80']) assert.match(level, new RegExp(`p_limit \\* ${pct}`))
  assert.match(level, /when p_total >= p_limit then 4/)
  assert.match(codeD, /v_bp\.reserved_micros \+ v_bp\.spent_micros \+ v_est_cost > v_bp\.limit_micros/)
  assert.match(bodyOf('private.ai_budget_reconcile'), /'reserved_ledger'[\s\S]*'spent_ledger'/)
})

test('pricing: deterministic, exact beats wildcard, ambiguous or missing returns no row and reserve fails closed', () => {
  const price = bodyOf('private.ai_price')
  assert.match(price, /if v_exact > 1 then\s+return;/)
  assert.match(price, /p\.model = '\*'/)
  assert.equal((bodyOf('public.ai_reserve').match(/raise exception 'pricing unavailable' using errcode = 'P0001'/g) || []).length, 2)
  assert.match(bodyOf('private.ai_cost_micros'), /ceil\(\(p_tokens::numeric \* p_rate::numeric\) \/ 1000000\)::bigint/)
})

test('prep migration C: price snapshot columns, UTC-month budget shape, overlap trigger that lets exact duplicates reach the unique constraint', () => {
  for (const col of ['pricing_out_id', 'rate_in_micros_per_mtok', 'rate_out_micros_per_mtok']) assert.match(codeC, new RegExp(`add column ${col}`))
  assert.match(codeC, /constraint ai_budget_periods_utc_month check \(\s*extract\(day from period_start\) = 1\s+and period_end = \(period_start \+ interval '1 month'\)::date/)
  assert.match(codeC, /p\.effective_from <> new\.effective_from/)
  assert.match(codeC, /errcode = '23P01'/)
  assert.match(codeC, /create trigger provider_pricing_no_overlap\s+before insert or update on private\.provider_pricing/)
  assert.match(codeC, /revoke all on function private\.validate_pricing_window\(\) from public, anon, authenticated;/)
})
