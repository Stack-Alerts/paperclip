#!/usr/bin/env bash
#
# post-golden-snapshot.sh — announce a new golden-frozen branch to paperclip.
#
# Runs as the **last step** of every golden-snapshot procedure (after the
# rsync + commit + push + branch protection). Posts a single canonical-pointer
# comment to every issue in $PAPERCLIP_GOLDEN_NOTIFY_ISSUES (space-separated
# BTCAAAAA-NNN identifiers) so that any agent picking up work on
# paperclip-btcaaaaa-main sees the new baseline before they start.
#
# Usage:
#   scripts/post-golden-snapshot.sh \
#     --branch golden-frozen-2026-07-29-0939 \
#     --commit d81053d559b9bedad58d1ff24fb2005242d67e34 \
#     --source-sha 9243eaef639a6312d8812040c321e4ba231ee766 \
#     --source-msg "fix(scripts): …" \
#     --version 1.0.0.16 \
#     --captured 2026-07-29T09:40Z
#
# Required env:
#   PAPERCLIP_API_URL                default http://127.0.0.1:3100
#   PAPERCLIP_GOLDEN_NOTIFY_ISSUES   space-separated BTC identifiers; defaults below
#
# In loopback-trusted deployment, no API key is required. Otherwise set
# PAPERCLIP_AGENT_API_KEY to a bearer token.
#
# Exit codes:
#   0 ok · 1 invalid args · 2 branch missing on remote · 3 API error

set -euo pipefail

BRANCH="" COMMIT="" SOURCE_SHA="" SOURCE_MSG="" VERSION="" CAPTURED=""
while [ $# -gt 0 ]; do
  case "$1" in
    --branch)     BRANCH="$2";     shift 2 ;;
    --commit)     COMMIT="$2";     shift 2 ;;
    --source-sha) SOURCE_SHA="$2"; shift 2 ;;
    --source-msg) SOURCE_MSG="$2"; shift 2 ;;
    --version)    VERSION="$2";    shift 2 ;;
    --captured)   CAPTURED="$2";   shift 2 ;;
    -h|--help)
      sed -n '3,28p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done

for v in BRANCH COMMIT SOURCE_SHA SOURCE_MSG VERSION CAPTURED; do
  if [ -z "${!v}" ]; then echo "missing --${v,,}" >&2; exit 1; fi
done

# 40-hex sha check
echo "$COMMIT"     | grep -Eq '^[0-9a-f]{40}$' || { echo "bad --commit sha" >&2; exit 1; }
echo "$SOURCE_SHA" | grep -Eq '^[0-9a-f]{40}$' || { echo "bad --source-sha sha" >&2; exit 1; }

HOST="${PAPERCLIP_API_URL:-http://127.0.0.1:3100}"
ISSUES="${PAPERCLIP_GOLDEN_NOTIFY_ISSUES:-BTCAAAAA-41560 BTCAAAAA-41561 BTCAAAAA-41562 BTCAAAAA-41563 BTCAAAAA-41564 BTCAAAAA-41565}"
REPO="Stack-Alerts/PaperClip_Mods"
BRANCH_URL="https://github.com/${REPO}/tree/${BRANCH}"

echo "→ verifying branch exists on remote…"
if ! git ls-remote --heads "https://github.com/${REPO}.git" "refs/heads/${BRANCH}" | grep -q "${COMMIT}"; then
  echo "  branch ${BRANCH}@${COMMIT} not found on ${REPO}" >&2
  exit 2
fi

