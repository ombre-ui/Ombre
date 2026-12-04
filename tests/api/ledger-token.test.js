import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  LEDGER_DOMAINS,
  LEDGER_TOKEN_MAX_LIFETIME_SECONDS,
  LedgerTokenError,
  SETTLE_OUTCOMES,
  canonicalLedgerMessage,
  hmacSha256Hex,
  ledgerTokenWindow,
  ledgerWindowProblem,
  signLedgerToken,
} from '../../api/_lib/ai/ledgerToken.js'
import { FIXTURE_SECRET, IDS, NOW, OTHER_FIXTURE_SECRET, RESERVE_BASE, SETTLE_BASE, VECTORS } from './ledger-token-vectors.js'

const utf8 = (s) => Buffer.from(s, 'utf8')

// An independent RFC 2104 HMAC-SHA256 built from SHA-256 alone, so a test never trusts createHmac to check itself.
function referenceHmacHex(key, message) {
  const block = 64
  let k = Buffer.from(key)
  if (k.length > block) k = createHash('sha256').update(k).digest()
  k = Buffer.concat([k, Buffer.alloc(block - k.length)])
  const ipad = Buffer.from(k.map((b) => b ^ 0x36))
  const opad = Buffer.from(k.map((b) => b ^ 0x5c))
  const inner = createHash('sha256').update(ipad).update(message).digest()
  return createHash('sha256').update(opad).update(inner).digest('hex')
}

const reasonOf = (fn) => {
  try {
    fn()
  } catch (error) {
    assert.ok(error instanceof LedgerTokenError, 'throws LedgerTokenError')
    return error.reason
  }
  assert.fail('expected a LedgerTokenError')
}

const reserve = (over = {}) => ({ ...RESERVE_BASE, ...over })
const settle = (over = {}) => ({ ...SETTLE_BASE, ...over })
const signReserve = (over, secret = FIXTURE_SECRET, now = NOW) => signLedgerToken('reserve', reserve(over), secret, { now })
const signSettle = (over, secret = FIXTURE_SECRET, now = NOW) => signLedgerToken('settle', settle(over), secret, { now })

