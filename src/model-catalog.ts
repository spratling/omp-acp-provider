import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import type { Model as OmpModel } from "@oh-my-pi/pi-ai";
import type { ExtensionModelQuery } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { apiFor, isRecord, type AgentConfig, type Model, type ModelMetadataOverride } from "./config";
import { withAcp } from "./agent-process";

export type CatalogModel = OmpModel;

export const MAX_CODEBUDDY_LOCAL_STORAGE_FILE_BYTES = 2 * 1024 * 1024;

export function optionalPositiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function codeBuddyLocalStorageDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.CODEBUDDY_CONFIG_DIR?.trim() || resolve(homedir(), ".codebuddy"), "local_storage");
}

export function readCodeBuddyRuntimeModels(directory = codeBuddyLocalStorageDirectory()): Map<string, ModelMetadataOverride> {
  const snapshots: Array<{
    timestamp: number;
    mtime: number;
    fileName: string;
    models: Map<string, ModelMetadataOverride>;
  }> = [];
  let fileNames: string[];
  try {
    fileNames = readdirSync(directory);
  } catch {
    return new Map();
  }

  for (const fileName of fileNames) {
    if (!fileName.startsWith("entry_") || !fileName.endsWith(".info")) continue;
    try {
      const path = resolve(directory, fileName);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > MAX_CODEBUDDY_LOCAL_STORAGE_FILE_BYTES) continue;
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      const records = Array.isArray(parsed) ? parsed : [parsed];
      for (const record of records) {
        if (!isRecord(record) || !isRecord(record.data) || !Array.isArray(record.data.models)) continue;
        const models = new Map<string, ModelMetadataOverride>();
        for (const rawModel of record.data.models) {
          if (!isRecord(rawModel) || typeof rawModel.id !== "string" || !rawModel.id.trim()) continue;
          const contextWindow = optionalPositiveInteger(rawModel.maxInputTokens)
            ?? optionalPositiveInteger(rawModel.maxAllowedSize);
          const maxTokens = optionalPositiveInteger(rawModel.maxOutputTokens);
          if (contextWindow === undefined && maxTokens === undefined) continue;
          models.set(rawModel.id.trim(), {
            ...(contextWindow === undefined ? {} : { contextWindow }),
            ...(maxTokens === undefined ? {} : { maxTokens }),
          });
        }
        const timestamp = typeof record.ts === "number" && Number.isFinite(record.ts) ? record.ts : stat.mtimeMs;
        snapshots.push({ timestamp, mtime: stat.mtimeMs, fileName, models });
      }
    } catch {
      // Runtime caches are optional and may be concurrently rewritten.
    }
  }

  snapshots.sort((a, b) => b.timestamp - a.timestamp || b.mtime - a.mtime || a.fileName.localeCompare(b.fileName));
  return snapshots[0]?.models ?? new Map();
}

export const MAX_OPENCODE_MODEL_CATALOG_FILE_BYTES = 16 * 1024 * 1024;

export const MAX_OPENCODE_CONFIG_FILE_BYTES = 2 * 1024 * 1024;

export function optionalNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function openCodeModelCatalogPath(env: NodeJS.ProcessEnv = process.env): string {
  const cacheHome = env.XDG_CACHE_HOME?.trim() || resolve(homedir(), ".cache");
  return resolve(cacheHome, "opencode", "models.json");
}

export function openCodeConfigPaths(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): string[] {
  const paths: string[] = [];
  const addDirectory = (directory: string) => {
    for (const name of ["opencode.json", "opencode.jsonc"]) paths.push(resolve(directory, name));
  };
  const configHome = env.XDG_CONFIG_HOME?.trim() || resolve(homedir(), ".config");
  addDirectory(resolve(configHome, "opencode"));
  if (env.OPENCODE_CONFIG?.trim()) paths.push(resolve(env.OPENCODE_CONFIG));

  const directories: string[] = [];
  let directory = resolve(cwd);
  for (;;) {
    directories.push(directory);
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  const ancestors = directories.reverse();
  for (const ancestor of ancestors) addDirectory(ancestor);
  for (const ancestor of ancestors) addDirectory(resolve(ancestor, ".opencode"));
  if (env.OPENCODE_CONFIG_DIR?.trim()) addDirectory(env.OPENCODE_CONFIG_DIR);

  if (process.platform === "darwin") addDirectory("/Library/Application Support/opencode");
  else if (process.platform === "win32") addDirectory(resolve(env.ProgramData || "C:\\ProgramData", "opencode"));
  else addDirectory("/etc/opencode");
  return [...new Set(paths)];
}

export function readOpenCodeJsonFile(path: string, maxBytes: number, jsonc = false): unknown {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > maxBytes) return undefined;
    const content = readFileSync(path, "utf8");
    return jsonc ? Bun.JSONC.parse(content) : JSON.parse(content);
  } catch {
    return undefined;
  }
}

