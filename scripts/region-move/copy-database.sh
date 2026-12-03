#!/usr/bin/env bash
# OutClass region move, step 2: copy the production database from us-west-2 to us-east-1.
#
#   bash scripts/region-move/copy-database.sh
#
# Needs Postgres 17 client tools on your Mac:  brew install postgresql@17
# Asks for both connection strings with hidden input. Writes dumps and the new
# app-role connection strings only to ~/outclass-region-move (outside the repo).
# Read-only against the old project. Refuses to run if the new project already has tables.
set -euo pipefail

OLD_REF="htlgjluegmdwfjkzzwic"
APP_ROLE="outclass_production_app"
WORK="$HOME/outclass-region-move"
umask 077
mkdir -p "$WORK"

for d in "${PG_BIN:-}" /opt/homebrew/opt/postgresql@17/bin /usr/local/opt/postgresql@17/bin; do
  if [ -n "$d" ] && [ -x "$d/pg_dump" ]; then export PATH="$d:$PATH"; break; fi
done
if ! pg_dump --version 2>/dev/null | grep -qE ' 17\.'; then
  echo "pg_dump 17 not found. Run: brew install postgresql@17" >&2; exit 1
fi

echo "Paste each project's SESSION POOLER string (Dashboard > Connect > Session pooler),"
echo "with [YOUR-PASSWORD] replaced by that project's database password. Input is hidden."
read -rsp "OLD project (us-west-2): " OLD_DB_URL; echo
read -rsp "NEW project (us-east-1): " NEW_DB_URL; echo

re='^postgres(ql)?://([^.:@/]+)\.([a-z0-9]{20}):[^@]+@([^:/]+):([0-9]+)/'
[[ $OLD_DB_URL =~ $re ]] || { echo "Old string doesn't look like a session pooler URI." >&2; exit 1; }
[ "${BASH_REMATCH[3]}" = "$OLD_REF" ] || { echo "Old string is not project $OLD_REF." >&2; exit 1; }
[[ $NEW_DB_URL =~ $re ]] || { echo "New string doesn't look like a session pooler URI." >&2; exit 1; }
NEW_REF="${BASH_REMATCH[3]}"; NEW_HOST="${BASH_REMATCH[4]}"
[ "$NEW_REF" != "$OLD_REF" ] || { echo "Both strings point at the old project." >&2; exit 1; }
[[ $NEW_HOST == *us-east-1* ]] || { echo "New project host ($NEW_HOST) is not us-east-1." >&2; exit 1; }

echo "Checking connections..."
# The shared pooler sometimes drops a first connection ("SSL error: unexpected eof"). Retry briefly.
check() { # label url sql
  local i
  for i in 1 2 3 4; do
    if out=$(psql "$2" -Atqc "$3" 2>&1); then printf '%s' "$out"; return 0; fi
    echo "  $1: connection failed (try $i of 4), retrying in 5s..." >&2; sleep 5
  done
  echo "$1: could not connect. Last error: $out" >&2
  echo "Check the string (user must be postgres.<ref>, password filled in) and run the script again." >&2
  exit 1
}
check "OLD project" "$OLD_DB_URL" "select 1" >/dev/null
existing=$(check "NEW project" "$NEW_DB_URL" "select count(*) from pg_tables where schemaname='public'")
if [ "$existing" != "0" ]; then
  echo "The new project already has $existing tables in public. Stopping so nothing is overwritten." >&2
  exit 1
fi

echo "Dumping schema and data from $OLD_REF..."
pg_dump "$OLD_DB_URL" --schema-only --schema=public --no-publications --no-subscriptions \
  --file "$WORK/schema.raw.sql"
# Lines the new project's postgres role isn't allowed to run (Supabase-managed owners/defaults).
grep -v -E 'supabase_admin|^COMMENT ON SCHEMA "?public"?|^CREATE SCHEMA "?public"?|^ALTER SCHEMA "?public"? OWNER' \
  "$WORK/schema.raw.sql" > "$WORK/schema.sql"
pg_dump "$OLD_DB_URL" --data-only --schema=public --file "$WORK/data_public.sql"
# Accounts only. Sessions and refresh tokens are left behind: everyone signs in again once.
pg_dump "$OLD_DB_URL" --data-only --table=auth.users --table=auth.identities --table=auth.mfa_factors \
  --file "$WORK/data_auth.sql"

echo "Restoring into $NEW_REF (one transaction; any error rolls everything back)..."
psql "$NEW_DB_URL" --single-transaction -v ON_ERROR_STOP=1 -q \
  -c "do \$\$ begin if not exists (select 1 from pg_roles where rolname = '$APP_ROLE') then create role $APP_ROLE login; end if; end \$\$;" \
  -c "grant $APP_ROLE to postgres with inherit true, set true;" \
  -c "grant create on schema public to $APP_ROLE;" \
  -f "$WORK/schema.sql" \
  -c "set session_replication_role = replica" \
  -f "$WORK/data_public.sql" \
  -f "$WORK/data_auth.sql" \
  -c "revoke create on schema public from $APP_ROLE;"
# (Tables can only be handed to an owner that may create in their schema. In production the app
#  role has USAGE only on public, so CREATE is granted for the restore and taken away again.)

echo "Comparing row counts..."
gen="select string_agg(format('select %L, count(*) from %I.%I', schemaname||'.'||tablename, schemaname, tablename), ' union all ' order by tablename)
     || ' union all select ''auth.users'', count(*) from auth.users union all select ''auth.identities'', count(*) from auth.identities'
     from pg_tables where schemaname = 'public'"
q=$(psql "$OLD_DB_URL" -Atqc "$gen")
psql "$OLD_DB_URL" -AtqF ' ' -c "$q order by 1" > "$WORK/counts_old.txt"
psql "$NEW_DB_URL" -AtqF ' ' -c "$q order by 1" > "$WORK/counts_new.txt"
if diff "$WORK/counts_old.txt" "$WORK/counts_new.txt"; then
  echo "Row counts match across $(wc -l < "$WORK/counts_old.txt" | tr -d ' ') tables."
else
  echo "Row counts differ (shown above). Rows written to the old project after the dump are expected here." >&2
fi

echo
echo "Now set a password for $APP_ROLE on the new project."
PW=$(openssl rand -hex 24)
printf '%s' "$PW" | pbcopy
echo "A new random password is on your clipboard. Paste it (Cmd+V, Enter) at both prompts below."
psql "$NEW_DB_URL" -c "\\password $APP_ROLE"
printf '' | pbcopy

DIRECT_POOL="postgresql://$APP_ROLE.$NEW_REF:$PW@$NEW_HOST:5432/postgres?sslmode=require"
TXN_POOL="postgresql://$APP_ROLE.$NEW_REF:$PW@$NEW_HOST:6543/postgres?sslmode=require"
[ "$(psql "$TXN_POOL" -Atqc "select current_user")" = "$APP_ROLE" ] \
  || { echo "The app role could not sign in through the new pooler." >&2; exit 1; }
OUT="$WORK/vercel-production-db-vars.txt"
cat > "$OUT" <<VARS
# Paste into Vercel > out-class > Settings > Environment Variables, Production scope only.
# Do not commit or share this file. Delete it after the move.
DATABASE_URL=$DIRECT_POOL
POSTGRES_URL_NON_POOLING=$DIRECT_POOL
POSTGRES_URL=$TXN_POOL
POSTGRES_PRISMA_URL=$TXN_POOL&pgbouncer=true
POSTGRES_PASSWORD=$PW
VARS
unset PW
echo "App role signs in through the new pooler. Vercel values saved to $OUT"
echo "Done. Tell Claude the database copy finished."
