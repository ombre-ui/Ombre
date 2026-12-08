// A5.2a Phase 2 integration tests: public.ai_reserve / public.ai_settle and their helpers, against the REAL local Postgres.
// Opt-in like the Phase 1 tests (LEDGER_PARITY=1). They COMMIT data (the lifecycle is multi-step: the settle token needs the
// event id the reserve returns), so they create their own users, ledger rows, Vault fixture key and pricing rows and remove
// them at the end, and they restore the runtime switch (off), budget limit (0) and lease (150).
//
//   supabase start && supabase db reset
//   LEDGER_PARITY=1 node --test --test-concurrency=1 tests/integration/ledger-token-parity.test.js \
//     tests/integration/ai-control-plane.test.js tests/integration/ai-lifecycle.test.js tests/integration/ai-append-core.test.js
// --test-concurrency=1 is REQUIRED: these files read and write the same global control-plane rows.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { signLedgerToken } from '../../api/_lib/ai/ledgerToken.js'
import { chargeUsage } from '../../api/_lib/ai/estimate.js'
import { FIXTURE_SECRET } from '../api/ledger-token-vectors.js'
import { CHARGE_CASES } from '../api/charge-cases.js'

const ENABLED = process.env.LEDGER_PARITY === '1'
const CONTAINER = process.env.LEDGER_PARITY_DB_CONTAINER || process.env.SUPABASE_DB_CONTAINER || 'supabase_db_ombre'
const skip = ENABLED ? false : 'set LEDGER_PARITY=1 with the local Supabase stack running'
const suite = (name, fn) => test(name, { skip }, fn)

function psql(sql) {
  return new Promise((resolve) => {
    const child = execFile('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt', '-f', '-'], { maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr }))
    child.stdin.end(sql)
  })
}
const values = (stdout) => stdout.split('\n').filter((l) => l.startsWith('@@')).map((l) => l.slice(2))
async function run(sql) {
  const r = await psql(sql)
  assert.ok(r.ok, `SQL failed:\n${r.stderr}\n--- script ---\n${sql.slice(0, 1500)}`)
  return values(r.stdout)
}
const q = (s) => `'${String(s).replace(/'/g, "''")}'`
const nul = (v) => (v == null ? 'null' : q(v))
const claims = (uid) => JSON.stringify({ sub: uid, role: 'authenticated', aud: 'authenticated' })
const asUser = (uid, body) => `begin;\nset local role authenticated;\nselect set_config('request.jwt.claims', '${claims(uid)}', true) \\gset\n${body}\ncommit;\n`
const asOwner = (body) => `begin;\n${body}\ncommit;\n`
const owner = async (sql) => (await run(asOwner(`select '@@'||(${sql});`)))[0]
const ownerExec = (sql) => run(asOwner(sql))

// A rolled-back scratch script for pure-SQL checks: rows are printed as "R|label|value".
async function scratch(body) {
  const r = await psql(['begin;', 'create temp table res (label text primary key, val text);', body, "select 'R|' || label || '|' || val from res order by label;", 'rollback;'].join('\n'))
  assert.ok(r.ok, `scratch SQL failed:\n${r.stderr}`)
  const rows = new Map()
  for (const line of r.stdout.split('\n')) if (line.startsWith('R|')) { const i = line.indexOf('|', 2); rows.set(line.slice(2, i), line.slice(i + 1)) }
  return rows
}
const rec = (label, expr) => `insert into pg_temp.res values (${q(label)}, ${expr});`
const state = (label, sql) => `do $$ begin begin ${sql}; insert into pg_temp.res values (${q(label)}, 'NO_ERROR'); exception when others then insert into pg_temp.res values (${q(label)}, sqlstate); end; end $$;`

// ------------------------------------------------------------------------------------------------- fixtures
const KEY = FIXTURE_SECRET
const users = []
const PRICED = 'priced-model' // fake provider, exact price row: 1,000,000 micros per Mtok in, 2,000,000 out
const nowS = () => Math.floor(Date.now() / 1000)

before(async () => {
  if (!ENABLED) return
  await ownerExec(`delete from vault.secrets where name = 'ai_ledger_hmac_key'; select vault.create_secret(${q(KEY)}, 'ai_ledger_hmac_key');
    update private.ai_runtime_state set enabled = true, budget_limit_micros = 1000000000000, lease_seconds = 150;
    delete from private.provider_pricing where model = ${q(PRICED)};
    insert into private.provider_pricing (provider, model, metric, usd_micros_per_million_tokens, effective_from) values ('fake', ${q(PRICED)}, 'input_token', 1000000, '2026-01-01T00:00:00Z'), ('fake', ${q(PRICED)}, 'output_token', 2000000, '2026-01-01T00:00:00Z');`)
  await cleanLedger()
})
after(async () => {
  if (!ENABLED) return
  const ids = users.map((u) => `'${u}'`).join(',')
  await ownerExec(`${users.length ? `delete from private.generation_events where user_id in (${ids}); delete from private.user_entitlements where user_id in (${ids}); delete from auth.users where id in (${ids});` : ''}
    delete from private.generation_events; update private.ai_budget_periods set reserved_micros = 0, spent_micros = 0, level = 0;
    delete from private.provider_pricing where model = ${q(PRICED)};
    insert into private.ai_paid_mentors (mentor_id) values ('business-model-mentor'), ('engineering-architect'), ('planning-architect'), ('movement-builder') on conflict do nothing;
    update private.ai_runtime_state set enabled = false, budget_limit_micros = 0, lease_seconds = 150;
    delete from vault.secrets where name = 'ai_ledger_hmac_key';`)
})
async function cleanLedger(limit = 1000000000000) {
  await ownerExec(`delete from private.generation_events; update private.ai_budget_periods set reserved_micros = 0, spent_micros = 0, level = 0; update private.ai_runtime_state set enabled = true, budget_limit_micros = ${limit};`)
}
async function fixture({ mentor = null } = {}) {
  const uid = randomUUID()
  await ownerExec(`insert into auth.users (id, email, raw_app_meta_data, raw_user_meta_data) values (${q(uid)}, '${uid}@example.test', '{}'::jsonb, '{}'::jsonb);`)
  users.push(uid)
  const out = await run(asUser(uid, `with r as (select public.create_conversation('T', ${nul(mentor)}, null, 'hello', ${q(randomUUID())}) as result) select '@@'||(result->'conversation'->>'id')||'|'||(result->'message'->>'id') from r;`))
  const [conv, msg] = out[0].split('|')
  return { uid, conv, msg, mentor }
}
async function newMessage(fx) {
  return (await run(asUser(fx.uid, `with r as (insert into public.messages (conversation_id, role, content) values (${q(fx.conv)}, 'user', 'more') returning id) select '@@'||id from r;`)))[0]
}
const grant = (fx, mentors, { from = `now() - interval '1 hour'`, until = `now() + interval '30 days'` } = {}) =>
  ownerExec(`insert into private.user_entitlements (user_id, mentor_ids, valid_from, valid_until) values (${q(fx.uid)}, array[${mentors.map(q).join(',')}], ${from}, ${until}) on conflict (user_id) do update set mentor_ids = excluded.mentor_ids, valid_from = excluded.valid_from, valid_until = excluded.valid_until;`)

