# Citadel core and personal adapter split

Status: design only, bead `sendai-d7g`. Base Autarch `cc051e447c93f62766e8498a0295247a937b40ac` (local `origin/main` and HEAD, 2026-12-01). Dotfiles read-only `origin/main` was `c218c99540efdc9fdb26e3b4d083c6d60f2b9c4a`. SDK source inspected from sendai-next worktree commit `62806102cf39f9708198da0ae5ac3120095a62b8`; validate against the SDK actually shipped by the target bb before implementation. GitHub repository immutable node ID: `R_kgDOQ_RVYg` (`mistakeknot/Autarch`). zklw DNS failed on this laptop, so its CI status, fleet migration task and latest canonical source are unknown. This is a prerequisite failure, not evidence of migration. Reconcile against zklw and rebase/reclassify before implementation; do not push this plan or assume GitHub is current.

## Boundaries and compatibility

Keep plugin ID and storage namespace `autarch` (confirm actual installed ID with `bb plugin list` before cutover), `data.db`, card generation model, task polling, durable outboxes, wake delivery, UI, feed and `bb home` in Autarch. Core has no dependency on adapter, Go binary, personal services or home-directory conventions. Tasks is a declared dependency for card filing; lack of Tasks produces an explicit unavailable result without writes. Move personal implementations and host paths to `dotfiles/common/bb-plugins/citadel-personal/`, a separate plugin with its own package, SDK pin, identity, tests, settings and state; no shared database or source imports across plugin packages. Personal features contribute through the RPC boundary below. `serve.ts` and the root runner are adapter services, including 8110/8744 and credentials; generic project resolution uses bb project context and explicit mapping, not `autarch serve`. Preserve unresolved binding as visible and non-actionable, never guess a root.

The brief's execFile assertion is narrower on this base: `governor-runtime.ts` and `scripts/gh-sync-cards.ts` launch the Go filer; `server.ts` carries an `autarchBin` setting but does not directly launch it. Go filing has substantial behavior in `cmd/autarch/needsmk.go` and `internal/homeask`, outside this inventory. Port its **generic** protocol and tests into core rather than assuming a simple Tasks create is equivalent; adapter retains personal Go-specific extensions as needed. Audit all references beyond the plugin before later retiring old entry points.

## RPC v1 and authority

Use `defineRpcContract` with strict bounded Zod/Standard Schema inputs and JSON outputs; register via `bb.rpc.register`, invoke from another plugin with `bb.sdk.plugins.callRpc({pluginId, method, input, outputSchema, signal})`. SDK `rpc-contract.ts` specifies host-verified `{kind:'plugin',pluginId}` for plugin calls and `{kind:'client'}` for app, CLI, agents and bb; `backend-contract.ts` specifies validated input/output and an ephemeral, broadcast realtime signal. Neither the input nor a claimed thread ID proves identity. Add a v1 capabilities handshake and operator-configured allowlist of plugin IDs and per-capability grants, default deny for contributions/handlers; check `experimental_caller` on every privileged method, including registration, replay and acknowledgements. Clients cannot register handlers, claim adapter identity or turn a display action into authority. A plugin ID verifies the loaded caller, not the trustworthiness of its contents; grant deliberately. Use core's native CLI/tool execution context for thread identity; refuse when required context or authority cannot be established. UI picks retain explicit advisory attribution, not a fabricated verified human identity.

* `citadel.v1.fileCard({projectId,title,ask,requestKey,blocks?,urgency?,stopped?,ownerThreadId?})` -> `{status,taskId?,key?,generation?,warnings?}`. Strict ask/options and block limits; stable request key scoped by caller plus project, canonical identity and conflict detection, durable reservation and retry, routing comment and readback, existing exit states. Validate allowed owner thread against host state; no caller-supplied person grants authority. Registration alone is not a pick.
* `citadel.v1.rulings.list({after?,limit?,filter?})` -> ordered immutable `{events,nextCursor}`; `citadel.v1.rulings.subscribe({consumer,after?,limit?})` is a bounded replay/poll RPC returning the same cursor and `hasMore`, not a persistent RPC stream. Use ephemeral `realtime.publish` only as a hint for clients; plugins poll or use their own wake mechanism. Cursor is durable sequence, consumers persist their cursor; at-least-once delivery, stable event IDs and idempotent processing. Apply per-caller visibility and redact secrets. If a cursor expires return explicit reset-required; never silently skip.
* `citadel.v1.handlers.register({handlerId,method,version,events,priority?})` stores a bounded descriptor under the verified plugin ID, never an executable function or arbitrary URL. Core calls that plugin's declared RPC using `callRpc`; registration is idempotent per caller/name, checked against the grant, re-registered on load, with explicit unregister and stale/unavailable status. Durable dispatch rows keyed by pick ID + handler ID carry attempts, lease, timeout and result; at-least-once and replay-safe. Handler may return a proposed action/evidence; core independently rechecks generation, decision, permissions and safety before any action. Handler failure or absence leaves retryable work visible; no automatic execution or permission escalation. Avoid network calls inside DB transactions and preserve existing fencing/recovery semantics.
* `citadel.v1.contributions.upsert({kind:'evidence'|'catchup',externalId,revision,cardId?,payload,expiresAt?})` -> `{id,revision}` and `remove({kind,externalId})`; namespace by verified caller, validate size/content, allowed card linkage, link schemes, expiry and sensitivity. Store provenance and dedupe by caller/externalId/revision; no filesystem path access on behalf of a caller, no markup execution, no ruling or auto-close merely from contribution. A corresponding list for UI is filtered and safely rendered. Adapter can publish prevalidated references or bounded data; images use core-owned blob storage with hash/limits. Revoke grants and remove or quarantine contributions without deleting audit history.

