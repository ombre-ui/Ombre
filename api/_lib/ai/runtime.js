// A5.1 S4-C: the server-side AI runtime the generation route receives as deps.ai.
//
// getRuntime() resolves { provider, config } from the server environment object it was created with. It throws
// AiConfigError when the configuration is missing or invalid (including the fake provider in production and a
// missing or malformed Gemini key), and the route turns that into 503 ai_unavailable before any database read. Only a
// successful resolution is cached, so a failure never sticks. Nothing the client sends can influence this choice, and
// a configured provider is never replaced by another one: there is no silent fallback to the fake provider.
// A factory receives (config, env): the credential is read from env by the factory and never enters the config.
import { AiConfigError, loadAiConfig } from './config.js'
import { createFakeProvider } from './providers/fake.js'
import { createGeminiProvider } from './providers/gemini.js'

export const PROVIDER_FACTORIES = Object.freeze({
  fake: () => createFakeProvider(),
  gemini: (_config, env) => createGeminiProvider({ apiKey: String(env.GEMINI_API_KEY ?? '').trim() }),
})

export function createAiRuntime({ env, providers = PROVIDER_FACTORIES } = {}) {
  if (env === null || typeof env !== 'object') throw new TypeError('createAiRuntime requires an env object.')
  let cached = null

  function getRuntime() {
    if (cached) return cached
    const config = loadAiConfig(env)
    const factory = Object.hasOwn(providers, config.provider) ? providers[config.provider] : undefined
    if (typeof factory !== 'function') throw new AiConfigError('AI_PROVIDER has no provider implementation.')
    const provider = factory(config, env)
    if (provider === null || typeof provider !== 'object' || typeof provider.generate !== 'function') {
      throw new AiConfigError('The AI provider implementation is invalid.')
    }
    cached = Object.freeze({ provider, config })
    return cached
  }

  return Object.freeze({ getRuntime })
}
