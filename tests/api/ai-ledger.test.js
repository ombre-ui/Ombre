import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { ApiError } from '../../api/_lib/errors.js'
import {
  MAX_RETRY_AFTER_SECONDS,
  RESERVE_STATUSES,
  SELFCHECK_NEGATIVE_TTL_MS,
  SELFCHECK_POSITIVE_TTL_MS,
  createLedger,
  mapReserveResult,
  outcomeForOutputFailure,
  outcomeForProviderError,
  outcomeForUnexpectedError,
} from '../../api/_lib/ai/ledger.js'
import {
  SETTLE_OUTCOMES,
  canonicalLedgerMessage,
  canonicalSelfcheckMessage,
  signLedgerToken,
} from '../../api/_lib/ai/ledgerToken.js'

const SECRET = 'fixture-key-0123456789abcdef0123456789abcdef'
const T0 = 1_800_000_000_000 // ms
const IDS = {
  user: '11111111-1111-4111-8111-111111111111',
  conv: '22222222-2222-4222-8222-222222222222',
  msg: '33333333-3333-4333-8333-333333333333',
  req: '44444444-4444-4444-8444-444444444444',
  event: '55555555-5555-4555-8555-555555555555',
  assistant: '66666666-6666-4666-8666-666666666666',
}
const RESERVE = {
  userId: IDS.user, conversationId: IDS.conv, userMessageId: IDS.msg, requestId: IDS.req, mentorId: 'bug-hunter',
  provider: 'fake', model: 'fake-model', promptChars: 1200, estIn: 600, estOut: 1400,
}
const SETTLE = {
  userId: IDS.user, eventId: IDS.event, requestId: IDS.req, outcome: 'success', usageIn: 500, usageOut: 300,
  usageKnown: true, latencyMs: 900, replyChars: 700, content: 'hello',
}
const hmac = (message) => createHmac('sha256', Buffer.from(SECRET, 'utf8')).update(Buffer.from(message, 'utf8')).digest('hex')
const ok = (data) => ({ data, error: null, status: 200 })
const dbError = (status = 400) => ({ data: null, error: { code: '22023', message: 'x' }, status })
const transport = () => ({ data: null, error: { code: '', message: 'fetch failed' }, status: 0 })

function harness(handler, extra = {}) {
  const calls = []
  let clock = T0
  const rpc = async (name, args) => {
    calls.push({ name, args })
    return handler(name, args, calls.length)
  }
  const ledger = createLedger({ secret: SECRET, rpc, now: () => clock, ...extra })
  return { ledger, calls, advance: (ms) => { clock += ms } }
}
const reservedReply = () => ok({ status: 'reserved', event_id: IDS.event, lease_expires_at: '2027-01-15T08:03:20Z' })
const settledReply = (over = {}) => ok({ settled: true, persisted: true, assistant_message_id: IDS.assistant, message: { id: IDS.assistant }, already_settled: false, ...over })
const thrown = async (promise) => {
  try {
    await promise
  } catch (error) {
    return error
  }
  assert.fail('expected a rejection')
}

// ---------- construction ----------
test('the ledger refuses to exist without a valid key or an rpc function', () => {
  for (const secret of [undefined, null, '', 'short', `${'a'.repeat(40)} `, 5]) {
    assert.throws(() => createLedger({ secret, rpc: async () => ok({}) }), TypeError)
  }
  assert.throws(() => createLedger({ secret: SECRET }), TypeError)
  assert.throws(() => createLedger({ secret: SECRET, rpc: 'x' }), TypeError)
})

test('the ledger object exposes functions only and never the key', () => {
  const { ledger } = harness(() => ok({}))
  assert.deepEqual(Object.keys(ledger).sort(), ['checkReadiness', 'requireReady', 'reserve', 'settle'])
  assert.ok(Object.isFrozen(ledger))
  assert.ok(!JSON.stringify(ledger).includes(SECRET))
  assert.ok(!String(ledger.reserve).includes(SECRET))
})

