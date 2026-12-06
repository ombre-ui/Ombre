// A5.2 ledger tokens. Server-only (never imported by src/) and pure: fields + secret in, a signature out.
// It reads no environment, makes no network call, logs nothing and holds no key: the caller supplies the secret.
//
// WHY: the database ledger functions (a later step) are callable by any signed-in user through PostgREST, so the
// caller's JWT proves nothing about *what* is being recorded. A ledger call is honoured only when it carries an
// HMAC that only the BFF can compute (the key lives in the server environment and, for verification, in Vault).
// The token never carries plan, limits, pricing or budget: those stay database-authoritative.
//
// FORMAT (reuses the A5.0 probe, supabase/a5-probe.sql, a5_probe_private.canonical / mac):
//   - the signed message is a fixed-order list of fields joined by a single "\n" (LF), no trailing newline;
//   - the first field is a domain string, so a reserve signature can never verify as a settle one (and neither
//     can verify as an A5.0 probe commit/settle signature: the domains differ on purpose);
//   - UUIDs are lowercase canonical text (what uuid::text yields), integers are plain decimal text, a flag is
//     "1"/"0", an absent mentor is the empty string (mentor ids are never empty, so this is unambiguous);
//   - the message is encoded as UTF-8 and signed with HMAC-SHA256; the signature is 64 lowercase hex characters
//     (encode(hmac(...), 'hex')), passed to SQL as its own argument, exactly like the probe's p_sig;
//   - the HMAC key bytes are the UTF-8 bytes of the key *text* (the probe's get_key() is convert_to(text, 'UTF8')).
//
// RESERVE message (13 fields, in this order):
//   1 domain 'ombre.ai.ledger.reserve.v1'   2 user id   3 conversation id   4 user message id   5 request id
//   6 mentor id ('' = General AI)   7 provider   8 model   9 prompt chars   10 estimated input tokens
//   11 estimated output tokens   12 iat   13 exp
// SETTLE message (12 fields, in this order):
//   1 domain 'ombre.ai.ledger.settle.v1'    2 user id   3 event id   4 request id   5 outcome   6 usage input
//   7 usage output   8 usage known ('1'/'0')   9 latency ms   10 reply chars   11 iat   12 exp
// The user id is bound too: in SQL it is auth.uid(), so a token minted for one user is useless for another.
//
// SQL equivalent (what the future verifier must build; concat_ws skips NULLs, so coalesce the mentor):
//   concat_ws(E'\n', 'ombre.ai.ledger.reserve.v1', uid::text, conv::text, msg::text, req::text, coalesce(mentor,''),
//             provider, model, prompt_chars::text, est_in::text, est_out::text, iat::text, exp::text)
//   encode(extensions.hmac(convert_to(canonical, 'UTF8'), convert_to(vault_key_text, 'UTF8'), 'sha256'), 'hex')
import { createHmac } from 'node:crypto'

export const LEDGER_DOMAINS = Object.freeze({
  reserve: 'ombre.ai.ledger.reserve.v1',
  settle: 'ombre.ai.ledger.settle.v1',
})

// Same window rules as the probe's check_window(): iat may be at most 60s ahead of the clock, the lifetime is at
// most 600s, exp must be after iat and not already past.
export const LEDGER_TOKEN_MAX_FUTURE_SKEW_SECONDS = 60
export const LEDGER_TOKEN_MAX_LIFETIME_SECONDS = 600
export const LEDGER_TOKEN_DEFAULT_LIFETIME_SECONDS = 300

// What the BFF may claim when settling. 'expired' is deliberately absent: only the database sets it.
export const SETTLE_OUTCOMES = Object.freeze([
  'success',
  'truncated',
  'malformed',
  'refused',
  'timeout',
  'unavailable',
  'rate_limited',
  'aborted',
  'output_invalid',
  'released_unsent',
])

const INT32_MAX = 2147483647 // the SQL parameters are integer (int4)

// Reasons are fixed codes. An error never contains a field value, a secret or a signature.
export class LedgerTokenError extends Error {
  constructor(reason) {
    super(reason)
    this.name = 'LedgerTokenError'
    this.reason = reason
  }
}

const fail = (reason) => {
  throw new LedgerTokenError(reason)
}

