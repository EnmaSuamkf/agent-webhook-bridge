/**
 * Routes a verified webhook event to its configured consumers and records
 * delivery state in SQLite. `spawn:*` runs (every spawn adapter: claude,
 * free-code, cursor, copilot, codex) are serialized per working directory (PLAN.md
 * section 8 risk: "no pisar" two agent runs on the same repo) so two events
 * never spawn concurrent agent sessions on one workdir.
 *
 * Result callback: if the event body carries a `callbackUrl`, the run's
 * outcome is POSTed there when the spawn finishes, so async callers (e.g. an
 * AgentMesh hub) can close the loop without polling logs. Only loopback URLs
 * are accepted for now — anything else would let a caller use the broker as
 * a proxy to arbitrary hosts. The callback is best-effort: the log file and
 * SQLite remain the source of truth if it fails.
 *
 * Pre-start check (B1): if the event body carries a `preflightUrl` (loopback
 * only, like `callbackUrl`), the run asks it once it holds its workdir lock and
 * before the agent binary is executed: `{ "preflight": true, "jobId": … }`. A
 * `{ "proceed": false, "reason": "<code>" }` answer stops the run without
 * executing the agent or sending `started`; the result callback then carries
 * `{ ok: false, notStarted: true, reason }`. Any other answer, a non-200 status,
 * a network error or a timeout starts the run as usual: an unknown answer is
 * never a reason to stop.
 */
import { runClaude } from "../adapters/spawn-runner/claude.ts";
import { runCodex } from "../adapters/spawn-runner/codex.ts";
import { runCopilot } from "../adapters/spawn-runner/copilot.ts";
import { runCursor } from "../adapters/spawn-runner/cursor.ts";
import { runFreeCode } from "../adapters/spawn-runner/free-code.ts";
import type { PreflightDecision, PreflightGate, RunResult, SpawnHook, StartedHook } from "../adapters/spawn-runner/shared.ts";
import type { HookConfig } from "./config.ts";
import { insertEvent, markDelivered, markFailed, registerRun, unregisterRun } from "./db.ts";
import type { WebhookEvent } from "./types.ts";

export type Logger = (message: string, type?: "info" | "warning" | "error") => void;

const CALLBACK_TIMEOUT_MS = 10_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * How long the pre-start check may take before the run starts anyway (B1). Also
 * the test seam: the tests shorten it instead of waiting out the real 20 s.
 */
export const preflightLimits = { timeoutMs: 20_000 };

/** Longest `reason` kept from a check answer; it is stored and logged, so it stays short. */
const REASON_MAX_CHARS = 200;

function loopbackUrlFrom(event: WebhookEvent, field: string, log: Logger): URL | null {
	if (typeof event.body !== "object" || event.body === null) return null;
	const raw = (event.body as Record<string, unknown>)[field];
	if (typeof raw !== "string") return null;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		log(`'${event.hook}': ignoring malformed ${field}`, "warning");
		return null;
	}
	if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) {
		log(`'${event.hook}': ignoring non-loopback ${field} (${url.origin})`, "warning");
		return null;
	}
	return url;
}

/**
 * The job id the caller (e.g. the hub) attached to this event, used to key the
 * in-flight run row so a later `POST /hook/:name/abort {jobId}` can kill it.
 * Absent for callers that don't use the abort protocol (plain `curl`); those
 * runs just aren't abortable by id, everything else is unaffected.
 */
function jobIdFrom(event: WebhookEvent): string | null {
	if (typeof event.body !== "object" || event.body === null) return null;
	const raw = (event.body as Record<string, unknown>).jobId;
	return typeof raw === "string" && raw !== "" ? raw : null;
}

/**
 * How much of the CLI's error text to forward. Enough for a real message
 * ("Prompt is too long: 412345 tokens > 200000 maximum" and a stack, say),
 * short enough that a callback body stays a callback body — the full text is in
 * the run log either way, and the log file path travels with every failure.
 */
const MAX_ERROR_CHARS = 4000;