// ---------- token construction ----------
test('reserve sends exactly the documented RPC arguments and a signature over the canonical reserve message', async () => {
  const { ledger, calls } = harness(reservedReply)
  const result = await ledger.reserve(RESERVE)
  assert.deepEqual(result, { status: 'reserved', eventId: IDS.event, leaseExpiresAt: '2027-01-15T08:03:20.000Z' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'ai_reserve')
  const a = calls[0].args
  assert.deepEqual(Object.keys(a).sort(), ['p_conversation_id', 'p_est_in', 'p_est_out', 'p_exp', 'p_iat', 'p_mentor_id', 'p_model', 'p_prompt_chars', 'p_provider', 'p_request_id', 'p_sig', 'p_user_message_id'])
  assert.ok(!('p_user_id' in a), 'the user is auth.uid() in SQL, never an argument')
  assert.equal(a.p_iat, Math.floor(T0 / 1000))
  assert.equal(a.p_exp, a.p_iat + 300)
  const message = canonicalLedgerMessage('reserve', { ...RESERVE, iat: a.p_iat, exp: a.p_exp })
  assert.equal(a.p_sig, hmac(message))
  assert.equal(a.p_sig, signLedgerToken('reserve', { ...RESERVE, iat: a.p_iat, exp: a.p_exp }, SECRET, { now: a.p_iat }))
})

test('General AI reserves with a null mentor, which is signed as the empty field', async () => {
  const { ledger, calls } = harness(reservedReply)
  await ledger.reserve({ ...RESERVE, mentorId: null })
  assert.equal(calls[0].args.p_mentor_id, null)
  const { p_iat: iat, p_exp: exp, p_sig } = calls[0].args
  assert.equal(p_sig, hmac(canonicalLedgerMessage('reserve', { ...RESERVE, mentorId: null, iat, exp })))
})

test('settle sends exactly the documented RPC arguments, the content separately and a signature over the settle message', async () => {
  const { ledger, calls } = harness(() => settledReply())
  const result = await ledger.settle(SETTLE)
  assert.deepEqual(result, { settled: true, persisted: true, assistantMessageId: IDS.assistant, message: { id: IDS.assistant }, alreadySettled: false })
  const a = calls[0].args
  assert.equal(calls[0].name, 'ai_settle')
  assert.deepEqual(Object.keys(a).sort(), ['p_content', 'p_event_id', 'p_exp', 'p_iat', 'p_latency_ms', 'p_outcome', 'p_reply_chars', 'p_request_id', 'p_sig', 'p_usage_in', 'p_usage_known', 'p_usage_out'])
  assert.equal(a.p_content, 'hello')
  const { content, ...signed } = SETTLE
  assert.equal(a.p_sig, hmac(canonicalLedgerMessage('settle', { ...signed, iat: a.p_iat, exp: a.p_exp })))
})

test('domain separation: the reserve and settle signatures are different even for the same ids and window', async () => {
  const r = harness(reservedReply)
  const s = harness(() => settledReply())
  await r.ledger.reserve(RESERVE)
  await s.ledger.settle(SETTLE)
  assert.notEqual(r.calls[0].args.p_sig, s.calls[0].args.p_sig)
})

test('token expiry: 300 seconds by default, a configured lifetime up to 600, never more; the window follows the injected clock', async () => {
  const a = harness(reservedReply)
  await a.ledger.reserve(RESERVE)
  a.advance(120_000)
  await a.ledger.reserve({ ...RESERVE, requestId: '77777777-7777-4777-8777-777777777777' })
  assert.equal(a.calls[1].args.p_iat - a.calls[0].args.p_iat, 120)
  const b = harness(reservedReply, { lifetimeSeconds: 600 })
  await b.ledger.reserve(RESERVE)
  assert.equal(b.calls[0].args.p_exp - b.calls[0].args.p_iat, 600)
  const c = harness(reservedReply, { lifetimeSeconds: 601 })
  await assert.rejects(c.ledger.reserve(RESERVE), (e) => e.name === 'LedgerTokenError' && e.reason === 'bad_window')
  assert.equal(c.calls.length, 0, 'no rpc call is made with an invalid window')
})

test('a bad field is a LedgerTokenError before any rpc call (a programming error, never a client error)', async () => {
  const { ledger, calls } = harness(reservedReply)
  await assert.rejects(ledger.reserve({ ...RESERVE, provider: 'bad provider' }), (e) => e.name === 'LedgerTokenError')
  await assert.rejects(ledger.reserve({ ...RESERVE, estIn: -1 }), (e) => e.name === 'LedgerTokenError')
  await assert.rejects(ledger.settle({ ...SETTLE, usageKnown: false }), (e) => e.name === 'LedgerTokenError' && e.reason === 'inconsistent_usage')
  assert.equal(calls.length, 0)
})

// ---------- reserve status mapping ----------
const statusCase = (data) => {
  try {
    return mapReserveResult(data)
  } catch (error) {
    assert.ok(error instanceof ApiError)
    return error
  }
}

test('reserved and already_generated are results, not errors', () => {
  assert.deepEqual(statusCase({ status: 'reserved', event_id: IDS.event, lease_expires_at: '2027-01-15T08:03:20Z' }), { status: 'reserved', eventId: IDS.event, leaseExpiresAt: '2027-01-15T08:03:20.000Z' })
  assert.deepEqual(statusCase({ status: 'already_generated', assistant_message_id: IDS.assistant }), { status: 'already_generated', assistantMessageId: IDS.assistant })
  assert.deepEqual(statusCase({ status: 'already_generated' }), { status: 'already_generated', assistantMessageId: null })
})

test('status -> HTTP status and code (locked contract)', () => {
  const table = [
    ['in_flight', 409, 'generation_in_progress'],
    ['quota_exceeded', 429, 'quota_exceeded'],
    ['rate_limited', 429, 'rate_limited'],
    ['attempts_exceeded', 429, 'rate_limited'],
    ['request_too_large', 422, 'request_too_large'],
    ['mentor_locked', 403, 'mentor_locked'],
    ['budget_blocked', 503, 'ai_budget_exhausted'],
    ['disabled', 503, 'ai_unavailable'],
  ]
  for (const [status, http, code] of table) {
    const error = statusCase({ status })
    assert.equal(error.status, http, status)
    assert.equal(error.code, code, status)
  }
  assert.deepEqual(RESERVE_STATUSES.slice().sort(), ['already_generated', 'attempts_exceeded', 'budget_blocked', 'disabled', 'in_flight', 'mentor_locked', 'quota_exceeded', 'rate_limited', 'request_too_large', 'reserved'])
})

test('request_too_large and quota_exceeded are distinct codes and statuses', () => {
  const a = statusCase({ status: 'request_too_large', retry_after_seconds: 60 })
  const b = statusCase({ status: 'quota_exceeded', retry_after_seconds: 60 })
  assert.notEqual(a.code, b.code)
  assert.notEqual(a.status, b.status)
  assert.equal(a.headers, null, 'a request that can never fit has no Retry-After')
})

test('Retry-After is set only where a retry time is determinable and is a positive whole number of seconds', () => {
  assert.deepEqual(statusCase({ status: 'quota_exceeded', retry_after_seconds: 5400 }).headers, { 'Retry-After': '5400' })
  assert.deepEqual(statusCase({ status: 'in_flight', retry_after_seconds: 42 }).headers, { 'Retry-After': '42' })
  assert.deepEqual(statusCase({ status: 'rate_limited', retry_after_seconds: 1 }).headers, { 'Retry-After': '1' })
  assert.deepEqual(statusCase({ status: 'budget_blocked', retry_after_seconds: 3600 }).headers, { 'Retry-After': '3600' })
  for (const bad of [undefined, null, 0, -5, 1.5, '60', NaN, Infinity]) {
    assert.equal(statusCase({ status: 'quota_exceeded', retry_after_seconds: bad }).headers, null, String(bad))
  }
  assert.equal(statusCase({ status: 'quota_exceeded', retry_after_seconds: 10 ** 9 }).headers['Retry-After'], String(MAX_RETRY_AFTER_SECONDS))
  for (const status of ['request_too_large', 'mentor_locked', 'attempts_exceeded', 'disabled']) {
    assert.equal(statusCase({ status, retry_after_seconds: 60 }).headers, null, `${status} never gets Retry-After`)
  }
})

test('quota_exceeded carries the exact reset time as ISO 8601 when known, and nothing else about the quota', () => {
  const error = statusCase({ status: 'quota_exceeded', retry_after_seconds: 60, reset_at: '2027-01-16T00:00:00+00:00', daily_in_used: 49999, window: 'daily' })
  assert.equal(error.resetAt, '2027-01-16T00:00:00.000Z')
  assert.equal(statusCase({ status: 'quota_exceeded', reset_at: 'not a time' }).resetAt, null)
  assert.equal(statusCase({ status: 'quota_exceeded' }).resetAt, null)
  assert.equal(statusCase({ status: 'mentor_locked', reset_at: '2027-01-16T00:00:00Z' }).resetAt, null)
  const serialized = JSON.stringify({ ...error, message: error.message, publicMessage: error.publicMessage })
  assert.ok(!/49999|daily_in_used|window|remaining/i.test(serialized), 'no remaining token counts or window internals')
})

test('public messages are the fixed client-safe ones and never ask the user to continue or show counts', () => {
  for (const status of ['in_flight', 'quota_exceeded', 'rate_limited', 'request_too_large', 'mentor_locked', 'budget_blocked', 'disabled']) {
    const error = statusCase({ status })
    assert.notEqual(error.publicMessage, 'Something went wrong.', `${error.code} has its own message`)
    assert.ok(!/\d{2,}/.test(error.publicMessage), 'no numbers in a public message')
    assert.ok(!/would you like|do you want|continue\?/i.test(error.publicMessage))
  }
})

test('anything unexpected fails closed as 503 ai_unavailable', () => {
  for (const bad of [null, undefined, 'x', 5, [], {}, { status: 'unknown' }, { status: 5 }, { status: 'reserved' }, { status: 'reserved', event_id: 'nope', lease_expires_at: '2027-01-15T08:03:20Z' }, { status: 'reserved', event_id: IDS.event }, { status: 'reserved', event_id: IDS.event, lease_expires_at: 'garbage' }]) {
    const error = statusCase(bad)
    assert.ok(error instanceof ApiError, JSON.stringify(bad))
    assert.equal(error.status, 503)
    assert.equal(error.code, 'ai_unavailable')
  }
})

// ---------- fail-closed reserve ----------
test('reserve fails closed on any rpc failure: no reservation is reported, so the caller must not call the provider', async () => {
  for (const reply of [() => { throw new Error('boom') }, () => transport(), () => dbError(400), () => dbError(500), () => null, () => 'x', () => ok(null), () => ok({ status: 'nope' })]) {
    const { ledger, calls } = harness(reply)
    const error = await thrown(ledger.reserve(RESERVE))
    assert.ok(error instanceof ApiError)
    assert.equal(error.status, 503)
    assert.equal(error.code, 'ai_unavailable')
    assert.equal(calls.length, 1, 'reserve is not retried')
  }
})

test('every denial status throws before a reservation exists', async () => {
  for (const status of RESERVE_STATUSES.filter((s) => s !== 'reserved' && s !== 'already_generated')) {
    const { ledger } = harness(() => ok({ status, retry_after_seconds: 30 }))
    const error = await thrown(ledger.reserve(RESERVE))
    assert.ok(error instanceof ApiError, status)
  }
})

// ---------- settle ----------
test('settle retries a transport failure exactly once with the identical call, then succeeds', async () => {
  const { ledger, calls } = harness((name, args, n) => (n === 1 ? transport() : settledReply({ already_settled: true })))
  const result = await ledger.settle(SETTLE)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].args, calls[1].args)
  assert.equal(result.alreadySettled, true)
})

