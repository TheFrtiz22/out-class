#!/usr/bin/env bash
# OutClass region move, step 3: copy Storage files.  Run from the repo root:
#   bash scripts/region-move/copy-storage.sh
# Keys come from each project's Settings > API Keys > Secret key (sb_secret_...). Input is hidden.
set -euo pipefail
cd "$(dirname "$0")/../.."

export OLD_URL="https://htlgjluegmdwfjkzzwic.supabase.co"
read -rp  "NEW project ref (the 20 letters in its dashboard URL): " NEW_REF
export NEW_URL="https://$NEW_REF.supabase.co"
read -rsp "OLD project secret key: " OLD_KEY; echo
read -rsp "NEW project secret key: " NEW_KEY; echo
export OLD_KEY NEW_KEY

node scripts/region-move/copy-storage.mjs
