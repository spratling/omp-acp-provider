import { appendFileSync, chmodSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

/** Session logs older than this are deleted when a new one opens. */
export const SESSION_LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type SessionLog = {
  /** The log file's path. */
  readonly path: string;
  /** Appends one event as a line of JSON. Never throws: a log that can't be written is skipped. */
  write(event: string, fields?: Record<string, unknown>): void;
};

/** Anything other than letters, digits, `-` and `_` becomes `_`. */
export function sanitizeLogName(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_") || "_";
}

export function sessionLogDirectory(agentDir: string): string {
  return join(agentDir, "logs", "acp-provider");
}

function pruneOldLogs(directory: string, keep: string, now: number): void {
  let names: string[];
  try { names = readdirSync(directory); } catch { return; }
  for (const name of names) {
    if (!name.endsWith(".log")) continue;
    const path = join(directory, name);
    if (path === keep) continue;
    try {
      if (now - statSync(path).mtimeMs > SESSION_LOG_MAX_AGE_MS) rmSync(path, { force: true });
    } catch { /* gone or unreadable: nothing to prune */ }
  }
}

/**
 * A log for one OMP session and agent, at `<agentDir>/logs/acp-provider/<session id>-<agent id>.log`.
 * Nothing touches the disk until the first `write`: that call creates the folder (mode 0700) and file
 * (mode 0600), and deletes session logs older than 7 days.
 */
export function openSessionLog(agentDir: string, sessionId: string, agentId: string,
  clock: () => number = Date.now): SessionLog {
  const directory = sessionLogDirectory(agentDir);
  const path = join(directory, `${sanitizeLogName(sessionId)}-${sanitizeLogName(agentId)}.log`);
  let opened = false;
  return {
    path,
    write(event, fields = {}) {
      try {
        const now = clock();
        const first = !opened;
        if (first) {
          mkdirSync(directory, { recursive: true, mode: 0o700 });
          chmodSync(directory, 0o700);
          pruneOldLogs(directory, path, now);
          opened = true;
        }
        appendFileSync(path, `${JSON.stringify({ time: new Date(now).toISOString(), event, ...fields })}\n`, { mode: 0o600 });
        if (first) chmodSync(path, 0o600);
      } catch { /* logging must never break a request */ }
    },
  };
}
