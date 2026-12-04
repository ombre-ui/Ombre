// Shared fixed inputs for the ledger-token unit tests and the Node <-> SQL parity test.
// Everything here is a throwaway fixture: the key is obviously not a real one and signs nothing real.
export const FIXTURE_SECRET = 'z'.repeat(48)
export const OTHER_FIXTURE_SECRET = 'y'.repeat(48)

export const IDS = {
  user: '11111111-1111-4111-8111-111111111111',
  conversation: '22222222-2222-4222-8222-222222222222',
  message: '33333333-3333-4333-8333-333333333333',
  request: '44444444-4444-4444-8444-444444444444',
  event: '55555555-5555-4555-8555-555555555555',
}

export const NOW = 1_800_000_000

export const RESERVE_BASE = Object.freeze({
  userId: IDS.user,
  conversationId: IDS.conversation,
  userMessageId: IDS.message,
  requestId: IDS.request,
  mentorId: 'startup-validator',
  provider: 'gemini',
  model: 'gemini-test-model',
  promptChars: 12345,
  estIn: 4200,
  estOut: 1400,
  iat: NOW,
  exp: NOW + 300,
})

export const SETTLE_BASE = Object.freeze({
  userId: IDS.user,
  eventId: IDS.event,
  requestId: IDS.request,
  outcome: 'success',
  usageIn: 4100,
  usageOut: 812,
  usageKnown: true,
  latencyMs: 2750,
  replyChars: 3100,
  iat: NOW,
  exp: NOW + 300,
})

// Each vector is signed with window-valid timestamps at `now`. The parity test sends the same values to SQL.
export const VECTORS = [
  { label: 'reserve_mentor', domain: 'reserve', fields: RESERVE_BASE, now: NOW },
  { label: 'reserve_general_ai', domain: 'reserve', fields: { ...RESERVE_BASE, mentorId: null }, now: NOW },
  {
    label: 'reserve_cloudflare_model',
    domain: 'reserve',
    fields: { ...RESERVE_BASE, mentorId: 'cadence-architect', provider: 'cloudflare', model: '@cf/black-forest-labs/flux-1-schnell' },
    now: NOW,
  },
  {
    label: 'reserve_zero_and_int_max',
    domain: 'reserve',
    fields: { ...RESERVE_BASE, promptChars: 0, estIn: 2147483647, estOut: 0, iat: 0, exp: 600 },
    now: 0,
  },
  { label: 'settle_success', domain: 'settle', fields: SETTLE_BASE, now: NOW },
  {
    label: 'settle_usage_unknown_timeout',
    domain: 'settle',
    fields: { ...SETTLE_BASE, outcome: 'timeout', usageIn: 0, usageOut: 0, usageKnown: false, replyChars: 0 },
    now: NOW,
  },
  {
    label: 'settle_released_unsent_int_max',
    domain: 'settle',
    fields: { ...SETTLE_BASE, outcome: 'released_unsent', usageIn: 2147483647, usageOut: 2147483647, latencyMs: 2147483647, replyChars: 2147483647 },
    now: NOW,
  },
]
