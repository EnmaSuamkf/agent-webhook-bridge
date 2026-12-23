import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { finished } from "node:stream/promises";
import { logsDir, type HookConfig, type PermissionMode } from "../../broker/config.ts";
import type { WebhookEvent } from "../../broker/types.ts";
import { wrapForSandbox } from "./sandbox.ts";
import { effortLevel, noteEffort, renderPrompt, runHidden, runVisible, type PreflightGate, type RunResult, type SpawnHook, type StartedHook } from "./shared.ts";
import { codexUsageLimit } from "./usage-limit.ts";

export function spawnArgs(prompt: string, session: string | undefined, permissions?: PermissionMode, model?: string, effort?: string) {
	if (session && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(session)) throw new Error("Invalid Codex thread id");
	const writable = permissions === "acceptEdits" || permissions === "auto" || permissions === "dontAsk";
	const level = effortLevel("codex", effort);
	return [
		"exec",
		"--json",
		"--skip-git-repo-check",
		"--sandbox",
		permissions === "bypassPermissions" ? "danger-full-access" : writable ? "workspace-write" : "read-only",
		...(model ? ["--model", model] : []),
		// A config override, so it sits before `resume` and before the `--` that ends the options.
		...(level ? ["-c", `model_reasoning_effort="${level}"`] : []),
		...(session ? ["resume", session] : []),
		"--",
		prompt,
	];
}

export function buildEnvelope(stdout: string, expected?: string) {
	let session_id = "",
		result = "",
		completed = false;
	for (const line of stdout.split("\n")) {
		if (!line.trim()) continue;
		const e = JSON.parse(line);
		if (e.type === "thread.started") session_id = e.thread_id;
		if (e.type === "item.completed" && e.item?.type === "agent_message") result = e.item.text;
		if (e.type === "turn.completed") completed = true;
	}
	if (!completed || !session_id || (expected && session_id !== expected) || !result)
		throw new Error("Incomplete or mismatched Codex turn");
	return JSON.stringify({ session_id, result });
}

export async function runCodex(
	hook: HookConfig,
	event: WebhookEvent,
	onSpawn?: SpawnHook,
	onStarted?: StartedHook,
	gate?: PreflightGate,
): Promise<RunResult> {
	const session = event.headers.sessionid;
	const mode = session ? "resume" : "new";
	const cwd = hook.workdir ?? process.cwd();
	const args = spawnArgs(renderPrompt(hook, event), session, hook.permissionMode, hook.model, hook.effort);
	if (hook.sandbox) {
		const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
		hook = {
			...hook,
			sandbox: {
				...hook.sandbox,
				mounts: [...(hook.sandbox.mounts ?? []), home],
				env: [...(hook.sandbox.env ?? []), "CODEX_HOME=" + home],
			},
		};
	}
	const run = wrapForSandbox("codex", args, hook);
	fs.mkdirSync(logsDir(), { recursive: true });
	const file = path.join(logsDir(), event.hook + "-" + Date.now() + ".log");
	noteEffort("codex", hook.effort, file);
	if (hook.visible) return runVisible(run.args, run.binary, cwd, mode, file, onSpawn, onStarted, run.env, gate);
	const stream = fs.createWriteStream(file, { flags: "a" });
	const result = await runHidden(run.args, run.binary, cwd, mode, file, stream, onSpawn, onStarted, run.env, gate);
	// The raw JSONL is kept for the usage-limit check: an incomplete turn that exited 0 loses its stdout below.
	const raw = result.stdout ?? "";
	if (result.ok) {
		try {
			result.stdout = buildEnvelope(raw, session);
		} catch {
			result.ok = false;
			result.stderr = "Codex returned an invalid or incomplete turn";
			delete result.stdout;
		}
	}
	if (!result.ok) {
		// B2: a failed turn that the usage limit stopped, from the JSONL events only. The captured stdout is capped
		// and keeps only its head, so a long turn's last events are missing from it: the whole log is read instead,
		// once the log stream has flushed (runHidden ends it when the process closes).
		await finished(stream).catch(() => undefined);
		const limit = codexUsageLimit(fs.readFileSync(file, "utf8"));
		if (limit) {
			result.failure = limit.failure;
			if (limit.sessionId) result.sessionId = limit.sessionId;
		}
	}
	return result;
}
