// Server-only AI configuration. Never imported by src/. It is separate from loadConfig() on purpose: routes that do
// not generate (auth, projects, ...) and their tests must not need any AI environment.
//
// Two providers are known: 'fake' (test-only, refused in production) and 'gemini' (needs GEMINI_API_KEY). The
// credential is validated here but is never copied into the config object: the runtime hands it to the provider
// factory straight from the server environment. Errors name the variable that is wrong and never echo a value.
import { ConfigError } from '../config.js'

export class AiConfigError extends ConfigError {
  constructor(message) {
    super(message)
    this.name = 'AiConfigError'
  }
}

export const SUPPORTED_PROVIDERS = Object.freeze(['fake', 'gemini'])

// Locked A5.1 hard ceilings. Configuration may lower these values; it can never raise them.
export const AI_HARD_CEILINGS = Object.freeze({ maxOutputTokens: 1400, inputCharBudget: 60000, historyMaxMessages: 40 })

// timeoutMs (30000) is the current development/fallback request deadline. It is enforced with AbortSignal.timeout in
// the generate route. It is revalidated against the measured Vercel function duration before any real provider is
// enabled; no duration value is assumed here.
export const AI_DEFAULTS = Object.freeze({
  maxOutputTokens: AI_HARD_CEILINGS.maxOutputTokens,
  inputCharBudget: AI_HARD_CEILINGS.inputCharBudget,
  historyMaxMessages: AI_HARD_CEILINGS.historyMaxMessages,
  timeoutMs: 30000,
})

// Same shape the A5.0 probe accepts for a model id (an optional leading "@", then a restricted charset).
const MODEL_RE = /^@?[A-Za-z0-9._:/-]{1,128}$/
// Gemini model ids are stricter: they become a URL path segment (an optional "models/" prefix is accepted).
const GEMINI_MODEL_RE = /^(?:models\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
// Printable ASCII without spaces, 16-512 characters. Deliberately not tied to one key prefix.
const GEMINI_KEY_RE = /^[\x21-\x7E]{16,512}$/
const INTEGER_RE = /^[0-9]{1,9}$/

// The fake provider produces canned text and must never answer real users. Fail closed: it is allowed only when
// the runtime says preview or development, or says nothing and is not a production Node process.
export function isFakeProviderAllowed(env = process.env) {
  const vercelEnv = String(env.VERCEL_ENV ?? '').trim()
  if (vercelEnv === 'preview' || vercelEnv === 'development') return true
  if (vercelEnv === '') return String(env.NODE_ENV ?? '').trim() !== 'production'
  return false // production, or any value this code does not know
}

function wholeNumber(env, name, fallback, min, max) {
  const raw = env[name]
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const text = String(raw).trim()
  if (!INTEGER_RE.test(text)) throw new AiConfigError(`${name} must be a whole number.`)
  const value = Number(text)
  if (value < min || value > max) throw new AiConfigError(`${name} must be between ${min} and ${max}.`)
  return value
}

function checkGeminiSettings(env, model) {
  if (!GEMINI_MODEL_RE.test(model)) throw new AiConfigError('AI_MODEL is not a valid Gemini model id.')
  const key = String(env.GEMINI_API_KEY ?? '').trim()
  if (!key) throw new AiConfigError('GEMINI_API_KEY is not configured.')
  if (!GEMINI_KEY_RE.test(key)) throw new AiConfigError('GEMINI_API_KEY is not a valid key.')
}

export function loadAiConfig(env = process.env) {
  const provider = String(env.AI_PROVIDER ?? '').trim()
  if (!provider) throw new AiConfigError('AI_PROVIDER is not configured.')
  if (!SUPPORTED_PROVIDERS.includes(provider)) throw new AiConfigError('AI_PROVIDER is not a supported provider.')
  if (provider === 'fake' && !isFakeProviderAllowed(env)) {
    throw new AiConfigError('The fake AI provider is not allowed in this environment.')
  }

  const model = String(env.AI_MODEL ?? '').trim()
  if (!model) throw new AiConfigError('AI_MODEL is not configured.')
  if (!MODEL_RE.test(model)) throw new AiConfigError('AI_MODEL is not a valid model id.')
  if (provider === 'gemini') checkGeminiSettings(env, model) // the key is checked, never stored in the config

  return Object.freeze({
    provider,
    model,
    maxOutputTokens: wholeNumber(env, 'AI_MAX_OUTPUT_TOKENS', AI_DEFAULTS.maxOutputTokens, 1, AI_HARD_CEILINGS.maxOutputTokens),
    inputCharBudget: wholeNumber(env, 'AI_INPUT_CHAR_BUDGET', AI_DEFAULTS.inputCharBudget, 1000, AI_HARD_CEILINGS.inputCharBudget),
    historyMaxMessages: wholeNumber(env, 'AI_HISTORY_MAX_MESSAGES', AI_DEFAULTS.historyMaxMessages, 1, AI_HARD_CEILINGS.historyMaxMessages),
    timeoutMs: wholeNumber(env, 'AI_TIMEOUT_MS', AI_DEFAULTS.timeoutMs, 1000, 120000),
  })
}
