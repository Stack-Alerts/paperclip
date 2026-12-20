# Closure gate

The closure gate guards agent issue closures. When an **agent** PATCHes an
issue into `done` (or closes it via any request that lands on
`PATCH /api/issues/:id` with `status: "done"`), the gate requires evidence
that the claimed fix is real before the transition is accepted — or, for
issues that genuinely have no commit, an allowlisted no-code marker.

Source of truth: `server/src/services/closure-gate.ts`, wired into the PATCH
handler in `server/src/routes/issues.ts` (the "CAR-214 / BTCAAAAA-41624"
block). Tests: `server/src/__tests__/closure-gate-service.test.ts` and
`server/src/__tests__/issue-closure-gate-routes.test.ts`.

> Note: this runbook was restored for the post-upgrade base of
> `Stack-Alerts/paperclip`. The original upstream design in PR #10529
> (`Signal A/D` verdicts against an always-empty `knownUpstreamShas`) never
> landed; the gate implemented here verifies real git evidence instead.

## Company configuration

Two per-company settings live on the `companies` table (migration `0514`):

| Setting | Type | Default | Meaning |
| --- | --- | --- | --- |
| `closure_gate_fix_sha` | enum `off` \| `advisory` \| `enforce` | `off` | Gate behavior when an agent closes with evidence problems. |
| `closure_gate_no_code_kinds` | text[] allowlist | empty | Kind tokens accepted for the no-code escape hatch. |

Mode semantics:

- **off** — gate is inert; every closure passes (this is the default, so a
  fresh install never blocks anyone).
- **advisory** — failures are logged as warnings and recorded with
  `verificationFailed: true`, but the closure still succeeds.
- **enforce** — any verification failure rejects the PATCH with HTTP 422 and
  details `{ reason, mode }` (`throwIfClosureGateRejected`).

Board/user actors always pass through untouched; the gate only constrains
agent closures. Only the `status → done` transition is gated (no cancellation
gate exists today).

## Verification flow (enforce / advisory)

For an agent closure, the gate combines the request's comment body with the
most recent existing comment on the issue (fallback when the PATCH carries no
comment), then evaluates:

1. **No-code escape hatch** — see below. If honored, verification is skipped
   entirely (`override: "no_code_kind_marker"`).
2. **`Fix-SHA:` extraction** — a line matching
   `Fix-SHA: <40-lowercase-hex>` optionally followed by
   `Fix-Target: <branch>` (default target `main`). A `Fix-Repo: <url>` line
   overrides the workspace repo URL for verification. No Fix-SHA in enforce
   mode rejects with `missing_fix_sha`.
3. **`CTO-Override: skip-verify`** — when this marker is present AND the
   issue has an approved board approval of type `request_board_approval`,
   SHA verification is bypassed (`override: "cto_fix_sha_skip_verify"`).
   Without the linked approval the marker is advisory only and normal
   verification still runs.
4. **Local git verification** — if the execution workspace exposes a local
   path (`providerRef`/`cwd`), `git rev-parse --verify` + `git cat-file -t`
   confirm the SHA exists in the local object database, then an ancestor
   check proves it is reachable as an ancestor of `<repoUrl>@<target>`.
5. **Remote verification** — when no local cwd is usable, the gate fetches
   `<repoUrl>` refs for the target and checks reachability (results cached
   60s per repo+target; sources: `cache`, `fresh`, `ancestor`).

Outcomes (`ClosureGateOutcome`): allowed with `verified` ∈
`local | ancestor | cache | fresh` (and optional `override`/`kind`), or
rejected with `reason` ∈ `missing_fix_sha | unreachable_sha | git_error`.
Advisory mode converts every failure into an allow with
`verificationFailed: true` plus a warning log.

## The no-code escape hatch

Board-only work (Secrets Vault placeholders, configuration changes, UI
affordances, fixture edits) has no commit to cite. Such issues may close via
a `Kind:` marker when **all three** conditions hold:

1. The closure comment contains a line of the form
   `Kind: no-code`, `Kind: data-only`, or `Kind: ui-only` (lowercase only —
   the strict regex rejects legacy uppercase spellings like `Kind: DATA`).
2. The issue title starts with a matching tag from the prefix allowlist
   (`[UI]`, `[DATA]`, `[GAP]`, `[NO-CODE]`, case-insensitive), mapped as
   `[UI] → ui-only`, `[DATA] → data-only`, `[GAP]/[NO-CODE] → no-code`.
3. That kind appears in the company's `closure_gate_no_code_kinds` allowlist.

A title prefix without a matching `Kind:` line, a `Kind:` line that
contradicts the title tag, or an empty allowlist all fall through to normal
Fix-SHA verification (default-deny: markers never weaken the gate).

### Authoring a no-code closure comment

For `[DATA] Rotate Stripe webhook secret`:

```text
Rotated the webhook secret in the Secrets Vault and confirmed delivery via
Secrets Vault placeholders.

Kind: data-only
```

The `Fix-SHA:` path remains the correct tool for code-bearing closures —
fabricated or unpushable SHAs are rejected with `unreachable_sha` /
`git_error`.

## Migration notes (post-upgrade restore)

- Pre-upgrade deployments may still carry company rows with gate settings;
  migration `0514` adds the columns with safe defaults.
- The old fork accepted uppercase kind spellings (`Kind: DATA`). The restored
  implementation is strict-lowercase, so any existing closure-comment
  conventions using uppercase tokens will no longer qualify for the escape
  hatch and fall through to Fix-SHA verification. Normalize titles/markers
  before flipping a company to `enforce`.

## Related documents

- Root `AGENTS.md` doc map — this runbook is listed under "Issue lifecycle /
  closure".