function reserveSql(fx, o = {}) {
  const f = {
    userId: fx.uid, conversationId: fx.conv, userMessageId: o.msg ?? fx.msg, requestId: o.requestId ?? randomUUID(),
    mentorId: o.mentor === undefined ? fx.mentor : o.mentor, provider: o.provider ?? 'fake', model: o.model ?? 'fake-model',
    promptChars: o.promptChars ?? 1000, estIn: o.estIn ?? 1000, estOut: o.estOut ?? 1400,
  }
  const iat = nowS(); const exp = iat + 300
  const sig = signLedgerToken('reserve', { ...f, iat, exp }, KEY, { now: iat })
  const shown = { ...f, ...(o.tamper || {}) }
  return { f, sql: `public.ai_reserve(${q(shown.conversationId)}, ${q(shown.userMessageId)}, ${q(shown.requestId)}, ${nul(shown.mentorId)}, ${q(shown.provider)}, ${q(shown.model)}, ${shown.promptChars}, ${shown.estIn}, ${shown.estOut}, ${iat}, ${exp}, ${q(sig)})` }
}
async function reserve(fx, o = {}) {
  const c = reserveSql(fx, o)
  const r = await psql(asUser(fx.uid, `select '@@'||${c.sql}::text;`))
  if (!r.ok) return { error: r.stderr }
  return { ...JSON.parse(values(r.stdout)[0]), requestId: c.f.requestId, params: c.f }
}
function settleSql(fx, rsv, o = {}) {
  const f = {
    userId: fx.uid, eventId: o.eventId ?? rsv.event_id, requestId: o.requestId ?? rsv.requestId, outcome: o.outcome ?? 'success',
    usageIn: o.usageIn ?? 0, usageOut: o.usageOut ?? 0, usageKnown: o.usageKnown ?? false, latencyMs: o.latencyMs ?? 10, replyChars: o.replyChars ?? 0,
  }
  const iat = nowS(); const exp = iat + 300
  const sig = signLedgerToken('settle', { ...f, iat, exp }, KEY, { now: iat })
  const content = o.content === undefined ? null : o.content
  return `public.ai_settle(${q(f.eventId)}, ${q(f.requestId)}, ${q(f.outcome)}, ${f.usageIn}, ${f.usageOut}, ${f.usageKnown}, ${f.latencyMs}, ${f.replyChars}, ${iat}, ${exp}, ${q(sig)}, ${nul(content)})`
}
async function settle(fx, rsv, o = {}) {
  const r = await psql(asUser(fx.uid, `select '@@'||${settleSql(fx, rsv, o)}::text;`))
  if (!r.ok) return { error: r.stderr }
  return JSON.parse(values(r.stdout)[0])
}
const eventRow = async (id) => JSON.parse(await owner(`select row_to_json(e) from private.generation_events e where e.id = ${q(id)}`))
const periodRow = async () => JSON.parse(await owner(`select row_to_json(b) from private.ai_budget_periods b where b.period_start = (date_trunc('month', clock_timestamp() at time zone 'UTC'))::date`))
const reconcile = async () => JSON.parse(await owner(`select private.ai_budget_reconcile(b.id) from private.ai_budget_periods b where b.period_start = (date_trunc('month', clock_timestamp() at time zone 'UTC'))::date`))
const snapshot = async (uid) => JSON.parse(await owner(`select row_to_json(s) from private.ai_usage_snapshot(${q(uid)}, clock_timestamp()) s`))
const eventCount = (uid) => owner(`select count(*) from private.generation_events where user_id = ${q(uid)}`)
const assertReconciled = async (msg = 'budget counter reconciles with the ledger') => {
  const r = await reconcile()
  assert.equal(r.reserved_counter, r.reserved_ledger, `${msg}: reserved`)
  assert.equal(r.spent_counter, r.spent_ledger, `${msg}: spent`)
}

// SQL builder for seeded ledger rows with explicit times (pure-SQL tests use time travel, never the wall clock)
const seed = ({ uid, at, status = 'settled', estIn = 0, estOut = 0, inTok = 0, outTok = 0 }) => {
  const settled = status === 'settled'
  return `insert into private.generation_events (user_id, conversation_id, user_message_id, request_id, provider, model, tier, status, outcome, attempt, prompt_chars, est_in, est_out, est_cost_micros, created_at, lease_expires_at, settled_at, charged_in, charged_out, cost_micros, cost_basis)
    values (${q(uid)}, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'fake', 'm', 'free', ${q(status)}, ${status === 'reserved' ? 'null' : settled ? "'success'" : "'expired'"}, 1, 1, ${estIn}, ${estOut}, 0, ${q(at)}::timestamptz, ${q(at)}::timestamptz + interval '150 seconds', ${settled ? `${q(at)}::timestamptz` : 'null'}, ${settled ? inTok : 'null'}, ${settled ? outTok : 'null'}, ${settled ? 0 : 'null'}, ${settled ? "'actual'" : 'null'});`
}
const AT = '2027-03-10T20:00:00Z'
const check = (uid, tier, at, estIn, estOut) => `private.ai_quota_check(${q(uid)}, ${q(tier)}, ${q(at)}::timestamptz, ${estIn}, ${estOut})`
const J = (s) => JSON.parse(s)

// ===================================================================================================================
// Quota windows and admission (pure SQL, time-travel)
// ===================================================================================================================
suite('quota boundaries: exactly at the limit is admitted, one more is refused, for all four counters on both tiers', async () => {
  const limits = { free: { dIn: 50000, rIn: 13000, dOut: 5000, rOut: 2000 }, paid: { dIn: 150000, rIn: 30000, dOut: 15000, rOut: 5000 } }
  const body = []
  for (const [tier, l] of Object.entries(limits)) {
    const cases = [
      ['din', '2027-03-10T09:00:00Z', { inTok: l.dIn - 100 }, [100, 1], [101, 1]],
      ['dout', '2027-03-10T09:00:00Z', { outTok: l.dOut - 100 }, [1, 100], [1, 101]],
      ['rin', '2027-03-10T19:30:00Z', { inTok: l.rIn - 100 }, [100, 1], [101, 1]],
      ['rout', '2027-03-10T19:30:00Z', { outTok: l.rOut - 100 }, [1, 100], [1, 101]],
    ]
    for (const [name, at, usage, okEst, badEst] of cases) {
      const uid = randomUUID()
      body.push(seed({ uid, at, ...usage }))
      body.push(rec(`${tier}:${name}:ok`, `${check(uid, tier, AT, ...okEst)}::text`))
      body.push(rec(`${tier}:${name}:over`, `${check(uid, tier, AT, ...badEst)}::text`))
    }
  }
  const rows = await scratch(body.join('\n'))
  for (const tier of Object.keys(limits)) {
    for (const name of ['din', 'dout', 'rin', 'rout']) {
      assert.equal(J(rows.get(`${tier}:${name}:ok`)).ok, true, `${tier}:${name} exactly at the limit`)
      assert.equal(J(rows.get(`${tier}:${name}:over`)).ok, false, `${tier}:${name} one over`)
    }
  }
})

suite('daily exhaustion resets at the next UTC midnight, with the exact Retry-After', async () => {
  const uid = randomUUID()
  const rows = await scratch([seed({ uid, at: '2027-03-10T09:00:00Z', inTok: 49000, outTok: 4800 }), rec('ok', `${check(uid, 'free', AT, 1000, 200)}::text`), rec('bad_in', `${check(uid, 'free', AT, 1001, 200)}::text`), rec('bad_out', `${check(uid, 'free', AT, 1000, 201)}::text`)].join('\n'))
  assert.equal(J(rows.get('ok')).ok, true)
  for (const k of ['bad_in', 'bad_out']) {
    const r = J(rows.get(k))
    assert.equal(r.ok, false)
    assert.equal(new Date(r.reset_at).toISOString(), '2027-03-11T00:00:00.000Z')
    assert.equal(r.retry_after_seconds, 4 * 3600)
  }
})

suite('rolling 3h exhaustion resets when enough old usage ages out (input and output), exact to the second', async () => {
  const uid = randomUUID()
  const rows = await scratch([
    seed({ uid, at: '2027-03-10T19:00:00Z', inTok: 12000 }), seed({ uid, at: '2027-03-10T19:30:00Z', outTok: 1900 }),
    rec('in_ok', `${check(uid, 'free', AT, 1000, 100)}::text`), rec('in_bad', `${check(uid, 'free', AT, 1001, 100)}::text`),
    rec('out_ok', `${check(uid, 'free', AT, 1, 100)}::text`), rec('out_bad', `${check(uid, 'free', AT, 1, 101)}::text`),
  ].join('\n'))
  assert.equal(J(rows.get('in_ok')).ok, true)
  assert.equal(J(rows.get('out_ok')).ok, true)
  const a = J(rows.get('in_bad')); const b = J(rows.get('out_bad'))
  assert.equal(new Date(a.reset_at).toISOString(), '2027-03-10T22:00:00.000Z'); assert.equal(a.retry_after_seconds, 7200)
  assert.equal(new Date(b.reset_at).toISOString(), '2027-03-10T22:30:00.000Z'); assert.equal(b.retry_after_seconds, 9000)
})

