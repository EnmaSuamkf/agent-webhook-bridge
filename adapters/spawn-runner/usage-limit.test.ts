/**
 * Tests for usage-limit failures (B2): the per-CLI detectors
 * (adapters/spawn-runner/usage-limit.ts), the `failure` and kept `session_id`
 * on the result callback (broker/dispatch.ts callbackPayload), and the claude,
 * codex and copilot adapters end to end.
 *
 * Where each fixture comes from:
 *  - claude: the phrases "You've hit your session limit", "api_error:rate_limit"
 *    and "Server is temporarily limiting requests (not your usage limit)" are in
 *    the installed Claude Code binary (2.1.355). The envelope with `error:
 *    "rate_limit"` and `api_error_status: 429` and the reset text are the
 *    operator's known case. Other claude fixtures are invented (marked below).
 *  - codex: `usage_limit_exceeded` (codex_error_info) and "You’ve hit your usage
 *    limit" are in the installed codex binary (0.179.0) and in its local rollout
 *    records, which show `try again at` with no zone. The `turn.failed` /
 *    `thread.started` event names are in the binary and the public docs. The
 *    field layout of `turn.failed` is not confirmed against a capture: the
 *    fixtures follow the layout of the rollout's error object.
 *  - copilot: no limit output is confirmed anywhere available, so copilot is NOT
 *    detected (see the comment above runCopilot). Its fixtures are negatives
 *    only: a quota-like failed run, a transient 429, an ordinary error, an
 *    authentication error and a successful run quoting a limit. The JSONL shape
 *    (`assistant.message` with `data.content`, and a `result` line with
 *    `sessionId`) is from the operator's copilot spike notes; the
 *    "Not authenticated" wording is from a local copilot session log. The other
 *    copilot texts are invented, and they are negatives, so they only check
 *    that nothing is reported.
 *
 * No provider is called and no quota is spent: the fake CLIs in PATH print a
 * fixture file and exit with the code the test gives them.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { WebhookEvent } from "../../broker/types.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awb-usage-limit-"));
const bin = path.join(tmp, "bin");
const workdir = path.join(tmp, "work");
fs.mkdirSync(bin);
fs.mkdirSync(workdir);
process.env.AWB_HOME = path.join(tmp, "bridge");
process.env.PATH = `${bin}:${process.env.PATH}`;
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));

// Fake CLI: prints the fixture named by AWB_FAKE_STDOUT and exits with AWB_FAKE_EXIT.
for (const cli of ["claude", "codex", "copilot"]) {
	fs.writeFileSync(path.join(bin, cli), '#!/bin/sh\ncat "$AWB_FAKE_STDOUT"\nexit "$AWB_FAKE_EXIT"\n', { mode: 0o755 });
}

const { claudeUsageLimit, claudeResetsAt, codexUsageLimit } = await import("./usage-limit.ts");
const { runClaude } = await import("./claude.ts");
const { runCodex } = await import("./codex.ts");
const { runCopilot } = await import("./copilot.ts");
const { callbackPayload } = await import("../../broker/dispatch.ts");

const CLAUDE_SESSION = "00000000-0000-4000-8000-0000000000c1";
const CODEX_SESSION = "00000000-0000-4000-8000-0000000000d1";
const LIMIT_TEXT = "You've hit your session limit · resets 5:40pm (Europe/Madrid)";
const CURLY_LIMIT_TEXT = "You’ve hit your usage limit. Upgrade to Pro (https://example.invalid/upgrade).";

// --- Claude fixtures ----------------------------------------------------------------------------

/** The known case: the failed-run envelope (sanitized). */
const claudeLimit = JSON.stringify({
	type: "result",
	is_error: true,
	api_error_status: 429,
	error: "rate_limit",
	result: LIMIT_TEXT,
	session_id: CLAUDE_SESSION,
});
/** A transient 429: same class and status, but the text says it is not the usage limit (wording from the binary). */
const claudeTransient429 = JSON.stringify({
	type: "result",
	is_error: true,
	api_error_status: 429,
	error: "rate_limit",
	result: "Server is temporarily limiting requests (not your usage limit)",
	session_id: CLAUDE_SESSION,
});
/** An authentication error (invented wording). */
const claudeAuth = JSON.stringify({
	type: "result",
	is_error: true,
	api_error_status: 401,
	error: "authentication_failed",
	result: "Authentication failed for this request.",
	session_id: CLAUDE_SESSION,
});
/** An ordinary error (invented wording). */
const claudeOrdinary = JSON.stringify({
	type: "result",
	is_error: true,
	api_error_status: 400,
	error: "invalid_request",
	result: "Prompt is too long for this model.",
	session_id: CLAUDE_SESSION,
});
/** A successful run whose answer is the limit text itself (invented: a run that talks about the limit). */
const claudeSuccessQuoting = JSON.stringify({ type: "result", is_error: false, result: LIMIT_TEXT, session_id: CLAUDE_SESSION });

