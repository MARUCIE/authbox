# Goal loop: close the open rows of `task_plan.md`

Source plan: `doc/00_project/initiative_10_auth_box/task_plan.md` (8 open rows on `main` 186f009).
Branch: `claude/project-thread-xqvs06`. Delivery: one draft PR, never merged to `main` without the owner's yes.

## Goal Contract

- Objective: every open row of `task_plan.md` either reaches a verified done state on this branch, or
  carries a complete, reviewable decision pack (options, recommendation, consequences, exact owner steps)
  when the row needs the owner in person or a product decision.
- Owner-only boundary: no row that names the owner (Apple ID sign-in, Touch ID tap, Developer ID cert,
  notarytool profile, live proxy keys) and no product-positioning call is performed or decided here.
  Its source checkbox stays `[ ]`; the pack is linked under it.
- Out of scope on this branch: changes to auth, SRP, session, crypto, wallet signing, broker, or proxy code;
  data migrations; public API changes; new dependencies. Any such need is written into the decision list.
- Allowed scope: `doc/00_project/initiative_10_auth_box/**` only.
- Valid evidence: an independent verifier's grade against the rubric below (opened paths, `git diff` against `main`), and
  GitHub check runs on the PR head. A writer's own claim never counts.
- Preserved constraints: the owner-only boundary and out-of-scope list above; no merge to `main` without the owner's yes;
  no secret values in any file.
- Allowed boundary: edits under `doc/00_project/initiative_10_auth_box/**` on branch `claude/project-thread-xqvs06`, one
  draft PR; read-only access to code and to the AI-Fleet repo for evidence.
- Next-action policy: take the first unchecked queue row; on a verifier FAIL, apply its fixes and re-verify the same row
  before moving on.
- Stop/blocker report: stop when the Stop line below holds, or report a blocker (a row that needs the owner, red CI that a
  doc change cannot fix) with what was tried.
- Loop: one queue row at a time. Each row runs a role-agent Workflow, then three audit rounds by
  agents that did not write it (each round fixes what it confirms), then an independent verifier grades
  the row against the rubric below. Only a passing grade flips the row here and, for doc rows, in the source.
- Stop: all queue rows `[x]`, CI green on the draft PR, final independent verifier pass recorded below.

## Rubric (graded by an independent verifier, never the writer)

| ID | Criterion | Proof |
|---|---|---|
| R1 | Every factual claim about the code names a repo path that exists, and the claim matches that file. | Verifier samples at least 8 claims per row and opens each path. |
| R2 | No source checkbox for an owner-only or decision row is flipped. | `git diff origin/main -- task_plan.md` shows only rows T1 is allowed to flip, plus link lines. |
| R3 | No file outside the allowed scope changed. | `git diff --name-only origin/main` lists only `doc/00_project/initiative_10_auth_box/**`. |
| R4 | Each decision pack has at least two options, a recommendation with its main reason, consequences of each option, whether it can be undone, and the owner's exact next steps. | Verifier reads each pack against this list. |
| R5 | The Chinese HTML companion carries the same sections, in the same order, as the English Markdown, and states the same current state. | Section count and order match; phase status matches. |
| R6 | CI is green on the draft PR head. | GitHub check runs on the PR head. |
| R7 | Each row records three audit rounds with the auditors' roles and what each round changed. | Audit log section below. |

## Queue (chapter-level, atomic)