suite('rolling reset uses the EARLIEST moment enough usage has aged out (cumulative), not the oldest row', async () => {
  const uid = randomUUID()
  const rows = await scratch([seed({ uid, at: '2027-03-10T18:10:00Z', inTok: 6000 }), seed({ uid, at: '2027-03-10T19:00:00Z', inTok: 6000 }), rec('r', `${check(uid, 'free', AT, 2000, 1)}::text`), rec('big', `${check(uid, 'free', AT, 8000, 1)}::text`)].join('\n'))
  assert.equal(J(rows.get('r')).retry_after_seconds, 4200) // excess 1,000: the 18:10 row (6,000) is enough -> 21:10
  assert.equal(new Date(J(rows.get('big')).reset_at).toISOString(), '2027-03-10T22:00:00.000Z') // excess 7,000 needs both rows
})

suite('both a daily and a rolling counter exhausted: the reset is the LATER of the two', async () => {
  const uid = randomUUID()
  const late = '2027-03-10T23:00:00Z'
  const rows = await scratch([
    seed({ uid, at: '2027-03-10T10:00:00Z', inTok: 38000 }), seed({ uid, at: '2027-03-10T22:30:00Z', inTok: 12000 }),
    rec('daily_only', `${check(uid, 'free', late, 1000, 1)}::text`), rec('both', `${check(uid, 'free', late, 1001, 1)}::text`),
  ].join('\n'))
  const d = J(rows.get('daily_only')); const both = J(rows.get('both'))
  assert.equal(new Date(d.reset_at).toISOString(), '2027-03-11T00:00:00.000Z'); assert.equal(d.retry_after_seconds, 3600)
  assert.equal(new Date(both.reset_at).toISOString(), '2027-03-11T01:30:00.000Z'); assert.equal(both.retry_after_seconds, 9000)
})

suite('window edges: rolling is the open interval (at - 3h, at]; the daily window is the UTC calendar day', async () => {
  const uid = randomUUID()
  const uid2 = randomUUID()
  const rows = await scratch([
    seed({ uid, at: '2027-03-10T17:00:00Z', inTok: 100 }), seed({ uid, at: '2027-03-10T17:00:01Z', inTok: 10 }),
    rec('roll', `(select roll_in from private.ai_usage_snapshot(${q(uid)}, ${q(AT)}::timestamptz))::text`),
    seed({ uid: uid2, at: '2027-03-09T23:59:59Z', inTok: 1000 }), seed({ uid: uid2, at: '2027-03-10T00:00:00Z', inTok: 20 }),
    rec('day', `(select day_in from private.ai_usage_snapshot(${q(uid2)}, '2027-03-10T00:00:30Z'::timestamptz))::text`),
    rec('day_roll', `(select roll_in from private.ai_usage_snapshot(${q(uid2)}, '2027-03-10T00:00:30Z'::timestamptz))::text`),
    rec('day_start', `(select day_start from private.ai_usage_snapshot(${q(uid2)}, '2027-03-10T00:00:30Z'::timestamptz))::text`),
  ].join('\n'))
  assert.equal(rows.get('roll'), '10', 'a row exactly 3h old is outside the rolling window')
  assert.equal(rows.get('day'), '20', 'a row at 23:59:59 the day before is outside the UTC day')
  assert.equal(rows.get('day_roll'), '1020', 'but it is still inside the rolling window')
  assert.match(rows.get('day_start'), /^2027-03-10 00:00:00\+00$/)
})

suite('reserved and expired rows count their ESTIMATES; settled rows count what was CHARGED', async () => {
  const uid = randomUUID()
  const rows = await scratch([
    seed({ uid, at: '2027-03-10T19:30:00Z', status: 'reserved', estIn: 10000, estOut: 1400 }),
    seed({ uid, at: '2027-03-10T19:31:00Z', status: 'expired', estIn: 3000, estOut: 600 }),
    // a settled row whose estimate was large but charge small counts the charge
    `insert into private.generation_events (user_id, conversation_id, user_message_id, request_id, provider, model, tier, status, outcome, attempt, prompt_chars, est_in, est_out, est_cost_micros, created_at, lease_expires_at, settled_at, charged_in, charged_out, cost_micros, cost_basis) values (${q(uid)}, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'fake', 'm', 'free', 'settled', 'success', 1, 1, 9999, 1400, 0, '2027-03-10T19:32:00Z', '2027-03-10T19:34:30Z', '2027-03-10T19:33:00Z', 100, 50, 0, 'actual');`,
    rec('snap', `(select row_to_json(s) from private.ai_usage_snapshot(${q(uid)}, ${q(AT)}::timestamptz) s)::text`),
    rec('check', `${check(uid, 'free', AT, 1, 1)}::text`),
  ].join('\n'))
  const s = J(rows.get('snap'))
  assert.equal(s.roll_in, 13100); assert.equal(s.roll_out, 2050)
  assert.equal(J(rows.get('check')).ok, false)
})

// ===================================================================================================================
// Reserve / settle lifecycle (E2E through the RPCs, as the authenticated user)
// ===================================================================================================================
suite('free admission: a signed reserve creates one reserved row with the estimates, tier, attempt and a 150 s lease', async () => {
  await cleanLedger()
  const fx = await fixture()
  const r = await reserve(fx, { estIn: 1000, estOut: 1400 })
  assert.equal(r.status, 'reserved', JSON.stringify(r))
  assert.equal(r.tier, 'free'); assert.equal(r.attempt, 1)
  const e = await eventRow(r.event_id)
  assert.deepEqual([e.status, e.outcome, e.est_in, e.est_out, e.tier, e.attempt, e.user_id, e.conversation_id, e.user_message_id, e.persisted], ['reserved', null, 1000, 1400, 'free', 1, fx.uid, fx.conv, fx.msg, false])
  const leaseSeconds = Number(await owner(`select extract(epoch from (lease_expires_at - created_at)) from private.generation_events where id = ${q(r.event_id)}`))
  assert.equal(Math.round(leaseSeconds), 150)
})

suite('paid admission: an active entitlement raises the tier and the request ceiling; free is refused the same request', async () => {
  const free = await fixture(); const paid = await fixture()
  await grant(paid, ['movement-builder'])
  const big = { estIn: 20000, promptChars: 5000, estOut: 1400 }
  assert.equal((await reserve(free, big)).status, 'request_too_large')
  const p = await reserve(paid, big)
  assert.equal(p.status, 'reserved', JSON.stringify(p)); assert.equal(p.tier, 'paid')
  assert.equal((await reserve(paid, { estIn: 30001, promptChars: 5000, msg: await newMessage(paid) })).status, 'request_too_large')
})

suite('request ceilings: characters, input tokens and output tokens each give request_too_large (distinct from quota_exceeded) and write nothing', async () => {
  const fx = await fixture()
  for (const over of [{ promptChars: 60001 }, { estIn: 13001 }, { estOut: 1401 }]) {
    const r = await reserve(fx, over)
    assert.equal(r.status, 'request_too_large', `${JSON.stringify(over)}: ${JSON.stringify(r)}`)
    assert.equal(r.retry_after_seconds, undefined, 'a request that can never fit has no Retry-After')
  }
  assert.equal(await eventCount(fx.uid), '0')
})

