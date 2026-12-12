import { classifyMessage } from "@oh-my-pi/pi-ai/error";

/**
 * Recognizes Claude Code's usage-limit failures and turns them into the error fields OMP reads.
 *
 * Pure: no logging and no I/O. The caller decides whether the agent supports limit recognition
 * and writes the session log.
 */

export type LimitKind = "five-hour" | "weekly" | "model" | "unknown";

export type LimitVerdict =
  | {
    kind: "usage-limit";
    limitKind: LimitKind;
    /** Epoch milliseconds of the reset; absent when the text names no time. */
    resetAt?: number;
    /** The line the author reads, without the retry hint. */
    displayText: string;
  }
  | { kind: "other" };

export type ClassifyOptions = {
  /** Epoch milliseconds to treat as now. Default: `Date.now()`. */
  now?: number;
  /** IANA time zone used for times without a zone and for display. Default: the system time zone. */
  timeZone?: string;
};

export type ApplyOptions = ClassifyOptions & {
  /** A weekly limit whose reset is further away than this stops the run instead. */
  weeklyStopThresholdMs: number;
};

export type AppliedVerdict = {
  /** What the message now says, without the retry hint: the text for a notice. */
  displayText: string;
  /** True for the stop form of a far weekly limit. */
  stopped: boolean;
};

type ErrorFields = {
  errorMessage?: string;
  errorClassificationMessage?: string;
  errorStatus?: number;
  errorId?: number;
  errorModelScoped?: boolean;
  api?: string;
  provider?: string;
  model?: string;
};

const KIND_LABEL: Record<LimitKind, string> = {
  "five-hour": "5-hour limit",
  weekly: "weekly limit",
  model: "model limit",
  unknown: "limit",
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * The reset-time grammar Claude Code uses: `3pm`, `3:30pm`, `Dec 14, 3pm` or `Dec 14, 2027, 3pm`,
 * optionally followed by ` (<IANA time zone>)`.
 */
const TIME = String.raw`(?:(?<month>jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? (?<day>\d{1,2})(?:, (?<year>\d{4}))?(?:,| at) ?)?(?<hour>\d{1,2})(?::(?<minute>\d{2}))? ?(?<meridiem>am|pm)(?: \((?<zone>[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*)\))?`;
const APOSTROPHE = "['’]";
const MODEL_FAMILIES = "Sonnet|Opus|Fable|Haiku";

type LimitPattern = {
  /** Where the text was seen. */
  source: string;
  /** Unanchored pattern source; must define the named group `time` around the reset time, if any. */
  pattern: string;
  kind: (groups: Record<string, string | undefined>) => LimitKind;
};

function kindFromLimitName(groups: Record<string, string | undefined>): LimitKind {
  if (groups.family) return "model";
  const name = groups.name?.toLowerCase();
  if (name === "session limit" || name === "5-hour limit") return "five-hour";
  if (name === "weekly limit") return "weekly";
  return "unknown";
}

const LIMIT_NAME = String.raw`(?<name>session limit|5-hour limit|weekly limit|usage limit|monthly spend limit|limit|(?<family>${MODEL_FAMILIES}) limit(?: for this week)?)`;

/**
 * One entry per known limit text. Claude Code 2.1.83's texts come from its bundled `cli.js`:
 * `You've hit your <limit> · resets <time>`. The native 2.1.345 builds its texts differently; its
 * binary contains "You've hit your session limit", ". It resets ", "You've reached your Fable limit
 * for this week" and "Usage limit reached". The 2.1.345 forms are written from these fragments and
 * are not yet confirmed by a captured limit. Captured live on 2026-12-11 (native 2.1.346 installed):
 * `You've hit your 5-hour limit · resets 7:30pm (America/New_York) · out of usage credits`.
 */
const LIMIT_PATTERNS: LimitPattern[] = [
  {
    source: "claude-code 2.1.83 (cli.js); claude-code 2.1.345 (binary strings); live capture 2026-12-11 (5-hour limit)",
    pattern: String.raw`You${APOSTROPHE}ve (?:hit|reached) your ${LIMIT_NAME}(?:(?: ·|\.)? (?:It )?resets (?<time>${TIME}))?(?: · out of (?:usage credits|extra usage))?`,
    kind: kindFromLimitName,
  },
  {
    source: "claude-code 2.1.83 (cli.js)",
    pattern: String.raw`You${APOSTROPHE}re out of extra usage(?:(?: ·|\.)? (?:It )?resets (?<time>${TIME}))?`,
    kind: () => "unknown",
  },
  {
    source: "claude-code 2.1.345 (seen interactively, not yet captured)",
    pattern: String.raw`^\s*Usage limit reached(?: · set to continue automatically at (?<time>${TIME}))?`,
    kind: () => "unknown",
  },
];

const ERROR_PATTERNS = LIMIT_PATTERNS.map(entry => ({ ...entry, regex: new RegExp(entry.pattern, "i") }));
const FINAL_TEXT_PATTERNS = LIMIT_PATTERNS.map(entry => ({ ...entry,
  regex: new RegExp(`^\\s*(?:${entry.pattern.replace(/^\^\\s\*/, "")})\\.?\\s*$`, "i") }));

function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function validTimeZone(zone: string | undefined): string | undefined {
  if (!zone) return undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

type WallClock = { year: number; month: number; day: number; hour: number; minute: number };

function wallClockIn(timeZone: string, epochMs: number): WallClock {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
  }).formatToParts(new Date(epochMs));
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(candidate => candidate.type === type)?.value);
  return { year: part("year"), month: part("month") - 1, day: part("day"), hour: part("hour"), minute: part("minute") };
}

