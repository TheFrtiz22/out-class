#!/usr/bin/env bash
# OutClass region move, step 4: copy Auth settings.  Run from the repo root:
#   bash scripts/region-move/copy-auth-config.sh
# Needs a personal access token: supabase.com/dashboard/account/tokens (revoke it after the move).
set -euo pipefail
cd "$(dirname "$0")/../.."
export OLD_REF="htlgjluegmdwfjkzzwic"
read -rp  "NEW project ref: " NEW_REF
read -rsp "Personal access token (sbp_...): " SUPABASE_ACCESS_TOKEN; echo
export NEW_REF SUPABASE_ACCESS_TOKEN
node scripts/region-move/copy-auth-config.mjs