suite('a reservation consumes quota immediately: the next request sees it (estimates), and settlement replaces the estimate', async () => {
  await cleanLedger()
  const fx = await fixture()
  const r = await reserve(fx, { estIn: 1200, estOut: 1400 })
  let s = await snapshot(fx.uid)
  assert.deepEqual([s.roll_in, s.roll_out, s.day_in, s.day_out], [1200, 1400, 1200, 1400])
  const done = await settle(fx, r, { outcome: 'success', usageKnown: true, usageIn: 700, usageOut: 300, replyChars: 900, content: 'an answer' })
  assert.equal(done.settled, true); assert.equal(done.persisted, true)
  s = await snapshot(fx.uid)
  assert.deepEqual([s.roll_in, s.roll_out, s.day_in, s.day_out], [700, 300, 700, 300], 'actual usage replaced the estimate')
  const e = await eventRow(r.event_id)
  assert.deepEqual([e.status, e.outcome, e.charged_in, e.charged_out, e.cost_basis, e.late, e.persisted], ['settled', 'success', 700, 300, 'actual', false, true])
})

suite('concurrent reservations cannot bypass a quota: only what fits is admitted', async () => {
  await cleanLedger()
  const fx = await fixture()
  await grant(fx, ['movement-builder']) // paid: 3 in flight allowed, so the QUOTA is the binding limit here
  await ownerExec(seed({ uid: fx.uid, at: new Date(Date.now() - 600000).toISOString(), outTok: 3500 })) // 1,500 of 5,000 rolling output left
  const msgs = [fx.msg, await newMessage(fx), await newMessage(fx)]
  const results = await Promise.all(msgs.map((msg) => reserve(fx, { msg, estOut: 1400 })))
  const statuses = results.map((r) => r.status).sort()
  assert.deepEqual(statuses, ['quota_exceeded', 'quota_exceeded', 'reserved'], JSON.stringify(results))
  const refused = results.find((r) => r.status === 'quota_exceeded')
  assert.ok(refused.retry_after_seconds >= 1 && refused.reset_at)
  assert.equal(await owner(`select count(*) from private.generation_events where user_id = ${q(fx.uid)} and status = 'reserved'`), '1')
})

suite('unknown usage is never charged as zero: a sent request without usage is charged the reserved estimate (every failure outcome)', async () => {
  await cleanLedger()
  for (const outcome of ['timeout', 'unavailable', 'rate_limited', 'aborted', 'malformed', 'refused', 'truncated', 'output_invalid']) {
    const fx = await fixture()
    const r = await reserve(fx, { estIn: 900, estOut: 1400 })
    const done = await settle(fx, r, { outcome, usageKnown: false })
    assert.equal(done.settled, true, outcome)
    const e = await eventRow(r.event_id)
    assert.deepEqual([e.charged_in, e.charged_out, e.cost_basis, e.usage_known], [900, 1400, 'estimated', false], outcome)
  }
})

suite('success without usage is charged the input estimate and an output bounded by the reply length', async () => {
  const fx = await fixture()
  const r = await reserve(fx, { estIn: 900, estOut: 1400 })
  await settle(fx, r, { outcome: 'success', usageKnown: false, replyChars: 600 })
  const e = await eventRow(r.event_id)
  assert.deepEqual([e.charged_in, e.charged_out, e.cost_basis], [900, 600, 'estimated'])
})

suite('released_unsent is the ONLY zero charge, and it frees the whole reservation (quota and budget)', async () => {
  await cleanLedger()
  const fx = await fixture()
  const r = await reserve(fx, { estIn: 900, estOut: 1400, model: PRICED })
  assert.equal((await periodRow()).reserved_micros, 900 + 2800)
  const done = await settle(fx, r, { outcome: 'released_unsent', usageKnown: false })
  assert.equal(done.settled, true)
  const e = await eventRow(r.event_id)
  assert.deepEqual([e.charged_in, e.charged_out, e.cost_micros, e.cost_basis], [0, 0, 0, 'none'])
  const s = await snapshot(fx.uid)
  assert.deepEqual([s.roll_in, s.roll_out], [0, 0])
  const p = await periodRow()
  assert.deepEqual([p.reserved_micros, p.spent_micros], [0, 0])
  await assertReconciled()
})

suite('idempotent reserve: the same request id and parameters return the same reservation; different parameters are refused', async () => {
  await cleanLedger()
  const fx = await fixture()
  const requestId = randomUUID()
  const a = await reserve(fx, { requestId })
  const b = await reserve(fx, { requestId })
  assert.equal(a.status, 'reserved'); assert.equal(b.status, 'reserved')
  assert.equal(b.event_id, a.event_id)
  assert.equal(await eventCount(fx.uid), '1')
  assert.match((await reserve(fx, { requestId, estIn: 999 })).error, /request id reused with different parameters/)
  await settle(fx, a, { outcome: 'timeout', usageKnown: false })
  assert.match((await reserve(fx, { requestId })).error, /request id already used/)
  assert.equal(await eventCount(fx.uid), '1')
})

suite('duplicate concurrent generation of one message: exactly one provider-eligible reservation, the rest are in_flight with a Retry-After', async () => {
  await cleanLedger()
  const fx = await fixture()
  await grant(fx, ['movement-builder'])
  const results = await Promise.all(Array.from({ length: 8 }, () => reserve(fx)))
  assert.equal(results.filter((r) => r.status === 'reserved').length, 1, JSON.stringify(results.map((r) => r.status ?? r.error)))
  const rest = results.filter((r) => r.status !== 'reserved')
  assert.ok(rest.every((r) => r.status === 'in_flight' && r.retry_after_seconds >= 1 && r.retry_after_seconds <= 150), JSON.stringify(rest))
  assert.equal(await owner(`select count(*) from private.generation_events where user_id = ${q(fx.uid)} and status = 'reserved'`), '1')
})

suite('successful duplicate generation: after a persisted success the message is already_generated and no new row is created', async () => {
  await cleanLedger()
  const fx = await fixture()
  const r = await reserve(fx)
  const done = await settle(fx, r, { outcome: 'success', usageKnown: true, usageIn: 100, usageOut: 50, replyChars: 5, content: 'reply' })
  assert.equal(done.persisted, true)
  const again = await reserve(fx)
  assert.equal(again.status, 'already_generated'); assert.equal(again.assistant_message_id, done.assistant_message_id)
  assert.equal(await eventCount(fx.uid), '1')
  assert.equal(await owner(`select count(*) from public.messages where conversation_id = ${q(fx.conv)} and role = 'assistant'`), '1')
  // the same request id replays the success too
  assert.equal((await reserve(fx, { requestId: r.requestId })).status, 'already_generated')
})

suite('attempts: 1, 2 and 3 are allowed; the 4th is attempts_exceeded (a controlled result, not a database error)', async () => {
  await cleanLedger()
  const fx = await fixture()
  await grant(fx, ['movement-builder'])
  for (const n of [1, 2, 3]) {
    const r = await reserve(fx)
    assert.equal(r.status, 'reserved', `attempt ${n}: ${JSON.stringify(r)}`); assert.equal(r.attempt, n)
    await settle(fx, r, { outcome: 'released_unsent', usageKnown: false })
  }
  const fourth = await reserve(fx)
  assert.equal(fourth.status, 'attempts_exceeded'); assert.equal(fourth.error, undefined)
  assert.equal(await eventCount(fx.uid), '3')
})

suite('lease expiry: a stale reservation is released lazily on the next reserve, charged its estimate, and no longer blocks the message', async () => {
  await cleanLedger()
  const fx = await fixture()
  await grant(fx, ['movement-builder'])
  const r1 = await reserve(fx, { estIn: 800, estOut: 1400, model: PRICED })
  assert.equal((await reserve(fx)).status, 'in_flight')
  await ownerExec(`update private.generation_events set lease_expires_at = clock_timestamp() - interval '1 second' where id = ${q(r1.event_id)};`)
  const r2 = await reserve(fx, { estIn: 500, estOut: 1400, model: PRICED })
  assert.equal(r2.status, 'reserved'); assert.equal(r2.attempt, 2)
  const e1 = await eventRow(r1.event_id)
  assert.deepEqual([e1.status, e1.outcome], ['expired', 'expired'])
  const p = await periodRow()
  assert.equal(p.spent_micros, 800 + 2800, 'the expired reservation was charged its estimated cost')
  assert.equal(p.reserved_micros, 500 + 2800)
  await assertReconciled()
})

