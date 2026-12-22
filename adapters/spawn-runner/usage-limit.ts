/**
 * Usage-limit failures (B2): recognises a FAILED run that the provider's
 * subscription usage limit stopped, from the CLI's own output only. The agent's
 * ordinary text and its tool output are never inspected, and nothing is
 * reported for a successful run.
 *
 * Only formats confirmed from a source are detected. Where a CLI's limit output
 * could not be confirmed, that CLI reports no failure (prefer a miss to an
 * invented format):
 *
 *  - claude: the `--output-format json` result envelope of the failed run:
 *    `is_error: true`, `error: "rate_limit"`, `api_error_status: 429` and the
 *    text "You've hit your session limit · resets 5:40pm (Europe/Madrid)".
 *    The phrases are in the installed Claude Code binary (2.1.355); the
 *    envelope and reset text are the operator's known case, not a capture.
 *  - codex: the `exec --json` JSONL stream: a `turn.failed` (or `error`) event
 *    whose error has `codex_error_info: "usage_limit_exceeded"`, or, when that
 *    field is absent, the text "You’ve hit your usage limit". The enum value and
 *    the text come from the installed codex binary and from its local rollout
 *    records. codex's `try again at …` time has no zone, so it gives null.
 *  - copilot: not detected here. See the comment on `runCopilot`.
 */
import type { UsageLimitFailure } from "./shared.ts";

const CLAUDE_LIMIT_TEXT = /^You['’]ve hit your (session|usage) limit\b/;
/** `resets 5:40pm (Europe/Madrid)`: a clock time followed by a zone in parentheses. */
const CLAUDE_RESETS = /\bresets (\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^()]+)\)/i;
const CODEX_LIMIT_TEXT = /^You['’]ve hit your usage limit\b/;

const DAY_MS = 24 * 60 * 60 * 1000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * Claude's failed run, from the stdout envelope. Every condition must hold, so
 * a transient 429 ("Server is temporarily limiting requests (not your usage
 * limit)"), an authentication error or an ordinary error is not reported.
 * `now` is injected so the reset time is deterministic in tests.
 */
export function claudeUsageLimit(stdout: string, now: Date): UsageLimitFailure | undefined {
	let envelope: Record<string, unknown> | undefined;
	try {
		envelope = asRecord(JSON.parse(stdout) as unknown);
	} catch {
		return undefined;
	}
	if (!envelope) return undefined;
	const text = typeof envelope.result === "string" ? envelope.result.trim() : "";
	const isLimit =
		envelope.is_error === true &&
		envelope.error === "rate_limit" &&
		envelope.api_error_status === 429 &&
		CLAUDE_LIMIT_TEXT.test(text);
	if (!isLimit) return undefined;
	return { kind: "usage_limit", resetsAt: claudeResetsAt(text, now) };
}

/**
 * The next instant the claude text names, as ISO 8601 UTC, or null. The time
 * needs an explicit IANA zone (or UTC) and must map to exactly one instant: a
 * wall time that does not exist (spring forward) or happens twice (fall back)
 * gives null, as does anything without a zone.
 */
export function claudeResetsAt(text: string, now: Date): string | null {
	const match = CLAUDE_RESETS.exec(text);
	if (!match) return null;
	const [, hourText, minuteText = "0", meridiem, zoneText] = match;
	const hour12 = Number(hourText);
	const minute = Number(minuteText);
	if (hour12 < 1 || hour12 > 12 || minute > 59) return null;
	const hour = (hour12 % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0);
	const zone = zoneText.trim();
	if (!isValidZone(zone)) return null;
	return nextInstant(hour, minute, zone, now.getTime());
}

/**
 * Codex's failed turn, from the JSONL stdout. `sessionId` is the `thread_id`
 * the CLI reported, kept on the failure so the caller can continue the chain.
 * A turn that completed is never a failure, whatever its text says.
 */
export function codexUsageLimit(stdout: string): { failure: UsageLimitFailure; sessionId?: string } | undefined {
	let sessionId: string | undefined;
	let completed = false;
	const turnErrors: Array<Record<string, unknown>> = []; // the terminal failures of turns
	const streamErrors: Array<Record<string, unknown>> = []; // stream errors, which a turn can survive (retries)
	for (const line of stdout.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let event: Record<string, unknown> | undefined;
		try {
			event = asRecord(JSON.parse(trimmed) as unknown);
		} catch {
			continue;
		}
		if (!event) continue;
		if (event.type === "thread.started" && typeof event.thread_id === "string") sessionId = event.thread_id;
		if (event.type === "turn.completed") completed = true;
		if (event.type === "turn.failed") turnErrors.push(asRecord(event.error) ?? { message: event.error });
		if (event.type === "error") streamErrors.push(event);
	}
	if (completed) return undefined;
	// The last terminal failure decides. A stream error decides only when no turn failure was reported.
	const terminal = turnErrors.length > 0 ? turnErrors[turnErrors.length - 1] : streamErrors[streamErrors.length - 1];
	if (!terminal || !isCodexUsageLimitError(terminal)) return undefined;
	// codex's `try again at <time>` carries neither a zone nor, in every case, a date: resetsAt stays null.
	return { failure: { kind: "usage_limit", resetsAt: null }, ...(sessionId ? { sessionId } : {}) };
}

function isCodexUsageLimitError(error: Record<string, unknown>): boolean {
	const info = error.codex_error_info;
	if (typeof info === "string") return info === "usage_limit_exceeded";
	return typeof error.message === "string" && CODEX_LIMIT_TEXT.test(error.message.trim());
}

// --- Time zones ---------------------------------------------------------------------------

function isValidZone(zone: string): boolean {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: zone });
		return true;
	} catch {
		return false;
	}
}

