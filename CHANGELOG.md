# Changelog

## Unreleased

### Changed

- Target Pi harness v1.x only. Backward compatibility with pre-v1 releases will
  not be maintained; the coding-agent peer dependency now requires `^1.0.0`.

### Fixed

- Stop the `/subagent watch` modal from crashing the TUI. Compact persisted
  `message_update` deltas carry a provider `contentIndex` but drop the
  block-start events that create earlier blocks, so reconstruction could
  produce a sparse content array (or one with malformed entries) that the
  host's `AssistantMessageComponent` dereferences unguarded
  (`Cannot read properties of undefined (reading 'type')` in render, which
  the host turns into an uncaught exception). Transcript reconstruction now
  lives in `src/watch-transcript.ts`, pads omitted blocks densely, bounds
  implausible content indices instead of materialising huge sparse arrays,
  sanitizes messages before handing them to host components, degrades any
  failing item to plain text instead of throwing out of `render()`, and
  caches unchanged persisted transcripts and rendered items between polls
  so idle watches stop re-parsing and re-rendering the whole file each tick.
- Stop session start from resurrecting long-gone subagent completions.
  The resume path re-armed monitors for every terminal run in the session
  that lacked `completion.notified` — which included every async run
  launched before that field existed or before async-by-default notices —
  so restarting/resuming Pi (e.g. after updating the extension) replayed
  `subagent-completed` notices for runs finished long ago. Async launches
  now record a pending marker (`completion.notified: false`) on the run
  record at launch, delivery flips it on both records, and resume only
  re-delivers already-terminal runs carrying that pending marker;
  still-running runs always re-arm.
- Accept session numbers as well as run IDs for every subagent target.
  `/subagent kill` previously treated a number such as `1` as a literal run
  ID, and both `kill` and `watch` only looked in the session cwd's runs
  directory, so runs launched into another worktree were always reported as
  not found. Targets now resolve within the current session across cwds via
  the run locator index (foreign-session runs stay hidden), and the tool's
  lifecycle actions accept a numeric `runId` the same way.
- Deliver async completion notices to the model. The completion monitor only
  sent a post-return tool update (which the host never delivers to the LLM)
  and a user toast, so the main session was never woken. Notices now arrive
  as a custom `pi.sendMessage` follow-up with the session number, status,
  and output preview; `async: true` launches notify by default
  (`onComplete: "detach"` stays silent), delivery is recorded on the run
  result, and monitors re-arm on session start so runs finishing while Pi
  was closed still notify once.
- Show the session number on settled tool rows. Running rows displayed
  `subagent #N`, but the result row replaced it with a bare status summary
  that dropped the number entirely. Result rows now prefix the same
  `subagent #N` identity (an ordinal range for parallel calls), sourced from
  the persisted session ordinal carried in the tool result details.
- Restore live progress text for the visible `tmux` and `herdr` backends. Their
  shared worker script dropped every `message_update` event before writing
  `pi-events.jsonl`, so the tool row could only ever show elapsed time. Compact
  text and thinking deltas are now retained (bounded like the headless
  backend), while cumulative snapshots stay out of the durable artifact.
- Keep live progress attached to `async` / detached runs. The host's
  `tool_execution_end` and the launch result were treated as terminal, freezing
  the row at launch while the durable worker kept running. Progress now settles
  only when the run itself reports a terminal status.
- Make `check:panel` deterministic. The panel orders runs by result-file mtime, but
  the fixture seeded runs with real wall-clock writes, so filesystem timestamp
  granularity decided which runs tied and therefore where rows landed. Runs that
  landed differently between executions failed navigation assertions at random.
  Fixtures now pin mtimes and registry `updatedAt` values to the panel clock the
  check already freezes, so row order is reproducible.
- Honor Pi's `max` thinking/reasoning level. Run options, agent profile
  frontmatter, and `model:thinking` suffixes previously rejected `max` as an
  unsupported level, or silently dropped it when it came from an agent profile,
  because validation stopped at `xhigh`. `max` is now accepted everywhere
  `THINKING_LEVELS` applies.