function zoneOffsetMs(timeZone: string, epochMs: number): number {
  const wall = wallClockIn(timeZone, epochMs);
  const asUtc = Date.UTC(wall.year, wall.month, wall.day, wall.hour, wall.minute);
  return asUtc - Math.floor(epochMs / 60_000) * 60_000;
}

/** Epoch milliseconds of a wall-clock time in a time zone. Month is 0-based; day may overflow. */
function epochOf(timeZone: string, year: number, month: number, day: number, hour: number, minute: number): number {
  const guess = Date.UTC(year, month, day, hour, minute);
  const first = guess - zoneOffsetMs(timeZone, guess);
  return guess - zoneOffsetMs(timeZone, first);
}

function parseResetTime(groups: Record<string, string | undefined>, now: number, defaultZone: string): number | undefined {
  if (groups.hour === undefined || groups.meridiem === undefined) return undefined;
  const hour12 = Number(groups.hour);
  const minute = groups.minute === undefined ? 0 : Number(groups.minute);
  if (hour12 < 1 || hour12 > 12 || minute > 59) return undefined;
  const hour = (hour12 % 12) + (groups.meridiem.toLowerCase() === "pm" ? 12 : 0);
  const zone = validTimeZone(groups.zone) ?? defaultZone;
  const today = wallClockIn(zone, now);
  if (groups.month === undefined) {
    let resetAt = epochOf(zone, today.year, today.month, today.day, hour, minute);
    if (resetAt <= now) resetAt = epochOf(zone, today.year, today.month, today.day + 1, hour, minute);
    return resetAt;
  }
  const month = MONTHS.indexOf(groups.month.slice(0, 3).toLowerCase());
  const day = Number(groups.day);
  if (month < 0 || day < 1 || day > 31) return undefined;
  if (groups.year !== undefined) return epochOf(zone, Number(groups.year), month, day, hour, minute);
  const resetAt = epochOf(zone, today.year, month, day, hour, minute);
  // A date without a year that lies well in the past is next year's (a reset across New Year).
  return resetAt < now - 86_400_000 ? epochOf(zone, today.year + 1, month, day, hour, minute) : resetAt;
}

