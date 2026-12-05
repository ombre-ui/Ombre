import test from 'node:test'
import assert from 'node:assert/strict'
import { inspect } from 'node:util'
import { AiProviderError, FINISH_REASONS, PROVIDER_ERROR_PHASES } from '../../api/_lib/ai/provider.js'
import { GEMINI_PROVIDER_ID, createGeminiProvider } from '../../api/_lib/ai/providers/gemini.js'
import { AiConfigError, SUPPORTED_PROVIDERS, isFakeProviderAllowed, loadAiConfig } from '../../api/_lib/ai/config.js'
import { createAiRuntime } from '../../api/_lib/ai/runtime.js'

// No real Gemini call is ever made: every test injects a mock fetch. The key is an obviously fake, low-entropy
// placeholder built at runtime.
const KEY = `test-gemini-${'k'.repeat(24)}`
const MODEL = 'gemini-test-model'

const req = (over = {}) => ({
  system: 'You are a test system prompt.',
  messages: [{ role: 'user', content: 'hello' }],
  model: MODEL,
  maxOutputTokens: 700,
  signal: new AbortController().signal,
  ...over,
})

const reply = (text = 'Hello there', over = {}) => ({
  candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
  ...over,
})

function mockFetch(respond) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url, init, body: init && typeof init.body === 'string' ? JSON.parse(init.body) : undefined })
    return respond(url, init, calls.length - 1)
  }
  fn.calls = calls
  return fn
}

const json = (status, payload) =>
  new Response(typeof payload === 'string' ? payload : JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })

function setup(respond) {
  const fetchImpl = mockFetch(respond)
  return { provider: createGeminiProvider({ apiKey: KEY, fetchImpl }), fetchImpl }
}

async function failure(promise) {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof AiProviderError, String(error))
    return error
  }
  assert.fail('expected an AiProviderError')
}

function assertNoLeak(error, ...secrets) {
  const views = [error.message, String(error.stack), inspect(error), JSON.stringify(error)]
  for (const view of views) for (const secret of secrets) assert.ok(!view.includes(secret), `${secret} leaked`)
  assert.equal(error.cause, undefined)
}

test('1 successful generation returns the provider contract result', async () => {
  const { provider } = setup(() => json(200, reply('Hello there')))
  const result = await provider.generate(req())
  assert.deepEqual(result, { text: 'Hello there', finishReason: 'stop', usage: { in: 10, out: 5 }, provider: 'gemini', model: MODEL })
  assert.equal(provider.id, GEMINI_PROVIDER_ID)
  assert.ok(Object.isFrozen(provider))
})

test('2 the system prompt maps to systemInstruction', async () => {
  const { provider, fetchImpl } = setup(() => json(200, reply()))
  await provider.generate(req({ system: 'SYSTEM PROMPT TEXT' }))
  assert.deepEqual(fetchImpl.calls[0].body.systemInstruction, { parts: [{ text: 'SYSTEM PROMPT TEXT' }] })
  assert.equal(JSON.stringify(fetchImpl.calls[0].body.contents).includes('SYSTEM PROMPT TEXT'), false)
})

test('3 messages map to contents in order with assistant -> model', async () => {
  const { provider, fetchImpl } = setup(() => json(200, reply()))
  await provider.generate(req({
    messages: [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'three' },
    ],
  }))
  assert.deepEqual(fetchImpl.calls[0].body.contents, [
    { role: 'user', parts: [{ text: 'one' }] },
    { role: 'model', parts: [{ text: 'two' }] },
    { role: 'user', parts: [{ text: 'three' }] },
  ])
})

test('4 the configured model is used in the URL; the key travels only in a header', async () => {
  for (const [model, path] of [[MODEL, MODEL], [`models/${MODEL}`, MODEL]]) {
    const { provider, fetchImpl } = setup(() => json(200, reply()))
    const result = await provider.generate(req({ model }))
    const call = fetchImpl.calls[0]
    assert.equal(call.url, `https://generativelanguage.googleapis.com/v1beta/models/${path}:generateContent`)
    assert.equal(call.init.method, 'POST')
    assert.equal(call.init.headers['x-goog-api-key'], KEY)
    assert.equal(call.init.redirect, 'error')
    assert.ok(!call.url.includes(KEY))
    assert.ok(!call.init.body.includes(KEY))
    assert.equal(result.model, model)
  }
})

test('5 maxOutputTokens maps to generationConfig.maxOutputTokens', async () => {
  const { provider, fetchImpl } = setup(() => json(200, reply()))
  await provider.generate(req({ maxOutputTokens: 321 }))
  assert.deepEqual(fetchImpl.calls[0].body.generationConfig, { maxOutputTokens: 321 })
})

