# Chore Script: `scripts/chore-frozen-golden-snapshot.sh`

**Status:** spec (implementation landed in same PR)
**Author:** opencode + board
**Date:** 2026-08-09
**Applies to:** AGENTS.md §12 (Golden Snapshot Branch Workflow)

## Why this exists

The procedure in AGENTS.md §12 is multi-step manual: `git checkout`, `find . -delete`, `rsync`, `git add -f dist/`, `commit`, `push`, `gh api` for protection, then announce. Each step is error-prone if the operator is tired, distracted, or running it for the 50th time. Worse, the per-step failure modes are not symmetric — a `git push` that succeeds but an `rsync` that silently skipped a file goes unnoticed.

This chore script:

1. Encapsulates the entire procedure into a single command.
2. Adds a **defensive backup** before any change.
3. Adds pre-flight checks that fail fast.
4. Adds a `--dry-run` mode so the operator can preview every action.
5. Adds a lock file so two concurrent runs cannot corrupt the mods repo.
6. Adds per-step rollback hints so the operator can recover from any failure.

## What it does

The script runs these phases in order, with a defensive backup at the start and a verified branch protection at the end:

```
Phase 0  Defensive backup                 (writes to /home/sirrus/pre-golden-backup-<ts>/)
Phase 1  Pre-flight checks                (source HEAD, mods repo, tools, disk space, auth)
Phase 2  Branch checkout / create         (default: from previous canonical frozen)
Phase 3  Wipe mods working tree
Phase 4  rsync from source                (with AGENTS.md §12 excludes)
Phase 5  Generate GOLDEN-SNAPSHOT.md      (extends the table, marks new branch canonical)
Phase 6  git add -A + force-add dist/
Phase 7  git commit + push + branch protection
Phase 8  Verify branch protection         (test push rejected with GH006)
Phase 9  Run post-golden-snapshot.sh      (announce to paperclip issues)
```

On any failure the script exits non-zero with a message pointing at the failing phase. The defensive backup is the recovery path.

## Inputs

```
scripts/chore-frozen-golden-snapshot.sh [options]

  --branch NAME        Branch to create/checkout (default: golden-frozen-<UTC>.HHMM)
  --parent BRANCH      Parent branch (default: previous canonical frozen, auto-detected)
  --source PATH        Source worktree (default: ~/paperclip-btcaaaaa-main)
  --mods PATH          Mods repo (default: ~/paperclip-mods)
  --backup-dir PATH    Where to write the defensive backup (default: ~/pre-golden-backup-<ts>)
  --allow-dirty        Allow source tree to have uncommitted changes
  --allow-downgrade    Allow pushing to a non-frozen branch (default: only frozen allowed)
  --skip-push          Commit locally but do not push
  --skip-protect       Skip branch protection (use only for --allow-downgrade)
  --skip-announce      Skip the post-golden-snapshot.sh announce step
  --dry-run            Print every action; do not execute any
  --help               Show usage
```

## Outputs

- **A new branch on `Stack-Alerts/PaperClip_Mods`** (immutable, branch-protected for `-frozen-`).
- **A `GOLDEN-SNAPSHOT.md`** at the branch root with the new branch as canonical.
- **Comments on every issue in `$PAPERCLIP_GOLDEN_NOTIFY_ISSUES`** (default: `BTCAAAAA-41560 BTCAAAAA-41561 BTCAAAAA-41562 BTCAAAAA-41563 BTCAAAAA-41564 BTCAAAAA-41565`).
- **A backup at `--backup-dir`** (default: `~/pre-golden-backup-<UTC>`) with:
  - `paperclip-btcaaaaa-main/` — verbatim rsync of the source tree
  - `paperclip-mods.bundle` — git bundle of all mods branches before any change
  - `paperclip-mods-new-branch.tar.gz` — clean HEAD of the new branch (after push)
  - `system-env/` — `/etc/fstab`, `/etc/sysctl.d/*`, `/etc/cron.d/*`, relevant systemd units
  - `paperclip-instance/` — `.paperclip/config.json`, `db/postmaster.opts`, worktree siblings (excluding the live DB unless `--include-db` is passed)
  - `BACKUP-MANIFEST.md` — restore procedure