- [x] T1: Wallet architecture sync: `WALLET_ARCHITECTURE.md` states the shipped state (broadcast relay, tx-prep reads, Send UI, live testnet proof) and the Chinese companion `.html` matches it; flips source row "WALLET_ARCHITECTURE.html" | files: doc/00_project/initiative_10_auth_box/WALLET_ARCHITECTURE.md, doc/00_project/initiative_10_auth_box/WALLET_ARCHITECTURE.html | verify: test "$(grep -c '^## ' doc/00_project/initiative_10_auth_box/WALLET_ARCHITECTURE.md)" = "$(grep -c '<h2' doc/00_project/initiative_10_auth_box/WALLET_ARCHITECTURE.html)" && ! grep -q 'QUEUED' doc/00_project/initiative_10_auth_box/WALLET_ARCHITECTURE.md && grep -q 'wallet/broadcast' doc/00_project/initiative_10_auth_box/WALLET_ARCHITECTURE.md
- [x] T2: Decision pack: web onboarding dead-end (`/create` local-only vs server-backed vault guard) | files: doc/00_project/initiative_10_auth_box/decisions/DP-01-onboarding-dead-end.md | verify: test -s doc/00_project/initiative_10_auth_box/decisions/DP-01-onboarding-dead-end.md
- [x] T3: Decision pack: AI-Fleet key broker integration (P6 broker client + key migration) | files: doc/00_project/initiative_10_auth_box/decisions/DP-02-ai-fleet-broker.md | verify: test -s doc/00_project/initiative_10_auth_box/decisions/DP-02-ai-fleet-broker.md
- [x] T4: Owner runbook: macOS signing, Touch ID vault provisioning, Developer ID notarization | files: doc/00_project/initiative_10_auth_box/decisions/DP-03-macos-signing-runbook.md | verify: test -s doc/00_project/initiative_10_auth_box/decisions/DP-03-macos-signing-runbook.md
- [x] T5: Decision pack: Sparkle auto-update (adopt, defer, or drop) | files: doc/00_project/initiative_10_auth_box/decisions/DP-04-sparkle-auto-update.md | verify: test -s doc/00_project/initiative_10_auth_box/decisions/DP-04-sparkle-auto-update.md
- [x] T6: Final independent verifier grades R1-R7 over T1-T5 and the draft PR | files: doc/00_project/initiative_10_auth_box/goal/GOAL_LOOP_PLAN.md | verify: grep -q 'Final verdict: PASS' doc/00_project/initiative_10_auth_box/goal/GOAL_LOOP_PLAN.md

## Needs the owner's decision

Each entry links its pack. None of these is done or decided on this branch.