test('6 the AbortSignal is propagated; abort and deadline map to aborted and timeout', async () => {
  const { provider, fetchImpl } = setup(() => json(200, reply()))
  const request = req()
  await provider.generate(request)
  assert.equal(fetchImpl.calls[0].init.signal, request.signal)

  // already aborted: nothing is sent
  const pre = new AbortController()
  pre.abort()
  const early = setup(() => json(200, reply()))
  const preError = await failure(early.provider.generate(req({ signal: pre.signal })))
  assert.equal(preError.kind, 'aborted')
  assert.equal(preError.phase, 'not_sent')
  assert.equal(early.fetchImpl.calls.length, 0)

  // aborted in flight, and a deadline in flight
  for (const [reason, kind] of [[undefined, 'aborted'], [new DOMException('deadline', 'TimeoutError'), 'timeout']]) {
    const controller = new AbortController()
    const hung = setup((url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })))
    const pending = failure(hung.provider.generate(req({ signal: controller.signal })))
    controller.abort(reason)
    const error = await pending
    assert.equal(error.kind, kind)
    assert.equal(error.phase, 'sent_no_response')
  }
})

test('7 usage metadata maps to { in, out } and counts thinking tokens as output', async () => {
  const { provider } = setup(() => json(200, reply('ok', { usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 4, thoughtsTokenCount: 6, totalTokenCount: 21 } })))
  assert.deepEqual((await provider.generate(req())).usage, { in: 11, out: 10 })
})

test('8 missing or untrustworthy usage metadata gives usage null, not a failure', async () => {
  const variants = [
    { usageMetadata: undefined },
    { usageMetadata: null },
    { usageMetadata: {} },
    { usageMetadata: { candidatesTokenCount: 5 } },
    { usageMetadata: { promptTokenCount: 10 } },
    { usageMetadata: { promptTokenCount: '10', candidatesTokenCount: 5 } },
    { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: -1 } },
  ]
  for (const over of variants) {
    const { provider } = setup(() => json(200, reply('fine', over)))
    const result = await provider.generate(req())
    assert.equal(result.usage, null, JSON.stringify(over))
    assert.equal(result.text, 'fine')
  }
})

test('9 STOP maps to stop; text parts are joined and thought parts are excluded', async () => {
  const payload = reply('x')
  payload.candidates[0].content.parts = [{ text: 'secret thinking', thought: true }, { text: 'Hello ' }, { text: 'world' }]
  const { provider } = setup(() => json(200, payload))
  const result = await provider.generate(req())
  assert.equal(result.text, 'Hello world')
  assert.equal(result.finishReason, 'stop')
})

test('10 MAX_TOKENS maps to length; other or missing reasons map to other', async () => {
  for (const [finishReason, expected] of [['MAX_TOKENS', 'length'], ['OTHER', 'other'], ['MALFORMED_FUNCTION_CALL', 'other'], ['SOMETHING_NEW', 'other'], [undefined, 'other']]) {
    const payload = reply('partial text')
    if (finishReason === undefined) delete payload.candidates[0].finishReason
    else payload.candidates[0].finishReason = finishReason
    const { provider } = setup(() => json(200, payload))
    const result = await provider.generate(req())
    assert.equal(result.finishReason, expected, String(finishReason))
    assert.ok(FINISH_REASONS.includes(result.finishReason))
    assert.equal(result.text, 'partial text')
  }
})

test('11 HTTP 429 is rate_limited in the http_error phase and the body is never read', async () => {
  const { provider } = setup(() => json(429, { error: { message: 'SECRET-QUOTA-BODY' } }))
  const error = await failure(provider.generate(req()))
  assert.equal(error.kind, 'rate_limited')
  assert.equal(error.status, 429)
  assert.equal(error.phase, 'http_error')
  assertNoLeak(error, 'SECRET-QUOTA-BODY', KEY)
})

test('12 HTTP 4xx is unavailable with the status kept', async () => {
  for (const status of [400, 401, 403, 404, 409]) {
    const { provider } = setup(() => json(status, { error: { message: 'SECRET-4XX-BODY' } }))
    const error = await failure(provider.generate(req()))
    assert.equal(error.kind, 'unavailable', String(status))
    assert.equal(error.status, status)
    assert.equal(error.phase, 'http_error')
    assertNoLeak(error, 'SECRET-4XX-BODY')
  }
})

test('13 HTTP 5xx is unavailable with the status kept', async () => {
  for (const status of [500, 502, 503, 504]) {
    const { provider } = setup(() => json(status, 'SECRET-5XX-BODY'))
    const error = await failure(provider.generate(req()))
    assert.equal(error.kind, 'unavailable', String(status))
    assert.equal(error.status, status)
    assert.equal(error.phase, 'http_error')
    assertNoLeak(error, 'SECRET-5XX-BODY')
  }
})

