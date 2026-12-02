# Citadel core and personal adapter split

Status: design only, bead `sendai-d7g`. Base Autarch `cc051e447c93f62766e8498a0295247a937b40ac` (local `origin/main` and HEAD, 2026-12-01). Dotfiles read-only `origin/main` was `c218c99540efdc9fdb26e3b4d083c6d60f2b9c4a`. SDK source inspected from sendai-next worktree commit `62806102cf39f9708198da0ae5ac3120095a62b8`; validate against the SDK actually shipped by the target bb before implementation. GitHub repository immutable node ID: `R_kgDOQ_RVYg` (`mistakeknot/Autarch`). zklw DNS failed on this laptop, so its CI status, fleet migration task and latest canonical source are unknown. This is a prerequisite failure, not evidence of migration. Reconcile against zklw and rebase/reclassify before implementation; do not push this plan or assume GitHub is current.

## Boundaries and compatibility

Keep plugin ID and storage namespace `autarch` (confirm actual installed ID with `bb plugin list` before cutover), `data.db`, card generation model, task polling, durable outboxes, wake delivery, UI, feed and `bb home` in Autarch. Core has no dependency on adapter, Go binary, personal services or home-directory conventions. Tasks is a declared dependency for card filing; lack of Tasks produces an explicit unavailable result without writes. Move personal implementations and host paths to `dotfiles/common/bb-plugins/citadel-personal/`, a separate plugin with its own package, SDK pin, identity, tests, settings and state; no shared database or source imports across plugin packages. Personal features contribute through the RPC boundary below. `serve.ts` and the root runner are adapter services, including 8110/8744 and credentials; generic project resolution uses bb project context and explicit mapping, not `autarch serve`. Preserve unresolved binding as visible and non-actionable, never guess a root.

The brief's execFile assertion is narrower on this base: `governor-runtime.ts` and `scripts/gh-sync-cards.ts` launch the Go filer; `server.ts` carries an `autarchBin` setting but does not directly launch it. Go filing has substantial behavior in `cmd/autarch/needsmk.go` and `internal/homeask`, outside this inventory. Keep the Go filer unchanged as an independent adapter-era writer. Implement only the small advertised TypeScript filer below; compare its shared request marker and validation against the Go filer rather than porting the whole journal. Audit all references beyond the plugin before later retiring old entry points.

## RPC v1 and authority

Pin `engines.bb` to `>=0.45.0` and SDK to the matching tested version as the candidate minimum; before release prove that version actually supplies the caller shape and all methods used, otherwise raise the minimum to the first verified compatible version. The current package declares `>=0.44`, SDK `0.6.54`; the locally installed bb is `0.45.0`, but its runtime support is not yet established. Add a host-level contract test asserting both `{kind:'plugin',pluginId}` for a real `plugins.callRpc` and `{kind:'client'}` for external calls, including spoof attempts and absent/changed `experimental_caller` (fail closed). Contracts use bounded strict Standard Schema input and JSON output; `bb.rpc.register` validates both and SDK `callRpc` validates output.

Configure one explicitly trusted adapter plugin ID; privileged v1 methods check the host-verified `experimental_caller` on every call. A plugin ID identifies the plugin, not a user or thread. Native CLI execution's `threadId` is forwarded by the caller and is **advisory**, never proof; `PluginAgentToolContext.threadId` is host-supplied and used for verified routing. A CLI with no independently verified context may file only with advisory routing, visibly marked; operations requiring verified owner routing refuse and direct the caller to the agent tool. Validate liveness and authorization separately. Browser picks remain advisory human attribution.

| RPC (adapter calls core via `bb.sdk.plugins.callRpc`) | Bounded behavior |
| --- | --- |
| `citadel.v1.fileCard({projectId,title,ask,requestKey,blocks?,urgency?,stopped?})` | Return `{status,taskId?,key?,generation?,warnings?}`; validate and look up the common Tasks request marker before create; no claim that adapter-supplied thread is verified. |
| `citadel.v1.rulings.list({after,limit})` | Return ordered `{events,nextCursor,hasMore}` by immutable event sequence; adapter polls, persists cursor and deduplicates stable pick IDs. Explicit invalid/expired cursor, bounded batches, secret redaction. Realtime is only an optional hint, never durable delivery. |
| `citadel.v1.cards.get({taskId})` | Return bounded current state, generation, revision, ruling and safe action metadata; refuse unavailable or ambiguous rows. |
| `citadel.v1.cards.bringBack({taskId,expectedGeneration,expectedRevision,requestId})` | Idempotent conditional new generation, with live recheck; refuse stale state and unauthorized caller; no arbitrary DB writes. |
| `citadel.v1.cards.actionLink({taskId,expectedGeneration})` | Return validated display-only action link or unavailable, with allowlisted schemes and no secret paths; opening a link never executes an action. |

No generic `handlers.register`, contribution service, capability grants, callback, persistent stream or blob API in v1. Revisit only when a second consumer establishes a real need. `mergerecheck` moves to adapter: poll rulings, fetch generation with `cards.get`, recheck merge state and use conditional `cards.bringBack`. Generic `request-reminders.ts`, `request-reminder-evidence.ts` and `followthrough-target.ts` stay core; split runtime so personal governor defaults are in adapter and core reminders have no personal paths. `vizierMessages.ts` moves to adapter, observes its thread via bb SDK and files through v1; no direct `Store` or `WakeSdk` imports. Governor, rootrun and Cujgel interactive panels live in the adapter's own UI and link from core through `cards.actionLink`; unavailable when adapter is absent. Core does not dynamically render adapter JSX or execute actions from links. Adapter polls and does its own idempotent effect bookkeeping, with the cutover watermark below.

No adapter: core starts, files and shows cards, records rulings, replays feeds and wakes; personal actions are unavailable and pending personal effects remain visible. No `serve`, runner, ledger, gh or personal paths are contacted. This is an explicit degraded state, not a green personal integration.

## Owner and filing

Introduce `owner.displayName` and stable `owner.id` setting, default to the bb user only if the host exposes a reliable user identity. Verify SDK support first; otherwise require setup or use neutral `the owner` (never derive security authority from OS username). Store stable owner ID snapshot with new picks where available and display name snapshot separately; historical `by='mk'`, old labels and immutable event payloads remain historical facts. Never bulk rewrite legacy actors or change semantic hashes. Explicitly distinguish configured display name, verified plugin caller and advisory browser attribution. New installs use a neutral configurable task label (e.g. `needs-owner`); upgraded installations continue filing with `needs-mk` through the entire rollback window and recognize old request markers alongside configured labels, with deterministic per-project mapping and no implicit label renames. Avoid duplicate ingestion when both labels exist. Parameterize UI/accessibility strings, push text, CLI help/output, feed injection, learning cards, skill and generated comments; compatibility renders historical text as recorded. Ensure two owners/names and Unicode pass tests.

Keep `bb home` as the core command and add `bb home file --project <id> --title <text> --ask-file <path> --request <key> [--blocks <ref>] [--urgency blocker --stopped <text>]` plus `citadel_file_card` agent tool. Keep `bb home ask` retired (exit 2, point to `bb home file`). Phase 2 rewrites `skills/home/SKILL.md`, CLI help and injected instructions to the new command. CLI thread identity is advisory; use the tool for verified thread routing.

The small TS filer advertises only strict question/options validation, project and label resolution, Tasks request-key marker lookup, canonical conflict detection, safe create plus routing comment/readback, idempotent retry, explicit partial-failure recovery and exits 2 (usage/refusal), 3 (unavailable before create), 4 (created, routing incomplete), 5 (already ruled). It does not claim Go hold, update, release, pilot, rootrun, Cujgel or merge parity. Go filer remains unchanged and continues writing Tasks; personal commands and journal stay adapter-side. Both filers use the same request-key marker, not independent journals as authority. A Tasks lookup before creation alone cannot serialize concurrent writers: prove a shared atomic reservation/lock or Tasks uniqueness primitive across both processes, or enforce a documented quiescent handoff with no overlapping writers; if neither is possible concurrent same-key filing remains blocked, not claimed safe. Test lost response, ambiguous duplicates, two concurrent callers, same-key/same-content replay and same-key/different-content refusal. Never silently pick one of multiple matching cards.

## Data continuity and cutover

Keep existing schema and plugin ID; add only numbered, transactional, forward-compatible additive migrations if the new contract needs tables. Do not rename/move the database. Continue legacy readers, schema refusal, verified backup, SQLite WAL handling and single-writer quiescence. Keep decisions, cards, requests, picks, events, obligations, card_writes, delivery attempts, cursors and idempotency IDs. No legacy ledger rewrite or duplication: adapter tails durable events with `home-<pick_id>` dedupe and a persisted cursor; existing ledger stays at its old location. Never treat it as the database source of truth. Existing images, evidence and Go filer pending state need explicit copying/import or adapter path overrides with permissions and hash checks, not silent path changes.

Extend `__tests__/cutover.test.ts`: build and populate the **actual base version** in an isolated data directory using its entry points, include open/withdrawn/resolved legacy asks, Tasks cards, rulings, progress events, in-flight outboxes, labels, bindings, held/partial Go filings, attachment and ledger IDs; stop old writer, snapshot SQLite with WAL-aware backup and retain old binaries/config. Start new core under same plugin ID with adapter absent, compare row counts, IDs, payloads, open queue and feeds, exercise legacy lifecycle and new file/pick/wake, restart and retry without duplicate effects. At quiescent cutover capture the durable event sequence watermark, seed adapter cursor to it and record the watermark with the backup; pre-cutover picks are historical and are never re-dispatched. Install adapter and assert zero pre-watermark effects, one effect for a new pick, idempotent restart and ledger dedupe. Run Go-versus-core same-key and concurrent-writer tests, then missing Tasks, adapter reload and rollback. Confirm old reader compatibility with a copy; if additive version prohibits downgrade, restore the pre-cutover backup and reconcile any post-cutover events explicitly rather than running old code against a newer DB. Test on isolated bb only. Rollback freezes both writers first; never point both versions at the same live store. Keep `needs-mk` on all upgraded cards until the rollback window closes so the old reader sees them.

Implement an operator-run `reconcile-cutover` script before cutover: with both writers stopped, export the post-watermark decisions/picks/events and pending obligations from the new DB and enumerate Tasks cards by common request marker and `needs-mk`; compare IDs, generations, routing comments, ledger IDs and timestamps with the backup. Produce a reviewable dry-run report classifying missing, duplicate and conflicting records; fail on ambiguity and do not mutate Tasks. Restore the backup only after preserving that export. Apply a separately reviewed, idempotent reconciliation manifest to restore missing Tasks-linked events and pending effects with stable IDs, never replay pre-watermark actions; rerun the report to convergence, then restart one writer. If any conflict cannot be reconciled safely, stop and retain both snapshots for manual resolution. Test the script with post-cutover card creation, pick, partial comment, duplicate marker and interrupted apply.

## Adapter packaging and settings

Dotfiles installer should build/install `common/bb-plugins/citadel-personal` by local path using supported `bb plugin build` and `bb plugin install <path>` semantics after checking installed source, without silently overwriting another plugin. `install-macos.sh` currently treats `work-*` as work and missing/unrecognized profile as personal; this project requires a safer gate: adapter runtime also reads the profile before registering services or touching personal state and refuses activation when its contents contain the substring `work-wm`, including manual installs; unreadable profile follows the explicit personal-machine opt-in policy. Install only on an explicitly recognized personal profile or separately provisioned personal-machine marker, and specifically never when profile is `work-wm` or any `work-*`. Missing/unknown means skip until personal identity is established. `install-server.sh` uses an explicit server-personal opt-in, not the work laptop's profile. Disable/remove only an adapter installation owned by this installer if a host changes profile; never uninstall user-managed plugin/settings. No implementation or installation in this phase.