/**
 * The run's error text, or undefined when it succeeded / said nothing.
 *
 * Order matters: a CLI that emits a structured `{"error": …}` on stdout has
 * already told us precisely what went wrong, so that wins; otherwise it's the
 * tail of stderr, which is where every CLI here prints its fatal message. The
 * exit code is deliberately NOT synthesised into a message — the hub already
 * falls back to `exit N` when there's no error, and inventing "exit 1" here
 * would just move that string one layer down while still saying nothing.
 */
function errorText(run: RunResult): string | undefined {
	if (run.ok) return undefined;
	if (run.stdout) {
		try {
			const parsed = JSON.parse(run.stdout) as Record<string, unknown>;
			const structured = parsed.error;
			if (typeof structured === "string" && structured.trim()) return structured.trim().slice(0, MAX_ERROR_CHARS);
		} catch {
			// Not JSON — stderr below is the better source anyway.
		}
	}
	const stderr = run.stderr?.trim();
	return stderr ? stderr.slice(-MAX_ERROR_CHARS) : undefined;
}

/**
 * Shapes what gets POSTed to `callbackUrl`. Each adapter's `stdout` is a JSON
 * object with `result` and `session_id` — claude's `--output-format json`
 * envelope natively, free-code's NDJSON stream reshaped by its adapter into
 * the same shape. `result`/`session_id` are lifted out of it here. If stdout
 * isn't parseable JSON (visible mode logs a `text` transcript through `tee`,
 * so there's no stdout here at all), the caller still gets `ok`/`exitCode`
 * and can fall back to the broker log.
 *
 * A FAILED run also carries `error`: the CLI's own words about why it died.
 * Without it every failure — a bad flag, a missing credential, a context
 * overflow on a conversation that grew too long — reached the caller as a bare
 * `exit 1`, which is the least diagnosable thing a failure can say. `logFile`
 * rides along on a failure too, so the caller can point at the full output.
 *
 * A run the pre-start check stopped (B1) is `{ ok: false, notStarted: true,
 * reason }`: no agent ran, so there is no exit code and no `result`.
 *
 * Exported for the tests: this shape is the contract between the broker and
 * every async caller, and "does a failure carry its error text" is exactly the
 * kind of thing that silently regresses.
 */
export function callbackPayload(run: RunResult): Record<string, unknown> {
	if (run.notStarted) {
		return { ok: false, notStarted: true, reason: run.notStarted.reason, exitCode: null, mode: run.mode, logFile: run.logFile };
	}
	const payload: Record<string, unknown> = { ok: run.ok, exitCode: run.exitCode, mode: run.mode };
	const error = errorText(run);
	if (error !== undefined) payload.error = error;
	if (!run.ok) payload.logFile = run.logFile;
	if (run.stdout) {
		try {
			const parsed = JSON.parse(run.stdout) as Record<string, unknown>;
			payload.result = parsed.result;
			payload.session_id = parsed.session_id;
		} catch {
			payload.result = run.stdout;
		}
	}
	// B2: a usage-limit failure is reported in `failure`, and keeps the session the CLI reported.
	if (run.failure && !run.ok) {
		payload.failure = { kind: run.failure.kind, resetsAt: run.failure.resetsAt };
		if (payload.session_id === undefined && run.sessionId !== undefined) payload.session_id = run.sessionId;
	}
	return payload;
}

async function postCallback(url: URL, payload: unknown, hook: string, log: Logger): Promise<void> {
	for (let attempt = 1; attempt <= 2; attempt++) {
		try {
			const res = await fetch(url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(payload),
				redirect: "error",
				signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
			});
			if (res.ok) {
				log(`'${hook}': callback delivered (${res.status})`);
				return;
			}
			log(`'${hook}': callback attempt ${attempt} got ${res.status}`, "warning");
		} catch (err) {
			log(`'${hook}': callback attempt ${attempt} failed: ${String(err)}`, "warning");
		}
	}
	log(`'${hook}': callback gave up after 2 attempts — see the run log for the result`, "error");
}

