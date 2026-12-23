/**
 * Tests for the pre-start check (B1), its `notStarted` result, and the
 * capabilities on `GET /health` (B3).
 *
 * The real broker HTTP server, the real dispatch queue, the real claude spawn
 * adapter and the real `flock` + `bash` wrapper run here. Only the agent CLI
 * is replaced: a fake `claude` in PATH records every execution as a line in
 * its workdir (`runs.log`) and prints a JSON result, and a fake
 * `gnome-terminal` runs the visible-mode command in place. A fake hub on
 * loopback answers the check and records the callbacks in arrival order.
 * Everything lives in throwaway AWB_HOME / workdirs, and every test stops what
 * it started.
 */
import * as assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "awb-preflight-home-"));
const bin = fs.mkdtempSync(path.join(os.tmpdir(), "awb-preflight-bin-"));
process.env.AWB_HOME = home;
process.env.PATH = `${bin}:${process.env.PATH}`;
process.on("exit", () => {
	fs.rmSync(home, { recursive: true, force: true });
	fs.rmSync(bin, { recursive: true, force: true });
});

// The agent CLIs (claude, codex, copilot, cursor's `agent`, free-code): every call is logged in invocations.log;
// a real run (`-p` or codex's `exec`) also logs runs.log, the prompt and, on a "slow" run, sleeps. The warm-up
// (`agent mcp list`) is an invocation but not a run.
const FAKE_AGENT = [
	"#!/bin/sh",
	'echo "$*" >> invocations.log',
	'case "$1" in -p|exec) ;; *) echo "{}"; exit 0 ;; esac',
	'printf \'%s\' "$2" > "prompt-$$.txt"',
	'echo "run $$" >> runs.log',
	'case "$2" in *\'"slow": true\'*) sleep 1 ;; esac',
	`echo '{"result":"done","session_id":"sess-test"}'`,
	"",
].join("\n");
for (const cli of ["claude", "codex", "copilot", "agent", "free-code"]) {
	fs.writeFileSync(path.join(bin, cli), FAKE_AGENT, { mode: 0o755 });
}
// The terminal: runs the command it is given (after `--`) in place, as gnome-terminal --wait does.
fs.writeFileSync(
	path.join(bin, "gnome-terminal"),
	['#!/bin/sh', 'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done', '[ "$#" -gt 0 ] && shift', 'exec "$@"', ""].join("\n"),
	{ mode: 0o755 },
);

const { createServer } = await import("./server.ts");
const { dispatch, callbackPayload, preflightLimits } = await import("./dispatch.ts");
const { renderPrompt, lockFileFor, runHidden } = await import("../adapters/spawn-runner/shared.ts");

const SECRET = "test-secret";
const HOOK = "h";

type Kind = "preflight" | "started" | "result";
interface Seen {
	kind: Kind;
	tag: string;
	at: number;
	body?: Record<string, unknown>;
}
/** How the fake hub answers a check: a status and body, a delay, or no answer at all. */
interface Answer {
	status?: number;
	body?: string;
	delayMs?: number;
	hang?: boolean;
}

async function waitFor(cond: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 25));
	}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The JSON body of a request, or the raw text when it is not JSON. */
const parseBody = (raw: string): Record<string, unknown> => {
	try {
		return JSON.parse(raw) as Record<string, unknown>;
	} catch {
		return { raw };
	}
};

async function freePort(): Promise<number> {
	const probe = http.createServer();
	await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
	const port = (probe.address() as AddressInfo).port;
	await new Promise((r) => probe.close(r));
	return port;
}

interface Setup {
	workdir: string;
	answers: Map<string, Answer>;
	events: Seen[];
	logs: string[];
	submit(tag: string, opts?: { slow?: boolean; preflight?: boolean; preflightUrl?: string; noJobId?: boolean }): Promise<void>;
	abort(tag: string): Promise<Record<string, unknown>>;
	kinds(tag: string): Kind[];
	resultOf(tag: string): Record<string, unknown> | undefined;
	waitResult(tag: string): Promise<void>;
	runs(): number;
	promptOf(tag: string): string | undefined;
	health(): Promise<Record<string, unknown>>;
	hubUrl: string;
	lock(): string;
	close(): Promise<void>;
}