test('settle retries a thrown transport error once, and gives up after the second failure (503)', async () => {
  const { ledger, calls } = harness(() => { throw new Error('network') })
  const error = await thrown(ledger.settle(SETTLE))
  assert.equal(calls.length, 2)
  assert.equal(error.status, 503)
  assert.equal(error.code, 'ai_unavailable')
  const second = harness((name, args, n) => (n === 1 ? { data: null, error: { code: 'PGRST002' }, status: 503 } : transport()))
  assert.equal((await thrown(second.ledger.settle(SETTLE))).code, 'ai_unavailable')
  assert.equal(second.calls.length, 2)
})

test('settle does not retry a database error (a rejected token or constraint)', async () => {
  const { ledger, calls } = harness(() => dbError(400))
  const error = await thrown(ledger.settle(SETTLE))
  assert.equal(calls.length, 1)
  assert.equal(error.code, 'ai_unavailable')
})

test('settle result is validated: a malformed result fails closed', async () => {
  for (const data of [null, {}, { settled: false }, { settled: true, persisted: 'yes', assistant_message_id: null, message: null, already_settled: false }, { settled: true, persisted: true, assistant_message_id: null, message: null, already_settled: false }, { settled: true, persisted: false, assistant_message_id: 'bad', message: null, already_settled: false }, { settled: true, persisted: false, assistant_message_id: null, message: 'x', already_settled: false }, { settled: true, persisted: false, assistant_message_id: null, message: null }]) {
    const { ledger } = harness(() => ok(data))
    assert.equal((await thrown(ledger.settle(SETTLE))).code, 'ai_unavailable', JSON.stringify(data))
  }
})