suite('the sweeper expires stale reservations for every user and moves the budget; non-stale rows are untouched', async () => {
  await cleanLedger()
  const a = await fixture(); const b = await fixture()
  const ra = await reserve(a, { model: PRICED, estIn: 100, estOut: 100 })
  const rb = await reserve(b, { model: PRICED, estIn: 100, estOut: 100 })
  await ownerExec(`update private.generation_events set lease_expires_at = clock_timestamp() - interval '5 seconds' where id = ${q(ra.event_id)};`)
  assert.equal(await owner(`select private.ai_expire_stale(null, 10)`), '1')
  assert.equal((await eventRow(ra.event_id)).status, 'expired')
  assert.equal((await eventRow(rb.event_id)).status, 'reserved')
  assert.equal(await owner(`select private.ai_expire_stale(null, 10)`), '0', 'idempotent')
  await assertReconciled()
})

suite('late settle after expiry reconciles the estimate: no double charge of budget or quota, late = true', async () => {
  await cleanLedger()
  const fx = await fixture()
  const r = await reserve(fx, { estIn: 1000, estOut: 1400, model: PRICED })
  await ownerExec(`update private.generation_events set lease_expires_at = clock_timestamp() - interval '1 second' where id = ${q(r.event_id)};`)
  assert.equal(await owner(`select private.ai_expire_stale(${q(fx.uid)}, 10)`), '1')
  assert.equal((await periodRow()).spent_micros, 1000 + 2800)
  const done = await settle(fx, r, { outcome: 'success', usageKnown: true, usageIn: 400, usageOut: 200, replyChars: 50, content: 'late reply' })
  assert.equal(done.settled, true); assert.equal(done.persisted, true)
  const e = await eventRow(r.event_id)
  assert.deepEqual([e.status, e.late, e.charged_in, e.charged_out, e.cost_micros], ['settled', true, 400, 200, 400 + 400])
  const p = await periodRow()
  assert.deepEqual([p.reserved_micros, p.spent_micros], [0, 800], 'spent = the actual cost only, never estimate + actual')
  const s = await snapshot(fx.uid)
  assert.deepEqual([s.roll_in, s.roll_out], [400, 200])
  await assertReconciled()
})

suite('settle is idempotent on event_id: a repeat returns the stored result (with the message) and changes nothing', async () => {
  await cleanLedger()
  const fx = await fixture()
  const r = await reserve(fx, { model: PRICED, estIn: 300, estOut: 1400 })
  const first = await settle(fx, r, { outcome: 'success', usageKnown: true, usageIn: 100, usageOut: 40, replyChars: 4, content: 'done' })
  const before = JSON.stringify([await periodRow(), await eventRow(r.event_id)])
  const second = await settle(fx, r, { outcome: 'timeout', usageKnown: false })
  assert.equal(second.already_settled, true); assert.equal(first.already_settled, false)
  assert.equal(second.assistant_message_id, first.assistant_message_id)
  assert.equal(second.message.content, 'done'); assert.equal(second.persisted, true)
  assert.equal(JSON.stringify([await periodRow(), await eventRow(r.event_id)]), before, 'nothing changed')
  assert.equal(await owner(`select count(*) from public.messages where conversation_id = ${q(fx.conv)} and role = 'assistant'`), '1')
})

suite('persistence failure never undoes the settlement: usage and budget are recorded, persisted = false, no message', async () => {
  await cleanLedger()
  const fx = await fixture()
  const r = await reserve(fx, { model: PRICED, estIn: 300, estOut: 1400 })
  await ownerExec(`update public.user_settings set save_history = false where user_id = ${q(fx.uid)};`)
  const done = await settle(fx, r, { outcome: 'success', usageKnown: true, usageIn: 100, usageOut: 40, replyChars: 4, content: 'cannot save' })
  assert.deepEqual([done.settled, done.persisted, done.assistant_message_id, done.message, done.persist_error], [true, false, null, null, '42501'])
  const e = await eventRow(r.event_id)
  assert.deepEqual([e.status, e.outcome, e.charged_in, e.charged_out, e.persisted, e.assistant_message_id], ['settled', 'success', 100, 40, false, null])
  assert.equal(await owner(`select count(*) from public.messages where conversation_id = ${q(fx.conv)} and role = 'assistant'`), '0')
  const p = await periodRow()
  assert.deepEqual([p.reserved_micros, p.spent_micros], [0, 100 + 80])
  // an unpersisted success does not block a new attempt, and the attempt count includes it
  await ownerExec(`update public.user_settings set save_history = true where user_id = ${q(fx.uid)};`)
  const retry = await reserve(fx)
  assert.equal(retry.status, 'reserved'); assert.equal(retry.attempt, 2)
})

suite('only a success settlement carries content; a non-success with content is refused and changes nothing', async () => {
  const fx = await fixture()
  const r = await reserve(fx)
  const bad = await settle(fx, r, { outcome: 'truncated', usageKnown: true, usageIn: 5, usageOut: 5, content: 'partial output' })
  assert.match(bad.error, /invalid arguments/)
  assert.equal((await eventRow(r.event_id)).status, 'reserved')
  assert.equal(await owner(`select count(*) from public.messages where conversation_id = ${q(fx.conv)} and role = 'assistant'`), '0')
})

// ===================================================================================================================
// Global budget
// ===================================================================================================================
suite('budget: reserve adds the estimated cost, settle moves it to spent at the actual cost, and the counter reconciles', async () => {
  await cleanLedger()
  const fx = await fixture()
  const r = await reserve(fx, { model: PRICED, estIn: 1000, estOut: 1400 })
  assert.equal(r.budget_level, 0)
  let p = await periodRow()
  assert.deepEqual([p.reserved_micros, p.spent_micros], [1000 + 2800, 0])
  assert.equal((await eventRow(r.event_id)).est_cost_micros, 3800)
  assert.match(p.period_start, /-01$/)
  await assertReconciled('after reserve')
  await settle(fx, r, { outcome: 'success', usageKnown: true, usageIn: 500, usageOut: 300, replyChars: 10, content: 'x' })
  p = await periodRow()
  assert.deepEqual([p.reserved_micros, p.spent_micros], [0, 500 + 600])
  await assertReconciled('after settle')
})

suite('budget exhaustion: a reservation that would pass 100% is budget_blocked with Retry-After to the next UTC month, and changes nothing', async () => {
  await cleanLedger(5000)
  const a = await fixture(); const b = await fixture()
  assert.equal((await reserve(a, { model: PRICED, estIn: 1000, estOut: 1400 })).status, 'reserved') // 3,800 of 5,000
  const before = JSON.stringify(await periodRow())
  const blocked = await reserve(b, { model: PRICED, estIn: 1000, estOut: 1400 })
  assert.equal(blocked.status, 'budget_blocked')
  const monthEnd = (await owner(`select extract(epoch from ((period_end::timestamp at time zone 'UTC') - clock_timestamp())) from private.ai_budget_periods where period_start = (date_trunc('month', clock_timestamp() at time zone 'UTC'))::date`))
  assert.ok(Math.abs(blocked.retry_after_seconds - Number(monthEnd)) < 5)
  assert.equal(JSON.stringify(await periodRow()), before)
  assert.equal(await eventCount(b.uid), '0')
  // a cheaper request that still fits is admitted
  assert.equal((await reserve(b, { model: PRICED, estIn: 100, estOut: 100 })).status, 'reserved')
  await assertReconciled()
})

suite('budget: with the limit at zero only free (zero-cost) generations pass; any priced generation is blocked (fail closed)', async () => {
  await cleanLedger(0)
  const fx = await fixture()
  assert.equal((await reserve(fx, { model: PRICED })).status, 'budget_blocked')
  assert.equal((await reserve(fx, { model: 'fake-model' })).status, 'reserved') // wildcard fake price = 0
})

