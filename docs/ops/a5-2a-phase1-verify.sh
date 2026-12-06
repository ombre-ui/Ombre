#!/usr/bin/env bash
# A5.2a Phase 1 verification. Run from the repo root in the Codespace after pulling the Phase 1 commit:
#   bash docs/ops/a5-2a-phase1-verify.sh 2>&1 | tee /tmp/a5-2a-phase1-verify.log
# Stops at the FIRST failure. Never commits, never pushes, never enables the runtime switch, never adds provider
# pricing, never provisions a secret and never calls a provider. It only reads, tests and diffs.
set -uo pipefail
step() { printf '\n==================== %s ====================\n' "$*"; }
die()  { printf '\n!!!! STOPPED at: %s\n' "$*"; exit 1; }

step "1. branch, HEAD and clean tree"
git rev-parse --abbrev-ref HEAD
git log --oneline -3
[ -z "$(git status --porcelain)" ] || { git status --short; die "working tree not clean"; }
for f in api/_lib/ai/estimate.js api/_lib/ai/ledger.js \
  supabase/migrations/20261206090000_a5_2a_control_tables.sql supabase/migrations/20261206090100_a5_2a_ledger_verify.sql \
  tests/api/ai-estimate.test.js tests/api/ai-ledger.test.js tests/api/ledger-selfcheck-token.test.js \
  tests/api/ai-control-plane-migrations.test.js tests/integration/ai-control-plane.test.js; do
  [ -f "$f" ] || die "missing Phase 1 file: $f"
done

step "2. targeted Phase 1 unit tests (includes the existing ledger-token tests)"
node --test tests/api/ledger-token.test.js tests/api/ai-estimate.test.js tests/api/ai-ledger.test.js tests/api/ledger-selfcheck-token.test.js tests/api/ai-control-plane-migrations.test.js || die "targeted unit tests"

step "3. full npm test"
npm test || die "npm test"

step "4. supabase start + db reset"
supabase status >/dev/null 2>&1 || supabase start || die "supabase start"
supabase db reset || die "supabase db reset"
DBC=$(docker ps --format '{{.Names}}' | grep -m1 '^supabase_db_')
echo "db container: $DBC"
[ -n "$DBC" ] || die "no supabase_db container"

step "5. real-Postgres ledger parity + control-plane integration"
LEDGER_PARITY=1 LEDGER_PARITY_DB_CONTAINER="$DBC" node --test tests/integration/ledger-token-parity.test.js tests/integration/ai-control-plane.test.js || die "integration tests"

step "6. schema fingerprint (differences in the 'function' / 'funcexec' sections are EXPECTED; anything else is not)"
docker exec -i "$DBC" psql -U postgres -At -f - < docs/ops/schema-fingerprint.sql > /tmp/fp.actual || die "fingerprint query"
diff -u docs/ops/schema-fingerprint.expected /tmp/fp.actual && echo "fingerprint: IDENTICAL" || echo "fingerprint: DIFFERS (review above; expected file NOT modified)"

step "7. local generated types vs committed types (only a new ai_ledger_selfcheck Functions entry is expected)"
supabase gen types typescript --local --schema public > /tmp/gen.ts || die "gen types"
diff -u supabase/types/database.types.ts /tmp/gen.ts && echo "types: IDENTICAL" || echo "types: DIFFERS (review above; committed file NOT modified)"

step "8. secret + client-bundle scanners (npm scripts whose name mentions scan, secret, bundle or leak)"
SCRIPTS=$(node -e "const s=require('./package.json').scripts||{};console.log(Object.keys(s).filter(k=>/scan|secret|bundle|leak/i.test(k)).join(' '))")
echo "found: ${SCRIPTS:-none}"
[ -n "$SCRIPTS" ] || echo "NO scanner script found by name: run the Step 3 scanner commands by hand and paste their output"
for s in $SCRIPTS; do step "npm run $s"; npm run "$s" || die "npm run $s"; done

step "9. final status (this script changes no tracked file)"
git status --short
git diff --stat
echo "ALL STEPS RAN WITHOUT A STOP. Paste this whole log back."