- Temporarily pin the sandbox runtime's Forge dependency to upstream security
  fix commit `ceba34402e329f0365134f23fe19898756527d65` for Git-source installs.
  Document npm's root-only override scope for dependency consumers.
- Standalone API callers pin their disk-backed runtime SDK before global `PATH`
  discovery, preserving SDK versions between synchronous and detached runs.
- Compiled Pi hosts retain native CLI invocation even with an SDK-root pin;
  JavaScript entry paths are no longer passed to the Pi binary as prompt text.
- Windows MSYS-form SDK roots are normalized for inline imports as well as CLI
  selection.
- Process-backed runners (`headless`, `tmux`, and `herdr`) select the CLI from
  the pinned SDK root before running-script or `PATH` discovery, including the
  legacy SDK-root alias. Detached workers now honor the pin for CLI execution
  as well as inline SDK imports.
- Compiled/embedded hosts retain their live virtual SDK for inline runs before
  falling back to an unrelated Pi installation on `PATH`. Detached workers
  continue to receive explicit disk-root pins because virtual modules cannot
  be inherited across processes.
- Restored detached (`async` / `onComplete`) runs on Pi 1.0. The durable worker
  is a plain `node` process with no access to the host's virtualised module
  graph, so it used to load the plugin's nested peer copy of
  `@earendil-works/pi-coding-agent`. Once the harness upgraded, that stale copy
  carried an outdated model catalog and every detached run failed immediately
  with `model "<profile model>" was not found or is not available`. Child
  processes now receive the resolved harness SDK package root, and SDK
  resolution prefers the SDK that belongs to the running `pi` CLI over any
  nested copy.
- Pi CLI discovery now reads the CLI entry point from the package's declared
  `bin.pi` field instead of assuming `dist/cli.js`; Pi 1.0 ships the entry at
  `dist/bundle/cli.js`.
- The running harness is identified by its owning package's `name` field rather
  than by the path shape of `process.argv[1]`. A path heuristic could not see
  source-style installs (`packages/coding-agent/dist/bundle/cli.js`) and fell
  back to whatever `pi` was on `PATH`, pinning children to an unrelated SDK
  version.
- Fixed a lost terminal commit when a run is interrupted. Publishing
  `result.json`/`run.json` used a `<path>.<pid>.<ms>.tmp` scratch name, so two
  writers in the same process that landed in the same millisecond aliased one
  scratch file and the second rename failed with `ENOENT`. Interrupting an async
  run triggers exactly that race, which left the run stuck in `running` with a
  dead worker. Scratch names are now unique per write and a failed rename cleans
  up after itself.
- Fixed agentless runs (`"agent"` omitted). They fell back to the
  `defaultModel` setting, which Pi 1.0's own session no longer honours, and
  usually pointed at a provider registered by an extension. The `inline` backend
  builds its own model runtime and cannot authenticate such a provider, so the
  SDK returned an empty assistant turn and the run failed with no explanation.
  A run with no model now inherits the parent session's model, and the
  no-output failure names the model it used plus the workaround.

## 0.1.0 - 2026-08-13

First independent `pi-delegator` release, derived from
`@agwab/pi-subagent` v0.4.8.

### Added

- Native Windows support, including durable process cancellation.
- Herdr as a visible cross-platform worker backend.
- Live tool-row progress and the `/subagent watch` modal.
- Session-scoped run discovery, lifecycle reconciliation, and `/subagent kill`.
- Headless event persistence with bounded, redacted streaming diagnostics.
- Bounded final-output previews for synchronous and detached runs.
- Agent catalog refresh, profile backend defaults, and unrestricted-tool wildcard support.

### Changed

- Strengthened lifecycle tracking so terminal artifacts override stale process state.
- Isolated transcript widgets by tool-call identity.
- Restored native live tool output in `/subagent watch` through a bounded,
  process-local transcript channel without persisting tool payload bodies.
- Assigned stable, monotonically increasing subagent numbers per Pi session and aligned `/subagent watch N` with those numbers.
- Expanded model routing to preserve extension-provided provider/model identifiers.

See `NOTICE.md` for upstream provenance and attribution.