No adapter: core starts, files and shows cards, records rulings, replays feeds and wakes; adapter-specific widgets/actions disappear or say unavailable, pending personal deliveries remain visibly pending and never auto-complete. No `serve`, runner, ledger, gh, or personal paths are contacted. Core status shows optional integrations separately from core readiness.

## Owner and filing

Introduce `owner.displayName` and stable `owner.id` setting, default to the bb user only if the host exposes a reliable user identity. Verify SDK support first; otherwise require setup or use neutral `the owner` (never derive security authority from OS username). Store stable owner ID snapshot with new picks where available and display name snapshot separately; historical `by='mk'`, old labels and immutable event payloads remain historical facts. Never bulk rewrite legacy actors or change semantic hashes. Explicitly distinguish configured display name, verified plugin caller and advisory browser attribution. New installs use a neutral configurable task label (e.g. `needs-owner`); upgraded installations recognize existing `needs-mk` label and old request markers alongside configured labels, with deterministic per-project mapping and no implicit label renames. Avoid duplicate ingestion when both labels exist. Parameterize UI/accessibility strings, push text, CLI help/output, feed injection, learning cards, skill and generated comments; compatibility renders historical text as recorded. Ensure two owners/names and Unicode pass tests.

Keep `bb home` as the one core CLI registration. Add `bb home file --project <id> --title <text> --ask-file <path> --request <key> [--blocks <ref>] [--urgency blocker --stopped <text>]` and a `citadel_file_card` agent tool with the same typed service and thread context. Do not revive `bb home ask`: its established exit 2 remains, pointing to `bb home file`. Preserve existing read and legacy drain commands. CLI and tool use the same internal filing service as plugin RPC, not an RPC call that assumes `client` is verified. Port validation, canonical identity, durable idempotency and collision semantics, delivery comment/readback, partial-failure retry, stale/ruled rejection, secrecy, hold/update behavior and blocker push once semantics from `internal/homeask` and its tests. Map exits 2/3/4/5 to existing meanings and return structured equivalent to tool/RPC. Enumerate Go functionality with parity tests before cutover, including pending/held files in `AUTARCH_CARD_STATE_DIR`; do not drop or double-file in-flight requests. Preserve old command in adapter only as an explicit compatibility shim after parity is proven; do not turn it into a second writer. No one should need Go to use core.

## Data continuity and cutover

Keep existing schema and plugin ID; add only numbered, transactional, forward-compatible additive migrations if the new contract needs tables. Do not rename/move the database. Continue legacy readers, schema refusal, verified backup, SQLite WAL handling and single-writer quiescence. Keep decisions, cards, requests, picks, events, obligations, card_writes, delivery attempts, cursors and idempotency IDs. No legacy ledger rewrite or duplication: adapter tails durable events with `home-<pick_id>` dedupe and a persisted cursor; existing ledger stays at its old location. Never treat it as the database source of truth. Existing images, evidence and Go filer pending state need explicit copying/import or adapter path overrides with permissions and hash checks, not silent path changes.

Extend `__tests__/cutover.test.ts`: build and populate the **actual base version** in an isolated data directory using its entry points, include open/withdrawn/resolved legacy asks, Tasks cards, rulings, progress events, in-flight outboxes, labels, bindings, held/partial Go filings, attachment and ledger IDs; stop old writer, snapshot SQLite with WAL-aware backup and retain old binaries/config. Start new core under same plugin ID with adapter absent, compare row counts, IDs, payloads, open queue and feeds, exercise legacy lifecycle and new file/pick/wake, restart and retry without duplicate effects. Install adapter, replay from before cutover, assert one ledger entry and idempotent delivery, repeat with crashes and two concurrent filings, then test missing Tasks, adapter reload and rollback. Confirm old reader compatibility with a copy; if additive version prohibits downgrade, restore the pre-cutover backup and reconcile any post-cutover events explicitly rather than running old code against a newer DB. Test on isolated bb only. Rollback freezes both writers first; never point both versions at the same live store.

## Adapter packaging and settings