test('14 a network failure is unavailable in the sent_no_response phase and keeps nothing from the cause', async () => {
  const { provider } = setup(() => {
    throw new TypeError('SECRET-NETWORK-DETAIL')
  })
  const error = await failure(provider.generate(req()))
  assert.equal(error.kind, 'unavailable')
  assert.equal(error.phase, 'sent_no_response')
  assert.equal(error.status, undefined)
  assertNoLeak(error, 'SECRET-NETWORK-DETAIL')
})

test('15 malformed JSON is malformed in the ok_unusable phase', async () => {
  for (const raw of ['not json SECRET-GARBAGE', '{"candidates":', '']) {
    const { provider } = setup(() => json(200, raw))
    const error = await failure(provider.generate(req()))
    assert.equal(error.kind, 'malformed', raw)
    assert.equal(error.phase, 'ok_unusable')
    assertNoLeak(error, 'SECRET-GARBAGE')
  }
})

test('16 a malformed response structure is malformed in the ok_unusable phase', async () => {
  const payloads = [
    '[]',
    '"a string"',
    '42',
    'null',
    '{}',
    '{"candidates":"x"}',
    '{"candidates":[]}',
    '{"candidates":[null]}',
    '{"candidates":[[]]}',
    '{"candidates":[{"content":"x"}]}',
    '{"candidates":[{"content":{"parts":"x"}}]}',
    '{"candidates":[{"content":{"parts":[null]}}]}',
    '{"candidates":[{"content":{"parts":[{"text":42}]}}]}',
  ]
  for (const raw of payloads) {
    const { provider } = setup(() => json(200, raw))
    const error = await failure(provider.generate(req()))
    assert.equal(error.kind, 'malformed', raw)
    assert.equal(error.phase, 'ok_unusable', raw)
  }
})

test('17 empty or unusable output is an ok_unusable failure and keeps the usage', async () => {
  const empties = [
    reply(''),
    reply('  \n\t '),
    { candidates: [{ finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 0 } },
    { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10 } },
    reply('only thinking', {}),
  ]
  empties[4].candidates[0].content.parts = [{ text: 'only thinking', thought: true }]
  const maxed = reply('')
  maxed.candidates[0].finishReason = 'MAX_TOKENS'
  maxed.usageMetadata = { promptTokenCount: 10, candidatesTokenCount: 0, thoughtsTokenCount: 700 }
  empties.push(maxed)
  for (const payload of empties) {
    const { provider } = setup(() => json(200, payload))
    const error = await failure(provider.generate(req()))
    assert.equal(error.kind, 'malformed')
    assert.equal(error.phase, 'ok_unusable')
  }
  const { provider } = setup(() => json(200, maxed))
  assert.deepEqual((await failure(provider.generate(req()))).usage, { in: 10, out: 700 })
})

test('18 provider blocking maps to refused in the ok_unusable phase', async () => {
  const promptBlocked = { promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { promptTokenCount: 9 } }
  const { provider } = setup(() => json(200, promptBlocked))
  const error = await failure(provider.generate(req()))
  assert.equal(error.kind, 'refused')
  assert.equal(error.phase, 'ok_unusable')
  assert.deepEqual(error.usage, { in: 9, out: 0 })

  for (const finishReason of ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII']) {
    const payload = reply('partial text that must not be returned')
    payload.candidates[0].finishReason = finishReason
    const blocked = setup(() => json(200, payload))
    const refused = await failure(blocked.provider.generate(req()))
    assert.equal(refused.kind, 'refused', finishReason)
    assert.equal(refused.phase, 'ok_unusable')
    assert.deepEqual(refused.usage, { in: 10, out: 5 })
    assertNoLeak(refused, 'partial text that must not be returned')
  }
})

test('19 no upstream response body or message is exposed in any error', async () => {
  const SECRET = 'SECRET-UPSTREAM-BODY'
  const responses = [
    () => json(500, { error: { message: SECRET } }),
    () => json(200, `${SECRET} not json`),
    () => json(200, { weird: SECRET }),
    () => json(200, { promptFeedback: { blockReason: 'SAFETY', blockReasonMessage: SECRET } }),
    () => json(200, { candidates: [{ content: { parts: [{ text: 42, extra: SECRET }] } }] }),
  ]
  for (const respond of responses) {
    const { provider } = setup(respond)
    const error = await failure(provider.generate(req({ system: 'SECRET-SYSTEM', messages: [{ role: 'user', content: 'SECRET-USER' }] })))
    assertNoLeak(error, SECRET, 'SECRET-SYSTEM', 'SECRET-USER', KEY)
    assert.deepEqual(Object.keys(error).sort().filter((k) => !['kind', 'phase', 'status', 'usage'].includes(k)), ['name'].filter(() => false))
    assert.ok(PROVIDER_ERROR_PHASES.includes(error.phase))
  }
})

