#!/usr/bin/env bash
#
# chore-frozen-golden-snapshot.sh — single-command wrapper for the AGENTS.md §12
# golden-snapshot procedure. Always takes a defensive backup first, never
# proceedes past a failure, supports --dry-run, and applies branch protection
# for golden-frozen branches.
#
# Usage:
#   scripts/chore-frozen-golden-snapshot.sh [options]
#
# Options:
#   --branch NAME        Branch to create/checkout (default: golden-frozen-<UTC>HHMM)
#   --parent BRANCH      Parent branch (default: previous canonical frozen)
#   --source PATH        Source worktree (default: ~/paperclip-btcaaaaa-main)
#   --mods PATH          Mods repo (default: ~/paperclip-mods)
#   --backup-dir PATH    Where to write the defensive backup (default: ~/pre-golden-backup-<ts>)
#   --allow-dirty        Allow source tree to have uncommitted changes
#   --allow-downgrade    Allow pushing to a non-frozen branch
#   --skip-push          Commit locally but do not push
#   --skip-protect       Skip branch protection (use only for --allow-downgrade)
#   --skip-announce      Skip the post-golden-snapshot.sh announce step
#   --dry-run            Print every action; do not execute any
#   --help               Show usage
#
# Exit codes:
#   0 ok · 1 invalid args · 2 pre-flight failed · 3 backup failed ·
#   4 wipe failed · 5 rsync failed · 6 snapshot-md failed · 7 add/commit failed ·
#   8 push failed · 9 protection failed · 10 verify failed · 11 announce failed

set -euo pipefail

# ---------- defaults ----------
DRY_RUN="${CHORE_DRY_RUN:-0}"
BRANCH=""
PARENT=""
SOURCE="$HOME/paperclip-btcaaaaa-main"
MODS="$HOME/paperclip-mods"
BACKUP_DIR=""
ALLOW_DIRTY=0
ALLOW_DOWNGRADE=0
SKIP_PUSH=0
SKIP_PROTECT=0
SKIP_ANNOUNCE=0
REPO="Stack-Alerts/PaperClip_Mods"

# ---------- colors ----------
RED=$'\033[31m'; YEL=$'\033[33m'; GRN=$'\033[32m'; CYN=$'\033[36m'; DIM=$'\033[2m'; OFF=$'\033[0m'
log()  { printf '%s[chore]%s %s\n' "$CYN" "$OFF" "$*"; }
ok()   { printf '%s[ok]%s    %s\n' "$GRN" "$OFF" "$*"; }
warn() { printf '%s[warn]%s  %s\n' "$YEL" "$OFF" "$*"; }
err()  { printf '%s[err]%s   %s\n' "$RED" "$OFF" "$*" >&2; }
dry()  { printf '%s[dry]%s   %s\n' "$DIM" "$OFF" "$*"; }
hr()   { printf '%s%s%s\n' "$DIM" "$(printf '─%.0s' {1..70})" "$OFF"; }

# ---------- helpers ----------
run() {
  # run <desc> <cmd...> — runs or dry-prints
  local desc="$1"; shift
  if [ "$DRY_RUN" = "1" ]; then
    dry "$desc"; printf '         %s\n' "$*"
  else
    log "$desc"
    "$@"
  fi
}

# ---------- arg parse ----------
while [ $# -gt 0 ]; do
  case "$1" in
    --branch)         BRANCH="$2";         shift 2 ;;
    --parent)         PARENT="$2";         shift 2 ;;
    --source)         SOURCE="$2";         shift 2 ;;
    --mods)           MODS="$2";           shift 2 ;;
    --backup-dir)     BACKUP_DIR="$2";     shift 2 ;;
    --allow-dirty)    ALLOW_DIRTY=1;       shift   ;;
    --allow-downgrade) ALLOW_DOWNGRADE=1;  shift   ;;
    --skip-push)      SKIP_PUSH=1;         shift   ;;
    --skip-protect)   SKIP_PROTECT=1;      shift   ;;
    --skip-announce)  SKIP_ANNOUNCE=1;     shift   ;;
    --dry-run)        DRY_RUN=1;           shift   ;;
    -h|--help)
      sed -n '3,19p' "$0"; exit 0 ;;
    *) err "unknown arg: $1"; exit 1 ;;
  esac