Dotfiles installer should build/install `common/bb-plugins/citadel-personal` by local path using supported `bb plugin build` and `bb plugin install <path>` semantics after checking installed source, without silently overwriting another plugin. `install-macos.sh` currently treats `work-*` as work and missing/unrecognized profile as personal; this project requires a safer gate: install only on an explicitly recognized personal profile or separately provisioned personal-machine marker, and specifically never when profile is `work-wm` or any `work-*`. Missing/unknown means skip until personal identity is established. `install-server.sh` uses an explicit server-personal opt-in, not the work laptop's profile. Disable/remove only an adapter installation owned by this installer if a host changes profile; never uninstall user-managed plugin/settings. No implementation or installation in this phase.

| Existing setting | New home and continuity |
| --- | --- |
| `AUTARCH_RULINGS_LEDGER` | Adapter ledger path/disable setting; retain existing default and `off`, import cursor; no core ledger default. |
| `AUTARCH_LOOP_LAG_LOG` | Core opt-in diagnostic setting, default off, no personal path; compatibility alias for upgrade. |
| `AUTARCH_UQBAR_DIR` | Adapter Uqbar directory, no core default; preserve old env as migration alias. |
| `AUTARCH_REQUEST_REMINDERS_FROM` | Adapter reminder activation/cutoff setting; preserve watermark and opt-in. |
| `AUTARCH_NEEDSMK_PILOTS_OFF` | Adapter pilot enable flag, preserve inverted alias and default semantics on upgrade. |
| `AUTARCH_HOME_IMAGES` | Core attachment storage setting backed by plugin data directory for new installs; import or adapter-supplied old path on upgrade; no automatic deletion. |
| `AUTARCH_HOME_EVIDENCE` | Core content-addressed evidence store setting; adapter contributes personal evidence; import legacy path with verified hashes. |
| `AUTARCH_CARD_STATE_DIR` | Adapter Go-filer/pilot compatibility state; import outstanding request records into core before switching writers. |
| `AUTARCH_BIN` | Adapter legacy shim only during transition; remove after parity; core never executes it. |

Also move `serveAddr`, `serveTokenFile`, `serveProjectDirs`, runner, update timer/trigger paths, vizier naming/project defaults and any other home-directory assumptions discovered by a complete search to adapter settings; never copy a token into core or return it via RPC. Keep XDG-relative generic storage under bb's plugin storage. Environment aliases are transitional and documented with precedence and an explicit removal gate. Test-only `AUTARCH_REAL_BB` stays harness-only.

## Phases and acceptance

All phases retain a working old path until the replacement has passed parity; adapter absence is tested at each boundary. Use two independently installed plugin instances only in isolated bb, never two writers to the same state. Each phase commits independently during implementation, not in this design task. `npm ci`, `npm run typecheck`, `npm run lint`, `npm test` in the plugin directory are the existing baseline; `npm run e2e -- --mode fake --run-id <uuid> --out <outside-tree>` and `node scripts/check-e2e.mjs <file> --mode fake --run-id <uuid> --product-commit <sha> --scenarios <list>` use the existing harness. Real-bb requires isolated server/HOME and clean commit as documented in `e2e/README.md`. Record exact commit and fresh results; do not claim unrun tests passed.

1. Inventory and contract: rebase on zklw, check host SDK compatibility, capture current build and fixtures, add neutral settings and guarded v1 RPCs without changing behavior. Run baseline and focused RPC authentication, malicious-client, bounds, restart, contract and existing cutover tests. Adapter can be absent; existing plugin still runs.
2. Core filer: port Go generic paths, request journal and all failure/retry semantics; shadow compare with no duplicate writes, then test one writer at a time. Run `npm test -- --run __tests__/cutover.test.ts __tests__/cli.test.ts __tests__/card-integration.test.ts` plus full baseline and fake E2E; translate Go `internal/homeask` regression cases, including pending journal and racing requests. Keep old filer operational until parity and quiescence.
3. Adapter extraction: ship adapter package and installer gate, register granted contributions and handlers; preserve both plugins' behavior on personal host, core-only works on fresh host. Run baseline for each package, adapter tests, caller spoofing, missing/reloaded adapter, timeouts, lease replay and profile matrix; run fake E2E and isolated real-bb with both configurations. Treat personal service canaries as separate prerequisites, not permission to deploy.
4. Cutover and cleanup: backup/quiesce, migrate state and switch one writer, test restart, ledger and delivery dedupe, compare old/new UI and CLI, then remove legacy personal wiring from core. Retain explicit rollback bundle. Run full baselines and cutover/fake/isolated real-bb checks at exact target commit, verify work profile never installs adapter and clean-host filing works with no autarch binary. Reconcile required independent review and zklw automation before production rollout.

## Risks and unresolved gates