// --- Codex fixtures (JSONL, as `codex exec --json` writes it) -----------------------------------

const line = (event: unknown): string => JSON.stringify(event);
const codexStart = [line({ type: "thread.started", thread_id: CODEX_SESSION }), line({ type: "turn.started" })];

/** The limit with its structured error info (the error object of the local rollout records). */
const codexLimitStructured = [
	...codexStart,
	line({
		type: "turn.failed",
		error: {
			message: "You’ve hit your usage limit. Upgrade to Pro (https://example.invalid/upgrade) or try again at 4:27 AM.",
			codex_error_info: "usage_limit_exceeded",
		},
	}),
].join("\n");
/** The limit named only in the message (invented layout: the text is the CLI's own). */
const codexLimitTextOnly = [
	...codexStart,
	line({ type: "turn.failed", error: { message: CURLY_LIMIT_TEXT } }),
].join("\n");
/** The error given as a plain string (invented layout). */
const codexLimitStringError = [...codexStart, line({ type: "turn.failed", error: "You’ve hit your usage limit." })].join("\n");
/** A transient rate limit: the error info says so. */
const codexTransient = [
	...codexStart,
	line({ type: "error", message: "Rate limit reached for requests. Try again in 20s.", codex_error_info: "rate_limit_exceeded" }),
	line({ type: "turn.failed", error: { message: "Rate limit reached for requests. Try again in 20s.", codex_error_info: "rate_limit_exceeded" } }),
].join("\n");
/** A spend cap on an API key: not the subscription limit (invented wording). */
const codexSpend = [
	...codexStart,
	line({ type: "turn.failed", error: { message: "You've hit your spend limit for this API key.", codex_error_info: "api_key_spend_limit_exceeded" } }),
].join("\n");
/** An authentication failure (invented wording). */
const codexAuth = [...codexStart, line({ type: "turn.failed", error: { message: "Authentication failed. Sign in again." } })].join("\n");
/** A turn that completed, whose agent text quotes the limit: a success, whatever the text says. */
const codexCompletedQuoting = [
	...codexStart,
	line({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: CURLY_LIMIT_TEXT } }),
	line({ type: "turn.completed", usage: {} }),
].join("\n");
/** A failed turn (context overflow) whose agent text quotes the limit: the failure is not the limit. */
const codexFailedQuoting = [
	...codexStart,
	line({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: CURLY_LIMIT_TEXT } }),
	line({ type: "turn.failed", error: { message: "Context window exceeded." } }),
].join("\n");

// --- Helpers ------------------------------------------------------------------------------------

let fixtureCount = 0;
/** Points the fake CLI at a fixture and sets its exit code. */
function fakeCli(stdout: string, exitCode: number): void {
	const file = path.join(tmp, `fixture-${fixtureCount++}.txt`);
	fs.writeFileSync(file, stdout);
	process.env.AWB_FAKE_STDOUT = file;
	process.env.AWB_FAKE_EXIT = String(exitCode);
}

const hook = (consumer: string) => ({ mode: "trigger", consumers: [consumer], workdir }) as never;
const event = (): WebhookEvent => ({
	hook: "h",
	receivedAt: "2026-01-01T00:00:00.000Z",
	headers: {},
	body: { label: "usage-limit fixture" },
});

/** The clock in Europe/Madrid of an ISO instant, as a person reads it on the limit message. */
function madridClock(iso: string): string {
	return new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Madrid", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
}

// --- Claude: detection --------------------------------------------------------------------------

test("claude: the known limit envelope is a usage_limit failure whose reset is 5:40pm Madrid, the next one after now", () => {
	const now = new Date("2026-12-22T10:00:00Z");
	assert.deepEqual(claudeUsageLimit(claudeLimit, now), { kind: "usage_limit", resetsAt: "2026-12-22T16:40:00.000Z" });
});

test("claude: negatives: a transient 429, an authentication error, an ordinary error and a success quoting the limit are not usage limits", () => {
	const now = new Date("2026-12-22T10:00:00Z");
	assert.equal(claudeUsageLimit(claudeTransient429, now), undefined, "a transient 429 is not the usage limit");
	assert.equal(claudeUsageLimit(claudeAuth, now), undefined, "an authentication error is not the usage limit");
	assert.equal(claudeUsageLimit(claudeOrdinary, now), undefined, "an ordinary error is not the usage limit");
	assert.equal(claudeUsageLimit(claudeSuccessQuoting, now), undefined, "a successful envelope is never a failure");
});

