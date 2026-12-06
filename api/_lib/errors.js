// Generic, client-safe API errors. Provider/internal details never reach the response body.

const MESSAGES = {
  invalid_request: 'The request was not valid.',
  invalid_credentials: 'Email or password is incorrect.',
  email_not_confirmed: 'Confirm your email address to sign in.',
  weak_password: 'Choose a longer or stronger password.',
  same_password: 'Choose a password you have not used before.',
  recent_login_required: 'Sign in again, then retry.',
  unauthenticated: 'You need to sign in.',
  forbidden: 'This request was not allowed.',
  not_found: 'Not found.',
  method_not_allowed: 'Method not allowed.',
  payload_too_large: 'The request was too large.',
  unsupported_media_type: 'Unsupported content type.',
  rate_limited: 'Too many attempts. Try again later.',
  link_invalid_or_expired: 'This link is invalid or has expired.',
  link_wrong_browser: 'Open the link in the same browser you used to request it.',
  signup_failed: 'We could not create the account.',
  reset_failed: 'We could not update the password.',
  conflict: 'That request conflicts with an earlier one.',
  limit_reached: 'You have reached a limit. Remove something and try again.',
  history_disabled: 'History is turned off, so this was not saved.',
  service_unavailable: 'Ombre is temporarily unavailable. Try again shortly.',
  ai_unavailable: 'The AI service is temporarily unavailable. Try again shortly.',
  ai_timeout: 'The AI service took too long to respond. Try again.',
  ai_failed: 'The AI service could not produce a response. Try again.',
  generation_in_progress: 'A reply is already being prepared for this message.',
  quota_exceeded: 'You have reached your usage limit for now. You can continue after the limit resets.',
  request_too_large: 'This conversation is too long to continue in one request. Start a new conversation.',
  mentor_locked: 'This mentor is not included in your plan.',
  ai_budget_exhausted: 'The AI service is at capacity right now. Try again later.',
  internal_error: 'Something went wrong.',
}

export class ApiError extends Error {
  constructor(status, code, options = {}) {
    super(code)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.headers = options.headers || null
    this.resetAt = options.resetAt || null // ISO 8601 time when a limit resets, when known (never a token count)
    this.cause = options.cause
  }
  get publicMessage() {
    return MESSAGES[this.code] || MESSAGES.internal_error
  }
}

export const badRequest = (code = 'invalid_request') => new ApiError(400, code)
export const unauthorized = (code = 'unauthenticated') => new ApiError(401, code)
export const forbidden = (code = 'forbidden') => new ApiError(403, code)
export const notFound = () => new ApiError(404, 'not_found')
export const conflict = (code = 'conflict') => new ApiError(409, code)
export const tooManyRequests = () => new ApiError(429, 'rate_limited')
export const unavailable = () => new ApiError(503, 'service_unavailable')
export const aiUnavailable = () => new ApiError(503, 'ai_unavailable')
export const aiTimeout = () => new ApiError(504, 'ai_timeout')
export const aiFailed = () => new ApiError(502, 'ai_failed')
export const methodNotAllowed = (allow) =>
  new ApiError(405, 'method_not_allowed', { headers: { Allow: allow.join(', ') } })

// ---- classification of errors coming back from @supabase/auth-js ----

export function isRetryable(error) {
  if (!error) return false
  if (error.name === 'AuthRetryableFetchError') return true
  return typeof error.status === 'number' && (error.status === 0 || error.status >= 500)
}

export function isRateLimited(error) {
  if (!error) return false
  if (error.status === 429) return true
  return typeof error.code === 'string' && /rate_limit/.test(error.code)
}

export function isSessionMissing(error) {
  return Boolean(error) && error.name === 'AuthSessionMissingError'
}

export function isVerifierMissing(error) {
  if (!error) return false
  if (error.name === 'AuthPKCECodeVerifierMissingError') return true
  return typeof error.message === 'string' && /code verifier/i.test(error.message)
}