## Safety guarantees

1. **No destructive step runs before its backup.** Phase 0 finishes before Phase 3 even starts.
2. **Pre-flight checks fail fast.** If the source tree is dirty (without `--allow-dirty`), the mods repo is unreachable, or `gh` auth fails, the script exits 1 before any change.
3. **Dry-run by default for first-time users.** The script logs every action it would take. `--dry-run` is the default if `$CHORE_DRY_RUN` is set in the environment.
4. **Lock file prevents concurrent runs.** `/tmp/chore-frozen-golden-snapshot.lock` is acquired with `flock`. Stale locks (>24 h) are auto-removed.
5. **Per-step rollback hints.** Every phase prints the exact `git`/`rsync` command to undo itself.
6. **Branch protection is auto-applied.** For `golden-frozen-*` branches, the script applies the same protection used previously (admin enforcement, 1 required review, no force-push, no deletion, linear history).
7. **Verification.** After protection, a dummy commit is created and pushed; the script checks the push is rejected with `GH006` and then resets that commit locally.

## Failure modes

| Phase | Failure | Recovery |
|---|---|---|
| 0 | Backup runs out of disk | Increase `--backup-dir` to a volume with space; backup is best-effort |
| 1 | Pre-flight fails | Fix the flagged issue and rerun |
| 3 | Wipe succeeds, rsync fails | `rsync -a /home/sirrus/pre-golden-backup-*/paperclip-btcaaaaa-main/ ~/paperclip-btcaaaaa-main/` to restore; mods repo has `.git` still intact |
| 5 | GOLDEN-SNAPSHOT.md generation fails | Run `git restore --staged GOLDEN-SNAPSHOT.md GOLDEN-SNAPSHOT.md.bak` to recover the previous version |
| 7 | Push fails (auth/branch protection) | Inspect ; no state to roll back (mods repo is still on previous branch) |
| 8 | Protection fails | `git reset --hard HEAD~1` to drop the local commit; rerun with `--skip-protect` to retry |
| 9 | Announce fails | The branch is already live; rerun `scripts/post-golden-snapshot.sh` manually with the same args |

## Companion script

The chore script calls `scripts/post-golden-snapshot.sh` for Phase 9. That script:

- Validates the new branch is on the remote
- Resolves issue identifiers to UUIDs
- POSTs a `New canonical golden snapshot` comment to each
- Honors `$PAPERCLIP_GOLDEN_NOTIFY_ISSUES` to extend the notify list

Both scripts must be in `~/paperclip-btcaaaaa-main/scripts/` for the chore script to find them.

## When to run this

Only when the user explicitly asks. The procedure is for:

- Periodic snapshots (every 1-2 weeks, manually requested)
- Pre-release snapshots (paperclip version bumps)
- Post-incident snapshots (after a server crash, before clean-up)
- Disaster recovery (when the worktree on disk has been damaged)

Per AGENTS.md §12, this is **never automatic**. The github-actions auto-bump bot does not touch these branches.

## What it does NOT do

- Does not modify `AGENTS.md` or `paperclip-btcaaaaa-main/.paperclip/`. Those are separate concerns.
- Does not amend/replace existing frozen golden branches. To "update" a frozen, create a new one (the old one is immutable).
- Does not touch the worktree DB (`~/.paperclip-worktrees/.../db/`). The DB is not in the git branch.
- Does not push to forks. It only pushes to `Stack-Alerts/PaperClip_Mods` (the canonical recovery fork).
- Does not handle the `--no-upload` flag for `recovery.sh` — paperclip DB snapshots are taken separately via `recovery.sh snapshot`.
