import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  ESTIMATOR,
  INT32_MAX,
  chargeUsage,
  estimateInputTokens,
  estimateOutputTokensFromChars,
  estimateTextTokens,
} from '../../api/_lib/ai/estimate.js'
import { SETTLE_OUTCOMES } from '../../api/_lib/ai/ledgerToken.js'

const DEVANAGARI = 'नमस्ते दुनिया' // 13 code points
const EMOJI = '😀' // 1 astral code point
const request = (system, ...contents) => ({
  system,
  messages: contents.map((content, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content })),
})

// ---------- text ----------
test('empty text is zero, any non-empty text is at least one token', () => {
  assert.equal(estimateTextTokens(''), 0)
  for (const text of ['a', ' ', '\n', 'é', 'न', EMOJI, '\u200d']) assert.ok(estimateTextTokens(text) >= 1, JSON.stringify(text))
})

test('ASCII: 300 milli-tokens per character, rounded up (conservative against ~4 chars per token)', () => {
  assert.equal(estimateTextTokens('a'.repeat(1000)), 300)
  assert.equal(estimateTextTokens('a'.repeat(1001)), 301)
  assert.ok(estimateTextTokens('a'.repeat(4000)) > 4000 / 4, 'over-estimates English')
})

test('Devanagari: one token per code point (conservative for Indic scripts)', () => {
  assert.equal([...DEVANAGARI].length, 13)
  assert.equal(estimateTextTokens(DEVANAGARI), 13)
  assert.equal(estimateTextTokens('न'.repeat(500)), 500)
})

test('two-byte scripts (Latin-1, Cyrillic) sit between ASCII and the 1.0 class', () => {
  assert.equal(estimateTextTokens('é'.repeat(1000)), 600)
  assert.equal(estimateTextTokens('д'.repeat(1000)), 600)
})

test('emoji: astral code points cost 3 tokens each, ZWJ sequences cost every code point', () => {
  assert.equal(estimateTextTokens(EMOJI), 3)
  assert.equal(estimateTextTokens(EMOJI.repeat(10)), 30)
  const family = '👨‍👩‍👧' // 3 astral + 2 ZWJ
  assert.equal([...family].length, 5)
  assert.equal(estimateTextTokens(family), 3 * 3 + 2)
})

test('mixed scripts are the exact integer sum of the parts (rounded up once)', () => {
  const text = `Hello ${DEVANAGARI} ${EMOJI} é`
  let milli = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0)
    milli += cp < 0x80 ? 300 : cp <= 0x7ff ? 600 : cp > 0xffff ? 3000 : 1000
  }
  assert.equal(estimateTextTokens(text), Math.ceil(milli / 1000))
})

test('lone surrogates and control characters are counted, never skipped or thrown on', () => {
  assert.equal(estimateTextTokens('\ud800'), 1)
  assert.equal(estimateTextTokens('\u0000'), 1)
  assert.equal(estimateTextTokens('\t\r\n'), 1)
})

test('monotonic: appending any character never lowers the estimate', () => {
  const samples = ['a', 'é', 'न', EMOJI, ' ', '\u200d', '中']
  let text = ''
  let previous = 0
  for (let i = 0; i < 200; i += 1) {
    text += samples[i % samples.length]
    const current = estimateTextTokens(text)
    assert.ok(current >= previous)
    previous = current
  }
})

test('deterministic', () => {
  const text = `${DEVANAGARI} ${EMOJI} mixed`
  assert.equal(estimateTextTokens(text), estimateTextTokens(text))
  assert.equal(estimateInputTokens(request('s', 'u')), estimateInputTokens(request('s', 'u')))
})

test('non-string text is a TypeError', () => {
  for (const bad of [null, undefined, 5, {}, []]) assert.throws(() => estimateTextTokens(bad), TypeError)
})

// ---------- request ----------
test('request estimate = request overhead + system + per-message overhead + content, never zero', () => {
  const expected =
    ESTIMATOR.requestOverheadTokens +
    estimateTextTokens('system text') +
    2 * ESTIMATOR.messageOverheadTokens +
    estimateTextTokens('hello') +
    estimateTextTokens('world')
  assert.equal(estimateInputTokens(request('system text', 'hello', 'world')), expected)
  assert.ok(estimateInputTokens({ system: '', messages: [] }) >= ESTIMATOR.requestOverheadTokens)
})