# Look up company ID by BTCAAAAA prefix
CID=$(curl -sS --max-time 5 "${HOST}/api/companies" \
  | python3 -c "
import json, sys
d=json.load(sys.stdin)
m=[c['id'] for c in d if c.get('issuePrefix','')=='BTCAAAAA']
print(m[0] if m else '')
")
if [ -z "$CID" ]; then echo "could not resolve companyId" >&2; exit 3; fi

# Build comment body
read -r -d '' BODY <<EOF || true
## New canonical golden snapshot — branch \`${BRANCH}\`

The current running paperclip instance has been snapshotted to a new
**golden-frozen** branch (immutable, branch-protected).

| | |
|---|---|
| Branch | \`${BRANCH}\` |
| Repo | https://github.com/${REPO} |
| Commit | \`${COMMIT}\` |
| Source HEAD | \`${SOURCE_SHA}\` *— ${SOURCE_MSG}* |
| Source VERSION | \`${VERSION}\` |
| Captured (UTC) | ${CAPTURED} |
| Browse | ${BRANCH_URL} |

### Directive for all agents

When picking up **new work that touches \`paperclip-btcaaaaa-main\`**, branch
from \`${BRANCH}\` (or commit \`${COMMIT}\`) — **not** the previous canonical
(\`golden-frozen-2026-07-22-routine-tuning-1530\`). When reviewing a PR that
ships against the live paperclip instance, use this branch as the baseline
unless the PR body explicitly states otherwise.

### Restore

\`\`\`sh
git clone -b ${BRANCH} https://github.com/${REPO}.git paperclip-btcaaaaa-main
cd paperclip-btcaaaaa-main
pnpm install --frozen-lockfile
pnpm --filter @paperclipai/{shared,plugin-sdk,server,ui} build
export PAPERCLIP_AGENT_JWT_SECRET=\$(openssl rand -hex 32)
./start.sh
\`\`\`

The DB is **not** in the git branch — see \`./scripts/recovery.sh doctor\`
for restore from local snapshot or \`/home/sirrus/.paperclip/scripts/restore-from-drive.sh list\`
for offsite restore.

### Auto-posted

This comment was posted automatically by
\`scripts/post-golden-snapshot.sh\` immediately after the rsync + commit +
push + branch-protection sequence. To extend the notify list, set
\`PAPERCLIP_GOLDEN_NOTIFY_ISSUES\` (space-separated BTC identifiers) before
running this script on future snapshots.
EOF

AUTH_ARGS=()
[ -n "${PAPERCLIP_AGENT_API_KEY:-}" ] && AUTH_ARGS=(-H "Authorization: Bearer ${PAPERCLIP_AGENT_API_KEY}")

echo "→ resolving issue identifiers…"
declare -A IDMAP
for ident in $ISSUES; do
  IID=$(curl -sS --max-time 5 "${AUTH_ARGS[@]}" \
        "${HOST}/api/companies/${CID}/issues?q=${ident}&limit=1" \
    | python3 -c "
import json,sys
try:
    d=json.load(sys.stdin)
    for i in d:
        if i.get('identifier')=='${ident}':
            print(i.get('id',''))
            break
except Exception:
    pass
" 2>/dev/null)
  if [ -z "$IID" ]; then
    echo "  warn: could not resolve ${ident}" >&2
    continue
  fi
  IDMAP[$ident]=$IID
done

if [ "${#IDMAP[@]}" -eq 0 ]; then
  echo "no issues resolved — nothing to post" >&2
  exit 3
fi

echo "→ posting to ${#IDMAP[@]} issue(s)…"
for ident in "${!IDMAP[@]}"; do
  IID="${IDMAP[$ident]}"
  jq -n --arg body "$BODY" '{body:$body}' > /tmp/post-golden-$IID.json
  CODE=$(curl -sS -o /tmp/post-golden-$IID.resp -w '%{http_code}' \
    -X POST -H 'Content-Type: application/json' \
    "${AUTH_ARGS[@]}" \
    --max-time 10 \
    "${HOST}/api/issues/${IID}/comments" \
    --data @/tmp/post-golden-$IID.json)
  if [ "$CODE" = "201" ] || [ "$CODE" = "200" ]; then
    echo "  ✓ ${ident}  (HTTP $CODE)"
  else
    echo "  ✗ ${ident}  (HTTP $CODE): $(cat /tmp/post-golden-$IID.resp | head -c 200)"
  fi
done

echo "done."