async function setup(opts: { visible?: boolean; consumer?: string } = {}): Promise<Setup> {
	const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "awb-preflight-wd-"));
	const events: Seen[] = [];
	const answers = new Map<string, Answer>();
	const logs: string[] = [];

	const hub = http.createServer((req, res) => {
		const [kind, tag = ""] = String(req.url).split("/").filter(Boolean);
		let raw = "";
		req.on("data", (chunk) => (raw += chunk));
		req.on("end", async () => {
			const at = Date.now();
			if (kind === "preflight") {
				events.push({ kind: "preflight", tag, at, body: parseBody(raw) });
				const answer = answers.get(tag) ?? { status: 200, body: JSON.stringify({ proceed: true }) };
				if (answer.hang) return; // never answers: the broker's timeout or its abort ends the request
				if (answer.delayMs) await sleep(answer.delayMs);
				res.writeHead(answer.status ?? 200, { "content-type": "application/json" });
				res.end(answer.body ?? JSON.stringify({ proceed: true }));
				return;
			}
			if (kind === "started") events.push({ kind: "started", tag, at });
			if (kind === "result") events.push({ kind: "result", tag, at, body: JSON.parse(raw) as Record<string, unknown> });
			res.end("ok");
		});
	});
	await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
	const hubUrl = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;

	const hook = {
		mode: "trigger",
		secret: SECRET,
		consumers: [opts.consumer ?? "spawn:claude"],
		workdir,
		...(opts.visible ? { visible: true } : {}),
	};
	const broker = createServer({
		getConfig: () => ({ host: "127.0.0.1", port: 0, maxBodyBytes: 1_000_000, publicBaseUrl: null, hooks: { [HOOK]: hook } }) as never,
		onEvent: (name, h, event) => dispatch(name, h, event, (message) => logs.push(message)),
		log: () => {},
	});
	await new Promise<void>((r) => broker.listen(0, "127.0.0.1", r));
	const port = (broker.address() as AddressInfo).port;

	const s: Setup = {
		workdir,
		answers,
		events,
		logs,
		hubUrl,
		async submit(tag, o = {}) {
			const body: Record<string, unknown> = {
				jobId: tag,
				label: tag,
				callbackUrl: `${hubUrl}/result/${tag}`,
				startedCallbackUrl: `${hubUrl}/started/${tag}`,
			};
			if (o.noJobId) delete body.jobId;
			if (o.preflight !== false) body.preflightUrl = o.preflightUrl ?? `${hubUrl}/preflight/${tag}`;
			if (o.slow) body.slow = true;
			const res = await fetch(`http://127.0.0.1:${port}/hook/${HOOK}`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-webhook-secret": SECRET },
				body: JSON.stringify(body),
			});
			assert.equal(res.status, 200);
		},
		async abort(tag) {
			const res = await fetch(`http://127.0.0.1:${port}/hook/${HOOK}/abort`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-webhook-secret": SECRET },
				body: JSON.stringify({ jobId: tag }),
			});
			assert.equal(res.status, 200);
			return (await res.json()) as Record<string, unknown>;
		},
		kinds: (tag) => events.filter((e) => e.tag === tag).map((e) => e.kind),
		resultOf: (tag) => events.find((e) => e.kind === "result" && e.tag === tag)?.body,
		async waitResult(tag) {
			await waitFor(() => events.some((e) => e.kind === "result" && e.tag === tag), `the result of ${tag}`);
		},
		runs() {
			const file = path.join(workdir, "runs.log");
			return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
		},
		promptOf(tag) {
			for (const file of fs.readdirSync(workdir).filter((f) => f.startsWith("prompt-"))) {
				const text = fs.readFileSync(path.join(workdir, file), "utf8");
				if (text.includes(`"label": "${tag}"`)) return text;
			}
			return undefined;
		},
		async health() {
			const res = await fetch(`http://127.0.0.1:${port}/health`);
			return (await res.json()) as Record<string, unknown>;
		},
		lock: () => lockFileFor(workdir),
		async close() {
			broker.closeAllConnections();
			hub.closeAllConnections();
			await Promise.all([new Promise((r) => broker.close(r)), new Promise((r) => hub.close(r))]);
			fs.rmSync(workdir, { recursive: true, force: true });
		},
	};
	return s;
}

/** Whether the workdir lock is held right now (a non-blocking probe, from outside the broker). */
function lockHeld(lock: string): boolean {
	return spawnSync("flock", ["-n", lock, "true"]).status !== 0;
}

// --- The check's order and its answers --------------------------------------------------------

