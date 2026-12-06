// A5.2a token estimator and charge rules. Server-only (never imported by src/) and pure: text in, integers out.
// No provider, network, database, clock or environment dependency, so it is deterministic and unit-testable.
//
// WHY: the ledger admits a request BEFORE the provider is called, so it needs an input estimate that is not
// known yet, and it must still charge something sensible when the provider later reports no usage. Estimates are
// deliberately conservative (they over-estimate): an over-estimate is released again when the real usage settles,
// an under-estimate would let a request overshoot a quota.
//
// ALL tunable numbers live in ESTIMATOR below and are PROVISIONAL. They are to be calibrated against the real
// tokenizer before activation (no provider call is made here). Weights are integers in milli-tokens per code point
// so the sum is exact integer arithmetic and identical on every machine.
export const INT32_MAX = 2147483647

export const ESTIMATOR = Object.freeze({
  // milli-tokens (1/1000 token) per Unicode code point, by script class
  weights: Object.freeze({
    ascii: 300, // about 3.3 characters per token: more tokens than the usual ~4 characters per token for English
    twoByte: 600, // U+0080..U+07FF: Latin-1/Extended, Greek, Cyrillic, Hebrew, Arabic
    other: 1000, // every other BMP code point: Devanagari and other Indic scripts, CJK, Thai, symbols, ZWJ, ...
    astral: 3000, // above U+FFFF: emoji and rare scripts (a ZWJ emoji sequence is several code points)
  }),
  messageOverheadTokens: 8, // role markers and turn framing, per message
  requestOverheadTokens: 16, // framing around the whole request
  outputMilliTokensPerChar: 1000, // used only when output usage is unknown: one token per reply character
})

function classWeight(codePoint) {
  if (codePoint < 0x80) return ESTIMATOR.weights.ascii
  if (codePoint <= 0x7ff) return ESTIMATOR.weights.twoByte
  if (codePoint > 0xffff) return ESTIMATOR.weights.astral
  return ESTIMATOR.weights.other
}

// Estimated tokens of one string. Empty string -> 0; any non-empty string -> at least 1.
export function estimateTextTokens(text) {
  if (typeof text !== 'string') throw new TypeError('Text must be a string.')
  let milli = 0
  for (const ch of text) milli += classWeight(ch.codePointAt(0))
  return Math.ceil(milli / 1000)
}

// Estimated input tokens of a provider request. Accepts the generate() request shape ({ system, messages }, extra
// keys are ignored). Never zero: the request overhead alone is positive.
export function estimateInputTokens(request) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw new TypeError('The request must be an object.')
  }
  const { system, messages } = request
  if (typeof system !== 'string') throw new TypeError('The request needs a system prompt string.')
  if (!Array.isArray(messages)) throw new TypeError('The request needs a messages array.')
  let total = ESTIMATOR.requestOverheadTokens + estimateTextTokens(system)
  for (const message of messages) {
    if (message === null || typeof message !== 'object' || typeof message.content !== 'string') {
      throw new TypeError('Every message needs string content.')
    }
    total += ESTIMATOR.messageOverheadTokens + estimateTextTokens(message.content)
  }
  return Math.min(total, INT32_MAX)
}

function wholeCount(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${name} must be a non-negative integer.`)
  return value
}

// Output tokens to charge when the provider reported none: one token per reply character (conservative), never more
// than the reserved estimate. Without a reply (zero characters) the whole reserved estimate is used, never zero.
export function estimateOutputTokensFromChars(replyChars, maxOutputTokens) {
  wholeCount(replyChars, 'replyChars')
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1) {
    throw new TypeError('maxOutputTokens must be a positive integer.')
  }
  if (replyChars === 0) return maxOutputTokens
  const estimate = Math.ceil((replyChars * ESTIMATOR.outputMilliTokensPerChar) / 1000)
  return Math.min(estimate, maxOutputTokens)
}

const clamp = (value) => Math.min(Math.max(value, 0), INT32_MAX)

// What a settled generation is charged against quota and budget. Mirrors the rules ai_settle applies in SQL (the
// database is authoritative; this helper is the readable specification and the test oracle).
//
//   1. KNOWN usage is charged exactly as reported ('actual'), with one exception: usage reported as zero input AND zero
//      output for a request that was sent is not believable and is treated as unknown (rule 2).
//   2. UNKNOWN usage is never charged as zero. It is charged the reserved estimate ('estimated'): the input estimate,
//      and for output the reserved estimate, bounded by the reply length when a reply exists.
//   3. The ONLY zero charge ('none') is outcome 'released_unsent' (nothing was sent upstream) reported with unknown
//      usage. Known usage is always charged, even on a release, so real usage is never lost.
//
// Input: { outcome, usageKnown, usageIn, usageOut, estIn, estOut, replyChars }. Returns
// { chargedIn, chargedOut, basis: 'actual' | 'estimated' | 'none' }.
export function chargeUsage(settlement) {
  if (settlement === null || typeof settlement !== 'object') throw new TypeError('The settlement must be an object.')
  const { outcome, usageKnown } = settlement
  if (typeof outcome !== 'string' || outcome === '') throw new TypeError('outcome must be a string.')
  if (typeof usageKnown !== 'boolean') throw new TypeError('usageKnown must be a boolean.')
  const usageIn = wholeCount(settlement.usageIn, 'usageIn')
  const usageOut = wholeCount(settlement.usageOut, 'usageOut')
  const estIn = wholeCount(settlement.estIn, 'estIn')
  const estOut = wholeCount(settlement.estOut, 'estOut')
  const replyChars = wholeCount(settlement.replyChars, 'replyChars')

  const released = outcome === 'released_unsent'
  const believable = usageKnown && (usageIn > 0 || usageOut > 0)
  if (believable) return { chargedIn: clamp(usageIn), chargedOut: clamp(usageOut), basis: 'actual' }
  if (released) return { chargedIn: 0, chargedOut: 0, basis: 'none' }

  const outputBound = estOut > 0 ? estOut : 1
  const chargedOut = outcome === 'success' ? estimateOutputTokensFromChars(replyChars, outputBound) : estOut
  return { chargedIn: clamp(estIn), chargedOut: clamp(chargedOut), basis: 'estimated' }
}