/**
 * One-shot best-effort POST of `{started: true}` to the caller's
 * `startedCallbackUrl`, fired the moment the run actually begins (after the
 * workdir lock is acquired — see `runHidden`). The hub uses it to flip a
 * `queued` step to `running` and start its timeout clock at the true run start
 * instead of at dispatch acceptance, so a step queued behind another on the
 * same workdir isn't timed out while still waiting. Never retried: a missed
 * start just means the hub keeps the step `queued` (abortable, and eventually
 * failed by the hub's queued-timeout safety net).
 */
async function postStarted(url: URL, hook: string, log: Logger): Promise<void> {
	try {
		const res = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ started: true }),
			redirect: "error",
			signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
		});
		if (!res.ok) log(`'${hook}': started callback got ${res.status}`, "warning");
	} catch (err) {
		log(`'${hook}': started callback failed: ${String(err)}`, "warning");
	}
}

const PROCEED: PreflightDecision = { proceed: true };

/**
 * The `reason` of a "do not proceed" answer, trimmed and made safe to store and log. Undefined when the answer carries no
 * usable reason code: such an answer is not a refusal, so the run starts (B1: an unknown answer is never a stop).
 */
function reasonFrom(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, REASON_MAX_CHARS);
	return cleaned || undefined;
}

/**
 * Asks the caller's `preflightUrl` whether this run may start (B1). Only
 * `{ "proceed": false, "reason": "<code>" }` with status 200 stops it. Everything else
 * starts the run: a non-200 status, an answer that is not JSON or not
 * recognised, a refused connection and a timeout. A run cancelled by its abort
 * id while waiting is stopped, never started.
 */
async function askPreflight(
	name: string,
	url: URL,
	jobId: string | null,
	cancel: AbortSignal | undefined,
	log: Logger,
): Promise<PreflightDecision> {
	if (cancel?.aborted) return { proceed: false, reason: "cancelled" };
	const timeout = AbortSignal.timeout(preflightLimits.timeoutMs);
	try {
		const res = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ preflight: true, jobId }),
			redirect: "error",
			signal: cancel ? AbortSignal.any([cancel, timeout]) : timeout,
		});
		const text = await res.text();
		if (res.status !== 200) {
			log(`'${name}': preflight got ${res.status}, starting the run`, "warning");
			return PROCEED;
		}
		const answer = JSON.parse(text) as unknown;
		if (typeof answer === "object" && answer !== null) {
			const { proceed, reason: rawReason } = answer as { proceed?: unknown; reason?: unknown };
			if (proceed === true) return PROCEED;
			const reason = proceed === false ? reasonFrom(rawReason) : undefined;
			if (reason !== undefined) return { proceed: false, reason };
		}
		log(`'${name}': preflight answer not recognised, starting the run`, "warning");
		return PROCEED;
	} catch (err) {
		if (cancel?.aborted) return { proceed: false, reason: "cancelled" };
		log(`'${name}': preflight failed (${String(err)}), starting the run`, "warning");
		return PROCEED;
	}
}

const workdirChains = new Map<string, Promise<void>>();

/**
 * One entry per dispatched job that carries a `jobId`, created synchronously
 * when `dispatch()` receives it — so it exists before the job can possibly
 * spawn, even while it is still queued behind another run on its workdir.
 * `POST /hook/:name/abort` flags every entry currently present for
 * (hook, jobId) via `cancelQueuedJobs`; the job checks its own entry before
 * spawning and right after `onSpawn`. Entries (not a bare set of jobIds) because
 * the hub reuses one jobId for the judge phase and every retry of a step: a
 * stale marker would cancel a future legitimate run, whereas a job dispatched
 * AFTER the abort gets a fresh entry that nobody flagged. Removed in `finally`.
 */
interface JobEntry {
	cancelled: boolean;
	started: boolean;
	/**
	 * True while the job waits for its pre-start check (B1). It has a live
	 * process (holding the workdir lock) but has not been started, so an abort
	 * treats it like a queued job: flagged, no agent, no callback.
	 */
	awaitingPreflight: boolean;
	/** Aborted when the job is cancelled, so a pending check stops waiting. */
	cancel: AbortController;
}

const jobEntries = new Map<string, Set<JobEntry>>();

function entryKey(hook: string, jobId: string): string {
	return `${hook}\u0000${jobId}`;
}