test("proceed: the agent runs once, after the check and before the started callback", async (t) => {
	const s = await setup();
	t.after(() => s.close());
	await s.submit("p1");
	await s.waitResult("p1");

	assert.deepEqual(s.kinds("p1"), ["preflight", "started", "result"]);
	assert.deepEqual(s.events.find((e) => e.kind === "preflight" && e.tag === "p1")?.body, { preflight: true, jobId: "p1" }, "the check carries the preflight flag and the jobId");
	assert.equal(s.runs(), 1, "the agent ran exactly once");
	assert.deepEqual(s.resultOf("p1"), { ok: true, exitCode: 0, mode: "new", result: "done", session_id: "sess-test" });
});

test("proceed: false: the agent never runs, no started callback, the result carries notStarted and the reason; the next queued run starts", async (t) => {
	const s = await setup();
	t.after(() => s.close());
	s.answers.set("d1", { status: 200, body: JSON.stringify({ proceed: false, reason: "usage_limit_preflight" }) });
	await s.submit("d1");
	await s.submit("p2"); // queued behind d1 on the same workdir
	await s.waitResult("p2");

	assert.deepEqual(s.kinds("d1"), ["preflight", "result"], "no started callback for a deferred run");
	const deferred = s.resultOf("d1") as Record<string, unknown>;
	assert.equal(deferred.ok, false);
	assert.equal(deferred.notStarted, true);
	assert.equal(deferred.reason, "usage_limit_preflight");
	assert.equal(deferred.exitCode, null);
	assert.ok(!("error" in deferred), "nothing ran, so nothing failed");

	assert.equal(s.runs(), 1, "only p2 ran");
	assert.ok(s.promptOf("p2"), "the run that followed is the one that executed");
	assert.equal(s.promptOf("d1"), undefined, "the deferred run never reached the agent");
	assert.deepEqual(s.kinds("p2"), ["preflight", "started", "result"]);
});

test("the check is sent only after the run ahead on the same workdir has finished", async (t) => {
	const s = await setup();
	t.after(() => s.close());
	await s.submit("slow1", { slow: true, preflight: false }); // holds the workdir for about a second
	await s.submit("p3");
	await s.waitResult("p3");

	const resultOfFirst = s.events.findIndex((e) => e.kind === "result" && e.tag === "slow1");
	const checkOfSecond = s.events.findIndex((e) => e.kind === "preflight" && e.tag === "p3");
	assert.ok(resultOfFirst >= 0 && checkOfSecond > resultOfFirst, "the second check comes after the first run's result");
	assert.equal(s.runs(), 2);
});

test("the check is sent only after an outside flock holder releases the workdir lock, and the lock is held during the wait", async (t) => {
	const s = await setup();
	t.after(() => s.close());
	const holder: ChildProcess = spawn("flock", [s.lock(), "sleep", "1.2"], { stdio: "ignore" });
	const released = new Promise<number>((r) => holder.on("exit", () => r(Date.now())));
	t.after(() => holder.kill());
	await waitFor(() => lockHeld(s.lock()), "the outside holder to take the lock");

	await s.submit("o1");
	await sleep(500);
	assert.deepEqual(s.kinds("o1"), [], "no check while the outside holder keeps the lock");
	await waitFor(() => s.kinds("o1").includes("preflight"), "the check to be sent");
	const releasedAt = await released;
	await s.waitResult("o1");

	const checkedAt = s.events.find((e) => e.kind === "preflight" && e.tag === "o1")?.at ?? 0;
	assert.ok(checkedAt >= releasedAt, "the check came only after the outside holder let go");
	assert.deepEqual(s.kinds("o1"), ["preflight", "started", "result"]);
});

// Every answer other than a clear "proceed: false" must start the run.
const unknownAnswers: Array<{ name: string; answer?: Answer; unreachable?: boolean; delayMs?: number }> = [
	{ name: "a 500 status", answer: { status: 500, body: "internal error" } },
	{ name: "an invalid JSON body", answer: { status: 200, body: "not json" } },
	{ name: "an unrecognised proceed value", answer: { status: 200, body: JSON.stringify({ proceed: "no", reason: "x" }) } },
	{ name: "a refused connection", unreachable: true },
	{ name: "a timeout", answer: { status: 200, delayMs: 1500 }, delayMs: 300 },
];

