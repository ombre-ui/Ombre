// Node <-> SQL parity for the A5.2 ledger token (opt-in; needs the local Supabase stack).
//
// It sends the SAME fixed vectors that tests/api/ledger-token.test.js signs to Postgres, which builds the canonical
// message with a reference SQL builder (fixtures/ledger-token-parity.sql, mirroring the A5.0 probe) and HMACs it with
// pgcrypto. The test then requires, per vector: canonical bytes equal and HMAC equal to Node's. No migration, no
// persistent object (pg_temp functions inside a transaction that is rolled back), no real key (throwaway fixture key).
//
//   supabase start
//   LEDGER_PARITY=1 node --test tests/integration/ledger-token-parity.test.js
//   (optional) LEDGER_PARITY_DB_CONTAINER=<name from: docker ps --format '{{.Names}}' | grep supabase_db>
//
// Skipped (never silently passed) unless LEDGER_PARITY=1.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { canonicalLedgerMessage, signLedgerToken } from '../../api/_lib/ai/ledgerToken.js'
import { FIXTURE_SECRET, VECTORS } from '../api/ledger-token-vectors.js'

const ENABLED = process.env.LEDGER_PARITY === '1'
const CONTAINER = process.env.LEDGER_PARITY_DB_CONTAINER || 'supabase_db_ombre'
const FIXTURE_SQL = readFileSync(fileURLToPath(new URL('./fixtures/ledger-token-parity.sql', import.meta.url)), 'utf8')

const lit = (value) => `'${String(value).replaceAll("'", "''")}'`

function selectFor(vector) {
  const f = vector.fields
  const args =
    vector.domain === 'reserve'
      ? [
          `${lit(f.userId)}::uuid`, `${lit(f.conversationId)}::uuid`, `${lit(f.userMessageId)}::uuid`, `${lit(f.requestId)}::uuid`,
          f.mentorId === null ? 'null::text' : `${lit(f.mentorId)}::text`, `${lit(f.provider)}::text`, `${lit(f.model)}::text`,
          `${f.promptChars}::int`, `${f.estIn}::int`, `${f.estOut}::int`, `${f.iat}::bigint`, `${f.exp}::bigint`,
        ]
      : [
          `${lit(f.userId)}::uuid`, `${lit(f.eventId)}::uuid`, `${lit(f.requestId)}::uuid`, `${lit(f.outcome)}::text`,
          `${f.usageIn}::int`, `${f.usageOut}::int`, f.usageKnown ? 'true' : 'false', `${f.latencyMs}::int`, `${f.replyChars}::int`,
          `${f.iat}::bigint`, `${f.exp}::bigint`,
        ]
  const builder = vector.domain === 'reserve' ? 'ledger_canonical_reserve' : 'ledger_canonical_settle'
  return `select 'PARITY', ${lit(vector.label)}, encode(convert_to(c, 'UTF8'), 'hex'), pg_temp.ledger_mac(c, :'key')
from (select pg_temp.${builder}(${args.join(', ')}) as c) t;`
}

test('Node and SQL build identical canonical bytes and identical HMACs for every fixed vector', { skip: ENABLED ? false : 'set LEDGER_PARITY=1 with the local Supabase stack running' }, () => {
  for (const v of VECTORS) canonicalLedgerMessage(v.domain, v.fields) // fail early on a bad vector, and keep the SQL text injection-free

  const script = [
    'begin;',
    FIXTURE_SQL,
    ...VECTORS.map(selectFor),
    // SQL lower-cases uuid::text, which is why Node accepts only lowercase UUIDs.
    `select 'PARITY_UUID', 'uuid_text_is_lowercase', 'ABCDEFAB-ABCD-4BCD-8BCD-ABCDEFABCDEF'::uuid::text, '';`,
    'rollback;',
  ].join('\n')

  const run = spawnSync(
    'docker',
    ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-X', '-q', '-A', '-t', '-F', '|', '-v', 'ON_ERROR_STOP=1', '-v', `key=${FIXTURE_SECRET}`, '-f', '-'],
    { input: script, encoding: 'utf8' },
  )
  assert.equal(run.status, 0, `psql via docker exec failed (container "${CONTAINER}"): ${run.stderr || run.error}`)

  const rows = run.stdout.split('\n').filter((line) => line.startsWith('PARITY|'))
  assert.equal(rows.length, VECTORS.length, 'one SQL row per vector')
  for (const [i, v] of VECTORS.entries()) {
    const [, label, sqlCanonicalHex, sqlMac] = rows[i].split('|')
    assert.equal(label, v.label)
    const nodeCanonical = canonicalLedgerMessage(v.domain, v.fields)
    assert.equal(Buffer.from(sqlCanonicalHex, 'hex').toString('utf8'), nodeCanonical, `${v.label}: canonical text`)
    assert.equal(sqlCanonicalHex, Buffer.from(nodeCanonical, 'utf8').toString('hex'), `${v.label}: canonical bytes`)
    assert.equal(sqlMac, signLedgerToken(v.domain, v.fields, FIXTURE_SECRET, { now: v.now }), `${v.label}: HMAC`)
  }
  const uuidRow = run.stdout.split('\n').find((line) => line.startsWith('PARITY_UUID|'))
  assert.equal(uuidRow.split('|')[2], 'abcdefab-abcd-4bcd-8bcd-abcdefabcdef')
})