test("claude: stdout that is not one envelope object gives no failure", () => {
	const now = new Date("2026-12-22T10:00:00Z");
	assert.equal(claudeUsageLimit("", now), undefined);
	assert.equal(claudeUsageLimit("not json", now), undefined);
	assert.equal(claudeUsageLimit("[]", now), undefined);
	assert.equal(claudeUsageLimit(JSON.stringify({ ...JSON.parse(claudeLimit), api_error_status: undefined }), now), undefined, "the status is required");
});

// --- Claude: reset instants ---------------------------------------------------------------------

test("claude: the reset rolls to tomorrow once today's time has passed", () => {
	assert.equal(claudeResetsAt(LIMIT_TEXT, new Date("2026-12-22T17:00:00Z")), "2026-12-23T16:40:00.000Z");
});

test("claude: the reset follows summer time (17:40 CEST is 15:40 UTC)", () => {
	assert.equal(claudeResetsAt(LIMIT_TEXT, new Date("2026-07-01T10:00:00Z")), "2026-07-01T15:40:00.000Z");
});

test("claude: a UTC zone is accepted", () => {
	assert.equal(claudeResetsAt("You've hit your session limit · resets 5:40pm (UTC)", new Date("2026-12-22T10:00:00Z")), "2026-12-22T17:40:00.000Z");
});

test("claude: a wall time across a spring-forward gap resolves on the day it exists (03:30 on 2027-03-28)", () => {
	assert.equal(claudeResetsAt("resets 3:30am (Europe/Madrid)", new Date("2027-03-27T12:00:00Z")), "2027-03-28T01:30:00.000Z");
});

test("claude: resetsAt is null without a zone, with an unknown zone, or without am/pm", () => {
	const now = new Date("2026-12-22T10:00:00Z");
	assert.equal(claudeResetsAt("You've hit your session limit · resets 5:40pm", now), null, "no zone");
	assert.equal(claudeResetsAt("You've hit your session limit · resets 5:40pm (Mars/Olympus)", now), null, "unknown zone");
	assert.equal(claudeResetsAt("You've hit your session limit · resets 17:40 (Europe/Madrid)", now), null, "24-hour clock with no am/pm");
});

test("claude: resetsAt is null for an out-of-range hour", () => {
	const now = new Date("2026-12-22T10:00:00Z");
	assert.equal(claudeResetsAt("resets 13:00pm (Europe/Madrid)", now), null);
	assert.equal(claudeResetsAt("resets 0:30am (Europe/Madrid)", now), null);
});

test("claude: resetsAt is null when the wall time does not exist (spring forward) or happens twice (fall back)", () => {
	assert.equal(claudeResetsAt("resets 2:30am (Europe/Madrid)", new Date("2027-03-27T12:00:00Z")), null, "02:30 does not exist on 2027-03-28");
	assert.equal(claudeResetsAt("resets 2:30am (Europe/Madrid)", new Date("2026-10-24T12:00:00Z")), null, "02:30 happens twice on 2026-10-25");
});

// --- Codex: detection ---------------------------------------------------------------------------

test("codex: the structured limit is a usage_limit failure, with no reset time and the thread id kept", () => {
	assert.deepEqual(codexUsageLimit(codexLimitStructured), { failure: { kind: "usage_limit", resetsAt: null }, sessionId: CODEX_SESSION });
});

test("codex: a limit named only in the message, and an error given as a plain string, are usage limits too", () => {
	assert.deepEqual(codexUsageLimit(codexLimitTextOnly), { failure: { kind: "usage_limit", resetsAt: null }, sessionId: CODEX_SESSION });
	assert.deepEqual(codexUsageLimit(codexLimitStringError), { failure: { kind: "usage_limit", resetsAt: null }, sessionId: CODEX_SESSION });
});

test("codex: a terminal failure decides: an earlier usage-limit stream error does not make a later authentication or context failure a usage limit", () => {
	const earlier = line({ type: "error", message: CURLY_LIMIT_TEXT, codex_error_info: "usage_limit_exceeded" });
	const auth = line({ type: "turn.failed", error: { message: "Authentication failed. Sign in again." } });
	assert.equal(codexUsageLimit([...codexStart, earlier, auth].join("\n")), undefined, "authentication failure after an earlier limit");
	const overflow = line({ type: "turn.failed", error: { message: "Context window exceeded." } });
	assert.equal(codexUsageLimit([...codexStart, earlier, overflow].join("\n")), undefined, "context overflow after an earlier limit");
});