for (const unknown of unknownAnswers) {
	test(`an unknown answer (${unknown.name}) starts the run: started, then result`, async (t) => {
		const s = await setup();
		t.after(() => s.close());
		const previousTimeout = preflightLimits.timeoutMs;
		preflightLimits.timeoutMs = unknown.delayMs ?? previousTimeout;
		t.after(() => {
			preflightLimits.timeoutMs = previousTimeout;
		});
		const tag = "u1";
		if (unknown.answer) s.answers.set(tag, unknown.answer);
		const url = unknown.unreachable ? `http://127.0.0.1:${await freePort()}/preflight/${tag}` : undefined;
		await s.submit(tag, url ? { preflightUrl: url } : {});
		await s.waitResult(tag);

		assert.deepEqual(
			s.kinds(tag).filter((k) => k !== "preflight"),
			["started", "result"],
			"the run went on to start and finish",
		);
		assert.equal(s.runs(), 1);
		assert.equal((s.resultOf(tag) as Record<string, unknown>).ok, true);
		assert.equal(s.resultOf(tag)?.notStarted, undefined);
	});
}

test("a reason is stored as text (control characters blanked); a proceed:false without a reason code is not a refusal, and the run starts", async (t) => {
	const s = await setup();
	t.after(() => s.close());
	s.answers.set("r1", { status: 200, body: JSON.stringify({ proceed: false, reason: "line\nbreak" }) });
	s.answers.set("r2", { status: 200, body: JSON.stringify({ proceed: false }) });
	s.answers.set("r3", { status: 200, body: JSON.stringify({ proceed: false, reason: 42 }) });
	await s.submit("r1");
	await s.waitResult("r1");
	assert.equal(s.resultOf("r1")?.reason, "line break");
	for (const tag of ["r2", "r3"]) {
		await s.submit(tag);
		await s.waitResult(tag);
		assert.deepEqual(s.kinds(tag), ["preflight", "started", "result"], `${tag}: an answer without a reason code is not a refusal`);
		assert.equal(s.resultOf(tag)?.ok, true, `${tag}: the run ran`);
		assert.equal(s.resultOf(tag)?.notStarted, undefined, `${tag}: nothing was stopped`);
	}
});

// --- Aborts and the lock during the wait ------------------------------------------------------

test("the check carries the jobId, or null when the event has none", async (t) => {
	const s = await setup();
	t.after(() => s.close());
	await s.submit("nojob", { noJobId: true });
	await s.waitResult("nojob");
	assert.deepEqual(s.events.find((e) => e.kind === "preflight" && e.tag === "nojob")?.body, { preflight: true, jobId: null });
	assert.deepEqual(s.kinds("nojob"), ["preflight", "started", "result"]);
});

test("a gated run ends its log stream whether the answer or the process finishes first (proceed and stop)", { timeout: 20_000 }, async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awb-preflight-stream-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const { runHidden } = await import("../adapters/spawn-runner/shared.ts");
	for (const decision of [{ proceed: true as const }, { proceed: false as const, reason: "qa_stop" }]) {
		const logFile = path.join(dir, `run-${decision.proceed}.log`);
		const stream = fs.createWriteStream(logFile, { flags: "a" });
		await runHidden(["-p", "hi"], "claude", dir, "new", logFile, stream, undefined, undefined, undefined, async () => decision);
		assert.equal(stream.writableEnded, true, `proceed=${decision.proceed}: the log stream was ended`);
	}
});