1. zklw may have newer source, unmerged state or migration registry; network prerequisite must be resolved and this inventory refreshed before coding. No fleet task claim or CI migration status was verified.
2. Two filers, in-flight Go state, SQLite namespace and ledger replay can duplicate a card, wake or ruling; exact writer handoff and recovery tests are release gates.
3. Caller identity is plugin-level, not human/thread authority; allowlists, grants, adversarial tests, generation checks and safe UI rendering are required before invoking adapters.
4. Owner default depends on a verified bb user API. If unavailable use neutral fallback and explicit setup; do not invent host identity. Check `bb home` namespace collision and SDK minimum version on actual host.
5. Current package uses legacy personal update/deploy machinery and an E2E harness coupled to Go and serve; both need independent replacement before removal. Core Tasks API support for all filer operations and durable cross-process subscriptions must be proven in implementation.
6. Governed Clavain route failed because the selected installation/policy is missing on this host; no frontier dispatch receipt or independent review was obtained. Required independent review remains open. `bd` workspace adapter was unavailable here; no bead claim or tracker update was made. No user decision is required to prepare this design; the unavailable SDK owner identity and operational gates need resolution before cutover.

## Split map for mixed files

The inventory marks mixed files `SPLIT`; these rules specify their extraction. Core keeps generic framework, persistence, schemas, bounded execution, tests and UI. Adapter owns the named integrations and their settings, presentation and tests, communicated over the v1 boundary. Historical compatibility fixtures do not change.

- `server.ts`, `contract.ts`, `app.tsx`, `package.json`, lockfile and identity: keep generic wiring, shared methods, UI and package identity in core; extract serve, governor, pilot, update-runner, personal widgets and registration to adapter package. Build each package independently and pin compatible SDKs.
- `service.ts`, `store.ts`, `migrations.ts`, `model.ts`: retain legacy tables and generic card, outbox and state machines in core; adapter owns Cujgel/Uqbar/pilot interpretation and contributions. Keep old columns/tables readable and immutable even after extraction.
- `tasks.ts`, `cards.ts`, `cardwrites.ts`, `cardstate.ts`, `queue.ts`, `queueview.ts`, `cli.ts`: keep portable Tasks operations, request and lifecycle rules, CLI and generic rendering; adapter supplies personal label compatibility, personal card-state sources and old Go command shim. Existing label lookup remains a core compatibility mapping, not personal authority.
- `pickhandler.ts`, `onpick.ts`, `pickhead.ts`, `picktarget.ts`, `wakes.ts`, `wake-target.ts`, `notifier.ts`, `delegation.ts`: keep generic generation checks, durable delivery, wake and explicit user grants; extract personal routing, GitHub/runner evidence, vizier defaults and personal handler implementations. Do not weaken existing checks when the evidence provider is absent.
- `ruling.ts`, `ledger.ts`, `feed.ts`, `catchup.ts`, `evidence.ts`, `evidencestore.ts`, `otherimages.ts`: core retains storage and generic read/render interfaces, immutable events and delivery; adapter owns ledger projection, Uqbar sink, personal sources and legacy paths. Owner attachments remain core managed.
- `moves.ts`, `movehandlers.ts`, `moveexport.ts`, `updates.ts`, `trigger.ts`, `ideas.ts`, `learn.ts`: core keeps inert data representation and general rendering; adapter owns rootrun, personal move execution, update runner, trigger destinations and personal workflow content. No contribution runs a move.
- `ui/settings.tsx`, `ui/catchup.tsx`, `ui/asks.tsx`, `ui/evidence.tsx`, `ui/blocks.tsx`, `ui/identity.ts`, `ui/learn.tsx`, `ui/update.tsx`, `ui/vizier.tsx`, `learn/*`, README, overview and skill: preserve neutral screens and docs in core; personal panels, how-tos, named roles and integration settings move to adapter. All dynamic owner copy is parameterized.
- `scripts/build-identity.mjs` and `e2e/*`: preserve reproducible isolated core identity and generic harness; adapter gets Go/serve/runner dependent build identity and personal scenarios. Split marked test files by the same boundary, retaining shared regression assertions in core and moving personal integration assertions to the adapter; frozen old-version fixtures stay in core for cutover.

## File classification at the pinned base

All 480 tracked plugin files are enumerated, including non-code assets and fixtures to make the inventory auditable. Counts assign each original file to exactly one **primary** bucket; `SPLIT` means new adapter pieces and/or tests are extracted while the original is counted in core. Delete count zero: remove obsolete copies only after parity; historical fixtures remain frozen. Reasons name the planned destination, not a claim the refactor is complete. The per-file inventory is scoped to `integrations/bb-plugin-autarch/`; the Go filer and external consumers require the separate parity audit above.

Primary file counts: core **407**, adapter **73**, delete **0**; total **480**.

### Core