suite('budget levels: 0 below 80%, 1 at 80%, 2 at 90%, 3 at 95%, 4 at 100% (and anything over is blocked)', async () => {
  const targets = [[0, 0], [7999, 0], [8000, 1], [8999, 1], [9000, 2], [9499, 2], [9500, 3], [9999, 3], [10000, 4], [10001, 4]]
  const rows = await scratch(targets.map(([t]) => rec(`t${t}`, `private.ai_budget_level(${t}, 10000)::text`)).join('\n'))
  for (const [t, level] of targets) assert.equal(rows.get(`t${t}`), String(level), `total ${t}`)
  // end to end: the level returned by a reserve is the level AFTER adding its cost (cost 3 = 1 + 2 micros)
  for (const [target, level] of [[7999, 0], [8000, 1], [9000, 2], [9500, 3], [10000, 4]]) {
    await cleanLedger(10000)
    const fx = await fixture()
    const probe = await reserve(fx, { model: PRICED, estIn: 1, estOut: 1 }) // creates the period row
    await settle(fx, probe, { outcome: 'released_unsent', usageKnown: false })
    await ownerExec(`update private.ai_budget_periods set spent_micros = ${target - 3} where period_start = (date_trunc('month', clock_timestamp() at time zone 'UTC'))::date;`)
    const r = await reserve(fx, { model: PRICED, estIn: 1, estOut: 1, msg: await newMessage(fx) })
    assert.equal(r.status, 'reserved', `target ${target}: ${JSON.stringify(r)}`)
    assert.equal(r.budget_level, level, `target ${target}`)
  }
  await cleanLedger(10000)
  const over = await fixture()
  const p = await reserve(over, { model: PRICED, estIn: 1, estOut: 1 })
  await settle(over, p, { outcome: 'released_unsent', usageKnown: false })
  await ownerExec(`update private.ai_budget_periods set spent_micros = 9998 where period_start = (date_trunc('month', clock_timestamp() at time zone 'UTC'))::date;`)
  assert.equal((await reserve(over, { model: PRICED, estIn: 1, estOut: 1, msg: await newMessage(over) })).status, 'budget_blocked')
})

suite('budget period shape: exactly one UTC calendar month', async () => {
  const rows = await scratch([
    state('ok', "insert into private.ai_budget_periods (period_start, period_end, limit_micros) values ('2031-02-01', '2031-03-01', 1)"),
    state('not_first_day', "insert into private.ai_budget_periods (period_start, period_end, limit_micros) values ('2031-03-02', '2031-04-02', 1)"),
    state('short', "insert into private.ai_budget_periods (period_start, period_end, limit_micros) values ('2031-04-01', '2031-04-30', 1)"),
    state('long', "insert into private.ai_budget_periods (period_start, period_end, limit_micros) values ('2031-05-01', '2031-07-01', 1)"),
  ].join('\n'))
  assert.deepEqual([rows.get('ok'), rows.get('not_first_day'), rows.get('short'), rows.get('long')], ['NO_ERROR', '23514', '23514', '23514'])
})

suite('cost: deterministic ceil(tokens x rate / 1,000,000) in exact arithmetic, no overflow', async () => {
  const cases = [[0, 5], [1, 1], [1, 1000000], [1000000, 1], [1000001, 1], [999999, 1], [2147483647, 1000000000000], [1400, 2000000], [3, 333333]]
  const rows = await scratch(cases.map(([t, r]) => rec(`c${t}x${r}`, `private.ai_cost_micros(${t}, ${r})::text`)).join('\n'))
  for (const [t, r] of cases) assert.equal(rows.get(`c${t}x${r}`), (BigInt(t) * BigInt(r) % 1000000n === 0n ? BigInt(t) * BigInt(r) / 1000000n : BigInt(t) * BigInt(r) / 1000000n + 1n).toString(), `${t} x ${r}`)
})

// ===================================================================================================================
// Pricing
// ===================================================================================================================
suite('pricing lookup: deterministic, window edges, exact model beats the fake wildcard, missing and ambiguous return no row', async () => {
  const price = (p, m, metric, at) => `(select pricing_id is not null || ':' || rate from private.ai_price(${q(p)}, ${q(m)}, ${q(metric)}, ${q(at)}::timestamptz))`
  const rows = await scratch([
    "insert into private.provider_pricing (provider, model, metric, usd_micros_per_million_tokens, effective_from, effective_to) values ('pricetest', 'm1', 'input_token', 100, '2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z'), ('pricetest', 'm1', 'input_token', 200, '2026-06-01T00:00:00Z', null), ('fake', 'exactm', 'input_token', 7, '2026-01-01T00:00:00Z', null);",
    rec('first', `coalesce(${price('pricetest', 'm1', 'input_token', '2026-05-31T23:59:59Z')}, 'none')`),
    rec('boundary_from_inclusive', `coalesce(${price('pricetest', 'm1', 'input_token', '2026-06-01T00:00:00Z')}, 'none')`),
    rec('later', `coalesce(${price('pricetest', 'm1', 'input_token', '2030-01-01T00:00:00Z')}, 'none')`),
    rec('before_any', `coalesce(${price('pricetest', 'm1', 'input_token', '2025-12-31T23:59:59Z')}, 'none')`),
    rec('unknown_provider', `coalesce(${price('nobody', 'm1', 'input_token', '2030-01-01T00:00:00Z')}, 'none')`),
    rec('unknown_metric', `coalesce(${price('pricetest', 'm1', 'output_token', '2030-01-01T00:00:00Z')}, 'none')`),
    rec('exact_beats_wildcard', `coalesce(${price('fake', 'exactm', 'input_token', '2030-01-01T00:00:00Z')}, 'none')`),
    rec('wildcard', `coalesce(${price('fake', 'whatever', 'input_token', '2030-01-01T00:00:00Z')}, 'none')`),
    rec('real_provider_no_wildcard', `coalesce(${price('pricetest', 'zzz', 'input_token', '2030-01-01T00:00:00Z')}, 'none')`),
    state('overlap_rejected', "insert into private.provider_pricing (provider, model, metric, usd_micros_per_million_tokens, effective_from) values ('pricetest', 'm1', 'input_token', 300, '2026-03-01T00:00:00Z')"),
    state('same_start_is_duplicate', "insert into private.provider_pricing (provider, model, metric, usd_micros_per_million_tokens, effective_from) values ('pricetest', 'm1', 'input_token', 300, '2026-06-01T00:00:00Z')"),
    'alter table private.provider_pricing disable trigger provider_pricing_no_overlap;',
    "insert into private.provider_pricing (provider, model, metric, usd_micros_per_million_tokens, effective_from, effective_to) values ('pricetest', 'm1', 'input_token', 999, '2026-03-01T00:00:00Z', '2026-09-01T00:00:00Z');",
    rec('ambiguous_fails_closed', `coalesce(${price('pricetest', 'm1', 'input_token', '2026-07-01T00:00:00Z')}, 'none')`),
    rec('unambiguous_part_still_resolves', `coalesce(${price('pricetest', 'm1', 'input_token', '2026-02-01T00:00:00Z')}, 'none')`),
  ].join('\n'))
  const g = (k) => rows.get(k)
  assert.equal(g('first'), 'true:100'); assert.equal(g('boundary_from_inclusive'), 'true:200'); assert.equal(g('later'), 'true:200')
  for (const k of ['before_any', 'unknown_provider', 'unknown_metric', 'real_provider_no_wildcard']) assert.equal(g(k), 'none', k)
  assert.equal(g('exact_beats_wildcard'), 'true:7'); assert.equal(g('wildcard'), 'true:0')
  assert.equal(g('overlap_rejected'), '23P01'); assert.equal(g('same_start_is_duplicate'), '23505')
  assert.equal(g('ambiguous_fails_closed'), 'none'); assert.equal(g('unambiguous_part_still_resolves'), 'true:100')
})

suite('reserve fails closed when no applicable price exists: an error, no reservation, no budget movement', async () => {
  await cleanLedger()
  const fx = await fixture()
  const before = JSON.stringify(await periodRow().catch(() => null))
  const r = await reserve(fx, { provider: 'nopricing', model: 'm' })
  assert.match(r.error, /pricing unavailable/)
  assert.equal(await eventCount(fx.uid), '0')
  assert.equal(JSON.stringify(await periodRow().catch(() => null)), before)
})