test('settle distinguishes settled / persisted / assistant_message_id (persistence failure does not undo settlement)', async () => {
  const { ledger } = harness(() => settledReply({ persisted: false, assistant_message_id: null, message: null }))
  assert.deepEqual(await ledger.settle({ ...SETTLE, content: 'x' }), { settled: true, persisted: false, assistantMessageId: null, message: null, alreadySettled: false })
})

test('content is allowed only for a success settlement and only as a string', async () => {
  const { ledger, calls } = harness(() => settledReply())
  await assert.rejects(ledger.settle({ ...SETTLE, outcome: 'truncated', content: 'partial' }), TypeError)
  await assert.rejects(ledger.settle({ ...SETTLE, content: 5 }), TypeError)
  await assert.rejects(ledger.settle({ ...SETTLE, outcome: 'nope' }), TypeError)
  assert.equal(calls.length, 0)
  await ledger.settle({ ...SETTLE, outcome: 'truncated', content: undefined, usageKnown: true })
  assert.equal(calls[0].args.p_content, null)
})

test('every settle outcome can be sent (the SQL enum and the token enum agree)', async () => {
  for (const outcome of SETTLE_OUTCOMES) {
    const { ledger, calls } = harness(() => settledReply({ persisted: false, assistant_message_id: null, message: null }))
    await ledger.settle({ ...SETTLE, outcome, content: undefined })
    assert.equal(calls[0].args.p_outcome, outcome)
  }
})

