import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { logsDir, type HookConfig, type PermissionMode } from "../../broker/config.ts";
import type { WebhookEvent } from "../../broker/types.ts";
import { wrapForSandbox } from "./sandbox.ts";
import { renderPrompt, runHidden, runVisible, type RunResult, type SpawnHook, type StartedHook } from "./shared.ts";

export function spawnArgs(prompt: string, session: string | undefined, permissions?: PermissionMode, model?: string) {
	if (session && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(session)) throw new Error("Invalid Codex thread id");
	const writable = permissions === "acceptEdits" || permissions === "auto" || permissions === "dontAsk";
	return [
		"exec",
		"--json",
		"--skip-git-repo-check",
		"--sandbox",
		permissions === "bypassPermissions" ? "danger-full-access" : writable ? "workspace-write" : "read-only",
		...(model ? ["--model", model] : []),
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
): Promise<RunResult> {
	const session = event.headers.sessionid;
	const mode = session ? "resume" : "new";
	const cwd = hook.workdir ?? process.cwd();
	const args = spawnArgs(renderPrompt(hook, event), session, hook.permissionMode, hook.model);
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
	if (hook.visible) return runVisible(run.args, run.binary, cwd, mode, file, onSpawn, onStarted, run.env);
	const stream = fs.createWriteStream(file, { flags: "a" });
	const result = await runHidden(run.args, run.binary, cwd, mode, file, stream, onSpawn, onStarted, run.env);
	if (result.ok) {
		try {
			result.stdout = buildEnvelope(result.stdout ?? "", session);
		} catch {
			result.ok = false;
			result.stderr = "Codex returned an invalid or incomplete turn";
			delete result.stdout;
		}
	}
	return result;
}
