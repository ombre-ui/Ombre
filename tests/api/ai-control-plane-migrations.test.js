// Static guards over the A5.2a migrations (no database needed). The real-Postgres checks are in
// tests/integration/ai-control-plane.test.js.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { MENTOR_IDS, isMentorId } from '../../src/features/mentors/catalogData.js'
import { MENTOR_PROMPT_IDS, resolveSystemPrompt } from '../../api/_lib/ai/prompts.js'
import { LEDGER_DOMAINS, LEDGER_SELFCHECK_DOMAIN } from '../../api/_lib/ai/ledgerToken.js'

const DIR = fileURLToPath(new URL('../../supabase/migrations/', import.meta.url))
const A = '20261206090000_a5_2a_control_tables.sql'
const B = '20261206090100_a5_2a_ledger_verify.sql'
const read = (name) => readFileSync(`${DIR}${name}`, 'utf8')
const sqlA = read(A)
const sqlB = read(B)
const all = readdirSync(DIR).filter((n) => n.endsWith('.sql')).map((n) => ({ name: n, sql: read(n) }))
const stripComments = (sql) => sql.replace(/--[^\n]*/g, '')
const codeA = stripComments(sqlA)
const codeB = stripComments(sqlB)

const TABLES = ['ai_runtime_state', 'ai_plan_limits', 'ai_paid_mentors', 'provider_pricing', 'ai_budget_periods', 'user_entitlements', 'generation_events']

test('migration files follow the naming rule and sort after the A5.1 migration', () => {
  for (const name of [A, B]) assert.match(name, /^[0-9]{14}_[a-z0-9_]+\.sql$/)
  assert.ok(A > '20261118120000_a5_1_append_assistant_message.sql')
  assert.ok(B > A)
})

test('A creates exactly the seven control-plane tables, all in the private schema, and no public table', () => {
  const created = [...codeA.matchAll(/create table\s+([a-z_.]+)/gi)].map((m) => m[1])
  assert.deepEqual(created.sort(), TABLES.map((t) => `private.${t}`).sort())
  assert.ok(!/create table\s+public\./i.test(sqlA + sqlB))
})

test('no usage_daily / usage_rolling table or object exists in any migration', () => {
  for (const { name, sql } of all) assert.ok(!/usage_daily|usage_rolling/i.test(stripComments(sql)), name)
})

test('every control table has RLS enabled, no policy, and all privileges revoked from public, anon and authenticated', () => {
  assert.ok(!/create policy/i.test(sqlA + sqlB))
  for (const table of TABLES) {
    assert.match(codeA, new RegExp(`alter table private\\.${table} enable row level security;`))
    assert.match(codeA, new RegExp(`revoke all on table private\\.${table} from public, anon, authenticated;`))
  }
  assert.ok(!/grant\s+(select|insert|update|delete|all)/i.test(sqlA + sqlB), 'no table grant anywhere')
})

test('the only grant in A and B is execute on public.ai_ledger_selfcheck to authenticated', () => {
  const grants = [...(codeA + codeB).matchAll(/\bgrant\b[^;]*;/gi)].map((m) => m[0].replace(/\s+/g, ' '))
  assert.deepEqual(grants, ['grant execute on function public.ai_ledger_selfcheck(bigint, bigint, text) to authenticated;'])
})

test('plan limits are exactly the locked product numbers and request ceilings', () => {
  const rows = [...codeA.matchAll(/\('(free|paid)',\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d+)\)/g)]
  assert.equal(rows.length, 2)
  const byTier = Object.fromEntries(rows.map((m) => [m[1], m.slice(2).map(Number)]))
  // daily_in, rolling3h_in, daily_out, rolling3h_out, request_in_tokens, request_out_tokens, max_chars, max_in_flight, burst
  assert.deepEqual(byTier.free.slice(0, 7), [50000, 13000, 5000, 2000, 13000, 1400, 60000])
  assert.deepEqual(byTier.paid.slice(0, 7), [150000, 30000, 15000, 5000, 30000, 1400, 60000])
  for (const tier of ['free', 'paid']) {
    assert.equal(byTier[tier][4], byTier[tier][1], `${tier}: max request input tokens = plan rolling-3h input limit`)
  }
})

test('the hard request ceilings are enforced by check constraints that config can never exceed', () => {
  assert.match(codeA, /request_out_tokens integer not null check \(request_out_tokens between 1 and 1400\)/)
  assert.match(codeA, /max_chars integer not null check \(max_chars between 1 and 60000\)/)
  assert.match(codeA, /prompt_chars integer not null check \(prompt_chars between 0 and 60000\)/)
  assert.match(codeA, /est_out integer not null check \(est_out between 0 and 1400\)/)
  assert.match(codeA, /attempt smallint not null check \(attempt between 1 and 3\)/)
  assert.match(codeA, /constraint ai_plan_limits_request_fits check \(request_in_tokens <= rolling3h_in and request_out_tokens <= rolling3h_out\)/)
})

