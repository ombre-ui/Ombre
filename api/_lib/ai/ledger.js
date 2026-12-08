// A5.2a ledger client. Server-only (never imported by src/). It mints ledger tokens, calls the three database RPCs
// (public.ai_reserve, public.ai_settle, public.ai_ledger_selfcheck), maps their statuses to ApiError and caches the
// selfcheck. It holds the HMAC key only in a closure: the key is never returned, logged, put in an error, or sent to
// the database (only signatures are). It has no database or network dependency of its own: the caller passes
// `rpc(name, args) -> Promise<{ data, error, status? }>` (the shape of supabase-js `client.rpc`).
//
// RPC RESULT CONTRACT (what the SQL in the next phase must return; every field is checked here, anything else fails
// closed as 503 ai_unavailable):
//   ai_reserve   jsonb { status, event_id?, lease_expires_at?, retry_after_seconds?, reset_at?, assistant_message_id? }
//                status: reserved | already_generated | in_flight | quota_exceeded | rate_limited | attempts_exceeded
//                        | request_too_large | mentor_locked | budget_blocked | disabled
//   ai_settle    jsonb { settled: true, persisted: boolean, assistant_message_id: uuid|null, message: object|null,
//                        already_settled: boolean }
//   ai_ledger_selfcheck  jsonb { key_ok: boolean, enabled: boolean }
// The user id is never an argument: SQL uses auth.uid(); it is bound inside the signed message.
import { ApiError } from '../errors.js'
import {
  SETTLE_OUTCOMES,
  isLedgerSecret,
  ledgerTokenWindow,
  signLedgerToken,
  signSelfcheckToken,
} from './ledgerToken.js'

export const RESERVE_STATUSES = Object.freeze([
  'reserved',
  'already_generated',
  'in_flight',
  'quota_exceeded',
  'rate_limited',
  'attempts_exceeded',
  'request_too_large',
  'mentor_locked',
  'budget_blocked',
  'disabled',
])

// Readiness reasons are fixed codes for logs. They never carry a value.
export const READINESS_REASONS = Object.freeze(['ready', 'unavailable', 'key_mismatch', 'db_disabled'])

export const MAX_RETRY_AFTER_SECONDS = 31 * 24 * 60 * 60
export const SELFCHECK_POSITIVE_TTL_MS = 60_000
export const SELFCHECK_NEGATIVE_TTL_MS = 10_000

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isUuid = (value) => typeof value === 'string' && UUID_RE.test(value)

// ---------- outcome classification (pure) ----------

const PROVIDER_KIND_OUTCOME = Object.freeze({
  timeout: 'timeout',
  unavailable: 'unavailable',
  rate_limited: 'rate_limited',
  malformed: 'malformed',
  refused: 'refused',
  aborted: 'aborted',
})

// A provider failure -> settle outcome. Phase 'not_sent' (nothing went upstream) is the only 'released_unsent'.
export function outcomeForProviderError(error) {
  if (error && error.phase === 'not_sent') return 'released_unsent'
  const outcome = error ? PROVIDER_KIND_OUTCOME[error.kind] : undefined
  return outcome ?? 'unavailable'
}

// A reply the provider produced but the server refused: a length stop is 'truncated', everything else (blank,
// oversize, invalid text, malformed result) is 'output_invalid'.
export function outcomeForOutputFailure(reason) {
  return reason === 'truncated' ? 'truncated' : 'output_invalid'
}

// An unexpected error: if the provider was never invoked nothing was sent; if it was, treat it as sent.
export function outcomeForUnexpectedError(providerInvoked) {
  return providerInvoked ? 'unavailable' : 'released_unsent'
}

// ---------- reserve-status mapping (pure) ----------

function retryAfterSeconds(value) {
  if (!Number.isSafeInteger(value) || value < 1) return null
  return Math.min(value, MAX_RETRY_AFTER_SECONDS)
}

function retryHeaders(value) {
  const seconds = retryAfterSeconds(value)
  return seconds === null ? undefined : { 'Retry-After': String(seconds) }
}

function resetTime(value) {
  if (typeof value !== 'string') return undefined
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString()
}

const unavailable = () => new ApiError(503, 'ai_unavailable')