// ---------- outcome classification ----------
test('provider errors map to settle outcomes; phase not_sent is the only released_unsent', () => {
  for (const kind of ['timeout', 'unavailable', 'rate_limited', 'malformed', 'refused', 'aborted']) {
    assert.equal(outcomeForProviderError({ kind, phase: 'sent_no_response' }), kind)
    assert.equal(outcomeForProviderError({ kind, phase: 'http_error' }), kind)
    assert.equal(outcomeForProviderError({ kind }), kind)
    assert.equal(outcomeForProviderError({ kind, phase: 'not_sent' }), 'released_unsent')
  }
  assert.equal(outcomeForProviderError({ kind: 'weird' }), 'unavailable')
  assert.equal(outcomeForProviderError(null), 'unavailable')
  assert.equal(outcomeForOutputFailure('truncated'), 'truncated')
  for (const reason of ['blank', 'oversize', 'invalid_text', 'malformed_result', undefined, 'x']) assert.equal(outcomeForOutputFailure(reason), 'output_invalid')
  assert.equal(outcomeForUnexpectedError(false), 'released_unsent')
  assert.equal(outcomeForUnexpectedError(true), 'unavailable')
  for (const outcome of [outcomeForProviderError({ kind: 'timeout' }), outcomeForOutputFailure('truncated'), outcomeForUnexpectedError(true)]) assert.ok(SETTLE_OUTCOMES.includes(outcome))
})

// ---------- selfcheck ----------
const selfcheckReply = (key_ok = true, enabled = true) => ok({ key_ok, enabled })

test('selfcheck sends a signed selfcheck token bound to the user, and a success makes the ledger ready', async () => {
  const { ledger, calls } = harness(() => selfcheckReply())
  assert.deepEqual(await ledger.checkReadiness(IDS.user), { ready: true, reason: 'ready' })
  assert.equal(calls[0].name, 'ai_ledger_selfcheck')
  const { p_iat: iat, p_exp: exp, p_sig: sig } = calls[0].args
  assert.deepEqual(Object.keys(calls[0].args).sort(), ['p_exp', 'p_iat', 'p_sig'])
  assert.equal(sig, hmac(canonicalSelfcheckMessage({ userId: IDS.user, iat, exp })))
  assert.ok(exp - iat <= 600)
  await ledger.requireReady(IDS.user) // does not throw
})

