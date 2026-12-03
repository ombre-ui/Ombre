# A5.1 ops notes

## Generation timeout

`AI_DEFAULTS.timeoutMs` is 30000 ms. It is the current development/fallback deadline and it is enforced: the generate
route aborts the provider call with `AbortSignal.timeout(config.timeoutMs)`, which surfaces as a 504 `ai_timeout`.

Before any real provider is enabled, this value will be revalidated against the measured Vercel function duration. No
Vercel duration value is assumed in this repository.