export function openCodeCost(value: unknown): Partial<Model["cost"]> | undefined {
  if (!isRecord(value)) return undefined;
  const input = optionalNonNegativeNumber(value.input);
  const output = optionalNonNegativeNumber(value.output);
  const cacheRead = optionalNonNegativeNumber(value.cache_read);
  const cacheWrite = optionalNonNegativeNumber(value.cache_write);
  const cost = {
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
  };
  return Object.keys(cost).length === 0 ? undefined : cost;
}

export function mergeOpenCodeConfig(models: Map<string, ModelMetadataOverride>, config: unknown): void {
  if (!isRecord(config) || !isRecord(config.providers)) return;
  for (const [providerId, provider] of Object.entries(config.providers)) {
    if (!isRecord(provider) || !isRecord(provider.models)) continue;
    for (const [modelId, model] of Object.entries(provider.models)) {
      if (!isRecord(model)) continue;
      const configuredModelId = typeof model.modelID === "string" && model.modelID.trim() ? model.modelID.trim() : modelId;
      const modelKey = `${providerId}/${modelId}`;
      const inherited = models.get(`${providerId}/${configuredModelId}`) ?? models.get(modelKey);
      const metadata: ModelMetadataOverride = { ...(inherited ?? {}) };
      const limit = isRecord(model.limit) ? model.limit : undefined;
      const contextWindow = optionalPositiveInteger(limit?.context);
      const maxTokens = optionalPositiveInteger(limit?.output);
      if (contextWindow !== undefined) metadata.contextWindow = contextWindow;
      if (maxTokens !== undefined) metadata.maxTokens = maxTokens;
      if (Object.keys(metadata).length > 0) models.set(modelKey, metadata);
    }
  }
}

export function readOpenCodeRuntimeModels(
  cacheFile = openCodeModelCatalogPath(),
  configFiles = openCodeConfigPaths(),
  configContent = process.env.OPENCODE_CONFIG_CONTENT,
): Map<string, ModelMetadataOverride> {
  const models = new Map<string, ModelMetadataOverride>();
  const catalog = readOpenCodeJsonFile(cacheFile, MAX_OPENCODE_MODEL_CATALOG_FILE_BYTES);
  if (isRecord(catalog)) {
    for (const [providerId, provider] of Object.entries(catalog)) {
      if (!isRecord(provider) || !isRecord(provider.models)) continue;
      for (const [modelId, model] of Object.entries(provider.models)) {
        if (!isRecord(model)) continue;
        const limit = isRecord(model.limit) ? model.limit : undefined;
        const contextWindow = optionalPositiveInteger(limit?.context);
        const maxTokens = optionalPositiveInteger(limit?.output);
        const cost = openCodeCost(model.cost);
        if (contextWindow === undefined && maxTokens === undefined && !cost) continue;
        models.set(`${providerId}/${modelId}`, {
          ...(contextWindow === undefined ? {} : { contextWindow }),
          ...(maxTokens === undefined ? {} : { maxTokens }),
          ...(cost ? { cost } : {}),
        });
      }
    }
  }

  for (const configFile of configFiles) {
    mergeOpenCodeConfig(models, readOpenCodeJsonFile(configFile, MAX_OPENCODE_CONFIG_FILE_BYTES, true));
  }
  if (typeof configContent === "string" && Buffer.byteLength(configContent) <= MAX_OPENCODE_CONFIG_FILE_BYTES) {
    try {
      mergeOpenCodeConfig(models, Bun.JSONC.parse(configContent));
    } catch {
      // Inline config is optional and can be invalid.
    }
  }
  return models;
}

export function runtimeMetadataEnvironment(agent: AgentConfig): NodeJS.ProcessEnv {
  const names = [
    "CODEBUDDY_CONFIG_DIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "ProgramData",
  ];
  return Object.fromEntries(names.map(name => [name, agent.env[name] ?? process.env[name]])) as NodeJS.ProcessEnv;
}

export function readAgentRuntimeModelMetadata(agent: AgentConfig, cwd = process.cwd()): Map<string, ModelMetadataOverride> | undefined {
  const env = runtimeMetadataEnvironment(agent);
  if (agent.id === "codebuddy") return readCodeBuddyRuntimeModels(codeBuddyLocalStorageDirectory(env));
  if (agent.id === "opencode") {
    return readOpenCodeRuntimeModels(openCodeModelCatalogPath(env), openCodeConfigPaths(cwd, env), env.OPENCODE_CONFIG_CONTENT);
  }
  return undefined;
}

