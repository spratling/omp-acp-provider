import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ompAcpProvider, { __testing } from "../index";
import { resetAgentVersionCache } from "../src/kiro";
import type { ExtensionAPI, ExtensionModelQuery, ProviderConfig } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";

import type { AssistantMessage, Model as OmpModel } from "@oh-my-pi/pi-ai";

// Hosts created through the plugin read the fake agent's version (Bun's) once per command path.
afterEach(() => resetAgentVersionCache());

function textOf(message: AssistantMessage): string {
  return message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("");
}

describe("ACP provider config and prompt", () => {
  test("registers separate agents and preserves client-specific arguments", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const path = join(dir, "config.json");
    try {
      writeFileSync(path, JSON.stringify({ agents: [
        { id: "first", command: "agent-a", args: ["acp"], contextWindow: 64000 },
        { id: "second", name: "Second", command: "agent-b", args: ["--acp", "--tools", ""] },
      ] }));
      const agents = __testing.readAgents(path);
      expect(agents.map(agent => agent.id)).toEqual(["first", "second"]);
      expect(agents[1]?.args).toEqual(["--acp", "--tools", ""]);
      expect(agents[0]?.contextWindow).toBe(64000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("expands built-in ACP shortcuts and merges model metadata overrides", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const path = join(dir, "config.json");
    try {
      writeFileSync(path, JSON.stringify({
        auto: Object.fromEntries([
          "auggie", "bob", "claude", "cline", "codebuddy", "codex", "copilot", "cursor",
          "gemini", "goose", "kimi", "kiro", "minimax", "mistral", "opencode", "qwen",
        ].map(id => [id, true])),
        agents: [{
          id: "codebuddy",
          modelOverrides: { "glm-5.3": { contextWindow: 96000, maxTokens: 8192, cost: { input: 0.5 } } },
        }],
      }));
      const agents = __testing.readAgents(path);
      expect(agents.map(agent => agent.id)).toEqual([
        "auggie", "bob", "claude", "cline", "codebuddy", "codex", "copilot", "cursor",
        "gemini", "goose", "kimi", "kiro", "minimax", "mistral", "opencode", "qwen",
      ]);
      expect(agents.find(agent => agent.id === "claude")?.metadataProvider).toBe("anthropic");
      expect(agents.find(agent => agent.id === "codebuddy")?.metadataProvider).toBe("codebuddy");
      expect(agents.find(agent => agent.id === "codex")?.metadataProvider).toBe("openai");
      expect(agents.find(agent => agent.id === "gemini")?.metadataProvider).toBe("google");
      expect(agents.map(agent => [agent.id, agent.command, agent.args])).toEqual([
        ["auggie", "auggie", ["--acp"]],
        ["bob", "bob", ["acp"]],
        ["claude", "claude-agent-acp", []],
        ["cline", "cline", ["--acp"]],
        ["codebuddy", "codebuddy", ["--acp"]],
        ["codex", "codex-acp", []],
        ["copilot", "copilot", ["--acp"]],
        ["cursor", "cursor-agent", ["acp"]],
        ["gemini", "gemini", ["--acp"]],
        ["goose", "goose", ["acp"]],
        ["kimi", "kimi", ["acp"]],
        ["kiro", "kiro-cli", ["acp", "--agent-engine=v3"]],
        ["minimax", "mcode", ["acp"]],
        ["mistral", "vibe-acp", []],
        ["opencode", "opencode", ["acp"]],
        ["qwen", "qwen", ["--acp", "--experimental-skills"]],
      ]);
      const agent = agents.find(agent => agent.id === "codebuddy")!;
      expect(agent).toMatchObject({ contextWindow: 128000, maxTokens: 16384 });
      const catalogModel = {
        contextWindow: 128000,
        maxTokens: 4096,
        cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
        reasoning: true,
      } as unknown as OmpModel;
      const claudeAgent = agents.find(agent => agent.id === "claude")!;
      expect(__testing.findCatalogModel(claudeAgent, "claude-opus-4-6", {
        resolve: (id: string) => id === "anthropic/claude-opus-4-6" ? catalogModel : undefined,
      } as unknown as ExtensionModelQuery)).toBe(catalogModel);
      const runtimeModels = new Map([["glm-5.3", { contextWindow: 1_000_000, maxTokens: 48_000 }]]);
      const runtimeMetadata = __testing.getRuntimeModelMetadata(agent, "codebuddy/glm-5.3", runtimeModels);
      expect(__testing.getRuntimeModelMetadata(agent, "codebuddy/glm-5.3")).toBeUndefined();
      expect(runtimeMetadata).toEqual({ contextWindow: 1_000_000, maxTokens: 48_000 });
      const agentWithoutOverrides = { ...agent, modelOverrides: {} };
      const runtimeModel = __testing.agentModel(agentWithoutOverrides, "codebuddy/glm-5.3", "GLM", false, undefined, undefined, runtimeMetadata);
      expect(runtimeModel).toMatchObject({ contextWindow: 1_000_000, maxTokens: 48_000 });
      const observedModel = __testing.agentModel(agentWithoutOverrides, "codebuddy/glm-5.3", "GLM", false, undefined, 64000, runtimeMetadata);
      expect(observedModel.contextWindow).toBe(64000);
      const resolvedCodeBuddyModel = __testing.findCatalogModel(agentWithoutOverrides, "glm-5.3", {
        resolve: (id: string) => id === "codebuddy/glm-5.3" ? catalogModel : undefined,
      } as unknown as ExtensionModelQuery);
      expect(resolvedCodeBuddyModel).toBe(catalogModel);
      const model = __testing.agentModel(agent, "codebuddy/glm-5.3", "GLM", false, catalogModel, 64000, runtimeMetadata);
      expect(model).toMatchObject({
        contextWindow: 96000,
        maxTokens: 8192,
        reasoning: true,
        cost: { input: 0.5, output: 2, cacheRead: 3, cacheWrite: 4 },
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("allows native CodeBuddy arguments to override preset tool filtering", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const path = join(dir, "config.json");
    try {
      writeFileSync(path, JSON.stringify({
        auto: { codebuddy: true },
        agents: [{ id: "codebuddy", args: ["--acp", "--tools", "Read,Glob"] }],
      }));
      expect(__testing.readAgents(path)[0]?.args).toEqual(["--acp", "--tools", "Read,Glob"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("uses OMP instructions and tools as CodeBuddy defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const path = join(dir, "config.json");
    try {
      writeFileSync(path, JSON.stringify({ auto: { codebuddy: true } }));
      const agent = __testing.readAgents(path)[0]!;
      const context = { systemPrompt: "OMP system rules", messages: [{ role: "user", content: "run task" }] };
      const systemPrompt = __testing.composeOmpSystemPrompt(context, true);
      expect(agent.args).toEqual(["--acp"]);
      expect(systemPrompt).toContain("OMP system rules");
      expect(systemPrompt).toContain("omp-native-tools");
      expect(__testing.shouldUseOmpSystemPrompt(agent, systemPrompt)).toBe(true);
      const launch = __testing.prepareAgentLaunch(agent, systemPrompt);
      const promptPath = launch.args.at(-1)!;
      try {
        expect(launch.args.slice(0, agent.args.length)).toEqual(agent.args);
        expect(launch.args.slice(agent.args.length, agent.args.length + 2)).toEqual(["--tools", ""]);
        expect(launch.args.at(-2)).toBe("--system-prompt-file");
        expect(readFileSync(promptPath, "utf8")).toBe(systemPrompt);
        expect(__testing.oneShotPromptBlocks(context, true, true)).toEqual([{ type: "text", text: "run task" }]);
      } finally { launch.cleanup(); }
      expect(() => readFileSync(promptPath, "utf8")).toThrow();

      const explicitPromptAgent = { ...agent, args: [...agent.args, "--system-prompt-file", "custom.txt"] };
      expect(__testing.shouldUseOmpSystemPrompt(explicitPromptAgent, systemPrompt)).toBe(false);
      expect(__testing.prepareAgentLaunch(explicitPromptAgent, systemPrompt).args).toEqual([
        ...explicitPromptAgent.args, "--tools", "",
      ]);

      const explicitToolsAgent = { ...agent, args: [...agent.args, "--tools", "Read,Glob"] };
      const explicitToolsLaunch = __testing.prepareAgentLaunch(explicitToolsAgent, systemPrompt);
      try {
        expect(explicitToolsLaunch.args.slice(0, explicitToolsAgent.args.length)).toEqual(explicitToolsAgent.args);
        expect(explicitToolsLaunch.args.slice(explicitToolsAgent.args.length, explicitToolsAgent.args.length + 1)).toEqual(["--system-prompt-file"]);
      } finally { explicitToolsLaunch.cleanup(); }
      for (const policyArgs of [["--allowedTools", "Read"], ["--disallowedTools", "Bash"]]) {
        const policyAgent = { ...agent, args: [...agent.args, ...policyArgs] };
        const policyLaunch = __testing.prepareAgentLaunch(policyAgent, systemPrompt);
        try {
          expect(policyLaunch.args.slice(0, policyAgent.args.length)).toEqual(policyAgent.args);
          expect(policyLaunch.args).not.toContain("--tools");
          expect(policyLaunch.args.at(-2)).toBe("--system-prompt-file");
        } finally { policyLaunch.cleanup(); }
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("approves only bridge permission requests, in Claude Code's and Kiro's forms", async () => {
    const { allowBridgePermission } = await import("../src/agent-process");
    const options = [
      { optionId: "allow", name: "Allow once", kind: "allow_once" as const },
      { optionId: "reject", name: "Reject once", kind: "reject_once" as const },
    ];
    const ask = (title: string, meta?: unknown) => allowBridgePermission({
      sessionId: "s", options, toolCall: { toolCallId: "t", title, ...(meta ? { _meta: meta } : {}) },
    } as Parameters<typeof allowBridgePermission>[0]).allowed;
    expect(ask("mcp__omp-native-tools__read")).toBe(true);
    expect(ask("@omp-native-tools/bash")).toBe(true);
    expect(ask("read", { kiro: { serverName: "omp-native-tools" } })).toBe(true);
    expect(ask("echo hi")).toBe(false);
    expect(ask("Bash")).toBe(false);
    expect(ask("read", { kiro: { serverName: "other-server" } })).toBe(false);
  });

  /** Runs one one-shot request on a fake agent configured as `kiro`, with HOME and OMP's directory in a temp dir. */
  async function runAsKiro(script: Record<string, unknown>, check: (run: {
    dir: string; reply: Awaited<ReturnType<ReturnType<NonNullable<ProviderConfig["streamSimple"]>>["result"]>>;
    records: Record<string, any>[]; log: string;
  }) => void | Promise<void>, before?: (dir: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const previous = { agentDir: process.env.PI_CODING_AGENT_DIR, home: process.env.HOME };
    const recordPath = join(dir, "record.jsonl");
    const scriptPath = join(dir, "script.json");
    writeFileSync(scriptPath, JSON.stringify({ record: recordPath, ...script }));
    try {
      writeFileSync(join(dir, "acp-provider.json"), JSON.stringify({ agents: [
        { id: "kiro", command: process.execPath, args: [join(import.meta.dir, "fixtures", "fake-acp-agent.ts"), scriptPath] },
      ] }));
      process.env.PI_CODING_AGENT_DIR = dir;
      process.env.HOME = dir;
      before?.(dir);
      const registrations = new Map<string, ProviderConfig>();
      ompAcpProvider({
        registerProvider: (name: string, config: ProviderConfig) => { registrations.set(name, config); },
        on: () => {},
      } as unknown as ExtensionAPI);
      const provider = registrations.get("acp-kiro")!;
      const model = { ...provider.models![0], id: "kiro/sonnet" } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[0];
      const reply = await provider.streamSimple!(
        model,
        { messages: [{ role: "user", content: "hi" }] } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[1],
        { cwd: dir, sessionId: "kiro-session" } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[2],
      ).result();
      const records = existsSync(recordPath) ? readFileSync(recordPath, "utf8").trimEnd().split("\n").map(line => JSON.parse(line)) : [];
      const logPath = join(dir, "logs", "acp-provider", "kiro-session-kiro.log");
      await check({ dir, reply, records, log: existsSync(logPath) ? readFileSync(logPath, "utf8") : "" });
    } finally {
      if (previous.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous.agentDir;
      if (previous.home === undefined) delete process.env.HOME;
      else process.env.HOME = previous.home;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("rejects Kiro's built-in tools on the one-shot path and logs each one", async () => {
    await runAsKiro({ modes: ["vibe", "omp-acp-provider"], prompts: [{ actions: [
      { permission: { title: "echo hi" } }, { permission: { title: "@omp-native-tools/read" } }, { text: "done" },
    ] }] }, ({ reply, records, log }) => {
      expect(reply.stopReason).toBe("stop");
      const permissions = records.filter(entry => entry.event === "permission");
      expect(permissions.map(entry => [entry.title, entry.result.outcome.optionId])).toEqual([["echo hi", "reject"], ["@omp-native-tools/read", "allow"]]);
      expect(log).toContain('"event":"permission-denied","title":"echo hi"');
    });
  });

  test("Kiro: writes the locked-down agent and selects it as the mode before the model", async () => {
    await runAsKiro({ modes: ["vibe", "omp-acp-provider"], prompts: [{ actions: [{ text: "done" }] }] }, ({ dir, reply, records, log }) => {
      expect(reply.stopReason).toBe("stop");
      const agentFile = JSON.parse(readFileSync(join(dir, "acp-provider", "kiro-home", "agents", "omp-acp-provider.json"), "utf8"));
      expect(agentFile.tools).toEqual(["@omp-native-tools"]);
      expect(agentFile.includeMcpJson).toBe(false);
      const sets = records.filter(entry => entry.dir === "in" && entry.message.method === "session/set_config_option")
        .map(entry => [entry.message.params.configId, entry.message.params.value]);
      expect(sets).toEqual([["mode", "omp-acp-provider"], ["model", "sonnet"]]);
      expect(log).toContain('"event":"kiro-agent-file","written":true');
      expect(log).not.toContain("mode-not-locked");
    });
  });

  const prompts = (records: Record<string, any>[]) =>
    records.filter(entry => entry.dir === "in" && entry.message.method === "session/prompt");

  /**
   * Runs one request on the fake agent through the one-shot path, as agent `agentId`, with the request's own messages,
   * tools and options. Returns the prompt blocks the agent received and the request's session log.
   */
  async function runOneShot(agent: Record<string, unknown>, script: Record<string, unknown>,
    context: Record<string, unknown>, options: Record<string, unknown> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const previous = { agentDir: process.env.PI_CODING_AGENT_DIR, home: process.env.HOME };
    const recordPath = join(dir, "record.jsonl");
    const scriptPath = join(dir, "script.json");
    writeFileSync(scriptPath, JSON.stringify({ record: recordPath, prompts: [{ actions: [{ text: "done" }] }], ...script }));
    try {
      writeFileSync(join(dir, "acp-provider.json"), JSON.stringify({ agents: [
        { command: process.execPath, args: [join(import.meta.dir, "fixtures", "fake-acp-agent.ts"), scriptPath], ...agent },
      ] }));
      process.env.PI_CODING_AGENT_DIR = dir;
      process.env.HOME = dir;
      const registrations = new Map<string, ProviderConfig>();
      ompAcpProvider({
        registerProvider: (name: string, config: ProviderConfig) => { registrations.set(name, config); },
        on: () => {},
      } as unknown as ExtensionAPI);
      const id = String(agent.id);
      const provider = registrations.get(`acp-${id}`)!;
      const model = { ...provider.models![0], id: `${id}/opus` } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[0];
      const reply = await provider.streamSimple!(
        model,
        context as unknown as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[1],
        { cwd: dir, sessionId: "one-shot", ...options } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[2],
      ).result();
      const records = existsSync(recordPath) ? readFileSync(recordPath, "utf8").trimEnd().split("\n").map(line => JSON.parse(line)) : [];
      const sent = records.filter(entry => entry.dir === "in" && entry.message.method === "session/prompt");
      const logPath = join(dir, "logs", "acp-provider", `one-shot-${id}.log`);
      const log = existsSync(logPath) ? readFileSync(logPath, "utf8").trimEnd().split("\n").map(line => JSON.parse(line)) : [];
      return { reply, prompt: sent.at(-1)?.message.params.prompt as Record<string, unknown>[] | undefined, log };
    } finally {
      if (previous.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous.agentDir;
      if (previous.home === undefined) delete process.env.HOME;
      else process.env.HOME = previous.home;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const imageRequest = { messages: [{ role: "user", content: [
    { type: "text", text: "what is this?" }, { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
  ] }] };
  const readTool = { name: "read", description: "Read a file", parameters: { type: "object", properties: {} } };

  test("one-shot: a request with an image and no tools sends the image to an agent that takes images", async () => {
    const run = await runOneShot({ id: "fake" }, { promptCapabilities: { image: true } }, imageRequest);
    expect(run.reply.stopReason).toBe("stop");
    expect(run.prompt).toEqual([{ type: "text", text: "what is this?" }, { type: "image", data: "aGVsbG8=", mimeType: "image/png" }]);
    expect(run.log.filter(entry => entry.event === "images"))
      .toEqual([expect.objectContaining({ count: 1, path: "one-shot", model: "fake/opus", forwarded: true })]);
  });

  test("one-shot: an agent that doesn't report image prompts gets the placeholder", async () => {
    const run = await runOneShot({ id: "fake" }, {}, imageRequest);
    expect(run.prompt).toEqual([{ type: "text", text: "what is this?" }, { type: "text", text: "[image attachment not forwarded to ACP]" }]);
    expect(run.log.filter(entry => entry.event === "images"))
      .toEqual([expect.objectContaining({ count: 1, path: "one-shot", forwarded: false })]);
  });

  test("one-shot: a subagent request with tools on a persistent-session agent sends the image", async () => {
    const run = await runOneShot({ id: "claude", persistentSession: true }, { promptCapabilities: { image: true } },
      { ...imageRequest, tools: [readTool] }, { parentSessionId: "parent" });
    expect(run.prompt?.filter(block => block.type === "image")).toEqual([{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }]);
    expect(run.log.filter(entry => entry.event === "images"))
      .toEqual([expect.objectContaining({ count: 1, path: "one-shot", model: "claude/opus", forwarded: true })]);
  });

  /** The models discovery reports for a fake agent registered as `id`, given the fake agent's script options. */
  async function discoveredInputs(script: Record<string, unknown>, id = "fake") {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const previous = { agentDir: process.env.PI_CODING_AGENT_DIR, home: process.env.HOME };
    const scriptPath = join(dir, "script.json");
    writeFileSync(scriptPath, JSON.stringify({ record: join(dir, "record.jsonl"), prompts: [], ...script }));
    try {
      writeFileSync(join(dir, "acp-provider.json"), JSON.stringify({ agents: [
        { id, command: process.execPath, args: [join(import.meta.dir, "fixtures", "fake-acp-agent.ts"), scriptPath] },
      ] }));
      process.env.PI_CODING_AGENT_DIR = dir;
      process.env.HOME = dir;
      const registrations = new Map<string, ProviderConfig>();
      ompAcpProvider({
        registerProvider: (name: string, config: ProviderConfig) => { registrations.set(name, config); },
        on: () => {},
      } as unknown as ExtensionAPI);
      const provider = registrations.get(`acp-${id}`)!;
      const describe = (model: { id: string; input: readonly string[] }) => `${model.id}: ${model.input.join(", ")}`;
      const startup = provider.models!.map(describe);
      return { startup, discovered: (await provider.fetchDynamicModels!("unused")).map(describe) };
    } finally {
      if (previous.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous.agentDir;
      if (previous.home === undefined) delete process.env.HOME;
      else process.env.HOME = previous.home;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("discovery reports image input for every model when the agent reports image prompts", async () => {
    expect(await discoveredInputs({ promptCapabilities: { image: true } })).toEqual({
      startup: ["fake: text"],
      discovered: ["fake: text, image", "fake/opus: text, image", "fake/sonnet: text, image"],
    });
    const textOnly = ["fake: text", "fake/opus: text", "fake/sonnet: text"];
    expect((await discoveredInputs({})).discovered).toEqual(textOnly);
    expect((await discoveredInputs({ promptCapabilities: { image: false } })).discovered).toEqual(textOnly);
    expect((await discoveredInputs({ promptCapabilities: { image: true }, noModelOption: true })).discovered).toEqual(["fake: text, image"]);
  });

  test("discovery waits for Kiro's model list when it arrives after session/new", async () => {
    expect((await discoveredInputs({ noModelOption: true, lateModelOptionMs: 100 }, "kiro")).discovered)
      .toEqual(["kiro: text", "kiro/opus: text", "kiro/sonnet: text"]);
  });

  test("the claude preset registers its bare model as image-capable at startup; other agents don't", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    try {
      writeFileSync(join(dir, "acp-provider.json"), JSON.stringify({ auto: { claude: true, kiro: true }, agents: [{ id: "fake", command: "fake" }] }));
      process.env.PI_CODING_AGENT_DIR = dir;
      const registrations = new Map<string, ProviderConfig>();
      ompAcpProvider({
        registerProvider: (name: string, config: ProviderConfig) => { registrations.set(name, config); },
        on: () => {},
      } as unknown as ExtensionAPI);
      expect(registrations.get("acp-claude")!.models!.map(model => model.input)).toEqual([["text", "image"]]);
      expect(registrations.get("acp-kiro")!.models!.map(model => model.input)).toEqual([["text"]]);
      expect(registrations.get("acp-fake")!.models!.map(model => model.input)).toEqual([["text"]]);
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agentModel reports image input only when asked to", () => {
    const agent = { id: "fake", name: "Fake", command: "fake", args: [], env: {}, contextWindow: 1000, maxTokens: 100, modelOverrides: {} };
    expect(__testing.agentModel(agent, "fake/opus").input).toEqual(["text"]);
    expect(__testing.agentModel(agent, "fake/opus", "Opus", false, undefined, undefined, undefined, true).input)
      .toEqual(["text", "image"]);
  });

  test("one-shot: an empty request is still refused", async () => {
    const run = await runOneShot({ id: "fake" }, {}, { messages: [{ role: "user", content: "  " }] });
    expect(run.reply.stopReason).toBe("error");
    expect(run.reply.errorMessage).toContain("empty prompt");
    expect(run.prompt).toBeUndefined();
  });

  test("Kiro: fails before any prompt when Kiro doesn't offer the agent", async () => {
    await runAsKiro({ modes: ["vibe"], prompts: [{ actions: [{ text: "done" }] }] }, ({ reply, records, log }) => {
      expect(reply.stopReason).toBe("error");
      expect(reply.errorMessage).toContain("could not run this session in the agent omp-acp-provider");
      expect(reply.errorMessage).toContain("Kiro didn't offer it");
      expect(prompts(records)).toHaveLength(0);
      const sets = records.filter(entry => entry.dir === "in" && entry.message.method === "session/set_config_option");
      expect(sets).toHaveLength(0);
      expect(log).toContain('"event":"mode-not-locked","modes":["vibe"]');
    });
  });

  test("Kiro: selects the requested model when session/new comes without the model list", async () => {
    await runAsKiro({ modes: ["vibe", "omp-acp-provider"], noModelOption: true, earlyModelSelection: "taken",
      prompts: [{ actions: [{ text: "done" }] }] }, ({ reply, records }) => {
      expect(reply.stopReason).toBe("stop");
      const sets = records.filter(entry => entry.dir === "in" && entry.message.method === "session/set_config_option")
        .map(entry => [entry.message.params.configId, entry.message.params.value]);
      expect(sets).toEqual([["mode", "omp-acp-provider"], ["model", "sonnet"]]);
    });
  });

  test("Kiro: fails before any prompt when it doesn't confirm a model selected before its list loaded", async () => {
    await runAsKiro({ modes: ["vibe", "omp-acp-provider"], noModelOption: true, earlyModelSelection: "ignored",
      prompts: [{ actions: [{ text: "done" }] }] }, ({ reply, records }) => {
      expect(reply.stopReason).toBe("error");
      expect(reply.errorMessage).toContain("did not switch to the model sonnet");
      expect(prompts(records)).toHaveLength(0);
    });
  });

  test("Kiro: fails before any prompt when the mode reads back as another one", async () => {
    await runAsKiro({ modes: ["vibe", "omp-acp-provider"], modeReadback: "stay", prompts: [{ actions: [{ text: "done" }] }] },
      ({ reply, records, log }) => {
        expect(reply.stopReason).toBe("error");
        expect(reply.errorMessage).toContain('Kiro reported mode "vibe"');
        expect(prompts(records)).toHaveLength(0);
        expect(log).toContain('"event":"mode-not-locked","modes":["vibe","omp-acp-provider"],"readback":"vibe"');
      });
  });

  test("Kiro: fails before any prompt when the response carries no mode", async () => {
    await runAsKiro({ modes: ["vibe", "omp-acp-provider"], modeReadback: "none", prompts: [{ actions: [{ text: "done" }] }] },
      ({ reply, records, log }) => {
        expect(reply.stopReason).toBe("error");
        expect(reply.errorMessage).toContain("Kiro reported mode null");
        expect(prompts(records)).toHaveLength(0);
        expect(log).toContain('"readback":null');
      });
  });

  test("Kiro: fails before any prompt when Kiro offers no modes at all", async () => {
    await runAsKiro({ prompts: [{ actions: [{ text: "done" }] }] }, ({ reply, records, log }) => {
      expect(reply.stopReason).toBe("error");
      expect(reply.errorMessage).toContain("Kiro offered no modes");
      expect(prompts(records)).toHaveLength(0);
      expect(log).toContain('"event":"mode-not-locked","modes":[]');
    });
  });

  test("Kiro, one-shot: the session's credits are the request's credits", async () => {
    await runAsKiro({ modes: ["vibe", "omp-acp-provider"], prompts: [{ actions: [{ text: "done" }, { sessionCredits: 0.036 }] }] },
      ({ reply }) => {
        expect(reply.usage.credits).toEqual({ cost: 0.036 });
      });
  });

  test("Kiro: a usage-limit error becomes a usage limit OMP can fall back on", async () => {
    await runAsKiro({ modes: ["vibe", "omp-acp-provider"], prompts: [{ actions: [{ error: {
      code: -32000, message: "You've reached your monthly usage limit. Please return next month to continue building.",
      data: { errorType: "UsageLimitReachedError", retryErrorType: "CLIENT_ERROR" },
    } }] }] }, async ({ reply, log }) => {
      const { Flag, is } = await import("@oh-my-pi/pi-ai/error");
      expect(reply.stopReason).toBe("error");
      expect(reply.errorMessage).toStartWith("Kiro usage limit reached (monthly limit).");
      expect(reply.errorStatus).toBe(429);
      expect(is(reply.errorId!, Flag.UsageLimit)).toBe(true);
      expect(log).toContain('"event":"limit-verdict","verdict":"usage-limit","agent":"kiro","period":"monthly"');
    });
  });

  /** Runs requests through the persistent path with a fake agent configured as `kiro`, HOME and OMP's directory in a temp dir. */
  async function runPersistentKiro(script: Record<string, unknown>, check: (run: {
    dir: string; send: (messages: unknown[]) => ReturnType<ReturnType<NonNullable<ProviderConfig["streamSimple"]>>["result"]>;
    notices: [string, string][]; log: () => string;
  }) => Promise<void>, agentFields: Record<string, unknown> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const previous = { agentDir: process.env.PI_CODING_AGENT_DIR, home: process.env.HOME };
    const recordPath = join(dir, "record.jsonl");
    const scriptPath = join(dir, "script.json");
    writeFileSync(scriptPath, JSON.stringify({ record: recordPath, modes: ["vibe", "omp-acp-provider"], kiroCancelOnSecondPrompt: true, ...script }));
    const state = new Map();
    try {
      writeFileSync(join(dir, "acp-provider.json"), JSON.stringify({ agents: [
        { id: "kiro", command: process.execPath, args: [join(import.meta.dir, "fixtures", "fake-acp-agent.ts"), scriptPath], persistentSession: true, ...agentFields },
      ] }));
      process.env.PI_CODING_AGENT_DIR = dir;
      process.env.HOME = dir;
      const registrations = new Map<string, ProviderConfig>();
      const notices: [string, string][] = [];
      const handlers = new Map<string, (event: unknown, context: unknown) => void>();
      ompAcpProvider({
        registerProvider: (name: string, config: ProviderConfig) => { registrations.set(name, config); },
        on: (event: string, handler: (event: unknown, context: unknown) => void) => { handlers.set(event, handler); },
      } as unknown as ExtensionAPI);
      handlers.get("session_start")?.({}, { hasUI: true, ui: { notify: (text: string, kind: string) => notices.push([text, kind]) } });
      const provider = registrations.get("acp-kiro")!;
      const model = { ...provider.models![0], id: "kiro/sonnet" } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[0];
      const tool = { name: "read", description: "Read", parameters: { type: "object", properties: {} } };
      const send = (messages: unknown[]) => provider.streamSimple!(model,
        { systemPrompt: ["rules"], messages, tools: [tool] } as unknown as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[1],
        { cwd: dir, sessionId: "kiro-main", providerSessionState: state } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[2],
      ).result();
      const logPath = join(dir, "logs", "acp-provider", "kiro-main-kiro.log");
      await check({ dir, send, notices, log: () => existsSync(logPath) ? readFileSync(logPath, "utf8") : "" });
    } finally {
      for (const host of state.values()) host.close();
      if (previous.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous.agentDir;
      if (previous.home === undefined) delete process.env.HOME;
      else process.env.HOME = previous.home;
      await Bun.sleep(50);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("Kiro, persistent: a usage-limit error on a held call's run becomes a usage limit OMP can fall back on", async () => {
    await runPersistentKiro({ prompts: [{ actions: [
      { call: { name: "read", arguments: {} } },
      { error: { code: -32000, message: "You've reached your monthly usage limit. Please return next month to continue building.",
        data: { errorType: "UsageLimitReachedError", retryErrorType: "CLIENT_ERROR" } } },
    ] }] }, async ({ send, log }) => {
      const { Flag, is } = await import("@oh-my-pi/pi-ai/error");
      const history: unknown[] = [{ role: "user", content: "read", timestamp: 1 }];
      const held = await send(history);
      expect(held.stopReason).toBe("toolUse");
      const call = held.content.find(part => part.type === "toolCall") as { id: string; name: string };
      history.push(held, { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "x" }], isError: false, timestamp: 2 });
      const reply = await send(history);
      expect(reply.stopReason).toBe("error");
      expect(reply.errorMessage).toStartWith("Kiro usage limit reached (monthly limit).");
      expect(reply.errorStatus).toBe(429);
      expect(is(reply.errorId!, Flag.UsageLimit)).toBe(true);
      expect(log()).toContain('"event":"limit-verdict","verdict":"usage-limit","agent":"kiro","period":"monthly"');
    });
  });

  test("Kiro, persistent: input during a held call, with inputHandover false, shows the reseed notice", async () => {
    await runPersistentKiro({ prompts: [
      { actions: [{ sessionInfo: { percent: 42 } }, { call: { name: "read", arguments: {} } }] },
      { actions: [{ text: "replayed" }] },
    ] }, async ({ send, notices, log }) => {
      const history: unknown[] = [{ role: "user", content: "read", timestamp: 1 }];
      const held = await send(history);
      const call = held.content.find(part => part.type === "toolCall") as { id: string; name: string };
      history.push(held, { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "x" }], isError: false, timestamp: 2 },
        { role: "user", content: "and this", timestamp: 3 });
      const reply = await send(history);
      expect(reply.content).toEqual([expect.objectContaining({ type: "text", text: "replayed" })]);
      expect(notices).toEqual([[__testing.restartNotice("input-during-hold", 42), "info"]]);
      expect(log()).toContain('"event":"notice"');
    }, { inputHandover: false });
  });

  test("Kiro, persistent: a context breakdown stores no window and shows no notice", async () => {
    const turn = (text: string) => ({ actions: [{ text }, { sessionInfo: { percent: 2, tokens: 20_000 } }] });
    await runPersistentKiro({ prompts: [turn("one")] }, async ({ dir, send, notices }) => {
      await send([{ role: "user", content: "a", timestamp: 1 }]);
      expect(existsSync(join(dir, "acp-provider", "kiro-context-learned.json"))).toBe(false);
      expect(notices).toEqual([]);
    });
  });

  test("the restart notice names the reason, with the context percentage when Kiro has sent one", () => {
    for (const reason of ["input-during-hold", "handover-timeout", "handover-refused", "input-with-siblings"] as const) {
      expect(__testing.restartNotice(reason, 41.6)).toBe("Kiro: new input arrived while a tool was running and the session had to restart, "
        + `replaying the whole conversation (context 42% full; reason: ${reason}). `
        + "For messages you type, a follow-up (Ctrl+Q) waits until Kiro finishes and avoids this.");
      expect(__testing.restartNotice(reason, undefined)).toBe("Kiro: new input arrived while a tool was running and the session had to restart, "
        + `replaying the whole conversation (reason: ${reason}). `
        + "For messages you type, a follow-up (Ctrl+Q) waits until Kiro finishes and avoids this.");
    }
  });

  test("the restart notice is shown for Kiro's input restarts only", () => {
    const kiro = { capabilities: { kiroAgentMode: true, persistentSession: true } };
    const claude = { capabilities: { limitRecognition: true, persistentSession: true } };
    for (const reason of ["input-during-hold", "handover-timeout", "handover-refused", "input-with-siblings"] as const) {
      expect(__testing.restartNoticeFor(kiro, reason, 10)).toBe(__testing.restartNotice(reason, 10));
      expect(__testing.restartNoticeFor(claude, reason, 10)).toBeUndefined();
    }
    for (const reason of ["no-session", "process-died", "history-diverged", "result-too-large", "agent-compacted"] as const) {
      expect(__testing.restartNoticeFor(kiro, reason, 10)).toBeUndefined();
    }
  });

  test("auto-approves ACP permission requests for one operation only", () => {
    const options = [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" as const },
      { optionId: "allow-always", name: "Allow always", kind: "allow_always" as const },
      { optionId: "reject-once", name: "Reject once", kind: "reject_once" as const },
    ];
    expect(__testing.allowPermissionRequest(options)).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
    expect(__testing.allowPermissionRequest([options[1]!, options[2]!])).toEqual({ outcome: { outcome: "cancelled" } });
  });

  test("discovers ACP models, selects the requested one, and streams its answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    const previousCodeBuddyConfigDir = process.env.CODEBUDDY_CONFIG_DIR;
    const previousXdgCacheHome = process.env.XDG_CACHE_HOME;
    const previousXdgConfigHome = process.env.XDG_CONFIG_HOME;
    const previousOpenCodeConfig = process.env.OPENCODE_CONFIG;
    const previousOpenCodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
    const previousOpenCodeConfigContent = process.env.OPENCODE_CONFIG_CONTENT;
    const acpServer = `
      const readline = require("node:readline");
      process.stderr.write("diagnostic".repeat(100000));
      const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
      let selected = "m1";
      let promptRequest;
      let permissionRequestId;
      readline.createInterface({ input: process.stdin }).on("line", line => {
        const request = JSON.parse(line);
        if (!("id" in request)) return;
        if (!("method" in request)) {
          if (request.id !== permissionRequestId) return;
          const allowed = request.result?.outcome?.optionId === "allow-once";
          const history = JSON.stringify(promptRequest.params.prompt).includes("prior answer") ? "replayed" : "missing";
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "test-session", update: {
            sessionUpdate: "tool_call_update", toolCallId: "mock-tool", title: "Mock read", status: allowed ? "completed" : "failed"
          } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "test-session", update: {
            sessionUpdate: "agent_message_chunk", content: { type: "text",
              text: (selected === "m2" ? "selected model" : "default model") + "; permission " + (allowed ? "granted" : "denied") + "; history " + history }
          } } });
          send({ jsonrpc: "2.0", id: promptRequest.id, result: { stopReason: "end_turn" } });
          return;
        }
        if (request.method === "session/prompt") {
          promptRequest = request;
          permissionRequestId = "permission-" + request.id;
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "test-session", update: {
            sessionUpdate: "usage_update", used: 321, size: 32768, cost: { amount: 0.012, currency: "USD" }
          } } });
          send({ jsonrpc: "2.0", id: permissionRequestId, method: "session/request_permission", params: {
            sessionId: "test-session",
            toolCall: { toolCallId: "mock-tool", kind: "read", title: "Mock read", status: "pending" },
            options: [
              { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject-once", name: "Reject once", kind: "reject_once" }
            ]
          } });
          return;
        }
        let result = {};
        if (request.method === "initialize") result = { protocolVersion: 1 };
        else if (request.method === "session/new") result = {
          sessionId: "test-session",
          configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "m1",
            options: [{ name: "Model 1", value: "m1" }, { name: "Model 2", value: "m2" }] }]
        };
        else if (request.method === "session/set_config_option") {
          selected = request.params.value;
          result = { configOptions: [] };
        }
        send({ jsonrpc: "2.0", id: request.id, result });
      });
    `;
    const noisyAgent = 'process.stderr.write("diagnostic-line\\\\n".repeat(1000)); process.exit(1);';
    try {
      const localStorage = join(dir, "local_storage");
      mkdirSync(localStorage);
      writeFileSync(join(localStorage, "entry_runtime.info"), JSON.stringify([
        { ts: 1, data: { models: [
          { id: "m2", maxInputTokens: 960_000, maxOutputTokens: 64_000, credits: "x0.00 credits" },
        ] } },
      ]));
      const openCodeCacheDirectory = join(dir, "opencode");
      mkdirSync(openCodeCacheDirectory);
      writeFileSync(join(openCodeCacheDirectory, "models.json"), JSON.stringify({
        openai: { models: {
          m2: {
            limit: { context: 960_000, output: 64_000 },
            cost: { input: 0.2, output: 0.8, cache_read: 0.02 },
          },
        } },
      }));
      writeFileSync(join(dir, "acp-provider.json"), JSON.stringify({ agents: [
        { id: "mock", command: process.execPath, args: ["-e", acpServer], contextWindow: 4096, metadataProvider: "test-catalog" },
        { id: "broken", command: join(dir, "missing-agent"), contextWindow: 8192 },
        { id: "noisy", command: process.execPath, args: ["-e", noisyAgent], contextWindow: 4096 },
        { id: "codebuddy", command: process.execPath, args: ["-e", acpServer], contextWindow: 128000 },
        { id: "opencode", command: process.execPath, args: ["-e", acpServer], contextWindow: 128000, metadataProvider: "openai" },
      ] }));
      process.env.PI_CODING_AGENT_DIR = dir;
      process.env.CODEBUDDY_CONFIG_DIR = dir;
      process.env.XDG_CACHE_HOME = dir;
      process.env.XDG_CONFIG_HOME = join(dir, "config");
      process.env.OPENCODE_CONFIG = "";
      process.env.OPENCODE_CONFIG_DIR = join(dir, "extra-config");
      process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
        providers: { openai: { models: { m2: { limit: { context: 1_200_000, output: 96_000 } } } } },
      });
      const registrations = new Map<string, ProviderConfig>();
      const registerProvider = (name: string, config: ProviderConfig) => { registrations.set(name, config); };
      let startHandler: ((event: unknown, context: { models: ExtensionModelQuery }) => void) | undefined;
      const catalogModel = {
        contextWindow: 64000,
        maxTokens: 2048,
        cost: { input: 1.25, output: 2.5, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
      } as unknown as OmpModel;
      ompAcpProvider({
        registerProvider,
        on: (_event: string, handler: (event: unknown, context: { models: ExtensionModelQuery }) => void) => { startHandler = handler; },
      } as unknown as ExtensionAPI);
      startHandler?.({}, {
        models: {
          list: () => [],
          current: () => undefined,
          resolve: id => id === "test-catalog/m2" ? catalogModel : undefined,
          family: () => "test",
        },
      });
      const registered = registrations.get("acp-mock");
      const broken = registrations.get("acp-broken");
      const codebuddy = registrations.get("acp-codebuddy");
      expect(registered?.models?.[0]?.contextWindow).toBe(4096);
      expect(broken?.models?.[0]?.contextWindow).toBe(8192);
      const models = await registered?.fetchDynamicModels?.("unused");
      const model = models?.find(candidate => candidate.id === "mock/m2");
      expect(model).toMatchObject({ contextWindow: 64000, maxTokens: 2048, cost: { input: 1.25, output: 2.5 } });
      const codebuddyModels = await codebuddy?.fetchDynamicModels?.("unused");
      const codebuddyModel = codebuddyModels?.find(candidate => candidate.id === "codebuddy/m2");
      expect(codebuddyModel).toMatchObject({ contextWindow: 960_000, maxTokens: 64_000 });
      const opencode = registrations.get("acp-opencode");
      const opencodeModels = await opencode?.fetchDynamicModels?.("unused");
      const opencodeModel = opencodeModels?.find(candidate => candidate.id === "opencode/m2");
      expect(opencodeModel).toMatchObject({
        contextWindow: 1_200_000,
        maxTokens: 96_000,
        cost: { input: 0.2, output: 0.8, cacheRead: 0.02, cacheWrite: 0 },
      });
      if (!registered?.streamSimple || !model) {
        throw new Error("Configured ACP provider or discovered model was not registered");
      }
      const context = {
        systemPrompt: ["system rule"],
        messages: [{ role: "user", content: "first request" }],
      } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[1];
      const stream = registered.streamSimple(
        model as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[0],
        context,
        { cwd: dir },
      );
      const result = await stream.result();
      const resultText = textOf(result);
      expect(resultText).toContain("selected model");
      expect(resultText).toContain("permission granted");
      expect(resultText).toContain("✓ Mock read");
      expect(result.usage).toMatchObject({ contextTokens: 321, cost: { total: 0.012 } });
      const updatedModels = await registered.fetchDynamicModels?.("unused");
      expect(updatedModels?.find(candidate => candidate.id === "mock/m2")?.contextWindow).toBe(32768);

      const continued = {
        systemPrompt: ["system rule"],
        messages: [
          { role: "user", content: "first request" },
          { role: "assistant", content: "prior answer" },
          { role: "user", content: "follow-up" },
        ],
      } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[1];
      const secondResult = await registered.streamSimple(
        model as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[0],
        continued,
        { cwd: dir },
      ).result();
      expect(textOf(secondResult)).toContain("history replayed");


      if (!broken?.streamSimple || !broken.models?.[0]) throw new Error("Second ACP provider was not registered");
      const failed = await broken.streamSimple(broken.models[0] as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[0], context, { cwd: dir }).result();
      expect(failed.stopReason).toBe("error");
      expect(failed.errorMessage).toContain("missing-agent");
      const noisy = registrations.get("acp-noisy");
      if (!noisy?.streamSimple || !noisy.models?.[0]) throw new Error("Noisy ACP provider was not registered");
      const noisyResult = await noisy.streamSimple(noisy.models[0] as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[0], context, { cwd: dir }).result();
      expect(noisyResult.stopReason).toBe("error");
      expect(noisyResult.errorMessage?.length).toBeLessThan(600);
      expect(noisyResult.errorMessage).toContain("diagnostic-line");
      expect(noisyResult.errorMessage).toContain("ACP stderr (last 5 lines, up to 400 chars)");
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      if (previousCodeBuddyConfigDir === undefined) delete process.env.CODEBUDDY_CONFIG_DIR;
      else process.env.CODEBUDDY_CONFIG_DIR = previousCodeBuddyConfigDir;
      if (previousXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = previousXdgCacheHome;
      if (previousXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdgConfigHome;
      if (previousOpenCodeConfig === undefined) delete process.env.OPENCODE_CONFIG;
      else process.env.OPENCODE_CONFIG = previousOpenCodeConfig;
      if (previousOpenCodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
      else process.env.OPENCODE_CONFIG_DIR = previousOpenCodeConfigDir;
      if (previousOpenCodeConfigContent === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
      else process.env.OPENCODE_CONFIG_CONTENT = previousOpenCodeConfigContent;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("gives preset capabilities to the preset and to an agents[] entry with its id only", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const path = join(dir, "config.json");
    try {
      writeFileSync(path, JSON.stringify({ auto: { claude: true, codex: true } }));
      const auto = __testing.readAgents(path);
      expect(auto.find(agent => agent.id === "claude")?.capabilities).toEqual({ limitRecognition: true, persistentSession: true, tokenUsage: true, bareModelImageInput: true });
      expect(auto.find(agent => agent.id === "codex")?.capabilities).toBeUndefined();
      writeFileSync(path, JSON.stringify({ agents: [
        { id: "claude", command: "custom-claude-acp" },
        { id: "other", command: "agent" },
        { id: "constructor", command: "agent" },
      ] }));
      const configured = __testing.readAgents(path);
      expect(configured.map(agent => agent.capabilities)).toEqual([{ limitRecognition: true, persistentSession: true, tokenUsage: true, bareModelImageInput: true }, undefined, undefined]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("reports token counts and computes cost from them for agents with tokenUsage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    const acpServer = `
      const readline = require("node:readline");
      const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
      const update = value => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "usage-session", update: value } });
      readline.createInterface({ input: process.stdin }).on("line", line => {
        const request = JSON.parse(line);
        if (!("id" in request) || !("method" in request)) return;
        let result = {};
        if (request.method === "initialize") result = { protocolVersion: 1 };
        else if (request.method === "session/new") result = { sessionId: "usage-session" };
        else if (request.method === "session/prompt") {
          update({ sessionUpdate: "usage_update", used: 7000, size: 200000, cost: { amount: 9.99, currency: "USD" } });
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "counted" } });
          update({ sessionUpdate: "usage_update", used: 0, size: 200000, cost: { amount: 19.99, currency: "USD" } });
          result = { stopReason: "end_turn", usage: {
            inputTokens: 1000, outputTokens: 200, cachedReadTokens: 5000, cachedWriteTokens: 400, totalTokens: 6600,
          } };
        }
        send({ jsonrpc: "2.0", id: request.id, result });
      });
    `;
    try {
      writeFileSync(join(dir, "acp-provider.json"), JSON.stringify({ agents: [{
        id: "claude", command: process.execPath, args: ["-e", acpServer],
        modelOverrides: { claude: { cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } } },
      }] }));
      process.env.PI_CODING_AGENT_DIR = dir;
      const registrations = new Map<string, ProviderConfig>();
      ompAcpProvider({
        registerProvider: (name: string, config: ProviderConfig) => { registrations.set(name, config); },
        on: () => {},
      } as unknown as ExtensionAPI);
      const claude = registrations.get("acp-claude");
      const model = claude?.models?.[0];
      if (!claude?.streamSimple || !model) throw new Error("Claude ACP provider was not registered");
      const result = await claude.streamSimple(
        model as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[0],
        { messages: [{ role: "user", content: "count" }] } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[1],
        { cwd: dir },
      ).result();
      expect(textOf(result)).toBe("counted");
      expect(result.usage).toMatchObject({
        input: 1000, output: 200, cacheRead: 5000, cacheWrite: 400, totalTokens: 6600, contextTokens: 7000,
      });
      expect(result.usage.cost.input).toBeCloseTo(0.003, 10);
      expect(result.usage.cost.output).toBeCloseTo(0.003, 10);
      expect(result.usage.cost.cacheRead).toBeCloseTo(0.0015, 10);
      expect(result.usage.cost.cacheWrite).toBeCloseTo(0.0015, 10);
      expect(result.usage.cost.total).toBeCloseTo(0.009, 10);
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reads weeklyStopThresholdMs for agents with limit recognition only", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const path = join(dir, "config.json");
    try {
      writeFileSync(path, JSON.stringify({ auto: { claude: true } }));
      expect(__testing.readAgents(path)[0]?.weeklyStopThresholdMs).toBe(43_200_000);
      writeFileSync(path, JSON.stringify({ auto: { claude: true }, agents: [{ id: "claude", weeklyStopThresholdMs: 3_600_000 }] }));
      expect(__testing.readAgents(path)[0]?.weeklyStopThresholdMs).toBe(3_600_000);
      writeFileSync(path, JSON.stringify({ agents: [{ id: "claude", command: "custom", weeklyStopThresholdMs: 0 }] }));
      expect(__testing.readAgents(path)[0]?.weeklyStopThresholdMs).toBe(0);
      writeFileSync(path, JSON.stringify({ agents: [{ id: "claude", command: "custom" }] }));
      expect(__testing.readAgents(path)[0]?.weeklyStopThresholdMs).toBe(43_200_000);
      for (const bad of [-1, 1.5, "12h"]) {
        writeFileSync(path, JSON.stringify({ agents: [{ id: "claude", command: "custom", weeklyStopThresholdMs: bad }] }));
        expect(() => __testing.readAgents(path)).toThrow("weeklyStopThresholdMs must be a non-negative integer");
      }
      writeFileSync(path, JSON.stringify({ agents: [{ id: "kiro", command: "kiro-cli", weeklyStopThresholdMs: 0 }] }));
      expect(() => __testing.readAgents(path)).toThrow("weeklyStopThresholdMs is only supported for agents with usage-limit recognition");
      writeFileSync(path, JSON.stringify({ auto: { kiro: true } }));
      expect(__testing.readAgents(path)[0]?.weeklyStopThresholdMs).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("each agent reaches its own process when OMP keeps one stream function per API name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    const agentScript = (name: string) => `
      const readline = require("node:readline");
      const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
      readline.createInterface({ input: process.stdin }).on("line", line => {
        const request = JSON.parse(line);
        if (!("id" in request) || !("method" in request)) return;
        if (request.method === "initialize") return send({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } });
        if (request.method === "session/new") return send({ jsonrpc: "2.0", id: request.id, result: { sessionId: "s" } });
        if (request.method !== "session/prompt") return send({ jsonrpc: "2.0", id: request.id, result: {} });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "${name}" } } } });
        send({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } });
      });
    `;
    try {
      writeFileSync(join(dir, "acp-provider.json"), JSON.stringify({ agents: [
        { id: "first", command: process.execPath, args: ["-e", agentScript("first agent")] },
        { id: "second", command: process.execPath, args: ["-e", agentScript("second agent")] },
      ] }));
      process.env.PI_CODING_AGENT_DIR = dir;
      // OMP's registerCustomApi keeps one stream function per API name; the last one registered wins.
      const byApi = new Map<string, NonNullable<ProviderConfig["streamSimple"]>>();
      const registrations = new Map<string, ProviderConfig>();
      ompAcpProvider({
        registerProvider: (name: string, config: ProviderConfig) => {
          registrations.set(name, config);
          byApi.set(config.api!, config.streamSimple!);
        },
        on: () => {},
      } as unknown as ExtensionAPI);
      for (const [providerName, expected] of [["acp-first", "first agent"], ["acp-second", "second agent"]] as const) {
        const model = registrations.get(providerName)!.models![0]!;
        const reply = await byApi.get(model.api!)!(
          model as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[0],
          { messages: [{ role: "user", content: "hi" }] } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[1],
          { cwd: dir } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[2],
        ).result();
        expect(reply.content).toEqual([expect.objectContaining({ type: "text", text: expected })]);
      }
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reads persistentSession, holdLimitMs and idleTimeoutMs for claude and kiro only", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const path = join(dir, "config.json");
    try {
      writeFileSync(path, JSON.stringify({ auto: { claude: true } }));
      expect(__testing.readAgents(path)[0]).toMatchObject({ persistentSession: true, holdLimitMs: 3_300_000, idleTimeoutMs: 3_600_000 });
      writeFileSync(path, JSON.stringify({ agents: [{ id: "claude", command: "custom", persistentSession: true, holdLimitMs: 600_000, idleTimeoutMs: 900_000 }] }));
      expect(__testing.readAgents(path)[0]).toMatchObject({ persistentSession: true, holdLimitMs: 600_000, idleTimeoutMs: 900_000 });
      writeFileSync(path, JSON.stringify({ agents: [{ id: "claude", command: "custom", holdLimitMs: 59_999 }] }));
      expect(() => __testing.readAgents(path)).toThrow("holdLimitMs must be at least 60000");
      writeFileSync(path, JSON.stringify({ agents: [{ id: "claude", command: "custom", persistentSession: "yes" }] }));
      expect(() => __testing.readAgents(path)).toThrow("persistentSession must be a boolean");
      writeFileSync(path, JSON.stringify({ agents: [{ id: "claude", command: "custom", idleTimeoutMs: 0 }] }));
      expect(() => __testing.readAgents(path)).toThrow("idleTimeoutMs");
      writeFileSync(path, JSON.stringify({ agents: [{ id: "kiro", command: "kiro-cli", persistentSession: true, holdLimitMs: 600_000, idleTimeoutMs: 900_000 }] }));
      expect(__testing.readAgents(path)[0]).toMatchObject({ persistentSession: true, holdLimitMs: 600_000, idleTimeoutMs: 900_000 });
      writeFileSync(path, JSON.stringify({ auto: { kiro: true } }));
      expect(__testing.readAgents(path)[0]).toMatchObject({ persistentSession: true, holdLimitMs: 3_300_000, idleTimeoutMs: 3_600_000 });
      for (const key of ["persistentSession", "holdLimitMs", "idleTimeoutMs"]) {
        writeFileSync(path, JSON.stringify({ agents: [{ id: "codex", command: "codex-acp", [key]: key === "persistentSession" ? true : 600_000 }] }));
        expect(() => __testing.readAgents(path)).toThrow(`${key} is only supported for agents with persistent sessions (claude, kiro)`);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("reads inputHandover for kiro only, default true", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const path = join(dir, "config.json");
    const load = (config: unknown) => {
      writeFileSync(path, JSON.stringify(config));
      return __testing.readAgents(path);
    };
    try {
      expect(load({ auto: { kiro: true } })[0]?.inputHandover).toBe(true);
      expect(load({ agents: [{ id: "kiro" }] })[0]?.inputHandover).toBe(true);
      expect(load({ agents: [{ id: "kiro", inputHandover: false }] })[0]?.inputHandover).toBe(false);
      expect(load({ auto: { kiro: true }, agents: [{ id: "kiro", inputHandover: false }] })[0]?.inputHandover).toBe(false);
      expect(load({ auto: { claude: true } })[0]?.inputHandover).toBeUndefined();
      for (const entry of [{ id: "claude", inputHandover: true }, { id: "custom", command: "agent", inputHandover: false }]) {
        expect(() => load({ agents: [entry] }))
          .toThrow(`agents[0].inputHandover is only supported for agents with Kiro persistent sessions (kiro)`);
      }
      expect(() => load({ agents: [{ id: "kiro", inputHandover: "no" }] })).toThrow("agents[0].inputHandover must be a boolean");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an agents[] entry with a preset's id starts from the preset, with or without auto", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const path = join(dir, "config.json");
    const load = (config: unknown) => {
      writeFileSync(path, JSON.stringify(config));
      return __testing.readAgents(path);
    };
    try {
      // The README's example for choosing the Claude Code that runs, with no auto.
      const readme = load({ agents: [{ id: "claude", env: { CLAUDE_CODE_EXECUTABLE: "/home/you/.local/bin/claude" } }] });
      expect(readme).toHaveLength(1);
      expect(readme[0]).toMatchObject({
        id: "claude", name: "Claude Agent", command: "claude-agent-acp", args: [], metadataProvider: "anthropic",
        env: { CLAUDE_CODE_EXECUTABLE: "/home/you/.local/bin/claude" },
        persistentSession: true, holdLimitMs: 3_300_000, idleTimeoutMs: 3_600_000, weeklyStopThresholdMs: 43_200_000,
        unsetEnv: ["CLAUDE_CODE_EXECUTABLE"],
      });
      expect(load({ agents: [{ id: "claude", command: "x" }] })[0]).toMatchObject({
        command: "x", name: "Claude Agent", metadataProvider: "anthropic", persistentSession: true,
      });
      expect(load({ agents: [{ id: "kiro" }] })[0]).toMatchObject({
        command: "kiro-cli", args: ["acp", "--agent-engine=v3"], name: "Kiro CLI", persistentSession: true,
      });
      expect(load({ agents: [{ id: "claude", persistentSession: false }] })[0]).toMatchObject({
        command: "claude-agent-acp", persistentSession: false,
      });
      const entry = { id: "claude", env: { A: "1" }, holdLimitMs: 600_000 };
      expect(load({ agents: [entry] })).toEqual(load({ auto: { claude: true }, agents: [entry] }));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("rejects a kiro entry's KIRO_HOME that Kiro would ignore", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const path = join(dir, "config.json");
    const home = join(dir, "home");
    mkdirSync(home);
    const load = (env: Record<string, string>) => {
      writeFileSync(path, JSON.stringify({ agents: [{ id: "kiro", env: { HOME: home, ...env } }] }));
      return __testing.readAgents(path);
    };
    try {
      expect(() => load({ KIRO_HOME: "kiro-home" })).toThrow("agents[0].env.KIRO_HOME is not an absolute path; Kiro would ignore it");
      expect(() => load({ KIRO_HOME: dir })).toThrow("agents[0].env.KIRO_HOME is the home directory or contains it");
      expect(() => load({ KIRO_HOME: ` ${home} ` })).toThrow("is the home directory or contains it");
      expect(() => load({ KIRO_HOME: "/" })).toThrow("is a filesystem root");
      expect(load({ KIRO_HOME: join(home, "kiro") })[0]?.env.KIRO_HOME).toBe(join(home, "kiro"));
      expect(load({ KIRO_HOME: "   " })).toHaveLength(1);
      // Without the entry's HOME, the home is the plugin's own.
      writeFileSync(path, JSON.stringify({ agents: [{ id: "kiro", env: { KIRO_HOME: dir } }] }));
      expect(__testing.readAgents(path)).toHaveLength(1);
      // Only Kiro's entry is checked.
      writeFileSync(path, JSON.stringify({ agents: [{ id: "claude", env: { KIRO_HOME: "relative" } }] }));
      expect(__testing.readAgents(path)).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("uses the persistent path only for a main-session request with tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    const recordPath = join(dir, "record.jsonl");
    const scriptPath = join(dir, "script.json");
    writeFileSync(scriptPath, JSON.stringify({ record: recordPath, prompts: [
      { actions: [{ call: { name: "read", arguments: { path: "x" } }, echo: true }] },
      { actions: [{ text: "side answer" }] },
      { actions: [{ text: "no tools answer" }] },
    ] }));
    const fakeAgent = join(import.meta.dir, "fixtures", "fake-acp-agent.ts");
    const state = new Map();
    try {
      writeFileSync(join(dir, "acp-provider.json"), JSON.stringify({ agents: [
        { id: "claude", command: process.execPath, args: [fakeAgent, scriptPath], persistentSession: true },
      ] }));
      process.env.PI_CODING_AGENT_DIR = dir;
      const registrations = new Map<string, ProviderConfig>();
      ompAcpProvider({
        registerProvider: (name: string, config: ProviderConfig) => { registrations.set(name, config); },
        on: () => {},
      } as unknown as ExtensionAPI);
      const provider = registrations.get("acp-claude")!;
      const model = provider.models![0] as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[0];
      const tool = { name: "read", description: "Read", parameters: { type: "object", properties: {} } };
      const run = (messages: unknown[], options: Record<string, unknown>, tools: unknown[] = [tool]) => provider.streamSimple!(model,
        { systemPrompt: ["rules"], messages, tools } as unknown as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[1],
        { cwd: dir, sessionId: "main", providerSessionState: state, ...options } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[2],
      ).result();

      const history: unknown[] = [{ role: "user", content: "read x", timestamp: 1 }];
      const held = await run(history, {});
      expect(held.stopReason).toBe("toolUse");
      expect(state.size).toBe(1);
      const side = await run([{ role: "user", content: "side", timestamp: 2 }], { parentSessionId: "main" });
      expect(side.content).toEqual([expect.objectContaining({ type: "text", text: "side answer" })]);
      const noTools = await run([{ role: "user", content: "plain", timestamp: 3 }], { sessionId: "other" }, []);
      expect(noTools.content).toEqual([expect.objectContaining({ type: "text", text: "no tools answer" })]);
      expect(state.size).toBe(1);
      const call = held.content.find(part => part.type === "toolCall") as { id: string; name: string };
      history.push(held, { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "file x" }], isError: false, timestamp: 4 });
      const resumed = await run(history, {});
      expect(resumed.content).toEqual([expect.objectContaining({ type: "text", text: "result: file x" })]);
      const events = readFileSync(join(dir, "logs", "acp-provider", "main-claude.log"), "utf8").trimEnd().split("\n")
        .map(line => JSON.parse(line) as Record<string, unknown>);
      expect(events.some(entry => entry.event === "side-request" && entry.parentSessionId === "main")).toBe(true);
      for (const host of state.values()) host.close();
      expect(state.size).toBe(0);
    } finally {
      for (const host of state.values()) host.close();
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      await Bun.sleep(50);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("removes an inherited CLAUDE_CODE_EXECUTABLE for claude unless its env sets one", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const path = join(dir, "config.json");
    const inherited = { PATH: "/bin", CLAUDE_CODE_EXECUTABLE: "/inherited/claude" };
    try {
      writeFileSync(path, JSON.stringify({ auto: { claude: true, kiro: true } }));
      const [claude, kiro] = __testing.readAgents(path);
      expect(__testing.agentEnvironment(claude!, inherited)).toEqual({ PATH: "/bin" });
      expect(__testing.agentEnvironment(kiro!, inherited)).toEqual({ ...inherited, KIRO_HOME: join(__testing.agentDirectory(inherited), "acp-provider", "kiro-home") });
      writeFileSync(path, JSON.stringify({ agents: [{ id: "claude", command: "claude-agent-acp", env: { CLAUDE_CODE_EXECUTABLE: "/pinned/claude" } }] }));
      const [configured] = __testing.readAgents(path);
      expect(__testing.agentEnvironment(configured!, inherited)).toEqual({ PATH: "/bin", CLAUDE_CODE_EXECUTABLE: "/pinned/claude" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("reports Claude usage limits in OMP's form and logs every verdict", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    const metaPath = join(dir, "session-new-meta.json");
    const acpServer = `
      const readline = require("node:readline");
      const { writeFileSync } = require("node:fs");
      const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
      readline.createInterface({ input: process.stdin }).on("line", line => {
        const request = JSON.parse(line);
        if (!("id" in request) || !("method" in request)) return;
        if (request.method === "initialize") return send({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } });
        if (request.method === "session/new") {
          writeFileSync(${JSON.stringify(metaPath)}, JSON.stringify(request.params._meta ?? null));
          return send({ jsonrpc: "2.0", id: request.id, result: { sessionId: "limit-session" } });
        }
        if (request.method !== "session/prompt") return send({ jsonrpc: "2.0", id: request.id, result: {} });
        const prompt = JSON.stringify(request.params.prompt);
        const fail = message => send({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message } });
        if (prompt.includes("five-hour")) return fail("Internal error: You've hit your session limit · resets 11pm (UTC)");
        if (prompt.includes("far-weekly")) return fail("Internal error: You've hit your weekly limit · resets Jan 2, 3pm (UTC)");
        if (prompt.includes("reply")) {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "limit-session", update: {
            sessionUpdate: "agent_message_chunk", content: { type: "text", text: "You've hit your usage limit" } } } });
          return send({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } });
        }
        process.stderr.write("stderr detail\\n");
        fail("Internal error: API Error: 529 overloaded_error");
      });
    `;
    try {
      writeFileSync(join(dir, "acp-provider.json"), JSON.stringify({ agents: [
        { id: "claude", command: process.execPath, args: ["-e", acpServer] },
        { id: "other", command: process.execPath, args: ["-e", acpServer] },
      ] }));
      process.env.PI_CODING_AGENT_DIR = dir;
      const registrations = new Map<string, ProviderConfig>();
      const notices: [string, string | undefined][] = [];
      let startHandler: ((event: unknown, context: unknown) => void) | undefined;
      ompAcpProvider({
        registerProvider: (name: string, config: ProviderConfig) => { registrations.set(name, config); },
        on: (_event: string, handler: (event: unknown, context: unknown) => void) => { startHandler = handler; },
      } as unknown as ExtensionAPI);
      startHandler?.({}, { models: undefined, hasUI: true, ui: { notify: (text: string, type?: string) => { notices.push([text, type]); } } });
      const run = async (agentId: string, text: string) => {
        const provider = registrations.get(`acp-${agentId}`);
        const model = provider?.models?.[0];
        if (!provider?.streamSimple || !model) throw new Error(`${agentId} was not registered`);
        return provider.streamSimple(
          model as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[0],
          { messages: [{ role: "user", content: text }] } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[1],
          { cwd: dir, sessionId: "omp-session/1" } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[2],
        ).result();
      };

      const fiveHour = await run("claude", "five-hour");
      expect(fiveHour.stopReason).toBe("error");
      expect(fiveHour.errorStatus).toBe(429);
      expect(fiveHour.errorMessage).toMatch(/^Claude usage limit reached \(5-hour limit\), resets \d{4}-\d\d-\d\d 23:00 \S+\. retry-after-ms=\d+$/);
      expect(fiveHour.errorClassificationMessage).toMatch(/^Claude usage limit reached \(5-hour limit\)\. retry-after-ms=\d+$/);
      expect(fiveHour.errorId).toBeDefined();
      expect(JSON.parse(readFileSync(metaPath, "utf8"))).toEqual({ claudeCode: { options: { settings: { autoContinueAtUsageLimit: false } } } });

      const farWeekly = await run("claude", "far-weekly");
      expect(farWeekly.errorStatus).toBeUndefined();
      expect(farWeekly.errorMessage).toStartWith("Claude's weekly allowance is used up until 2027-01-02 ");
      expect(notices).toEqual([[farWeekly.errorMessage!, "error"]]);

      const reply = await run("claude", "reply");
      expect(reply.stopReason).toBe("error");
      expect(reply.errorMessage).toBe("Claude usage limit reached (limit).");
      expect(reply.errorStatus).toBe(429);

      const overloaded = await run("claude", "overloaded");
      expect(overloaded.errorStatus).toBeUndefined();
      expect(overloaded.errorMessage).toContain("API Error: 529");

      const otherAgent = await run("other", "five-hour");
      expect(otherAgent.errorStatus).toBeUndefined();
      expect(otherAgent.errorMessage).toContain("You've hit your session limit");
      expect(JSON.parse(readFileSync(metaPath, "utf8"))).toBeNull();

      const allEvents = readFileSync(join(dir, "logs", "acp-provider", "omp-session_1-claude.log"), "utf8").trimEnd().split("\n")
        .map(line => JSON.parse(line) as Record<string, unknown>);
      expect(allEvents.filter(entry => entry.event === "request")).toHaveLength(4);
      expect(allEvents.find(entry => entry.event === "request")).toMatchObject({ messages: 1, lastRole: "user", tools: 0, parentSessionId: null });
      const log = allEvents.filter(entry => entry.event === "limit-verdict");
      expect(log.map(entry => [entry.event, entry.verdict, entry.limitKind, entry.stopped, entry.source])).toEqual([
        ["limit-verdict", "usage-limit", "five-hour", false, "error"],
        ["limit-verdict", "usage-limit", "weekly", true, "error"],
        ["limit-verdict", "usage-limit", "unknown", false, "reply"],
        ["limit-verdict", "other", undefined, undefined, undefined],
      ]);
      expect(log[2]).toMatchObject({ resetMissing: true });
      expect(log[3]).toMatchObject({ errorTexts: ["API Error: 529 overloaded_error"] });
      expect(String(log[3]?.stderrTail)).toContain("stderr detail");
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects duplicate IDs and invalid context limits", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
    const path = join(dir, "config.json");
    try {
      writeFileSync(path, JSON.stringify({ agents: [
        { id: "same", command: "agent-a" }, { id: "same", command: "agent-b" },
      ] }));
      expect(() => __testing.readAgents(path)).toThrow("must be unique");
      writeFileSync(path, JSON.stringify({ agents: [{ id: "bad", command: "agent", contextWindow: 0 }] }));
      expect(() => __testing.readAgents(path)).toThrow("contextWindow must be a positive integer");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("builds one-shot prompts as the system block, then the conversation in the replay format", () => {
    const header = "<conversation-checkpoint>\nThe following labelled messages replay the earlier conversation, "
      + "including its images and tool results. They are history, not requests to repeat completed tool calls. ";
    const policy = `[OMP tool policy]\n${__testing.OMP_TOOL_POLICY}`;
    expect(__testing.oneShotPromptBlocks({ systemPrompt: "Use concise answers", messages: [{ role: "user", content: "hi" }] }, true))
      .toEqual([{ type: "text", text: `${policy}\n\n[System instructions]\nUse concise answers\n\n` }, { type: "text", text: "hi" }]);
    expect(__testing.oneShotPromptBlocks({ systemPrompt: "Use concise answers", messages: [{ role: "user", content: "hi" }] }, true, true))
      .toEqual([{ type: "text", text: "hi" }]);
    expect(__testing.oneShotPromptBlocks({ messages: [{ role: "user", content: "hi" }] })).toEqual([{ type: "text", text: "hi" }]);

    const messages = [
      { role: "user", content: [{ type: "text", text: "look" }, { type: "image", data: "abc", mimeType: "image/png" }], timestamp: 1 },
      { role: "assistant", content: [{ type: "thinking", thinking: "plan" }, { type: "toolCall", id: "t1", name: "read", arguments: { path: "a.png" } }], timestamp: 2 },
      { role: "toolResult", toolCallId: "t1", toolName: "read", isError: false,
        content: [{ type: "text", text: "read a.png" }, { type: "image", data: "def", mimeType: "image/jpeg" }, { type: "image" }], timestamp: 3 },
    ];
    expect(__testing.oneShotPromptBlocks({ messages })).toEqual([
      { type: "text", text: `${header}Continue from the last tool result.` },
      { type: "text", text: "<user>" },
      { type: "text", text: "look" },
      { type: "image", data: "abc", mimeType: "image/png" },
      { type: "text", text: "</user>" },
      { type: "text", text: "<assistant>" },
      { type: "text", text: "<thinking>plan</thinking>" },
      { type: "text", text: '<tool_call id="t1" name="read">{"path":"a.png"}</tool_call>' },
      { type: "text", text: "</assistant>" },
      { type: "text", text: '<tool_result id="t1" name="read" error=false>' },
      { type: "text", text: "read a.png" },
      { type: "image", data: "def", mimeType: "image/jpeg" },
      { type: "text", text: "[image attachment not forwarded to ACP]" },
      { type: "text", text: "</tool_result>" },
      { type: "text", text: "</conversation-checkpoint>" },
    ]);
  });

  test("sends images only to agents that report image prompts", () => {
    const blocks = [
      { type: "text" as const, text: "a" }, { type: "image" as const, data: "x", mimeType: "image/png" },
      { type: "image" as const, data: "y", mimeType: "image/png" },
    ];
    expect(__testing.gateImages(blocks, { promptCapabilities: { image: true } })).toEqual({ blocks, images: 2, forwarded: true });
    const placeholder = { type: "text" as const, text: "[image attachment not forwarded to ACP]" };
    for (const capabilities of [{ promptCapabilities: { image: false } }, { promptCapabilities: {} }, {}, undefined]) {
      expect(__testing.gateImages(blocks, capabilities)).toEqual({ blocks: [blocks[0], placeholder, placeholder], images: 2, forwarded: false });
    }
    expect(__testing.gateImages([blocks[0]!], undefined)).toEqual({ blocks: [blocks[0]], images: 0, forwarded: true });
  });
});