test('20 the API key is never logged, returned or kept on enumerable state', async () => {
  const seen = []
  const originals = {}
  for (const name of ['log', 'info', 'warn', 'error', 'debug']) {
    originals[name] = console[name]
    console[name] = (...args) => seen.push(args.map(String).join(' '))
  }
  let result
  const errors = []
  try {
    const ok = setup(() => json(200, reply()))
    result = await ok.provider.generate(req())
    for (const respond of [() => json(429, 'x'), () => json(500, 'x'), () => json(200, 'bad'), () => { throw new Error('net') }]) {
      errors.push(await failure(setup(respond).provider.generate(req())))
    }
    assert.equal(Object.keys(ok.provider).includes('apiKey'), false)
    assert.ok(!JSON.stringify(ok.provider).includes(KEY))
    assert.ok(!inspect(ok.provider, { showHidden: true, depth: 5 }).includes(KEY))
  } finally {
    Object.assign(console, originals)
  }
  assert.deepEqual(seen, [])
  assert.ok(!JSON.stringify(result).includes(KEY))
  for (const error of errors) assertNoLeak(error, KEY)
})

test('21 invalid configuration fails safely before any network activity', async () => {
  let networkCalls = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => {
    networkCalls += 1
    throw new Error('network must not be used')
  }
  try {
    // the adapter itself
    for (const apiKey of [undefined, '', 'short', 'has a space in the key value', 'new\nline-key-value-long-enough', 42]) {
      assert.throws(() => createGeminiProvider({ apiKey, fetchImpl: mockFetch(() => json(200, reply())) }), TypeError, String(apiKey))
    }
    assert.throws(() => createGeminiProvider({ apiKey: KEY, fetchImpl: 'nope' }), TypeError)
    const f = mockFetch(() => json(200, reply()))
    const provider = createGeminiProvider({ apiKey: KEY, fetchImpl: f })
    for (const model of ['bad model', '../evil', 'a/b', 'm?x=1', 'm:generate']) {
      await assert.rejects(() => provider.generate(req({ model })), TypeError, model)
    }
    await assert.rejects(() => provider.generate(req({ system: '' })), TypeError)
    assert.equal(f.calls.length, 0)

    // configuration and runtime
    const env = (over = {}) => ({ AI_PROVIDER: 'gemini', AI_MODEL: MODEL, GEMINI_API_KEY: KEY, VERCEL_ENV: 'production', ...over })
    const bad = [
      env({ GEMINI_API_KEY: undefined }),
      env({ GEMINI_API_KEY: '   ' }),
      env({ GEMINI_API_KEY: 'SECRET short' }),
      env({ GEMINI_API_KEY: `SECRET ${'k'.repeat(30)}` }),
      env({ AI_MODEL: 'SECRET/odd:model' }),
      env({ AI_MODEL: undefined }),
    ]
    for (const e of bad) {
      assert.throws(() => loadAiConfig(e), (error) => error instanceof AiConfigError && !error.message.includes('SECRET') && !error.message.includes('kkkk'))
      assert.throws(() => createAiRuntime({ env: e }).getRuntime(), AiConfigError)
    }
    assert.equal(networkCalls, 0)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('configuration: gemini is supported, holds no key, and is never replaced by the fake provider', () => {
  assert.ok(SUPPORTED_PROVIDERS.includes('gemini'))
  const env = { AI_PROVIDER: 'gemini', AI_MODEL: MODEL, GEMINI_API_KEY: KEY, VERCEL_ENV: 'production' }
  const config = loadAiConfig(env)
  assert.equal(config.provider, 'gemini')
  assert.deepEqual(Object.keys(config).sort(), ['historyMaxMessages', 'inputCharBudget', 'maxOutputTokens', 'model', 'provider', 'timeoutMs'])
  assert.ok(!JSON.stringify(config).includes(KEY))
  assert.equal(isFakeProviderAllowed(env), false) // gemini works where the fake provider is refused

  const runtime = createAiRuntime({ env }).getRuntime()
  assert.equal(runtime.provider.id, 'gemini')
  assert.equal(runtime.config.provider, 'gemini')
  assert.ok(!JSON.stringify(runtime).includes(KEY))

  // a gemini configuration with a bad key must not fall back to fake, even where fake is allowed
  assert.throws(() => createAiRuntime({ env: { ...env, VERCEL_ENV: 'preview', GEMINI_API_KEY: '' } }).getRuntime(), AiConfigError)

  // the fake provider is unchanged
  const fake = createAiRuntime({ env: { AI_PROVIDER: 'fake', AI_MODEL: 'fake-model', VERCEL_ENV: 'preview' } }).getRuntime()
  assert.equal(fake.provider.id, 'fake')
})