function addJobEntry(hook: string, jobId: string): JobEntry {
	const entry: JobEntry = { cancelled: false, started: false, awaitingPreflight: false, cancel: new AbortController() };
	const key = entryKey(hook, jobId);
	const set = jobEntries.get(key) ?? new Set<JobEntry>();
	set.add(entry);
	jobEntries.set(key, set);
	return entry;
}

function removeJobEntry(hook: string, jobId: string, entry: JobEntry): void {
	const key = entryKey(hook, jobId);
	const set = jobEntries.get(key);
	if (!set) return;
	set.delete(entry);
	if (set.size === 0) jobEntries.delete(key);
}

/**
 * Flags every job currently registered for (hook, jobId) that has not spawned
 * yet, or is waiting for its pre-start check, and returns how many it flagged.
 * Those jobs will never spawn (or, if the abort lands mid-spawn, are killed
 * right after `onSpawn`). Jobs that already spawned and started are left alone:
 * their process group is `killRun`'s business, and flagging them would wrongly
 * suppress the callback of a run that was merely killed. Returns 0 when nothing
 * is waiting.
 */
export function cancelQueuedJobs(hook: string, jobId: string): number {
	const set = jobEntries.get(entryKey(hook, jobId));
	if (!set) return 0;
	let flagged = 0;
	for (const entry of set) {
		if (entry.cancelled || (entry.started && !entry.awaitingPreflight)) continue;
		entry.cancelled = true;
		entry.cancel.abort();
		flagged++;
	}
	return flagged;
}

/** Grace before the immediate post-spawn kill escalates from SIGTERM to SIGKILL. */
const CANCEL_KILL_GRACE_MS = 3000;

/** Kills a just-spawned process group of a job that was cancelled mid-spawn: SIGTERM now, SIGKILL after a grace. */
function killSpawnedGroup(pid: number): void {
	try {
		process.kill(-pid, "SIGTERM");
	} catch {
		return; // group already gone
	}
	setTimeout(() => {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// already exited
		}
	}, CANCEL_KILL_GRACE_MS).unref();
}

function runExclusive(key: string, task: () => Promise<void>): void {
	const prev = workdirChains.get(key) ?? Promise.resolve();
	const next = prev.then(task, task);
	workdirChains.set(key, next);
	next.finally(() => {
		if (workdirChains.get(key) === next) workdirChains.delete(key);
	});
}

/**
 * One spawn adapter: runs the agent, reports its pid and its start, and asks
 * `gate` (B1) once it holds the workdir lock, before the agent binary runs.
 */
export type SpawnRunner = (
	hook: HookConfig,
	event: WebhookEvent,
	onSpawn?: SpawnHook,
	onStarted?: StartedHook,
	gate?: PreflightGate,
) => Promise<RunResult>;

/** Spawn consumers: `spawn:<tag>` -> the adapter that runs it. Adding a runner is one line. */
const SPAWN_RUNNERS: Record<string, { tag: string; run: SpawnRunner }> = {
	"spawn:claude": { tag: "claude", run: runClaude },
	"spawn:free-code": { tag: "free-code", run: runFreeCode },
	"spawn:cursor": { tag: "cursor", run: runCursor },
	"spawn:copilot": { tag: "copilot", run: runCopilot },
	"spawn:codex": { tag: "codex", run: runCodex },
};

/**
 * `runners` is a test seam: the abort tests swap in fake runners that spawn
 * short-lived real processes instead of the agent CLIs. Production callers
 * never pass it.
 */