// Maps a validated ai_reserve result. 'reserved' and 'already_generated' are returned; every other status throws.
export function mapReserveResult(data) {
  if (!isObject(data) || typeof data.status !== 'string' || !RESERVE_STATUSES.includes(data.status)) throw unavailable()
  const headers = retryHeaders(data.retry_after_seconds)
  const resetAt = resetTime(data.reset_at)
  switch (data.status) {
    case 'reserved': {
      if (!isUuid(data.event_id) || typeof data.lease_expires_at !== 'string' || Number.isNaN(Date.parse(data.lease_expires_at))) {
        throw unavailable()
      }
      return { status: 'reserved', eventId: data.event_id, leaseExpiresAt: new Date(Date.parse(data.lease_expires_at)).toISOString() }
    }
    case 'already_generated':
      return { status: 'already_generated', assistantMessageId: isUuid(data.assistant_message_id) ? data.assistant_message_id : null }
    case 'in_flight':
      throw new ApiError(409, 'generation_in_progress', { headers })
    case 'quota_exceeded':
      throw new ApiError(429, 'quota_exceeded', { headers, resetAt })
    case 'rate_limited':
      throw new ApiError(429, 'rate_limited', { headers })
    case 'attempts_exceeded':
      throw new ApiError(429, 'rate_limited')
    case 'request_too_large':
      throw new ApiError(422, 'request_too_large')
    case 'mentor_locked':
      throw new ApiError(403, 'mentor_locked')
    case 'budget_blocked':
      throw new ApiError(503, 'ai_budget_exhausted', { headers })
    default:
      throw unavailable() // 'disabled'
  }
}

function normalizeSettleResult(data) {
  if (
    !isObject(data) ||
    data.settled !== true ||
    typeof data.persisted !== 'boolean' ||
    (data.assistant_message_id !== null && !isUuid(data.assistant_message_id)) ||
    (data.message !== null && !isObject(data.message)) ||
    typeof data.already_settled !== 'boolean' ||
    (data.persisted && data.assistant_message_id === null)
  ) {
    throw unavailable()
  }
  return {
    settled: true,
    persisted: data.persisted,
    assistantMessageId: data.assistant_message_id,
    message: data.message,
    alreadySettled: data.already_settled,
  }
}

// ---------- RPC plumbing ----------

// A transport failure is one where the call may not have reached the database: a thrown error, no response, status 0
// (supabase-js reports a failed fetch that way) or a 5xx. A database error (bad token, constraint) is not transport.
function isTransportFailure(result) {
  if (!isObject(result)) return true
  if (!result.error) return false
  return result.status === 0 || result.status === undefined || (Number.isInteger(result.status) && result.status >= 500)
}

async function callRpc(rpc, name, args) {
  try {
    const result = await rpc(name, args)
    if (!isObject(result)) return { ok: false, transport: true }
    if (result.error) return { ok: false, transport: isTransportFailure(result) }
    return { ok: true, data: result.data }
  } catch {
    return { ok: false, transport: true } // nothing about the failure is kept
  }
}

// ---------- the ledger ----------

