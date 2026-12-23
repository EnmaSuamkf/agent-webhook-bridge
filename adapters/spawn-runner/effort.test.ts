/**
 * Tests for the hook's `effort` (contract E1): the level table, the flag each
 * runner gets, the run-log line for an effort the run cannot use, and the Docker
 * wrapper. Each runner is run end to end (`runClaude`, `runCopilot`, …) against
 * a fake CLI first on PATH that records its argv to a file, so what is asserted
 * is what the spawn really executes. No real CLI, no network, no docker.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { HookConfig } from "../../broker/config.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awb-effort-test-"));
process.env.AWB_HOME = path.join(tmp, "bridge");
process.env.HOME = tmp;
// No MCP warm-up for cursor: its fake `agent` would otherwise also run `agent mcp list`.
process.env.CURSOR_MCP_WARMUP_MS = "0";

// One fake per CLI (and docker): each writes its own argv, one argument per line, to $AWB_TEST_ARGV.
const bin = path.join(tmp, "bin");
fs.mkdirSync(bin);
for (const name of ["claude", "copilot", "codex", "agent", "free-code", "docker"]) {
	fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nfor a in "$@"; do printf \'%s\\n\' "$a"; done > "$AWB_TEST_ARGV"\n', { mode: 0o755 });
}
const argvFile = path.join(tmp, "argv.txt");
process.env.AWB_TEST_ARGV = argvFile;
process.env.PATH = `${bin}:${process.env.PATH}`;

const { EFFORT_LEVELS, bridgeDir } = await import("../../broker/config.ts");
const { effortLevel, effortNote, noteEffort } = await import("./shared.ts");
const { runClaude } = await import("./claude.ts");
const { runCopilot } = await import("./copilot.ts");
const { runCodex } = await import("./codex.ts");
const { runCursor } = await import("./cursor.ts");
const { runFreeCode } = await import("./free-code.ts");

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const SID = "6f1c2f0e-3b7a-4c55-9a39-0d6c1e8b7a42";
const CODEX_ID = "01234567-aaaa-bbbb-cccc-0123456789ab";
const READ_ONLY = ["--available-tools=view,grep,glob", "--deny-tool=write", "--deny-tool=shell"];
const COPILOT_BASE = ["-p", "go", "--output-format", "json", "--stream", "off", "--no-auto-update", "--no-color", "--no-ask-user"];
const CODEX_BASE = ["exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only"];
const CWD = path.join(tmp, "work");
fs.mkdirSync(CWD);
const DOCKER = { kind: "docker" as const, image: "img" };

let runs = 0;
/** A hook that runs the prompt `go`, in CWD, with a unique name so each run gets its own log file. */
function hook(extra: Partial<HookConfig> = {}): HookConfig {
	return { mode: "queue", consumers: [], workdir: CWD, promptTemplate: "go", ...extra };
}
function event(sessionid?: string) {
	runs += 1;
	return { hook: `h${runs}`, receivedAt: new Date().toISOString(), headers: sessionid ? { sessionid } : {}, body: {} };
}
/** The argv the last fake run recorded. */
function recorded(): string[] {
	assert.ok(fs.existsSync(argvFile), "no fake CLI ran");
	const text = fs.readFileSync(argvFile, "utf8");
	fs.rmSync(argvFile, { force: true });
	return text.split("\n").slice(0, -1);
}
/** The lines of a run log that say the effort was ignored. */
function effortLines(logFile: string): string[] {
	return fs.readFileSync(logFile, "utf8").split("\n").filter((l) => l.includes("effort ignored"));
}

// ---- the table (E4) -------------------------------------------------------