export function dispatch(
	name: string,
	hook: HookConfig,
	event: WebhookEvent,
	log: Logger,
	runners: Record<string, { tag: string; run: SpawnRunner }> = SPAWN_RUNNERS,
): void {
	for (const consumer of hook.consumers) {
		const id = insertEvent(event, consumer);

		const spawnRunner = runners[consumer];
		if (spawnRunner) {
			const key = hook.workdir ?? "default";
			const callbackUrl = loopbackUrlFrom(event, "callbackUrl", log);
			const startedUrl = loopbackUrlFrom(event, "startedCallbackUrl", log);
			const preflightUrl = loopbackUrlFrom(event, "preflightUrl", log);
			const jobId = jobIdFrom(event);
			const { run: runner, tag } = spawnRunner;
			// Register the spawned process group leader so an external abort
			// (`POST /hook/:name/abort {jobId}`) can kill the whole group — flock,
			// the bash shim, and the agent binary — which is what actually frees
			// the workdir. Only keyed when the caller sent a `jobId` (the hub
			// always does); otherwise there's nothing to abort by id.
			const entry = jobId ? addJobEntry(name, jobId) : null;
			const onSpawn: SpawnHook = (pid) => {
				if (jobId) registerRun(name, jobId, pid);
				if (entry) entry.started = true;
				// Abort landed between dispatch and spawn: the pid now exists, so kill it.
				if (entry?.cancelled) {
					log(`'${name}' -> ${tag} job ${jobId} cancelled during spawn, killing pid ${pid}`, "warning");
					killSpawnedGroup(pid);
				}
			};
			// Fire the `started` callback at the true run start (after the
			// workdir lock is acquired, and after the pre-start check when there is one),
			// so the hub can begin the step's timeout then.
			const onStarted: StartedHook = () => {
				if (startedUrl) return postStarted(startedUrl, name, log);
			};
			// B1: the pre-start check. Asked by the runner once the run holds its
			// workdir lock; the job is flagged while it waits, so an abort stops it.
			const gate: PreflightGate | undefined = preflightUrl
				? async () => {
						if (entry) entry.awaitingPreflight = true;
						try {
							return await askPreflight(name, preflightUrl, jobId, entry?.cancel.signal, log);
						} finally {
							if (entry) entry.awaitingPreflight = false;
						}
					}
				: undefined;
			runExclusive(key, async () => {
				try {
					if (entry?.cancelled) {
						markFailed(id, "cancelled");
						log(`'${name}' -> ${tag} job ${jobId} cancelled while queued, not spawned`, "warning");
						return;
					}
					const result = await runner(hook, event, onSpawn, onStarted, gate);
					if (entry?.cancelled) {
						// Aborted mid-spawn (or while the check was pending): the hub already moved on, so no callback.
						markFailed(id, "cancelled");
						log(`'${name}' -> ${tag} job ${jobId} cancelled, no callback posted`, "warning");
						return;
					}
					if (result.notStarted) {
						// The pre-start check said not to proceed: no agent ran, the lock is released, the next run goes on.
						markFailed(id, `not started: ${result.notStarted.reason}`);
						log(`'${name}' -> ${tag} (${result.mode}) not started, pre-start check answered '${result.notStarted.reason}'`, "warning");
						if (callbackUrl) await postCallback(callbackUrl, callbackPayload(result), name, log);
						return;
					}
					if (result.ok) {
						markDelivered(id);
						log(`'${name}' -> ${tag} (${result.mode}) ok, log: ${result.logFile}`);
					} else {
						markFailed(id, `exit ${result.exitCode}`);
						log(`'${name}' -> ${tag} (${result.mode}) failed (exit ${result.exitCode}), log: ${result.logFile}`, "error");
					}
					if (callbackUrl) await postCallback(callbackUrl, callbackPayload(result), name, log);
				} catch (err) {
					markFailed(id, String(err));
					log(`'${name}' -> ${tag} spawn error: ${String(err)}`, "error");
					if (callbackUrl && !entry?.cancelled) await postCallback(callbackUrl, { ok: false, error: String(err) }, name, log);
				} finally {
					// The run is done (or died) — drop its row so a later abort for
					// this jobId is a clean no-op instead of killing a recycled pid.
					// A cancelled-before-spawn job never registered a row, and must not
					// delete the row of a later run that reuses the jobId.
					if (jobId && entry?.started) unregisterRun(name, jobId);
					if (jobId && entry) removeJobEntry(name, jobId, entry);
				}
			});
			continue;
		}

		// "queue"/other consumers: persisted above, pulled later by a future MCP adapter (roadmap phase 2).
		log(`'${name}' -> stored for consumer '${consumer}'`);
	}
}
