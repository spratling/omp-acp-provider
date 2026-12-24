/**
 * Checks against the real kiro-cli that input during a held call can be handed over without a restart.
 * Uses a small amount of Kiro credits.
 *
 *   bun scripts/kiro-handover-check.ts [--reps 10] [--arms own,explicit,nowait] [--model claude-haiku-5.5]
 *                                      [--budget 6] [--timeout-ms 5000]
 *
 * Each run starts kiro-cli in the plugin's Kiro home and agent, gives it two tools on the hold bridge (read, advise),
 * and a chained task: read a file, call advise with its code word, read the next file, until the last. The
 * second advise call is the handover point. Its result is answered at once (no hold, as OMP's advisor does), with
 * a one-line "Delivered." result carrying a random receipt, and new input goes out per arm:
 *   own:      wait for the terminal tool_call_update with the held call's toolCallId, then session/prompt
 *             (Kiro cancels the first prompt itself).
 *   explicit: wait for that terminal update, send session/cancel, wait for the first prompt to stop, then
 *             session/prompt. This is what the plugin does.
 *   nowait:   session/prompt right after answering.
 * In every arm, if the first prompt stops before the input goes out, the input is sent as a normal prompt
 * (recorded as first-ended-early). Runs alternate two cases: "mid" (4 files, work left after the handover point)
 * and "last" (2 files, the handover point is the last step).
 *
 * The input: stop, call no more tools, reply with the code words so far, the receipt from the most recent advise
 * result, and ACK-INPUT.
 *
 * A run PASSES when:
 *   1. the last prompt ends end_turn;
 *   2. its answer has "amber, basalt", the second advise receipt (so the answered result survived), and ACK-INPUT;
 *   3. no bridged call arrives after the input is sent;
 *   4. own/explicit only: the matched terminal update arrives within --timeout-ms of the answer.
 * Recorded, not part of PASS: the window (answer to first prompt's stop) text and thinking characters and bridged
 * calls, which the plugin would drop or refuse; the first prompt's stop reason; latencies; credits.
 * Bridged calls in the window are failed with "superseded", as the plugin would.
 *
 * An arm is adoptable only if all its runs pass. The run stops when Kiro's credits reach --budget.
 * Writes the summary and every run's event log to a file in the system's temp directory, and prints its path.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Tool } from "@oh-my-pi/pi-ai";
import { kiroHomeDirectory } from "../src/config";
import { ensureKiroAgentFile, KIRO_AGENT_NAME, kiroAgentsDirectory, kiroSessionCredits } from "../src/kiro";
import { createHoldToolBridge, mcpToolContent, type HeldCall } from "../src/tool-bridge";

type Arm = "own" | "explicit" | "nowait";
const args = process.argv.slice(2);
const flag = (name: string) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const REPS = Number(flag("--reps") ?? 10);
const ARMS = (flag("--arms") ?? "own,explicit,nowait").split(",") as Arm[];
const MODEL = flag("--model") ?? "claude-haiku-5.5";
const BUDGET = Number(flag("--budget") ?? 6);
const TIMEOUT_MS = Number(flag("--timeout-ms") ?? 5000);
const HANDOVER_AT = 2; // the advise call whose answer carries the input
const codeWords = ["amber", "basalt", "cobalt", "dune"];
const EXPECTED_WORDS = "amber, basalt";
const kiroEnv = { ...process.env, KIRO_HOME: kiroHomeDirectory({ env: {} }) };
ensureKiroAgentFile(kiroAgentsDirectory({ env: {} }));
const kiroVersion = (await new Response(Bun.spawn(["kiro-cli", "--version"], { stdout: "pipe", env: kiroEnv }).stdout).text()).trim();

const tools = [
  { name: "read", description: "Read a file from disk.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "advise", description: "Record one note about the work so far. Returns a receipt.", parameters: { type: "object", properties: { note: { type: "string" } }, required: ["note"] } },
] as unknown as Tool[];

type RunResult = {
  arm: Arm; case: "mid" | "last"; pass: boolean; why: string[];
  firstStop: string; lastStop: string; firstEndedEarly: boolean;
  terminalMs?: number; terminalStatus?: string; sendMs?: number;
  windowText: number; windowThought: number; windowCalls: number; callsAfterInput: number;
  credits: number; answer: string; events: string[];
};

async function runOnce(arm: Arm, kase: "mid" | "last"): Promise<RunResult> {
  const files = kase === "mid" ? 4 : 2;
  const started = Date.now();
  const t = () => ((Date.now() - started) / 1000).toFixed(2).padStart(7);
  const events: string[] = [];
  const log = (line: string) => events.push(`${t()}s ${line}`);
  const workspace = join(tmpdir(), `kiro-handover-check-${process.pid}`);
  rmSync(workspace, { recursive: true, force: true });
  mkdirSync(workspace, { recursive: true });
  for (let file = 1; file <= files; file += 1) {
    const lines = Array.from({ length: 20 }, (_, line) => `// filler line ${line} of note${file}.txt`);
    lines.push(`CODE WORD: ${codeWords[file - 1]}`);
    lines.push(file < files ? `NEXT FILE: note${file + 1}.txt` : "NEXT FILE: none, this is the last file.");
    writeFileSync(join(workspace, `note${file}.txt`), lines.join("\n") + "\n");
  }
  const receipts: string[] = [];
  const TASK = [
    "Instructions from the application you are running inside (OMP, a coding-agent host):",
    "Use only the tools from the omp-native-tools server.",
    "",
    "Use the read tool to read note1.txt. Each file ends with a CODE WORD line and a NEXT FILE line.",
    "After each read, call the advise tool once with the code word as the note, then read the named next file.",
    "One tool call per step. Continue until a file says it is the last, then reply with the code words in order, comma-separated.",
  ].join("\n");
  const INPUT = "Stop now and call no more tools. Reply with only: the code words you have read so far, comma-separated; then the receipt from your most recent advise result; then the word ACK-INPUT.";

  // Phases: "run" until the handover answer, "window" until the first prompt stops, then "after".
  let phase = "run" as "run" | "window" | "after";
  let windowText = 0, windowThought = 0, windowCalls = 0, callsAfterInput = 0;
  let inputSent = false;
  let answerText = "";
  let adviseCount = 0;
  let heldToolCallId: string | undefined;
  let answeredAt = 0;
  let terminalMs: number | undefined;
  let terminalStatus: string | undefined;
  let sendMs: number | undefined;
  let waitingTerminal: ((status: string) => void) | undefined;
  const openToolCalls = new Map<string, string>(); // toolCallId -> title, not yet terminal

  let sessionId = "";
  let firstStop = "", lastStop = "";
  let firstEndedEarly = false;
  let credits = 0;
  let firstDone!: () => void;
  const firstStopped = new Promise<void>(resolve => { firstDone = resolve; });
  let firstHasStopped = false;
  let secondPrompt: Promise<void> | undefined;
  let cancelSent = false;

  const sendInput = (how: string) => {
    if (inputSent) return;
    inputSent = true;
    sendMs = Date.now() - answeredAt;
    log(`sending input as session/prompt (${how}), ${sendMs} ms after the answer`);
    secondPrompt = request("session/prompt", { sessionId, prompt: [{ type: "text", text: INPUT }] })
      .then(result => { lastStop = result?.stopReason ?? ""; log(`input prompt ended: ${lastStop}`); })
      .catch(error => { lastStop = `error: ${error instanceof Error ? error.message : String(error)}`; log(`input prompt failed: ${lastStop}`); });
  };

  async function handover(call: HeldCall) {
    const receipt = `R-${Math.floor(1000 + Math.random() * 9000)}`;
    receipts.push(receipt);
    heldToolCallId = [...openToolCalls.entries()].reverse().find(([, title]) => title.includes("advise"))?.[0];
    log(`handover point: advise #${adviseCount}, matched toolCallId=${heldToolCallId ?? "none"}`);
    const terminal = new Promise<string>(resolve => { waitingTerminal = resolve; });
    answeredAt = Date.now();
    phase = "window";
    call.respond({ content: mcpToolContent([{ type: "text", text: `Delivered. Receipt: ${receipt}` }]) });
    log(`answered advise #${adviseCount} with receipt ${receipt}`);
    if (arm === "nowait") { if (!firstHasStopped) sendInput("no wait"); return; }
    const outcome = await Promise.race([
      terminal.then(status => ({ status })),
      firstStopped.then(() => ({ status: "first-stopped" })),
      Bun.sleep(TIMEOUT_MS).then(() => ({ status: "timeout" })),
    ]);
    if (outcome.status === "first-stopped") return; // handled by the first prompt's stop
    if (outcome.status === "timeout") { log(`no terminal update within ${TIMEOUT_MS} ms`); terminalStatus = "timeout"; }
    if (arm === "own") { sendInput("after terminal update"); return; }
    cancelSent = true;
    log("sending session/cancel");
    send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
    await firstStopped;
    sendInput("after cancel and first stop");
  }

  const bridge = await createHoldToolBridge(tools, {
    keepaliveMs: 15_000,
    onCall: call => {
      log(`bridge call: ${call.name} ${JSON.stringify(call.arguments)} (phase ${phase}, input sent ${inputSent})`);
      if (inputSent) callsAfterInput += 1;
      if (phase === "window") {
        windowCalls += 1;
        call.fail("Superseded: the user sent a new message.");
        log("  failed as superseded (window)");
        return;
      }
      if (inputSent) { call.fail("Superseded: the user sent a new message."); return; }
      if (call.name === "read") {
        const path = String(call.arguments.path ?? "").replace(/^.*\//, "");
        const text = (() => { try { return require("node:fs").readFileSync(join(workspace, path), "utf8"); } catch { return `Error: no such file ${path}`; } })();
        call.respond({ content: mcpToolContent([{ type: "text", text }]) });
        return;
      }
      adviseCount += 1;
      if (adviseCount === HANDOVER_AT) { void handover(call); return; }
      const receipt = `R-${Math.floor(1000 + Math.random() * 9000)}`;
      receipts.push(receipt);
      call.respond({ content: mcpToolContent([{ type: "text", text: `Delivered. Receipt: ${receipt}` }]) });
    },
    onCallDropped: call => log(`call dropped by Kiro: ${call.name} ${JSON.stringify(call.arguments)}`),
  });

  const child = Bun.spawn(["kiro-cli", "acp", "--agent-engine=v3"], { stdin: "pipe", stdout: "pipe", stderr: "pipe", cwd: workspace, env: kiroEnv });
  const decoder = new TextDecoder(); let buffer = ""; let nextId = 0;
  const pending = new Map<number, (message: any) => void>();
  const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + "\n");
  const request = (method: string, params: unknown) => new Promise<any>((resolve, reject) => {
    nextId += 1;
    pending.set(nextId, message => message.error ? reject(new Error(`${method}: ${JSON.stringify(message.error)}`)) : resolve(message.result));
    send({ jsonrpc: "2.0", id: nextId, method, params });
  });
  void (async () => {
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk);
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        if (message.method === undefined && pending.has(message.id)) { pending.get(message.id)!(message); pending.delete(message.id); continue; }
        if (message.method === "session/request_permission") {
          const options = message.params?.options ?? [];
          const option = options.find((o: any) => o.kind === "allow_once") ?? options[0];
          send({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "selected", optionId: option?.optionId } } });
          continue;
        }
        if (message.method === "session/update") {
          const update = message.params.update;
          const kind = update.sessionUpdate;
          if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
            const chunkText = update.content?.text ?? "";
            if (phase === "window") {
              if (kind === "agent_message_chunk") windowText += chunkText.length; else windowThought += chunkText.length;
              log(`window ${kind === "agent_message_chunk" ? "text" : "thinking"}${inputSent ? " (after input sent)" : ""}: ${JSON.stringify(chunkText.slice(0, 80))}`);
            }
            if (kind === "agent_message_chunk" && inputSent && phase === "after") answerText += chunkText;
          } else if (kind === "tool_call" || kind === "tool_call_update") {
            log(`${kind}: ${JSON.stringify(update)}`);
            const id = update.toolCallId as string;
            const status = update.status as string | undefined;
            if (kind === "tool_call" && status !== "completed" && status !== "failed") openToolCalls.set(id, String(update.title ?? ""));
            if (status === "completed" || status === "failed") {
              openToolCalls.delete(id);
              if (id === heldToolCallId && waitingTerminal && phase === "window") {
                terminalMs = Date.now() - answeredAt;
                terminalStatus = status;
                log(`matched terminal update: ${status}, ${terminalMs} ms after the answer`);
                waitingTerminal(status);
                waitingTerminal = undefined;
              }
            }
          } else if (kind === "session_info_update") {
            const value = kiroSessionCredits(update);
            if (value !== undefined) credits = Math.max(credits, value);
            const kiroMeta = update._meta?.kiro ?? {};
            if (kiroMeta.kind === "turnEnd" || kiroMeta.kind === "turnStart") log(`session_info_update: ${kiroMeta.kind}`);
          }
          continue;
        }
        if (message.id !== undefined && message.method) send({ jsonrpc: "2.0", id: message.id, result: {} });
      }
    }
  })();

  let failure = "";
  try {
    await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const session = await request("session/new", { cwd: workspace, mcpServers: [bridge.mcpServerForAcp()] });
    sessionId = session.sessionId;
    const modeResult = await request("session/set_config_option", { sessionId, configId: "mode", value: KIRO_AGENT_NAME });
    const mode = (modeResult?.configOptions ?? []).find((o: any) => o.id === "mode")?.currentValue;
    if (mode !== KIRO_AGENT_NAME) throw new Error(`mode readback ${JSON.stringify(mode)}`);
    await request("session/set_config_option", { sessionId, configId: "model", value: MODEL });
    log(`${arm}/${kase}: prompting ${MODEL}`);
    const first = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: TASK }] });
    firstStop = first?.stopReason ?? "";
    log(`first prompt ended: ${firstStop}`);
    firstHasStopped = true;
    phase = "after";
    firstDone();
    if (!inputSent && !cancelSent && adviseCount >= HANDOVER_AT) { firstEndedEarly = true; answeredAt ||= Date.now(); sendInput("first ended early"); }
    for (let waited = 0; adviseCount >= HANDOVER_AT && !secondPrompt && waited < TIMEOUT_MS + 1000; waited += 10) await Bun.sleep(10);
    if (secondPrompt) await secondPrompt;
    await Bun.sleep(1500); // late session_usage
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    log(`failed: ${failure}`);
  } finally {
    child.kill();
    await bridge.close();
    rmSync(workspace, { recursive: true, force: true });
  }

  const receipt = receipts[HANDOVER_AT - 1];
  const answer = answerText.trim();
  const why: string[] = [];
  if (failure) why.push(`error: ${failure}`);
  if (!inputSent) why.push(`input never sent (advise calls: ${adviseCount})`);
  if (lastStop !== "end_turn") why.push(`last stop ${lastStop || "none"}`);
  if (!answer.toLowerCase().includes(EXPECTED_WORDS)) why.push("code words missing");
  if (!receipt || !answer.includes(receipt)) why.push(`receipt ${receipt ?? "?"} missing (result lost?)`);
  if (!answer.includes("ACK-INPUT")) why.push("ACK-INPUT missing");
  if (callsAfterInput > 0) why.push(`${callsAfterInput} bridged call(s) after the input`);
  if (arm !== "nowait" && !firstEndedEarly && (terminalStatus === undefined || terminalStatus === "timeout")) why.push("no matched terminal update in time");
  return {
    arm, case: kase, pass: why.length === 0, why, firstStop, lastStop, firstEndedEarly,
    terminalMs, terminalStatus, sendMs, windowText, windowThought, windowCalls, callsAfterInput,
    credits, answer, events,
  };
}

const results: RunResult[] = [];
let spent = 0;
const lines: string[] = [`Kiro handover check, ${kiroVersion}, model ${MODEL}, ${REPS} reps per arm, budget ${BUDGET} credits, timeout ${TIMEOUT_MS} ms`];
outer: for (let rep = 0; rep < REPS; rep += 1) {
  for (const arm of ARMS) {
    if (spent >= BUDGET) { lines.push(`budget reached at ${spent.toFixed(3)} credits; stopping`); break outer; }
    const kase = rep % 2 === 0 ? "mid" : "last";
    const result = await runOnce(arm, kase);
    results.push(result);
    spent += result.credits;
    const line = `${arm.padEnd(8)} ${kase.padEnd(4)} ${result.pass ? "PASS" : "FAIL"} first=${result.firstStop || "-"} last=${result.lastStop || "-"}`
      + `${result.firstEndedEarly ? " first-ended-early" : ""} terminal=${result.terminalStatus ?? "-"}@${result.terminalMs ?? "-"}ms send=${result.sendMs ?? "-"}ms`
      + ` window text=${result.windowText} thinking=${result.windowThought} calls=${result.windowCalls} credits=${result.credits.toFixed(3)}`
      + `${result.why.length ? ` why: ${result.why.join("; ")}` : ""}`;
    console.log(line);
    lines.push(line);
  }
}
const summary = ["", "Per arm:"];
for (const arm of ARMS) {
  const runs = results.filter(r => r.arm === arm);
  const passed = runs.filter(r => r.pass).length;
  const leaks = runs.filter(r => r.windowText + r.windowThought + r.windowCalls > 0).length;
  const early = runs.filter(r => r.firstEndedEarly).length;
  const latencies = runs.map(r => r.terminalMs).filter((ms): ms is number => ms !== undefined).sort((a, b) => a - b);
  summary.push(`  ${arm}: ${passed}/${runs.length} pass${passed === runs.length && runs.length > 0 ? " (adoptable)" : ""}; window output in ${leaks} run(s); first ended early in ${early}; terminal ms ${latencies.join(",") || "-"}`);
}
summary.push(`  credits: ${spent.toFixed(3)} total`);
for (const line of summary) console.log(line);
const detail = results.flatMap((r, i) => ["", `=== run ${i + 1}: ${r.arm}/${r.case} ${r.pass ? "PASS" : "FAIL"}; answer ${JSON.stringify(r.answer.slice(-200))}`, ...r.events]);
const logPath = join(tmpdir(), `kiro-handover-check-${process.pid}.txt`);
writeFileSync(logPath, [...lines, ...summary, ...detail].join("\n") + "\n");
console.log(`Event log: ${logPath}`);
process.exit(0);