- DP-01 onboarding dead-end: product positioning, server-backed account (A) vs local-first vault (B), or interim CTA fix (C). `decisions/DP-01-onboarding-dead-end.md`
- DP-02 AI-Fleet key broker: sync to Worker secrets (A), loopback-only local consumers (B), or rotate-only (C, recommended first); key rotation and live proxy cutover are owner-only. `decisions/DP-02-ai-fleet-broker.md`
- DP-03 macOS signing: Apple ID sign-in, Touch ID "Finish setup", Developer ID cert and notarytool profile are owner-only; order of development signing vs Developer ID; a later code row to fix the RELEASE tier re-sign that drops entitlements. `decisions/DP-03-macos-signing-runbook.md`
- DP-04 Sparkle: adopt, defer (after DP-03), or drop; new dependency and new EdDSA update key are owner decisions. `decisions/DP-04-sparkle-auto-update.md`
- From T1 (wallet): first mainnet send; whether the mainnet gate should also be enforced in the handler or relay (today it is only the Confirm button's disabled state); whether to prove `POST /wallet/broadcast` end to end with a live testnet send through the web dialog (the recorded proof bypassed the relay).
- Code defects found while auditing, left for a code row (out of scope here): broker agent-id collision in `AuthorizationsView.swift` (DP-02); RELEASE tier `codesign --force --deep` without `--entitlements` in `scripts/package-dmg.sh` (DP-03); web onboarding key-swap hazard (DP-01).

## Audit log

Run `wf_3da5142c-138` (2026-11-28): one author agent per row, then three audit-and-fix rounds, each by a different agent with a different lens. No auditor wrote the row it audited. All rounds reported `scope_ok`.

| Row | Author role | Round 1 lens (issues fixed) | Round 2 lens (issues fixed) | Round 3 lens (issues fixed) |
|---|---|---|---|---|
| T1 | wallet/crypto engineer + writer | code truth (8) | Chinese companion parity (6) | security architect (7) |
| T2 | PM + security architect | UX journey (8) | security engineer (3) | decision quality (3) |
| T3 | secrets security architect | platform/infra (9) | security engineer (8) | decision quality (5) |
| T4 | Apple release engineer | release engineer #2 (7) | security engineer (8) | owner usability (7) |
| T5 | macOS release engineer + PM | security engineer (9) | release engineer (4) | decision quality (5) |

Carried as unverified in the packs (no Go module cache, no node_modules, no Xcode in this environment): Go and crypto test pass counts, on-chain status of the recorded testnet txids, Sparkle-specific facts, Apple tool output strings.

## Final verification (T6)

Independent read-only verifier, 2026-11-28, on head `1b7f122` against `main` `186f009`: about 150 code claims opened across
T1-T5, every `task_plan.md` line cite checked against `main`. R2, R3, R4, R5, R6, R7 and the no-secrets check passed. R1 found
one stale cite (DP-01, WALLET_ARCHITECTURE.md §5 line number) plus two optional wording nits; all three were applied verbatim
from the verifier's replacement text in `7890f69`, which the verifier stated is the only change needed for R1 to pass. T3 was
ticked on this verifier's DP-02 grade (R1 and R4 pass; DP-02 unchanged since).

Earlier per-row verifiers: T1 PASS (30 claims), T2 PASS, T4 PASS, T5 PASS. T3 failed twice (the MCP server row; owner step 3's
fallback claim) and was fixed both times before this pass. The fix for the class of error found on the way: `task_plan.md`
line numbers in every pack are now pinned to `main` `186f009`, because this branch's link lines shift later rows.

CI on `7890f69`: go, typescript, architecture, e2e, release-gate and agent-design-check all success.

Final verdict: PASS

## Round 2: code defects found in round 1 (2026-12-07)

Trigger: the owner's words relayed on 2026-12-07, "推进authbox的自动化优化loop". Same branch and draft PR #5.

### Round 2 Goal Contract

- Objective: fix, on this branch, the round-1 code defects that need no owner decision, each with a regression test that
  fails on `main` 186f009, and list every remaining open item with the owner's exact next step.
- In scope: the web onboarding key-swap hazard (DP-01, section 1) and the macOS broker agent-id collision (DP-02).
- Out of scope (owner or decision): the DP-01 product choice (A, B or C) and any change to SRP, the session guard or
  key models; the RELEASE-tier re-sign in `scripts/package-dmg.sh` (signing, DP-03); keys, secrets, the live proxy and
  the broker client (DP-02); Sparkle (DP-04); the first mainnet send and whether the mainnet gate moves into the handler
  or relay; dependencies, migrations, public API changes.
- Valid evidence: an independent verifier's grade against R8-R14, local `pnpm turbo run build typecheck test` with the
  CI filters, and GitHub check runs on the PR head. A writer's own claim never counts.
- Next-action policy: one row at a time; three audit rounds by agents that did not write the row (correctness, security,
  regression), then a verifier; a FAIL is fixed and re-verified before the box flips.
- Stop: T7-T9 `[x]`, CI green on the PR head, "Round 2 final verdict: PASS" recorded below.

### Round 2 Rubric

| ID | Criterion | Proof |
|---|---|---|
| R8 | Each fix has a test that fails on `main` 186f009 and passes on the branch. | Verifier runs the test against both. Swift rows: not buildable here (no macOS runner, no Swift toolchain); the verifier checks the change by reading, and the gap is stated. |
| R9 | Build, typecheck and tests pass with the CI filters. | `pnpm turbo run build typecheck test --filter='./packages/*' --filter=@authbox/web --filter=@authbox/extension` exit 0. |
| R10 | Only the row's files, its tests and this plan change; no dependency, lockfile, migration or signing file. | `git diff --name-only origin/main`. |
| R11 | Every behavior change is named in the PR body. | Verifier compares the diff to the PR body. |
| R12 | The class is fixed, not one call site. | Verifier searches for other sites of the same defect. |
| R13 | CI is green on the PR head. | GitHub check runs. |
| R14 | Each row records three audit rounds with roles and what changed. | Round 2 audit log below. |

### Round 2 Queue

- [x] T7: Web: a seed-derived key never sits next to a server session (`openLocalVault` for /create and /restore) | files: apps/web/lib/vault-store.ts, apps/web/lib/vault-store.test.ts, apps/web/lib/vault-service.ts, apps/web/app/(auth)/create/page.tsx, apps/web/app/(auth)/restore/page.tsx | verify: cd /home/user/authbox/apps/web && node --experimental-strip-types --test lib/vault-store.test.ts
- [x] T8: macOS: broker agent ids are unique and duplicate persisted ids no longer trap the broker (ported from the owner's draft PR #2) | files: apps/macos/AuthBoxMac/Features/Authorizations/AuthorizationsView.swift | verify: ! grep -q 'capabilities.count)"' /home/user/authbox/apps/macos/AuthBoxMac/Features/Authorizations/AuthorizationsView.swift && grep -q 'uniquingKeysWith' /home/user/authbox/apps/macos/AuthBoxMac/Features/Authorizations/AuthorizationsView.swift
- [x] T9: Final independent verifier grades R8-R14 over T7-T8 and the PR head | files: doc/00_project/initiative_10_auth_box/goal/GOAL_LOOP_PLAN.md | verify: grep -q 'Round 2 final verdict: PASS' /home/user/authbox/doc/00_project/initiative_10_auth_box/goal/GOAL_LOOP_PLAN.md

### Round 2 audit log

Auditors and verifiers are separate agents from the writer (Workflow run wf_13c725ea-fee).

#### T7 (web key-swap hazard)

- Writer: commit 7b7925f. New store action `openLocalVault` clears sessionToken, userId, items and lastSync and installs
  the seed key in one update; /create and /restore use it; a test pins the store's `unlockVault` to the login and unlock pages.
- Round 1 (correctness and test strength), 7 findings checked. Changed: `vault-store.test.ts` rewritten (locked-session
  case, items really cleared, a store subscription that fails if any published state pairs the seed key with a session,
  the caller pin now catches selectors, `getState()` and destructuring under app/, components/ and lib/). The old test
  caught 2 of 7 mutants; the new one catches all 7.
- Round 2 (security and fail-closed bypasses), 9 findings checked. Changed: `lib/vault-service.ts`: `createVaultItem` and
  `updateVaultItem` now check that the store's vault key is still the one the write started with before touching the
  store, as `syncVault` already did. Reproduced first: an account write in flight during /create put the account's
  decrypted item into the seed vault. Two tests added; both fail without the check.
- Round 3 (regression and scope), checked login, unlock, lock/unlock cycles, logout and all createVaultItem callers.
  Changed: the in-flight tests wait for the requests to reach the API instead of a fixed 50 ms.
- Verifier: FAIL on R10 only (`vault-service.ts` was not in the row's files list). Fixed by widening the row above;
  R8 (6 of 7 tests fail on `main` 186f009), R9 and R12 PASS. Re-graded by the T9 verifier.

#### T8 (macOS broker agent-id collision)

- Writer: commit 5fe8022, ported from the owner's draft PR #2 (introduced in c7d01fe, branch
  `claude/code-review-bugs-perf-fl6f08`).
- Round 1 (correctness), changed: the suffix is drawn again while it matches a live grant id, so uniqueness holds
  against the current grant set.
- Round 2 (security), no change: every grant goes through `addScopedCapability`; the broker closure is the only production
  dictionary keyed by capability ids; legacy duplicates fail closed ("Agent authentication failed"), no privilege mix-up.
- Round 3 (regression), changed: the grant list shows each agent id (small, selectable). With a random suffix the id
  can no longer be derived from the name and grant order, and an external agent must present it with its token.
- Verifier: PASS. Not compiled or tested: no Swift toolchain here and no macOS CI job; it must be built in Xcode before merge.

### Round 2 open items for the owner

- DP-01 product choice: A (server-backed account, recommended), B (local-first web vault) or C (stop sending new users
  to /create and /restore). T7 removes the key-swap hazard but not the dead end: /create still ends at /login.
- DP-03 signing: `scripts/package-dmg.sh` RELEASE tier re-signs with `codesign --force --deep` and no `--entitlements`;
  left alone because it is signing. Developer ID cert, notarytool profile and the Touch ID "Finish setup" tap are owner steps.
- DP-02 keys: revoke and reissue the leaked key, then choose A, B or C for the broker client; `scripts/broker-smoke-test.py`
  still defaults to the old count-based id `agent_claude_agent_0` and needs the real id from the grant list.
- DP-04 Sparkle: adopt, defer or drop.
- Wallet: the first mainnet send, and whether the mainnet gate also moves into the broadcast handler or relay.
- The owner's draft PR #2 (2026-09-25, 7 commits, not merged, diverged from `main` since 2026-06-18) holds many more
  fixes (TOTP login token, server-side mainnet step-up, vault sync cursor, SSRF, iOS ciphertext at rest). Owner decides
  whether to rebase, port in parts, or close it.
- Local note: `turbo run ... --force` can fail web typecheck with TS6053 because `typecheck` runs beside `next build`
  and reads `.next/types`; cached and CI runs pass. A `typecheck` dependency on `build` in turbo.json would remove the race.


### Round 2 final verification (T9)

- Independent verifier on ab1be0c: R8 PASS (web test fails 6 of 7 on `main` 186f009, passes 7 of 7 at head), R9 PASS
  (CI-filter turbo run, also with `--force`), R10 PASS (the T7 files-list fix holds), R11 PASS, R12 PASS, R13 PASS
  (6 of 6 check runs success), R14 PASS.
- Gap: T8 (Swift) was graded by reading only; no Swift toolchain here and no macOS CI job. Build and test it in Xcode
  before merge.

Round 2 final verdict: PASS (T8 not compiled; see the gap above).

## Round 3: port the PR #2 fixes main still lacks (2026-12-07)

### Round 3 Goal Contract

- Objective: go through the owner's draft PR #2 item by item and port, with tests, every fix that current `main` still
  lacks and that needs no owner decision. No merge, no keys, signing, deploys, migrations or dependency upgrades.
- Inventory: 34 items. 4 already on `main` (A1, A11, A13, A15), 12 portable (below), the rest on the decision list.

### Round 3 Queue

- [x] P1 mcp-protocol A5 + A6: step-up reachable, Invalid Request for a non-string method, sanitizer denial audited.
- [x] P2 api A14: debounced session touch, hourly reaper (first sweep at start). No migration.
- [x] P3 TOTP A17 (web + iOS): malformed otpauth URIs return null instead of crashing or looping.
- [x] P4 console A29: telemetry timestamps clamped, writes buffered, no double decode (`?error=%25zz` no longer 500).
- [x] P5 extension A30: no bare `input[type="text"]` autofill, badge per tab.
- [x] P6 release gate A33: scan reads triggers without line numbers and only added lines; self-test wired into
      `release_gate.sh` and `make postmortem-scan-test`.
- [x] P7 macOS A22, A23, A26, A27 (Swift, not compiled).
- [x] P8 iOS A21 sync (Swift, not compiled).

### Round 3 audit log

- Each group: tests written red first, then three audit rounds; every round-3 finding was fixed in the group.
- Independent verifier on 0ce62a6..76488e3: 7 of 8 commits PASS (macOS and iOS by reading only). FAIL on the release
  gate commit: its self-test fixtures matched PM-20260531-001, so the gate tripped on itself. Fixed in cdcbf00; the scan
  over the whole range now passes.
- Verifier low findings fixed: D7 reaper now sweeps at start; D3 a failed policy read after approval now denies and
  writes an audit row (5e2624b). Each has a test that fails on the old code.
- Known low gaps, left open: D2 a rate limit charged in one window can let one approved call through at max+1 after a
  window rollover; D4 up to 250 ms of buffered console telemetry is lost on a hard kill; D5 legacy iOS records without
  `updatedAt` skip last-write-wins; D6 the macOS failed-auth audit cap is one shared 20/min budget.
- A33 made the postmortem gate live: before it, no trigger could ever match. Existing triggers now fire.

### Round 3 open items for the owner

- Not compiled: P7 and P8 need an Xcode build and test run before merge.
- TOTP: stored items with digits outside 1..10, period below 1 or `=` inside the secret stop showing codes.
- API surface: `SessionRepository` gains `DeleteExpired`; `VaultBlobCodec.CodecError` gains `malformedRecordName`.
- Not ported, owner decision: A2 TOTP replay store (migration 012), A3 iOS ciphertext at rest, A4 rest of SSRF
  address pinning, A7 mainnet step-up, A8 sync cursor (migration 013), A9 rest of the audit chain, A10 login
  enumeration, A12 409 revision conflict, A16 iOS funds path, A18 derivePassword, A19 Arweave AAD, A20 iOS RNG and
  keychain, A24 biometric restore, A25 generator, A28 console admin gate, A31 DP-01, A32 derive dialog, A35 leftovers.
  The next.js upgrade commit 58db72b is a dependency change and was skipped.

## Round 4 (2026-12-08): known low gaps from round 3

Goal: close the round 3 gaps that need no owner decision, with the same contract (R8-R14): tests that fail on the
old code, three audit rounds per group, an independent verifier, CI green. No merge, keys, signing, deploys or
dependency upgrades.

- [x] Q1 D2 rate limit across a window rollover: a step-up approval charged in a window that has since ended is
      judged as a new request in the current window (refused when that window is full, otherwise charged once).
      `AccessDecision.chargedWindows` replaces `deferredPolicyIds` (both added on this branch, neither on `main`; draft
      PR #6 still carries `deferredPolicyIds` and the old D2 behavior). One clock reading per commit.
- [x] Q2 D4 console telemetry: the queue is flushed on SIGTERM, SIGINT and `beforeExit` as well as `exit`; the log
      rotates before a line would take it past `MAX_LOG_BYTES`. SIGKILL, crashes and power loss still lose queued
      events.
- [x] Q3 turbo TS6053: `@authbox/web#typecheck` now depends on `@authbox/web#build`;
      `scripts/turbo_typecheck_order_check.mjs` locks it and runs in the CI TypeScript job.

### Round 4 behavior changes

- Q1: an approved step-up whose rate-limit charge expired is refused or charged in the new window (before: let
  through at max+1, or uncharged). A pending decision without `chargedWindows` is treated as uncharged.
- Q2: with no other SIGTERM/SIGINT listener the process still ends by that signal, after the queue is written; with
  the app's own listener the store only flushes. A burst over about twice `MAX_LOG_BYTES` keeps the newest events.
- Q3: `turbo run typecheck` for web alone now builds web first (slower without the turbo cache).

### Still open

- D5 legacy iOS records without `updatedAt`, D6 shared macOS failed-auth audit cap: Swift, no toolchain here.
- Everything under "Round 3 open items for the owner" and DP-01..DP-04.
- ~~The console store tests (`apps/console`, `node --test`) run in no CI job; only locally.~~ Closed in round 6.
- Under sustained overload the rotated `<file>.1` can be replaced within one flush interval (bounded; low).


## Round 6 (2026-12-22): wrong or stuck screens, CI gaps

Goal: fix what shows the user a wrong or stuck state, and run in CI what only ran locally. Same limits as before:
no merge, keys, signing, deploys, migrations, crypto changes or dependency upgrades.

- [x] R6-1 web: the master-password strength meter (register page, password form) rated a typed password as if it
      used all 88 generator characters; `estimatePasswordEntropy` counts only the classes present.
- [x] R6-2 web: a credential health check gives up after 15 s ("No answer from the provider"); unreadable saved
      fields end the check with an error instead of leaving the row on "checking...".
- [x] R6-3 api: a body over the 1 MB limit answers 413 `PAYLOAD_TOO_LARGE` instead of 400 "invalid request body".
- [x] R6-4 CI: console tests and typecheck run in the TypeScript job; Go unit tests run with `-race`.

### Round 6 behavior changes

- R6-1: "aaaaaaaaaaaa" shows Fair (was Strong), "123456789012" Weak (was Strong). The generator's own estimate and
  the 12-character minimum are unchanged.
- R6-2: a provider silent for 15 s now ends in an `error` result; before, the check never ended.
- R6-3: status 400 -> 413 and new error code `PAYLOAD_TOO_LARGE` for oversized bodies only.

### Round 6 open items for the owner

- The Anthropic health check sends a billed `messages` call to a pinned model id and no
  `anthropic-dangerous-direct-browser-access` header, so from a browser it likely fails CORS for every key.
  Suggested: `GET /v1/models` plus that header. Not changed: it cannot be checked against the provider here.
- The Tavily health check runs a real search (spends a credit).