/** `YYYY-MM-DD HH:mm <zone>` in the given or system time zone, for example `2026-12-14 18:00 PST`. */
export function formatLocalTime(epochMs: number, timeZone = systemTimeZone()): string {
  const wall = wallClockIn(timeZone, epochMs);
  const zoneName = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "short" })
    .formatToParts(new Date(epochMs)).find(part => part.type === "timeZoneName")?.value ?? timeZone;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${wall.year}-${pad(wall.month + 1)}-${pad(wall.day)} ${pad(wall.hour)}:${pad(wall.minute)} ${zoneName}`;
}

function usageLimitLine(limitKind: LimitKind, resetAt: number | undefined, timeZone: string): string {
  const label = KIND_LABEL[limitKind];
  return resetAt === undefined
    ? `Claude usage limit reached (${label}).`
    : `Claude usage limit reached (${label}), resets ${formatLocalTime(resetAt, timeZone)}.`;
}

function match(texts: string[], patterns: typeof ERROR_PATTERNS, options: ClassifyOptions): LimitVerdict {
  const now = options.now ?? Date.now();
  const timeZone = validTimeZone(options.timeZone) ?? systemTimeZone();
  for (const text of texts) {
    for (const entry of patterns) {
      const found = entry.regex.exec(text);
      if (!found) continue;
      const groups = found.groups ?? {};
      const limitKind = entry.kind(groups);
      const resetAt = groups.time === undefined ? undefined : parseResetTime(groups, now, timeZone);
      return {
        kind: "usage-limit",
        limitKind,
        ...(resetAt === undefined ? {} : { resetAt }),
        displayText: usageLimitLine(limitKind, resetAt, timeZone),
      };
    }
  }
  return { kind: "other" };
}

/**
 * The texts an ACP error carries, in the order they are matched: the message without an
 * "Internal error:" prefix, `data.details` when it is a string, otherwise `data` as JSON.
 */
export function agentErrorTexts(error: unknown): string[] {
  if (typeof error === "string") return [error.replace(/^\s*Internal error:?\s*/i, "")];
  if (typeof error !== "object" || error === null) return [];
  const texts: string[] = [];
  const message = (error as { message?: unknown }).message;
  if (typeof message === "string") texts.push(message.replace(/^\s*Internal error:?\s*/i, ""));
  const data = (error as { data?: unknown }).data;
  const details = typeof data === "object" && data !== null ? (data as { details?: unknown }).details : undefined;
  if (typeof details === "string") texts.push(details);
  else if (data !== undefined) {
    try {
      const json = JSON.stringify(data);
      if (json !== undefined) texts.push(json);
    } catch { /* unserializable data carries no text */ }
  }
  return texts;
}

/** Classifies an agent's failure. Pass the original ACP error, not the plugin's wrapper. */
export function classifyAgentFailure(error: unknown, options: ClassifyOptions = {}): LimitVerdict {
  return match(agentErrorTexts(error), ERROR_PATTERNS, options);
}

/** Classifies the final text of a run that ended normally, for a limit reported as a reply. */
export function classifyFinalText(text: string, options: ClassifyOptions = {}): LimitVerdict {
  return match([text], FINAL_TEXT_PATTERNS, options);
}

/** `12 hours`, `1 day 6 hours`, `90 minutes` becomes `1 hour 30 minutes`. */
export function formatDuration(ms: number): string {
  const totalMinutes = Math.max(0, Math.round(ms / 60_000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  const unit = (count: number, name: string) => { if (count > 0) parts.push(`${count} ${name}${count === 1 ? "" : "s"}`); };
  unit(days, "day");
  unit(hours, "hour");
  unit(minutes, "minute");
  return parts.length > 0 ? parts.join(" ") : "0 minutes";
}

/**
 * Writes a usage-limit verdict into the message's error fields, as Stage 1 of the design describes,
 * then sets `errorId` with OMP's own `classifyMessage`. A verdict of `other` changes nothing.
 */
export function applyLimitVerdict(message: ErrorFields, verdict: LimitVerdict, options: ApplyOptions): AppliedVerdict | undefined {
  if (verdict.kind !== "usage-limit") return undefined;
  const now = options.now ?? Date.now();
  const timeZone = validTimeZone(options.timeZone) ?? systemTimeZone();
  const { limitKind, resetAt } = verdict;
  delete message.errorId;

  if (limitKind === "weekly" && resetAt !== undefined && resetAt - now > options.weeklyStopThresholdMs) {
    const displayText = `Claude's weekly allowance is used up until ${formatLocalTime(resetAt, timeZone)}. `
      + `Stopped instead of switching to the fallback, because the reset is more than `
      + `${formatDuration(options.weeklyStopThresholdMs)} away. Use /model to continue on another model.`;
    delete message.errorStatus;
    delete message.errorClassificationMessage;
    delete message.errorModelScoped;
    message.errorMessage = displayText;
    classifyMessage(message as Parameters<typeof classifyMessage>[0]);
    return { displayText, stopped: true };
  }

  const hint = resetAt === undefined ? "" : ` retry-after-ms=${Math.max(0, Math.ceil(resetAt - now))}`;
  const displayText = limitKind === "weekly" && resetAt !== undefined
    ? `Claude usage limit reached (WEEKLY limit), resets ${formatLocalTime(resetAt, timeZone)}. `
      + "With automatic fallback on, the fallback model is used until then."
    : usageLimitLine(limitKind, resetAt, timeZone);
  message.errorStatus = 429;
  message.errorClassificationMessage = `Claude usage limit reached (${KIND_LABEL[limitKind]}).${hint}`;
  message.errorMessage = `${displayText}${hint}`;
  if (limitKind === "model") message.errorModelScoped = true;
  else delete message.errorModelScoped;
  classifyMessage(message as Parameters<typeof classifyMessage>[0]);
  return { displayText, stopped: false };
}

/** A run that ended normally with a usage-limit text as its reply. */
export class LimitReplyError extends Error {
  constructor(readonly verdict: LimitVerdict, text: string) {
    super(text);
    this.name = "LimitReplyError";
  }
}

export const __testing = { LIMIT_PATTERNS, parseResetTime, epochOf };
