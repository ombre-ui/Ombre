// A5.2a Phase 2: the behaviour of the assistant-message writer that used to be public.append_assistant_message, now
// private.append_assistant_message_core(p_user_id, p_conversation_id, p_user_message_id, p_content). The public function is
// dropped; the core is reachable only through public.ai_settle (covered in ai-lifecycle.test.js). These tests call the core
// directly AS THE OWNER with an explicit user id, so every invariant of the old function is still pinned (ownership, user
// target, latest-or-replay, save_history on both paths, table CHECKs, 500-message cap, concurrency), plus the new rule that no
// client role can reach it. Opt-in: LEDGER_PARITY=1 (see ai-lifecycle.test.js for the full command; use --test-concurrency=1).
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const ENABLED = process.env.LEDGER_PARITY === '1'
const CONTAINER = process.env.LEDGER_PARITY_DB_CONTAINER || process.env.SUPABASE_DB_CONTAINER || 'supabase_db_ombre'
const suite = (name, fn) => test(name, { skip: ENABLED ? false : 'set LEDGER_PARITY=1 with the local Supabase stack running' }, fn)

function psql(sql) {
  return new Promise((resolve) => {
    const child = execFile('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt', '-f', '-'], { maxBuffer: 128 * 1024 * 1024 }, (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr }))
    child.stdin.end(sql)
  })
}
const claims = (uid) => JSON.stringify({ sub: uid, role: 'authenticated', aud: 'authenticated' })
const asUser = (uid, body) => `begin;\nset local role authenticated;\nselect set_config('request.jwt.claims', '${claims(uid)}', true) \\gset\n${body}\ncommit;\n`
const asOwner = (body) => `begin;\n${body}\ncommit;\n`
const values = (stdout) => stdout.split('\n').filter((l) => l.startsWith('@@')).map((l) => l.slice(2))
async function run(sql) {
  const r = await psql(sql)
  assert.ok(r.ok, `SQL failed:\n${r.stderr}\n--- script ---\n${sql.slice(0, 1500)}`)
  return values(r.stdout)
}
async function fails(sql, pattern) {
  const r = await psql(sql)
  assert.equal(r.ok, false, `expected the statement to be refused, but it succeeded.\n--- script ---\n${sql.slice(0, 1500)}`)
  assert.match(r.stderr, pattern, `unexpected error:\n${r.stderr}`)
}
const q = (s) => `'${String(s).replace(/'/g, "''")}'`
const nul = (v) => (v == null ? 'null' : q(v))
const scalar = async (sql) => (await run(asOwner(`select '@@'||(${sql});`)))[0]
const count = (table, where) => scalar(`select count(*) from public.${table} where ${where}`)

const users = []
async function newUser() {
  const id = randomUUID()
  await run(asOwner(`insert into auth.users (id, email, raw_app_meta_data, raw_user_meta_data) values ('${id}', '${id}@example.test', '{}'::jsonb, '{}'::jsonb);`))
  users.push(id)
  return id
}
after(async () => {
  if (ENABLED && users.length) await psql(asOwner(`delete from auth.users where id in (${users.map((u) => `'${u}'`).join(',')});`))
})
async function mkConversation(uid, { content = 'hello', key = randomUUID() } = {}) {
  const out = await run(asUser(uid, `with r as (select public.create_conversation('a title', null, null, ${q(content)}, ${q(key)}) as result) select '@@'||(result->'conversation'->>'id') from r;`))
  return out[0]
}
async function mkMessage(uid, conv, { role = 'user', demo = false, content = 'm' } = {}) {
  return (await run(asUser(uid, `with r as (insert into public.messages (conversation_id, role, content, is_demo) values (${q(conv)}, ${q(role)}, ${q(content)}, ${demo}) returning id) select '@@'||id from r;`)))[0]
}
const seqId = (conv, seq) => scalar(`select id from public.messages where conversation_id=${q(conv)} and seq=${seq}`)
const shape = (conv) => run(asOwner(`select '@@'||seq||':'||role||':'||is_demo from public.messages where conversation_id=${q(conv)} order by seq;`))
const CORE = 'private.append_assistant_message_core'
const coreSql = (uid, conv, msg, content) => `select '@@'||(${CORE}(${nul(uid)}, ${nul(conv)}, ${nul(msg)}, ${content == null ? 'null' : q(content)}))::text;`
const core = async (uid, conv, msg, content) => JSON.parse((await run(asOwner(coreSql(uid, conv, msg, content))))[0])
const coreFails = (uid, conv, msg, content, pattern) => fails(asOwner(coreSql(uid, conv, msg, content)), pattern)