test("codex: a stream error is the reason when the turn reported no failure of its own", () => {
	const streamOnly = [...codexStart, line({ type: "error", message: CURLY_LIMIT_TEXT, codex_error_info: "usage_limit_exceeded" })].join("\n");
	assert.deepEqual(codexUsageLimit(streamOnly), { failure: { kind: "usage_limit", resetsAt: null }, sessionId: CODEX_SESSION });
});

test("codex: negatives: a rate limit, a spend cap, an authentication failure, a completed turn quoting the limit and a failed turn quoting it are not usage limits", () => {
	assert.equal(codexUsageLimit(codexTransient), undefined, "a transient rate limit");
	assert.equal(codexUsageLimit(codexSpend), undefined, "a spend cap is not the subscription limit");
	assert.equal(codexUsageLimit(codexAuth), undefined, "an authentication failure");
	assert.equal(codexUsageLimit(codexCompletedQuoting), undefined, "a completed turn is a success, whatever its text");
	assert.equal(codexUsageLimit(codexFailedQuoting), undefined, "the agent quoting the limit is not the failure");
	assert.equal(codexUsageLimit(""), undefined);
});

// --- The callback payload -----------------------------------------------------------------------

test("callbackPayload: a failure reports `failure` and keeps the session; a run without one has no failure field", () => {
	const failed = callbackPayload({
		ok: false,
		mode: "new",
		exitCode: 1,
		logFile: "/tmp/run.log",
		stderr: "limit",
		sessionId: CODEX_SESSION,
		failure: { kind: "usage_limit", resetsAt: null },
	});
	assert.deepEqual(failed, {
		ok: false,
		exitCode: 1,
		mode: "new",
		error: "limit",
		logFile: "/tmp/run.log",
		failure: { kind: "usage_limit", resetsAt: null },
		session_id: CODEX_SESSION,
	});

	const success = callbackPayload({ ok: true, mode: "new", exitCode: 0, logFile: "/tmp/run.log", stdout: JSON.stringify({ result: "done", session_id: "s-1" }) });
	assert.deepEqual(success, { ok: true, exitCode: 0, mode: "new", result: "done", session_id: "s-1" });
	assert.ok(!("failure" in success));
});

test("callbackPayload: a failure field is never sent on a successful run", () => {
	const payload = callbackPayload({
		ok: true,
		mode: "new",
		exitCode: 0,
		logFile: "/tmp/run.log",
		stdout: JSON.stringify({ result: "done", session_id: "s-1" }),
		failure: { kind: "usage_limit", resetsAt: null },
	});
	assert.ok(!("failure" in payload));
});

// --- Adapters, end to end (fake CLIs) -----------------------------------------------------------

test("claude end to end: a failed run stopped by the limit reports failure, keeps session_id, and the existing fields are unchanged", async () => {
	fakeCli(claudeLimit, 1);
	const result = await runClaude(hook("spawn:claude"), event());
	const payload = callbackPayload(result);

	assert.equal(payload.ok, false);
	assert.equal(payload.exitCode, 1);
	assert.equal(payload.mode, "new");
	assert.equal(payload.error, "rate_limit", "the envelope's own error class, as before");
	assert.equal(payload.result, LIMIT_TEXT, "the envelope's result, as before");
	assert.equal(payload.session_id, CLAUDE_SESSION, "the session the CLI reported is kept");
	assert.equal(typeof payload.logFile, "string");
	const failure = payload.failure as { kind: string; resetsAt: string | null };
	assert.equal(failure.kind, "usage_limit");
	assert.equal(madridClock(failure.resetsAt as string), "5:40 PM", "the reset is 5:40pm in Madrid");
});

test("claude end to end: a transient 429 and an ordinary error report no failure field", async () => {
	for (const stdout of [claudeTransient429, claudeOrdinary, claudeAuth]) {
		fakeCli(stdout, 1);
		const payload = callbackPayload(await runClaude(hook("spawn:claude"), event()));
		assert.equal(payload.ok, false);
		assert.ok(!("failure" in payload), `no failure for: ${stdout.slice(0, 60)}`);
	}
});

test("claude end to end: a successful run whose answer quotes the limit reports no failure", async () => {
	fakeCli(claudeSuccessQuoting, 0);
	const payload = callbackPayload(await runClaude(hook("spawn:claude"), event()));
	assert.equal(payload.ok, true);
	assert.equal(payload.result, LIMIT_TEXT);
	assert.ok(!("failure" in payload));
});

