# Upstream

This page is for maintainers of OMP Oracle, the Oh My Pi (OMP) fork of [`fitchmultz/pi-oracle`](https://github.com/fitchmultz/pi-oracle) published on npm as `omp-oracle`, recording what the fork preserves from upstream, what it changes, and how to sync upstream commits.

Companion docs: [Documentation](README.md) · [Architecture](ARCHITECTURE.md) · [Compatibility](COMPATIBILITY.md) · [Test plan](TEST_PLAN.md) · [Platform smoke](PLATFORM_SMOKE.md) · [Release](RELEASE.md) · [Changelog](../CHANGELOG.md).

## What is preserved

The fork keeps upstream history, everyday user and agent entry points, on-disk state paths, and authorship intact:

- **Git history.** The fork branched from upstream `main` at the `upstream-compat-20260918` merge and retains every upstream commit.
- **User and agent contracts.** `/oracle`, `/oracle-followup`, `/oracle-auth`, `/oracle-read`, `/oracle-status`, `/oracle-cancel`, and `/oracle-clean`; `oracle_preflight`, `oracle_auth`, `oracle_submit`, `oracle_read`, and `oracle_cancel`; and the `/oracle` and `/oracle-followup` prompt templates.
- **Runtime and state identifiers.** The job directory layout under `${PI_ORACLE_JOBS_DIR:-/tmp}/oracle-<job-id>/`, the `PI_ORACLE_*` environment variables, `/tmp/pi-oracle-state`, and the `pi-oracle-auth-*` diagnostics directories under the system temporary directory, so existing configurations and saved jobs keep working across the package rename.
- **Validation harness.** `pnpm run verify:oracle`, `pnpm run sanity:oracle` in [Test plan](TEST_PLAN.md#what-each-check-covers), the [Crabbox suites](PLATFORM_SMOKE.md), and `pnpm run release:proof:chatgpt-presets` in [ChatGPT preset proof](RELEASE.md#chatgpt-preset-proof).
- **License and authorship.** MIT license; Mitch Fultz is credited as a contributor in `package.json` and `README.md`.

## What the fork changes

OMP Oracle extends upstream with opt-in shared-Chrome transports, Oh My Pi host and programmatic entry points, collection and driver hardening, and fork-owned release automation:

- **Package identity.** Published on npm as `omp-oracle` from `alphastorm/omp-oracle`; upstream's `pi-oracle` package remains separate and cannot stay installed alongside `omp-oracle`.
- **Opt-in shared-Chrome transports for ChatGPT.** Adds the [existing-Chrome relay](ARCHITECTURE.md#existing-chrome-relay-transport) via `browser.chatGptRelayEndpoint` and the [managed browser](ARCHITECTURE.md#managed-browser-transport) via `browser.chatGptManagedProfileDir`, pinning commands to one job-owned tab without `Page.bringToFront` or `chrome://downloads` scraping, plus CDP frame capture and native Markdown export for `deep_research` ([Design lineage](ARCHITECTURE.md#design-lineage)).
- **Oh My Pi host compatibility.** Node worker launch, project-trust probing via `ctx.isProjectTrusted?.() ?? true` and standalone config compatibility on hosts without Pi's trust exports, dual interactive input consumption (`handled: true` and `action: "handled"`), rejected `sendUserMessage` handling, and tolerating transient `/backend-api/me` `403` probes when the ChatGPT composer is usable.
- **Programmatic bridge and `/oracle-run`.** Registers the `omp.pi-oracle.programmatic.v1` symbol on `globalThis` and `/oracle-run <preflight|submit|read> <request.json> <result.json> [<marker.json>]` (`extensions/oracle/lib/run-command.ts`) for host-side tool execution without a model turn.
- **Cross-project job inspection.** Adds optional `projectId` on `oracle_read` and `--projectId` on `/oracle-status` and `/oracle-read` so jobs under the shared jobs root can be read across projects only when the owning project root is named explicitly.
- **Job observability fields.** Records `promptSendState` (`not_sent`, `attempted`, `accepted`), stable worker `errorCode` values, `observedSelection` for product, model, effort, and Deep Research provenance, and `observedTurn` duration metadata in `job.json` and read outputs.
- **ChatGPT UI and collection hardening.** Shared UI control vocabulary in `extensions/oracle/worker/chatgpt-ui-helpers.mjs`, keyboard-driven thinking-effort slider stepping with reopen recovery, stale-stop and one-per-job missing-turn reload recovery, bound-turn capture with transport-URL redaction in `extensions/oracle/worker/response-capture.mjs`, and non-sending recollection (`oracle_read` with `action: "recollect"`).
- **Fast compression probes for whole-repo archives.** Uses fast compression probes between exact boundary builds when pruning oversized whole-repo `.` archives in `extensions/oracle/lib/archive.ts` (see [Archive size probes](ARCHITECTURE.md#archive-size-probes)).
- **`agent-browser` `0.45.0` driver contract, isolation, and prompt stdin transport.** Requires `agent-browser` `0.45.0` or newer and runs it from a private working directory with an allowlisted environment, so `AGENT_BROWSER_*` variables, project `agent-browser.json` files, and user configuration other than proxy and browser-executable settings cannot change it. Bounds driver commands (`agent_browser_timeout`), sends ChatGPT prompts over `batch` stdin with normalized length and SHA-256 checks before send, sets `AGENT_BROWSER_NO_WEBMCP=1` and `AGENT_BROWSER_NO_VERSION_CHECK=1`, closes only listed sessions, and removes `.config` and `.target` sidecars after `agent-browser session list` confirms absence.
- **Secret scrubbing and local path ownership checks.** Scrubs every `SWEET_COOKIE_*_SAFE_STORAGE_PASSWORD` variable by pattern before spawning browser, helper, or archive subprocesses, ignores symlinked, foreign-owned, or group/world-writable job directories and `job.json` files on POSIX, and refuses symlinked or foreign-owned `PI_ORACLE_STATE_DIR` roots.
- **CI, proofs, brand assets, and trusted publishing.** Runs the GitHub Actions local gate in `.github/workflows/ci.yml`, offline real-Chromium capture proof via `pnpm run proof:capture`, macOS and Ubuntu [Crabbox requirement](PLATFORM_SMOKE.md), GitHub Pages site and [brand assets](BRANDING.md), and OpenID Connect (OIDC) npm trusted publishing with provenance attestations in `.github/workflows/release.yml`.
- **Documentation.** Organized by reader role across `README.md` and `docs/`, verified by `pnpm run test:docs`.

Per-release changes are recorded in [Changelog](../CHANGELOG.md).

## Tracking upstream

A fresh clone has no remote for [`fitchmultz/pi-oracle`](https://github.com/fitchmultz/pi-oracle); add one without its tags before you sync: `git remote add --no-tags upstream https://github.com/fitchmultz/pi-oracle.git`. Upstream's `v*` tag names collide with the fork's release tags (see the release tags rule below), and a fetched `v0.5.0` would block the fork's own.

1. Merge upstream `main` with an explicit merge commit, never a rebase. Port the runtime and test changes the fork shares, and keep what the fork owns ([What the fork changes](#what-the-fork-changes)).
2. Record the sync at the top of [Sync record](#sync-record): the merge date, the upstream commit with its date and `pi-oracle` version, what was adopted, and what was reviewed and not adopted, with the reason.
3. Run `pnpm run verify:oracle`. A merge that touches archive packing, process cleanup, runtime or browser profile handling, package metadata, or the Crabbox harness also requires the platform runs in [Platform smoke](PLATFORM_SMOKE.md).
4. Land the merge commit on `main` by fast-forward, so `main` keeps the upstream commit as a parent.

Sync rules:

- **Merge, never rebase, and never squash a sync.** Shared upstream history stays intact through explicit merge commits. A squash merge drops the upstream parent: the 2026-10-31 sync landed that way, and GitHub reported the fork behind upstream until the next merge restored the ancestry ([Sync record](#sync-record)). Later changes are selectively ported where the fork's runtime and release gates diverge.
- **Release tags and version numbering.** Upstream's `v0.1.0`–`v0.7.20` tags remain in `fitchmultz/pi-oracle`. Their names collide with the fork's own `v*` tags, and a `v*` tag pushed to this repository starts `.github/workflows/release.yml`. The fork's `v*` tags and npm versions restarted at `0.1.0` (based on upstream `0.7.20`), and the [Changelog](../CHANGELOG.md) records the upstream base above the preserved upstream history divider.
- **Upstream contributions.** Fixes that are not specific to Oh My Pi are candidates for upstream pull requests; the relay transport, the managed browser, `/oracle-run`, and the `omp.pi-oracle.programmatic.v1` bridge remain fork-owned unless upstream requests them.

Community project; not affiliated with or endorsed by the Oh My Pi maintainers, the `pi-oracle` maintainer, OpenAI, or xAI.

## Sync record

### 2026-12-25 — upstream `392670f` (`pi-oracle` 0.7.62)

Merged upstream `392670f` (2026-12-25, `pi-oracle` 0.7.62) for ancestry only. Two changes were adopted separately in [#81](https://github.com/alphastorm/omp-oracle/pull/81):

- `8f8cc90`, `0aa59b9`, and `392670f`: Pi `1.12.0` as the development baseline, with the fork's caret ranges, pnpm lockfile, `typebox` `^1.3.34`, and optional wildcard peers instead of upstream's exact pins.
- `5e68464`: the optional live-smoke model moves to `glm-5.4`, because Pi 1.12's catalogue no longer lists `glm-5.2`. Its other corrections describe upstream's own archive limits, status tool, and worker usage text.

Reviewed and not adopted:

- `7bdfe59`: candidate IDs for an ambiguous job prefix. The fork accepts only full job IDs.
- `eb8e8b9`: rejecting a ChatGPT tier on a Grok job. The fork already rejects `preset` with `provider: "grok"`.
- `adb0816`: removes compatibility paths and reworks upstream's CI. The fork still accepts `chat.openai.com` conversation links and keeps `.oracle-context` out of archives.
- `f9f2f16` and `f12d106`: dependency pins, narrower internal exports, test discovery, and release actions for upstream's file layout.
- `8c4b150`: README and reference rewrite for upstream's commands and tools.
- `6cd2545`, `b28a2bb`, `4b7fd1d`, `3c7bb63`, `11fae7d`, `a164b50`, `d783bf3`, and `9f4c73a`: upstream version commits.

### 2026-12-11 — upstream `401583f` (`pi-oracle` 0.7.54)

Merged upstream `401583f` (2026-12-11, `pi-oracle` 0.7.54) for ancestry only. Separately adopted the dependency updates, Windows environment fix, OpenRouter smoke restriction, and codemode outputs:

- `6813868`: pinned transitive `minimatch` to `11.0.10` in pnpm's workspace overrides (Dependabot alert #10); Pi `1.9.1` still pins the affected `11.0.9`. `ea36e6d`: adopted Pi `1.9.1` and `typebox` `1.3.34` as the development baseline, keeping the fork's caret ranges, lockfile, and optional wildcard peers.
- `a7be4a4`, `267a52f`, `e22b067`, and `ae2da75`: reviewed; the worker-identity changes were not adopted. Three independent reads each found a P1 in the cross-version design: an older poller rejected a new worker's token, an older recollector inherited the previous owner's identity evidence, and a reader with an unreadable or foreign process view could declare a live worker dead. See [Deferred: worker identity across versions](#deferred-worker-identity-across-versions) below.
  - Also not adopted: the Windows browser environment projection and private header config (the fork uses its narrower allowlist), the Windows cancel-marker path (the fork uses signals), and the `JobWatcher` change (the fork retains its poller for readiness and wake-ups).
- `b9fbc91`: matched allowed `AGENT_BROWSER_*` environment names without regard to case for Windows. Did not adopt the replacement cache, denylist, or removal of the npm OS allowlist; the fork uses the driver on `PATH` and preserves its own platform and isolation policy. Left `~\` home-path expansion unchanged for a separate fix.
- `342d5bb`: rejected OpenRouter in the smoke harness and adapted Pi codemode's output schemas and structured results to the fork's five tools (`oracle_auth` replaces upstream's `oracle_status`). Kept the fork's input schemas, nine presets, preset aliases, config paths, tool text, and `details.job` rather than replacing the existing payloads. Both read paths keep the 4,000-UTF-16-unit preview and back up one unit only if the cut would split a surrogate pair. Did not adopt Pi's truncation helpers, the 50 KiB preview, or the UTF-8 byte slicing in `fbbed3e` and `6b454ae`: the fork keeps its existing preview budget.
- `e22afd3`, `b795c8e`, `e4e9a98`, `24bd8a3`, `9033cd4`, `fbb64b6`, `a50f2f4`, `d7097c9`, `48803f1`, `324bb54`, and `401583f`: did not adopt upstream fleet automation or release/version chores; the fork has its own GitHub Actions, Crabbox gates, and npm trusted publishing.
- `b45b75e`: did not adopt upstream docs and prompt restructuring; the fork's prompts and documentation describe its own preset, archive, and browser contracts.
- `2cb1083`: no lazy `modern-tar` import to port; the fork lists smoke archives with `tar`.
- `aeb20bb`: no bundled driver or install metadata change; the fork uses the driver on `PATH` and already declares Windows installation.
- `7ece5a3` and `27ee159`: did not adopt the IPC launch handshake or file-based cancel watcher; the fork retains its detached launches and signal-based shutdown.

#### Deferred: worker identity across versions

The four worker-identity commits (`a7be4a4`, `267a52f`, `e22b067`, `ae2da75`) are not ported until a design meets the requirements below. They come from the three independent reads of [#74](https://github.com/alphastorm/omp-oracle/pull/74). Each read found a path that deletes an archive and releases leases while the worker still uses them.

- **One job store, several versions.**
  - Tests cover old pollers reading new jobs, new pollers reading old jobs, and an old recollector taking over a new record.
  - Identity evidence is bound to the exact owner generation and discarded when ownership changes.
  - Either the reader and writer roll out and roll back compatibly, or incompatible readers are stopped before new tokens are written.
  - Ownership is persisted before a spawned worker touches resources. A failed handoff never leaves a live worker invisible to cancellation.
- **PID reuse and legacy records.**
  - `alive`, `dead` and `unknown` stay distinct. Neither a reused PID nor a matching coarse start time identifies the worker.
  - Legacy and tokenless records, including a PID an old launcher persisted before the worker's first heartbeat, get a recovery path for stranded admission slots. Elapsed time alone never proves exit.
- **Clock domains.** Start and observation evidence are compared only within a proven common, stable clock domain. On Linux, a wall-clock step changes `ps lstart` for the same live process.
- **Process views.**
  - A common PID view is verified independently of whether start times can be compared.
  - Unreadable procfs and foreign or virtualized boot IDs are not proof of death.
  - A local `ESRCH` counts only in a verified common PID view. There it establishes absence even when different time namespaces prevent comparing start ticks.
  - Tests cover sibling containers, denied reads, and different boot-ID and time-namespace views.
- **Signalling and cleanup.**
  - The check-to-signal race is closed for both TERM and KILL; a fresh check followed by a raw-PID signal is not atomic.
  - Unknown ownership never authorizes a signal, terminal cleanup, archive deletion, lease release or wake-up reassignment.
  - A pending cancellation retries when verification becomes possible, even while the heartbeat is fresh.

Until then, three known defects remain:

- an unverifiable live worker can be treated as dead;
- POSIX start tokens depend on the time zone and locale;
- termination polls `ps` repeatedly.

### 2026-12-03 — upstream `38dfc47` (`pi-oracle` 0.7.44)

Upstream `38dfc47` (2026-12-03, `pi-oracle` 0.7.44), merged on 2026-12-03. Upstream replaced its runtime in 0.7.40, so this sync ported individual fixes into the fork's runtime instead of merging code:

- `766fc5f`, `0fbee0d`, `577d012`, and `fbf7140` ([#107](https://github.com/fitchmultz/pi-oracle/pull/107), [#108](https://github.com/fitchmultz/pi-oracle/pull/108), [#110](https://github.com/fitchmultz/pi-oracle/pull/110), [#111](https://github.com/fitchmultz/pi-oracle/pull/111)): the runtime rewrite, reviewed and not adopted as a whole. It deletes the `lib/`, `shared/`, and `worker/` runtime the fork extends, replaces cookie-import sign-in with headed saved-state sign-in, drops Deep Research, and moves job state under `~/.pi/agent/oracle`; the relay and managed-browser transports, `/oracle-run`, the programmatic bridge, and bound-turn capture would have to be rebuilt on its driver and job model.
  - Ported from it: Git-ignore-aware directory expansion ([#54](https://github.com/alphastorm/omp-oracle/pull/54)), `.env` and keystore exclusions in any letter case ([#55](https://github.com/alphastorm/omp-oracle/pull/55)), Grok's 150 MB archive ceiling ([#56](https://github.com/alphastorm/omp-oracle/pull/56)), archiving the target of a named symlink ([#64](https://github.com/alphastorm/omp-oracle/pull/64)), and removing the archive of a job that ends before upload ([#63](https://github.com/alphastorm/omp-oracle/pull/63)).
  - Not adopted: the zero-idle job watcher, because the fork's readiness footer, cross-session wake-up fallback, and wake-up retries depend on polling; in-process tar and zstd, because Node marks `zlib.createZstdCompress` experimental and the fork builds archives inside the host process, which is Bun under Oh My Pi; the 512 MiB ChatGPT ceiling, which would double the worst-case queued-archive storage without a live proof of a 500 MB upload; follow-ups without an archive, because conversation adoption and capture identify the job's turn by its archive filename; the bundled `agent-browser` dependency, because the fork uses the `agent-browser` on `PATH`; and lock reclaim by process start token, with no observed failure.
  - Needs a live check before porting: Grok mode selection through the `Model: …` button and paywall detection.
- `6451d7e` ([#101](https://github.com/fitchmultz/pi-oracle/pull/101)): ported as [#60](https://github.com/alphastorm/omp-oracle/pull/60). `oracle_submit` honours the tool call's abort signal through lock waits, archive subprocesses, and admission, and returns `submit_aborted`.
- `4820c9e` ([#113](https://github.com/fitchmultz/pi-oracle/pull/113)): `agent-browser` configuration isolation ported as [#53](https://github.com/alphastorm/omp-oracle/pull/53), with an allowlist of variables and user configuration keys where upstream removes named keys; the nested-ignore fix is part of [#54](https://github.com/alphastorm/omp-oracle/pull/54).
  - Already covered by the fork's runtime: rejecting "Extra high" for the ChatGPT `high` tier, completion controls scoped to the assistant turn, multi-block replies, serialized admission, notification retries, slash-command errors, conflicting provider flags, cleanup after failed submissions, and the startup liveness grace.
  - Not adopted: the IPC launch handshake, with no observed failure of the fork's start-time identity checks; and tilde expansion of `PI_CODING_AGENT_DIR` in the auth worker's fallback path, which runs only when the worker is started without the extension's expanded configuration path.
- `fb2fb55` ([#104](https://github.com/fitchmultz/pi-oracle/pull/104)): argument completions for `/oracle-auth` and `/oracle-clean` ported as [#62](https://github.com/alphastorm/omp-oracle/pull/62).
- `51b750b` ([#103](https://github.com/fitchmultz/pi-oracle/pull/103)): the two-day dependency cooldown ported as [#57](https://github.com/alphastorm/omp-oracle/pull/57) with Dependabot's matching cooldown; pnpm's `minimumReleaseAge` enforces it since [#66](https://github.com/alphastorm/omp-oracle/pull/66).
- `14b73d7` ([#105](https://github.com/fitchmultz/pi-oracle/pull/105)): Crabbox target probe failure details ported as [#61](https://github.com/alphastorm/omp-oracle/pull/61).
- `5f3e7e5`, `cd1774a`, `4fec6b0`, `5953e30`, and `adf6c16` ([#94](https://github.com/fitchmultz/pi-oracle/pull/94), [#99](https://github.com/fitchmultz/pi-oracle/pull/99), [#106](https://github.com/fitchmultz/pi-oracle/pull/106), [#114](https://github.com/fitchmultz/pi-oracle/pull/114), [#115](https://github.com/fitchmultz/pi-oracle/pull/115)): the Pi 1.8.0 floor adopted as the fork's development baseline in [#52](https://github.com/alphastorm/omp-oracle/pull/52), with a caret range; the fork already kept the wildcard host peers #115 restores. Not adopted: dropping Node 22, because the fork keeps `engines.node` `>=22.19.0`; and the `crypto.hash` and `timers/promises` refactors, which change no behavior.
- `2bbd932` ([#96](https://github.com/fitchmultz/pi-oracle/pull/96)): reviewed, not adopted; a refactor of worker waits with no behavior change.
- `91baa48` ([#90](https://github.com/fitchmultz/pi-oracle/pull/90)): reviewed, not adopted. Requiring patched Node security releases in `engines` is host policy; CI and the release gate run current Node 24.
- `0152bc6` ([#85](https://github.com/fitchmultz/pi-oracle/pull/85)), `87707f7` ([#87](https://github.com/fitchmultz/pi-oracle/pull/87)), `59444d1` ([#89](https://github.com/fitchmultz/pi-oracle/pull/89)), `57861da` ([#92](https://github.com/fitchmultz/pi-oracle/pull/92)), `73819b9` ([#98](https://github.com/fitchmultz/pi-oracle/pull/98)), `3aafb35` ([#100](https://github.com/fitchmultz/pi-oracle/pull/100)), `19af1b4` ([#102](https://github.com/fitchmultz/pi-oracle/pull/102)), `a0ad9c6` ([#112](https://github.com/fitchmultz/pi-oracle/pull/112)), and the 0.7.28–0.7.44 release commits: reviewed, not adopted; they serve upstream's release and qualification automation, which the fork's `.github/workflows/release.yml` trusted publishing and Crabbox lanes replace.

### 2026-11-09 — upstream `bf2c031` (`pi-oracle` 0.7.27)

Upstream `bf2c031` (2026-11-03, `pi-oracle` 0.7.27), merged on 2026-11-09:

- `6759f3e` ([#74](https://github.com/fitchmultz/pi-oracle/pull/74)): adopted as the fork's own development baseline, `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` `^1.5.0`. Pi 1.5.0 pins `undici` 8.12.3 and `minimatch` 11.0.3, so the fork's `undici` and `minimatch` overrides, which patched the 1.3.0 and 1.4.0 pins, are removed. Upstream's exact pins and its `protobufjs` override are not adopted; the fork keeps a caret range and needs no override.
- `74fb70d` ([#77](https://github.com/fitchmultz/pi-oracle/pull/77)), `205cbf1` and `21f0323` ([#79](https://github.com/fitchmultz/pi-oracle/pull/79), [#80](https://github.com/fitchmultz/pi-oracle/pull/80)), `88aa788` ([#83](https://github.com/fitchmultz/pi-oracle/pull/83)), and the 0.7.24–0.7.27 release commits: reviewed, not adopted; they move upstream's automatic release workflow (`npm-version.yml`) to newer reusable-workflow pins, which the fork's `.github/workflows/release.yml` trusted publishing replaces.

### 2026-10-31 — upstream `eecf79e` (`pi-oracle` 0.7.23)

The preceding sync, upstream `eecf79e` (2026-10-31, `pi-oracle` 0.7.23), landed as squash commit `a7b0918` ([#28](https://github.com/alphastorm/omp-oracle/pull/28)) without its upstream parent, so GitHub reported the fork behind upstream until the merge above restored the ancestry. Re-checked on 2026-11-02 before 0.4.12: upstream `main` is `bd91a5a` (`596d8b7`, [#72](https://github.com/fitchmultz/pi-oracle/pull/72) "Automate qualified Oracle releases (3/3)", and the 0.7.23 release chore); no file under `extensions/oracle/{lib,shared,worker}` changed, and the release-automation work serves upstream's pipeline, not the fork's Crabbox lanes and trusted publishing. Nothing ported.

- `5c31b3d` ([#68](https://github.com/fitchmultz/pi-oracle/pull/68)): ported case-insensitive bare-effort opener recognition, including removable chips, through `BARE_EFFORT_PATTERN`, and assistant headings marked `data-conversation-role="assistant"` through shared turn observation, capture, and archive-turn exclusion, each with red-before regression tests. Already covered: the shared `matchesModelConfigurationOpener` and its declaration, generic `Model` / `Model selector` and `Select ChatGPT model` buttons, compact Intelligence openers, model and effort chips, `Send` / `Send prompt` throughout upload/send readiness and DOM activation, and `Stop` throughout send acceptance and completion. The fork's bound-turn existence and rendered-generation checks already complete replies without `Copy response`, so upstream's `data-talvt-turn-state="complete"` fallback adds no missing completion path. The broader family-prefix opener is not adopted: the fork deliberately rejects `Pro feedback` and similar response actions while accepting numbered composer chips. The five-stop slider with picker reopen, stale-stop reload, one-per-job missing-turn reload, and timed-out recollection are unchanged; upstream's release metadata, documentation layout, and unpinned Ubuntu tool installs do not replace the fork's versions, docs, or pinned tooling.
- `ab82bd9` ([#69](https://github.com/fitchmultz/pi-oracle/pull/69)): reviewed, not adopted; retained-candidate transfer/checksums and native Windows SSH qualification serve upstream's release pipeline, while the fork's Crabbox macOS/Ubuntu lanes and `.github/workflows/release.yml` trusted publishing cover its release gate.
- `9141302` ([#70](https://github.com/fitchmultz/pi-oracle/pull/70)): reviewed, not adopted; target-specific preflight, custom macOS SSH ports, and native-host shell portability support split qualification rather than the fork's doctor-first macOS/Ubuntu release gate and `.github/workflows/release.yml` trusted publishing. The `invariants.mjs` / `doctor.mjs` changes add no missing fix for the fork's required lanes: provider and Windows-template checks are already conditional, both required targets run together, and preflight runs on a POSIX host rather than native Windows.
- `eecf79e` ([#71](https://github.com/fitchmultz/pi-oracle/pull/71)): reviewed, not adopted; the hosted-platform qualification workflow and `ci-release-hosted.sh` / `ci-release-windows.ps1` duplicate the fork-owned Crabbox macOS/Ubuntu release proof and `.github/workflows/release.yml` trusted publishing with a different automation contract.

### 2026-10-17 and 2026-09-22 — upstream `d658a98` (`pi-oracle` 0.7.22) and `4d96ffc`

The sync before it, upstream `d658a98` (2026-10-17, `pi-oracle` 0.7.22), ported the runtime fixes the fork shares: anonymous `ua-*` visitor sessions classified as signed out, `/oracle-auth` reads retried across CDP navigation with failure guidance that separates browser verification from rejected cookies, the `/oracle-auth` launch retry for a closing `agent-browser` daemon, and a `before_agent_start` guard for prompt-less custom-message turns on newer `pi` hosts; and the test-audit repairs (false-green assertions replaced by behavioral proof, the `loadConfigFn` test seam removed, npm 12 `npm pack --json` parsing, `ENOTEMPTY` cleanup retries). Not adopted: the native Linux Chromium v11 cookie importer (Linux Chromium users keep the documented safe-storage password override), the Pi 1.x development baseline and its shrinkwrapped dependency graph, the README and docs reorganization, npm auto-publish CI, the Ubuntu image bump, and the shared compatibility fleet; upstream's composer-label, Power-slider, and jobs-directory fixes were already covered by the fork. Re-checked on 2026-10-20, with upstream `main` still at `d658a98`: the fork has since moved to its own Pi 1.3 development baseline (`^1.3.0`, without upstream's pinned 1.0.0 and shrinkwrap; its `before_agent_start` guard now matches upstream's `"prompt" in event` form), has its own trusted-publishing release workflow in place of upstream's auto-publish CI, and reads Linux Chromium `v11` cookies through `@steipete/sweet-cookie` 0.4.4, which closes the gap upstream's native importer filled. The earlier sync, upstream `4d96ffc` (2026-09-22), imported cancellation-race and protected-profile test improvements plus a native Pi status smoke while keeping runtime code, package identity, CI, and release gates fork-owned.