suite('the public append function is gone and the core is unreachable by every client role', async () => {
  const yes = async (expr) => assert.equal(await scalar(expr), 'true', expr)
  const no = async (expr) => assert.equal(await scalar(expr), 'false', expr)
  assert.equal(await scalar(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'append_assistant_message'`), '0')
  const sig = `${CORE}(uuid,uuid,uuid,text)`
  for (const role of ['anon', 'authenticated', 'service_role']) await no(`has_function_privilege('${role}','${sig}','execute')`)
  assert.equal(await scalar(`select count(*) from pg_proc p cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = '${sig}'::regprocedure and a.grantee = 0`), '0', 'no PUBLIC execute')
  await yes(`(select prosecdef from pg_proc where oid = '${sig}'::regprocedure)`)
  assert.equal(await scalar(`select array_to_string(proconfig, ',') from pg_proc where oid = '${sig}'::regprocedure`), 'search_path=""')
  // messages keeps its two policies and its column-level insert grants: nothing was added for clients
  assert.equal(await scalar(`select count(*) from pg_policies where schemaname='public' and tablename='messages'`), '2')
  for (const c of ['id', 'user_id', 'seq', 'created_at']) await no(`has_column_privilege('authenticated','public.messages','${c}','insert')`)
  await no(`has_any_column_privilege('authenticated','public.messages','update')`)
  await no(`has_table_privilege('authenticated','public.messages','delete')`)
  // calling it as a client fails
  const a = await newUser()
  const conv = await mkConversation(a)
  await fails(asUser(a, coreSql(a, conv, await seqId(conv, 1), 'x')), /permission denied/)
})

suite('the core appends exactly one genuine reply with fixed role, demo flag and null key; the conversation continues', async () => {
  const a = await newUser()
  const conv = await mkConversation(a, { content: 'question' })
  const out = await core(a, conv, await seqId(conv, 1), 'the answer')
  assert.equal(out.replayed, false)
  assert.deepEqual([out.message.seq, out.message.role, out.message.is_demo, out.message.content, out.message.conversation_id], [2, 'assistant', false, 'the answer', conv])
  assert.deepEqual(Object.keys(out.message).sort(), ['content', 'conversation_id', 'created_at', 'id', 'is_demo', 'role', 'seq'])
  assert.equal(await scalar(`select user_id=${q(a)} and client_request_id is null and role='assistant' and not is_demo from public.messages where id=${q(out.message.id)}`), 'true')
  assert.equal(await scalar(`select message_count from public.conversations where id=${q(conv)}`), '2')
  await mkMessage(a, conv, { content: 'follow up' })
  assert.deepEqual(await shape(conv), ['1:user:false', '2:assistant:false', '3:user:false'])
})

suite('the core refuses another user\'s conversation or message as not found, and writes nothing', async () => {
  const a = await newUser(); const b = await newUser()
  const convA = await mkConversation(a); const targetA = await seqId(convA, 1)
  const convB = await mkConversation(b)
  await coreFails(b, convA, targetA, 'intrusion', /conversation not found/)
  await coreFails(b, convB, targetA, 'intrusion', /message not found/)
  await coreFails(b, randomUUID(), targetA, 'x', /conversation not found/)
  await coreFails(a, convA, randomUUID(), 'x', /message not found/)
  await coreFails(a, convA, await seqId(convB, 1), 'x', /message not found/)
  assert.deepEqual(await shape(convA), ['1:user:false']); assert.deepEqual(await shape(convB), ['1:user:false'])
})

suite('assistant and demo targets are refused (OL002); a demo user message cannot exist', async () => {
  const a = await newUser()
  const conv = await mkConversation(a)
  const demo = await mkMessage(a, conv, { role: 'assistant', demo: true, content: 'demo reply' })
  await coreFails(a, conv, demo, 'x', /target is not a user message/)
  const conv2 = await mkConversation(a)
  const reply = (await core(a, conv2, await seqId(conv2, 1), 'genuine')).message.id
  await coreFails(a, conv2, reply, 'again', /target is not a user message/)
  await fails(asOwner(`insert into public.messages (conversation_id, user_id, role, content, is_demo) values (${q(conv)}, ${q(a)}, 'user', 'x', true);`), /messages_demo_requires_assistant_check/)
  assert.deepEqual(await shape(conv), ['1:user:false', '2:assistant:true'])
})

suite('a stale target is refused (OL002) and writes nothing; a demo reply at seq+1 is stale, not a replay', async () => {
  const a = await newUser()
  const conv = await mkConversation(a)
  const first = await seqId(conv, 1)
  await mkMessage(a, conv, { content: 'newer user message' })
  await coreFails(a, conv, first, 'late reply', /target is not the latest message/)
  assert.deepEqual(await shape(conv), ['1:user:false', '2:user:false'])
  const conv2 = await mkConversation(a)
  const t2 = await seqId(conv2, 1)
  await mkMessage(a, conv2, { role: 'assistant', demo: true })
  await mkMessage(a, conv2, { content: 'and another' })
  await coreFails(a, conv2, t2, 'x', /target is not the latest message/)
  assert.equal(await scalar(`select message_count from public.conversations where id=${q(conv2)}`), '3')
})

suite('a repeated call replays the existing reply, even after later messages', async () => {
  const a = await newUser()
  const conv = await mkConversation(a)
  const target = await seqId(conv, 1)
  const created = await core(a, conv, target, 'first answer')
  const again = await core(a, conv, target, 'DIFFERENT second answer')
  assert.deepEqual([again.replayed, again.message.id, again.message.content], [true, created.message.id, 'first answer'])
  await mkMessage(a, conv, { content: 'next question' })
  const late = await core(a, conv, target, 'x')
  assert.deepEqual([late.replayed, late.message.id], [true, created.message.id])
  assert.deepEqual(await shape(conv), ['1:user:false', '2:assistant:false', '3:user:false'])
})

suite('save_history = false or a missing settings row blocks both a new reply and a replay', async () => {
  const a = await newUser()
  const conv = await mkConversation(a)
  const target = await seqId(conv, 1)
  await run(asOwner(`update public.user_settings set save_history=false where user_id=${q(a)};`))
  await coreFails(a, conv, target, 'x', /history is off/)
  assert.equal(await scalar(`select message_count from public.conversations where id=${q(conv)}`), '1')
  await run(asOwner(`update public.user_settings set save_history=true where user_id=${q(a)};`))
  const created = await core(a, conv, target, 'answer')
  await run(asOwner(`update public.user_settings set save_history=false where user_id=${q(a)};`))
  await coreFails(a, conv, target, 'x', /history is off/)
  await run(asOwner(`update public.user_settings set save_history=true where user_id=${q(a)};`))
  await mkMessage(a, conv, { content: 'next question' })
  await run(asOwner(`update public.user_settings set save_history=false where user_id=${q(a)};`))
  await coreFails(a, conv, target, 'x', /history is off/)
  await run(asOwner(`update public.user_settings set save_history=true where user_id=${q(a)};`))
  assert.equal((await core(a, conv, target, 'x')).message.id, created.message.id)
  const b = await newUser()
  const convB = await mkConversation(b)
  const targetB = await seqId(convB, 1)
  await run(asOwner(`delete from public.user_settings where user_id=${q(b)};`))
  await coreFails(b, convB, targetB, 'x', /history is off/)
  assert.deepEqual(await shape(convB), ['1:user:false'])
})

suite('null arguments are refused (22023)', async () => {
  const a = await newUser()
  const conv = await mkConversation(a)
  const target = await seqId(conv, 1)
  await coreFails(null, conv, target, 'x', /invalid arguments/)
  await coreFails(a, null, target, 'x', /invalid arguments/)
  await coreFails(a, conv, null, 'x', /invalid arguments/)
  await coreFails(a, conv, target, null, /invalid arguments/)
  assert.deepEqual(await shape(conv), ['1:user:false'])
})

suite('the message CHECKs still apply (8000 characters, non-blank) and a failed call writes nothing', async () => {
  const a = await newUser()
  const conv = await mkConversation(a)
  const target = await seqId(conv, 1)
  for (const bad of ['x'.repeat(8001), '', '   ']) await coreFails(a, conv, target, bad, /messages_content_check/)
  assert.deepEqual(await shape(conv), ['1:user:false'])
  assert.equal(await scalar(`select message_count from public.conversations where id=${q(conv)}`), '1')
  const ok = await core(a, conv, target, 'é'.repeat(8000))
  assert.equal(await scalar(`select char_length(content) from public.messages where id=${q(ok.message.id)}`), '8000')
  const conv2 = await mkConversation(a)
  assert.equal((await core(a, conv2, await seqId(conv2, 1), '\n\n')).message.content, '\n\n', 'characterisation: the API must reject whitespace-only output itself')
})

suite('the 500-message cap is exact', async () => {
  const a = await newUser()
  const fits = await mkConversation(a)
  await run(asUser(a, `insert into public.messages (conversation_id, role, content) select ${q(fits)}, 'user', 'm'||g from generate_series(1,498) g;`))
  assert.equal((await core(a, fits, await seqId(fits, 499), 'last slot')).message.seq, 500)
  const full = await mkConversation(a)
  await run(asUser(a, `insert into public.messages (conversation_id, role, content) select ${q(full)}, 'user', 'm'||g from generate_series(1,499) g;`))
  await coreFails(a, full, await seqId(full, 500), 'no room', /limit_reached/)
  assert.equal(await scalar(`select count(*)||':'||max(seq) from public.messages where conversation_id=${q(full)}`), '500:500')
})

suite('concurrent calls for the same target store one reply and all return it', async () => {
  const a = await newUser()
  const conv = await mkConversation(a)
  const target = await seqId(conv, 1)
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => psql(asOwner(coreSql(a, conv, target, `candidate ${i}`)))))
  assert.ok(results.every((r) => r.ok), results.find((r) => !r.ok)?.stderr)
  const outs = results.map((r) => JSON.parse(values(r.stdout)[0]))
  assert.equal(outs.filter((o) => !o.replayed).length, 1)
  assert.equal(new Set(outs.map((o) => o.message.id)).size, 1)
  assert.equal(await count('messages', `conversation_id=${q(conv)} and role='assistant'`), '1')
  assert.deepEqual(await shape(conv), ['1:user:false', '2:assistant:false'])
})

suite('direct (assistant, is_demo = false) table inserts stay denied for clients', async () => {
  const a = await newUser()
  const conv = await mkConversation(a)
  await fails(asUser(a, `insert into public.messages (conversation_id, role, content, is_demo) values (${q(conv)}, 'assistant', 'forged', false);`), /row-level security/)
  await fails(asUser(a, `insert into public.messages (conversation_id, role, content) values (${q(conv)}, 'assistant', 'forged');`), /row-level security/)
  await fails(asUser(a, `insert into public.messages (user_id, conversation_id, role, content, is_demo) values (${q(a)}, ${q(conv)}, 'assistant', 'forged', false);`), /permission denied/)
  assert.deepEqual(await shape(conv), ['1:user:false'])
})