// ===================================================================================================================
// Entitlements and paid mentors
// ===================================================================================================================
suite('paid mentors: locked for a free user; granted mentors work; ungranted paid mentors stay locked; no row is written when locked', async () => {
  const paidIds = ['business-model-mentor', 'engineering-architect', 'planning-architect', 'movement-builder']
  const free = await fixture({ mentor: 'movement-builder' })
  assert.equal((await reserve(free)).status, 'mentor_locked')
  assert.equal(await eventCount(free.uid), '0')
  const granted = await fixture({ mentor: 'movement-builder' })
  await grant(granted, ['movement-builder', 'planning-architect'])
  const ok = await reserve(granted)
  assert.equal(ok.status, 'reserved'); assert.equal(ok.tier, 'paid')
  const other = await fixture({ mentor: 'engineering-architect' })
  await grant(other, ['movement-builder'])
  assert.equal((await reserve(other)).status, 'mentor_locked')
  assert.equal(paidIds.length, 4)
})

suite('free mentors and General AI are open to free users; a paid user keeps the paid tier on them', async () => {
  for (const mentor of [null, 'bug-hunter', 'startup-validator']) {
    const fx = await fixture({ mentor })
    const r = await reserve(fx)
    assert.equal(r.status, 'reserved', String(mentor)); assert.equal(r.tier, 'free')
  }
  const paid = await fixture({ mentor: 'bug-hunter' })
  await grant(paid, ['movement-builder'])
  assert.equal((await reserve(paid)).tier, 'paid')
})

suite('an expired or not-yet-valid entitlement does not unlock anything and gives the free tier', async () => {
  const expired = await fixture({ mentor: 'movement-builder' })
  await grant(expired, ['movement-builder'], { from: `now() - interval '10 days'`, until: `now() - interval '1 second'` })
  assert.equal((await reserve(expired)).status, 'mentor_locked')
  const future = await fixture({ mentor: 'movement-builder' })
  await grant(future, ['movement-builder'], { from: `now() + interval '1 hour'`, until: `now() + interval '30 days'` })
  assert.equal((await reserve(future)).status, 'mentor_locked')
  const generalExpired = await fixture()
  await grant(generalExpired, ['movement-builder'], { from: `now() - interval '10 days'`, until: `now() - interval '1 second'` })
  assert.equal((await reserve(generalExpired, { estIn: 20000 })).status, 'request_too_large', 'expired entitlement = free ceilings')
})

suite('entitlement mentor ids are intersected with the CURRENT paid set at reserve time', async () => {
  const fx = await fixture({ mentor: 'planning-architect' })
  await grant(fx, ['planning-architect'])
  try {
    await ownerExec(`delete from private.ai_paid_mentors where mentor_id = 'planning-architect';`)
    // no longer a paid mentor: it is free to use, but the stale entitlement no longer makes this user paid
    const r = await reserve(fx, { estIn: 20000 })
    assert.equal(r.status, 'request_too_large', 'no valid paid mentor left: free tier ceilings')
    const ok = await reserve(fx, { estIn: 1000 })
    assert.equal(ok.status, 'reserved'); assert.equal(ok.tier, 'free')
  } finally {
    await ownerExec(`insert into private.ai_paid_mentors (mentor_id) values ('planning-architect') on conflict do nothing;`)
  }
})

suite('a garbage or mismatched mentor id is refused: the signed mentor must be the conversation\'s mentor', async () => {
  const fx = await fixture({ mentor: 'bug-hunter' })
  assert.match((await reserve(fx, { mentor: 'engineering-architect' })).error, /mentor mismatch/)
  assert.match((await reserve(fx, { mentor: null })).error, /mentor mismatch/)
  assert.equal(await eventCount(fx.uid), '0')
})

// ===================================================================================================================
// Runtime switch, tokens, ownership
// ===================================================================================================================
suite('runtime disabled: reserve returns disabled and writes nothing', async () => {
  await cleanLedger()
  const fx = await fixture()
  await ownerExec(`update private.ai_runtime_state set enabled = false;`)
  try {
    assert.equal((await reserve(fx)).status, 'disabled')
    assert.equal(await eventCount(fx.uid), '0')
  } finally {
    await ownerExec(`update private.ai_runtime_state set enabled = true;`)
  }
})

suite('tampered tokens, foreign callers and foreign events are refused without side effects', async () => {
  await cleanLedger()
  const fx = await fixture(); const other = await fixture()
  for (const tamper of [{ estIn: 1 }, { estOut: 1 }, { promptChars: 1 }, { model: 'other-model' }, { provider: 'other' }, { requestId: randomUUID() }]) {
    assert.match((await reserve(fx, { tamper })).error, /ledger signature rejected/, JSON.stringify(tamper))
  }
  assert.match((await reserve(fx, { tamper: { conversationId: other.conv } })).error, /ledger signature rejected/)
  assert.equal(await eventCount(fx.uid), '0')
  // another user's conversation or message
  assert.match((await reserve(other, { msg: fx.msg })).error, /message not found/)
  // another user's event cannot be settled, and a bad signature is refused
  const r = await reserve(fx)
  assert.match((await settle(other, r)).error, /event not found/)
  const forged = await psql(asUser(fx.uid, `select '@@'||public.ai_settle(${q(r.event_id)}, ${q(r.requestId)}, 'timeout', 0, 0, false, 5, 0, ${nowS()}, ${nowS() + 300}, ${q('0'.repeat(64))}, null)::text;`))
  assert.match(forged.stderr, /ledger signature rejected/)
  assert.equal((await eventRow(r.event_id)).status, 'reserved')
})

// ===================================================================================================================
// Charge parity, grants and definer protections
// ===================================================================================================================
suite('charge parity: private.ai_charge returns exactly what chargeUsage() returns for every outcome x usage x reply-length case', async () => {
  const body = CHARGE_CASES.map((c, i) => `insert into pg_temp.res select 'c${String(i).padStart(3, '0')}', c.charged_in || ',' || c.charged_out || ',' || c.basis from private.ai_charge(${q(c.outcome)}, ${c.usageKnown}, ${c.usageIn}, ${c.usageOut}, ${c.estIn}, ${c.estOut}, ${c.replyChars}) c;`).join('\n')
  const rows = await scratch(body)
  assert.equal(rows.size, CHARGE_CASES.length)
  CHARGE_CASES.forEach((c, i) => {
    const js = chargeUsage(c)
    assert.equal(rows.get(`c${String(i).padStart(3, '0')}`), `${js.chargedIn},${js.chargedOut},${js.basis}`, c.name)
  })
})

suite('through ai_settle itself: stored charges equal chargeUsage() for a spread of cases (parity end to end)', async () => {
  await cleanLedger()
  const picks = CHARGE_CASES.filter((c, i) => i % 11 === 0)
  for (const c of picks) {
    const fx = await fixture()
    const r = await reserve(fx, { estIn: c.estIn - 0, estOut: c.estOut, promptChars: 1000 })
    assert.equal(r.status, 'reserved', c.name)
    const done = await settle(fx, r, { outcome: c.outcome, usageKnown: c.usageKnown, usageIn: c.usageIn, usageOut: c.usageOut, replyChars: c.replyChars })
    assert.equal(done.settled, true, c.name)
    const e = await eventRow(r.event_id)
    const js = chargeUsage(c)
    assert.deepEqual([e.charged_in, e.charged_out, e.cost_basis], [js.chargedIn, js.chargedOut, js.basis], c.name)
  }
})

