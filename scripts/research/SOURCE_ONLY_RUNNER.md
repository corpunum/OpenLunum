# Source-only Claude Code runner

This is an evaluation client, not a provider in the semantic core. It preserves
the existing public prompt/conventions. It does not qualify Claude Code,
Sonnet, any language, or the parser by deterministic tests alone.

Run an actual local MCP handshake without provider calls:

```sh
node scripts/research/run-claude-code-source-only.mjs .git/my-new-preflight --preflight-only
```

Live mode requires a frozen clean checkout and explicit source-only requests,
an exact resolved model ID, an owner-approved total budget, a requested item
ceiling, and a timeout. First run a one-item pilot. Example placeholders below
are not authorization to launch a provider:

```sh
node scripts/research/run-claude-code-source-only.mjs .git/my-new-run \
  --requests path/to/frozen-source-only.jsonl --package path/to/frozen-package.json \
  --model EXACT_REPORTED_CLAUDE_MODEL_ID \
  --total-budget-usd APPROVED_TOTAL --item-budget-usd ITEM_CEILING \
  --timeout-ms 300000 --limit 1
```

Concurrency is one. Item ceilings for all selected requests are reserved before
launch and must sum to at most the total. `--max-budget-usd` is a **requested CLI
ceiling**, not a provider-side financial guarantee. Unknown cost or reported
overrun stops remaining launches and invalidates the run. Do not promise a
hard dollar cap the provider does not enforce. All selected rows, including
not-run rows, remain in the denominator/run ledger.

Preflight defaults to v37 and its declared iteration6 profile; live requires an
explicit package. Resolved IDs use the `claude-*` form and must exactly match
both reported usage IDs and the init event; this is not a model-weight hash or
a claim that the provider exposes immutable weights. All frozen
served artifacts, task/scorer/profile, AJV version and lockfile are checked
before and after execution. V37 is a maintenance freeze of the same contract 0.22: core hardening in several served core modules (agent state, context eligibility, fingerprint, frame registry, semantic invariants and others); it moves those served modules and the frame validator binding. V36 is a maintenance freeze of the same contract 0.22: core hardening in agent-state tamper evidence, retention rollback and lockfile verification; it moves only those three served modules. V35 is a maintenance freeze of the same contract 0.22: core hardening in idempotency keys, context mode selection, circuit recovery and fingerprint support; it moves only those four served modules. V34 is a maintenance freeze of the same contract 0.22: further input-handling hardening in agent-state retention and release provenance; it moves only those two served modules. V33 is a maintenance freeze of the same contract 0.22: further input-handling hardening in agent-state tamper evidence and backup restore; it moves only those two served modules. V32 is a maintenance freeze of the same contract 0.22: input-handling hardening in agent-state tamper evidence, backup restore, the opt-in registry and rollback; it moves only those served modules. V31 is a maintenance freeze of the same contract 0.22: source binding refuses a negated clause when the English source states no negation (experiments/gate-blindspots-v1); it moves only the served source-bound and agent-native modules. V30 is a maintenance freeze of the same contract 0.22: the literal-retention fix ("one" inside number compounds: twenty-one, a hundred and one, one hundred) moves only the served literal-retention module. V29 is a maintenance freeze of the same contract 0.22: the dependency security update (MCP SDK 1.32, zod 4.6, fast-uri 3.1.9 and others; new lockfile hash) and the MCP tool annotations move only the served MCP modules. V28 binds contract 0.22 (decisions/0031: imperatives take kind instruction, no subject, the imperative verb alone in action; served renderer gains generic-en-pivot/0.3; instructions 0.10). V27 binds contract 0.21 (A3, experiments/coverage-a3-v1: bare-string assert.action as a text term, questions with kind question, I/you/we fillers; protocol 0.7, frames 0.9, instructions 0.9); v26 is reserved for ADR 0029. V25 binds contract 0.19 with the renderer fix. V23 binds the same contract 0.19 as v22 and changes only how the contract tool delivers it (compact JSON, because Claude Code persists MCP results above about 50 KB and shows the model a 2 KB preview). V22 binds contract 0.19 (the general source-bound frames, ADR 0024; protocol 0.6, frames 0.8, instructions 0.9). V21 binds the same contract as v20 with the
served discourse module after the path-literal fix (experiments/ambient-discourse-v2).
V20 binds contract0.18 (imperative frames, ADR
0023, on top of v19's inclusive comparison predicates, ADR 0022, on top of v18's EN/EL number words and relative times,
ADR 0020, and the served discourse-record module and its two MCP tools, ADR
0021), and the same closed inventory of every
repository-owned JavaScript file under the served core/MCP trees. An added,
missing, changed or symlinked artifact invalidates that binding. V14's selected
files are legacy/partial; v15's to v19's complete older runtime bindings
are also historical and cannot certify the changed contract0.18 runtime. None
passes the current live gate. This is not
operating-system or dependency supply-chain attestation; installed AJV version
and the dependency lockfile remain separate checks. The actual MCP contract receipt is checked before
provider launch; each provider session must also return a matching contract.
Missing identity, nonzero exit, interrupted/timeout processes, mismatched
sources, malformed/conflicting tool events, and missing costs fail evidence
gates. Canonical parser errors are observations, not independent trust evidence.