test("a lock marker split across two reads still starts the run (the marker is matched on everything read so far)", { timeout: 20_000 }, async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awb-preflight-split-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	// The wrapper runs `bash -c <script> bash <binary> <args>`. A `bash` shim, first on PATH for this run only, writes the
	// lock marker in two pieces with a pause between them, then runs the real bash on the same script with its own marker
	// echo removed. So the only marker the broker sees is the split one.
	const realBash = spawnSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();
	const shimDir = path.join(dir, "shim");
	fs.mkdirSync(shimDir);
	fs.writeFileSync(
		path.join(shimDir, "bash"),
		[
			"#!/bin/sh",
			"printf 'AWB_LOC' >&3",
			"sleep 0.3",
			"printf 'KED\\n' >&3",
			'echo split > "$SPLIT_MARK"',
			"script=$2",
			"shift 2",
			`exec ${realBash} -c "$(printf '%s' "$script" | sed 's/echo AWB_LOCKED >&3 2>\\/dev\\/null; //')" "$@"`,
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	const logFile = path.join(dir, "run.log");
	const stream = fs.createWriteStream(logFile, { flags: "a" });
	let pid = 0;
	let asked = 0;
	// If the run never answers (the regression), its process group is stopped so no process outlives the test.
	t.after(() => {
		if (pid) {
			try {
				process.kill(-pid, "SIGKILL");
			} catch {
				// already gone
			}
		}
	});
	const run = runHidden(
		["-p", "hi"],
		"claude",
		dir,
		"new",
		logFile,
		stream,
		(p) => {
			pid = p;
		},
		undefined,
		{ PATH: `${shimDir}:${process.env.PATH}`, SPLIT_MARK: path.join(dir, "split.txt") },
		async () => {
			asked++;
			return { proceed: true as const };
		},
	);
	const outcome = await Promise.race([run, sleep(8000).then(() => "timed out" as const)]);
	assert.notEqual(outcome, "timed out", "the split marker was answered (a per-chunk match never answers it)");
	assert.equal(fs.existsSync(path.join(dir, "split.txt")), true, "the marker really was split across two writes");
	assert.equal(asked, 1, "the check was asked once");
	assert.equal((outcome as { ok: boolean }).ok, true, "the run finished");
	assert.equal(fs.existsSync(path.join(dir, "runs.log")), true, "the agent ran");
});

test("the broker dies while the wrapper waits for its decision: the lock is released and the agent never runs", { timeout: 20_000 }, async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awb-preflight-death-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const sharedUrl = new URL("../adapters/spawn-runner/shared.ts", import.meta.url).href;
	// A stand-in broker: one gated run whose check never answers. The test kills it while the wrapper waits.
	const script = [
		'const { runHidden } = await import(process.env.SHARED_URL);',
		'const fs = await import("node:fs");',
		'const log = process.env.HELPER_LOG;',
		'await runHidden(["-p", "hi"], "claude", process.env.HELPER_CWD, "new", log, fs.createWriteStream(log, { flags: "a" }), undefined, undefined, undefined, () => new Promise(() => {}));',
	].join("\n");
	const broker = spawn(process.execPath, ["--input-type=module", "-e", script], {
		env: { ...process.env, SHARED_URL: sharedUrl, HELPER_CWD: dir, HELPER_LOG: path.join(dir, "helper.log") },
		stdio: "ignore",
	});
	t.after(() => {
		if (broker.exitCode === null && broker.signalCode === null) broker.kill("SIGKILL");
	});
	const lock = lockFileFor(dir);
	await waitFor(() => lockHeld(lock), "the wrapper to hold the workdir lock while it waits");
	broker.kill("SIGKILL");
	await waitFor(() => !lockHeld(lock), "the wrapper to release the lock once the broker is gone", 8000);
	await sleep(300);
	assert.equal(fs.existsSync(path.join(dir, "runs.log")), false, "the agent never ran");
});

test("abort during the wait: the workdir lock is held until then, no agent, no started, no result callback, the lock is then free", async (t) => {
	const s = await setup();
	t.after(() => s.close());
	s.answers.set("w1", { hang: true });
	await s.submit("w1");
	await waitFor(() => s.kinds("w1").includes("preflight"), "the check to be sent");

	assert.equal(lockHeld(s.lock()), true, "the process holding the lock is the one waiting for the answer");
	const res = await s.abort("w1");
	assert.equal(res.result, "killed");

	await sleep(300);
	assert.deepEqual(s.kinds("w1"), ["preflight"], "no started and no result callback for an aborted run");
	assert.equal(s.runs(), 0, "the agent never ran");
	assert.equal(lockHeld(s.lock()), false, "the lock is free after the abort");

	await s.submit("w2");
	await s.waitResult("w2");
	assert.equal(s.runs(), 1, "the next run on the workdir goes through");
});

// --- Compatibility, the prompt and the capabilities -------------------------------------------

test("a body without preflightUrl behaves as before: no check, started and result, the same payload", async (t) => {
	const s = await setup();
	t.after(() => s.close());
	await s.submit("n1", { preflight: false });
	await s.waitResult("n1");
	assert.deepEqual(s.kinds("n1"), ["started", "result"]);
	assert.deepEqual(s.resultOf("n1"), { ok: true, exitCode: 0, mode: "new", result: "done", session_id: "sess-test" });
});

test("preflightUrl never reaches the prompt, nor do the other broker fields", async (t) => {
	const s = await setup();
	t.after(() => s.close());
	await s.submit("k1");
	await s.waitResult("k1");
	const prompt = s.promptOf("k1") as string;
	assert.ok(prompt.includes(`"label": "k1"`), "the task content is still there");
	for (const plumbing of ["preflightUrl", "startedCallbackUrl", "callbackUrl", "jobId", s.hubUrl]) {
		assert.ok(!prompt.includes(plumbing), `${plumbing} stays out of the prompt`);
	}
});