// Exact field order of each message (after the domain). kind selects the validator/encoder.
const LAYOUTS = Object.freeze({
  reserve: Object.freeze([
    ['userId', 'uuid'],
    ['conversationId', 'uuid'],
    ['userMessageId', 'uuid'],
    ['requestId', 'uuid'],
    ['mentorId', 'mentor'],
    ['provider', 'provider'],
    ['model', 'model'],
    ['promptChars', 'int'],
    ['estIn', 'int'],
    ['estOut', 'int'],
    ['iat', 'time'],
    ['exp', 'time'],
  ]),
  settle: Object.freeze([
    ['userId', 'uuid'],
    ['eventId', 'uuid'],
    ['requestId', 'uuid'],
    ['outcome', 'outcome'],
    ['usageIn', 'int'],
    ['usageOut', 'int'],
    ['usageKnown', 'flag'],
    ['latencyMs', 'int'],
    ['replyChars', 'int'],
    ['iat', 'time'],
    ['exp', 'time'],
  ]),
})

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
// conversations_mentor_id_check (A4 migration 2): a lowercase slug of at most 64 characters.
const MENTOR_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/
// The probe's provider and model charsets (a5_probe_private.fields_error); one optional leading '@' on a model.
const PROVIDER_RE = /^[A-Za-z0-9._:/-]{1,64}$/
const MODEL_RE = /^@?[A-Za-z0-9._:/-]{1,128}$/
// Printable ASCII without spaces: the Vault key is hex text. The key bytes are the UTF-8 bytes of this text.
const SECRET_RE = /^[\x21-\x7e]{32,256}$/

function isText(value, re, max) {
  return typeof value === 'string' && value.length <= max && re.test(value)
}

function encodeField(kind, value) {
  switch (kind) {
    case 'uuid':
      if (!isText(value, UUID_RE, 36)) fail('bad_uuid')
      return value
    case 'mentor':
      if (value === null) return '' // General AI. undefined or '' is a mistake, not General AI.
      if (!isText(value, MENTOR_RE, 64)) fail('bad_mentor')
      return value
    case 'provider':
      if (!isText(value, PROVIDER_RE, 64)) fail('bad_provider')
      return value
    case 'model':
      if (!isText(value, MODEL_RE, 129)) fail('bad_model')
      return value
    case 'outcome':
      if (typeof value !== 'string' || !SETTLE_OUTCOMES.includes(value)) fail('bad_outcome')
      return value
    case 'int':
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || Object.is(value, -0) || value < 0 || value > INT32_MAX) {
        fail('bad_integer')
      }
      return String(value)
    case 'time':
      // iat/exp are epoch seconds: non-negative safe integers (also rules out overflow in the window arithmetic).
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || Object.is(value, -0) || value < 0) fail('bad_time')
      return String(value)
    case 'flag':
      if (typeof value !== 'boolean') fail('bad_flag')
      return value ? '1' : '0'
    default:
      throw new TypeError('Unknown field kind.')
  }
}

function layoutFor(domain) {
  if (typeof domain !== 'string' || !Object.hasOwn(LAYOUTS, domain)) fail('bad_domain')
  return LAYOUTS[domain]
}

// Exactly the layout's keys: nothing missing, nothing extra, nothing inherited.
function assertShape(layout, fields) {
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) fail('bad_fields')
  const allowed = new Set(layout.map(([name]) => name))
  for (const key of Object.keys(fields)) {
    if (!allowed.has(key)) fail('unexpected_field')
  }
  for (const name of allowed) {
    if (!Object.hasOwn(fields, name) || fields[name] === undefined) fail('missing_field')
  }
}

// The window rules of the probe's check_window(), same order and same reason names.
export function ledgerWindowProblem(iat, exp, now) {
  if (iat > now + LEDGER_TOKEN_MAX_FUTURE_SKEW_SECONDS) return 'iat_in_future'
  if (exp <= iat) return 'exp_not_after_iat'
  if (exp - iat > LEDGER_TOKEN_MAX_LIFETIME_SECONDS) return 'lifetime_too_long'
  if (exp <= now) return 'expired'
  return null
}

function currentSeconds() {
  return Math.floor(Date.now() / 1000)
}

function assertNow(now) {
  if (!Number.isSafeInteger(now) || now < 0) fail('bad_now')
  return now
}