test('extra provider-request keys are ignored (the estimator accepts the generate() request)', () => {
  const full = { ...request('s', 'u'), model: 'm', maxOutputTokens: 1400, signal: new AbortController().signal }
  assert.equal(estimateInputTokens(full), estimateInputTokens(request('s', 'u')))
})

test('more history never lowers the request estimate', () => {
  assert.ok(estimateInputTokens(request('s', 'a', 'b', 'c')) > estimateInputTokens(request('s', 'a', 'b')))
})

test('60,000-character boundary: the estimate is finite, over the plain chars/4 figure, and is a whole number', () => {
  const english = request('', 'a'.repeat(60000))
  const indic = request('', 'न'.repeat(60000))
  const emoji = request('', EMOJI.repeat(30000)) // 60,000 UTF-16 units
  assert.equal(estimateInputTokens(english), ESTIMATOR.requestOverheadTokens + ESTIMATOR.messageOverheadTokens + 18000)
  assert.equal(estimateInputTokens(indic), ESTIMATOR.requestOverheadTokens + ESTIMATOR.messageOverheadTokens + 60000)
  assert.equal(estimateInputTokens(emoji), ESTIMATOR.requestOverheadTokens + ESTIMATOR.messageOverheadTokens + 90000)
  for (const r of [english, indic, emoji]) assert.ok(Number.isSafeInteger(estimateInputTokens(r)) && estimateInputTokens(r) <= INT32_MAX)
  assert.ok(estimateInputTokens(english) > 60000 / 4)
})

test('malformed requests are TypeErrors, never silently estimated as zero', () => {
  for (const bad of [null, undefined, 'x', [], {}, { system: 's' }, { messages: [] }, { system: 5, messages: [] }, { system: 's', messages: 'x' }, { system: 's', messages: [null] }, { system: 's', messages: [{ content: 5 }] }]) {
    assert.throws(() => estimateInputTokens(bad), TypeError)
  }
})

// ---------- output ----------
test('output estimate from reply length: one token per character, bounded by the reserved estimate', () => {
  assert.equal(estimateOutputTokensFromChars(100, 1400), 100)
  assert.equal(estimateOutputTokensFromChars(1400, 1400), 1400)
  assert.equal(estimateOutputTokensFromChars(8000, 1400), 1400)
  assert.equal(estimateOutputTokensFromChars(1, 1400), 1)
})

test('output estimate is never zero: no reply means the whole reserved estimate', () => {
  assert.equal(estimateOutputTokensFromChars(0, 1400), 1400)
})

test('output estimate rejects bad inputs', () => {
  for (const [chars, max] of [[-1, 10], [1.5, 10], ['1', 10], [1, 0], [1, -1], [1, 1.5], [1, '10']]) {
    assert.throws(() => estimateOutputTokensFromChars(chars, max), TypeError)
  }
})

// ---------- charge rules ----------
const base = { outcome: 'success', usageKnown: true, usageIn: 4100, usageOut: 812, estIn: 5000, estOut: 1400, replyChars: 3100 }
const charge = (over = {}) => chargeUsage({ ...base, ...over })

test('known usage is charged exactly as reported (actual), even above the estimate', () => {
  assert.deepEqual(charge(), { chargedIn: 4100, chargedOut: 812, basis: 'actual' })
  assert.deepEqual(charge({ usageIn: 9000, usageOut: 1500 }), { chargedIn: 9000, chargedOut: 1500, basis: 'actual' })
})

test('known usage with only one component positive is believable (a blocked prompt can have no output)', () => {
  assert.deepEqual(charge({ outcome: 'refused', usageIn: 700, usageOut: 0 }), { chargedIn: 700, chargedOut: 0, basis: 'actual' })
})

test('unknown usage is never zero: the reserved estimate is charged', () => {
  for (const outcome of SETTLE_OUTCOMES.filter((o) => o !== 'released_unsent' && o !== 'success')) {
    const result = charge({ outcome, usageKnown: false, usageIn: 0, usageOut: 0 })
    assert.deepEqual(result, { chargedIn: 5000, chargedOut: 1400, basis: 'estimated' }, outcome)
  }
})

test('unknown usage on success: input estimate, output bounded by the reply length and the reserved estimate', () => {
  assert.deepEqual(charge({ usageKnown: false, usageIn: 0, usageOut: 0, replyChars: 600 }), { chargedIn: 5000, chargedOut: 600, basis: 'estimated' })
  assert.deepEqual(charge({ usageKnown: false, usageIn: 0, usageOut: 0, replyChars: 5000 }), { chargedIn: 5000, chargedOut: 1400, basis: 'estimated' })
  assert.deepEqual(charge({ usageKnown: false, usageIn: 0, usageOut: 0, replyChars: 0 }), { chargedIn: 5000, chargedOut: 1400, basis: 'estimated' })
})

