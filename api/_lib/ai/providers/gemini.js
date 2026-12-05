// Gemini provider adapter (Google Generative Language API, generateContent, complete responses, no streaming).
// Server-only: never imported by src/. It reads no environment: the credential is handed in by the runtime.
//
// Request mapping:
//   system           -> systemInstruction { parts: [{ text }] }
//   messages         -> contents [{ role: 'user' | 'model', parts: [{ text }] }]   (assistant -> model)
//   maxOutputTokens  -> generationConfig.maxOutputTokens   (for thinking models this budget also covers thinking tokens)
//   model            -> the URL path models/{model}:generateContent (a leading "models/" in the id is accepted)
//   signal           -> the fetch signal, by identity
//   credential       -> the x-goog-api-key header only (never the URL, never a log, never an error)
//
// Response mapping (first candidate only):
//   text             -> its text parts joined, thought parts excluded
//   finishReason     -> STOP = 'stop'; MAX_TOKENS = 'length'; anything else = 'other'
//   usage            -> { in: promptTokenCount, out: candidatesTokenCount + thoughtsTokenCount } or null
//   blocked          -> promptFeedback.blockReason, or a candidate finishReason of SAFETY / RECITATION / BLOCKLIST /
//                       PROHIBITED_CONTENT / SPII / IMAGE_* : AiProviderError 'refused'
//
// Failures are AiProviderError with a fixed kind and phase; no upstream body, message or cause is ever kept.
import { AiProviderError, assertGenerateRequest } from '../provider.js'

export const GEMINI_PROVIDER_ID = 'gemini'
export const GEMINI_API_ORIGIN = 'https://generativelanguage.googleapis.com'
const GEMINI_API_VERSION = 'v1beta'

const MODEL_RE = /^(?:models\/)?([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/
export const GEMINI_KEY_RE = /^[\x21-\x7E]{16,512}$/
const MAX_RESPONSE_CHARS = 2000000
const BLOCKED_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
])

export function isValidGeminiModelId(model) {
  return typeof model === 'string' && MODEL_RE.test(model)
}

const fail = (kind, phase, extra = {}) => new AiProviderError(kind, { phase, ...extra })

// A deadline (AbortSignal.timeout) is a timeout; any other abort is an abort.
function abortError(signal, phase) {
  return fail(signal.reason && signal.reason.name === 'TimeoutError' ? 'timeout' : 'aborted', phase)
}

function tokenCount(value) {
  if (value === undefined) return 0 // the API omits a zero count
  return Number.isInteger(value) && value >= 0 ? value : null
}

// usage: null whenever the metadata is missing or not trustworthy. With outputRequired (a usable answer) a missing
// candidatesTokenCount also means null, because a non-empty answer cannot have produced zero tokens.
function extractUsage(meta, outputRequired) {
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) return null
  const input = meta.promptTokenCount
  if (!Number.isInteger(input) || input < 0) return null
  if (outputRequired && meta.candidatesTokenCount === undefined) return null
  const candidates = tokenCount(meta.candidatesTokenCount)
  const thoughts = tokenCount(meta.thoughtsTokenCount)
  if (candidates === null || thoughts === null) return null
  return { in: input, out: candidates + thoughts }
}

function interpret(payload, model) {
  const unusable = (kind, usage) => fail(kind, 'ok_unusable', usage ? { usage } : {})
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw unusable('malformed')
  const metaUsage = extractUsage(payload.usageMetadata, false)

  const { candidates } = payload
  if (candidates === undefined || (Array.isArray(candidates) && candidates.length === 0)) {
    const feedback = payload.promptFeedback
    if (feedback !== null && typeof feedback === 'object' && typeof feedback.blockReason === 'string' && feedback.blockReason !== '') {
      throw unusable('refused', metaUsage) // the prompt itself was blocked
    }
    throw unusable('malformed', metaUsage)
  }
  if (!Array.isArray(candidates)) throw unusable('malformed')
  const candidate = candidates[0]
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) throw unusable('malformed', metaUsage)

  const reason = typeof candidate.finishReason === 'string' ? candidate.finishReason : undefined
  if (reason !== undefined && BLOCKED_FINISH_REASONS.has(reason)) throw unusable('refused', metaUsage)

  let text = ''
  const content = candidate.content
  if (content !== undefined && content !== null) {
    if (typeof content !== 'object' || Array.isArray(content)) throw unusable('malformed', metaUsage)
    const { parts } = content
    if (parts !== undefined) {
      if (!Array.isArray(parts)) throw unusable('malformed', metaUsage)
      for (const part of parts) {
        if (part === null || typeof part !== 'object' || Array.isArray(part)) throw unusable('malformed', metaUsage)
        if (part.thought === true) continue // thinking summaries are not part of the reply
        if (typeof part.text === 'string') text += part.text
      }
    }
  }
  if (text.trim() === '') throw unusable('malformed', metaUsage) // empty output is never returned as an answer

  return {
    text,
    finishReason: reason === 'STOP' ? 'stop' : reason === 'MAX_TOKENS' ? 'length' : 'other',
    usage: extractUsage(payload.usageMetadata, true),
    provider: GEMINI_PROVIDER_ID,
    model,
  }
}

// apiKey: the Gemini credential (server environment only). fetchImpl: injectable for tests; defaults to global fetch.
export function createGeminiProvider({ apiKey, fetchImpl = globalThis.fetch } = {}) {
  if (typeof apiKey !== 'string' || !GEMINI_KEY_RE.test(apiKey)) throw new TypeError('The Gemini provider needs a valid API key.')
  if (typeof fetchImpl !== 'function') throw new TypeError('The Gemini provider needs a fetch function.')

  async function generate(request) {
    assertGenerateRequest(request)
    const modelMatch = MODEL_RE.exec(request.model)
    if (!modelMatch) throw new TypeError('The model is not a valid Gemini model id.') // before any network activity
    const { signal } = request
    if (signal.aborted) throw abortError(signal, 'not_sent')

    const url = `${GEMINI_API_ORIGIN}/${GEMINI_API_VERSION}/models/${modelMatch[1]}:generateContent`
    const body = JSON.stringify({
      systemInstruction: { parts: [{ text: request.system }] },
      contents: request.messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
      generationConfig: { maxOutputTokens: request.maxOutputTokens },
    })

    let response
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
        body,
        signal,
        redirect: 'error',
      })
    } catch {
      throw signal.aborted ? abortError(signal, 'sent_no_response') : fail('unavailable', 'sent_no_response')
    }
    if (response === null || typeof response !== 'object' || !Number.isInteger(response.status)) {
      throw fail('unavailable', 'sent_no_response')
    }

    if (response.status < 200 || response.status > 299) {
      try {
        void Promise.resolve(response.body && response.body.cancel && response.body.cancel()).catch(() => {}) // never read the body
      } catch {
        // ignore
      }
      throw fail(response.status === 429 ? 'rate_limited' : 'unavailable', 'http_error', { status: response.status })
    }

    let raw
    try {
      raw = await response.text()
    } catch {
      throw signal.aborted ? abortError(signal, 'sent_no_response') : fail('unavailable', 'sent_no_response')
    }
    if (typeof raw !== 'string' || raw.length > MAX_RESPONSE_CHARS) throw fail('malformed', 'ok_unusable')
    let payload
    try {
      payload = JSON.parse(raw)
    } catch {
      throw fail('malformed', 'ok_unusable')
    }
    return interpret(payload, request.model)
  }

  return Object.freeze({ id: GEMINI_PROVIDER_ID, generate })
}
