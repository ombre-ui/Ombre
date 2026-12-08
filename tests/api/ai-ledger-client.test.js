import test from 'node:test'
import assert from 'node:assert/strict'
import { createLedger, createLedgerClient } from '../../api/_lib/ai/ledger.js'

const SECRET = 'fixture-key-0123456789abcdef0123456789abcdef'
const A = { user: '11111111-1111-4111-8111-111111111111', conv: '22222222-2222-4222-8222-222222222222', msg: '33333333-3333-4333-8333-333333333333', req: '44444444-4444-4444-8444-444444444444', event: '55555555-5555-4555-8555-555555555555' }
const B = { user: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', conv: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', msg: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', req: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }
const reserveFields = (ids) => ({ userId: ids.user, conversationId: ids.conv, userMessageId: ids.msg, requestId: ids.req, mentorId: null, provider: 'fake', model: 'm', promptChars: 10, estIn: 10, estOut: 1400 })
const reserved = () => ({ data: { status: 'reserved', event_id: A.event, lease_expires_at: '2027-01-15T08:03:20Z' }, error: null, status: 200 })
const recorder = (name, reply) => {
  const calls = []
  return { calls, rpc: async (fn, args) => { calls.push({ name, fn, args }); return reply(fn, args) } }
}

test('one long-lived client serves two users: every call goes through ITS OWN rpc and never another user\'s', async () => {
  const client = createLedgerClient({ secret: SECRET })
  const a = recorder('A', reserved)
  const b = recorder('B', reserved)
  await client.reserve(a.rpc, reserveFields(A))
  await client.reserve(b.rpc, reserveFields(B))
  await client.reserve(a.rpc, { ...reserveFields(A), requestId: '77777777-7777-4777-8777-777777777777' })
  assert.deepEqual(a.calls.map((c) => c.fn), ['ai_reserve', 'ai_reserve'])
  assert.deepEqual(b.calls.map((c) => c.fn), ['ai_reserve'])
  assert.equal(b.calls[0].args.p_request_id, B.req)
  assert.ok(a.calls.every((c) => c.args.p_request_id !== B.req))
})

test('settle also uses the rpc passed to that call (including its one retry)', async () => {
  const client = createLedgerClient({ secret: SECRET })
  let n = 0
  const a = recorder('A', () => (++n === 1 ? { data: null, error: { code: '' }, status: 0 } : { data: { settled: true, persisted: false, assistant_message_id: null, message: null, already_settled: false }, error: null, status: 200 }))
  const b = recorder('B', () => assert.fail('must not be used'))
  await client.settle(a.rpc, { userId: A.user, eventId: A.event, requestId: A.req, outcome: 'timeout', usageIn: 0, usageOut: 0, usageKnown: false, latencyMs: 5, replyChars: 0 })
  assert.equal(a.calls.length, 2)
  assert.equal(b.calls.length, 0)
})

test('the readiness cache is global (no client, no user) and shared across callers with different rpc functions', async () => {
  const client = createLedgerClient({ secret: SECRET })
  const a = recorder('A', () => ({ data: { key_ok: true, enabled: true }, error: null, status: 200 }))
  const b = recorder('B', () => assert.fail('the cached positive result must be reused'))
  assert.deepEqual(await client.checkReadiness(a.rpc, A.user), { ready: true, reason: 'ready' })
  assert.deepEqual(await client.checkReadiness(b.rpc, B.user), { ready: true, reason: 'ready' })
  assert.equal(a.calls.length, 1)
  assert.equal(b.calls.length, 0)
})

test('every call requires an rpc function; the client holds none', async () => {
  const client = createLedgerClient({ secret: SECRET })
  for (const bad of [undefined, null, 'x', {}]) {
    await assert.rejects(client.reserve(bad, reserveFields(A)), TypeError)
    await assert.rejects(client.settle(bad, {}), TypeError)
    await assert.rejects(client.checkReadiness(bad, A.user), TypeError)
    await assert.rejects(client.requireReady(bad, A.user), TypeError)
  }
  assert.deepEqual(Object.keys(client).sort(), ['checkReadiness', 'requireReady', 'reserve', 'settle'])
  assert.ok(!JSON.stringify(client).includes(SECRET))
  assert.throws(() => createLedgerClient({ secret: 'short' }), TypeError)
  assert.throws(() => createLedgerClient(), TypeError)
})

test('createLedger (fixed rpc) still works and is just a binder over the client', async () => {
  const a = recorder('A', reserved)
  const ledger = createLedger({ secret: SECRET, rpc: a.rpc })
  assert.equal((await ledger.reserve(reserveFields(A))).status, 'reserved')
  assert.equal(a.calls.length, 1)
})