test("renderPrompt drops preflightUrl with the other plumbing fields", () => {
	const prompt = renderPrompt(
		{ mode: "trigger", consumers: [] },
		{
			hook: "h",
			receivedAt: "2026-01-01T00:00:00.000Z",
			headers: {},
			body: { label: "x", preflightUrl: "http://127.0.0.1:9/preflight", callbackUrl: "http://127.0.0.1:9/r", jobId: "j" },
		},
	);
	assert.match(prompt, /"label": "x"/);
	assert.ok(!prompt.includes("preflightUrl") && !prompt.includes("callbackUrl") && !prompt.includes("jobId"));
});

test("a non-loopback preflightUrl is refused like callbackUrl: no check is made and the run starts", async (t) => {
	const s = await setup();
	t.after(() => s.close());
	await s.submit("x1", { preflightUrl: "http://example.com/preflight/x1" });
	await s.waitResult("x1");
	assert.deepEqual(s.kinds("x1"), ["started", "result"]);
	assert.ok(s.logs.some((m) => m.includes("ignoring non-loopback preflightUrl")), "the refusal is logged");
});

test("GET /health lists the B3 capabilities and effort (E2), in that order", async (t) => {
	const s = await setup();
	t.after(() => s.close());
	const health = await s.health();
	assert.equal(health.ok, true);
	assert.deepEqual(health.hooks, [HOOK]);
	assert.deepEqual(health.capabilities, ["preflight", "failure_kind", "effort"]);
});

// Every spawn adapter takes the same path through the check. Cursor's warm-up runs only after a proceed.
const ADAPTERS = [
	{ consumer: "spawn:codex", cli: "codex" },
	{ consumer: "spawn:copilot", cli: "copilot" },
	{ consumer: "spawn:cursor", cli: "agent" },
	{ consumer: "spawn:free-code", cli: "free-code" },
];
for (const adapter of ADAPTERS) {
	test(`${adapter.consumer}: a deferred run never executes ${adapter.cli}, a proceeding one runs it once, after the check`, async (t) => {
		const s = await setup({ consumer: adapter.consumer });
		t.after(() => s.close());
		s.answers.set("d", { status: 200, body: JSON.stringify({ proceed: false, reason: "usage_limit_preflight" }) });
		await s.submit("d");
		await s.waitResult("d");
		assert.deepEqual(s.kinds("d"), ["preflight", "result"]);
		assert.equal((s.resultOf("d") as Record<string, unknown>).notStarted, true);
		assert.equal(s.runs(), 0);
		assert.equal(fs.existsSync(path.join(s.workdir, "invocations.log")), false, "not even a warm-up call ran");

		await s.submit("p");
		await s.waitResult("p");
		assert.deepEqual(s.kinds("p"), ["preflight", "started", "result"]);
		assert.equal(s.runs(), 1);
	});
}

test("callbackPayload of a run the check stopped: ok false, notStarted true, the reason, no exit code", () => {
	const payload = callbackPayload({
		ok: false,
		mode: "new",
		exitCode: null,
		logFile: "/tmp/run.log",
		notStarted: { reason: "usage_limit_preflight" },
	});
	assert.deepEqual(payload, {
		ok: false,
		notStarted: true,
		reason: "usage_limit_preflight",
		exitCode: null,
		mode: "new",
		logFile: "/tmp/run.log",
	});
});

// --- Visible mode -----------------------------------------------------------------------------

test("visible run: the check comes before the window opens, then the run proceeds", async (t) => {
	const s = await setup({ visible: true });
	t.after(() => s.close());
	await s.submit("v1");
	await s.waitResult("v1");
	assert.deepEqual(s.kinds("v1"), ["preflight", "started", "result"]);
	assert.equal(s.runs(), 1);
});

test("visible run: proceed: false opens no window, and the result says notStarted", async (t) => {
	const s = await setup({ visible: true });
	t.after(() => s.close());
	s.answers.set("v2", { status: 200, body: JSON.stringify({ proceed: false, reason: "usage_limit_preflight" }) });
	await s.submit("v2");
	await s.waitResult("v2");
	assert.deepEqual(s.kinds("v2"), ["preflight", "result"]);
	assert.equal(s.runs(), 0);
	assert.equal((s.resultOf("v2") as Record<string, unknown>).notStarted, true);
});