export function getRuntimeModelMetadata(
  agent: AgentConfig,
  modelId: string,
  runtimeModels?: ReadonlyMap<string, ModelMetadataOverride>,
  providerHint?: string,
): ModelMetadataOverride | undefined {
  if (!runtimeModels) return undefined;
  if (agent.id === "codebuddy") {
    const runtimeId = modelId.startsWith("codebuddy/") ? modelId.slice("codebuddy/".length) : modelId;
    return runtimeModels.get(runtimeId);
  }
  if (agent.id === "opencode") {
    const runtimeId = modelId.includes("/")
      ? modelId
      : providerHint?.trim()
        ? `${providerHint.trim()}/${modelId}`
        : agent.metadataProvider
          ? `${agent.metadataProvider}/${modelId}`
          : undefined;
    return runtimeId ? runtimeModels.get(runtimeId) : undefined;
  }
}

export function currentModelProvider(
  options: acp.SessionConfigOption[] | undefined,
  configuredProvider?: string,
): string | undefined {
  const providerOption = options?.find(option => option.type === "select" && option.id === "provider");
  const selectedProvider = providerOption?.type === "select" ? providerOption.currentValue : undefined;
  if (selectedProvider?.trim()) return selectedProvider;
  return configuredProvider?.trim() ? configuredProvider : undefined;
}

export function findCatalogModel(
  agent: AgentConfig,
  modelId: string,
  models?: ExtensionModelQuery,
  providerHint?: string,
): CatalogModel | undefined {
  if (!models) return undefined;
  const candidates = new Set<string>();
  if (agent.metadataProvider && !modelId.includes("/")) candidates.add(`${agent.metadataProvider}/${modelId}`);
  if (providerHint && !modelId.includes("/")) candidates.add(`${providerHint}/${modelId}`);
  candidates.add(modelId);
  for (const candidate of candidates) {
    const model = models.resolve(candidate);
    if (model) return model;
  }
}

export function agentModel(agent: AgentConfig, modelId = agent.id, modelName = agent.name, reasoning = false,
  catalogModel?: CatalogModel, observedContextWindow?: number, runtimeModelMetadata?: ModelMetadataOverride, acceptsImages = false): Model {
  const modelValue = modelId.startsWith(`${agent.id}/`) ? modelId.slice(agent.id.length + 1) : modelId;
  const override = agent.modelOverrides[modelValue] ?? agent.modelOverrides[modelId];
  return {
    id: modelId, name: modelName, api: apiFor(agent.id), provider: `acp-${agent.id}`, baseUrl: `acp://${agent.id}`,
    reasoning: reasoning || catalogModel?.reasoning === true,
    input: acceptsImages ? ["text", "image"] : ["text"],
    cost: {
      input: override?.cost?.input ?? runtimeModelMetadata?.cost?.input ?? catalogModel?.cost.input ?? 0,
      output: override?.cost?.output ?? runtimeModelMetadata?.cost?.output ?? catalogModel?.cost.output ?? 0,
      cacheRead: override?.cost?.cacheRead ?? runtimeModelMetadata?.cost?.cacheRead ?? catalogModel?.cost.cacheRead ?? 0,
      cacheWrite: override?.cost?.cacheWrite ?? runtimeModelMetadata?.cost?.cacheWrite ?? catalogModel?.cost.cacheWrite ?? 0,
    },
    contextWindow: override?.contextWindow ?? observedContextWindow ?? runtimeModelMetadata?.contextWindow ?? catalogModel?.contextWindow ?? agent.contextWindow,
    maxTokens: override?.maxTokens ?? runtimeModelMetadata?.maxTokens ?? catalogModel?.maxTokens ?? agent.maxTokens,
  };
}

/** How long discovery waits for a late model list. With a slow `session/new` (10 s seen), still within OMP's 15 s limit. */
export const MODEL_LIST_WAIT_MS = 5_000;

type SelectOption = Extract<acp.SessionConfigOption, { type: "select" }>;

export function findModelOption(options: readonly acp.SessionConfigOption[]): SelectOption | undefined {
  return options.find((option): option is SelectOption =>
    option.type === "select" && (option.category === "model" || option.id === "model"));
}

function modelChoices(option: SelectOption): acp.SessionConfigSelectOption[] {
  return option.options.flatMap(entry => "options" in entry ? entry.options : [entry]);
}