test('exactly the four paid mentors are seeded, each is a catalog mentor and has a prompt; the other 12 are free', () => {
  const block = /insert into private\.ai_paid_mentors \(mentor_id\) values([^;]*);/i.exec(codeA)
  assert.ok(block)
  const seeded = [...block[1].matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1])
  assert.deepEqual(seeded.sort(), ['business-model-mentor', 'engineering-architect', 'movement-builder', 'planning-architect'])
  for (const id of seeded) {
    assert.ok(isMentorId(id), `${id} is a catalog mentor`)
    assert.ok(MENTOR_PROMPT_IDS.includes(id), `${id} has a prompt`)
    assert.ok(resolveSystemPrompt(id).length > 0)
  }
  assert.equal(MENTOR_IDS.size, 16)
  assert.equal([...MENTOR_IDS].filter((id) => !seeded.includes(id)).length, 12)
})

test('the runtime switch is seeded OFF and no migration turns it on', () => {
  assert.match(codeA, /enabled boolean not null default false/)
  assert.match(codeA, /insert into private\.ai_runtime_state \(id\) values \(true\);/)
  for (const { name, sql } of all) assert.ok(!/ai_runtime_state\s+set\s+enabled|enabled\s*=\s*true/i.test(stripComments(sql)), name)
})