test('known usage of zero input AND zero output on a sent request is not believed: it is charged as unknown', () => {
  assert.deepEqual(charge({ usageKnown: true, usageIn: 0, usageOut: 0, outcome: 'timeout' }), { chargedIn: 5000, chargedOut: 1400, basis: 'estimated' })
  assert.deepEqual(charge({ usageKnown: true, usageIn: 0, usageOut: 0 }).basis, 'estimated')
})

test('the only zero charge is released_unsent with unknown usage', () => {
  assert.deepEqual(charge({ outcome: 'released_unsent', usageKnown: false, usageIn: 0, usageOut: 0, replyChars: 0 }), { chargedIn: 0, chargedOut: 0, basis: 'none' })
  for (const outcome of SETTLE_OUTCOMES.filter((o) => o !== 'released_unsent')) {
    const result = charge({ outcome, usageKnown: false, usageIn: 0, usageOut: 0 })
    assert.ok(result.chargedIn > 0 && result.chargedOut > 0, `${outcome} must not be free`)
  }
})

test('known usage is never lost, even on a release', () => {
  assert.deepEqual(charge({ outcome: 'released_unsent', usageKnown: true, usageIn: 300, usageOut: 0 }), { chargedIn: 300, chargedOut: 0, basis: 'actual' })
})

test('every settle outcome x known/unknown usage yields integers within int4', () => {
  for (const outcome of SETTLE_OUTCOMES) {
    for (const usageKnown of [true, false]) {
      const known = usageKnown ? { usageIn: 100, usageOut: 50 } : { usageIn: 0, usageOut: 0 }
      const { chargedIn, chargedOut, basis } = charge({ outcome, usageKnown, ...known })
      assert.ok(Number.isSafeInteger(chargedIn) && chargedIn >= 0 && chargedIn <= INT32_MAX)
      assert.ok(Number.isSafeInteger(chargedOut) && chargedOut >= 0 && chargedOut <= INT32_MAX)
      assert.ok(['actual', 'estimated', 'none'].includes(basis))
    }
  }
})

test('huge reported usage is clamped to int4, not rejected or wrapped', () => {
  assert.deepEqual(charge({ usageIn: 2 ** 40, usageOut: 2 ** 41 }), { chargedIn: INT32_MAX, chargedOut: INT32_MAX, basis: 'actual' })
})

test('charge rules reject malformed settlements', () => {
  for (const over of [{ outcome: '' }, { outcome: 5 }, { usageKnown: 'yes' }, { usageIn: -1 }, { usageOut: 1.5 }, { estIn: -1 }, { estOut: 'x' }, { replyChars: -1 }]) {
    assert.throws(() => charge(over), TypeError)
  }
  assert.throws(() => chargeUsage(null), TypeError)
})

// ---------- constants and purity ----------
test('estimator constants are isolated, frozen and deliberately conservative', () => {
  assert.ok(Object.isFrozen(ESTIMATOR) && Object.isFrozen(ESTIMATOR.weights))
  assert.ok(ESTIMATOR.weights.ascii > 250, 'more than 4 chars per token')
  assert.ok(ESTIMATOR.weights.ascii <= ESTIMATOR.weights.twoByte && ESTIMATOR.weights.twoByte <= ESTIMATOR.weights.other && ESTIMATOR.weights.other <= ESTIMATOR.weights.astral)
  for (const value of Object.values(ESTIMATOR.weights)) assert.ok(Number.isInteger(value) && value > 0)
})

test('estimate.js is pure: no imports, no environment, network, clock, database or logging', () => {
  const source = readFileSync(fileURLToPath(new URL('../../api/_lib/ai/estimate.js', import.meta.url)), 'utf8')
  assert.deepEqual([...source.matchAll(/^\s*import\s[^;\n]*from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]), [])
  for (const forbidden of [/\bprocess\b/, /\bfetch\b/, /\bconsole\b/, /\bDate\b/, /Math\.random/, /\brequire\s*\(/, /\bimport\s*\(/, /supabase/i, /VITE_/]) {
    assert.ok(!forbidden.test(source), `estimate.js must not match ${forbidden}`)
  }
})
