import test from "node:test";
import assert from "node:assert/strict";
import { spawnArgs, buildEnvelope } from "./codex.ts";
const id = "01234567-aaaa-bbbb-cccc-0123456789ab";
test("codex permissions, model and resume", () => {
	assert.ok(spawnArgs("x", undefined).includes("read-only"));
	assert.deepEqual(spawnArgs("--help", id, "acceptEdits", "gpt-5").slice(-7), [
		"workspace-write",
		"--model",
		"gpt-5",
		"resume",
		id,
		"--",
		"--help",
	]);
	assert.throws(() => spawnArgs("x", "--last"));
});
test("codex keeps final answer and rejects incomplete or switched threads", () => {
	const json = [
		{ type: "thread.started", thread_id: id },
		{ type: "item.completed", item: { type: "agent_message", text: "Done" } },
	]
		.map((e) => JSON.stringify(e))
		.join("\n");
	assert.throws(() => buildEnvelope(json));
	const done = json + '\n{"type":"turn.completed"}';
	assert.deepEqual(JSON.parse(buildEnvelope(done, id)), { session_id: id, result: "Done" });
	assert.throws(() => buildEnvelope(done, "wrong"));
});

test("Codex only grants full access when explicitly selected", () => {
	for (const mode of [undefined, "manual", "plan"] as const) assert.ok(spawnArgs("test", undefined, mode).includes("read-only"));
	for (const mode of ["acceptEdits", "auto", "dontAsk"] as const)
		assert.ok(spawnArgs("test", undefined, mode).includes("workspace-write"));
	assert.ok(spawnArgs("test", undefined, "bypassPermissions").includes("danger-full-access"));
});

test("codex effort is a -c override before resume and before --, new and resumed", () => {
	assert.deepEqual(spawnArgs("go", undefined, undefined, undefined, "high"), [
		"exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", "-c", 'model_reasoning_effort="high"', "--", "go",
	]);
	assert.deepEqual(spawnArgs("go", id, undefined, undefined, "high"), [
		"exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", "-c", 'model_reasoning_effort="high"', "resume", id, "--", "go",
	]);
});

test("codex without an effort is exactly the argv of today, and a non-level adds nothing", () => {
	for (const effort of [undefined, "", "turbo", 'x" --sandbox "danger-full-access']) {
		assert.deepEqual(spawnArgs("go", undefined, undefined, undefined, effort), [
			"exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", "--", "go",
		]);
	}
});