// ---------- RFC 4231 (HMAC-SHA256) ----------
const rep = (byte, n) => Buffer.alloc(n, byte)
const RFC4231 = [
  ['case 1', rep(0x0b, 20), utf8('Hi There'), 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7'],
  ['case 2', utf8('Jefe'), utf8('what do ya want for nothing?'), '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843'],
  ['case 3', rep(0xaa, 20), rep(0xdd, 50), '773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe'],
  [
    'case 4',
    Buffer.from(Array.from({ length: 25 }, (_, i) => i + 1)),
    rep(0xcd, 50),
    '82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b',
  ],
  [
    'case 6 (key longer than the block)',
    rep(0xaa, 131),
    utf8('Test Using Larger Than Block-Size Key - Hash Key First'),
    '60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54',
  ],
  [
    'case 7 (key and data longer than the block)',
    rep(0xaa, 131),
    utf8(
      'This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm.',
    ),
    '9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2',
  ],
]

for (const [name, key, data, expected] of RFC4231) {
  test(`RFC 4231 ${name}: hmacSha256Hex and the independent reference both match`, () => {
    assert.equal(hmacSha256Hex(key, data), expected)
    assert.equal(referenceHmacHex(key, data), expected)
  })
}

test('hmacSha256Hex rejects non-byte input', () => {
  assert.throws(() => hmacSha256Hex('key', utf8('x')), TypeError)
  assert.throws(() => hmacSha256Hex(utf8('key'), 'x'), TypeError)
})

// ---------- canonical format (expected strings are written by hand, not produced by the module) ----------
test('reserve canonical message: 13 LF-joined fields in the documented order, no trailing newline', () => {
  const expected = [
    'ombre.ai.ledger.reserve.v1',
    IDS.user,
    IDS.conversation,
    IDS.message,
    IDS.request,
    'startup-validator',
    'gemini',
    'gemini-test-model',
    '12345',
    '4200',
    '1400',
    '1800000000',
    '1800000300',
  ].join('\n')
  const actual = canonicalLedgerMessage('reserve', RESERVE_BASE)
  assert.equal(actual, expected)
  assert.equal(actual.split('\n').length, 13)
  assert.ok(!actual.endsWith('\n'))
})

test('settle canonical message: 12 LF-joined fields in the documented order, flag as 1/0', () => {
  const expected = [
    'ombre.ai.ledger.settle.v1',
    IDS.user,
    IDS.event,
    IDS.request,
    'success',
    '4100',
    '812',
    '1',
    '2750',
    '3100',
    '1800000000',
    '1800000300',
  ].join('\n')
  const actual = canonicalLedgerMessage('settle', SETTLE_BASE)
  assert.equal(actual, expected)
  assert.equal(actual.split('\n').length, 12)
  assert.equal(canonicalLedgerMessage('settle', settle({ usageKnown: false, usageIn: 0, usageOut: 0 })).split('\n')[7], '0')
})

test('a null mentor (General AI) is an empty field that keeps the field count and positions', () => {
  const parts = canonicalLedgerMessage('reserve', reserve({ mentorId: null })).split('\n')
  assert.equal(parts.length, 13)
  assert.equal(parts[5], '')
  assert.equal(parts[6], 'gemini')
})

test('numbers are plain decimal text, including 0 and the int4 maximum', () => {
  const parts = canonicalLedgerMessage('reserve', reserve({ promptChars: 0, estIn: 2147483647, estOut: 0 })).split('\n')
  assert.deepEqual(parts.slice(8, 11), ['0', '2147483647', '0'])
})

test('the canonical message is pure ASCII, so its UTF-8 bytes are its ASCII bytes', () => {
  for (const v of VECTORS) {
    const bytes = utf8(canonicalLedgerMessage(v.domain, v.fields))
    assert.ok(bytes.every((b) => b < 0x80))
    assert.equal(bytes.length, canonicalLedgerMessage(v.domain, v.fields).length)
  }
})

test('domains are the two ledger strings and differ from the A5.0 probe domains', () => {
  assert.deepEqual(LEDGER_DOMAINS, { reserve: 'ombre.ai.ledger.reserve.v1', settle: 'ombre.ai.ledger.settle.v1' })
  for (const probeDomain of ['ombre.ai.commit.v1', 'ombre.ai.settle.v1']) {
    assert.ok(!Object.values(LEDGER_DOMAINS).includes(probeDomain))
  }
})

// ---------- known answers and independence from createHmac ----------
test('known-answer signatures for fixed inputs (the same inputs the SQL parity test sends to Postgres)', () => {
  assert.equal(signReserve({}), '54f262b1062e1bbdd35f01e7be3df9eaff3f0ee388bbecfb08efe59fa8f73067')
  assert.equal(signReserve({ mentorId: null }), 'aed676398e441a6914132052817ac9147f5ad81e1e008c4f18083f2654f5dd47')
  assert.equal(signSettle({}), '0e6bb7bf101527594395153bb3a0fcf4048b2e9493f6dff1759073ec9cf038d9')
})

test('every vector signature equals an independent RFC 2104 HMAC over the canonical UTF-8 bytes, keyed by the key text bytes', () => {
  for (const v of VECTORS) {
    const sig = signLedgerToken(v.domain, v.fields, FIXTURE_SECRET, { now: v.now })
    assert.match(sig, /^[0-9a-f]{64}$/)
    assert.equal(sig, referenceHmacHex(utf8(FIXTURE_SECRET), utf8(canonicalLedgerMessage(v.domain, v.fields))), v.label)
  }
})

test('signing is deterministic', () => {
  assert.equal(signReserve({}), signReserve({}))
  assert.equal(signSettle({}), signSettle({}))
})

test('the signature does not depend on the clock once the window is valid', () => {
  assert.equal(signReserve({}, FIXTURE_SECRET, NOW), signReserve({}, FIXTURE_SECRET, NOW + 100))
})

// ---------- security: every signed field is bound ----------
const ALT = {
  reserve: {
    userId: '99999999-9999-4999-8999-999999999999',
    conversationId: '99999999-9999-4999-8999-999999999998',
    userMessageId: '99999999-9999-4999-8999-999999999997',
    requestId: '99999999-9999-4999-8999-999999999996',
    mentorId: 'bug-hunter',
    provider: 'cloudflare',
    model: 'another-model',
    promptChars: RESERVE_BASE.promptChars + 1,
    estIn: RESERVE_BASE.estIn + 1,
    estOut: RESERVE_BASE.estOut - 1,
    iat: NOW + 1,
    exp: NOW + 301,
  },
  settle: {
    userId: '99999999-9999-4999-8999-999999999999',
    eventId: '99999999-9999-4999-8999-999999999995',
    requestId: '99999999-9999-4999-8999-999999999996',
    outcome: 'truncated',
    usageIn: SETTLE_BASE.usageIn + 1,
    usageOut: SETTLE_BASE.usageOut + 1,
    usageKnown: false,
    latencyMs: SETTLE_BASE.latencyMs + 1,
    replyChars: SETTLE_BASE.replyChars + 1,
    iat: NOW + 1,
    exp: NOW + 301,
  },
}

for (const domain of ['reserve', 'settle']) {
  const base = domain === 'reserve' ? RESERVE_BASE : SETTLE_BASE
  const baseSig = signLedgerToken(domain, base, FIXTURE_SECRET, { now: NOW })
  for (const name of Object.keys(base)) {
    test(`${domain}: changing only "${name}" changes the signature`, () => {
      if (domain === 'settle' && name === 'usageKnown') {
        // unknown usage must be zeros, so isolate the flag on an all-zero usage pair
        const zero = { ...base, usageIn: 0, usageOut: 0 }
        const known = signLedgerToken('settle', { ...zero, usageKnown: true }, FIXTURE_SECRET, { now: NOW })
        const unknown = signLedgerToken('settle', { ...zero, usageKnown: false }, FIXTURE_SECRET, { now: NOW })
        assert.notEqual(known, unknown)
        return
      }
      const changed = { ...base, [name]: ALT[domain][name] }
      assert.notEqual(signLedgerToken(domain, changed, FIXTURE_SECRET, { now: NOW }), baseSig)
      const a = canonicalLedgerMessage(domain, base).split('\n')
      const b = canonicalLedgerMessage(domain, changed).split('\n')
      assert.equal(b.filter((part, i) => part !== a[i]).length, 1, 'exactly one canonical field differs')
    })
  }
}

test('a null mentor and a real mentor sign differently', () => {
  assert.notEqual(signReserve({ mentorId: null }), signReserve({}))
})

test('different secret changes the signature', () => {
  assert.notEqual(signReserve({}, FIXTURE_SECRET), signReserve({}, OTHER_FIXTURE_SECRET))
})

test('domain separation: reserve and settle never share a prefix, and the domain is the first signed field', () => {
  assert.ok(canonicalLedgerMessage('reserve', RESERVE_BASE).startsWith('ombre.ai.ledger.reserve.v1\n'))
  assert.ok(canonicalLedgerMessage('settle', SETTLE_BASE).startsWith('ombre.ai.ledger.settle.v1\n'))
  assert.notEqual(signReserve({}), signSettle({}))
  // A settle signature does not verify as a reserve signature for the same ids, nor the other way round.
  const settleSig = signSettle({})
  for (const alt of [signReserve({}), signReserve({ mentorId: null })]) assert.notEqual(alt, settleSig)
})

test('user binding: another user id never yields the same signature for either domain', () => {
  const other = '99999999-9999-4999-8999-999999999999'
  assert.notEqual(signReserve({ userId: other }), signReserve({}))
  assert.notEqual(signSettle({ userId: other }), signSettle({}))
})

// ---------- validation ----------
const BAD_UUIDS = [
  ['uppercase hex', 'ABCDEFAB-ABCD-4BCD-8BCD-ABCDEFABCDEF'],
  ['no hyphens', IDS.user.replaceAll('-', '')],
  ['trailing newline', `${IDS.user}\n`],
  ['braces', `{${IDS.user}}`],
  ['too short', IDS.user.slice(0, 35)],
  ['non-hex', 'zzzzzzzz-zzzz-4zzz-8zzz-zzzzzzzzzzzz'],
  ['empty', ''],
  ['null', null],
  ['number', 1],
]
for (const field of ['userId', 'conversationId', 'userMessageId', 'requestId']) {
  for (const [label, value] of BAD_UUIDS) {
    test(`reserve rejects ${field}: ${label}`, () => {
      assert.equal(reasonOf(() => canonicalLedgerMessage('reserve', reserve({ [field]: value }))), 'bad_uuid')
    })
  }
}
for (const field of ['userId', 'eventId', 'requestId']) {
  test(`settle rejects a malformed ${field}`, () => {
    assert.equal(reasonOf(() => canonicalLedgerMessage('settle', settle({ [field]: 'not-a-uuid' }))), 'bad_uuid')
  })
}

for (const [label, value] of [
  ['uppercase', 'Startup-Validator'],
  ['double hyphen', 'a--b'],
  ['leading hyphen', '-a'],
  ['trailing hyphen', 'a-'],
  ['space', 'a b'],
  ['newline', 'a\nb'],
  ['trailing newline', 'startup-validator\n'],
  ['65 characters', 'a'.repeat(65)],
  ['empty string (null means General AI)', ''],
  ['non-ASCII', 'mentör'],
  ['number', 7],
  ['undefined is a missing field', undefined],
]) {
  test(`reserve rejects mentor id: ${label}`, () => {
    const expected = value === undefined ? 'missing_field' : 'bad_mentor'
    assert.equal(reasonOf(() => canonicalLedgerMessage('reserve', reserve({ mentorId: value }))), expected)
  })
}
test('reserve accepts a 64-character mentor id and a single-character one', () => {
  canonicalLedgerMessage('reserve', reserve({ mentorId: 'a'.repeat(64) }))
  canonicalLedgerMessage('reserve', reserve({ mentorId: 'a' }))
})

for (const [label, value] of [
  ['space', 'gem ini'],
  ['newline', 'gemini\n'],
  ['leading newline', '\ngemini'],
  ['65 characters', 'a'.repeat(65)],
  ['empty', ''],
  ['non-ASCII', 'gémini'],
  ['at sign', '@gemini'],
  ['number', 3],
  ['null', null],
]) {
  test(`reserve rejects provider: ${label}`, () => {
    assert.equal(reasonOf(() => canonicalLedgerMessage('reserve', reserve({ provider: value }))), 'bad_provider')
  })
}
for (const [label, value] of [
  ['space', 'a b'],
  ['newline', 'model\n'],
  ['double at', '@@model'],
  ['129 characters', 'a'.repeat(129)],
  ['empty', ''],
  ['bare at', '@'],
  ['non-ASCII', 'modèle'],
  ['fullwidth', 'ｍodel'],
  ['null', null],
]) {
  test(`reserve rejects model: ${label}`, () => {
    assert.equal(reasonOf(() => canonicalLedgerMessage('reserve', reserve({ model: value }))), 'bad_model')
  })
}
test('provider and model accept the probe charsets, including a leading @ on a model and the maximum lengths', () => {
  canonicalLedgerMessage('reserve', reserve({ provider: 'a'.repeat(64), model: `@${'b'.repeat(127)}` }))
  canonicalLedgerMessage('reserve', reserve({ provider: 'p.q.r:s/t-u', model: '@cf/black-forest-labs/flux-1-schnell' }))
})

test('Unicode is rejected, never normalized: NFC and NFD forms are both refused', () => {
  const nfc = 'caf\u00e9'
  const nfd = 'cafe\u0301'
  for (const value of [nfc, nfd, '😀', 'ｍodel', '\u202eevil']) {
    assert.equal(reasonOf(() => canonicalLedgerMessage('reserve', reserve({ model: value }))), 'bad_model')
    assert.equal(reasonOf(() => canonicalLedgerMessage('reserve', reserve({ mentorId: value }))), 'bad_mentor')
  }
})

const BAD_INTS = [
  ['negative', -1],
  ['negative zero', -0],
  ['decimal', 1.5],
  ['NaN', NaN],
  ['Infinity', Infinity],
  ['-Infinity', -Infinity],
  ['unsafe integer', 2 ** 53],
  ['above int4', 2147483648],
  ['numeric string', '5'],
  ['null', null],
  ['bigint', 5n],
  ['boolean', true],
]
for (const field of ['promptChars', 'estIn', 'estOut']) {
  for (const [label, value] of BAD_INTS) {
    test(`reserve rejects ${field}: ${label}`, () => {
      assert.equal(reasonOf(() => canonicalLedgerMessage('reserve', reserve({ [field]: value }))), 'bad_integer')
    })
  }
}
for (const field of ['usageIn', 'usageOut', 'latencyMs', 'replyChars']) {
  for (const [label, value] of BAD_INTS) {
    test(`settle rejects ${field}: ${label}`, () => {
      assert.equal(reasonOf(() => canonicalLedgerMessage('settle', settle({ [field]: value }))), 'bad_integer')
    })
  }
}

for (const [label, value] of [['string', '1'], ['number', 1], ['null', null]]) {
  test(`settle rejects usageKnown: ${label}`, () => {
    assert.equal(reasonOf(() => canonicalLedgerMessage('settle', settle({ usageKnown: value }))), 'bad_flag')
  })
}
test('settle: usage claimed as unknown must be recorded as zeros', () => {
  assert.equal(reasonOf(() => canonicalLedgerMessage('settle', settle({ usageKnown: false }))), 'inconsistent_usage')
  assert.equal(reasonOf(() => canonicalLedgerMessage('settle', settle({ usageKnown: false, usageIn: 1, usageOut: 0 }))), 'inconsistent_usage')
  canonicalLedgerMessage('settle', settle({ usageKnown: false, usageIn: 0, usageOut: 0 }))
})

for (const outcome of SETTLE_OUTCOMES) {
  test(`settle accepts outcome ${outcome}`, () => {
    canonicalLedgerMessage('settle', settle({ outcome }))
  })
}
for (const outcome of ['expired', 'Success', 'success\n', '', 'ok', null, 5]) {
  test(`settle rejects outcome ${JSON.stringify(outcome)}`, () => {
    assert.equal(reasonOf(() => canonicalLedgerMessage('settle', settle({ outcome }))), 'bad_outcome')
  })
}

for (const [label, value] of [['negative', -1], ['decimal', 1.5], ['NaN', NaN], ['Infinity', Infinity], ['string', '1800000000'], ['null', null], ['unsafe', 2 ** 53]]) {
  test(`rejects a malformed iat: ${label}`, () => {
    assert.equal(reasonOf(() => canonicalLedgerMessage('reserve', reserve({ iat: value }))), 'bad_time')
  })
  test(`rejects a malformed exp: ${label}`, () => {
    assert.equal(reasonOf(() => canonicalLedgerMessage('settle', settle({ exp: value }))), 'bad_time')
  })
}

test('timestamps: exp must be after iat (structure) and the window is checked against the clock when signing', () => {
  assert.equal(reasonOf(() => canonicalLedgerMessage('reserve', reserve({ exp: NOW }))), 'exp_not_after_iat')
  assert.equal(reasonOf(() => canonicalLedgerMessage('reserve', reserve({ exp: NOW - 5 }))), 'exp_not_after_iat')
  assert.equal(reasonOf(() => signReserve({ iat: NOW + 61, exp: NOW + 361 })), 'iat_in_future')
  assert.equal(reasonOf(() => signReserve({ exp: NOW + 601 })), 'lifetime_too_long')
  assert.equal(reasonOf(() => signReserve({}, FIXTURE_SECRET, NOW + 300)), 'expired')
  assert.equal(reasonOf(() => signReserve({}, FIXTURE_SECRET, NOW + 301)), 'expired')
  assert.equal(reasonOf(() => signSettle({ iat: NOW + 61, exp: NOW + 361 })), 'iat_in_future')
  assert.equal(reasonOf(() => signSettle({ exp: NOW + 601 })), 'lifetime_too_long')
})

test('timestamps: the boundary values the probe accepts are accepted', () => {
  signReserve({ iat: NOW + 60, exp: NOW + 60 + LEDGER_TOKEN_MAX_LIFETIME_SECONDS })
  signReserve({ iat: NOW, exp: NOW + LEDGER_TOKEN_MAX_LIFETIME_SECONDS })
  signReserve({ iat: NOW - 10, exp: NOW + 1 })
  assert.equal(ledgerWindowProblem(NOW, NOW + 1, NOW), null)
  assert.equal(ledgerWindowProblem(NOW, NOW + 600, NOW), null)
  assert.equal(ledgerWindowProblem(NOW + 61, NOW + 100, NOW), 'iat_in_future')
  assert.equal(ledgerWindowProblem(NOW, NOW + 601, NOW), 'lifetime_too_long')
  assert.equal(ledgerWindowProblem(NOW, NOW + 10, NOW + 10), 'expired')
})

test('an invalid or missing clock value is rejected, not defaulted silently', () => {
  for (const now of [-1, 1.5, NaN, Infinity, '1800000000', null]) {
    assert.equal(reasonOf(() => signLedgerToken('reserve', RESERVE_BASE, FIXTURE_SECRET, { now })), 'bad_now')
  }
})

test('ledgerTokenWindow issues a valid window and rejects bad lifetimes', () => {
  assert.deepEqual(ledgerTokenWindow({ now: NOW }), { iat: NOW, exp: NOW + 300 })
  assert.deepEqual(ledgerTokenWindow({ now: NOW, lifetimeSeconds: 600 }), { iat: NOW, exp: NOW + 600 })
  const { iat, exp } = ledgerTokenWindow({ now: NOW, lifetimeSeconds: 1 })
  signReserve({ iat, exp })
  for (const lifetimeSeconds of [0, -1, 601, 1.5, NaN, '300']) {
    assert.equal(reasonOf(() => ledgerTokenWindow({ now: NOW, lifetimeSeconds })), 'bad_window')
  }
  assert.equal(reasonOf(() => ledgerTokenWindow({ now: -5 })), 'bad_now')
  const live = ledgerTokenWindow()
  assert.ok(Number.isSafeInteger(live.iat) && live.exp - live.iat === 300)
})

for (const domain of ['commit', 'Reserve', 'reserve ', 'RESERVE', '', 'ombre.ai.ledger.reserve.v1', 'constructor', '__proto__', 'hasOwnProperty', undefined, null, 5, {}]) {
  test(`rejects unsupported domain ${String(domain)}`, () => {
    assert.equal(reasonOf(() => canonicalLedgerMessage(domain, RESERVE_BASE)), 'bad_domain')
    assert.equal(reasonOf(() => signLedgerToken(domain, RESERVE_BASE, FIXTURE_SECRET, { now: NOW })), 'bad_domain')
  })
}

for (const key of Object.keys(RESERVE_BASE)) {
  test(`reserve rejects a missing "${key}"`, () => {
    const fields = { ...RESERVE_BASE }
    delete fields[key]
    assert.equal(reasonOf(() => canonicalLedgerMessage('reserve', fields)), 'missing_field')
  })
}
for (const key of Object.keys(SETTLE_BASE)) {
  test(`settle rejects a missing "${key}"`, () => {
    const fields = { ...SETTLE_BASE }
    delete fields[key]
    assert.equal(reasonOf(() => canonicalLedgerMessage('settle', fields)), 'missing_field')
  })
}
test('rejects extra, inherited-only and non-object field sets', () => {
  assert.equal(reasonOf(() => canonicalLedgerMessage('reserve', { ...RESERVE_BASE, plan: 'paid' })), 'unexpected_field')
  assert.equal(reasonOf(() => canonicalLedgerMessage('reserve', { ...RESERVE_BASE, cost: 1 })), 'unexpected_field')
  assert.equal(reasonOf(() => canonicalLedgerMessage('settle', { ...SETTLE_BASE, budget: 1 })), 'unexpected_field')
  assert.equal(reasonOf(() => canonicalLedgerMessage('reserve', Object.create(RESERVE_BASE))), 'missing_field')
  for (const bad of [null, undefined, 'x', 5, [], [RESERVE_BASE]]) {
    assert.equal(reasonOf(() => canonicalLedgerMessage('reserve', bad)), 'bad_fields')
  }
})

for (const [label, value] of [
  ['undefined', undefined],
  ['null', null],
  ['empty', ''],
  ['31 characters', 'a'.repeat(31)],
  ['257 characters', 'a'.repeat(257)],
  ['contains a space', `${'a'.repeat(40)} ${'b'.repeat(10)}`],
  ['contains a newline', `${'a'.repeat(40)}\n`],
  ['non-ASCII', `${'a'.repeat(40)}é`],
  ['Buffer', Buffer.from('z'.repeat(48))],
  ['number', 123456789012345678901234567890123456],
  ['object', {}],
]) {
  test(`rejects a malformed secret: ${label}`, () => {
    assert.equal(reasonOf(() => signLedgerToken('reserve', RESERVE_BASE, value, { now: NOW })), 'bad_secret')
  })
}
test('accepts a 32 and a 256 character secret', () => {
  signLedgerToken('reserve', RESERVE_BASE, 'a'.repeat(32), { now: NOW })
  signLedgerToken('reserve', RESERVE_BASE, 'a'.repeat(256), { now: NOW })
})

// ---------- secrecy ----------
test('errors never contain field values, the secret or a signature', () => {
  const secretLike = 'SECRETSECRETSECRETSECRETSECRETSECRET extra'
  const canary = 'canary value with spaces'
  const attempts = [
    () => signLedgerToken('reserve', RESERVE_BASE, secretLike, { now: NOW }),
    () => canonicalLedgerMessage('reserve', reserve({ provider: canary })),
    () => canonicalLedgerMessage('reserve', reserve({ model: canary })),
    () => canonicalLedgerMessage('reserve', reserve({ mentorId: canary })),
    () => canonicalLedgerMessage('settle', settle({ outcome: canary })),
    () => canonicalLedgerMessage('reserve', reserve({ userId: canary })),
  ]
  for (const attempt of attempts) {
    try {
      attempt()
      assert.fail('should throw')
    } catch (error) {
      assert.ok(error instanceof LedgerTokenError)
      for (const forbidden of [secretLike, canary, FIXTURE_SECRET]) assert.ok(!String(error.message).includes(forbidden))
      assert.match(error.reason, /^[a-z_]+$/)
      assert.equal(error.message, error.reason)
    }
  }
})

test('the module is pure and server-only by construction: one import (node:crypto), no env, no network, no logging', () => {
  const source = readFileSync(fileURLToPath(new URL('../../api/_lib/ai/ledgerToken.js', import.meta.url)), 'utf8')
  const imports = [...source.matchAll(/^\s*import\s[^;\n]*from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
  assert.deepEqual(imports, ['node:crypto'])
  for (const forbidden of [/\bprocess\b/, /\bfetch\b/, /\bconsole\b/, /\brequire\s*\(/, /\bimport\s*\(/, /\bXMLHttpRequest\b/, /\bWebSocket\b/, /import\.meta/, /VITE_/, /localStorage|sessionStorage/]) {
    assert.ok(!forbidden.test(source), `ledgerToken.js must not match ${forbidden}`)
  }
})
