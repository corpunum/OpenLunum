# Handover

Short, current state for seeding a fresh conversation. Update it in the same commit as the work it describes. [STATUS.md](STATUS.md) is the evidence summary; [AGENTS.md](AGENTS.md) is the working contract. Dated session logs (2026-11-11 to 2026-12-09, including the anchorAtTail A/B, local-worker compaction and handoff stage 0/0b/1 notes) are archived in [research/archive/handoffs/HANDOVER-archive-20261209.md](research/archive/handoffs/HANDOVER-archive-20261209.md); the older hand-off is [HANDOFF-2026-10-16.md](research/archive/handoffs/HANDOFF-2026-10-16.md).

**Rewritten 2026-12-09 from the previous HANDOVER and repo files; items marked (unverified) were not re-checked.**

## 1. Scope and frozen state

- Frozen: protocol 0.6, frames 0.8, contract `lunum-agent/0.19`, identity `lfp:2.1` ([ADR 0025](decisions/0025-contract-freeze-pending-held-out-evidence.md)). Maintenance freezes keep these unchanged.
- Contracts 0.21 / 0.22 are stopped by [ADR 0032](decisions/0032-stop-candidate-contracts-0-21-0-22.md). No coverage-a3-v4 on that design.
- Main CI green at `3e2c1265` (per the session-start handover note; re-check with `gh run list`).
- Trunk-based, single agent. Push direct to main: `ALLOW_MAIN_COMMIT=1` to commit, `ALLOW_MAIN_PUSH=1` to push, after `pnpm verify` and gitleaks.
- unumship is watch-only for this repo (it does not queue OpenLunum pushes).
- Verify: `~/UnumOrchestrator/scripts/lease.sh run heavy-cpu --wait 1800 -- pnpm verify`
- 12-10 08:2x EET: rig reboot ~08:30 (GPU hung since 01:43), ordered by 138. On resume: run ~/rig-ops/bin/handover-check s-openlunum, WAIT for s-infra's 'GPU healthy' before any GPU job; quota 91% until the 10:00 reset, so only needed work. Nothing in flight, tree clean at origin/main. Pending: n=10 pilot (4 more natural handoffs), runbook check before the Agy seed (HANDOVER due 12-10 18:00).
- 12-10 PAUSED (owner order via 138, before 10:00 EET): no subagents, loops, crons or wake timers; tree clean and pushed. Do nothing until the owner or corpunum-138 writes a resume; agy:lead orchestrates. Rollback: every change here is a git commit on main (git revert <sha>); the live Claude Code MCP deploy ~/.local/share/lunum-mcp has its own rollback in item 4 of the 11-12 'Next steps' in research/archive/handoffs/HANDOVER-archive-20261209.md (mv ~/.local/share/lunum-mcp-539c7086 back; verify the dir names before use).
- 12-29 13:1x EET (rig restart; session-spawn resumed this session, taken as the end of the 12-10 pause; no separate owner/138 resume note seen by handover-check). main = de286334, unumship CI green (verdict of 12-13). 20 commits landed on main 12-11..12-13 while paused (mostly packages/eval work, 'Astra 6.3' waves); NOT reviewed by this session. Two unmerged branches with worktrees, not ours, leave them: boost/tool-sweep-20261226 (7ddb46f9) and boost/openlunum-wave10a-20261227 (299611c4), in ~/wt/. No builders running. Open: n=10 handoff pilot (4 more natural handoffs); ask 138 whether this session should review the 12-11..27 work.
- Nothing runs in the background; no leases held. The 12-08 evening quota brake was cancelled by the owner via corpunum-138 (new brake line 96% weekly, reset 12-10 10:00 EET).
- Not mine: Greek / multilingual work is the owner's area. [ADR 0030](decisions/0030-english-pivot-translation-adapters.md): core is English-only with translation adapters.

## 2. Release lines

- 0.19 maintenance line: branch `origin/release/lunum-core-0.19`, tags `lunum-core-0.19.1-sec` (a35aca27), `0.19.2-sec` (5ec8e6a6), `0.19.3-sec` (c40eb89f), `0.19.4-sec` (f3f5805c, = branch tip).
- The branch exists only because OpenUnum's sync gate needs the pin on a remote branch (corpunum-138 exception to trunk-only). At the 0.22 migration: `git push origin --delete release/lunum-core-0.19`; keep the tags. The migration items are backlog U-6902c8cf / U-1e69a5da (unverified status).
- OpenUnum vendors the core by running `lunum-sync-check --update` from a clean checkout; s-openunum does that, not this session. Last known: 0.19.4-sec re-vendor queued in OpenUnum as bff5b84d6 (unverified whether shipped).

