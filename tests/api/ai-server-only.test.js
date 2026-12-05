import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

// A5.1 S4: AI code is server-only. It lives under api/_lib/ai (an underscore path, so never a deployable
// function), is never imported by the browser bundle and holds no credential. A5.2 Step 3: exactly one file, the
// Gemini adapter, may open a network connection, and only to the Gemini API origin.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const AI_DIR = join(ROOT, 'api', '_lib', 'ai')
const SOURCE_EXT = /\.(?:[cm]?jsx?|tsx?)$/
const GEMINI_ADAPTER = 'api/_lib/ai/providers/gemini.js'
const NETWORK_ALLOWED = new Set([GEMINI_ADAPTER])

function walk(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full))
    else if (entry.isFile()) out.push(full)
  }
  return out
}

// Files under `dir` that mention server-only AI code or the trusted prompt sources.
export function findServerOnlyReferences(dir) {
  const FORBIDDEN = /api\/_lib\/ai|_lib\/ai\/|mentor-prompts|mentorPromptsData/
  return walk(dir)
    .filter((file) => SOURCE_EXT.test(file))
    .filter((file) => FORBIDDEN.test(readFileSync(file, 'utf8')))
    .map((file) => relative(dir, file))
}

// Files under `dir` that mention the Gemini credential, a VITE_ Gemini variable or the provider host.
export function findGeminiReferences(dir) {
  const FORBIDDEN = /GEMINI_API_KEY|VITE_GEMINI|generativelanguage\.googleapis\.com/
  return walk(dir)
    .filter((file) => SOURCE_EXT.test(file))
    .filter((file) => FORBIDDEN.test(readFileSync(file, 'utf8')))
    .map((file) => relative(dir, file))
}

test('nothing under src/ references server-only AI code or the mentor prompt sources', () => {
  assert.ok(existsSync(join(ROOT, 'src')), 'src/ exists')
  assert.deepEqual(findServerOnlyReferences(join(ROOT, 'src')), [])
})

test('nothing under src/ references the Gemini credential, a VITE_ Gemini variable or the Gemini host', () => {
  assert.deepEqual(findGeminiReferences(join(ROOT, 'src')), [])
})

test('the scanner itself flags a forbidden reference (so the check above cannot pass vacuously)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'src-scan-'))
  try {
    mkdirSync(join(dir, 'features'), { recursive: true })
    writeFileSync(join(dir, 'features', 'ok.jsx'), "import x from './x.js'\n")
    writeFileSync(join(dir, 'features', 'bad1.js'), "import { createFakeProvider } from '../../api/_lib/ai/providers/fake.js'\n")
    writeFileSync(join(dir, 'features', 'bad2.jsx'), "const p = '/mentor-prompts/startup-validator.md'\n")
    writeFileSync(join(dir, 'features', 'bad3.js'), "import data from '../x/mentorPromptsData.js'\n")
    assert.deepEqual(findServerOnlyReferences(dir).sort(), ['features/bad1.js', 'features/bad2.jsx', 'features/bad3.js'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the Gemini scanner itself flags a forbidden reference (built at runtime so this file stays clean)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gem-scan-'))
  try {
    writeFileSync(join(dir, 'ok.jsx'), "import x from './x.js'\n")
    writeFileSync(join(dir, 'bad1.js'), `const k = import.meta.env.${['VITE', 'GEMINI', 'API', 'KEY'].join('_')}\n`)
    writeFileSync(join(dir, 'bad2.js'), `const k = process.env.${['GEMINI', 'API', 'KEY'].join('_')}\n`)
    writeFileSync(join(dir, 'bad3.js'), `const u = 'https://${['generativelanguage', 'googleapis', 'com'].join('.')}/'\n`)
    assert.deepEqual(findGeminiReferences(dir).sort(), ['bad1.js', 'bad2.js', 'bad3.js'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('AI code lives only under api/_lib/ai, an underscore path that is never a deployable Vercel function', () => {
  assert.ok(existsSync(AI_DIR))
  const files = walk(AI_DIR).map((f) => relative(ROOT, f).split('\\').join('/'))
  assert.ok(files.length > 0)
  for (const file of files) {
    assert.ok(file.startsWith('api/_lib/ai/'), file)
    assert.ok(file.split('/').some((segment) => segment.startsWith('_')), `${file} has an underscore segment`)
  }
})

// The generated mentor prompt module is data: its text is prose written for models, which may legitimately mention
// words such as fetch( or WebSocket, so the code-hygiene scan below skips it. It is still covered by every other
// check in this file (it lives under api/_lib/ai and src/ must not reference it).
const GENERATED_DATA = new Set(['api/_lib/ai/mentorPromptsData.js'])
const relPath = (file) => relative(ROOT, file).split('\\').join('/')

test('AI server code reads no environment (only config.js takes an env object) and only the Gemini adapter uses the network', () => {
  const files = walk(AI_DIR).filter((f) => SOURCE_EXT.test(f) && !GENERATED_DATA.has(relPath(f)))
  assert.ok(files.length >= 3)
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    const name = relative(ROOT, file).split('\\').join('/')
    assert.ok(!/\bprocess\.env\b/.test(text.replace(/^\s*\/\/.*$/gm, '')) || name.endsWith('/config.js'), `${name} must not read process.env`)
    if (!NETWORK_ALLOWED.has(name)) {
      assert.ok(!/\bfetch\s*\(/.test(text) && !/globalThis\.fetch/.test(text), `${name} must not call fetch`)
    }
    assert.ok(!/node:(?:https?|net|tls|dgram|http2)\b|XMLHttpRequest|WebSocket/.test(text), `${name} must not open a network connection`)
    assert.ok(!/\b(?:sk-|nvapi-|sb_secret_)[A-Za-z0-9_-]{8,}/.test(text), `${name} must not contain a credential`)
    assert.ok(!/AIza[0-9A-Za-z_-]{20,}/.test(text), `${name} must not contain a Google API key`)
  }
  assert.ok(statSync(AI_DIR).isDirectory())
})

test('the Gemini adapter reads no environment, names only the Gemini API origin, and never logs', () => {
  const text = readFileSync(join(ROOT, GEMINI_ADAPTER), 'utf8')
  const code = text.replace(/^\s*\/\/.*$/gm, '')
  assert.ok(!/\bprocess\b/.test(code), 'the adapter must not touch process')
  assert.ok(!/\bconsole\b/.test(code), 'the adapter must not log')
  const urls = [...code.matchAll(/https?:\/\/[^\s'"`/]+/g)].map((m) => m[0])
  assert.ok(urls.length > 0)
  assert.deepEqual([...new Set(urls)], ['https://generativelanguage.googleapis.com'])
  // only the adapter may name the provider host anywhere under api/_lib/ai
  for (const file of walk(AI_DIR).filter((f) => SOURCE_EXT.test(f))) {
    const name = relPath(file)
    if (name === GEMINI_ADAPTER) continue
    assert.ok(!/generativelanguage\.googleapis\.com/.test(readFileSync(file, 'utf8')), `${name} must not name the Gemini host`)
  }
})
