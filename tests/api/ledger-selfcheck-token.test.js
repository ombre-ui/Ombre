import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import {
  LEDGER_DOMAINS,
  LEDGER_SELFCHECK_DOMAIN,
  LedgerTokenError,
  canonicalLedgerMessage,
  canonicalSelfcheckMessage,
  isLedgerSecret,
  signLedgerToken,
  signSelfcheckToken,
} from '../../api/_lib/ai/ledgerToken.js'

const SECRET = 'fixture-key-0123456789abcdef0123456789abcdef'
const OTHER = 'other-key-0123456789abcdef0123456789abcdef0'
const NOW = 1800000000
const USER = '11111111-1111-4111-8111-111111111111'
const fields = (over = {}) => ({ userId: USER, iat: NOW, exp: NOW + 300, ...over })
const reasonOf = (fn) => {
  try {
    fn()
  } catch (error) {
    assert.ok(error instanceof LedgerTokenError)
    return error.reason
  }
  assert.fail('expected a LedgerTokenError')
}
const hmac = (message, key = SECRET) => createHmac('sha256', Buffer.from(key, 'utf8')).update(Buffer.from(message, 'utf8')).digest('hex')

test('selfcheck domain is its own string and is not one of the frozen ledger domains', () => {
  assert.equal(LEDGER_SELFCHECK_DOMAIN, 'ombre.ai.ledger.selfcheck.v1')
  assert.deepEqual(LEDGER_DOMAINS, { reserve: 'ombre.ai.ledger.reserve.v1', settle: 'ombre.ai.ledger.settle.v1' })
  assert.ok(!Object.values(LEDGER_DOMAINS).includes(LEDGER_SELFCHECK_DOMAIN))
  assert.equal(reasonOf(() => canonicalLedgerMessage('selfcheck', fields())), 'bad_domain') // not routed through reserve/settle layouts
})

test('canonical message: 4 LF-joined fields, hand-written expectation', () => {
  const expected = ['ombre.ai.ledger.selfcheck.v1', USER, '1800000000', '1800000300'].join('\n')
  assert.equal(canonicalSelfcheckMessage(fields()), expected)
  assert.equal(expected.split('\n').length, 4)
})

test('signature equals an independent HMAC over the canonical bytes, keyed by the key text', () => {
  const sig = signSelfcheckToken(fields(), SECRET, { now: NOW })
  assert.match(sig, /^[0-9a-f]{64}$/)
  assert.equal(sig, hmac(canonicalSelfcheckMessage(fields())))
  assert.equal(sig, signSelfcheckToken(fields(), SECRET, { now: NOW + 100 }), 'independent of the clock inside the window')
})

test('every signed field is bound, and so is the key', () => {
  const base = signSelfcheckToken(fields(), SECRET, { now: NOW })
  assert.notEqual(signSelfcheckToken(fields({ userId: '22222222-2222-4222-8222-222222222222' }), SECRET, { now: NOW }), base)
  assert.notEqual(signSelfcheckToken(fields({ iat: NOW + 1, exp: NOW + 300 }), SECRET, { now: NOW + 1 }), base)
  assert.notEqual(signSelfcheckToken(fields({ exp: NOW + 301 }), SECRET, { now: NOW }), base)
  assert.notEqual(signSelfcheckToken(fields(), OTHER, { now: NOW }), base)
})

test('domain separation: a selfcheck signature never equals a reserve or settle one for the same ids and window', () => {
  const selfcheck = signSelfcheckToken(fields(), SECRET, { now: NOW })
  const reserve = signLedgerToken(
    'reserve',
    {
      userId: USER,
      conversationId: '33333333-3333-4333-8333-333333333333',
      userMessageId: '44444444-4444-4444-8444-444444444444',
      requestId: '55555555-5555-4555-8555-555555555555',
      mentorId: null,
      provider: 'fake',
      model: 'm',
      promptChars: 1,
      estIn: 1,
      estOut: 1,
      iat: NOW,
      exp: NOW + 300,
    },
    SECRET,
    { now: NOW },
  )
  assert.notEqual(selfcheck, reserve)
  assert.ok(canonicalSelfcheckMessage(fields()).startsWith('ombre.ai.ledger.selfcheck.v1\n'))
})

test('validation: fields, uuid, times, window, secret (fixed reasons, no values)', () => {
  assert.equal(reasonOf(() => canonicalSelfcheckMessage(null)), 'bad_fields')
  assert.equal(reasonOf(() => canonicalSelfcheckMessage([])), 'bad_fields')
  assert.equal(reasonOf(() => canonicalSelfcheckMessage({ ...fields(), plan: 'paid' })), 'unexpected_field')
  for (const key of ['userId', 'iat', 'exp']) {
    const f = fields()
    delete f[key]
    assert.equal(reasonOf(() => canonicalSelfcheckMessage(f)), 'missing_field')
  }
  assert.equal(reasonOf(() => canonicalSelfcheckMessage(fields({ userId: 'ABCDEFAB-ABCD-4BCD-8BCD-ABCDEFABCDEF' }))), 'bad_uuid')
  assert.equal(reasonOf(() => canonicalSelfcheckMessage(fields({ iat: -1 }))), 'bad_time')
  assert.equal(reasonOf(() => canonicalSelfcheckMessage(fields({ exp: NOW }))), 'exp_not_after_iat')
  assert.equal(reasonOf(() => signSelfcheckToken(fields({ iat: NOW + 61, exp: NOW + 361 }), SECRET, { now: NOW })), 'iat_in_future')
  assert.equal(reasonOf(() => signSelfcheckToken(fields({ exp: NOW + 601 }), SECRET, { now: NOW })), 'lifetime_too_long')
  assert.equal(reasonOf(() => signSelfcheckToken(fields(), SECRET, { now: NOW + 300 })), 'expired')
  assert.equal(reasonOf(() => signSelfcheckToken(fields(), SECRET, { now: -1 })), 'bad_now')
  for (const bad of [undefined, null, '', 'short', `${'a'.repeat(40)} b`, 'é'.repeat(40), 5]) {
    assert.equal(reasonOf(() => signSelfcheckToken(fields(), bad, { now: NOW })), 'bad_secret')
  }
})

test('expiry is capped at 600 seconds: the boundary is accepted, one more is refused', () => {
  signSelfcheckToken(fields({ exp: NOW + 600 }), SECRET, { now: NOW })
  assert.equal(reasonOf(() => signSelfcheckToken(fields({ exp: NOW + 601 }), SECRET, { now: NOW })), 'lifetime_too_long')
})

test('isLedgerSecret accepts the signer shape only', () => {
  assert.equal(isLedgerSecret(SECRET), true)
  assert.equal(isLedgerSecret('a'.repeat(32)), true)
  assert.equal(isLedgerSecret('a'.repeat(256)), true)
  for (const bad of ['a'.repeat(31), 'a'.repeat(257), `${'a'.repeat(40)} `, `${'a'.repeat(40)}\n`, 'é'.repeat(40), '', null, undefined, 5, {}, Buffer.from('a'.repeat(40))]) {
    assert.equal(isLedgerSecret(bad), false)
  }
})

test('errors never contain the secret or a field value', () => {
  try {
    signSelfcheckToken(fields({ userId: 'not a uuid with spaces' }), SECRET, { now: NOW })
    assert.fail('should throw')
  } catch (error) {
    assert.ok(!String(error.message).includes('not a uuid'))
    assert.ok(!String(error.message).includes(SECRET))
  }
})
