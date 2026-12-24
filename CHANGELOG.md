# Changelog

What this fork changes over [OhYee/omp-acp-provider](https://github.com/OhYee/omp-acp-provider). Versions before 0.2.0 are
upstream's.

## Unreleased

### Added

- Plan usage in OMP's status bar for the agents the session has used: `Claude 42%/31%` (5-hour and weekly) and `Kiro 10%`
  (all credit groups together, with a note in the last week before a large group expires). Requests without tools, such as
  session titles, don't count as using an agent. The figures come from Claude Code and `kiro-cli` themselves, without a
  prompt, at most once a minute per agent. A failed reading keeps the last figures and logs `usage-read-failed`.

### Fixed

- Kiro's model list no longer shrinks to the bare `kiro` model when Kiro answers `session/new` before its list has loaded,
  which made OMP report fallback chains with "unknown model: acp-kiro/...". Discovery waits up to 5 seconds for the list;
  if it doesn't come, OMP keeps the last cached one.
- A request for a Kiro model no longer runs Kiro's default model when Kiro's model list loads late. The plugin selects the
  model anyway, and if Kiro doesn't confirm it, the request fails before anything is sent.

## 0.5.0 - 2026-12-14

### Added

- `inputHandover` on the `kiro` entry (default `true`): `false` restarts on input during a held call, as 0.4.0 does.
- Log events for Kiro's handover: `handover` (one per attempt, with its outcome and timings), `handover-tool-update`,
  `call-superseded`, and `agent-version` with `source: "cli"` (kiro-cli's version, read once with `kiro-cli --version`).
  `hold-start` carries the ACP `toolCallId` matched to the held call.

### Changed

- Kiro: input that arrives with a held call's result (a steering message, or an advisor's next batch after `advise`) is
  handed over in the same session instead of restarting it. The plugin answers the call, waits for Kiro to confirm the
  result, cancels Kiro's step and sends the input. Anything Kiro writes in between is dropped, and any tool call it starts is
  refused as superseded.
- New restart reasons: `handover-timeout` (Kiro didn't confirm within 5 seconds), `handover-refused` and
  `input-with-siblings`. Claude's sibling and refusal restarts now log `input-with-siblings` and `handover-refused`;
  `input-during-hold` remains for `inputHandover: false`.
- Kiro's restart notice no longer says the user sent the message, names the reason, and shows only on a restart.
- Rolling back: 0.4.0 ignores `inputHandover` and restarts; versions before Kiro persistent sessions run Kiro one-shot.

## 0.4.0 - 2026-12-14

### Added

- ACP models accept images when their agent reports `promptCapabilities.image` in `initialize`, as `claude-agent-acp` and
  `kiro-cli` do. OMP sends them images directly instead of having its vision fallback describe them. Run `omp models refresh`
  after upgrading so cached model rows pick this up.
- `claude`: the bare agent model (`acp-claude/claude`) is image-capable from startup. Other agents' bare models stay
  text-only, since OMP keeps the row registered before the agent reports anything.
- A model that can't read images can be marked text-only with `input: [text]` under
  `providers.acp-<agent id>.modelOverrides."<agent id>/<model choice>"` in OMP's `models.yml`.
- An `images` line in the session log for every prompt that carries images: count, path, model, and whether they were
  forwarded.

### Changed

- One-shot requests send images to the agent instead of `[image attachment not forwarded to ACP]`. One-shot requests are
  every request of an agent without persistent sessions, and for `claude` and `kiro` subagent and side requests, requests
  without tools (OMP's image descriptions among them), and requests made while both persistent sessions are busy.
- One-shot prompts use the checkpoint format persistent sessions use when they reseed, after one block with OMP's system
  instructions: earlier turns are marked as history, keep tool call ids and error flags, and include earlier thinking; the new
  input follows as plain content.
- An agent that doesn't report image prompts gets the placeholder text in place of each image on every path, as ACP requires.
  An image with no data becomes the placeholder text on the persistent path too, where it used to be dropped.

## 0.3.2 - 2026-12-12

### Fixed

- `claude`, `kiro` (persistent sessions): an abort (Esc), a stalled stream or a closed session while the agent is starting no
  longer lets the start finish and send the prompt. The agent is stopped, even one that hasn't answered `initialize` yet. An
  abort ends the request as aborted rather than as an agent error; a stall ends it with the stall error. The same holds while a
  resumed session switches models. A start stuck in `initialize`, `session/new` or Kiro's mode lock now ends at OMP's stream
  idle timeout instead of waiting forever.
- `claude`, `kiro` (persistent sessions): a start that fails (Kiro's mode lock, `session/new`, the model selection) stops the
  agent and closes the tool bridge at once, instead of leaving them until the next request or the idle timeout.
- `claude`, `kiro` (persistent sessions): when an agent exits, the processes it started (Claude Code under `claude-agent-acp`,
  for example) get SIGTERM, then SIGKILL after a second. Before, they were left running if the agent exited first.
- One-shot requests and model discovery run the agent in its own process group, as persistent sessions do, and stop the whole
  group when they end. One-shot requests are every request of an agent without persistent sessions, and for `claude` and
  `kiro` the tool-less, side and subagent requests and those over the live-session limit. Before, only the agent was stopped:
  for `claude`, Claude Code and the MCP servers it started kept running after each of these requests and each model
  discovery. A process that holds the agent's output no longer keeps the request open either. As on the persistent path,
  one-shot agents and what they run no longer have OMP's terminal.
- An `agents[]` entry with a preset's id (`claude`, `kiro`, ...) now starts from the preset even without `auto.<id>`, as the
  README describes. Before, `{ "id": "claude", "env": {...} }` alone was rejected for lacking `command`, and with `command` it
  lost the preset's name, metadata provider and persistent sessions.
- `claude`, `kiro` (persistent sessions): choosing the bare model (`claude`, `kiro`) after an explicit one switches the session
  back to the model it started with. Before, it stayed on the explicit model.
- Persistent sessions: a `stderr` record in the session log keeps at most 4,000 characters of its line, with `truncatedChars`
  counting the rest, and logging stops with one `stderr-truncated` record once the log holds 1 MiB of stderr per agent process.
  Before, one long line without a newline was held in memory whole, and a noisy agent could fill the log.
- `kiro`: a `KIRO_HOME` in the entry's `env` that Kiro would ignore (relative, a filesystem root, the home directory or one
  containing it) is rejected when the configuration is read. Before, Kiro silently used `~/.kiro` while the plugin wrote its
  agent file to the configured path. The value is trimmed and resolved once, and Kiro gets that same path. A failed mode lock
  names the agent file in the plugin's Kiro home instead of `~/.kiro/agents/omp-acp-provider.json`.

## 0.3.1 - 2026-12-12

### Removed

- `kiro`: learning context windows. Kiro's context breakdown counts tokens with its own estimate while its percentage uses the
  model's real count, so the estimated window varied with the content (510k to 1,100k for grok-4.7 in one session) and could
  show a wrong "Restart OMP" warning. The plugin now uses only the measured list shipped with it, 128k for other models, and
  `modelOverrides`. It no longer reads or writes `~/.omp/agent/acp-provider/kiro-context-learned.json`; that file can be
  deleted.

## 0.3.0 - 2026-12-11

### Changed

- `claude`, `kiro`: `persistentSession` defaults to `true`, so the session stays open across OMP's requests unless an entry sets
  `false`.

- `kiro`: permission requests are approved only for OMP's bridged tools; Kiro's built-in tools (its shell, file writes) are
  rejected and logged, so a fallback to Kiro can't change files or run commands outside OMP.
- `kiro`: each session runs in the Kiro agent `omp-acp-provider`, which the plugin writes to its Kiro home and whose only
  tools are OMP's. The plugin reads the mode back from Kiro's reply, and the request fails before any prompt when Kiro
  doesn't offer the agent or reports another mode (Kiro accepts an unknown agent without an error); the log shows
  `mode-not-locked`. Earlier, such a session ran in Kiro's default mode with Kiro's own tools.

### Added

- `kiro`: the plugin runs `kiro-cli` with its own Kiro home (`KIRO_HOME=~/.omp/agent/acp-provider/kiro-home`, or the `kiro`
  entry's `env.KIRO_HOME`), so the user's Kiro skills, steering, custom agents, plugins and settings stay out of OMP sessions,
  and OMP's sessions stay out of the user's. Kiro's login is unaffected. The agent file moves there; the one earlier versions
  wrote to `~/.kiro/agents` (and Kiro's `.bak` of it) is removed if it is the plugin's.
- `kiro`: persistent sessions, on by default (`persistentSession: false` turns them off). One Kiro session
  per OMP session, with tool calls held and answered in the same run; the session is locked to the agent `omp-acp-provider`
  before anything is sent, and OMP's system prompt goes at the head of the first message. A message sent while a tool runs
  restarts the session with the conversation replayed, and OMP shows a notice suggesting a follow-up message instead.
  `persistentSession`, `holdLimitMs` and `idleTimeoutMs` are now accepted on `kiro`; an older plugin refuses to load with them.
- `kiro`: on the persistent path, a tool result over 29,000 characters starts a new session with the whole result in the
  replay (`result-too-large`), since Kiro would cut it to its head and tail; the context figure OMP sees is Kiro's percentage
  scaled so Kiro's 80% is the full window, so OMP compacts first; a Kiro compaction anyway is detected (`kiro-compacted`), the
  context is reported full, and OMP's compacted history starts a new session (`agent-compacted`).
- `kiro`: a context window per Kiro model, seeded with values measured for kiro-cli 3.10.2's models and learned after each
  Kiro turn into `~/.omp/agent/acp-provider/kiro-context-learned.json`. A learned value applies at the next OMP start; OMP shows a
  notice when it differs from the one in use. An override in `modelOverrides` wins and turns the notice off.
- `kiro`: credits. Each request reports the credits Kiro used for it, from Kiro's running session total, in OMP's credit
  figure. On the persistent path a run's credits land on its last request; a run ended by a new session reports none.
- The persistent path logs the agent's name and version from ACP `initialize` (`agent-version`) when the agent sends them;
  kiro-cli 3.10.2 doesn't.
- `kiro`: Kiro's usage-limit and overage-limit errors are reported as usage limits, so OMP's fallback switches model.

### Fixed

- `claude`: Claude Code's current limit text, "You've hit your 5-hour limit · resets 7:30pm (America/New_York) · out of
  usage credits", is recognized as a 5-hour limit with its reset time. It was logged as `verdict: "other"`, so OMP got no
  reset time, kept its cooldown short, and with `fallbackRevertPolicy: cooldown-expiry` tried Claude again on almost every
  request during a fallback.

## 0.2.0 - 2026-12-11

Claude Code through `claude-agent-acp`: usage reporting, usage-limit fallback and persistent sessions. Needs OMP 19.5.

### Added

- Token usage and cost for `claude`: input, output, cache-read and cache-write tokens from each ACP prompt response, priced
  with the model's catalog or `modelOverrides` prices. On a subscription the cost is the API-price equivalent.
- Recognition of Claude's usage limits (5-hour, weekly, per-model and generic), reported to OMP as a usage limit with status
  429 and a `retry-after-ms` hint from the reset time, so OMP's `retry.fallbackChains` can switch models and switch back.
  Claude Code is told not to wait out a limit itself.
- `weeklyStopThresholdMs` (default 12 hours): a weekly limit that resets further away stops instead of falling back.
- Persistent sessions for `claude` (`persistentSession`, off by default): one Claude Code session per OMP session, with tool
  calls held open until OMP's result arrives, so the run and Claude's prompt cache continue. Includes `holdLimitMs` (default
  55 minutes) and `idleTimeoutMs` (default 60 minutes). Claude Code's built-in tools, compaction, settings, extra MCP servers,
  claude.ai connectors, memory, CLAUDE.md files and bundled skills are off on this path.
- A watchdog on both paths that cancels a run with no updates for OMP's stream idle timeout.
- Per-session JSON-lines logs in `~/.omp/agent/logs/acp-provider/`: limit verdicts, reseeds and their reasons, held calls,
  permission requests, and a hash-only line per Claude request.
- An English README.

### Fixed

- Every ACP agent registered under one OMP API name, and OMP keeps one stream function per API name, so the last agent
  registered served every `acp-*` model (with `kiro` on, `acp-claude` ran Kiro). Each agent now registers as
  `omp-acp-agent-<id>`.

### Changed

- An inherited `CLAUDE_CODE_EXECUTABLE` is ignored for `claude`; set it in the agent's `env` to run another Claude Code.
- `index.ts` is split into modules under `src/`.
- `@oh-my-pi` packages updated to 19.5.0.