suite('privileges: only ai_reserve and ai_settle are executable by authenticated; every function has an empty search_path; control tables stay closed', async () => {
  const fns = {
    'private.ai_utc_day_start(timestamptz)': false, 'private.ai_cost_micros(bigint,bigint)': false, 'private.ai_budget_level(bigint,bigint)': false,
    'private.ai_charge(text,boolean,integer,integer,integer,integer,integer)': false, 'private.ai_effective_tier(uuid,timestamptz)': false,
    'private.ai_price(text,text,text,timestamptz)': false, 'private.ai_usage_snapshot(uuid,timestamptz)': false,
    'private.ai_quota_check(uuid,text,timestamptz,integer,integer)': false, 'private.ai_expire_stale(uuid,integer)': false,
    'private.ai_budget_reconcile(uuid)': false, 'private.append_assistant_message_core(uuid,uuid,uuid,text)': false,
    'public.ai_reserve(uuid,uuid,uuid,text,text,text,integer,integer,integer,bigint,bigint,text)': true,
    'public.ai_settle(uuid,uuid,text,integer,integer,boolean,integer,integer,bigint,bigint,text,text)': true,
  }
  const body = []
  for (const sig of Object.keys(fns)) {
    for (const role of ['anon', 'authenticated']) body.push(rec(`exec:${sig}:${role}`, `has_function_privilege('${role}', to_regprocedure('${sig}'), 'execute')::text`))
    body.push(rec(`public:${sig}`, `(select coalesce(bool_or(a.grantee = 0), false) from pg_proc p cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = to_regprocedure('${sig}'))::text`))
    body.push(rec(`path:${sig}`, `(select coalesce(array_to_string(proconfig, ','), '') from pg_proc where oid = to_regprocedure('${sig}'))`))
    body.push(rec(`definer:${sig}`, `(select prosecdef::text from pg_proc where oid = to_regprocedure('${sig}'))`))
  }
  body.push(rec('old_public_append', "coalesce(to_regprocedure('public.append_assistant_message(uuid,uuid,text)')::text, 'gone')"))
  body.push(rec('any_append_in_public', "(select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'append_assistant_message')::text"))
  for (const t of ['generation_events', 'ai_budget_periods', 'provider_pricing', 'ai_plan_limits', 'ai_paid_mentors', 'ai_runtime_state', 'user_entitlements']) {
    for (const role of ['anon', 'authenticated']) for (const p of ['select', 'insert', 'update', 'delete']) body.push(rec(`tbl:${t}:${role}:${p}`, `has_table_privilege('${role}', 'private.${t}', '${p}')::text`))
  }
  const rows = await scratch(body.join('\n'))
  for (const [sig, client] of Object.entries(fns)) {
    assert.equal(rows.get(`exec:${sig}:authenticated`), String(client), `${sig}: authenticated`)
    assert.equal(rows.get(`exec:${sig}:anon`), 'false', `${sig}: anon`)
    assert.equal(rows.get(`public:${sig}`), 'false', `${sig}: PUBLIC`)
    assert.equal(rows.get(`path:${sig}`), 'search_path=""', `${sig}: search_path`)
  }
  for (const sig of ['public.ai_reserve(uuid,uuid,uuid,text,text,text,integer,integer,integer,bigint,bigint,text)', 'public.ai_settle(uuid,uuid,text,integer,integer,boolean,integer,integer,bigint,bigint,text,text)', 'private.ai_expire_stale(uuid,integer)', 'private.append_assistant_message_core(uuid,uuid,uuid,text)']) {
    assert.equal(rows.get(`definer:${sig}`), 'true', `${sig} is SECURITY DEFINER`)
  }
  for (const sig of ['private.ai_charge(text,boolean,integer,integer,integer,integer,integer)', 'private.ai_price(text,text,text,timestamptz)', 'private.ai_quota_check(uuid,text,timestamptz,integer,integer)']) assert.equal(rows.get(`definer:${sig}`), 'false', `${sig} is not SECURITY DEFINER`)
  assert.equal(rows.get('old_public_append'), 'gone'); assert.equal(rows.get('any_append_in_public'), '0')
  for (const [k, v] of rows) if (k.startsWith('tbl:')) assert.equal(v, 'false', k)
})

suite('the old public append path is gone: calling it fails, and a forged genuine assistant message cannot be inserted directly', async () => {
  const fx = await fixture()
  const call = await psql(asUser(fx.uid, `select public.append_assistant_message(${q(fx.conv)}, ${q(fx.msg)}, 'forged');`))
  assert.equal(call.ok, false)
  assert.match(call.stderr, /function public\.append_assistant_message.* does not exist|could not find the function/i)
  const direct = await psql(asUser(fx.uid, `insert into public.messages (conversation_id, role, content, is_demo) values (${q(fx.conv)}, 'assistant', 'forged', false);`))
  assert.equal(direct.ok, false); assert.match(direct.stderr, /row-level security/)
  const core = await psql(asUser(fx.uid, `select private.append_assistant_message_core(${q(fx.uid)}, ${q(fx.conv)}, ${q(fx.msg)}, 'forged');`))
  assert.equal(core.ok, false); assert.match(core.stderr, /permission denied/)
  assert.equal(await owner(`select count(*) from public.messages where conversation_id = ${q(fx.conv)} and role = 'assistant'`), '0')
})

suite('legitimate behaviour is intact: a signed generation persists exactly one genuine assistant message and the conversation continues', async () => {
  await cleanLedger()
  const fx = await fixture()
  const r = await reserve(fx)
  const done = await settle(fx, r, { outcome: 'success', usageKnown: true, usageIn: 120, usageOut: 60, replyChars: 11, content: 'the answer!' })
  assert.deepEqual([done.settled, done.persisted, done.already_settled], [true, true, false])
  assert.equal(done.message.role, 'assistant'); assert.equal(done.message.is_demo, false); assert.equal(done.message.content, 'the answer!'); assert.equal(done.message.seq, 2)
  assert.equal(await owner(`select message_count from public.conversations where id = ${q(fx.conv)}`), '2')
  const next = await newMessage(fx)
  assert.ok(next)
  assert.equal(await owner(`select count(*) from public.messages where conversation_id = ${q(fx.conv)}`), '3')
})

suite('different users never block each other: parallel reservations by many users all succeed', async () => {
  await cleanLedger()
  const fxs = await Promise.all(Array.from({ length: 6 }, () => fixture()))
  const results = await Promise.all(fxs.map((fx) => reserve(fx)))
  assert.deepEqual(results.map((r) => r.status), Array(6).fill('reserved'), JSON.stringify(results))
  await assertReconciled()
})

suite('a free user can have only one generation in flight; a burst of parallel messages admits exactly one', async () => {
  await cleanLedger()
  const fx = await fixture()
  const msgs = [fx.msg, await newMessage(fx), await newMessage(fx), await newMessage(fx)]
  const results = await Promise.all(msgs.map((msg) => reserve(fx, { msg, estOut: 700 })))
  assert.equal(results.filter((r) => r.status === 'reserved').length, 1, JSON.stringify(results.map((r) => r.status ?? r.error)))
  assert.ok(results.filter((r) => r.status !== 'reserved').every((r) => r.status === 'rate_limited' && r.retry_after_seconds >= 1))
})

suite('the budget counter reconciles with the ledger after a mixed sequence (reserve, settle, expire, late settle, release)', async () => {
  await cleanLedger()
  const fxs = await Promise.all(Array.from({ length: 5 }, () => fixture()))
  const rs = []
  for (const fx of fxs) rs.push(await reserve(fx, { model: PRICED, estIn: 200 + rs.length * 100, estOut: 1000 }))
  await assertReconciled('after reserves')
  await settle(fxs[0], rs[0], { outcome: 'success', usageKnown: true, usageIn: 100, usageOut: 50, replyChars: 3, content: 'ok' })
  await settle(fxs[1], rs[1], { outcome: 'released_unsent', usageKnown: false })
  await settle(fxs[2], rs[2], { outcome: 'timeout', usageKnown: false })
  await ownerExec(`update private.generation_events set lease_expires_at = clock_timestamp() - interval '1 second' where id in (${q(rs[3].event_id)}, ${q(rs[4].event_id)});`)
  assert.equal(await owner(`select private.ai_expire_stale(null, 10)`), '2')
  await assertReconciled('after expiry')
  await settle(fxs[3], rs[3], { outcome: 'success', usageKnown: true, usageIn: 10, usageOut: 5, replyChars: 2, content: 'late' })
  await assertReconciled('after late settle')
  const r = await reconcile()
  assert.equal(r.reserved_counter, 0)
})