| Existing setting | New home and continuity |
| --- | --- |
| `AUTARCH_RULINGS_LEDGER` | Adapter ledger path/disable setting; retain existing default and `off`, import cursor; no core ledger default. |
| `AUTARCH_LOOP_LAG_LOG` | Core opt-in diagnostic setting, default off, no personal path; compatibility alias for upgrade. |
| `AUTARCH_UQBAR_DIR` | Adapter Uqbar directory, no core default; preserve old env as migration alias. |
| `AUTARCH_REQUEST_REMINDERS_FROM` | Core generic reminder activation and cutoff; adapter supplies personal defaults, preserve watermark and opt-in. |
| `AUTARCH_NEEDSMK_PILOTS_OFF` | Adapter pilot enable flag, preserve inverted alias and default semantics on upgrade. |
| `AUTARCH_HOME_IMAGES` | Core attachment storage setting backed by plugin data directory for new installs; import or adapter-supplied old path on upgrade; no automatic deletion. |
| `AUTARCH_HOME_EVIDENCE` | Core content-addressed evidence store setting; personal evidence stays in adapter UI until a real contribution consumer justifies a later API; import legacy path with verified hashes. |
| `AUTARCH_CARD_STATE_DIR` | Adapter Go-filer/pilot journal remains unchanged; reconcile outstanding requests via Tasks markers before cutover, not an assumed journal import. |
| `AUTARCH_BIN` | Adapter Go-filer setting; core never executes it and the existing Go filer remains unchanged. |

Also move `serveAddr`, `serveTokenFile`, `serveProjectDirs`, runner, update timer/trigger paths, vizier naming/project defaults and any other home-directory assumptions discovered by a complete search to adapter settings; never copy a token into core or return it via RPC. Keep XDG-relative generic storage under bb's plugin storage. Environment aliases are transitional and documented with precedence and an explicit removal gate. Test-only `AUTARCH_REAL_BB` stays harness-only.

## Phases and acceptance

All phases retain a working old path until the replacement has passed parity; adapter absence is tested at each boundary. Use two independently installed plugin instances only in isolated bb, never two writers to the same state. Each phase commits independently during implementation, not in this design task. `npm ci`, `npm run typecheck`, `npm run lint`, `npm test` in the plugin directory are the existing baseline; `npm run e2e -- --mode fake --run-id <uuid> --out <outside-tree>` and `node scripts/check-e2e.mjs <file> --mode fake --run-id <uuid> --product-commit <sha> --scenarios <list>` use the existing harness. Real-bb requires isolated server/HOME and clean commit as documented in `e2e/README.md`. Record exact commit and fresh results; do not claim unrun tests passed.

1. Contract and inventory: refresh against zklw, pin tested SDK/host minimum, preserve existing behavior, add single-adapter caller checks and contract tests. Run baseline, malicious caller and existing cutover tests. Existing plugin remains usable without the new adapter.
2. Small TS filer: implement only the advertised operations and common Tasks request-marker lookup; rewrite `skills/home/SKILL.md` to `bb home file`, leave Go filer unchanged. Test validation, exit codes, marker collision, partial recovery, Go-vs-core same-key and the concurrency gate; run `npm test -- --run __tests__/cutover.test.ts __tests__/cli.test.ts __tests__/card-integration.test.ts`, full baseline and fake E2E. Old and new commands remain usable subject to the writer handoff gate.
3. Adapter extraction: package the adapter with installer **and runtime** profile refusal for any profile containing `work-wm`. Move named panels and integrations, replace import edges, use polling and narrow RPCs; core alone remains usable. Add stranger-facing README and quickstart, marketplace-ready package/manifest (no publication), verify root `LICENSE` covers plugin and identify/license vendored `components/ui` sources, fix any uncovered material before distribution. Add named `no-autarch-binary-no-home-conventions` test: clean isolated HOME, no `autarch` on PATH, core starts and files through fake Tasks using SDK-derived roots; fail on attempted personal path/service access. Run each package's `npm ci`, `npm run typecheck`, `npm run lint`, `npm test`, fake E2E and isolated real-bb profile/caller/reload tests. If a required host SDK path is unavailable, document and implement a safe explicit root configuration instead of guessing.
4. Cutover: quiesce old effects, snapshot and record watermark, run the dry-run reconciliation script, switch core and adapter, verify no old picks execute and only one same-key card exists. Test rollback and reconciliation in isolated bb, then run full baseline, fake and isolated real-bb checks at the target commit. Keep old label for rollback window. Production rollout and its approvals are separate.

## Risks and unresolved gates

1. zklw may have newer source, unmerged state or migration registry; network prerequisite must be resolved and this inventory refreshed before coding. No fleet task claim or CI migration status was verified.
2. Two filers, in-flight Go state, SQLite namespace and ledger replay can duplicate a card, wake or ruling; exact writer handoff and recovery tests are release gates.
3. Caller identity is plugin-level, not human/thread authority; the single-plugin allowlist, adversarial tests, generation checks and safe UI rendering are required before invoking adapters.
4. Owner default depends on a verified bb user API. If unavailable use neutral fallback and explicit setup; do not invent host identity. Check `bb home` namespace collision and SDK minimum version on actual host.
5. Current package uses legacy personal update/deploy machinery and an E2E harness coupled to Go and serve; both need independent replacement before removal. Core Tasks API support for all filer operations and durable cursor polling must be proven in implementation.
6. Governed Clavain route failed because the selected installation/policy is missing on this host; no governed frontier dispatch receipt was obtained. Independent Claude review returned rework limited to classification and RPC; this revision addresses its findings and awaits re-review. `bd` workspace adapter was unavailable here; no bead claim or tracker update was made. No user decision is required to prepare this design; the unavailable SDK owner identity and operational gates need resolution before cutover.

## Split map for mixed files

The inventory marks mixed files `SPLIT`; these rules specify their extraction. Core keeps generic framework, persistence, schemas, bounded execution, tests and UI. Adapter owns the named integrations and their settings, presentation and tests, communicated over the v1 boundary. Historical compatibility fixtures do not change.

- `server.ts`, `contract.ts`, `app.tsx`, `package.json`, lockfile and identity: keep generic wiring, shared methods, UI and package identity in core; extract serve, governor, pilot, update-runner, personal widgets and registration to adapter package. Build each package independently and pin compatible SDKs.
- `service.ts`, `store.ts`, `migrations.ts`, `model.ts`: retain legacy tables and generic card, outbox and state machines in core; adapter owns Cujgel/Uqbar/pilot interpretation and personal presentation. Keep old columns/tables readable and immutable even after extraction.
- `tasks.ts`, `cards.ts`, `cardwrites.ts`, `cardstate.ts`, `queue.ts`, `queueview.ts`, `cli.ts`: keep portable Tasks operations, request and lifecycle rules, CLI and generic rendering; adapter supplies personal label compatibility, personal card-state sources and old Go command shim. Existing label lookup remains a core compatibility mapping, not personal authority.
- `pickhandler.ts`, `onpick.ts`, `pickhead.ts`, `picktarget.ts`, `wakes.ts`, `wake-target.ts`, `notifier.ts`, `delegation.ts`: keep generic generation checks, durable delivery, wake and explicit user grants; extract personal routing, GitHub/runner evidence, vizier defaults and personal handler implementations. Do not weaken existing checks when the evidence provider is absent.
- `ruling.ts`, `ledger.ts`, `feed.ts`, `catchup.ts`, `evidence.ts`, `evidencestore.ts`, `otherimages.ts`: core retains storage and generic read/render interfaces, immutable events and delivery; adapter owns ledger projection, Uqbar sink, personal sources and legacy paths. Owner attachments remain core managed.
- `moves.ts`, `movehandlers.ts`, `moveexport.ts`, `updates.ts`, `trigger.ts`, `ideas.ts`, `learn.ts`: core keeps inert data representation and general rendering; adapter owns rootrun, personal move execution, update runner, trigger destinations and personal workflow content. No link runs a move.
- `ui/settings.tsx`, `ui/catchup.tsx`, `ui/asks.tsx`, `ui/evidence.tsx`, `ui/blocks.tsx`, `ui/identity.ts`, `ui/learn.tsx`, `ui/update.tsx`, `ui/vizier.tsx`, `learn/*`, README, overview and skill: preserve neutral screens and docs in core; personal panels, how-tos, named roles and integration settings move to adapter. All dynamic owner copy is parameterized.
- `scripts/build-identity.mjs` and `e2e/*`: preserve reproducible isolated core identity and generic harness; adapter gets Go/serve/runner dependent build identity and personal scenarios. Split marked test files by the same boundary, retaining shared regression assertions in core and moving personal integration assertions to the adapter; frozen old-version fixtures stay in core for cutover.

## File classification at the pinned base

The following includes all tracked plugin source, tests, fixtures, documents and configuration. Each original path has one primary destination. `SPLIT` is an overlapping tag, not a fourth bucket: the original is counted in core and its personal parts move. Frozen compatibility fixtures remain unchanged. Each reason identifies actual symbols, test behavior or coupling; further code review must resolve indirect dependencies before deletion. Counts include support files, not only TypeScript.

Primary counts: core **414**, adapter **66**, delete **0**; **142** core files are marked SPLIT; total **480**.

### Core