// createLedgerClient binds NO database client. Every call receives the `rpc` of THAT request (the caller's own supabase-js
// `client.rpc`, which carries the caller's JWT), so one long-lived instance can serve many users without ever sending
// one user's call through another user's client. The only shared state is the readiness cache: whether the server's key
// matches Vault and whether the runtime switch is on. That is global, holds no client and no user, and is cached
// shorter when negative.
//
// rpc:  (name, args) => Promise<{ data, error, status? }>
// now:  () => epoch milliseconds (injectable for tests)
export function createLedgerClient({
  secret,
  now = Date.now,
  positiveTtlMs = SELFCHECK_POSITIVE_TTL_MS,
  negativeTtlMs = SELFCHECK_NEGATIVE_TTL_MS,
  lifetimeSeconds,
} = {}) {
  if (!isLedgerSecret(secret)) throw new TypeError('The ledger needs a valid HMAC key.')
  const seconds = () => Math.floor(now() / 1000)
  const windowNow = () => ledgerTokenWindow(lifetimeSeconds === undefined ? { now: seconds() } : { now: seconds(), lifetimeSeconds })
  const needRpc = (rpc) => {
    if (typeof rpc !== 'function') throw new TypeError('An rpc function is required for every ledger call.')
  }

  let cached = null // { at, ready, reason }
  let pending = null

  async function runSelfcheck(rpc, userId) {
    const { iat, exp } = windowNow()
    const sig = signSelfcheckToken({ userId, iat, exp }, secret, { now: iat })
    const result = await callRpc(rpc, 'ai_ledger_selfcheck', { p_iat: iat, p_exp: exp, p_sig: sig })
    if (!result.ok || !isObject(result.data) || typeof result.data.key_ok !== 'boolean' || typeof result.data.enabled !== 'boolean') {
      return { ready: false, reason: 'unavailable' }
    }
    if (!result.data.key_ok) return { ready: false, reason: 'key_mismatch' }
    if (!result.data.enabled) return { ready: false, reason: 'db_disabled' }
    return { ready: true, reason: 'ready' }
  }

  // Database-side readiness: the env key matches the Vault key AND ai_runtime_state.enabled. Never throws (except for a
  // missing rpc, a programming error). Concurrent callers share one call.
  async function checkReadiness(rpc, userId) {
    needRpc(rpc)
    const t = now()
    if (cached !== null) {
      const ttl = cached.ready ? positiveTtlMs : negativeTtlMs
      if (t - cached.at < ttl) return { ready: cached.ready, reason: cached.reason }
    }
    if (pending === null) {
      pending = runSelfcheck(rpc, userId)
        .catch(() => ({ ready: false, reason: 'unavailable' }))
        .then((outcome) => {
          cached = { at: now(), ...outcome }
          return outcome
        })
        .finally(() => {
          pending = null
        })
    }
    const outcome = await pending
    return { ready: outcome.ready, reason: outcome.reason }
  }

  // Throws 503 ai_unavailable unless ready. The error carries only a fixed `reason` code.
  async function requireReady(rpc, userId) {
    const { ready, reason } = await checkReadiness(rpc, userId)
    if (!ready) {
      const error = unavailable()
      error.reason = reason
      throw error
    }
  }

  // Reserve capacity for one generation. Throws ApiError for every status except reserved / already_generated.
  async function reserve(rpc, fields) {
    needRpc(rpc)
    const { iat, exp } = windowNow()
    const signed = {
      userId: fields.userId,
      conversationId: fields.conversationId,
      userMessageId: fields.userMessageId,
      requestId: fields.requestId,
      mentorId: fields.mentorId,
      provider: fields.provider,
      model: fields.model,
      promptChars: fields.promptChars,
      estIn: fields.estIn,
      estOut: fields.estOut,
      iat,
      exp,
    }
    const sig = signLedgerToken('reserve', signed, secret, { now: iat })
    const result = await callRpc(rpc, 'ai_reserve', {
      p_conversation_id: signed.conversationId,
      p_user_message_id: signed.userMessageId,
      p_request_id: signed.requestId,
      p_mentor_id: signed.mentorId,
      p_provider: signed.provider,
      p_model: signed.model,
      p_prompt_chars: signed.promptChars,
      p_est_in: signed.estIn,
      p_est_out: signed.estOut,
      p_iat: iat,
      p_exp: exp,
      p_sig: sig,
    })
    if (!result.ok) throw unavailable() // fail closed: no reservation, so no provider call
    return mapReserveResult(result.data)
  }

  // Settle one reservation exactly once. A transport failure is retried ONCE with the same (idempotent) call; a database
  // error is not retried. `content` (the reply text) is allowed only for outcome 'success'.
  async function settle(rpc, fields) {
    needRpc(rpc)
    const content = fields.content === undefined ? null : fields.content
    if (content !== null && (typeof content !== 'string' || fields.outcome !== 'success')) {
      throw new TypeError('Reply content is allowed only for a success settlement.')
    }
    if (!SETTLE_OUTCOMES.includes(fields.outcome)) throw new TypeError('Unknown settle outcome.')
    const { iat, exp } = windowNow()
    const signed = {
      userId: fields.userId,
      eventId: fields.eventId,
      requestId: fields.requestId,
      outcome: fields.outcome,
      usageIn: fields.usageIn,
      usageOut: fields.usageOut,
      usageKnown: fields.usageKnown,
      latencyMs: fields.latencyMs,
      replyChars: fields.replyChars,
      iat,
      exp,
    }
    const sig = signLedgerToken('settle', signed, secret, { now: iat })
    const args = {
      p_event_id: signed.eventId,
      p_request_id: signed.requestId,
      p_outcome: signed.outcome,
      p_usage_in: signed.usageIn,
      p_usage_out: signed.usageOut,
      p_usage_known: signed.usageKnown,
      p_latency_ms: signed.latencyMs,
      p_reply_chars: signed.replyChars,
      p_iat: iat,
      p_exp: exp,
      p_sig: sig,
      p_content: content,
    }
    let result = await callRpc(rpc, 'ai_settle', args)
    if (!result.ok && result.transport) result = await callRpc(rpc, 'ai_settle', args) // the one retry
    if (!result.ok) throw unavailable()
    return normalizeSettleResult(result.data)
  }

  return Object.freeze({ checkReadiness, requireReady, reserve, settle })
}

// Convenience binder kept for tests and simple callers: ONE fixed rpc for the lifetime of the object. Do not use it for a
// long-lived instance shared across requests; use createLedgerClient and pass each request's own rpc.
export function createLedger({ secret, rpc, ...options } = {}) {
  if (!isLedgerSecret(secret)) throw new TypeError('The ledger needs a valid HMAC key.')
  if (typeof rpc !== 'function') throw new TypeError('The ledger needs an rpc function.')
  const client = createLedgerClient({ secret, ...options })
  return Object.freeze({
    checkReadiness: (userId) => client.checkReadiness(rpc, userId),
    requireReady: (userId) => client.requireReady(rpc, userId),
    reserve: (fields) => client.reserve(rpc, fields),
    settle: (fields) => client.settle(rpc, fields),
  })
}
