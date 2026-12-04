#!/usr/bin/env bash
# OutClass region move: build the five Production database values from the NEW project's postgres login.
# Production connects as postgres (scripts/check-release-database.cjs requires it, and the app reads
# auth.sessions), so the values come from the new project's Session pooler string.
#
#   bash scripts/region-move/write-postgres-vars.sh
#
# Runs the same read-only checks as the production build before writing anything.
set -euo pipefail

WORK="$HOME/outclass-region-move"
umask 077
mkdir -p "$WORK"
for d in "${PG_BIN:-}" /opt/homebrew/opt/postgresql@17/bin /usr/local/opt/postgresql@17/bin; do
  if [ -n "$d" ] && [ -x "$d/psql" ]; then export PATH="$d:$PATH"; break; fi
done

echo "Paste the NEW project's Session pooler string (Connect > Session pooler), with [YOUR-PASSWORD]"
echo "replaced by the database password you set when creating 'OutClass 1.0'. Input is hidden."
read -rsp "NEW project (us-east-1): " URL; echo

re='^postgres(ql)?://postgres\.([a-z0-9]{20}):([^@]+)@([^:/]+):5432/'
[[ $URL =~ $re ]] || { echo "Expected a session pooler string for user postgres.<ref> on port 5432." >&2; exit 1; }
REF="${BASH_REMATCH[2]}"; PW="${BASH_REMATCH[3]}"; HOST="${BASH_REMATCH[4]}"
[ "$REF" = "nwjrfutbhqgrvwffzmqa" ] || { echo "That string is for project $REF, not the new project." >&2; exit 1; }

SESSION_POOL="postgresql://postgres.$REF:$PW@$HOST:5432/postgres?sslmode=require"
TXN_POOL="postgresql://postgres.$REF:$PW@$HOST:6543/postgres?sslmode=require"

echo "Checking the connection the way the production build does..."
for url in "$TXN_POOL" "$SESSION_POOL"; do
  ok=""
  for i in 1 2 3 4; do
    if out=$(psql "$url" -v ON_ERROR_STOP=1 -Atq -c "select current_user" \
         -c "select count(*) from auth.sessions where false" 2>"$WORK/psql-err.txt"); then ok=1; break; fi
    sleep 5
  done
  [ -n "$ok" ] || { echo "Could not connect: $(cat "$WORK/psql-err.txt")" >&2; exit 1; }
  [ "$(printf '%s\n' "$out" | head -1)" = "postgres" ] || { echo "Connected, but not as postgres." >&2; exit 1; }
done

# psql can't take pgbouncer=true; Prisma needs it on the transaction pooler.
OUT="$WORK/vercel-production-db-vars.txt"
cat > "$OUT" <<VARS
# Paste into Vercel > out-class > Settings > Environment Variables, Production scope only.
# Do not commit or share this file. Delete it after the move.
DATABASE_URL=$SESSION_POOL
POSTGRES_URL_NON_POOLING=$SESSION_POOL
POSTGRES_URL=$TXN_POOL
POSTGRES_PRISMA_URL=$TXN_POOL&pgbouncer=true
POSTGRES_PASSWORD=$PW
VARS
unset PW URL
echo "Signs in as postgres and can read auth.sessions on both poolers."
echo "New values saved to $OUT (replaces the earlier app-role file)."