test("EFFORT_LEVELS holds the levels of contract row E4, in order", () => {
	assert.deepEqual(EFFORT_LEVELS.claude, ["low", "medium", "high", "xhigh", "max"]);
	assert.deepEqual(EFFORT_LEVELS.codex, ["low", "medium", "high", "xhigh", "max"]);
	assert.deepEqual(EFFORT_LEVELS.copilot, ["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
	assert.deepEqual(EFFORT_LEVELS.cursor, []);
	assert.deepEqual(EFFORT_LEVELS["free-code"], []);
});

test("effortLevel passes only a level of the runner's own row", () => {
	assert.equal(effortLevel("claude", "high"), "high");
	assert.equal(effortLevel("copilot", "none"), "none");
	for (const bad of [undefined, null, "", "turbo", "High", " high", "high ", "minimal", "high\nx"]) {
		assert.equal(effortLevel("claude", bad), undefined, String(bad));
	}
	assert.equal(effortLevel("claude", 5 as unknown as string), undefined, "a number from a hand-edited hooks.json");
	assert.equal(effortLevel("cursor", "high"), undefined);
	assert.equal(effortLevel("free-code", "high"), undefined);
});

test("effortNote is silent for an absent, empty or usable effort", () => {
	for (const effort of [undefined, null, "", "high"]) assert.equal(effortNote("claude", effort), undefined, String(effort));
});

test("effortNote names the runner and is one line, even for a value with a newline", () => {
	assert.equal(effortNote("claude", "turbo"), '# effort ignored for claude: "turbo" is not one of low, medium, high, xhigh, max\n');
	assert.match(effortNote("cursor", "high") as string, /^# effort ignored for cursor: cursor has no effort flag; its effort goes in the model id\n$/);
	const note = effortNote("codex", "a\nb c") as string;
	assert.equal(note.split("\n").length, 2, "one line plus the newline that ends it");
	assert.ok(note.includes('"a\\nb c"'));
});

test("effortNote clips a long value so the log line stays short", () => {
	const note = effortNote("claude", "x".repeat(500)) as string;
	assert.ok(note.length < 200, `note is ${note.length} characters`);
});

test("noteEffort appends the line to the run log, and nothing for a usable effort", () => {
	const log = path.join(tmp, "note.log");
	fs.writeFileSync(log, "");
	noteEffort("claude", "high", log);
	assert.equal(fs.readFileSync(log, "utf8"), "");
	noteEffort("copilot", "turbo", log);
	assert.equal(fs.readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("# effort ignored for copilot")).length, 1);
});

// ---- claude, copilot, codex: the flag, new and resumed --------------------

test("claude: --effort high once, new and resumed; no line in the log", async () => {
	const fresh = event();
	const res = await runClaude(hook({ effort: "high" }), fresh);
	assert.equal(res.ok, true);
	assert.deepEqual(recorded(), ["-p", "go", "--output-format", "json", "--effort", "high"]);
	assert.deepEqual(effortLines(res.logFile), []);

	const resumed = event("sid-1");
	const res2 = await runClaude(hook({ effort: "high" }), resumed);
	assert.equal(res2.ok, true);
	assert.deepEqual(recorded(), ["--resume", "sid-1", "-p", "go", "--output-format", "json", "--effort", "high"]);
	assert.deepEqual(effortLines(res2.logFile), []);
});

test("copilot: --reasoning-effort high once, new and resumed", async () => {
	const res = await runCopilot(hook({ effort: "high" }), event());
	const fresh = recorded();
	assert.deepEqual(fresh.slice(0, 9), COPILOT_BASE);
	assert.match(fresh[9], /^--session-id=/);
	assert.deepEqual(fresh.slice(10), [...READ_ONLY, "--reasoning-effort", "high"]);
	assert.deepEqual(effortLines(res.logFile), []);

	const res2 = await runCopilot(hook({ effort: "high" }), event(SID));
	assert.deepEqual(recorded(), [...COPILOT_BASE, `--resume=${SID}`, ...READ_ONLY, "--reasoning-effort", "high"]);
	assert.deepEqual(effortLines(res2.logFile), []);
});

test("codex: -c model_reasoning_effort before resume and before --, new and resumed", async () => {
	const res = await runCodex(hook({ effort: "high" }), event());
	assert.deepEqual(recorded(), [...CODEX_BASE, "-c", 'model_reasoning_effort="high"', "--", "go"]);
	assert.deepEqual(effortLines(res.logFile), []);

	const res2 = await runCodex(hook({ effort: "high" }), event(CODEX_ID));
	assert.deepEqual(recorded(), [...CODEX_BASE, "-c", 'model_reasoning_effort="high"', "resume", CODEX_ID, "--", "go"]);
	assert.deepEqual(effortLines(res2.logFile), []);
});

// ---- absent or empty: the argv of today, for all five runners --------------

test("absent and empty effort leave all five runners' arguments unchanged, with no log line", async () => {
	for (const effort of [undefined, ""]) {
		const extra = effort === undefined ? {} : { effort };

		const c = await runClaude(hook(extra), event());
		assert.deepEqual(recorded(), ["-p", "go", "--output-format", "json"]);
		assert.deepEqual(effortLines(c.logFile), []);

		const p = await runCopilot(hook(extra), event(SID));
		assert.deepEqual(recorded(), [...COPILOT_BASE, `--resume=${SID}`, ...READ_ONLY]);
		assert.deepEqual(effortLines(p.logFile), []);

		const x = await runCodex(hook(extra), event());
		assert.deepEqual(recorded(), [...CODEX_BASE, "--", "go"]);
		assert.deepEqual(effortLines(x.logFile), []);

		const u = await runCursor(hook(extra), event());
		assert.deepEqual(recorded(), ["-p", "go", "--output-format", "json", "--trust", "--approve-mcps", "--workspace", CWD]);
		assert.deepEqual(effortLines(u.logFile), []);

		const f = await runFreeCode(hook(extra), event(path.join(bridgeDir(), "sessions", "fixed.jsonl")));
		const sessionFile = path.join(bridgeDir(), "sessions", "fixed.jsonl");
		assert.deepEqual(recorded(), ["-p", "go", "--mode", "json", "--session", sessionFile, "--tools", "read,grep,find,ls", "--no-rag-server"]);
		assert.deepEqual(effortLines(f.logFile), []);
	}
});

// ---- not supported: nothing added, the run goes on, one log line ----------

test("cursor and free-code: a hook effort adds nothing to the argv and the log gets one line", async () => {
	const u = await runCursor(hook({ effort: "high" }), event());
	assert.equal(u.ok, true, "the run goes on");
	assert.deepEqual(recorded(), ["-p", "go", "--output-format", "json", "--trust", "--approve-mcps", "--workspace", CWD]);
	const uLines = effortLines(u.logFile);
	assert.equal(uLines.length, 1);
	assert.ok(uLines[0].includes("cursor"));

	const sessionFile = path.join(bridgeDir(), "sessions", "fixed.jsonl");
	const f = await runFreeCode(hook({ effort: "high" }), event(sessionFile));
	assert.equal(f.ok, true, "the run goes on");
	assert.deepEqual(recorded(), ["-p", "go", "--mode", "json", "--session", sessionFile, "--tools", "read,grep,find,ls", "--no-rag-server"]);
	const fLines = effortLines(f.logFile);
	assert.equal(fLines.length, 1);
	assert.ok(fLines[0].includes("free-code"));
});

test("claude: a level it does not take, a value with spaces and quotes, add nothing; the run goes on; one log line", async () => {
	for (const effort of ["turbo", "high low", 'say "hi"']) {
		const res = await runClaude(hook({ effort }), event());
		assert.equal(res.ok, true, `${effort}: the run goes on`);
		const args = recorded();
		assert.deepEqual(args, ["-p", "go", "--output-format", "json"], effort);
		for (const a of args) assert.ok(!a.includes("turbo") && !a.includes("high low") && !a.includes("say"), `${effort} leaked into ${a}`);
		const lines = effortLines(res.logFile);
		assert.equal(lines.length, 1, effort);
		assert.ok(lines[0].includes("claude"));
	}
});

test("copilot and codex: an unknown level is ignored the same way", async () => {
	const p = await runCopilot(hook({ effort: "turbo" }), event(SID));
	assert.deepEqual(recorded(), [...COPILOT_BASE, `--resume=${SID}`, ...READ_ONLY]);
	assert.equal(effortLines(p.logFile).length, 1);

	const x = await runCodex(hook({ effort: "turbo" }), event(CODEX_ID));
	assert.deepEqual(recorded(), [...CODEX_BASE, "resume", CODEX_ID, "--", "go"]);
	assert.equal(effortLines(x.logFile).length, 1);
});

// ---- Docker: the same argv, after the image ------------------------------

test("docker sandbox: the flag reaches the CLI inside docker run, for claude, copilot and codex", async () => {
	const afterImage = (argv: string[]) => argv.slice(argv.indexOf("img") + 1);

	const c = await runClaude(hook({ effort: "high", sandbox: DOCKER }), event());
	assert.equal(c.ok, true);
	assert.deepEqual(afterImage(recorded()), ["claude", "-p", "go", "--output-format", "json", "--effort", "high"]);

	const p = await runCopilot(hook({ effort: "high", sandbox: DOCKER }), event(SID));
	assert.equal(p.ok, true);
	assert.deepEqual(afterImage(recorded()), ["copilot", ...COPILOT_BASE, `--resume=${SID}`, ...READ_ONLY, "--reasoning-effort", "high"]);

	// The fake codex prints no JSONL turn, so the run is reported as failed; only the argv is under test here.
	await runCodex(hook({ effort: "high", sandbox: DOCKER }), event());
	assert.deepEqual(afterImage(recorded()), ["codex", ...CODEX_BASE, "-c", 'model_reasoning_effort="high"', "--", "go"]);
});