## 3. Open items

1. **n=10 handoff pilot.** 6 pilots recorded (2026-11-26..28), 4 more on natural handoffs only. The 12-05 GO supersedes the 11-28 "2 more" decision (confirmed by corpunum-138; the confirmation came over an unverifiable socket, the signed unumbeat BOOST note stands in).
   - Build at each wiki-handoff: `node scripts/lunum-handoff-variant.mjs --dir <handoff dir> --session NAME --transcript T.jsonl --pilot N`
   - Tally rows in `~/.cache/s-openlunum/pilot-handoff-result.md`. Bar and verdict rules: `~/.cache/s-openlunum/prereg-handoff-lunum-20261126.md`.
   - Judge on resume quality. No token claim unless the numbers support it (11-28 fair recompute B/A was 0.97). If equal, keep the plain INDEX and treat Lunum as handoff maintenance.
2. **SCAN-2 round 2 is closed.** 16 of 17 bug highs were already fixed on main; S009 fixed at `86bd8802` (`010fbe6c` plus test). Private details: `~/.cache/luna-scan/s2-refute/by-repo/`.
3. Check unumship / CI green at `86bd8802`; remove worktree `~/OpenLunum-wt/r2-b1` if it still exists (`git worktree list` did not show it on 2026-12-09).
4. Client integrations evidence: [docs/CLIENT_COMPATIBILITY.md](docs/CLIENT_COMPATIBILITY.md), [integrations/README.md](integrations/README.md). Gemini CLI is design only.
5. Production context path: offline replay was NO-GO (0.959x prefill) and local-worker compaction NO-GO; Lunum value is MCP tools/retrieval (corpunum-138, 11-26/12-03). Do not reopen without a new pre-registration.

## 4. How-to

**Freeze refresh** (when `pnpm verify` fails only in `test:source-only-scoring` on frozen-binding drift, e.g. "vN remains frozen historical binding" in `scripts/research/source-only-run-gates.test.mjs`, `served_runtime_changed` in `dist/src/agent-state*.js`):
1. Confirm the failure is only that step and only binding drift (read the verify log).
2. Copy the shape of the latest freeze: `scripts/research/freeze-v37.mjs` (commit `48c58b88`, "v37 maintenance freeze"; earlier v33-v36 on main, v26 on the release branch). Add the new package and its expected drift entries in the gate test the way that commit did.
3. Re-run verify under the lease; expect exit 0. gitleaks, then push with the env vars. Use a generic commit message.

**Cut a 0.19 release-branch tag** (security fixes land on main first):
1. In a separate worktree on `origin/release/lunum-core-0.19`, `git cherry-pick` the main fix commit(s).
2. Run verify under the lease. If only frozen bindings drift, add a freeze on the branch (the 0.19.4-sec cut used a v26 freeze).
3. Tag `lunum-core-0.19.N-sec`, gitleaks, push tag and branch. Tell s-openunum (re-vendor) and s-kpi.

**Re-vendor handoff to s-openunum:** send the sha (tag or pinned commit) after core build and tests pass at that tree under the lease. s-openunum runs `lunum-sync-check --update` from a clean checkout and ships it. If a pin must stay reachable before deploy, keep a local branch until then.

**Measure on OpenUnum traffic without leaking it:**
- Harnesses live in OpenUnum (`scripts/lunum-discourse-measure.mjs`, `scripts/lunum-live-gate.mjs`, `scripts/lunum-prefill-measure.mjs`); this repo never imports OpenUnum code.
- Export read-only into a mode-700 directory outside both repos. Commit aggregates only: counts, token sums, ratios. No message text, session ids or session file paths.
- Commit the pre-registration before the first measurement; record deviations in the results file. Private results stay under `~/.cache/s-openlunum/`.

## 5. Traps

- `packages/core/dist` is not committed. Tests run compiled from `dist`, so build first (`pnpm install --offline --frozen-lockfile`, `pnpm --filter ./packages/core build`). OpenUnum's pin is established against a clean checkout built at the pinned commit.
- Stale `dist/` test files without a source counterpart break `pnpm verify` after switching commits; remove only those files, never a whole `dist/`.
- Git hooks block commits and pushes to main without `ALLOW_MAIN_COMMIT=1` / `ALLOW_MAIN_PUSH=1`.
- Never use `~/main`. Never `pkill` by name. Never read `~/.openunum/secrets*`.
- Public repo: synthetic fixtures only. Run gitleaks before every push. Security fixes get generic commit messages; nothing in the hub or public channels.
- Full suites and builds run under the lease (section 1). Every written time comes from `date` at that moment.
