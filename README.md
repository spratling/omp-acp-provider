# omp-acp-provider

Registers programs that speak the ACP stable v1 stdio protocol as OMP providers and models. Each configured ACP agent becomes
its own provider, selectable in `/model`.

This is a fork of [OhYee/omp-acp-provider](https://github.com/OhYee/omp-acp-provider). On top of upstream it adds, for Claude
Code through `claude-agent-acp`: token usage and cost reporting, recognition of Claude's usage limits in the form OMP's retry
and fallback logic understands, and an optional persistent session that keeps one Claude Code conversation alive across OMP's
requests.

## Quick start

Install from a local checkout and link it into OMP:

```sh
npm ci
omp plugin link "$(pwd)"
```

Create `~/.omp/agent/acp-provider.json`:

```json
{
  "auto": {
    "claude": true,
    "opencode": true
  }
}
```

Each key set to `true` in `auto` turns on that preset; several can be on at once. Agents not listed are configured through
`agents` (below). The plugin starts the listed command directly, never through `npx`, so it never downloads or runs a second
copy of a CLI. Apart from `claude` and `codex`, which use separate ACP adapters, each command must already be on the `PATH` of
the OMP process.

| `auto` key | Command and arguments |
|---|---|
| `auggie` | `auggie --acp` |
| `bob` | `bob acp` |
| `claude` | `claude-agent-acp` |
| `cline` | `cline --acp` |
| `codebuddy` | `codebuddy --acp` |
| `codex` | `codex-acp` |
| `copilot` | `copilot --acp` |
| `cursor` | `cursor-agent acp` |
| `gemini` | `gemini --acp` |
| `goose` | `goose acp` |
| `kimi` | `kimi acp` |
| `kiro` | `kiro-cli acp --agent-engine=v3` |
| `minimax` | `mcode acp` |
| `mistral` | `vibe-acp` |
| `opencode` | `opencode acp` |
| `qwen` | `qwen --acp --experimental-skills` |

The Claude Code and Codex ACP adapters are installed separately, for example:

```sh
npm install -g @agentclientprotocol/claude-agent-acp @agentclientprotocol/codex-acp
```

The presets follow the [ACP registry](https://agentclientprotocol.com/get-started/registry) and each project's CLI docs; they
are not the whole registry. Any other ACP program can be configured through `agents`.

Restart OMP and open `/model`; pick a model under the matching `acp-<id>` provider. Model options the agent announces are
discovered and listed; otherwise the agent's default model is shown. Restart OMP after changing the config.

OMP keeps its model catalog on disk. If old values still show after the plugin or a client's local model metadata changed, run
`omp models refresh` and open `/model` again.

## Configuration

Entries in `agents` take these keys:

| Key | Default | Meaning |
|---|---:|---|
| `id` | required | Unique provider id: letters, digits, `_` and `-` only |
| `name` | `id` | Name shown in the model list |
| `command` | required | The ACP executable |
| `args` | `[]` | Argument array; replaces the preset's base arguments. CodeBuddy's runtime defaults are described below. |
| `env` | `{}` | Environment overrides for the child process |
| `contextWindow` | `128000` | OMP's context window metadata for the model |
| `maxTokens` | `16384` | OMP's maximum output tokens metadata; ACP has no general way to enforce it |
| `metadataProvider` | none | Provider id used to look up OMP catalog metadata; some presets set it to the matching namespace |
| `modelOverrides` | `{}` | Per ACP model option id: `contextWindow`, `maxTokens` and `cost` |
| `weeklyStopThresholdMs` | `43200000` (12 h) | `claude` only. See "Claude: the weekly limit". `0` always stops on a weekly limit. |
| `persistentSession` | `true` | `claude` and `kiro` only. Keep one agent session open per OMP session; `false` runs every request one-shot. See "Claude: persistent sessions" and "Kiro: persistent sessions". |
| `holdLimitMs` | `3300000` (55 min) | `claude` and `kiro` only. How long a tool call may run while the session waits for it. Minimum `60000`. |
| `idleTimeoutMs` | `3600000` (60 min) | `claude` and `kiro` only. How long an idle persistent session stays open. |
| `inputHandover` | `true` | `kiro` only. On input during a held call, hand it over in the same session instead of restarting. See "Kiro: persistent sessions". |

An entry whose `id` matches a preset inherits the preset's command, arguments and Claude-specific behavior, with or without
`auto`, so `{ "id": "claude", "persistentSession": false }` is enough to turn persistent sessions off.
`weeklyStopThresholdMs` is rejected on any agent but `claude`; `persistentSession`, `holdLimitMs` and `idleTimeoutMs` on any
agent but `claude` and `kiro`; and `inputHandover` on any agent but `kiro`.

`command` and `args` are started without a shell. The ACP child inherits OMP's environment, and `env` overrides variables.
Each agent registers under its own OMP API name, `omp-acp-agent-<id>`, which shows in OMP's session records. (Upstream used one
name for all agents; OMP keeps one stream function per API name, so the last agent registered served every `acp-*` model.)
`agents` can hold several ACP agents, each with its own `id`, command and options.

CodeBuddy's preset arguments are `codebuddy --acp`. At startup:

- If `args` has none of `--tools`, `--allowedTools` or `--disallowedTools`, the plugin adds `--tools ""`, which `codebuddy
  --help` describes as restricting the built-in tools.
- If no `--system-prompt` or `--system-prompt-file` is given, the plugin writes OMP's system prompt and tool policy to a
  temporary file with mode `0600`, passes it with `--system-prompt-file`, and deletes it when the process exits.
- OMP's tools are passed separately as an MCP server in ACP `session/new`.

With an explicit tool policy argument the plugin adds no `--tools ""`; with an explicit system prompt argument it injects no
prompt file. Custom arguments must still include the ACP startup arguments.

When an agent sends an ACP permission request, the plugin picks `allow_once` without showing an OMP approval prompt. On the
`claude` persistent path, and on every path for `kiro`, only calls to OMP's bridged tools are approved; everything else is
rejected and logged as `permission-denied`. Without this, a fallback to Kiro could run Kiro's built-in shell outside OMP.

Run only trusted ACP programs: the child inherits the credentials in OMP's environment, and the system prompt and conversation
are sent to the program and its backend. On errors, the tail of the client's stderr can appear in OMP's error records and in
the plugin's session logs; check for sensitive data before sharing them. Don't commit local configs that contain credentials.

## Capabilities and limits

- ACP has no general parameter to hide an agent's built-in tools. Only CodeBuddy (through `--tools ""`) and `claude` on the
  persistent path (through Claude Code's own options, below) have their built-in tools turned off; other agents may keep them.
- OMP's `context.tools` are exposed to the agent as an MCP server in ACP `session/new`: Streamable HTTP when the agent declares
  support, stdio otherwise. When the agent calls one, the plugin turns it into a native OMP `toolCall` that OMP runs. On the
  one-shot path, the result goes back to the agent on OMP's next turn, as replayed history; on the `claude` persistent path, it
  is returned to the same waiting call. Only tools OMP offers in the current turn can be called, and the agent must support and
  actually call MCP; a prompt alone can't turn a text pseudo tool call into execution.
- Auto-approval is not a sandbox. An agent can still use tools that aren't turned off and need no ACP permission request; MCP
  or plugin tools may also remain. Use the isolation your client or operating system offers.
- ACP has no general system prompt field. CodeBuddy gets OMP's system prompt through `--system-prompt-file`, and `claude` on
  the persistent path through `claude-agent-acp`'s `_meta.systemPrompt`. Other agents get OMP's system instructions as the
  first text block of the ACP user prompt. On the one-shot path the conversation follows in the same checkpoint format
  persistent sessions use when they reseed: earlier turns marked as history, then the new input as plain content.
- ACP v1's `usage_update` reports the current context token count, the window size and an optional running cost. The plugin
  records the window for later model refreshes and writes a reported USD/credits cost into the turn's usage; ACP has no
  input/output split of that cost. For `claude`, token counts and cost come from the prompt response instead (see below).
- `contextWindow` and `maxTokens` are OMP model metadata and don't force any limit on the ACP backend. The window from
  `usage_update` is a runtime observation of this session; `maxTokens` comes from the client's local model metadata, the OMP
  catalog or manual config.

The model list comes from the model option of ACP `session/new`. Kiro can send it shortly afterwards instead; discovery waits
up to 5 seconds for it, and otherwise fails, so OMP keeps its last cached list. A preset's `metadataProvider` only names the
OMP catalog namespace; it holds no static window values. Custom agents may set it too. Precedence:

- `contextWindow`: manual override > `usage_update` observed window > the client's local model metadata > OMP catalog > default
- `maxTokens`: manual override > the client's local model metadata > OMP catalog > default
- cost: manual override > the client's local model metadata > OMP catalog > `0` (unknown)

CodeBuddy and Kiro credits are not USD per token and are not converted into OMP cost. A `usage_update` cost is the session's
actual running cost, not a per-token price; without one, ACP gives no way to derive it. A zero cost means unknown, not free.

The plugin doesn't give every model of one CLI the same window: one agent can switch models, accounts or proxy backends. It
reads limits the client publishes locally first, then the OMP catalog by model id and namespace, then `modelOverrides`. It never
reads CLI credentials to query an official models API.

## Images

A model accepts images when its agent reports `promptCapabilities.image` in the ACP `initialize` response. Discovery reads it
and registers every model of that agent with `input: ["text", "image"]`, so OMP sends images to it directly instead of having
its vision fallback describe them. `claude-agent-acp` 0.23.1 and `kiro-cli` report it (checked 2026-12-13); other agents
depend on their version.

- **One model that can't read images.** Mark it text-only in OMP's `~/.omp/agent/models.yml`. The key is
  `<agent id>/<model choice>`; the bare agent model's key is the agent id (`claude`). `omp models acp-<agent id>` lists them.

  ```yaml
  providers:
    acp-kiro:
      modelOverrides:
        "kiro/<model choice>":
          input: [text]
  ```

  OMP then describes images for that model through its vision fallback. Don't mark a model image-capable this way if its
  agent doesn't report image support: OMP stops describing images for it, and the plugin still sends
  `[image attachment not forwarded to ACP]` in place of each image, since ACP doesn't allow sending images to such an agent.
- **After upgrading**, run `omp models refresh` so cached model rows pick up the new `input`.
- **The bare agent model** (`acp-claude/claude`, `acp-kiro/kiro`: the agent's model as its own settings choose it) is
  registered at startup, before the agent has reported anything, and OMP keeps that row over the discovered one. For
  `claude` it is image-capable, since every Claude model reads images. Other agents' bare models stay text-only: Kiro's
  default can route to a model that can't read images. Use a named model (`<agent id>/<model choice>`) for images, or mark
  the bare model image-capable under its key (the agent id) in `models.yml`.
- **The vision fallback.** OMP describes images for text-only models with the `@vision` role, then `@default`, then the
  active model, and only then the cheapest image-capable model. An ACP model can now be picked; each description then starts
  an agent process and uses its quota or credits. Set `modelRoles.vision` to choose the model yourself.
- **History.** One-shot requests send every earlier image again on every turn, and persistent sessions send them again on each
  reseed. A long conversation with many screenshots can reach an agent's per-request image limit; compact it or start a new
  session.

## Client-local model metadata

CodeBuddy's window and output limits come from its local Product Configuration cache: `~/.codebuddy/local_storage` by default,
or `local_storage` under `CODEBUDDY_CONFIG_DIR`. The plugin scans the hashed `entry_*.info` files, picks the newest valid
snapshot, and reads only the model id, `maxInputTokens`/`maxAllowedSize` and `maxOutputTokens`. There are no static CodeBuddy
limits; when the cache is missing or lacks the model, the OMP catalog, the defaults or `modelOverrides` apply.

OpenCode's catalog comes from its local models.dev cache: `$XDG_CACHE_HOME/opencode/models.json`, by default
`~/.cache/opencode/models.json`. The plugin reads `limit.context`, `limit.output` and `cost`, and layers on
`providers.<provider>.models.<id>.limit` from OpenCode's config (JSON or JSONC, `OPENCODE_CONFIG` and
`OPENCODE_CONFIG_CONTENT`). See [OpenCode models](https://opencode.ai/docs/models/) and [config paths](https://opencode.ai/docs/config/).

Other agents get metadata from the OMP catalog namespace or from `modelOverrides`.

## Claude: usage and cost

For `claude`, each response's token counts (input, output, cache read, cache write) come from the ACP prompt response, and the
cost is computed from them with the model's prices from the OMP catalog or `modelOverrides`. On a Claude subscription, this
cost is what the same tokens would cost at API prices, not money spent. The context size shown in OMP comes from
`usage_update`.

## Usage in the status bar

OMP's status bar shows how much of each plan is used, only for the agents the current session has used:

- `Claude 42%/31%`: Claude's 5-hour and weekly limits.
- `Kiro 10%`: all Kiro credits together, the monthly plan plus every bonus and add-on group. In the last week before a large
  group expires, it adds the credits that will be lost: `Kiro 10% (19k exp 6d)`.

Subagents and the advisor count as use; requests without tools (session titles, image descriptions) don't. The plugin asks
Claude Code (`CLAUDE_CODE_EXECUTABLE` in the agent's `env`, otherwise `claude` on `PATH`) and `kiro-cli` for these figures,
under their own logins and without sending a prompt, when a request starts or ends and at most once a minute per agent. Both
queries are undocumented, so an update can break them; the last figures then stay, and the session log gets
`usage-read-failed`. Other agents show nothing.

## Claude: usage limits

When Claude Code stops because of a usage limit, the plugin recognizes Claude's limit texts (the 5-hour session limit, the
weekly limit, per-model limits, and the generic usage limit) and reports the failure to OMP as a usage limit with HTTP status
429 and a `retry-after-ms` hint taken from the reset time in the text. OMP's retry and fallback logic then handles it like any
provider's rate limit: it waits for short resets, and with automatic fallback on, switches to the configured fallback model and
back once the limit resets. Overload errors (`529`) and other failures are not reported as limits.

The plugin also tells Claude Code not to wait out the limit on its own (`autoContinueAtUsageLimit: false`), so the decision
stays with OMP.

Every verdict, limit or not, is written to the OMP session's log (see "Logs").

### Fallback configuration in OMP

In `~/.omp/agent/config.yml`:

```yaml
retry:
  modelFallback: false            # switch by hand by default; turn on in OMP's settings (Model tab) for long or unattended runs
  fallbackOn: usage-limit         # required, see below
  fallbackRevertPolicy: cooldown-expiry
  maxDelayMs: 600000              # the longest wait OMP sits out instead of switching
  fallbackChains:                 # example model ids; use the ones `/model` lists
    acp-claude/opus: [openrouter/anthropic/claude-opus-5.5]
    acp-claude/sonnet: [openrouter/anthropic/claude-sonnet-5.5]
```

- `retry.fallbackOn` must be `usage-limit`. Under OMP's default, `any`, overload errors also switch to the (possibly paid)
  fallback, and the weekly stop below doesn't stop.
- To fall back to Kiro, name `acp-kiro/...`, never `kiro/...`: `kiro/...` is OMP's native provider, which calls Kiro's API
  directly.
- Put a spend cap on the fallback provider's side (an OpenRouter key limit, for example).

### Kiro as the fallback

By default the `kiro` preset keeps one Kiro session open per OMP session (see "Kiro: persistent sessions"); with
`persistentSession: false` every request starts `kiro-cli` and sends the whole conversation. These things make Kiro safe as a
fallback, on both paths:

- **Its own Kiro home.** The plugin runs `kiro-cli` with `KIRO_HOME` set to `~/.omp/agent/acp-provider/kiro-home`, in place of
  `~/.kiro`. Your Kiro skills, steering files, custom agents, plugins and settings don't reach OMP sessions, and OMP's sessions
  are stored there instead of among yours. Kiro's login is stored elsewhere, so it works unchanged. To use another directory,
  set `KIRO_HOME` in the `kiro` entry's `env` (an absolute path that doesn't contain your home directory; Kiro ignores any
  other and falls back to `~/.kiro`, so the plugin rejects one when it reads its configuration).
- **Only OMP's tools.** The plugin maintains a Kiro agent, `omp-acp-provider` (`agents/omp-acp-provider.json` in its Kiro
  home), whose only tools are OMP's (`@omp-native-tools`), and selects it as each session's mode. Earlier versions wrote it to
  `~/.kiro/agents`, where it showed in your interactive agent list; the plugin removes that file, and Kiro's `.bak` of it, the
  first time it starts Kiro, if the file's description says the plugin manages it. Kiro adds its own settings to the file
  (`permissions`, `kiroUpgrade`) and keeps a `.bak` copy when it does; the plugin compares only its own fields and rewrites the
  file only when one of them differs. After selecting the agent, the plugin reads the mode back from Kiro's reply: Kiro
  answers an agent it can't find with no error and stays in its default mode, so the readback is the only check. If Kiro
  doesn't offer the agent, or reads back another mode, the request fails before anything is sent to Kiro, with "ACP
  provider: Kiro could not run this session in the agent omp-acp-provider ...", and the log shows `mode-not-locked`. This
  isn't a usage limit, so with `retry.fallbackOn: usage-limit` OMP doesn't move further down the chain; the turn stops with
  that error. With `fallbackOn: any` it moves to the next model.
- **Usage limits.** Kiro's "You've reached your <period> usage limit" and "overage limit" errors are reported as usage limits
  ("Kiro usage limit reached (monthly limit). ..."), so OMP moves to the next model in the chain, e.g.
  `acp-kiro/kiro/claude-sonnet-5.5: [openrouter/...]`. Kiro names no reset time. The short "using credits faster than your rate
  limit allows" throttle is left to OMP's retry.
- **Context size.** Kiro summarizes a session on its own at 80% of the model's context, so the window the plugin reports to OMP
  for each Kiro model is 75% of the model's real window. Kiro doesn't tell clients a model's window, so the plugin keeps a
  list of values measured for Kiro's models (kiro-cli 3.10.2). A model not on it starts at 128k; `auto` always does, since it
  picks models per task. A `contextWindow` in `modelOverrides` always wins; keep it under about 75% of the model's real window.
  The window only sets the scale: the context figure the plugin reports is Kiro's own percentage applied to it, so OMP compacts
  at the same point whatever the window. It matters most when OMP falls back to Kiro with a long conversation, which OMP
  compacts first if it exceeds the window. The plugin doesn't estimate windows from Kiro's context breakdown: its token counts
  are Kiro's estimates, which differ from the model's real count by an amount that varies with the content.

Kiro bills in credits and reports no token counts, so OMP shows Kiro turns as 0 tokens and $0, with the credits in OMP's
credit figure. Kiro reports a session's running credit total when a run ends, so on the persistent path a run's credits land on
its last request, and a run that ends because the plugin starts a new session reports none. Kiro's own records
(`sessions/` in the plugin's Kiro home) hold every turn's credits.

### Claude: the weekly limit

A weekly limit can reset days away. Falling back for that long can cost a lot, so when a weekly limit resets more than
`weeklyStopThresholdMs` away (12 hours by default), the plugin stops instead: the error is not reported as a usage limit, OMP
does not switch, and the message reads "Claude's weekly allowance is used up until <time>. Stopped instead of switching to the
fallback ... Use /model to continue on another model." It is also shown as an error notice. A weekly limit closer than the
threshold is reported like any other limit. Set `weeklyStopThresholdMs: 0` to always stop on a weekly limit.

## Claude: persistent sessions

OMP sends a request on every step, not only on every message you type. One-shot, each request starts a fresh Claude Code process
and replays the whole conversation into it. By default (`persistentSession: true`) the plugin instead keeps one Claude Code
session open per OMP session, so Claude's prompt cache stays warm and each request sends only what is new. Set
`persistentSession: false` on the `claude` entry to run one-shot.

It applies to every OMP session's requests that offer tools, subagents included: an OMP subagent is a separate OMP session,
so it gets its own Claude Code session and never touches the main one. OMP's side requests, which carry a parent session id
(composer predictions, for example), and requests without tools take the one-shot path, as before.

On the persistent path:

- **Claude works only through OMP's tools and context.** Claude Code's built-in tools (Bash, Read, Edit, Task and the rest) are
  off, so subagents are OMP's, not Claude Code's. Also off: Claude Code's auto-compaction (OMP's compaction manages the context),
  its settings files, MCP servers from `~/.claude.json` or a project, claude.ai connectors, auto memory, CLAUDE.md files and
  bundled skills. OMP's system prompt replaces Claude Code's. Claude Code still adds two things of its own: a reminder with the
  account's email address, and a short environment block (working directory, OS, model, date).
- **Tool calls are held.** When Claude calls an OMP tool, the call stays open while OMP runs the tool, and the result is returned
  to the same run. A call open longer than `holdLimitMs` (55 minutes) is failed and the Claude Code process is stopped; the next
  request starts a new session with the conversation replayed, including the tool's result.
- **Reseeds.** The plugin starts a new session, with the conversation replayed, when it can't continue the open one: first use,
  the process died, the last run failed or was stopped, the model, system prompt or tool list changed, or the conversation no
  longer matches what the session has seen (after OMP compacts, for example). Each reseed and its reason is logged.
- **Idle sessions close.** A session that has served one message (a subagent's task, a one-off question) closes after 5 minutes
  idle; after that, after `idleTimeoutMs`. Tool results don't count as messages. At most 2 sessions per agent are open at
  once; a third closes the least recently used idle one, or, when both are busy, the request takes the one-shot path.
- **Stalls.** A run that sends nothing for OMP's stream idle timeout (`PI_STREAM_IDLE_TIMEOUT_MS`) is cancelled with "ACP
  provider: no update from the agent for <n> minutes". A held tool call doesn't count as a stall.

A held call is answered in the same run, so Claude's prompt cache is reused: after the first message, most of each request is
read from the cache instead of being sent again, which is both faster and cheaper than the one-shot path.

## Kiro: persistent sessions

By default the plugin keeps one Kiro session open per OMP session, as it does for Claude (`persistentSession: false` on the
`kiro` entry turns it off): tool calls are held and answered in the same run, so each step sends only the tool's result instead of the whole
conversation. The rules in "Claude: persistent sessions" apply (which requests use it, held calls, reseeds, idle sessions,
stalls), with these differences:

- **Opening a session.** The plugin writes the Kiro agent file if needed, starts `kiro-cli`, opens a session with OMP's tools,
  locks it to the agent `omp-acp-provider` and confirms the lock (as on the one-shot path, a failed lock fails the request
  before anything is sent), sets the model, then sends the conversation once. OMP's system prompt goes at the head of that
  first message, after Kiro's own prompt, which can't be replaced.
- **Steering versus follow-up messages.** A message you send while a tool is running (a steering message) arrives with the
  tool's result, as does an advisor's input. The plugin hands it over in the same session:
  1. it answers the tool call;
  2. Kiro confirms the tool's result;
  3. the plugin cancels Kiro's current step, dropping anything Kiro wrote after the result and refusing any tool call Kiro
     started;
  4. it sends the message.

  `handover.firstStopReason: "cancelled"` in the log is the normal shape of this. A follow-up message (Ctrl+Q) waits for
  Kiro's turn to end instead. The plugin still restarts the session and replays the whole conversation, with the result and
  the message at the end, when sibling tool calls are still queued, when Kiro doesn't confirm the result within 5 seconds, when
  Kiro refuses the message, and with `"inputHandover": false` on the `kiro` entry. Only then it shows: "Kiro: new input arrived
  while a tool was running and the session had to restart, replaying the whole conversation (context 42% full; reason:
  handover-timeout). For messages you type, a follow-up (Ctrl+Q) waits until Kiro finishes and avoids this." (Ctrl+Q is
  OMP's default for `app.message.followUp`; the notice says Ctrl+Q even if you remapped it.)
- **Advisor.** With a Kiro model as the advisor, each `advise` call is handed over in the same session (see Steering versus
  follow-up messages).
- **Hold limit.** 55 minutes (`holdLimitMs`'s default) is the longest hold tested with Kiro. Longer values aren't refused.
- **Usage limits** are recognized on this path too, as described in "Kiro as the fallback".
- **Large tool results.** Kiro trims any tool result over 30,000 characters to its beginning and end, and the model doesn't see
  the middle. When a result's text is over 29,000 characters, the plugin starts a new session instead of answering the held
  call, and the replayed conversation carries the whole result, which Kiro doesn't trim. The log shows `result-too-large`.
- **The context figure.** Kiro reports only how full its context is, as a percentage, and adds content OMP can't see (its own
  prompt, skills, workspace details). So the plugin reports the context to OMP as that percentage scaled to the window, with
  Kiro's 80% as the full window: at 40% a 128k window shows 64k. OMP's compaction (by default at the window less 15%) then
  always runs before Kiro's. The figure is scaled, not counted; until Kiro sends its first percentage in a session, OMP uses
  its own estimate.
- **If Kiro compacts anyway.** A drop from at least half full to half that or less is taken as a Kiro compaction, logged as
  `kiro-compacted`. The plugin then reports a full context, so OMP compacts at its next check, and when OMP's compacted history
  arrives it starts a new session (`agent-compacted`) instead of replaying the history Kiro had already summarized.
- **After a kiro-cli upgrade.** From a checkout of this repository,
  `bun plans/kiro-probe/handover-k10.ts --reps 3 --arms explicit` runs three handovers against the `kiro-cli` on PATH (about
  0.03 credits). It overwrites `plans/kiro-probe/handover-k10-run.txt`. If the handover stops working, set
  `"inputHandover": false` on the `kiro` entry.

**Rolling back.** A plugin version from before Kiro's persistent sessions runs Kiro one-shot, and Claude one-shot unless its
entry sets `persistentSession: true`. If you set `persistentSession` on `kiro`, that version rejects the key and doesn't load at
all, Claude included: remove the key before going back. 0.4.0 ignores `inputHandover` and restarts on input during a held
call, as before.

## Claude: OMP features that send extra requests

Every request to `acp-claude` is a Claude Code run that uses your Claude allowance. Some OMP features send requests of their
own to the session's model:

- **Composer predictions** (`/settings`, Interaction tab, "Composer Predictions"; on by default). After every turn, OMP asks the
  session's model to guess your next message and shows it as ghost text. With Claude as the session's model, that is a second
  full Claude Code run per turn, replaying the whole conversation. Turn it off unless you use the ghost text; OMP has no setting
  that sends predictions to another model.
- **Advisor** (`advisor.enabled`, off by default). A second model reviews each turn. Assign a cheap model to the `advisor` role,
  not an `acp-claude` model, or every review is another Claude run.

## Which Claude Code runs

`claude-agent-acp` runs the Claude Code bundled with it. An inherited `CLAUDE_CODE_EXECUTABLE` is ignored, so a variable set for
another tool doesn't change which Claude Code runs. The bundled one (2.1.83 in `claude-agent-acp` 0.23.1) offers only older
models, so you will usually want your native install instead. Set it in the agent's `env`, then run `omp models refresh` so
`/model` lists its models:

```json
{ "agents": [{ "id": "claude", "env": { "CLAUDE_CODE_EXECUTABLE": "/home/you/.local/bin/claude" } }] }
```

The limit texts the plugin recognizes were written against Claude Code 2.1.83 (bundled with `claude-agent-acp` 0.23.1) and the
native 2.1.x texts; another version may word them differently, and then a limit is reported as an ordinary error. Whether a
given Claude Code honors `autoContinueAtUsageLimit: false` is also version-dependent.

## Logs

The plugin writes one JSON-lines log per OMP session and agent to `~/.omp/agent/logs/acp-provider/<session>-<agent>.log`
(mode `0600`, folder `0700`), and deletes logs older than 7 days. It records limit verdicts, Claude Code's stderr on the
persistent path, reseeds and their reasons, held calls, permission requests, and stalls. For `claude`, each request also gets a
`request` line with hashes and counts only (number of messages and tools, hashes of the system prompt and tool list, whether it
is a side request), never prompt text: it shows why a persistent session reseeded. Every prompt that carries images gets an
`images` line with the count, the path (`one-shot` or `persistent`), the model and whether the images were forwarded (`false`
when the agent doesn't report image support). The logs contain error texts and stderr;
check them before sharing.

Reseeds caused by input during a held call log the reason `input-with-siblings` (sibling calls were queued, any agent),
`handover-timeout` and `handover-refused` (Kiro's handover failed; `handover-refused` also covers Claude's refusal), or
`input-during-hold` (`inputHandover: false`). Kiro's handover writes:

- `handover`, one per attempt, with its `outcome` (`sent`, `run-ended`, `timeout`, `refused`, `first-failed` or
  `aborted`), the ACP `toolCallId`, `terminalStatus`, `terminalMs`, `sendMs`, `firstStopReason`, the dropped text and
  thinking lengths, `refusedCalls` and `agentVersion`;
- `handover-tool-update`, one per tool-call update while the handover waits;
- `call-superseded`, one per tool call refused during the handover;
- `cancel` with `handover: true` when it cancels Kiro's step.

`hold-start` carries the ACP `toolCallId` the plugin matched to the held call. kiro-cli reports no version over ACP, so the
plugin runs `kiro-cli --version` once and logs `agent-version` with `source: "cli"`, where `agent` is the config id.

## Verification

```sh
bun test
bun run typecheck
```

These use the `@oh-my-pi` packages in the lockfile, which needn't match your `omp`: a compiled `omp` runs the plugin with its
own copies. The tests only fail on a different major version. To check against the version you have installed, run this before
a release, or when something looks wrong after an OMP update:

```sh
bun run test:omp
```

It runs both checks in a temporary copy with the packages `omp --version` names, and leaves `node_modules` and the lockfile
alone.

The tests need a Bun that has `Bun.JSONC` (1.4.5 passes; 1.2.21 lacks it and fails two OpenCode JSONC tests).
