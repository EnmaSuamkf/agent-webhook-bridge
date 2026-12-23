/** `awb add --model` round-trip: the id lands in hooks.json; missing/empty leaves the key out. */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { spawnSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awb-cli-test-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const awb = path.join(import.meta.dirname, "awb.ts");

function add(...args: string[]) {
	const r = spawnSync(process.execPath, [awb, "add", ...args], {
		env: { ...process.env, AWB_HOME: tmp },
		encoding: "utf8",
	});
	assert.equal(r.status, 0, r.stderr);
	return JSON.parse(fs.readFileSync(path.join(tmp, "hooks.json"), "utf8")).hooks;
}

test("awb add --model writes model to hooks.json", () => {
	assert.equal(add("with-model", "--model", "claude-opus-4-5")["with-model"].model, "claude-opus-4-5");
});

test("awb add without --model omits the key", () => {
	assert.equal("model" in add("no-model")["no-model"], false);
});

test("awb add --model '' is treated as unset", () => {
	assert.equal("model" in add("empty-model", "--model", "")["empty-model"], false);
	assert.equal("model" in add("blank-model", "--model", "  ")["blank-model"], false);
});

// ---- --effort (contract E2 and the awb side of E1) ---------------------------

/** Runs `awb <args>` against the test AWB_HOME and returns its status and output. */
function awbRun(...args: string[]) {
	const r = spawnSync(process.execPath, [awb, ...args], {
		env: { ...process.env, AWB_HOME: tmp },
		encoding: "utf8",
	});
	return { status: r.status, out: r.stdout, err: r.stderr };
}

/** The hooks currently stored in hooks.json (none if the file was never written). */
function storedHooks(): Record<string, Record<string, unknown>> {
	const file = path.join(tmp, "hooks.json");
	return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).hooks : {};
}

test("awb add --effort high stores effort 'high' and awb list prints it", () => {
	const r = awbRun("add", "eff-claude", "--runner", "claude", "--effort", "high");
	assert.equal(r.status, 0, r.err);
	assert.equal(storedHooks()["eff-claude"].effort, "high");
	const list = awbRun("list");
	assert.equal(list.status, 0, list.err);
	assert.match(list.out, /^Effort:\s+high$/m);
});

test("awb add --effort accepts a level of the runner's own row, copilot's 'none' included", () => {
	assert.equal(awbRun("add", "eff-copilot", "--runner", "copilot", "--effort", "none").status, 0);
	assert.equal(storedHooks()["eff-copilot"].effort, "none");
	assert.equal(awbRun("add", "eff-codex", "--runner", "codex", "--effort", "xhigh").status, 0);
	assert.equal(storedHooks()["eff-codex"].effort, "xhigh");
});

test("awb add --effort with a wrong level is refused, lists the levels and stores nothing", () => {
	const r = awbRun("add", "eff-wrong", "--runner", "claude", "--effort", "turbo");
	assert.equal(r.status, 1);
	assert.match(r.err, /Invalid --effort 'turbo' for claude/);
	assert.match(r.err, /low, medium, high, xhigh, max/);
	assert.equal("eff-wrong" in storedHooks(), false);

	const copilot = awbRun("add", "eff-wrong-copilot", "--runner", "copilot", "--effort", "ultra");
	assert.equal(copilot.status, 1);
	assert.match(copilot.err, /Levels for copilot: none, minimal, low, medium, high, xhigh, max/);
	assert.equal("eff-wrong-copilot" in storedHooks(), false);
});

test("awb add --effort on cursor is refused with the model-id example and stores nothing", () => {
	const r = awbRun("add", "eff-cursor", "--runner", "cursor", "--effort", "high");
	assert.equal(r.status, 1);
	assert.match(r.err, /cursor takes no effort flag/);
	assert.match(r.err, /model id/);
	assert.match(r.err, /claude-opus-4-8\[effort=high\]/);
	assert.equal("eff-cursor" in storedHooks(), false);
});

test("awb add --effort on free-code is refused, says the effort goes in the model id, and stores nothing", () => {
	const r = awbRun("add", "eff-free", "--runner", "free-code", "--effort", "high");
	assert.equal(r.status, 1);
	assert.match(r.err, /free-code takes no effort flag/);
	assert.match(r.err, /model id/);
	assert.match(r.err, /\[effort=high\]/);
	assert.equal("eff-free" in storedHooks(), false);
});

test("a cursor consumer next to a claude one still refuses the effort", () => {
	const r = awbRun("add", "eff-mixed", "--consumer", "spawn:claude", "--consumer", "spawn:cursor", "--effort", "high");
	assert.equal(r.status, 1);
	assert.match(r.err, /cursor takes no effort flag/);
	assert.equal("eff-mixed" in storedHooks(), false);
});

test("a queue hook has no runner, so --effort is refused", () => {
	const r = awbRun("add", "eff-queue", "--queue", "--effort", "high");
	assert.equal(r.status, 1);
	assert.match(r.err, /no spawn:<runner> consumer/);
	assert.equal("eff-queue" in storedHooks(), false);
});

test("awb add --effort '' is treated as unset, like --model ''", () => {
	assert.equal(awbRun("add", "eff-empty", "--runner", "claude", "--effort", "").status, 0);
	assert.equal("effort" in storedHooks()["eff-empty"], false);
});

test("awb add --effort with no value is refused", () => {
	const r = awbRun("add", "eff-novalue", "--runner", "claude", "--effort");
	assert.equal(r.status, 1);
	assert.match(r.err, /--effort needs a level/);
	assert.equal("eff-novalue" in storedHooks(), false);
});

test("the usage text documents --effort with each runner's levels and the model-id rule", () => {
	const r = awbRun("--help");
	assert.equal(r.status, 0);
	assert.match(r.out, /--effort <level>/);
	assert.match(r.out, /--reasoning-effort \(copilot\)/);
	assert.match(r.out, /claude and codex: low, medium, high, xhigh, max/);
	assert.match(r.out, /copilot: none, minimal, low, medium, high, xhigh, max/);
	assert.match(r.out, /cursor and free-code take no effort/);
});
