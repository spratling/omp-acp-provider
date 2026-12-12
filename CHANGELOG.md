# Changelog

What this fork changes over [OhYee/omp-acp-provider](https://github.com/OhYee/omp-acp-provider). Versions before 0.2.0 are
upstream's.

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