- `.gitignore`: implements .gitignore; retain in core.
- `.oxlintrc.json`: implements .oxlintrc.json; retain in core.
- `PLUGIN_OVERVIEW.md`: SPLIT: implements PLUGIN_OVERVIEW.md; references needs-mk label, serve integration, vizier role; keep portable behavior in core and move personal portions to adapter.
- `README.md`: SPLIT: implements README.md; references pilot metrics, needs-mk label, serve integration, vizier role; keep portable behavior in core and move personal portions to adapter.
- `__tests__/activation-refusal.test.ts`: covers wireStore on a refused migration; retain in core.
- `__tests__/approvals.test.ts`: covers interim approvals; retain in core.
- `__tests__/archive-bringback-ui.test.tsx`: covers Archive Bring back eligibility (mk-bzi8s.14); retain in core.
- `__tests__/archive.test.ts`: covers archive view; retain in core.
- `__tests__/ask-problems.test.ts`: covers askProblems; retain in core.
- `__tests__/asks.test.ts`: covers the runbook; retain in core.
- `__tests__/backtick-command.test.tsx`: covers a backticked command inside a sentence; retain in core.
- `__tests__/backup-crash-child.ts`: implements backup crash child; retain in core.
- `__tests__/backup.test.ts`: covers backup before migrate; retain in core.
- `__tests__/batch-a-buttons.test.tsx`: SPLIT: covers root-run Copy buttons on a Blocked row; keep portable behavior in core and move personal portions to adapter.
- `__tests__/blocker-push.test.ts`: covers urgency on the ask; retain in core.
- `__tests__/bringback-intent.test.ts`: covers refuses unconfirmed Archive reopening even more than a minute after the pick; retain in core.
- `__tests__/bringback.test.ts`: SPLIT: covers bring back; keep portable behavior in core and move personal portions to adapter.
- `__tests__/build-identity.test.ts`: SPLIT: covers build-identity; keep portable behavior in core and move personal portions to adapter.
- `__tests__/card-integration.test.ts`: covers crash window (finding r2-3); retain in core.
- `__tests__/card-link.test.tsx`: covers cardKeyFrom; retain in core.
- `__tests__/card-lookup.test.ts`: covers startCardLookup; retain in core.
- `__tests__/card-option-ui.test.tsx`: SPLIT: covers preselects without a pick, RPC write, submit or confirmation; mk; keep portable behavior in core and move personal portions to adapter.
- `__tests__/card-request-line.test.ts`: covers an open card that loses its Request line; retain in core.
- `__tests__/card-rig.ts`: SPLIT: exports T1, SHA, envs; references root runner, needs-mk label, vizier role; keep portable behavior in core and move personal portions to adapter.
- `__tests__/cards.test.ts`: covers card vectors (shared with Go); retain in core.
- `__tests__/cardwrites.test.ts`: covers card write-back; retain in core.
- `__tests__/catchup-cap.test.tsx`: covers capRoutine; retain in core.
- `__tests__/catchup-markseen.test.tsx`: covers what mark all seen marks; retain in core.
- `__tests__/catchup-readable.test.ts`: covers Since you left lists only asks that are waiting; retain in core.
- `__tests__/catchup.test.ts`: covers catch-up ranking [V2] [V9]; retain in core.
- `__tests__/check-e2e.test.ts`: SPLIT: covers check-e2e; keep portable behavior in core and move personal portions to adapter.
- `__tests__/cli.test.ts`: SPLIT: covers bb home ask is retired; keep portable behavior in core and move personal portions to adapter.
- `__tests__/clicktiming.test.ts`: covers click timing (bead mk-yaq27); retain in core.
- `__tests__/command-roles.test.tsx`: covers command roles; retain in core.
- `__tests__/commandblock-ui.test.tsx`: covers CommandBlock flags; retain in core.
- `__tests__/commandtext.test.ts`: covers splitCommands; retain in core.
- `__tests__/configure.test.ts`: covers configure [D-17]; retain in core.
- `__tests__/confirm-tap-callsites.test.tsx`: covers the call sites of ConfirmTap; retain in core.
- `__tests__/confirm-tap-lifecycle.test.tsx`: covers ConfirmTap lifecycle; retain in core.
- `__tests__/contract-cli.test.ts`: SPLIT: covers the CLI and the RPC contract; keep portable behavior in core and move personal portions to adapter.
- `__tests__/conversation-ui.test.tsx`: covers conversation view; retain in core.
- `__tests__/conversation.test.ts`: SPLIT: covers schema v4 conversation tables; keep portable behavior in core and move personal portions to adapter.
- `__tests__/cutover.test.ts`: SPLIT: covers cutover: a populated v2 database drains in place under v3; keep portable behavior in core and move personal portions to adapter.
- `__tests__/delegation.test.ts`: covers rule: claimed-caller checks [E-13] [F-8]; retain in core.
- `__tests__/design-roles.test.tsx`: covers enters control hover immediately and keeps the recommendation outlined; retain in core.
- `__tests__/docmarkdown.test.tsx`: covers document reader Markdown; retain in core.
- `__tests__/docread.test.ts`: SPLIT: covers readDoc allowlist; keep portable behavior in core and move personal portions to adapter.
- `__tests__/docreader-ui.test.tsx`: covers document opener; retain in core.
- `__tests__/docs.test.ts`: covers docs and instructions; retain in core.
- `__tests__/event-loop-turns.test.ts`: covers the event loop turns between tests; retain in core.
- `__tests__/evidence-images.test.tsx`: SPLIT: covers loads local thumbnails by hash, opens full size and releases the object URL; keep portable behavior in core and move personal portions to adapter.
- `__tests__/evidence-lightbox.test.tsx`: SPLIT: covers steps through pairs and singles with keys, buttons and swipe, resetting natural size; keep portable behavior in core and move personal portions to adapter.
- `__tests__/evidence-parity.test.ts`: SPLIT: covers loads at least the Go floor of 50 shared vectors; keep portable behavior in core and move personal portions to adapter.
- `__tests__/evidence.test.tsx`: SPLIT: covers accepts only a hash as image RPC input; keep portable behavior in core and move personal portions to adapter.
- `__tests__/export-child.ts`: implements export child; retain in core.
- `__tests__/export.test.ts`: SPLIT: covers export; keep portable behavior in core and move personal portions to adapter.
- `__tests__/fake-bb-server.test.ts`: covers TasksCli; retain in core.
- `__tests__/fake-bb-server.ts`: exports CliOut, Fault, FaultSpec; references needs-mk label, serve integration; retain in core.
- `__tests__/feed.test.ts`: SPLIT: covers clipLabel; keep portable behavior in core and move personal portions to adapter.
- `__tests__/fence.test.ts`: covers forward-only fence; retain in core.
- `__tests__/fixtures/cards/asking-thread.json`: fixture for cards asking thread; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/cards/auto-close.json`: fixture for cards auto close; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/cards/blocks.json`: fixture for cards blocks; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/cards/home-ask.json`: fixture for cards home ask; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/cards/home-move.json`: SPLIT: fixture for cards home move; retain with its corresponding compatibility or integration test; keep portable behavior in core and move personal portions to adapter.
- `__tests__/fixtures/cards/request.json`: fixture for cards request; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/cards/root-run.json`: fixture for cards root run; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/e2e/accept/fake.jsonl`: fixture for e2e accept fakel; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/e2e/accept/real-bb.jsonl`: fixture for e2e accept real bbl; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/e2e/reject/dirty.jsonl`: fixture for e2e reject dirtyl; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/e2e/reject/duplicated.jsonl`: fixture for e2e reject duplicatedl; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/e2e/reject/empty.jsonl`: fixture for e2e reject emptyl; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/e2e/reject/malformed-types.jsonl`: fixture for e2e reject malformed typesl; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/e2e/reject/missing-evidence.jsonl`: SPLIT: fixture for e2e reject missing evidencel; retain with its corresponding compatibility or integration test; keep portable behavior in core and move personal portions to adapter.
- `__tests__/fixtures/e2e/reject/mixed-run-id.jsonl`: fixture for e2e reject mixed run idl; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/e2e/reject/old-app-source.jsonl`: fixture for e2e reject old app sourcel; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/e2e/reject/old-plugin-source.jsonl`: fixture for e2e reject old plugin sourcel; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/e2e/reject/old-serve.jsonl`: fixture for e2e reject old servel; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/e2e/reject/partial.jsonl`: fixture for e2e reject partiall; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/e2e/reject/same-commit-other-run.jsonl`: fixture for e2e reject same commit other runl; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/e2e/reject/short-hash.jsonl`: fixture for e2e reject short hashl; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/e2e/reject/stale-commit.jsonl`: fixture for e2e reject stale commitl; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/e2e/reject/stale-tree.jsonl`: fixture for e2e reject stale treel; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/e2e/reject/wake-count-2.jsonl`: fixture for e2e reject wake count 2l; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/e2e/reject/wake-pending.jsonl`: fixture for e2e reject wake pendingl; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/e2e/reject/wrong-mode.jsonl`: fixture for e2e reject wrong model; retain with its corresponding compatibility or integration test; retain in core.
- `__tests__/fixtures/legacy-b05ebaf/home-ui.sh`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/legacy-b05ebaf/install-home-your-move.sh`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/pickhandler-race.mjs`: SPLIT: fixture for pickhandler race.mjs; retain with its corresponding compatibility or integration test; keep portable behavior in core and move personal portions to adapter.
- `__tests__/fixtures/pickhandler-restart.mjs`: SPLIT: fixture for pickhandler restart.mjs; retain with its corresponding compatibility or integration test; keep portable behavior in core and move personal portions to adapter.
- `__tests__/fixtures/v6-reader/MANIFEST.sha256`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/README.md`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/askbody.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/backup.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/card-metadata.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/cards.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/cardwrites.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/delegation.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/evidence.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/feed.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/group.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/holdend.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/hostLimits.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/ledger.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/migrations.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/model.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/moves.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/notifier.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/otherimages.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/ownwords.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/pushtiming.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/ruling.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/service.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/stopped.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/store.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/tasks.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/fixtures/v6-reader/wakes.ts`: frozen historical reader used to prove old database cutover; preserve byte-for-byte; retain in core.
- `__tests__/followthrough-target.test.ts`: covers lookup failure is digest-only; retain in core.
- `__tests__/glance.test.tsx`: covers glance: pulling the context out of a check card; retain in core.
- `__tests__/group.test.tsx`: covers preserves all pinned hashes and fingerprint with and without group; retain in core.
- `__tests__/hash-golden-helper.ts`: exports resolveGolden, hashes; retain in core.
- `__tests__/hash-golden.test.ts`: covers frozen hashes: ${row.name}; retain in core.
- `__tests__/header-interactions.test.tsx`: covers More closes on Escape with focus return, selection, and outside pointer; retain in core.
- `__tests__/header-layouts.test.tsx`: covers merges Queue navigation with all other destinations in More; retain in core.
- `__tests__/helpers.ts`: exports tmpDir, openStore, decision; retain in core.
- `__tests__/hold-ends.test.tsx`: covers a new hold names its end; retain in core.
- `__tests__/holds-polling-load.test.ts`: covers holds and laters are not re-read per card; retain in core.
- `__tests__/holds.test.ts`: covers holds (vizier greys a card out); retain in core.
- `__tests__/home-gates-parity.test.ts`: SPLIT: covers home-gates.sh parity with home-ui.sh check; keep portable behavior in core and move personal portions to adapter.
- `__tests__/home-option-target.test.tsx`: SPLIT: covers renders an open option subPath as a suggestion without answering or writing viewing markers; keep portable behavior in core and move personal portions to adapter.
- `__tests__/home-ui-engine.test.ts`: SPLIT: covers home-ui.sh --engine: the legacy path; keep portable behavior in core and move personal portions to adapter.
- `__tests__/home-ui-safety.ts`: SPLIT: exports homeUiSafety; references AUTARCH environment; keep portable behavior in core and move personal portions to adapter.
- `__tests__/home-wiring.test.ts`: SPLIT: covers wireHome; keep portable behavior in core and move personal portions to adapter.
- `__tests__/host-limits.test.ts`: covers threadEventLimit; retain in core.
- `__tests__/ideas-ui.test.tsx`: covers Idea box UI; retain in core.
- `__tests__/ideas.test.ts`: covers idea text; retain in core.
- `__tests__/inbox-ui.test.tsx`: covers inboxRows; retain in core.
- `__tests__/inline-command.test.tsx`: covers an inline command in a sentence; retain in core.
- `__tests__/later-ui.test.tsx`: covers Later button; retain in core.
- `__tests__/later.test.ts`: covers cardTitle; retain in core.
- `__tests__/learn.test.tsx`: covers the shipped deck; retain in core.
- `__tests__/ledger.test.ts`: SPLIT: covers ledger file; keep portable behavior in core and move personal portions to adapter.
- `__tests__/legacy-lock.test.ts`: covers home-ui.sh: legacy deploy installed stamp (mk-zq345.8); retain in core.
- `__tests__/links.test.tsx`: covers GitHub references and URLs are links; retain in core.
- `__tests__/lint-ratchet.test.ts`: covers countEscapes; retain in core.
- `__tests__/markdown.test.tsx`: covers Markdown; retain in core.
- `__tests__/migrations.test.ts`: covers v7 pick handler persistence; retain in core.
- `__tests__/model.test.ts`: covers validate defaults; retain in core.
- `__tests__/more-waiting-ui.test.tsx`: covers the phone can reach the four lists; retain in core.
- `__tests__/move-filing.test.ts`: SPLIT: covers home-move vectors (shared with Go); keep portable behavior in core and move personal portions to adapter.
- `__tests__/moves-export.test.ts`: SPLIT: covers bb home moves (rollback export); keep portable behavior in core and move personal portions to adapter.
- `__tests__/moves.test.ts`: SPLIT: covers parseMove; keep portable behavior in core and move personal portions to adapter.
- `__tests__/multi-pick.test.tsx`: covers questions in the ask model; retain in core.
- `__tests__/next-card-after-action.test.tsx`: covers desktop Decide list; retain in core.
- `__tests__/nextcard.test.ts`: covers neighborAfterRemoval; retain in core.
- `__tests__/no-exec.test.ts`: SPLIT: covers no process execution in server code (plan Task 2.7); keep portable behavior in core and move personal portions to adapter.
- `__tests__/not-delivered-ui.test.tsx`: covers desktop Stalled; retain in core.
- `__tests__/not-delivered-unknown-asker.test.ts`: covers an undelivered card whose asker is unknown; retain in core.
- `__tests__/not-delivered.test.ts`: covers listing; retain in core.
- `__tests__/notepost.test.ts`: covers postNoteOnce; retain in core.
- `__tests__/notice-batching.test.ts`: covers notice batching: at most one message per thread per hour; retain in core.
- `__tests__/numbered-command.test.tsx`: covers a numbered command line; retain in core.
- `__tests__/one-waiting-count.test.tsx`: covers the one waiting count: the server; retain in core.
- `__tests__/onpick-ingest.test.ts`: SPLIT: covers retries unavailable host evidence without a Tasks edit; keep portable behavior in core and move personal portions to adapter.
- `__tests__/onpick-presentation.test.tsx`: SPLIT: covers shows immutable cross-project title project and exact relay text; keep portable behavior in core and move personal portions to adapter.
- `__tests__/onpick-vectors.test.ts`: SPLIT: covers preserves opaque decoded ruling references in canonical declarations; keep portable behavior in core and move personal portions to adapter.
- `__tests__/onpick.test.ts`: SPLIT: covers on_pick card declaration; keep portable behavior in core and move personal portions to adapter.
- `__tests__/orchcompat/answer-routing.test.ts`: covers answer routing: which thread a card; retain in core.
- `__tests__/other-box-ui.test.tsx`: covers an ask with its own option named other: the Other box; retain in core.
- `__tests__/other-box.test.ts`: covers Answer with this (option other); retain in core.
- `__tests__/other-images.test.ts`: covers validateImages; retain in core.
- `__tests__/ownership.test.ts`: covers /proc parsing; retain in core.
- `__tests__/phone-app.test.tsx`: covers phone app routes Now to the inbox, other sections to panels, and More back to Queue; retain in core.
- `__tests__/phone-undo.test.tsx`: covers a one-tap pick on the phone is held for five seconds; retain in core.
- `__tests__/pick-action-readback.test.ts`: covers reads original pick and exact decision generation equally without writes and preserves all word; retain in core.
- `__tests__/pick-capture-entry.test.ts`: covers due protected relay cannot escape through a real WakeLoop without a handler guard; retain in core.
- `__tests__/pick-ledger-readback.test.ts`: covers focused readback requires the complete matching selected static row; retain in core.
- `__tests__/pick-outbox-controls.test.ts`: covers failure backoff preserves the sentinel at the SQL statement; retain in core.
- `__tests__/pick-reason-digest.test.ts`: covers versioned pick-parameter digest; retain in core.
- `__tests__/pick-relay-core.test.ts`: covers full-facts: later generation uses previous Home observation cutoff and keeps the positive contr; retain in core.
- `__tests__/pick-send-deadline.test.ts`: covers mk-7okdy saved Ruled payload is excluded but appended owner conditions are not; retain in core.
- `__tests__/pickfacts.test.ts`: covers fact sheet content; retain in core.
- `__tests__/pickhandler-constructor.test.ts`: SPLIT: covers isolated live constructor preserves exact owner control, epoch and captured snapshot until the; keep portable behavior in core and move personal portions to adapter.
- `__tests__/pickhandler-evaluate.test.ts`: SPLIT: covers evaluatePick four-check matrix; keep portable behavior in core and move personal portions to adapter.
- `__tests__/pickhandler-native-races.test.ts`: SPLIT: covers two independently opened SQLite connections race the same declared capture identity; keep portable behavior in core and move personal portions to adapter.
- `__tests__/pickhandler-recovery.test.ts`: SPLIT: covers append before acknowledgment reopens and replays one byte-identical static ruling row; keep portable behavior in core and move personal portions to adapter.
- `__tests__/pickhandler-review232.test.tsx`: SPLIT: covers review232: before-send owner evidence survives original-action readback; keep portable behavior in core and move personal portions to adapter.
- `__tests__/pickhandler-rollback.test.ts`: SPLIT: covers actual earned receipt remains inert in v6 after draining the started relay; keep portable behavior in core and move personal portions to adapter.
- `__tests__/pickhandler-runtime.test.ts`: SPLIT: covers runtime original evidence deadline; keep portable behavior in core and move personal portions to adapter.
- `__tests__/pickhandler-scenarios.test.ts`: SPLIT: tests pickhandler scenarios behavior using the existing fixture; keep portable behavior in core and move personal portions to adapter.
- `__tests__/pickhandler-stage4-rig.ts`: SPLIT: exports recoveryRig; references serve integration; keep portable behavior in core and move personal portions to adapter.
- `__tests__/pickhandler.test.ts`: SPLIT: covers owner comment evidence; keep portable behavior in core and move personal portions to adapter.
- `__tests__/pickhead.test.ts`: covers bounded subject head evidence; retain in core.
- `__tests__/picktarget.test.ts`: covers distinguishes missing, unsupported and unavailable evidence structurally; retain in core.
- `__tests__/project-filter-next-card.test.tsx`: covers desktop Decide list with a project ticked out; retain in core.
- `__tests__/project-filter-ui.test.tsx`: covers the closed combobox; retain in core.
- `__tests__/project-filter.test.ts`: covers shownIn and hiddenIn; retain in core.
- `__tests__/properties.test.ts`: covers escape ratchet never accepts an increase (seed ${SEED}); retain in core.
- `__tests__/queue-without-owed.test.ts`: covers withoutOwed; retain in core.
- `__tests__/queue.test.ts`: SPLIT: covers Cujgel generation snapshots; keep portable behavior in core and move personal portions to adapter.
- `__tests__/real-env.test.ts`: SPLIT: covers readRealEnv refuses anything but a separate loopback server; keep portable behavior in core and move personal portions to adapter.
- `__tests__/request-reminder-evidence.test.ts`: covers takes the provider acceptance timestamp for the exact recipient and request; retain in core.
- `__tests__/request-reminders.test.ts`: covers records a reply from the recipient and leaves a separate request on the same task open; retain in core.
- `__tests__/review-fixes.test.tsx`: covers an old server; retain in core.
- `__tests__/rig-acceptance.test.ts`: SPLIT: covers rig-acceptance.jq; keep portable behavior in core and move personal portions to adapter.
- `__tests__/rig-isolation.test.ts`: SPLIT: covers has a different network namespace inside; keep portable behavior in core and move personal portions to adapter.
- `__tests__/rigexec.test.ts`: SPLIT: covers isLoopbackHost; keep portable behavior in core and move personal portions to adapter.
- `__tests__/ruling-race.test.ts`: covers a directory swapped for a symlink between steps; retain in core.
- `__tests__/ruling.test.ts`: SPLIT: covers format; keep portable behavior in core and move personal portions to adapter.
- `__tests__/seams.test.ts`: SPLIT: covers production code never passes the test seams (Task 2.3 ledger c); keep portable behavior in core and move personal portions to adapter.
- `__tests__/secret-card-ui.test.tsx`: covers shows a waiting masked form with the destination, consumer and expiry; retain in core.
- `__tests__/secret-card.test.ts`: covers home-secret metadata; retain in core.
- `__tests__/serve.test.ts`: covers ServeClient; retain in core.
- `__tests__/service-helpers.ts`: exports Env, T0, makeEnv; references serve integration; retain in core.
- `__tests__/service.test.ts`: SPLIT: covers replays a registered legacy blocker without stopped but never files a new one; keep portable behavior in core and move personal portions to adapter.
- `__tests__/settled.test.ts`: covers countSettled; retain in core.
- `__tests__/setup/turn-event-loop.ts`: implements turn event loop; retain in core.
- `__tests__/shadow-readback-regression.test.ts`: tests shadow readback regression behavior using the existing fixture; retain in core.
- `__tests__/singleflight.test.ts`: covers singleFlight; retain in core.
- `__tests__/static-scan.ts`: exports ROOT, serverSources, rel; references serve integration; retain in core.
- `__tests__/stopped.test.ts`: covers stopped stays out of normalized hashes and the card fingerprint; retain in core.
- `__tests__/store-crash-child.ts`: implements store crash child; retain in core.
- `__tests__/store-crash.test.ts`: covers crash safety; retain in core.
- `__tests__/store.test.ts`: covers filing; retain in core.
- `__tests__/subject-key.test.ts`: covers at least 60 shared vectors; retain in core.
- `__tests__/tasks-fake.ts`: exports FakeProject, FakeLabel, FakeTask; retain in core.
- `__tests__/tasks.test.ts`: covers label cache; retain in core.
- `__tests__/thin-wakes.test.ts`: covers steps-done tells the asker the count and how to fetch, without echoing steps; retain in core.
- `__tests__/traceability.test.ts`: covers classifyOutput; retain in core.
- `__tests__/trigger.test.ts`: SPLIT: covers touchTrigger; keep portable behavior in core and move personal portions to adapter.
- `__tests__/ui.test.tsx`: SPLIT: covers Asks ordering; keep portable behavior in core and move personal portions to adapter.
- `__tests__/unreadable-card-notice.test.ts`: covers the unreadable-card notice; retain in core.
- `__tests__/unreadable-card-ui.test.tsx`: covers phone; retain in core.
- `__tests__/unreadable-card.test.ts`: covers an unreadable card body (one bad row among good ones); retain in core.
- `__tests__/update-ui.test.tsx`: covers UpdateMenu; retain in core.
- `__tests__/updates.test.ts`: covers updateInfo; retain in core.
- `__tests__/ux-rulings.test.tsx`: covers AUTA-454: tap again to confirm; retain in core.
- `__tests__/v2-home.ts`: exports fakeBb, V2Home, startV2Home; references serve integration, vizier role; retain in core.
- `__tests__/v2-reader-child.ts`: implements v2 reader child; retain in core.
- `__tests__/v2build.ts`: exports V2_COMMIT, V2_DIR, ensureV2Build; references serve integration; retain in core.
- `__tests__/v6build.ts`: exports V6_COMMIT, loadV6; retain in core.
- `__tests__/waiting-ui.test.tsx`: covers merged queue header; retain in core.
- `__tests__/waiting.test.ts`: covers waiting on mk; retain in core.
- `__tests__/wake-target.test.ts`: covers wake target diagnostics preserve resolution; retain in core.
- `__tests__/wakes-helpers.ts`: exports Behavior, FakeRow, econnrefused; retain in core.
- `__tests__/wakes.test.ts`: covers the wake text carries no internal kind tag; retain in core.
- `__tests__/wiring.test.ts`: SPLIT: covers wireStore; keep portable behavior in core and move personal portions to adapter.
- `__tests__/write-scope.test.ts`: SPLIT: covers fs write scope (plan Task 2.7); keep portable behavior in core and move personal portions to adapter.
- `app.tsx`: SPLIT: keep core app; move governor panel and personal tab wiring into adapter; keep portable behavior in core and move personal portions to adapter.
- `archive.ts`: exports ArchiveQuery, ArchiveQuery, ArchiveRow; retain in core.
- `askbody.ts`: exports UNREADABLE_ASK, UNREADABLE_REFUSAL, readAsk; retain in core.
- `asks.ts`: exports LifecycleResult, RunbookGroup, LaneEntry; retain in core.
- `assets/citadel.svg`: implements citadel.svg; retain in core.
- `backup.ts`: exports REFUSED_QUIESCE, REFUSED_BACKUP, QuiesceRequiredError; retain in core.
- `card-metadata.ts`: exports SubjectKey, SignalEvidence, Signals; retain in core.
- `cardlabel.ts`: exports formatCardLabel; retain in core.
- `cards.ts`: SPLIT: exports BlockRef, RequestLine, RootRun; references Cujgel, root runner; keep portable behavior in core and move personal portions to adapter.
- `cardstate.ts`: SPLIT: exports CardState, cardStateOf; keep portable behavior in core and move personal portions to adapter.
- `cardwrites.ts`: SPLIT: exports HOME_UNLABELS_ON_PICK, HOME_COMMENTS_ON_PICK, HOME_RELABELS_ON_OVERRIDE; references needs-mk label, vizier role; keep portable behavior in core and move personal portions to adapter.
- `catchup.ts`: SPLIT: exports CatchupKind, CatchupItem, ROUTINE_GROUP_MAX; references vizier role; keep portable behavior in core and move personal portions to adapter.
- `cli.ts`: SPLIT: exports REQUEST_LIMIT, HomeCliParts, ASK_MOVED; references needs-mk label, serve integration, vizier role; keep portable behavior in core and move personal portions to adapter.
- `components.json`: implements components.json; retain in core.
- `components/ui/button.tsx`: exports ButtonProps; retain in core.
- `components/ui/card.tsx`: implements card; retain in core.
- `components/ui/checkbox.tsx`: implements checkbox; retain in core.
- `components/ui/coarse-pointer-sizing.ts`: exports COARSE_POINTER_TEXT_BASE_CLASS, COARSE_POINTER_TEXT_SM_CLASS, COARSE_POINTER_ICON_SIZE_CLASS; retain in core.
- `components/ui/dialog.tsx`: implements dialog; retain in core.
- `components/ui/hooks/use-compact-viewport.tsx`: exports COMPACT_VIEWPORT_QUERY, CompactViewportOverrideProvider, useIsCompactViewport; retain in core.
- `components/ui/hooks/use-media-query.ts`: exports DARK_COLOR_SCHEME_QUERY, REDUCED_MOTION_QUERY, subscribeMediaQuery; retain in core.
- `components/ui/hooks/use-pointer-coarse.ts`: exports POINTER_COARSE_QUERY, usePointerCoarse; retain in core.
- `components/ui/icon.tsx`: exports IconName, IconProps, Icon; retain in core.
- `components/ui/input.tsx`: implements input; retain in core.
- `components/ui/motion.ts`: exports CONTROL_HOVER_TRANSITION, LIST_HOVER_TRANSITION; retain in core.
- `components/ui/overlay-trigger.ts`: exports getOverlayTriggerClassName, blurActiveKeyboardInputWithin, blurActiveKeyboardInputBeforeOverlayOpen; retain in core.
- `components/ui/responsive-overlay.tsx`: exports ResponsiveOverlayContextValue, COMPACT_SHEET_CONTENT_STYLE, measureDrawerKeyboardOverlap; retain in core.
- `contract.ts`: SPLIT: exports expectedOutcomeReaderVersions, homeMethods, CliMapping; references governor, root runner, pilot metrics, serve integration; keep portable behavior in core and move personal portions to adapter.
- `conversation.ts`: SPLIT: keep comment mirroring; replace mk/vizier author classes with owner/configured roles; keep portable behavior in core and move personal portions to adapter.
- `delegation.ts`: SPLIT: exports DelegationSettings, OverrideResult, Pinned; references serve integration, vizier role; keep portable behavior in core and move personal portions to adapter.
- `docread.ts`: SPLIT: derive allowed thread-storage and project roots from SDK paths, preserve descriptor checks; no ~/projects assumption; keep portable behavior in core and move personal portions to adapter.
- `e2e/README.md`: SPLIT: implements README.md; references serve integration, vizier role; keep portable behavior in core and move personal portions to adapter.
- `e2e/child.ts`: SPLIT: implements child; keep portable behavior in core and move personal portions to adapter.
- `e2e/fake-bb.mjs`: SPLIT: implements fake bb; references serve integration; keep portable behavior in core and move personal portions to adapter.
- `e2e/harness.ts`: SPLIT: implements harness; references serve integration, vizier role; keep portable behavior in core and move personal portions to adapter.
- `e2e/launcher.ts`: SPLIT: exports MIN_FREE_BYTES, LauncherError, checkApp; references serve integration; keep portable behavior in core and move personal portions to adapter.
- `e2e/ownership.ts`: SPLIT: exports OwnershipError, TcpEntry, parseProcNetTcp; references serve integration; keep portable behavior in core and move personal portions to adapter.
- `e2e/preflight.ts`: SPLIT: exports ProjectRoot, PluginHealth, Readers; references AUTARCH environment, serve integration; keep portable behavior in core and move personal portions to adapter.
- `e2e/real.ts`: SPLIT: exports Evidence, RealEnv, readRealEnv; references needs-mk label, AUTARCH environment, serve integration, vizier role; keep portable behavior in core and move personal portions to adapter.
- `e2e/rig.ts`: SPLIT: exports PLUGIN_DIR, sleep, waitFor; references serve integration; keep portable behavior in core and move personal portions to adapter.
- `e2e/rigexec.ts`: SPLIT: exports SHIM_EXIT, NONCE_FILE, RefusedError; references home-directory path, serve integration; keep portable behavior in core and move personal portions to adapter.
- `e2e/scenarios/index.ts`: SPLIT: exports Ctx, Evidence, Scenario; references root runner, needs-mk label, serve integration, vizier role; keep portable behavior in core and move personal portions to adapter.
- `e2e/scenarios/pick-handler.ts`: SPLIT: exports pickHandlerScenarios; references serve integration; keep portable behavior in core and move personal portions to adapter.
- `e2e/secret-card-preview.ts`: SPLIT: exports useSdk, useRpc, ThreadChat; references serve integration; keep portable behavior in core and move personal portions to adapter.
- `e2e/v2-holder.src`: SPLIT: implements v2 holder.src; keep portable behavior in core and move personal portions to adapter.
- `evidence.ts`: SPLIT: exports EvidenceImage, EvidenceSide, Evidence; references serve integration; keep portable behavior in core and move personal portions to adapter.
- `evidencestore.ts`: SPLIT: exports defaultEvidenceRoot, readEvidence; references AUTARCH environment, home-directory path; keep portable behavior in core and move personal portions to adapter.
- `export.ts`: SPLIT: move export location from ~/.autarch to core plugin storage; retain old export import; keep portable behavior in core and move personal portions to adapter.
- `feed.ts`: SPLIT: exports FeedLine, Feed, FEED_BUDGET; references needs-mk label, vizier role; keep portable behavior in core and move personal portions to adapter.
- `followthrough-target.ts`: exports ReminderThreadRow, reminderThreadRow, resolveReminderTarget; retain in core.
- `group.ts`: exports MergeGroup, validateGroup; retain in core.
- `holdend.ts`: exports HoldEnd, untilMs, checkHoldEnd; references vizier role; retain in core.
- `hooks/useBrowserDimmingModal.ts`: exports useBrowserDimmingModal, useIsBrowserDimmingModalOpen; retain in core.
- `hostLimits.ts`: exports THREAD_EVENT_PAGE_CAP, threadEventLimit; references serve integration; retain in core.
- `ideas.ts`: SPLIT: exports IDEA_LABEL, FROM_MK_LABEL, PURSUE_LABEL; references vizier role; keep portable behavior in core and move personal portions to adapter.
- `identity.json`: SPLIT: implements identity.json; keep portable behavior in core and move personal portions to adapter.
- `learn.ts`: SPLIT: exports LearnMark, LearnCard, LearnSettings; keep portable behavior in core and move personal portions to adapter.
- `learn/01-what-home-is.md`: SPLIT: implements 01 what home is.md; keep portable behavior in core and move personal portions to adapter.
- `learn/02-cards-and-options.md`: SPLIT: implements 02 cards and options.md; keep portable behavior in core and move personal portions to adapter.
- `learn/03-your-move-vs-waiting.md`: SPLIT: implements 03 your move vs waiting.md; keep portable behavior in core and move personal portions to adapter.
- `learn/04-vizier-and-sub-viziers.md`: SPLIT: implements 04 vizier and sub viziers.md; references vizier role; keep portable behavior in core and move personal portions to adapter.
- `learn/05-gates.md`: SPLIT: implements 05 gates.md; references vizier role; keep portable behavior in core and move personal portions to adapter.
- `learn/06-scripts.md`: SPLIT: implements 06 scripts.md; keep portable behavior in core and move personal portions to adapter.
- `learn/07-idea-box.md`: SPLIT: implements 07 idea box.md; keep portable behavior in core and move personal portions to adapter.
- `learn/08-when-something-is-wrong.md`: SPLIT: implements 08 when something is wrong.md; references vizier role; keep portable behavior in core and move personal portions to adapter.
- `ledger.ts`: SPLIT: exports LedgerPick, LEDGER_ENV, ledgerPath; references AUTARCH environment, home-directory path, vizier role; keep portable behavior in core and move personal portions to adapter.
- `lib/portal-scope.ts`: exports usePortalScopeProps; retain in core.
- `lib/utils.ts`: exports cn, formatHomePathForDisplay; retain in core.
- `lint-lock.json`: implements lint lock.json; references serve integration; retain in core.
- `migrations.ts`: SPLIT: exports CODE_VERSION, Migration, SchemaTooNewError; references Cujgel, serve integration; keep portable behavior in core and move personal portions to adapter.
- `model.ts`: SPLIT: exports AskKind, OptionKind, Approval; references serve integration; keep portable behavior in core and move personal portions to adapter.
- `moveexport.ts`: SPLIT: exports MoveGroups, groupMoves; keep portable behavior in core and move personal portions to adapter.
- `movehandlers.ts`: SPLIT: exports rpcOutcome; keep portable behavior in core and move personal portions to adapter.
- `moves.ts`: SPLIT: exports MoveKind, PR_VERDICTS, PrVerdict; keep portable behavior in core and move personal portions to adapter.
- `notepost.ts`: exports NoteComments, serialPerKey, postNoteOnce; retain in core.
- `notifier.ts`: SPLIT: exports PushRequest, PushResult, Notifier; keep portable behavior in core and move personal portions to adapter.
- `onpick.ts`: SPLIT: exports OnPick, CardValidationContext, ON_PICK_DENY; references root runner; keep portable behavior in core and move personal portions to adapter.
- `otherimages.ts`: SPLIT: exports IMG_MAX_COUNT, IMG_MAX_BYTES, IMG_MAX_TOTAL; references AUTARCH environment, home-directory path, serve integration; keep portable behavior in core and move personal portions to adapter.
- `ownwords.ts`: exports OWN_WORDS_BASE, isOwnWordsForm, freeOwnWordsId; references serve integration; retain in core.
- `package-lock.json`: SPLIT: implements package lock.json; references serve integration; keep portable behavior in core and move personal portions to adapter.
- `package.json`: SPLIT: implements package.json; references serve integration; keep portable behavior in core and move personal portions to adapter.
- `pickcapture.ts`: exports productionPickMode, pickRelayPayload, SendGuardResult; references serve integration; retain in core.
- `pickfacts.ts`: exports PICK_FACTS_METADATA_MAX_BYTES, PICK_FACTS_QUESTION_MAX_CODEPOINTS, RECOVERY_WARNING; references serve integration; retain in core.
- `pickhandler.ts`: SPLIT: exports OwnerCommentInput, OwnerCommentEvidence, COMMENT_LIMITATIONS; references serve integration, vizier role, GitHub lookup; keep portable behavior in core and move personal portions to adapter.
- `pickhead.ts`: SPLIT: exports PickSubject, HeadEvidence, HeadReader; references serve integration, GitHub lookup; keep portable behavior in core and move personal portions to adapter.
- `pickquery.ts`: exports PickActionQuerySchema, PickActionQuery, PickActionSummary; retain in core.
- `pickreadback.ts`: SPLIT: keep generic pick readback; remove type import from personal followthrough implementation; keep portable behavior in core and move personal portions to adapter.
- `picktarget.ts`: SPLIT: exports TargetEvidence, TargetSdk, TargetEvidenceError; references serve integration; keep portable behavior in core and move personal portions to adapter.
- `pushtiming.ts`: exports askRows, alreadyPushed, TimeToAnswer; retain in core.
- `queue.ts`: SPLIT: exports POLL_MS, RETRY_BATCH, REVALIDATE_BATCH; references needs-mk label, serve integration; keep portable behavior in core and move personal portions to adapter.
- `queueview.ts`: SPLIT: keep queue model; replace Cujgel type with neutral optional action link; keep portable behavior in core and move personal portions to adapter.
- `request-reminder-evidence.ts`: exports RequestEvent, RequestDelivery, confirmedRequestDelivery; retain in core.
- `request-reminders.ts`: exports ReminderRequestSource, RequestRoute, RequestReminderSources; references serve integration; retain in core.
- `ruling.ts`: SPLIT: exports RulingOption, Ruling, RulingErrorCode; references Uqbar, AUTARCH environment, serve integration, vizier role; keep portable behavior in core and move personal portions to adapter.
- `scripts/build-identity.d.mts`: SPLIT: core type drops serve/autarch hashes; adapter retains personal build attestation; keep portable behavior in core and move personal portions to adapter.
- `scripts/build-identity.mjs`: SPLIT: core identity omits Go and serve; adapter build verifies their personal artifacts; keep portable behavior in core and move personal portions to adapter.
- `scripts/check-e2e.mjs`: SPLIT: core checks plugin/build identity only; adapter separately checks serve/autarch hashes; keep portable behavior in core and move personal portions to adapter.
- `scripts/check-lint-ratchet.d.mts`: exports KINDS, Counts, countEscapes; retain in core.
- `scripts/check-lint-ratchet.mjs`: exports KINDS, countEscapes, scanTree; retain in core.
- `scripts/rig-acceptance.jq`: implements rig acceptance.jq; retain in core.
- `scripts/source-hash.d.mts`: exports sourceSha256; retain in core.
- `scripts/source-hash.mjs`: exports sourceSha256; retain in core.
- `secret.ts`: exports SecretMetadata, parseSecret; retain in core.
- `server.ts`: SPLIT: exports rpcContract, wireStore, HomeConfig; references Cujgel, governor, root runner, pilot metrics; keep portable behavior in core and move personal portions to adapter.
- `service.ts`: SPLIT: exports Hold, Later, ProjectInfo; references Cujgel, pilot metrics, Uqbar, serve integration; keep portable behavior in core and move personal portions to adapter.
- `settled.ts`: exports SETTLED_FILE, SETTLED_MAX_BYTES, countSettled; retain in core.
- `skills/home/SKILL.md`: SPLIT: implements SKILL.md; references needs-mk label, vizier role; keep portable behavior in core and move personal portions to adapter.
- `stopped.ts`: exports validateStopped; retain in core.
- `store.ts`: SPLIT: keep legacy DB schema and generic queries; remove pilot type import while preserving stored rows; keep portable behavior in core and move personal portions to adapter.
- `tasks.ts`: SPLIT: exports TASKS_PLUGIN_ID, NEEDS_MK_LABEL, LABEL_TTL_MS; references needs-mk label, serve integration; keep portable behavior in core and move personal portions to adapter.
- `traceability.ts`: exports STALE_DAYS, Ending, classifyOutput; retain in core.
- `trigger.ts`: SPLIT: exports touchTrigger; keep portable behavior in core and move personal portions to adapter.
- `tsconfig.json`: implements tsconfig.json; retain in core.
- `ui/actionerror.tsx`: exports actionErrorText, runAction, useActionError; references serve integration; retain in core.
- `ui/archive.tsx`: exports ArchiveFilters, ArchivePage, ArchiveApi; retain in core.
- `ui/asks.tsx`: SPLIT: keep generic asks; remove Cujgel parse/open controls into adapter; keep portable behavior in core and move personal portions to adapter.
- `ui/blocks.tsx`: SPLIT: exports QueueRowView, LegacyView, BindingView; references Cujgel, root runner, serve integration, vizier role; keep portable behavior in core and move personal portions to adapter.
- `ui/buttons.tsx`: exports ButtonTone, buttonClass, ActionButton; retain in core.
- `ui/cardlink.tsx`: SPLIT: keep validated generic card links; move Cujgel-specific link into adapter; keep portable behavior in core and move personal portions to adapter.
- `ui/catchup.tsx`: SPLIT: exports CatchupEntry, olderCount, SEEN_AFTER_MS; references serve integration, vizier role; keep portable behavior in core and move personal portions to adapter.
- `ui/clicktiming.ts`: exports ClickTiming, setTimingSink, clickStarted; retain in core.
- `ui/commandtext.ts`: exports CommandRole, TextPart, splitCommands; retain in core.
- `ui/confirmtap.tsx`: exports CONFIRM_MS, CONFIRM_LABEL, ConfirmProps; retain in core.
- `ui/conversation.tsx`: SPLIT: keep comment rendering in core, parameterize mk and vizier author labels; adapter owns personal role presentation.
- `ui/copy.tsx`: exports CopyEnv, legacyCopyViaDocument, browserCopyEnv; retain in core.
- `ui/docmarkdown.tsx`: exports DocMarkdown; retain in core.
- `ui/docreader.tsx`: exports DocResultT, DocReaderApi, looksLikeDoc; references serve integration; retain in core.
- `ui/evidence-lightbox.tsx`: exports LightboxImage, EvidenceLightbox; retain in core.
- `ui/evidence.tsx`: SPLIT: exports EvidenceBlock; references serve integration; keep portable behavior in core and move personal portions to adapter.
- `ui/glance.tsx`: exports GlanceLink, Glance, glance; retain in core.
- `ui/holdend.ts`: exports holdEndText; retain in core.
- `ui/holdendline.tsx`: exports HoldEndLine; retain in core.
- `ui/ideas.tsx`: exports IdeaApi, filterProjects, ProjectCombobox; retain in core.
- `ui/identity.ts`: SPLIT: exports HOME_SOURCE; keep portable behavior in core and move personal portions to adapter.
- `ui/inbox.tsx`: exports InboxTab, InboxRow, inboxRows; references vizier role; retain in core.
- `ui/learn.tsx`: SPLIT: exports LearnCardView, orderDeck, LearnPanel; keep portable behavior in core and move personal portions to adapter.
- `ui/links.tsx`: exports GH_REF_SRC, URL_SRC, URL_MAX; retain in core.
- `ui/markdown.tsx`: exports MARKDOWN_MAX_CHARS, inline, Markdown; retain in core.
- `ui/mergegroups.ts`: exports orderedGroups; references serve integration; retain in core.
- `ui/morewaiting.tsx`: exports MoreKey, MoreGroup, moreWaiting; references serve integration; retain in core.
- `ui/multipick.tsx`: exports initialPicks, complete, MultiPick; retain in core.
- `ui/nextcard.ts`: exports neighborAfterRemoval; retain in core.
- `ui/notices.tsx`: exports NoticeView, NoticeBanner; retain in core.
- `ui/other.tsx`: exports OTHER_MAX, OTHER_IMG_MAX_COUNT, OTHER_IMG_MAX_BYTES; references serve integration; retain in core.
- `ui/pickhold.tsx`: exports UNDO_MS, PickHold, usePickHold; references serve integration; retain in core.
- `ui/poll.ts`: exports POLL_MS, startPoll; references serve integration; retain in core.
- `ui/projectfilter.tsx`: exports useProjectFilter, ProjectFilterBar; retain in core.
- `ui/projectfilterstore.ts`: exports PROJECT_FILTER_KEY, COUNTS_FOLLOW_FILTER, shownCount; retain in core.
- `ui/secret.tsx`: exports SecretState, secretState, SecretSection; retain in core.
- `ui/settings.tsx`: SPLIT: exports DelegationInput, Parsed, parseDelegationForm; references serve integration, vizier role; keep portable behavior in core and move personal portions to adapter.
- `ui/singleflight.ts`: exports Flight, singleFlight; retain in core.
- `ui/stack.tsx`: exports PanelKind, Panel, WidthName; references vizier role; retain in core.
- `ui/tabs.tsx`: SPLIT: keep generic tabs; remove embedded Vizier tab into adapter UI; keep portable behavior in core and move personal portions to adapter.
- `ui/unreadable.tsx`: exports unreadableLabel, UnreadableCard; retain in core.
- `ui/update.tsx`: SPLIT: exports UpdateInfoView, STUCK_AFTER_INTERVALS, TRIGGER_GRACE_MS; references serve integration; keep portable behavior in core and move personal portions to adapter.
- `ui/vizier.tsx`: SPLIT: exports VizierPanel, ThreadPanel, TellVizier; references vizier role; keep portable behavior in core and move personal portions to adapter.
- `ui/waiting.tsx`: exports badgeCount, RailBadge, railBadge; references serve integration; retain in core.
- `updates.ts`: SPLIT: exports UPDATE_UNIT, UPDATE_TIMER, UPDATE_PATH_UNIT; references home-directory path, serve integration; keep portable behavior in core and move personal portions to adapter.
- `vitest.config.ts`: SPLIT: remove personal ledger env default; isolate generic tests using plugin storage; keep portable behavior in core and move personal portions to adapter.
- `waiting.ts`: exports WAITING_DEFINITION, WaitingNotice, Waiting; retain in core.
- `waitingcount.ts`: exports WaitingCounts, owedCounts, extrasText; references serve integration; retain in core.
- `wake-attribution.ts`: exports WakeCause, WakeAttribution; retain in core.
- `wake-attribution.typecheck.ts`: implements wake attribution.typecheck; retain in core.
- `wake-target.ts`: SPLIT: exports RerouteDiagnostic, ReportReroute, rerouteError; references vizier role; keep portable behavior in core and move personal portions to adapter.
- `wakes.ts`: SPLIT: exports SendResult, QueuedRow, AcceptedEvent; references serve integration, vizier role; keep portable behavior in core and move personal portions to adapter.

- `request-reminder-runtime.ts`: SPLIT: keep generic reminder registration and request lifecycle in core; move governor-specific default wiring to adapter.

### Adapter

- `__tests__/cujgel-card.test.ts`: covers cujgel/v1 card metadata parity; move this personal integration or its tests to adapter.
- `__tests__/cujgel-migration.test.ts`: covers keeps the shipped V1 migration identical to the pinned reader; move this personal integration or its tests to adapter.
- `__tests__/cujgel-open.test.tsx`: covers card option targets; move this personal integration or its tests to adapter.
- `__tests__/deploy-tool/binding.test.ts`: covers host and instance binding; move this personal integration or its tests to adapter.
- `__tests__/deploy-tool/closure-paths.test.ts`: covers a control-closure path with a control character is refused; move this personal integration or its tests to adapter.
- `__tests__/deploy-tool/commands.test.ts`: covers usage and version; move this personal integration or its tests to adapter.
- `__tests__/deploy-tool/data-rawbyte-names.test.ts`: covers data directory backups with names that are not valid UTF-8; move this personal integration or its tests to adapter.
- `__tests__/deploy-tool/data-symlinks.test.ts`: covers data directory backups with symlinks (mk-pgjnm); move this personal integration or its tests to adapter.
- `__tests__/deploy-tool/deploy.test.ts`: covers deploy: happy path; move this personal integration or its tests to adapter.
- `__tests__/deploy-tool/lock.test.ts`: covers lock helpers; move this personal integration or its tests to adapter.
- `__tests__/deploy-tool/pluginfile.test.ts`: covers plugin file validation; move this personal integration or its tests to adapter.
- `__tests__/deploy-tool/publish.test.ts`: covers publication through the plugin; move this personal integration or its tests to adapter.
- `__tests__/deploy-tool/record.test.ts`: covers record --reconcile observes what is live; move this personal integration or its tests to adapter.
- `__tests__/deploy-tool/recovery.test.ts`: covers the printed last-resort recovery block; move this personal integration or its tests to adapter.
- `__tests__/deploy-tool/review-fixes.test.ts`: covers a control-path pause stops before any build command runs; move this personal integration or its tests to adapter.
- `__tests__/deploy-tool/rig.ts`: exports REPO_ROOT, TOOL_SRC, PLUGIN_ID; references serve integration; move this personal integration or its tests to adapter.
- `__tests__/deploy-tool/round3.test.ts`: covers a build directory that already exists is never touched; move this personal integration or its tests to adapter.
- `__tests__/deploy-tool/round4.test.ts`: covers rollback applies the engine trust rule; move this personal integration or its tests to adapter.
- `__tests__/deploy-tool/round5.test.ts`: covers a once-per-commit backup is cached only when it is complete; move this personal integration or its tests to adapter.
- `__tests__/deploy-tool/trust.test.ts`: covers trust rule: the installed control closure must match its commit; move this personal integration or its tests to adapter.
- `__tests__/fixtures/governor-golden.json`: fixture for governor golden; retain with its corresponding compatibility or integration test; move this personal integration or its tests to adapter.
- `__tests__/fixtures/governor-zero-pace.json`: fixture for governor zero pace; retain with its corresponding compatibility or integration test; move this personal integration or its tests to adapter.
- `__tests__/followthrough-reminder.test.ts`: covers usable getter retains the exact host directory; move this personal integration or its tests to adapter.
- `__tests__/followthrough-wiring.test.ts`: covers wireHome starts the consumer from the SDK testing fake; move this personal integration or its tests to adapter.
- `__tests__/ghsync.test.ts`: covers classify: who a PR waits on; move this personal integration or its tests to adapter.
- `__tests__/ghview.test.ts`: covers audited GitHub readers; move this personal integration or its tests to adapter.
- `__tests__/governor-golden.test.ts`: covers contains recent CLI and upstream protected-card/pending step evidence; move this personal integration or its tests to adapter.
- `__tests__/governor-panel.test.tsx`: covers shows mode, limits, protected hold, and Pacific timestamps; move this personal integration or its tests to adapter.
- `__tests__/governor-runtime.test.ts`: covers normalizes future optional quotaGovernor fields at the RPC contract boundary; move this personal integration or its tests to adapter.
- `__tests__/governor.test.ts`: covers governor policy; move this personal integration or its tests to adapter.
- `__tests__/home-ui-install-build.test.ts`: covers home-ui.sh install_build: the install leaves the plugin running; move this personal integration or its tests to adapter.
- `__tests__/home-ui-script.test.ts`: covers Home CLI deploy transaction; move this personal integration or its tests to adapter.
- `__tests__/install-failure-paths.test.ts`: covers --rollback with the plugin disabled reads the moves from data.db (read only) and then restores; move this personal integration or its tests to adapter.
- `__tests__/install-script.test.ts`: covers install-home-your-move.sh export step; move this personal integration or its tests to adapter.
- `__tests__/mergerecheck.test.ts`: covers which PR a pick is about; move this personal integration or its tests to adapter.
- `__tests__/pilotmetrics.test.ts`: covers pilot pick metrics; move this personal integration or its tests to adapter.
- `__tests__/request-reminder-wiring.test.ts`: tests request reminder wiring behavior using the existing fixture; move this personal integration or its tests to adapter.
- `__tests__/restore-script.test.ts`: covers launchers; move this personal integration or its tests to adapter.
- `__tests__/root-fsid-migration.test.ts`: covers v5 adds decisions.root_fsid and leaves legacy rows unpinned (mk-mpa66); move this personal integration or its tests to adapter.
- `__tests__/root-launcher.test.ts`: covers launcher refuses user-owned scripts as root; move this personal integration or its tests to adapter.
- `__tests__/rootrun.test.ts`: covers scriptState: the four states; move this personal integration or its tests to adapter.
- `__tests__/vizier-messages.test.ts`: covers classify; move this personal integration or its tests to adapter.
- `__tests__/vizier-resolver.test.ts`: covers vizier resolver; move this personal integration or its tests to adapter.
- `__tests__/vizier-service-wiring.test.ts`: covers the vizier message service, started before its store and tasks client are ready; move this personal integration or its tests to adapter.
- `cujgel.ts`: exports CujgelLink, parseCujgel; references Cujgel; move this personal integration or its tests to adapter.
- `deploy.json`: implements deploy.json; move this personal integration or its tests to adapter.
- `followthrough-reminder.ts`: exports resetFailedGateReleasesForTest, ReminderRequest, pacificDate; references serve integration; move this personal integration or its tests to adapter.
- `ghsync.ts`: exports WaitingOn, GhPrRow, Classified; references serve integration, vizier role; move this personal integration or its tests to adapter.
- `ghview.ts`: exports PrView, GhView, ghHeadReal; references GitHub lookup; move this personal integration or its tests to adapter.
- `governor-policy.ts`: exports Window, Account, Samples; references governor, serve integration, vizier role; move this personal integration or its tests to adapter.
- `governor-runtime.ts`: exports Exec, readOverrides, GovernorSettings; references governor, needs-mk label, home-directory path, serve integration; move this personal integration or its tests to adapter.
- `governor.md`: implements governor.md; references governor, serve integration, vizier role; move this personal integration or its tests to adapter.
- `governor.ts`: exports Mode, Card, State; references governor, serve integration; move this personal integration or its tests to adapter.
- `mergerecheck.ts`: exports RECHECK_AFTER_MS, RECHECK_SECOND_LOOK_MS, RECHECK_WINDOW_MS; references vizier role, GitHub lookup; move this personal integration or its tests to adapter.
- `pilotmetrics.ts`: exports PilotPickMetric, PilotMetric, pastedErrorV1; references root runner, pilot metrics, AUTARCH environment, home-directory path; move this personal integration or its tests to adapter.
- `rootrun.ts`: exports BADGE, MAX_SCRIPT_BYTES, ScriptState; references root runner, vizier role; move this personal integration or its tests to adapter.
- `scripts/gh-sync-cards.ts`: implements gh sync cards; references needs-mk label, serve integration; move this personal integration or its tests to adapter.
- `scripts/gh-sync-dryrun.ts`: implements gh sync dryrun; move this personal integration or its tests to adapter.
- `scripts/gh-util.ts`: exports gh; move this personal integration or its tests to adapter.
- `scripts/governor-golden.py`: implements governor golden.py; references governor, serve integration; move this personal integration or its tests to adapter.
- `scripts/governor-replay.py`: implements governor replay.py; references governor; move this personal integration or its tests to adapter.
- `serve.ts`: exports ServeClientOptions, ServeClient, tokenReader; references serve integration; move this personal integration or its tests to adapter.
- `ui/cujgelopen.ts`: exports CUJGEL_PLUGIN_ID, CujgelOpenTarget, openTarget; references Cujgel; move this personal integration or its tests to adapter.
- `ui/governor.tsx`: exports pacific, GovernorSummary, GovernorPanel; references governor, serve integration; move this personal integration or its tests to adapter.
- `ui/rootrun.tsx`: exports RunStatusView, RootRunPanelView, statusLine; references root runner, serve integration; move this personal integration or its tests to adapter.
- `vizierMessages.ts`: exports VIZIER_MESSAGE_LABEL, DEFAULT_TITLE_PREFIX, WINDOW_MS; references serve integration, vizier role; move this personal integration or its tests to adapter.

### Delete

None before parity and migration are proven.

## Core-to-adapter import edges at base

The table is generated from relative static and type imports in non-test tracked core code, resolving `.js` imports to TypeScript source, after applying the primary classifications; the split `request-reminder-runtime.ts` remains in core and loses its governor import. Remove every edge; independent packages never import each other. E2E edges are included; their personal scenarios move to adapter. Dynamic imports and transitive dependencies require a fresh implementation-time audit. Core owns the existing database and legacy schema; adapter never opens it. For the split reminder runtime, replace its governor import with neutral settings and put the personal default in the adapter.

| Core source → current adapter source | Replacement and schema owner |
| --- | --- |
| `app.tsx` → `ui/governor.tsx` | Remove embedded panel; adapter owns governor state and UI, core owns card references. |
| `cards.ts` → `cujgel.ts` | Replace with neutral validated actionLink or keep old JSON opaque; core owns `decision_cujgel` legacy rows, adapter owns interpretation. |
| `e2e/rig.ts` → `serve.ts` | Use SDK or explicitly configured project roots; adapter owns serve connection, core owns bindings. |
| `e2e/scenarios/index.ts` → `rootrun.ts` | Replace with actionLink, adapter owns runner state; core retains immutable historical card rows. |
| `pickhead.ts` → `ghview.ts` | Adapter checks GitHub and uses conditional cards.bringBack; core owns generations and events. |
| `request-reminder-runtime.ts` → `governor-policy.ts` | Replace governor defaults with neutral explicit settings; adapter owns governor policy, core owns request/reminder state. |
| `pickreadback.ts` → `followthrough-reminder.ts` | Keep generic reminder logic in core; adapter owns personal scheduling defaults; core owns picks/events. |
| `queueview.ts` → `cujgel.ts` | Replace with neutral validated actionLink or keep old JSON opaque; core owns `decision_cujgel` legacy rows, adapter owns interpretation. |
| `server.ts` → `followthrough-reminder.ts` | Keep generic reminder logic in core; adapter owns personal scheduling defaults; core owns picks/events. |
| `server.ts` → `governor-runtime.ts` | Remove direct wiring; adapter owns governor state, core owns decision/pick rows. |
| `server.ts` → `serve.ts` | Use SDK or explicitly configured project roots; adapter owns serve connection, core owns bindings. |
| `server.ts` → `ghview.ts` | Adapter checks GitHub and uses conditional cards.bringBack; core owns generations and events. |
| `server.ts` → `mergerecheck.ts` | Adapter polls and invokes cards.get/bringBack; core owns generations and events. |
| `server.ts` → `rootrun.ts` | Replace with actionLink, adapter owns runner state; core retains immutable historical card rows. |
| `server.ts` → `vizierMessages.ts` | Adapter uses SDK and fileCard; core owns Tasks-linked cards and request rows. |
| `service.ts` → `cujgel.ts` | Replace with neutral validated actionLink or keep old JSON opaque; core owns `decision_cujgel` legacy rows, adapter owns interpretation. |
| `service.ts` → `pilotmetrics.ts` | Remove pilot calls/types; core preserves existing metric tables/rows, adapter owns new pilot state. |
| `store.ts` → `pilotmetrics.ts` | Remove pilot calls/types; core preserves existing metric tables/rows, adapter owns new pilot state. |
| `ui/asks.tsx` → `ui/cujgelopen.ts` | Replace personal opener with validated actionLink; core owns card metadata, adapter owns Cujgel targets. |
| `ui/asks.tsx` → `cujgel.ts` | Replace with neutral validated actionLink or keep old JSON opaque; core owns `decision_cujgel` legacy rows, adapter owns interpretation. |
| `ui/blocks.tsx` → `ui/rootrun.tsx` | Replace embedded component with actionLink; adapter owns runner state, core owns historical card data. |

## Go filer inventory: `internal/homeask`

Every tracked file stays with the existing Go implementation unchanged; this is a parity and scope inventory, not a plan to move or delete the Go package. Core ports only advertised TS behavior and corresponding black-box test vectors. Personal functionality remains Go/adapter-only.

- `internal/homeask/adopt.go`: Go adopt implementation or support remains outside TS filer scope.
- `internal/homeask/askproject_test.go`: Go regression for askproject; translate only cases covering the advertised TS filer.
- `internal/homeask/attempted_deleted_test.go`: Go regression for attempted deleted; translate only cases covering the advertised TS filer.
- `internal/homeask/attempted_escalation_test.go`: Go regression for attempted escalation; translate only cases covering the advertised TS filer.
- `internal/homeask/bb_binary.go`: Go bb binary implementation or support remains outside TS filer scope.
- `internal/homeask/bb_binary_test.go`: Go regression for bb binary; translate only cases covering the advertised TS filer.
- `internal/homeask/card.go`: reference card for advertised validation, request identity or readback; port only shared black-box cases.
- `internal/homeask/card_metadata.go`: reference card metadata for advertised validation, request identity or readback; port only shared black-box cases.
- `internal/homeask/card_test.go`: Go regression for card; translate only cases covering the advertised TS filer.
- `internal/homeask/cardfiler.go`: reference cardfiler for advertised validation, request identity or readback; port only shared black-box cases.
- `internal/homeask/cardkeys.go`: reference cardkeys for advertised validation, request identity or readback; port only shared black-box cases.
- `internal/homeask/cujgel.go`: personal cujgel behavior stays Go/adapter-only.
- `internal/homeask/cujgel_parity_test.go`: personal cujgel parity test behavior stays Go/adapter-only.
- `internal/homeask/cujgel_test.go`: personal cujgel test behavior stays Go/adapter-only.
- `internal/homeask/evidence.go`: Go evidence implementation or support remains outside TS filer scope.
- `internal/homeask/evidence_fifo_unix_test.go`: Go regression for evidence fifo unix; translate only cases covering the advertised TS filer.
- `internal/homeask/evidence_keys_test.go`: Go regression for evidence keys; translate only cases covering the advertised TS filer.
- `internal/homeask/evidence_open_other.go`: Go evidence open other implementation or support remains outside TS filer scope.
- `internal/homeask/evidence_open_unix.go`: Go evidence open unix implementation or support remains outside TS filer scope.
- `internal/homeask/evidence_parity_test.go`: Go regression for evidence parity; translate only cases covering the advertised TS filer.
- `internal/homeask/evidence_root_other.go`: Go evidence root other implementation or support remains outside TS filer scope.
- `internal/homeask/evidence_root_unix.go`: Go evidence root unix implementation or support remains outside TS filer scope.
- `internal/homeask/evidence_root_unix_test.go`: Go regression for evidence root unix; translate only cases covering the advertised TS filer.
- `internal/homeask/evidence_test.go`: Go regression for evidence; translate only cases covering the advertised TS filer.
- `internal/homeask/evidence_url.go`: Go evidence url implementation or support remains outside TS filer scope.
- `internal/homeask/expected_outcome_filer_test.go`: Go regression for expected outcome filer; translate only cases covering the advertised TS filer.
- `internal/homeask/expected_outcome_vectors_test.go`: Go regression for expected outcome vectors; translate only cases covering the advertised TS filer.
- `internal/homeask/filer.go`: Go filer implementation or support remains outside TS filer scope.
- `internal/homeask/filer_card_test.go`: Go regression for filer card; translate only cases covering the advertised TS filer.
- `internal/homeask/filing_attachments.go`: Go filing attachments implementation or support remains outside TS filer scope.
- `internal/homeask/filing_attachments_test.go`: Go regression for filing attachments; translate only cases covering the advertised TS filer.
- `internal/homeask/filing_boundary_unix_test.go`: Go regression for filing boundary unix; translate only cases covering the advertised TS filer.
- `internal/homeask/filing_budget.go`: Go filing budget implementation or support remains outside TS filer scope.
- `internal/homeask/filing_budget_test.go`: Go regression for filing budget; translate only cases covering the advertised TS filer.
- `internal/homeask/filing_cancel_feedback_test.go`: Go regression for filing cancel feedback; translate only cases covering the advertised TS filer.
- `internal/homeask/filing_delivered_recovery_test.go`: Go regression for filing delivered recovery; translate only cases covering the advertised TS filer.
- `internal/homeask/filing_edit_recovery_test.go`: Go regression for filing edit recovery; translate only cases covering the advertised TS filer.
- `internal/homeask/filing_held_test.go`: Go regression for filing held; translate only cases covering the advertised TS filer.
- `internal/homeask/filing_preflight.go`: Go filing preflight implementation or support remains outside TS filer scope.
- `internal/homeask/filing_preflight_test.go`: Go regression for filing preflight; translate only cases covering the advertised TS filer.
- `internal/homeask/filing_removed_recovery_test.go`: Go regression for filing removed recovery; translate only cases covering the advertised TS filer.
- `internal/homeask/filing_review20_test.go`: Go regression for filing review20; translate only cases covering the advertised TS filer.
- `internal/homeask/filing_round1_test.go`: Go regression for filing round1; translate only cases covering the advertised TS filer.
- `internal/homeask/filing_week.go`: personal filing week behavior stays Go/adapter-only.
- `internal/homeask/filing_week_test.go`: personal filing week test behavior stays Go/adapter-only.
- `internal/homeask/flock_unix.go`: Go flock unix implementation or support remains outside TS filer scope.
- `internal/homeask/flock_unix_test.go`: Go regression for flock unix; translate only cases covering the advertised TS filer.
- `internal/homeask/flock_windows.go`: Go flock windows implementation or support remains outside TS filer scope.
- `internal/homeask/gh_sync_move_test.go`: Go regression for gh sync move; translate only cases covering the advertised TS filer.
- `internal/homeask/group.go`: Go group implementation or support remains outside TS filer scope.
- `internal/homeask/group_test.go`: Go regression for group; translate only cases covering the advertised TS filer.
- `internal/homeask/hash_golden_test.go`: reference hash golden test for advertised validation, request identity or readback; port only shared black-box cases.
- `internal/homeask/held_admission_test.go`: Go regression for held admission; translate only cases covering the advertised TS filer.
- `internal/homeask/held_replay_escalation_test.go`: Go regression for held replay escalation; translate only cases covering the advertised TS filer.
- `internal/homeask/held_updates.go`: Go held updates implementation or support remains outside TS filer scope.
- `internal/homeask/held_updates_test.go`: Go regression for held updates; translate only cases covering the advertised TS filer.
- `internal/homeask/merge.go`: Go merge implementation or support remains outside TS filer scope.
- `internal/homeask/merge_test.go`: Go regression for merge; translate only cases covering the advertised TS filer.
- `internal/homeask/metadata_policy_test.go`: Go regression for metadata policy; translate only cases covering the advertised TS filer.
- `internal/homeask/model.go`: reference model for advertised validation, request identity or readback; port only shared black-box cases.
- `internal/homeask/model_test.go`: Go regression for model; translate only cases covering the advertised TS filer.
- `internal/homeask/move.go`: Go move implementation or support remains outside TS filer scope.
- `internal/homeask/move_filer_test.go`: Go regression for move filer; translate only cases covering the advertised TS filer.
- `internal/homeask/no_card_limits_test.go`: Go regression for no card limits; translate only cases covering the advertised TS filer.
- `internal/homeask/on_pick.go`: Go on pick implementation or support remains outside TS filer scope.
- `internal/homeask/on_pick_preflight.go`: Go on pick preflight implementation or support remains outside TS filer scope.
- `internal/homeask/on_pick_preflight_test.go`: Go regression for on pick preflight; translate only cases covering the advertised TS filer.
- `internal/homeask/on_pick_test.go`: Go regression for on pick; translate only cases covering the advertised TS filer.
- `internal/homeask/on_pick_vectors_test.go`: Go regression for on pick vectors; translate only cases covering the advertised TS filer.
- `internal/homeask/outcome_capability_order_test.go`: Go regression for outcome capability order; translate only cases covering the advertised TS filer.
- `internal/homeask/outcome_routing_concurrent_unix_test.go`: Go regression for outcome routing concurrent unix; translate only cases covering the advertised TS filer.
- `internal/homeask/outcome_routing_replay_test.go`: Go regression for outcome routing replay; translate only cases covering the advertised TS filer.
- `internal/homeask/pilots.go`: personal pilots behavior stays Go/adapter-only.
- `internal/homeask/pilots_daycap.go`: personal pilots daycap behavior stays Go/adapter-only.
- `internal/homeask/pilots_events.go`: personal pilots events behavior stays Go/adapter-only.
- `internal/homeask/pilots_links.go`: personal pilots links behavior stays Go/adapter-only.
- `internal/homeask/pilots_links_test.go`: personal pilots links test behavior stays Go/adapter-only.
- `internal/homeask/pilots_retired_test.go`: personal pilots retired test behavior stays Go/adapter-only.
- `internal/homeask/pilots_review_test.go`: personal pilots review test behavior stays Go/adapter-only.
- `internal/homeask/pilots_round2_test.go`: personal pilots round2 test behavior stays Go/adapter-only.
- `internal/homeask/pilots_test.go`: personal pilots test behavior stays Go/adapter-only.
- `internal/homeask/prepare.go`: reference prepare for advertised validation, request identity or readback; port only shared black-box cases.
- `internal/homeask/prepare_test.go`: reference prepare test for advertised validation, request identity or readback; port only shared black-box cases.
- `internal/homeask/problems_test.go`: Go regression for problems; translate only cases covering the advertised TS filer.
- `internal/homeask/project_not_found_test.go`: Go regression for project not found; translate only cases covering the advertised TS filer.
- `internal/homeask/questions_test.go`: Go regression for questions; translate only cases covering the advertised TS filer.
- `internal/homeask/readback_test.go`: reference readback test for advertised validation, request identity or readback; port only shared black-box cases.
- `internal/homeask/recent_pick.go`: Go recent pick implementation or support remains outside TS filer scope.
- `internal/homeask/recent_pick_test.go`: Go regression for recent pick; translate only cases covering the advertised TS filer.
- `internal/homeask/release_attention.go`: Go release attention implementation or support remains outside TS filer scope.
- `internal/homeask/release_attention_text_test.go`: Go regression for release attention text; translate only cases covering the advertised TS filer.
- `internal/homeask/release_errors.go`: Go release errors implementation or support remains outside TS filer scope.
- `internal/homeask/release_followup_test.go`: Go regression for release followup; translate only cases covering the advertised TS filer.
- `internal/homeask/release_missing_lookup_test.go`: Go regression for release missing lookup; translate only cases covering the advertised TS filer.
- `internal/homeask/release_notes_test.go`: Go regression for release notes; translate only cases covering the advertised TS filer.
- `internal/homeask/release_notice_pair_test.go`: Go regression for release notice pair; translate only cases covering the advertised TS filer.
- `internal/homeask/release_notice_review_test.go`: Go regression for release notice review; translate only cases covering the advertised TS filer.
- `internal/homeask/release_project_attention_test.go`: Go regression for release project attention; translate only cases covering the advertised TS filer.
- `internal/homeask/rootrun_claim_test.go`: personal rootrun claim test behavior stays Go/adapter-only.
- `internal/homeask/rootrun_fifo_unix_test.go`: personal rootrun fifo unix test behavior stays Go/adapter-only.
- `internal/homeask/rootrun_open_linux_test.go`: personal rootrun open linux test behavior stays Go/adapter-only.
- `internal/homeask/rootrun_open_unix.go`: personal rootrun open unix behavior stays Go/adapter-only.
- `internal/homeask/rootrun_open_windows.go`: personal rootrun open windows behavior stays Go/adapter-only.
- `internal/homeask/rootrun_script.go`: personal rootrun script behavior stays Go/adapter-only.
- `internal/homeask/roundtrip_test.go`: Go regression for roundtrip; translate only cases covering the advertised TS filer.
- `internal/homeask/secret.go`: reference secret for advertised validation, request identity or readback; port only shared black-box cases.
- `internal/homeask/secret_test.go`: reference secret test for advertised validation, request identity or readback; port only shared black-box cases.
- `internal/homeask/stopped.go`: reference stopped for advertised validation, request identity or readback; port only shared black-box cases.
- `internal/homeask/subject_key_test.go`: Go regression for subject key; translate only cases covering the advertised TS filer.
- `internal/homeask/testdata/cujgel/README.md`: Cujgel test vector retained for personal compatibility.
- `internal/homeask/testdata/cujgel/citadel-link.json`: Cujgel test vector retained for personal compatibility.
- `internal/homeask/testdata/cujgel/citadel-link.schema.json`: Cujgel test vector retained for personal compatibility.
- `internal/homeask/testdata/cujgel/negative-cases.json`: Cujgel test vector retained for personal compatibility.
- `internal/homeask/testdata/cujgel/positive-cases.json`: Cujgel test vector retained for personal compatibility.
- `internal/homeask/ui_filing.go`: Go ui filing implementation or support remains outside TS filer scope.
- `internal/homeask/ui_filing_test.go`: Go regression for ui filing; translate only cases covering the advertised TS filer.
- `internal/homeask/update.go`: Go update implementation or support remains outside TS filer scope.
- `internal/homeask/update_deleted_predecessor_test.go`: Go regression for update deleted predecessor; translate only cases covering the advertised TS filer.
- `internal/homeask/update_explicit_key_test.go`: Go regression for update explicit key; translate only cases covering the advertised TS filer.
- `internal/homeask/update_review_test.go`: Go regression for update review; translate only cases covering the advertised TS filer.
- `internal/homeask/update_routing_review_test.go`: Go regression for update routing review; translate only cases covering the advertised TS filer.
- `internal/homeask/update_test.go`: Go regression for update; translate only cases covering the advertised TS filer.
- `internal/homeask/vizier.go`: personal vizier behavior stays Go/adapter-only.
- `internal/homeask/vizier_test.go`: personal vizier test behavior stays Go/adapter-only.
- `internal/homeask/weekday_hold.go`: personal weekday hold behavior stays Go/adapter-only.
- `internal/homeask/weekday_hold_isol_test.go`: personal weekday hold isol test behavior stays Go/adapter-only.
- `internal/homeask/weekday_hold_test.go`: personal weekday hold test behavior stays Go/adapter-only.
- `internal/homeask/weekday_owner_recovery_test.go`: personal weekday owner recovery test behavior stays Go/adapter-only.
