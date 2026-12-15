import { createHash } from "node:crypto";
import type { Message, Tool as OmpTool, ToolResultMessage } from "@oh-my-pi/pi-ai";
import {
  ledgerEntries, planTurn, type InputMessage, type Ledger,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema/wire";

/**
 * What the persistent path's ACP session holds, and the rules for whether a request can continue
 * it. A thin adapter over `antigravity-cli`'s `planTurn` and `ledgerEntries`. Pure: no I/O.
 */

/** `closed`: no process or session. `dead`: the process stopped or died. `open`: a live ACP session. */
export type HostState = "closed" | "dead" | "open";

export type ReseedReason =
  | "no-session"
  | "process-died"
  | "run-failed"
  | "model-changed"
  | "system-changed"
  | "tools-changed"
  | "history-diverged"
  /** Input during a held call, with the handover off (`inputHandover: false`). */
  | "input-during-hold"
  /** Kiro didn't confirm the held call's result, and stop its first prompt, within the handover's limit. */
  | "handover-timeout"
  /** The agent refused the input sent during a held call's run, or Kiro's first prompt failed during the handover. */
  | "handover-refused"
  /** Input arrived while sibling calls of the held call were still queued (any profile). */
  | "input-with-siblings"
  /** Kiro compacted the session on its own, and OMP's history has since changed (after OMP compacted). */
  | "agent-compacted"
  /** A held call's result is over what the agent passes on whole. */
  | "result-too-large";

export type Plan =
  | { kind: "resume"; toolResult?: ToolResultMessage; input: InputMessage[] }
  | { kind: "reseed"; reason: ReseedReason };

export type HostLedger = {
  /** OMP's messages the ACP session holds; cleared after a failed run. */
  ledger?: Ledger;
  /** SHA-256 of the system prompt the agent profile sends at the head of each session. */
  systemKey?: string;
  /** SHA-256 of the tool list's names, descriptions and schemas, in OMP's order. */
  toolsKey?: string;
};

export function systemKeyOf(systemPrompt: string): string {
  return createHash("sha256").update(systemPrompt).digest("hex");
}

export function toolsKeyOf(tools: readonly OmpTool[]): string {
  const hash = createHash("sha256");
  for (const tool of tools) {
    hash.update(JSON.stringify([tool.name, tool.description, toolWireSchema(tool)]));
    hash.update("\n");
  }
  return hash.digest("hex");
}

/** Whether a request continues the ACP session, and if not, why it reseeds. */
export function planRequest(
  messages: readonly Message[],
  request: { model: string; systemKey: string; toolsKey: string },
  state: HostLedger,
  host: { state: HostState; callHeld: boolean; model: string | undefined; compacted?: boolean },
): Plan {
  if (host.state === "closed") return { kind: "reseed", reason: "no-session" };
  if (host.state === "dead") return { kind: "reseed", reason: "process-died" };
  if (!state.ledger) return { kind: "reseed", reason: "run-failed" };
  if (host.callHeld && request.model !== host.model) return { kind: "reseed", reason: "model-changed" };
  if (request.systemKey !== state.systemKey) return { kind: "reseed", reason: "system-changed" };
  if (request.toolsKey !== state.toolsKey) return { kind: "reseed", reason: "tools-changed" };
  const plan = planTurn(messages as Message[], state.ledger);
  if (plan.kind !== "resume") return { kind: "reseed", reason: host.compacted ? "agent-compacted" : "history-diverged" };
  return { kind: "resume", ...(plan.toolResult ? { toolResult: plan.toolResult } : {}), input: plan.input };
}

/** Records what the ACP session holds after a request: its messages plus the streamed reply. */
export function recordStep(state: HostLedger, messages: readonly Message[], assistant: Message, pendingCallId?: string): void {
  state.ledger = {
    entries: ledgerEntries([...messages, assistant]),
    ...(pendingCallId === undefined ? {} : { pendingToolCallId: pendingCallId }),
  };
}

/** Sets the keys of a fresh ACP session. */
export function recordReseed(state: HostLedger, systemKey: string, toolsKey: string): void {
  state.ledger = undefined;
  state.systemKey = systemKey;
  state.toolsKey = toolsKey;
}

/** Called on every failed run, abort, process death and hold expiry. */
export function clear(state: HostLedger): void {
  state.ledger = undefined;
}