/**
 * The session's config options. For an agent with `lateModelOption`, waits for the update that carries its model list
 * if `session/new` came without it, and throws if none arrives: a result without the list would replace OMP's cached one.
 */
export async function sessionConfigOptions(
  agent: AgentConfig,
  session: Pick<acp.ActiveSession, "newSessionResponse" | "nextUpdate">,
  waitMs = MODEL_LIST_WAIT_MS,
): Promise<acp.SessionConfigOption[]> {
  const initial = session.newSessionResponse.configOptions ?? [];
  if (!agent.capabilities?.lateModelOption) return initial;
  const initialOption = findModelOption(initial);
  // Before its list loads, Kiro offers a model pinned in its settings as the only choice.
  if (initialOption && modelChoices(initialOption).length >= 2) return initial;

  const lateOptions = async () => {
    for (;;) {
      const event = await session.nextUpdate();
      if (event.kind !== "session_update" || event.update.sessionUpdate !== "config_option_update") continue;
      if (findModelOption(event.update.configOptions)) return event.update.configOptions;
    }
  };
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => timeout.reject(new Error(`${agent.name} sent no model list within ${waitMs / 1000} seconds`)), waitMs);
  try {
    return await Promise.race([lateOptions(), timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** The id of Kiro's model option, for selecting a model before `session/new` offers the option. */
const LATE_MODEL_OPTION_ID = "model";

/**
 * Selects `value` as the session's model; returns false for an agent without model choices. An agent with
 * `lateModelOption` takes the selection before its list has loaded, so it is sent even when `session/new` had no model
 * option. The response must then report the model: otherwise the agent would run its default one unnoticed.
 */
export async function selectModel(
  agent: AgentConfig,
  newSessionOptions: readonly acp.SessionConfigOption[] | null | undefined,
  value: string,
  setOption: (configId: string, value: string) => Promise<acp.SetSessionConfigOptionResponse>,
): Promise<boolean> {
  const option = findModelOption(newSessionOptions ?? []);
  if (!option && !agent.capabilities?.lateModelOption) return false;
  const response = await setOption(option?.id ?? LATE_MODEL_OPTION_ID, value);
  if (!option && findModelOption(response.configOptions ?? [])?.currentValue !== value) {
    throw new Error(`ACP provider: ${agent.name} did not switch to the model ${value}. The request was not sent.`);
  }
  return true;
}

export async function discover(agent: AgentConfig, cwd: string, modelQuery?: ExtensionModelQuery,
  observedContextWindows?: ReadonlyMap<string, number>): Promise<Model[]> {
  const runtimeModels = readAgentRuntimeModelMetadata(agent, cwd);
  let found: Model[] = [agentModel(agent, agent.id, agent.name, false, undefined, observedContextWindows?.get(agent.id),
    getRuntimeModelMetadata(agent, agent.id, runtimeModels))];
  await withAcp(agent, cwd, undefined, async (ctx, capabilities) => {
    // The agent's own report decides image input; a models.yml override in OMP can change one model afterwards.
    const acceptsImages = capabilities.promptCapabilities?.image === true;
    const session = await ctx.buildSession(cwd).start();
    try {
      const options = await sessionConfigOptions(agent, session);
      const providerHint = currentModelProvider(options, agent.id === "cline" ? agent.env.CLINE_PROVIDER : undefined);
      const modelOption = findModelOption(options);
      if (modelOption) {
        const choices = modelChoices(modelOption);
        const supportsReasoning = options.some(option => option.category === "thought_level");
        found = [
          agentModel(agent, agent.id, agent.name, supportsReasoning, undefined, observedContextWindows?.get(agent.id),
            getRuntimeModelMetadata(agent, agent.id, runtimeModels, providerHint), acceptsImages),
          ...choices.map(choice => {
            const catalogModel = findCatalogModel(agent, choice.value, modelQuery, providerHint);
            return agentModel(agent, `${agent.id}/${choice.value}`, `${choice.name} (${agent.name})`, supportsReasoning,
              catalogModel, observedContextWindows?.get(choice.value), getRuntimeModelMetadata(agent, choice.value, runtimeModels, providerHint),
              acceptsImages);
          }),
        ];
      } else {
        // No model choices: the bare agent model as before, with the agent's image input.
        found = [agentModel(agent, agent.id, agent.name, false, undefined, observedContextWindows?.get(agent.id),
          getRuntimeModelMetadata(agent, agent.id, runtimeModels), acceptsImages)];
      }
      session.dispose();
    } catch (error) { session.dispose(); throw error; }
  }, async () => ({ outcome: { outcome: "cancelled" } }));
  return found;
}