// The canonical signed message for a domain ('reserve' | 'settle'). Validates every field and the structure of
// iat/exp (exp after iat) but not the clock: like the probe's canonical(), it is deterministic and needs no "now".
export function canonicalLedgerMessage(domain, fields) {
  const layout = layoutFor(domain)
  assertShape(layout, fields)
  const parts = [LEDGER_DOMAINS[domain]]
  for (const [name, kind] of layout) parts.push(encodeField(kind, fields[name]))
  if (domain === 'settle' && fields.usageKnown === false && (fields.usageIn !== 0 || fields.usageOut !== 0)) {
    fail('inconsistent_usage') // unknown usage is recorded as zeros, so a token cannot claim figures it calls unknown
  }
  if (fields.exp <= fields.iat) fail('exp_not_after_iat')
  return parts.join('\n')
}

// A validated issued-at / expiry pair for a token minted now.
export function ledgerTokenWindow({ now = currentSeconds(), lifetimeSeconds = LEDGER_TOKEN_DEFAULT_LIFETIME_SECONDS } = {}) {
  assertNow(now)
  if (!Number.isSafeInteger(lifetimeSeconds) || lifetimeSeconds < 1 || lifetimeSeconds > LEDGER_TOKEN_MAX_LIFETIME_SECONDS) {
    fail('bad_window')
  }
  return { iat: now, exp: now + lifetimeSeconds }
}

// HMAC-SHA256 as lowercase hex over raw bytes. Exported so the RFC 4231 vectors exercise the code that signs.
export function hmacSha256Hex(keyBytes, messageBytes) {
  if (!(keyBytes instanceof Uint8Array) || !(messageBytes instanceof Uint8Array)) throw new TypeError('Bytes are required.')
  return createHmac('sha256', keyBytes).update(messageBytes).digest('hex')
}

// Signs the canonical message of `domain` with `secret` (a text key, see SECRET_RE). Returns the 64-character
// lowercase hex signature. `now` (epoch seconds) is injectable for tests; the token window must be valid at `now`.
export function signLedgerToken(domain, fields, secret, { now = currentSeconds() } = {}) {
  const canonical = canonicalLedgerMessage(domain, fields)
  assertNow(now)
  const problem = ledgerWindowProblem(fields.iat, fields.exp, now)
  if (problem !== null) fail(problem)
  if (typeof secret !== 'string' || !SECRET_RE.test(secret)) fail('bad_secret')
  return hmacSha256Hex(Buffer.from(secret, 'utf8'), Buffer.from(canonical, 'utf8'))
}

// ---- A5.2a: selfcheck token and secret validation ---------------------------------------------------------------
// The selfcheck proves that the BFF's key text equals the Vault key without writing a ledger row. It has its own
// domain, so a selfcheck signature can never verify as a reserve or settle one (and neither can verify as a
// selfcheck one). It is deliberately NOT part of LEDGER_DOMAINS / LAYOUTS: the reserve and settle layouts and the
// set of ledger domains are frozen by the A5.2 Step 2 tests.
// SELFCHECK message (4 fields, LF-joined like the others):
//   1 domain 'ombre.ai.ledger.selfcheck.v1'   2 user id   3 iat   4 exp
// SQL equivalent: concat_ws(E'\n', 'ombre.ai.ledger.selfcheck.v1', uid::text, iat::text, exp::text)
export const LEDGER_SELFCHECK_DOMAIN = 'ombre.ai.ledger.selfcheck.v1'

// True when `secret` has the shape the signer accepts. It never reveals why it is false.
export function isLedgerSecret(secret) {
  return typeof secret === 'string' && SECRET_RE.test(secret)
}

export function canonicalSelfcheckMessage(fields) {
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) fail('bad_fields')
  const names = ['userId', 'iat', 'exp']
  for (const key of Object.keys(fields)) {
    if (!names.includes(key)) fail('unexpected_field')
  }
  for (const name of names) {
    if (!Object.hasOwn(fields, name) || fields[name] === undefined) fail('missing_field')
  }
  const parts = [
    LEDGER_SELFCHECK_DOMAIN,
    encodeField('uuid', fields.userId),
    encodeField('time', fields.iat),
    encodeField('time', fields.exp),
  ]
  if (fields.exp <= fields.iat) fail('exp_not_after_iat')
  return parts.join('\n')
}

// Same order of checks as signLedgerToken: fields, clock value, window, then the secret.
export function signSelfcheckToken(fields, secret, { now = currentSeconds() } = {}) {
  const canonical = canonicalSelfcheckMessage(fields)
  assertNow(now)
  const problem = ledgerWindowProblem(fields.iat, fields.exp, now)
  if (problem !== null) fail(problem)
  if (!isLedgerSecret(secret)) fail('bad_secret')
  return hmacSha256Hex(Buffer.from(secret, 'utf8'), Buffer.from(canonical, 'utf8'))
}