- `.gitignore`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `.oxlintrc.json`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `PLUGIN_OVERVIEW.md`: SPLIT: retain generic PLUGIN_OVERVIEW.md behavior; extract personal integrations, defaults and wiring into adapter.
- `README.md`: SPLIT: retain generic README.md behavior; extract personal integrations, defaults and wiring into adapter.
- `__tests__/activation-refusal.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/approvals.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/archive-bringback-ui.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/archive.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/ask-problems.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/asks.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/backtick-command.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/backup-crash-child.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/backup.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/batch-a-buttons.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/blocker-push.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/bringback-intent.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/bringback.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/build-identity.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/card-integration.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/card-link.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/card-lookup.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/card-option-ui.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/card-request-line.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/card-rig.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/cards.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/cardwrites.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/catchup-cap.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/catchup-markseen.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/catchup-readable.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/catchup.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/check-e2e.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/cli.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/clicktiming.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/command-roles.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/commandblock-ui.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/commandtext.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/configure.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/confirm-tap-callsites.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/confirm-tap-lifecycle.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/contract-cli.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/conversation-ui.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/conversation.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/cutover.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/delegation.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/design-roles.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/docmarkdown.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/docread.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/docreader-ui.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/docs.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/event-loop-turns.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/evidence-images.test.tsx`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/evidence-lightbox.test.tsx`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/evidence-parity.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/evidence.test.tsx`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/export-child.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/export.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fake-bb-server.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fake-bb-server.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/feed.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/fence.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/cards/asking-thread.json`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/cards/auto-close.json`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/cards/blocks.json`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/cards/home-ask.json`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/cards/home-move.json`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/fixtures/cards/request.json`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/cards/root-run.json`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/e2e/accept/fake.jsonl`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/e2e/accept/real-bb.jsonl`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/e2e/reject/dirty.jsonl`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/e2e/reject/duplicated.jsonl`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/e2e/reject/empty.jsonl`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/e2e/reject/malformed-types.jsonl`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/e2e/reject/missing-evidence.jsonl`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/fixtures/e2e/reject/mixed-run-id.jsonl`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/e2e/reject/old-app-source.jsonl`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/e2e/reject/old-plugin-source.jsonl`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/e2e/reject/old-serve.jsonl`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/e2e/reject/partial.jsonl`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/e2e/reject/same-commit-other-run.jsonl`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/e2e/reject/short-hash.jsonl`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/e2e/reject/stale-commit.jsonl`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/e2e/reject/stale-tree.jsonl`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/e2e/reject/wake-count-2.jsonl`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/e2e/reject/wake-pending.jsonl`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/e2e/reject/wrong-mode.jsonl`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/fixtures/legacy-b05ebaf/home-ui.sh`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/legacy-b05ebaf/install-home-your-move.sh`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/pickhandler-race.mjs`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/fixtures/pickhandler-restart.mjs`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/fixtures/v6-reader/MANIFEST.sha256`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/README.md`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/askbody.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/backup.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/card-metadata.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/cards.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/cardwrites.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/delegation.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/evidence.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/feed.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/group.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/holdend.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/hostLimits.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/ledger.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/migrations.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/model.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/moves.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/notifier.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/otherimages.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/ownwords.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/pushtiming.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/ruling.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/service.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/stopped.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/store.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/tasks.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/fixtures/v6-reader/wakes.ts`: Frozen historical compatibility fixture; retain byte-for-byte for cutover.
- `__tests__/glance.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/group.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/hash-golden-helper.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/hash-golden.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/header-interactions.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/header-layouts.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/helpers.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/hold-ends.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/holds-polling-load.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/holds.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/home-gates-parity.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/home-option-target.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/home-ui-engine.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/home-ui-safety.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/home-wiring.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/host-limits.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/ideas-ui.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/ideas.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/inbox-ui.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/inline-command.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/later-ui.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/later.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/learn.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/ledger.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/legacy-lock.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/links.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/lint-ratchet.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/markdown.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/migrations.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/model.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/more-waiting-ui.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/move-filing.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/moves-export.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/moves.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/multi-pick.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/next-card-after-action.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/nextcard.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/no-exec.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/not-delivered-ui.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/not-delivered-unknown-asker.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/not-delivered.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/notepost.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/notice-batching.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/numbered-command.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/one-waiting-count.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/onpick-ingest.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/onpick-presentation.test.tsx`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/onpick-vectors.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/onpick.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/orchcompat/answer-routing.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/other-box-ui.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/other-box.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/other-images.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/ownership.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/phone-app.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/phone-undo.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/pick-action-readback.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/pick-capture-entry.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/pick-ledger-readback.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/pick-outbox-controls.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/pick-reason-digest.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/pick-relay-core.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/pick-send-deadline.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/pickfacts.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/pickhandler-constructor.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/pickhandler-evaluate.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/pickhandler-native-races.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/pickhandler-recovery.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/pickhandler-review232.test.tsx`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/pickhandler-rollback.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/pickhandler-runtime.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/pickhandler-scenarios.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/pickhandler-stage4-rig.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/pickhandler.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/pickhead.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/picktarget.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/project-filter-next-card.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/project-filter-ui.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/project-filter.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/properties.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/queue-without-owed.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/queue.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/real-env.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/review-fixes.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/rig-acceptance.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/rig-isolation.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/rigexec.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/ruling-race.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/ruling.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/seams.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/secret-card-ui.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/secret-card.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/serve.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/service-helpers.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/service.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/settled.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/setup/turn-event-loop.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/shadow-readback-regression.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/singleflight.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/static-scan.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/stopped.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/store-crash-child.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/store-crash.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/store.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/subject-key.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/tasks-fake.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/tasks.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/thin-wakes.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/traceability.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/trigger.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/ui.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/unreadable-card-notice.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/unreadable-card-ui.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/unreadable-card.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/update-ui.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/updates.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/ux-rulings.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/v2-home.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/v2-reader-child.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/v2build.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/v6build.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/waiting-ui.test.tsx`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/waiting.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/wake-target.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/wakes-helpers.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/wakes.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `__tests__/wiring.test.ts`: SPLIT: preserve generic and compatibility assertions; relocate personal integration cases to adapter.
- `__tests__/write-scope.test.ts`: Retain test or fixture for generic card, UI, storage or delivery behavior; parameterize owner.
- `app.tsx`: SPLIT: retain generic app.tsx behavior; extract personal integrations, defaults and wiring into adapter.
- `archive.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `askbody.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `asks.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `assets/citadel.svg`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `backup.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `card-metadata.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `cardlabel.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `cards.ts`: SPLIT: retain generic cards.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `cardstate.ts`: SPLIT: retain generic cardstate.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `cardwrites.ts`: SPLIT: retain generic cardwrites.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `catchup.ts`: SPLIT: retain generic catchup.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `cli.ts`: SPLIT: retain generic cli.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `components.json`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `components/ui/button.tsx`: Reusable presentation or utility code remains in core.
- `components/ui/card.tsx`: Reusable presentation or utility code remains in core.
- `components/ui/checkbox.tsx`: Reusable presentation or utility code remains in core.
- `components/ui/coarse-pointer-sizing.ts`: Reusable presentation or utility code remains in core.
- `components/ui/dialog.tsx`: Reusable presentation or utility code remains in core.
- `components/ui/hooks/use-compact-viewport.tsx`: Reusable presentation or utility code remains in core.
- `components/ui/hooks/use-media-query.ts`: Reusable presentation or utility code remains in core.
- `components/ui/hooks/use-pointer-coarse.ts`: Reusable presentation or utility code remains in core.
- `components/ui/icon.tsx`: Reusable presentation or utility code remains in core.
- `components/ui/input.tsx`: Reusable presentation or utility code remains in core.
- `components/ui/motion.ts`: Reusable presentation or utility code remains in core.
- `components/ui/overlay-trigger.ts`: Reusable presentation or utility code remains in core.
- `components/ui/responsive-overlay.tsx`: Reusable presentation or utility code remains in core.
- `contract.ts`: SPLIT: retain generic contract.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `conversation.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `delegation.ts`: SPLIT: retain generic delegation.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `docread.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `e2e/README.md`: SPLIT: retain isolated core harness; move personal service scenarios and dependencies to adapter.
- `e2e/child.ts`: SPLIT: retain isolated core harness; move personal service scenarios and dependencies to adapter.
- `e2e/fake-bb.mjs`: SPLIT: retain isolated core harness; move personal service scenarios and dependencies to adapter.
- `e2e/harness.ts`: SPLIT: retain generic harness.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `e2e/launcher.ts`: SPLIT: retain isolated core harness; move personal service scenarios and dependencies to adapter.
- `e2e/ownership.ts`: SPLIT: retain isolated core harness; move personal service scenarios and dependencies to adapter.
- `e2e/preflight.ts`: SPLIT: retain generic preflight.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `e2e/real.ts`: SPLIT: retain generic real.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `e2e/rig.ts`: SPLIT: retain isolated core harness; move personal service scenarios and dependencies to adapter.
- `e2e/rigexec.ts`: SPLIT: retain isolated core harness; move personal service scenarios and dependencies to adapter.
- `e2e/scenarios/index.ts`: SPLIT: retain generic index.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `e2e/scenarios/pick-handler.ts`: SPLIT: retain isolated core harness; move personal service scenarios and dependencies to adapter.
- `e2e/secret-card-preview.ts`: SPLIT: retain isolated core harness; move personal service scenarios and dependencies to adapter.
- `e2e/v2-holder.src`: SPLIT: retain isolated core harness; move personal service scenarios and dependencies to adapter.
- `evidence.ts`: SPLIT: retain generic evidence.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `evidencestore.ts`: SPLIT: retain generic evidencestore.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `export.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `feed.ts`: SPLIT: retain generic feed.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `group.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `holdend.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `hooks/useBrowserDimmingModal.ts`: Reusable presentation or utility code remains in core.
- `hostLimits.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `ideas.ts`: SPLIT: retain generic ideas.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `identity.json`: SPLIT: retain generic identity.json behavior; extract personal integrations, defaults and wiring into adapter.
- `learn.ts`: SPLIT: retain generic learn.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `learn/01-what-home-is.md`: SPLIT: retain general guidance; move personal workflows and parameterize owner copy.
- `learn/02-cards-and-options.md`: SPLIT: retain general guidance; move personal workflows and parameterize owner copy.
- `learn/03-your-move-vs-waiting.md`: SPLIT: retain general guidance; move personal workflows and parameterize owner copy.
- `learn/04-vizier-and-sub-viziers.md`: SPLIT: retain general guidance; move personal workflows and parameterize owner copy.
- `learn/05-gates.md`: SPLIT: retain general guidance; move personal workflows and parameterize owner copy.
- `learn/06-scripts.md`: SPLIT: retain general guidance; move personal workflows and parameterize owner copy.
- `learn/07-idea-box.md`: SPLIT: retain general guidance; move personal workflows and parameterize owner copy.
- `learn/08-when-something-is-wrong.md`: SPLIT: retain general guidance; move personal workflows and parameterize owner copy.
- `ledger.ts`: SPLIT: retain generic ledger.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `lib/portal-scope.ts`: Reusable presentation or utility code remains in core.
- `lib/utils.ts`: Reusable presentation or utility code remains in core.
- `lint-lock.json`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `migrations.ts`: SPLIT: retain generic migrations.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `model.ts`: SPLIT: retain generic model.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `moveexport.ts`: SPLIT: retain generic moveexport.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `movehandlers.ts`: SPLIT: retain generic movehandlers.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `moves.ts`: SPLIT: retain generic moves.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `notepost.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `notifier.ts`: SPLIT: retain generic notifier.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `onpick.ts`: SPLIT: retain generic onpick.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `otherimages.ts`: SPLIT: retain generic otherimages.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `ownwords.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `package-lock.json`: SPLIT: retain generic package-lock.json behavior; extract personal integrations, defaults and wiring into adapter.
- `package.json`: SPLIT: retain generic package.json behavior; extract personal integrations, defaults and wiring into adapter.
- `pickcapture.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `pickfacts.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `pickhandler.ts`: SPLIT: retain generic pickhandler.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `pickhead.ts`: SPLIT: retain generic pickhead.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `pickquery.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `pickreadback.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `picktarget.ts`: SPLIT: retain generic picktarget.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `pushtiming.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `queue.ts`: SPLIT: retain generic queue.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `queueview.ts`: SPLIT: retain generic queueview.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `ruling.ts`: SPLIT: retain generic ruling.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `scripts/build-identity.d.mts`: Retain portable build or verification helper; remove personal assumptions where present.
- `scripts/build-identity.mjs`: SPLIT: retain generic build-identity.mjs behavior; extract personal integrations, defaults and wiring into adapter.
- `scripts/check-e2e.mjs`: Retain portable build or verification helper; remove personal assumptions where present.
- `scripts/check-lint-ratchet.d.mts`: Retain portable build or verification helper; remove personal assumptions where present.
- `scripts/check-lint-ratchet.mjs`: Retain portable build or verification helper; remove personal assumptions where present.
- `scripts/rig-acceptance.jq`: Retain portable build or verification helper; remove personal assumptions where present.
- `scripts/source-hash.d.mts`: Retain portable build or verification helper; remove personal assumptions where present.
- `scripts/source-hash.mjs`: Retain portable build or verification helper; remove personal assumptions where present.
- `secret.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `server.ts`: SPLIT: retain generic server.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `service.ts`: SPLIT: retain generic service.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `settled.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `skills/home/SKILL.md`: SPLIT: retain generic SKILL.md behavior; extract personal integrations, defaults and wiring into adapter.
- `stopped.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `store.ts`: SPLIT: retain generic store.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `tasks.ts`: SPLIT: retain generic tasks.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `traceability.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `trigger.ts`: SPLIT: retain generic trigger.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `tsconfig.json`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `ui/actionerror.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/archive.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/asks.tsx`: SPLIT: retain generic asks.tsx behavior; extract personal integrations, defaults and wiring into adapter.
- `ui/blocks.tsx`: SPLIT: retain generic blocks.tsx behavior; extract personal integrations, defaults and wiring into adapter.
- `ui/buttons.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/cardlink.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/catchup.tsx`: SPLIT: retain generic catchup.tsx behavior; extract personal integrations, defaults and wiring into adapter.
- `ui/clicktiming.ts`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/commandtext.ts`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/confirmtap.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/conversation.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/copy.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/docmarkdown.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/docreader.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/evidence-lightbox.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/evidence.tsx`: SPLIT: retain generic evidence.tsx behavior; extract personal integrations, defaults and wiring into adapter.
- `ui/glance.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/holdend.ts`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/holdendline.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/ideas.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/identity.ts`: SPLIT: retain generic identity.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `ui/inbox.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/learn.tsx`: SPLIT: retain generic learn.tsx behavior; extract personal integrations, defaults and wiring into adapter.
- `ui/links.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/markdown.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/mergegroups.ts`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/morewaiting.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/multipick.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/nextcard.ts`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/notices.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/other.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/pickhold.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/poll.ts`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/projectfilter.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/projectfilterstore.ts`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/secret.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/settings.tsx`: SPLIT: retain generic settings.tsx behavior; extract personal integrations, defaults and wiring into adapter.
- `ui/singleflight.ts`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/stack.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/tabs.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/unreadable.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `ui/update.tsx`: SPLIT: retain generic update.tsx behavior; extract personal integrations, defaults and wiring into adapter.
- `ui/vizier.tsx`: SPLIT: retain generic vizier.tsx behavior; extract personal integrations, defaults and wiring into adapter.
- `ui/waiting.tsx`: Retain generic UI; replace personal copy and render optional contributions through core contracts.
- `updates.ts`: SPLIT: retain generic updates.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `vitest.config.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `waiting.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `waitingcount.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `wake-attribution.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `wake-attribution.typecheck.ts`: Retain core data, card, UI, delivery, configuration or test infrastructure; generalize owner and paths.
- `wake-target.ts`: SPLIT: retain generic wake-target.ts behavior; extract personal integrations, defaults and wiring into adapter.
- `wakes.ts`: SPLIT: retain generic wakes.ts behavior; extract personal integrations, defaults and wiring into adapter.

### Adapter

- `__tests__/cujgel-card.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/cujgel-migration.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/cujgel-open.test.tsx`: Personal integration and its tests or fixtures move together.
- `__tests__/deploy-tool/binding.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/deploy-tool/closure-paths.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/deploy-tool/commands.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/deploy-tool/data-rawbyte-names.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/deploy-tool/data-symlinks.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/deploy-tool/deploy.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/deploy-tool/lock.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/deploy-tool/pluginfile.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/deploy-tool/publish.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/deploy-tool/record.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/deploy-tool/recovery.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/deploy-tool/review-fixes.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/deploy-tool/rig.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/deploy-tool/round3.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/deploy-tool/round4.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/deploy-tool/round5.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/deploy-tool/trust.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/fixtures/governor-golden.json`: Personal integration and its tests or fixtures move together.
- `__tests__/fixtures/governor-zero-pace.json`: Personal integration and its tests or fixtures move together.
- `__tests__/followthrough-reminder.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/followthrough-target.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/followthrough-wiring.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/ghsync.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/ghview.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/governor-golden.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/governor-panel.test.tsx`: Personal integration and its tests or fixtures move together.
- `__tests__/governor-runtime.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/governor.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/home-ui-install-build.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/home-ui-script.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/install-failure-paths.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/install-script.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/mergerecheck.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/pilotmetrics.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/request-reminder-evidence.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/request-reminder-wiring.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/request-reminders.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/restore-script.test.ts`: Personal installation/deployment regression coverage follows its tooling.
- `__tests__/root-fsid-migration.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/root-launcher.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/rootrun.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/vizier-messages.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/vizier-resolver.test.ts`: Personal integration and its tests or fixtures move together.
- `__tests__/vizier-service-wiring.test.ts`: Personal integration and its tests or fixtures move together.
- `cujgel.ts`: Personal integration and its tests or fixtures move together.
- `deploy.json`: Personal deployment target and identity live with the adapter.
- `followthrough-reminder.ts`: Personal integration and its tests or fixtures move together.
- `followthrough-target.ts`: Personal integration and its tests or fixtures move together.
- `ghsync.ts`: Personal integration and its tests or fixtures move together.
- `ghview.ts`: Personal integration and its tests or fixtures move together.
- `governor-policy.ts`: Personal integration and its tests or fixtures move together.
- `governor-runtime.ts`: Personal integration and its tests or fixtures move together.
- `governor.md`: Personal integration and its tests or fixtures move together.
- `governor.ts`: Personal integration and its tests or fixtures move together.
- `mergerecheck.ts`: Personal integration and its tests or fixtures move together.
- `pilotmetrics.ts`: Personal integration and its tests or fixtures move together.
- `request-reminder-evidence.ts`: Personal integration and its tests or fixtures move together.
- `request-reminder-runtime.ts`: Personal integration and its tests or fixtures move together.
- `request-reminders.ts`: Personal integration and its tests or fixtures move together.
- `rootrun.ts`: Personal integration and its tests or fixtures move together.
- `scripts/gh-sync-cards.ts`: Personal integration and its tests or fixtures move together.
- `scripts/gh-sync-dryrun.ts`: Personal integration and its tests or fixtures move together.
- `scripts/gh-util.ts`: Personal integration and its tests or fixtures move together.
- `scripts/governor-golden.py`: Personal integration and its tests or fixtures move together.
- `scripts/governor-replay.py`: Personal integration and its tests or fixtures move together.
- `serve.ts`: Personal service or presentation; move behind the adapter boundary.
- `ui/cujgelopen.ts`: Personal integration and its tests or fixtures move together.
- `ui/governor.tsx`: Personal integration and its tests or fixtures move together.
- `ui/rootrun.tsx`: Personal integration and its tests or fixtures move together.
- `vizierMessages.ts`: Personal integration and its tests or fixtures move together.

### Delete

None at this base.