test('pricing: only the zero-price fake provider is seeded, and no Gemini price is invented', () => {
  const block = /insert into private\.provider_pricing[^;]*;/i.exec(codeA)
  assert.ok(block)
  const rows = [...block[0].matchAll(/\('([^']+)',\s*'([^']+)',\s*'([^']+)',\s*(\d+),/g)]
  assert.equal(rows.length, 2)
  for (const row of rows) {
    assert.equal(row[1], 'fake')
    assert.equal(Number(row[4]), 0)
  }
  assert.ok(!/gemini|google/i.test(codeA + codeB))
  assert.match(codeA, /constraint provider_pricing_wildcard_fake_only check \(model <> '\*' or provider = 'fake'\)/)
})

test('GUARD: no signing function, no MAC-returning function, no secret in any migration', () => {
  const names = [...(codeA + codeB).matchAll(/create (?:or replace )?function\s+([a-z_.]+)\s*\(/gi)].map((m) => m[1])
  assert.deepEqual(
    names.sort(),
    [
      'private.ledger_canonical_reserve',
      'private.ledger_canonical_selfcheck',
      'private.ledger_canonical_settle',
      'private.ledger_verify',
      'private.validate_entitlement_mentors',
      'public.ai_ledger_selfcheck',
    ].sort(),
    'the exact set of functions A and B may create',
  )
  for (const name of names) assert.ok(!/sign|mint|issue|token_for|mac\b/i.test(name.split('.')[1].replace('ledger_canonical', '')), name)
  // hmac() is called exactly once across ALL migrations, inside private.ledger_verify, and its result is only compared
  for (const { name, sql } of all) {
    const code = stripComments(sql)
    const uses = [...code.matchAll(/\bhmac\s*\(/gi)].length
    assert.equal(uses, name === B ? 1 : 0, `${name}: hmac( occurrences`)
  }
  const verifyBody = /create function private\.ledger_verify[\s\S]*?\n\$\$;/i.exec(codeB)[0]
  assert.match(verifyBody, /v_expected := extensions\.hmac\(/)
  assert.ok(!/return\s+(encode|v_expected)/i.test(verifyBody), 'the MAC is never returned')
  assert.ok(!/\breturns\s+(bytea)/i.test(codeB))
  // the key name appears only inside ledger_verify; no migration creates or reads any other secret
  for (const { name, sql } of all) {
    const code = stripComments(sql)
    assert.ok(!/create_secret|vault\.secrets\b/i.test(code), `${name}: no secret creation`)
    const mentions = [...code.matchAll(/ai_ledger_hmac_key/g)].length
    assert.equal(mentions, name === B ? 1 : 0, `${name}: key name occurrences`)
  }
  // no key material: no 32+ character hex or base64-looking literal in A or B
  assert.ok(!/'[A-Za-z0-9+\/=_-]{32,}'/.test(codeA + codeB))
})

test('ledger_verify is verify-only: SECURITY DEFINER, empty search_path, returns text, executable by no client role', () => {
  assert.match(codeB, /create function private\.ledger_verify\(p_message text, p_sig text, p_iat bigint, p_exp bigint\) returns text\s+language plpgsql\s+security definer\s+set search_path = ''/i)
  assert.match(codeB, /revoke all on function private\.ledger_verify\(text, text, bigint, bigint\) from public, anon, authenticated;/)
})

test('every function sets an empty search_path', () => {
  const bodies = (codeA + codeB).split(/create function /i).slice(1)
  assert.equal(bodies.length, 6)
  for (const body of bodies) assert.match(body, /set search_path = ''/)
})

test('the SQL canonical builders carry the same domain strings as the Node signer', () => {
  assert.ok(codeB.includes(`'${LEDGER_DOMAINS.reserve}'`))
  assert.ok(codeB.includes(`'${LEDGER_DOMAINS.settle}'`))
  assert.ok(codeB.includes(`'${LEDGER_SELFCHECK_DOMAIN}'`))
})

test('the window rules in SQL match the Node rules (same limits, same order)', () => {
  const order = ['iat_in_future', 'exp_not_after_iat', 'lifetime_too_long', 'expired', 'bad_signature']
  const positions = order.map((reason) => codeB.indexOf(`return '${reason}'`))
  assert.ok(positions.every((p) => p > 0))
  assert.deepEqual([...positions].sort((a, b) => a - b), positions)
  assert.match(codeB, /p_iat > v_now \+ 60/)
  assert.match(codeB, /p_exp - p_iat > 600/)
  assert.match(codeB, /p_exp <= v_now/)
})

const MAX_PROVIDER_TIMEOUT_SECONDS = 120 // AI_TIMEOUT_MS can be configured up to 120000
const LEASE_MARGIN_SECONDS = 10

test('LOCKED: lease default is exactly 150 s and the lease must exceed the maximum provider timeout plus a margin', () => {
  const m = /lease_seconds integer not null default (\d+) check \(lease_seconds between (\d+) and (\d+)\)/.exec(codeA)
  assert.ok(m, 'lease_seconds column definition')
  const [, def, low, high] = m.map(Number)
  assert.equal(def, 150)
  assert.ok(def > MAX_PROVIDER_TIMEOUT_SECONDS + LEASE_MARGIN_SECONDS)
  assert.ok(low >= MAX_PROVIDER_TIMEOUT_SECONDS + LEASE_MARGIN_SECONDS, 'the check forbids any lease at or below timeout + margin minus one')
  assert.ok(high >= def)
  assert.ok(!/default 60\b/.test(codeA), 'never 60 seconds')
})

test('entitlements: 1 to 4 paid mentor ids, validated by trigger, no client access, no tier column', () => {
  assert.match(codeA, /mentor_ids text\[\] not null check \(cardinality\(mentor_ids\) between 1 and 4\)/)
  assert.match(codeA, /create trigger user_entitlements_validate_mentors\s+before insert or update on private\.user_entitlements/i)
  const table = /create table private\.user_entitlements \([\s\S]*?\n\);/i.exec(codeA)[0]
  assert.ok(!/\btier\b/i.test(table), 'tier is derived from validity, never stored')
})

test('generation_events: no content columns, uniqueness for idempotency, one live and one persisted success per message', () => {
  const table = /create table private\.generation_events \([\s\S]*?\n\);/i.exec(codeA)[0]
  for (const forbidden of [/\bprompt\b(?!_chars)/i, /\bcontent\b/i, /\bbody\b/i, /\btext_reply\b/i, /\bsecret\b/i, /\b(?<!primary )key\b/i, /\bsig(nature)?\b/i, /\btoken\b/i]) {
    assert.ok(!forbidden.test(table), `no ${forbidden} column`)
  }
  assert.match(codeA, /create unique index generation_events_request_uq on private\.generation_events \(user_id, request_id\);/)
  assert.match(codeA, /create unique index generation_events_live_uq on private\.generation_events \(user_id, user_message_id\) where status = 'reserved';/)
  assert.match(codeA, /create unique index generation_events_success_uq on private\.generation_events \(user_id, user_message_id\) where outcome = 'success' and persisted;/)
  assert.match(codeA, /create index generation_events_user_window_ix on private\.generation_events \(user_id, created_at desc\)/)
})

test('settle outcomes in SQL equal the Node settle outcomes plus the database-only expired', async () => {
  const { SETTLE_OUTCOMES } = await import('../../api/_lib/ai/ledgerToken.js')
  const block = /outcome is null or outcome in \(([^)]*)\)/.exec(codeA)[1]
  const sqlOutcomes = [...block.matchAll(/'([a-z_]+)'/g)].map((m) => m[1])
  assert.deepEqual(sqlOutcomes.sort(), [...SETTLE_OUTCOMES, 'expired'].sort())
})