test('selfcheck failure modes: key mismatch, database disabled, rpc failure, malformed answer, thrown error', async () => {
  const cases = [
    [() => selfcheckReply(false, false), 'key_mismatch'],
    [() => selfcheckReply(true, false), 'db_disabled'],
    [() => dbError(400), 'unavailable'],
    [() => transport(), 'unavailable'],
    [() => { throw new Error('x') }, 'unavailable'],
    [() => ok(null), 'unavailable'],
    [() => ok({ key_ok: 'true', enabled: true }), 'unavailable'],
    [() => ok({ key_ok: true }), 'unavailable'],
    [() => ok({}), 'unavailable'],
  ]
  for (const [reply, reason] of cases) {
    const { ledger } = harness(reply)
    assert.deepEqual(await ledger.checkReadiness(IDS.user), { ready: false, reason })
    const error = await thrown(ledger.requireReady(IDS.user))
    assert.ok(error instanceof ApiError)
    assert.equal(error.status, 503)
    assert.equal(error.code, 'ai_unavailable')
    assert.equal(error.reason, reason)
  }
})

test('selfcheck result is cached: positive for 60s, negative for 10s, then re-checked', async () => {
  let answer = selfcheckReply()
  const { ledger, calls, advance } = harness(() => answer)
  await ledger.checkReadiness(IDS.user)
  advance(SELFCHECK_POSITIVE_TTL_MS - 1)
  await ledger.checkReadiness(IDS.user)
  assert.equal(calls.length, 1)
  advance(1)
  answer = selfcheckReply(false, false)
  assert.deepEqual(await ledger.checkReadiness(IDS.user), { ready: false, reason: 'key_mismatch' })
  assert.equal(calls.length, 2)
  advance(SELFCHECK_NEGATIVE_TTL_MS - 1)
  await ledger.checkReadiness(IDS.user)
  assert.equal(calls.length, 2, 'a negative result is cached briefly')
  advance(1)
  answer = selfcheckReply()
  assert.deepEqual(await ledger.checkReadiness(IDS.user), { ready: true, reason: 'ready' })
  assert.equal(calls.length, 3, 'a negative result recovers after its short TTL')
})

test('concurrent readiness checks share one database call', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const { ledger, calls } = harness(async () => { await gate; return selfcheckReply() })
  const all = Promise.all([ledger.checkReadiness(IDS.user), ledger.checkReadiness(IDS.user), ledger.checkReadiness(IDS.user)])
  await new Promise((r) => setImmediate(r))
  release()
  const results = await all
  assert.equal(calls.length, 1)
  for (const result of results) assert.deepEqual(result, { ready: true, reason: 'ready' })
})

// ---------- secrecy ----------
test('nothing returned or thrown contains the key, a signature or a token window', async () => {
  const seen = []
  const collect = (value) => seen.push(JSON.stringify(value, Object.getOwnPropertyNames(value ?? {})))
  const run = async (reply, fn) => {
    const { ledger, calls } = harness(reply)
    try {
      collect(await fn(ledger))
    } catch (error) {
      collect(error)
      seen.push(String(error.message), String(error.publicMessage))
    }
    return calls
  }
  const all = []
  all.push(...(await run(reservedReply, (l) => l.reserve(RESERVE))))
  all.push(...(await run(() => ok({ status: 'quota_exceeded', retry_after_seconds: 5 }), (l) => l.reserve(RESERVE))))
  all.push(...(await run(() => transport(), (l) => l.reserve(RESERVE))))
  all.push(...(await run(() => settledReply(), (l) => l.settle(SETTLE))))
  all.push(...(await run(() => dbError(400), (l) => l.settle(SETTLE))))
  all.push(...(await run(() => selfcheckReply(false), (l) => l.requireReady(IDS.user))))
  const sigs = all.map((c) => c.args.p_sig)
  assert.ok(sigs.length >= 5 && sigs.every((s) => /^[0-9a-f]{64}$/.test(s)))
  const text = seen.join('\n')
  assert.ok(!text.includes(SECRET))
  for (const sig of sigs) assert.ok(!text.includes(sig))
})
