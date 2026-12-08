#!/usr/bin/env bash
# A5.2a Phase 2 verification (Codespace). Run from the repo root after pulling the Phase 2 commits:
#   bash docs/ops/a5-2a-phase2-verify.sh 2>&1 | tee /tmp/a5-2a-phase2-verify.log
# Stops at the FIRST failure. Never commits or pushes, never enables the runtime switch (the lifecycle tests turn it on inside
# the local test database and turn it off again), never adds real pricing, never provisions a production secret, never calls a
# provider. The integration files MUST run with --test-concurrency=1: they share global control-plane rows.
set -uo pipefail
step() { printf '\n==================== %s ====================\n' "$*"; }
die()  { printf '\n!!!! STOPPED at: %s\n' "$*"; exit 1; }

step "1. branch, HEAD, clean tree"
git rev-parse --abbrev-ref HEAD; git log --oneline -8
[ -z "$(git status --porcelain)" ] || { git status --short; die "working tree not clean"; }

step "2. targeted unit tests (Phase 1 + Phase 2 JS and static guards)"
node --test tests/api/ledger-token.test.js tests/api/ai-estimate.test.js tests/api/ai-ledger.test.js tests/api/ai-ledger-client.test.js \
  tests/api/ledger-selfcheck-token.test.js tests/api/ai-charge-cases.test.js tests/api/ai-control-plane-migrations.test.js \
  tests/api/ai-lifecycle-migrations.test.js || die "targeted unit tests"

step "3. full npm test"
npm test || die "npm test"

step "4. supabase start + db reset (applies all migrations, including the four A5.2a ones)"
supabase status >/dev/null 2>&1 || supabase start || die "supabase start"
supabase db reset || die "supabase db reset"
DBC=$(docker ps --format '{{.Names}}' | grep -m1 '^supabase_db_')
echo "db container: $DBC"; [ -n "$DBC" ] || die "no supabase_db container"

step "5. A5.2a integration: parity, control plane, lifecycle, append core (sequential; fails on any skipped test)"
OUT=$(LEDGER_PARITY=1 LEDGER_PARITY_DB_CONTAINER="$DBC" node --test --test-concurrency=1 \
  tests/integration/ledger-token-parity.test.js tests/integration/ai-control-plane.test.js \
  tests/integration/ai-lifecycle.test.js tests/integration/ai-append-core.test.js 2>&1); RC=$?
printf '%s\n' "$OUT" | tail -40
[ $RC -eq 0 ] || die "A5.2a integration tests"
printf '%s\n' "$OUT" | grep -E '^# skipped 0$' >/dev/null || die "some A5.2a integration tests were SKIPPED"

step "6. existing A4/A5.1 integration suites (the workspace-db append tests moved to ai-append-core)"
AUTH_INTEGRATION=1 npm run test:integration || die "npm run test:integration"

step "7. schema fingerprint (the function / funcexec sections change: expected; nothing else should)"
docker exec -i "$DBC" psql -U postgres -At -f - < docs/ops/schema-fingerprint.sql > /tmp/fp.actual || die "fingerprint query"
diff -u docs/ops/schema-fingerprint.expected /tmp/fp.actual && echo "fingerprint: IDENTICAL" || echo "fingerprint: DIFFERS (review above; expected file NOT modified)"

step "8. local generated types vs committed types (expected: ai_ledger_selfcheck, ai_reserve, ai_settle added; append_assistant_message removed)"
supabase gen types typescript --local --schema public > /tmp/gen.ts || die "gen types"
diff -u supabase/types/database.types.ts /tmp/gen.ts && echo "types: IDENTICAL" || echo "types: DIFFERS (review above; committed file NOT modified)"

step "9. build, secret and bundle scanners"
npm run build || die "npm run build"
SCRIPTS=$(node -e "const s=require('./package.json').scripts||{};console.log(Object.keys(s).filter(k=>/scan|secret|bundle|leak|dist/i.test(k)).join(' '))")
echo "found: ${SCRIPTS:-none}"
for s in $SCRIPTS; do step "npm run $s"; npm run "$s" || die "npm run $s"; done

step "10. final status"
git status --short; git diff --stat
echo "ALL STEPS RAN WITHOUT A STOP. Paste this whole log back."