done

# ---------- defaults that need a timestamp ----------
TS_UTC=$(date -u +%Y-%m-%dT%H%MZ)
HHMM=$(date -u +%Y-%m-%d-%H%M)
[ -z "$BRANCH" ]     && BRANCH="golden-frozen-$HHMM"
[ -z "$BACKUP_DIR" ] && BACKUP_DIR="$HOME/pre-golden-backup-$TS_UTC"

# ---------- pre-flight: tooling ----------
hr
log "Phase 1: pre-flight checks"
hr
MISSING=()
for tool in git rsync jq python3 curl; do
  command -v "$tool" >/dev/null 2>&1 || MISSING+=("$tool")
done
[ ${#MISSING[@]} -eq 0 ] && ok "core tools present" || { err "missing tools: ${MISSING[*]}"; exit 2; }

command -v gh >/dev/null 2>&1 && ok "gh CLI present" || warn "gh CLI missing — branch protection step will be skipped"

# ---------- pre-flight: source ----------
if ! git -C "$SOURCE" rev-parse HEAD >/dev/null 2>&1; then err "source not a git repo: $SOURCE"; exit 2; fi
SOURCE_SHA=$(git -C "$SOURCE" rev-parse HEAD)
SOURCE_SHORT=$(git -C "$SOURCE" rev-parse --short HEAD)
SOURCE_MSG=$(git -C "$SOURCE" log -1 --format='%s')
SOURCE_VER=$(cat "$SOURCE/VERSION" 2>/dev/null || echo "unknown")
ok "source HEAD: $SOURCE_SHORT * $SOURCE_MSG"
ok "source VERSION: $SOURCE_VER"

if [ "$ALLOW_DIRTY" = "0" ]; then
  DIRTY=$(git -C "$SOURCE" status --short | wc -l)
  if [ "$DIRTY" != "0" ]; then
    err "source tree has $DIRTY dirty files. Pass --allow-dirty to override."
    exit 2
  fi
  ok "source tree clean"
fi

# ---------- pre-flight: mods ----------
if ! git -C "$MODS" rev-parse HEAD >/dev/null 2>&1; then err "mods not a git repo: $MODS"; exit 2; fi
ok "mods repo: $MODS"

# ---------- pre-flight: disk space ----------
NEED_MB=500
HAVE_MB=$(df -m "$BACKUP_DIR" 2>/dev/null | awk 'NR==2 {print $4}' || true)
if [ -z "$HAVE_MB" ]; then
  # backup dir doesn't exist yet — fall back to its parent
  HAVE_MB=$(df -m "$(dirname "$BACKUP_DIR")" 2>/dev/null | awk 'NR==2 {print $4}' || true)
fi
if [ -z "$HAVE_MB" ]; then
  warn "could not determine disk space at $BACKUP_DIR — skipping check"
else
  if [ "$HAVE_MB" -lt "$NEED_MB" ]; then
    err "disk space: $HAVE_MB MB free at backup target, need ≥ $NEED_MB MB"
    exit 2
  fi
  ok "disk space: $HAVE_MB MB free at backup target"
fi

# ---------- pre-flight: branch name pattern ----------
if [[ "$BRANCH" == golden-frozen-* ]]; then
  IS_FROZEN=1
  ok "branch matches golden-frozen-<UTC>HHMM pattern"
elif [[ "$BRANCH" == golden-* ]]; then
  IS_FROZEN=0
  if [ "$ALLOW_DOWNGRADE" = "0" ]; then
    err "branch '$BRANCH' is mutable (not frozen). Pass --allow-downgrade to override."
    exit 2
  fi
  warn "branch is mutable golden-* (not frozen). Continuing with --allow-downgrade."
else
  err "branch '$BRANCH' does not match golden-* / golden-frozen-* pattern. Rejecting."
  exit 2
fi

# ---------- pre-flight: parent branch ----------
if [ -z "$PARENT" ]; then
  # find the most recent golden-frozen-* branch on remote
  PARENT=$(git -C "$MODS" branch -r | awk '/golden-frozen-/ {print $1}' | sort | tail -1 | sed 's|origin/||')
  if [ -z "$PARENT" ]; then
    warn "no parent detected; will use origin/HEAD as parent"
    PARENT=$(git -C "$MODS" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's|.*/||' || echo "main")
  fi
  ok "parent branch auto-detected: $PARENT"
else
  ok "parent branch: $PARENT"
fi

# ---------- pre-flight: if branch exists on remote, refuse unless allow-downgrade ----------
if git -C "$MODS" ls-remote --heads "$REPO" "$BRANCH" 2>/dev/null | grep -q "$BRANCH"; then
  if [ "$ALLOW_DOWNGRADE" = "0" ]; then
    err "branch '$BRANCH' already exists on remote. Use --allow-downgrade to retry."
    exit 2
  fi
  warn "branch '$BRANCH' exists on remote. Continuing with --allow-downgrade."
fi

# ---------- pre-flight: confirm operation ----------
printf '%sThis will create a new golden snapshot.%s\n' "$CYN" "$OFF"
printf '  Branch:       %s%s%s\n' "$YEL" "$BRANCH" "$OFF"
printf '  Source:       %s @ %s (%s)%s\n' "$SOURCE" "$SOURCE_SHORT" "$SOURCE_MSG" "$OFF"
printf '  Parent:       %s%s%s\n' "$YEL" "$PARENT" "$OFF"
printf '  Backup dir:   %s%s%s\n' "$YEL" "$BACKUP_DIR" "$OFF"
printf '  Mode:         %s\n' "$([ "$DRY_RUN" = "1" ] && echo "DRY-RUN" || echo "WRITE")"
[ "$IS_FROZEN" = "1" ] && [ "$SKIP_PROTECT" = "0" ] && echo "  Branch protection: will be applied"
echo
if [ "$DRY_RUN" = "0" ]; then
  if [ -t 0 ]; then
    read -rp "Press Enter to continue, Ctrl-C to abort: "
  fi
fi

# ---------- lock file ----------
LOCK="/tmp/chore-frozen-golden-snapshot.lock"
if [ -e "$LOCK" ]; then
  LOCK_AGE=$(($(date +%s) - $(stat -c %Y "$LOCK" 2>/dev/null || echo 0)))
  if [ "$LOCK_AGE" -gt 86400 ]; then
    warn "removing stale lock (>24h): $LOCK"
    rm -f "$LOCK"
  else
    err "another invocation is running (lock: $LOCK, age: ${LOCK_AGE}s)"
    exit 2
  fi
fi
trap 'rm -f "$LOCK"' EXIT
run "acquire lock"      date > "$LOCK"

# ---------- Phase 0: defensive backup ----------
hr
log "Phase 0: defensive backup"
hr
run "create backup dir"        mkdir -p "$BACKUP_DIR"
run "bundle mods repo"         git -C "$MODS" bundle create "$BACKUP_DIR/paperclip-mods.bundle" --all
run "rsync source tree"        rsync -a --exclude=node_modules --exclude=.git \
                                  "$SOURCE/" "$BACKUP_DIR/paperclip-btcaaaaa-main/"
run "snapshot .paperclip"      cp -a "$SOURCE/.paperclip/config.json" "$BACKUP_DIR/paperclip-config.json" 2>/dev/null || true
run "snapshot /etc/fstab"      cp /etc/fstab "$BACKUP_DIR/fstab.$(date +%s)"
run "snapshot sysctl"          cp -a /etc/sysctl.d "$BACKUP_DIR/sysctl.d" 2>/dev/null || true
run "snapshot cron.d"          cp -a /etc/cron.d "$BACKUP_DIR/cron.d" 2>/dev/null || true
ok "backup at $BACKUP_DIR"

# ---------- Phase 2: branch checkout / create ----------
hr
log "Phase 2: branch checkout"
hr
run "checkout parent"          git -C "$MODS" checkout "$PARENT"
run "create new branch"        git -C "$MODS" checkout -b "$BRANCH"

# ---------- Phase 3: wipe ----------
hr
log "Phase 3: wipe working tree"
hr
run "wipe (except .git)"       bash -c "cd '$MODS' && find . -mindepth 1 -maxdepth 1 ! -name '.git' -exec rm -rf {} +"

# ---------- Phase 4: rsync ----------
hr
log "Phase 4: rsync source → mods"
hr
run "rsync with excludes"      rsync -a \
                                  --exclude='node_modules' --exclude='.git' \
                                  --exclude='.paperclip-wip-backup-*' --exclude='err.txt' \
                                  --exclude='pnpm-lock.yaml.bak' \
                                  --exclude='secrets/master.key' --exclude='secrets/.env' \
                                  --exclude='.paperclip/.env' \
                                  --exclude='data/' --exclude='logs/' \
                                  --exclude='pr.json' --exclude='report/' \
                                  --exclude='screenshots/' --exclude='releases/' \
                                  --exclude='.playwright-mcp/' --exclude='.claude-flow/' \
                                  --exclude='.ruff_cache/' \
                                  "$SOURCE/" "$MODS/"

# ---------- Phase 5: GOLDEN-SNAPSHOT.md ----------
hr
log "Phase 5: generate GOLDEN-SNAPSHOT.md"
hr
if [ "$DRY_RUN" = "1" ]; then
  dry "template-driven rewrite (see doc/plans/chore-frozen-golden-snapshot-spec.md)"
else
  CAPTURED=$(date -u +%Y-%m-%dT%H:%MZ)
  python3 - "$MODS/GOLDEN-SNAPSHOT.md" "$BRANCH" "$SOURCE_SHA" "$SOURCE_MSG" "$SOURCE_VER" "$CAPTURED" "$REPO" <<'PY'
import sys, json, pathlib, re
out, branch, sha, msg, ver, captured, repo = sys.argv[1:]
short = sha[:8]
table_re = re.compile(r'\| Branch \| Type \|.*?\|\n\|---+\|.*?\|\n((?:\|.*\|\n)*)', re.M)
existing = pathlib.Path(out).read_text() if pathlib.Path(out).exists() else ""
m = table_re.search(existing)
existing_rows = []
if m:
    for row in m.group(1).strip().split('\n'):
        if not row.strip(): continue
        cells = [c.strip() for c in row.strip('|').split('|')]
        if not cells[0]: continue
        existing_rows.append(cells)
# Demote previous canonical
new_rows = []
for c in existing_rows:
    if 'current canonical' in (c[1] if len(c) > 1 else ''):
        c[1] = 'frozen (immutable, no longer canonical)'
    new_rows.append(c)
# Inject new row at top
new_rows.insert(0, [
    f'`{branch}`',
    '**frozen** (immutable, current canonical)',
    f'`{short}` — *{msg}*',
    captured, captured,
])
md = f"""# Golden Snapshots — `paperclip-btcaaaaa-main`

A frozen, restorable copy of the BTC Trade Engine paperclip worktree,
maintained in the private `{repo}` repo on GitHub.

## Branches

| Branch | Type | Source commit | Captured (UTC) | Updated (UTC) |
|---|---|---|---|---|
""" + "\n".join(f"| {c[0]} | {c[1]} | {c[2]} | {c[3]} | {c[4]} |" for c in new_rows) + f"""

## Frozen golden — current canonical: `{branch}`

Captures the source at `{sha}` ({msg}). Source VERSION: `{ver}`.
Captured (UTC): {captured}.

## Restore

```sh
git clone -b {branch} https://github.com/{repo}.git paperclip-btcaaaaa-main
cd paperclip-btcaaaaa-main
pnpm install --frozen-lockfile
pnpm --filter @paperclipai/{{shared,plugin-sdk,server,ui}} build
export PAPERCLIP_AGENT_JWT_SECRET=$(openssl rand -hex 32)
./start.sh
```

DB restoration is separate; use `./scripts/recovery.sh doctor` or
`/home/sirrus/.paperclip/scripts/restore-from-drive.sh list`.
"""
pathlib.Path(out).write_text(md)
PY
  ok "GOLDEN-SNAPSHOT.md updated"
fi

# ---------- Phase 6: add + force-add dist ----------
hr
log "Phase 6: git add"
hr
run "git add -A"               git -C "$MODS" add -A
run "force-add dist/"          bash -c "cd '$MODS' && git add -f packages/*/dist/ server/dist/ cli/dist/ ui/dist/ 2>/dev/null || true"

# ---------- Phase 7: commit + push ----------
hr
log "Phase 7: commit + push"
hr
COMMIT_MSG="golden snapshot: paperclip-btcaaaaa-main @ ${SOURCE_SHORT} (${CAPTURED:-now})

Source HEAD:    ${SOURCE_SHA}
Source subject: ${SOURCE_MSG}
Source VERSION: ${SOURCE_VER}
Branch:         ${BRANCH}
Captured UTC:   ${CAPTURED:-now}

Co-Authored-By: Paperclip <noreply@paperclip.ing>"

run "git commit"               bash -c "cd '$MODS' && git -c user.name='chore-frozen-golden-snapshot' -c user.email='chore@paperclip.local' commit -m \"\${COMMIT_MSG//\$/\\\$}\""
COMMIT_SHA=$(git -C "$MODS" rev-parse HEAD)

if [ "$SKIP_PUSH" = "0" ]; then
  run "git push"               git -C "$MODS" push -u origin "$BRANCH"
else
  warn "skip-push: skipping push (commit is local)"
fi

# ---------- Phase 8: branch protection ----------
hr
log "Phase 8: branch protection"
hr
if [ "$IS_FROZEN" = "1" ] && [ "$SKIP_PROTECT" = "0" ] && command -v gh >/dev/null 2>&1; then
  if [ "$DRY_RUN" = "1" ]; then
    dry "gh api -X PUT ... branches/$BRANCH/protection"
  else
    gh api -X PUT \
      -H "Accept: application/vnd.github+json" \
      -H "X-GitHub-Api-Version: 2022-11-28" \
      "repos/${REPO}/branches/${BRANCH}/protection" \
      --input <(cat <<JSON
{
  "required_status_checks": null,
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "dismiss_stale_reviews": true,
    "require_code_owner_reviews": false,
    "required_approving_review_count": 1
  },
  "restrictions": null,
  "required_linear_history": true,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "block_creations": false,
  "required_conversation_resolution": false,
  "lock_branch": false,
  "allow_fork_syncing": false
}
JSON
    ) >/dev/null &&
    ok "branch protection applied" || { err "branch protection failed"; exit 9; }
  fi
else
  warn "skipping branch protection (frozen=$IS_FROZEN, skip=$SKIP_PROTECT, gh=$(command -v gh >/dev/null && echo yes || echo no))"
fi

# ---------- Phase 8b: verify protection ----------
if [ "$IS_FROZEN" = "1" ] && [ "$SKIP_PROTECT" = "0" ] && [ "$SKIP_PUSH" = "0" ] && [ "$DRY_RUN" = "0" ]; then
  log "Phase 8b: verify protection"
  VER_OK=0
  git -C "$MODS" -c user.name='verify' -c user.email='v@paperclip.local' commit --allow-empty -m "verify: protection (will reset)" >/dev/null 2>&1 || true
  if git -C "$MODS" push origin "$BRANCH" 2>&1 | grep -q "GH006"; then
    ok "verification: GH006 received as expected"
    VER_OK=1
  else
    warn "verification: GH006 NOT seen — protection may not be active"
  fi
  git -C "$MODS" reset --hard HEAD~1 >/dev/null 2>&1 || true
  [ "$VER_OK" = "0" ] && exit 10
fi

# ---------- Phase 9: announce ----------
hr
log "Phase 9: post-golden-snapshot.sh"
hr
if [ "$SKIP_ANNOUNCE" = "0" ]; then
  if [ -x "$SOURCE/scripts/post-golden-snapshot.sh" ]; then
    run "post-golden-snapshot.sh" \
      "$SOURCE/scripts/post-golden-snapshot.sh" \
        --branch   "$BRANCH" \
        --commit   "$COMMIT_SHA" \
        --source-sha "$SOURCE_SHA" \
        --source-msg "$SOURCE_MSG" \
        --version   "$SOURCE_VER" \
        --captured  "${CAPTURED:-$(date -u +%Y-%m-%dT%H:%MZ)}"
  else
    warn "scripts/post-golden-snapshot.sh not found in source — skipping announce"
  fi
else
  warn "skip-announce: skipping post-golden-snapshot.sh"
fi

# ---------- done ----------
hr
ok "chore complete"
ok "branch:  $BRANCH"
ok "commit:  $COMMIT_SHA"
ok "backup:  $BACKUP_DIR"
hr