Outputs use an exclusively new directory. The exact source, prompt/hash,
requested model, client version, requested budget and timeout are written
before each launch. Complete JSON stream events are flushed during execution;
explicit provider thinking/reasoning blocks are removed and not parsed or
stored. Non-JSON/incomplete lines are represented by hash and byte count rather
than arbitrary prose. These public events are **not** advertised as a byte-exact
private-reasoning transcript. Atomic progress and per-item checkpoints survive
partial runs. An abrupt kill cannot yield a valid final summary; process-group
termination is used on handled interruption/timeouts. Stderr is a local replay
artifact and must be checked for secrets/paths before publication.

Historical rederivation is offline and explicitly non-comparable. It emits
`diagnostic-candidates.jsonl`, not a scoring candidate ledger, and references
the original raw streams rather than nonexistent copies. It cannot
overwrite the old run or certify its exit code, cost, client or invocation:

```sh
node scripts/research/run-claude-code-source-only.mjs .git/my-new-replay \
  --rederive --from path/to/old-run --requests path/to/old-requests.jsonl \
  --package path/to/old-package.json --profile path/to/old-profile.json
```

No targets, expected outcomes, semantic groups or review data may be included
in source-only request rows. The runner does not certify that a source set is
protected, independently authored, human-reviewed, or semantically complete.
Freeze and validate those artifacts separately before making quality claims.

## One retry when the contract was never fetched (2026-10-17)

The model sometimes abstains without calling `lunum_get_extraction_contract`. That happened on 4 of about 300 Sonnet items on 2026-10-17, and each case needed its own pre-registration amendment (greek-frames amendment 3, R4 amendment 1). The runner now gives such an item **one** fresh retry with the same prompt, inside the same item, when all of these hold (`contractRetryAllowed` in `source-only-run-gates.mjs`):
- `CONTRACT_UNBOUND` is the item's only evidence failure;
- nothing was submitted, so no candidate is ever replaced;
- the first attempt's cost is known and leaves at least $0.05 of the item budget.

How the retry works:
- **Budget:** the retry's `--max-budget-usd` is the item budget left. The item's `costUsd` is the sum of both attempts, so the item ceiling still holds.
- **Raw streams:** the first attempt's stream is kept as `raw/<handle>.attempt1.jsonl`, described in the row's `contractRetry`. The run summary lists every retried item and whether it recovered (`contractRetries`).
- **One retry only.** If the retry is invalid too, the item stays invalid and in the denominator, as before.

Runs started before this rule are unchanged. A run using it must name the runner commit in its pre-registration, as every run does.