test("codex end to end: the limit stopped the turn: failure, and the thread id from thread.started is kept as session_id", async () => {
	fakeCli(codexLimitStructured, 1);
	const payload = callbackPayload(await runCodex(hook("spawn:codex"), event()));
	assert.equal(payload.ok, false);
	assert.equal(payload.exitCode, 1);
	assert.equal(payload.mode, "new");
	assert.equal(payload.session_id, CODEX_SESSION);
	assert.deepEqual(payload.failure, { kind: "usage_limit", resetsAt: null });
});

test("codex end to end: an incomplete turn that exited 0 still reports the limit (the raw JSONL is checked before it is dropped)", async () => {
	fakeCli(codexLimitStructured, 0);
	const payload = callbackPayload(await runCodex(hook("spawn:codex"), event()));
	assert.equal(payload.ok, false, "an incomplete turn is not ok");
	assert.equal(payload.session_id, CODEX_SESSION);
	assert.deepEqual(payload.failure, { kind: "usage_limit", resetsAt: null });
});

test("codex end to end: a long turn's final usage-limit failure is still reported (the captured stdout is capped, so the log is read)", async () => {
	const filler = line({ type: "item.completed", item: { id: "item_filler", type: "agent_message", text: "x".repeat(1024) } });
	const lines = [...codexStart];
	for (let i = 0; i < 5200; i++) lines.push(filler);
	lines.push(line({ type: "turn.failed", error: { message: CURLY_LIMIT_TEXT, codex_error_info: "usage_limit_exceeded" } }));
	const output = lines.join("\n") + "\n";
	assert.ok(output.length > 4 * 1024 * 1024, "the output is larger than the captured stdout cap");
	fakeCli(output, 1);
	const payload = callbackPayload(await runCodex(hook("spawn:codex"), event()));
	assert.equal(payload.ok, false);
	assert.equal(payload.session_id, CODEX_SESSION, "the thread id from the head of the stream is kept");
	assert.deepEqual(payload.failure, { kind: "usage_limit", resetsAt: null }, "the failure at the tail is reported");
});

test("codex end to end: a rate-limited turn and a completed turn quoting the limit report no failure field", async () => {
	fakeCli(codexTransient, 1);
	assert.ok(!("failure" in callbackPayload(await runCodex(hook("spawn:codex"), event()))), "transient rate limit");

	fakeCli(codexCompletedQuoting, 0);
	const payload = callbackPayload(await runCodex(hook("spawn:codex"), event()));
	assert.equal(payload.ok, true);
	assert.ok(!("failure" in payload), "completed turn");
});

test("copilot end to end (not detected): a failed run whose output names a premium-request quota has no failure field, and its existing callback fields are unchanged", async () => {
	const output = "You have exceeded your premium request allowance.\n";
	fakeCli(output, 1);
	const { logFile, ...payload } = callbackPayload(await runCopilot(hook("spawn:copilot"), event()));
	assert.equal(typeof logFile, "string", "the failed run still carries its log file, as before");
	assert.deepEqual(payload, { ok: false, exitCode: 1, mode: "new", result: output });
	assert.ok(!("failure" in payload), "copilot's limit output is not confirmed, so nothing is detected");
});

test("copilot end to end (not detected): a transient 429, an ordinary error, an authentication error and a successful run quoting a limit have no failure field", async () => {
	const failed = [
		"Error: 429 Too Many Requests. Please retry in a moment.\n", // invented wording: a transient 429
		"Error: prompt is too long for this model.\n", // invented wording: an ordinary error
		"Error: Not authenticated. Run copilot login.\n", // authentication: "Not authenticated" is in a local session log
	];
	for (const output of failed) {
		fakeCli(output, 1);
		const payload = callbackPayload(await runCopilot(hook("spawn:copilot"), event()));
		assert.equal(payload.ok, false);
		assert.ok(!("failure" in payload), `no failure for: ${output.slice(0, 40)}`);
	}

	// A successful copilot run whose answer names the limit: JSONL as the spike notes describe it.
	const success = [
		line({ type: "assistant.message", data: { content: "You've hit your usage limit. Upgrade your plan.", toolRequests: [] } }),
		line({ type: "result", sessionId: "00000000-0000-4000-8000-0000000000e1", exitCode: 0 }),
	].join("\n");
	fakeCli(success, 0);
	const ok = callbackPayload(await runCopilot(hook("spawn:copilot"), event()));
	assert.equal(ok.ok, true);
	assert.equal(ok.result, "You've hit your usage limit. Upgrade your plan.");
	assert.equal(ok.session_id, "00000000-0000-4000-8000-0000000000e1");
	assert.ok(!("failure" in ok), "a successful run is never a failure, whatever its text");
});
