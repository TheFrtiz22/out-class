#!/usr/bin/env bash
# OutClass region move: give outclass_production_app a new random password on the new project,
# check it signs in through the pooler, and write the Production database values for Vercel.
#
#   bash scripts/region-move/set-app-password.sh        (copy-database.sh also runs this at the end)
#
# The password is generated here and never shown or copied to the clipboard. Postgres only
# receives its SCRAM-SHA-256 verifier, the same thing psql's \password sends.
set -euo pipefail

APP_ROLE="outclass_production_app"
WORK="$HOME/outclass-region-move"
umask 077
mkdir -p "$WORK"
for d in "${PG_BIN:-}" /opt/homebrew/opt/postgresql@17/bin /usr/local/opt/postgresql@17/bin; do
  if [ -n "$d" ] && [ -x "$d/psql" ]; then export PATH="$d:$PATH"; break; fi
done

if [ -z "${NEW_DB_URL:-}" ]; then
  read -rsp "NEW project (us-east-1) session pooler string: " NEW_DB_URL; echo
fi
re='^postgres(ql)?://([^.:@/]+)\.([a-z0-9]{20}):[^@]+@([^:/]+):([0-9]+)/'
[[ $NEW_DB_URL =~ $re ]] || { echo "That doesn't look like a session pooler string." >&2; exit 1; }
NEW_REF="${BASH_REMATCH[3]}"; NEW_HOST="${BASH_REMATCH[4]}"

PW=$(openssl rand -hex 24)
VERIFIER=$(PW="$PW" node -e '
  const c = require("node:crypto");
  const pw = process.env.PW, salt = c.randomBytes(16), iter = 4096;
  const salted = c.pbkdf2Sync(pw, salt, iter, 32, "sha256");
  const hmac = (k, m) => c.createHmac("sha256", k).update(m).digest();
  const stored = c.createHash("sha256").update(hmac(salted, "Client Key")).digest();
  const server = hmac(salted, "Server Key");
  process.stdout.write(`SCRAM-SHA-256$${iter}:${salt.toString("base64")}$${stored.toString("base64")}:${server.toString("base64")}`);
')
psql "$NEW_DB_URL" -v ON_ERROR_STOP=1 -q -v role="$APP_ROLE" -v verifier="$VERIFIER" \
  <<<'alter role :"role" with login password :'"'"'verifier'"'"';'
unset VERIFIER

SESSION_POOL="postgresql://$APP_ROLE.$NEW_REF:$PW@$NEW_HOST:5432/postgres?sslmode=require"
TXN_POOL="postgresql://$APP_ROLE.$NEW_REF:$PW@$NEW_HOST:6543/postgres?sslmode=require"
echo "Password set. Checking the app role can sign in through the pooler..."
ok=""
for i in 1 2 3 4 5 6; do
  if [ "$(psql "$TXN_POOL" -Atqc "select current_user" 2>/dev/null)" = "$APP_ROLE" ] &&
     [ "$(psql "$SESSION_POOL" -Atqc "select current_user" 2>/dev/null)" = "$APP_ROLE" ]; then ok=1; break; fi
  echo "  not yet (try $i of 6), waiting 10s for the pooler to pick up the new password..."
  sleep 10
done
if [ -z "$ok" ]; then
  echo "The app role still can't sign in. Nothing else was changed; tell Claude." >&2
  exit 1
fi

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
unset PW
echo "The app role signs in. Vercel values saved to $OUT"
echo "Done. Tell Claude the database step finished."