interface WallParts {
	y: number;
	mo: number;
	d: number;
	h: number;
	mi: number;
	s: number;
}

/** The wall-clock reading of `ms` in `zone`. */
function wallParts(ms: number, zone: string): WallParts {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: zone,
		hourCycle: "h23",
		year: "numeric",
		month: "numeric",
		day: "numeric",
		hour: "numeric",
		minute: "numeric",
		second: "numeric",
	}).formatToParts(new Date(ms));
	const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
	return { y: get("year"), mo: get("month"), d: get("day"), h: get("hour") % 24, mi: get("minute"), s: get("second") };
}

/** The UTC offset of `zone` at `ms`, in milliseconds (whole seconds). */
function offsetAt(ms: number, zone: string): number {
	const whole = Math.floor(ms / 1000) * 1000;
	const p = wallParts(whole, zone);
	return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - whole;
}

/**
 * Every instant at which the wall clock in `zone` reads exactly y-mo-d h:mi:00.
 * The offsets a day either side of that wall time cover both sides of a DST change.
 */
function instantsOf(y: number, mo: number, d: number, h: number, mi: number, zone: string): number[] {
	const wall = Date.UTC(y, mo - 1, d, h, mi, 0);
	const found = new Set<number>();
	for (const offset of new Set([offsetAt(wall - DAY_MS, zone), offsetAt(wall + DAY_MS, zone)])) {
		const candidate = wall - offset;
		const p = wallParts(candidate, zone);
		if (p.y === y && p.mo === mo && p.d === d && p.h === h && p.mi === mi && p.s === 0) found.add(candidate);
	}
	return [...found];
}

/** The first instant after `nowMs` at which the zone's clock reads hour:minute, today or tomorrow; null when that wall time is not unique. */
function nextInstant(hour: number, minute: number, zone: string, nowMs: number): string | null {
	const today = wallParts(nowMs, zone);
	for (let dayOffset = 0; dayOffset <= 1; dayOffset++) {
		const day = new Date(Date.UTC(today.y, today.mo - 1, today.d + dayOffset));
		const instants = instantsOf(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, minute, zone);
		if (instants.length !== 1) return null; // does not exist, or happens twice: ambiguous
		if (instants[0] > nowMs) return new Date(instants[0]).toISOString();
	}
	return null;
}
