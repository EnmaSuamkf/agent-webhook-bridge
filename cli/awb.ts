#!/usr/bin/env node
/**
 * `awb` — CLI to manage the agent-webhook-bridge broker: register hooks,
 * inspect their status, and fire a local test event without leaving the
 * terminal (PLAN.md section 7, phase 1: "Validar end-to-end con curl").
 */
import * as crypto from "node:crypto";
import { startBroker } from "../broker/daemon.ts";
import {
	type BridgeConfig,
	EFFORT_LEVELS,
	type EffortRunner,
	type HookConfig,
	type HookMode,
	loadConfig,
	PERMISSION_MODES,
	type PermissionMode,
	saveConfig,
} from "../broker/config.ts";
import { listEvents } from "../broker/db.ts";

const VALID_NAME = /^[A-Za-z0-9._-]+$/;

function usage(): void {
	console.log(`Usage: awb <command> [args]

Commands:
  start                                  Run the broker (foreground)
  add <name> [options]                   Register a hook
    --trigger | --queue                  Delivery mode (default: trigger)
    --runner <claude|free-code|cursor|copilot|codex>
                                          Which CLI to spawn for trigger hooks (default: claude).
                                          Shortcut for --consumer spawn:<runner>.
                                          The free-code adapter maps --permission-mode to its
                                          --tools flag set (see below) and resumes sessions by
                                          .jsonl path instead of a claude session uuid.
    --consumer <c>                       Repeatable; default spawn:claude for trigger, queue otherwise.
                                          spawn:<runner> (claude, free-code, cursor, copilot, codex) picks
                                          the CLI to wake.
    --prompt-template <text>             Prompt template for spawned agents ({{payload}}, {{hook}})
    --workdir <dir>                      cwd for spawned agent processes
    --secret <s> | --hmac-secret <s>     Auth secret (random shared secret generated if omitted)
    --permission-mode <mode>             claude --permission-mode for spawned runs (${PERMISSION_MODES.join(", ")}).
                                          Unset by default -- headless runs have no TTY, so any
                                          Write/Edit/Bash the model attempts is auto-denied unless
                                          you opt in here. acceptEdits is the least-risky opt-in.
                                          For --runner free-code this is mapped to --tools:
                                          unset→read,grep,find,ls; acceptEdits→+edit,write;
                                          bypass/auto/dontAsk→+bash; manual/plan→read-only.
                                          For --runner copilot: unset/manual/plan→read-only;
                                          acceptEdits→edits, no shell; auto/dontAsk→all tools
                                          (cwd + /tmp); bypassPermissions→--allow-all.
    --model <id>                         Model id for spawned runs, passed as --model <id>.
                                          Unset (or empty) = the CLI's default model.
    --effort <level>                     Reasoning effort for spawned runs: --effort (claude),
                                          --reasoning-effort (copilot), -c model_reasoning_effort (codex).
                                          Levels, claude and codex: ${EFFORT_LEVELS.claude.join(", ")}.
                                          Levels, copilot: ${EFFORT_LEVELS.copilot.join(", ")}.
                                          Unset (or empty) = the CLI's default. Checked against every
                                          spawn runner of the hook. cursor and free-code take no effort
                                          flag: put the effort in the model id, e.g.
                                          --model 'claude-opus-4-8[effort=high]'.
    --visible                           Run the spawned agent (claude, free-code, cursor, codex or copilot) in a visible
                                          gnome-terminal window (streams live, closes when done)
                                          instead of hidden. Falls back to hidden if
                                          gnome-terminal isn't installed.
  rm <name>                              Remove a hook
  list                                   List hooks
  url <name>                             Show callback URL + auth header
  events [name]                          Show recently recorded events
  test <name> [--body <json>] [--session-id <id>]
                                          POST a local test event to the running broker
                                          (with --session-id, the spawn:claude adapter resumes
                                          that claude session, spawn:free-code resumes the
                                          .jsonl path it points at, spawn:cursor/spawn:copilot
                                          resume the session uuid)
`);
}

function flagValue(args: string[], flag: string): string | undefined {
	const i = args.indexOf(flag);
	if (i === -1 || i === args.length - 1) return undefined;
	return args[i + 1];
}

function flagValues(args: string[], flag: string): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === flag && args[i + 1]) out.push(args[i + 1]);
	}
	return out;
}

/**
 * Why `--effort <level>` cannot be stored on a hook with these consumers, or null
 * when every spawn runner of the hook takes the level. Each runner is checked
 * against its own row of EFFORT_LEVELS, the same table the adapters use.
 */
function effortProblem(effort: string, consumers: string[]): string | null {
	const runners = (Object.keys(EFFORT_LEVELS) as EffortRunner[]).filter((r) => consumers.includes(`spawn:${r}`));
	if (runners.length === 0) {
		return "--effort applies to a spawned run, and this hook has no spawn:<runner> consumer. Add one with --runner claude|codex|copilot, or leave --effort out.";
	}
	for (const runner of runners) {
		const levels = EFFORT_LEVELS[runner];
		if (levels.length === 0) {
			const example = runner === "cursor" ? "claude-opus-4-8[effort=high]" : "<model-id>[effort=high]";
			return `Refused: ${runner} takes no effort flag. Put the effort in the model id instead, for example --model '${example}'.`;
		}
		if (!levels.includes(effort)) {
			return `Invalid --effort '${effort}' for ${runner}. Levels for ${runner}: ${levels.join(", ")}.`;
		}
	}
	return null;
}

function describeHook(name: string, hook: HookConfig, cfg: BridgeConfig): string {
	const url = `http://${cfg.host}:${cfg.port}/hook/${encodeURIComponent(name)}`;
	const publicUrl = cfg.publicBaseUrl
		? `${cfg.publicBaseUrl.replace(/\/$/, "")}/hook/${encodeURIComponent(name)}`
		: null;
	return [
		`Hook '${name}' [${hook.mode}] consumers=${hook.consumers.join(",")}`,
		`Local URL:  ${url}`,
		...(publicUrl ? [`Public URL: ${publicUrl}`] : []),
		hook.secret ? `Header:     X-Webhook-Secret: ${hook.secret}` : "",
		hook.hmacSecret ? "HMAC:       X-Signature: sha256=<hmac-sha256(hmacSecret, rawBody)>" : "",
		hook.workdir ? `Workdir:    ${hook.workdir}` : "",
		hook.permissionMode ? `Permission: ${hook.permissionMode}` : "",
		hook.model ? `Model:      ${hook.model}` : "",
		hook.effort ? `Effort:     ${hook.effort}` : "",
		// Names only: a `NAME=value` entry holds a secret that must not echo to a terminal or scrollback.
		hook.sandbox?.env?.length ? `Sandbox env: ${hook.sandbox.env.map((e) => e.split("=")[0]).join(", ")}` : "",
		hook.visible ? "Visible:    yes (gnome-terminal)" : "",
		hook.promptTemplate ? `Prompt:     ${hook.promptTemplate}` : "",
	]
		.filter(Boolean)
		.join("\n");
}

async function main(): Promise<void> {
	const [, , cmd, ...rest] = process.argv;

	if (!cmd || cmd === "-h" || cmd === "--help") {
		usage();
		return;
	}

	if (cmd === "start") {
		startBroker();
		return;
	}

	const cfg = loadConfig();

	if (cmd === "list") {
		const names = Object.keys(cfg.hooks);
		if (names.length === 0) {
			console.log("No hooks registered. Use `awb add <name>`.");
			return;
		}
		for (const name of names.sort()) console.log(`${describeHook(name, cfg.hooks[name], cfg)}\n`);
		return;
	}

	if (cmd === "add") {
		const name = rest[0];
		if (!name || !VALID_NAME.test(name)) {
			console.error("Invalid or missing name. Allowed: A-Z a-z 0-9 . _ -");
			process.exitCode = 1;
			return;
		}
		const mode: HookMode = rest.includes("--queue") ? "queue" : "trigger";
		const consumers = flagValues(rest, "--consumer");
		let secret = flagValue(rest, "--secret");
		const hmacSecret = flagValue(rest, "--hmac-secret");
		if (!secret && !hmacSecret) secret = crypto.randomBytes(24).toString("hex");
		const promptTemplate = flagValue(rest, "--prompt-template");
		const workdir = flagValue(rest, "--workdir");
		const permissionModeArg = flagValue(rest, "--permission-mode");
		if (permissionModeArg && !PERMISSION_MODES.includes(permissionModeArg as PermissionMode)) {
			console.error(`Invalid --permission-mode '${permissionModeArg}'. Choices: ${PERMISSION_MODES.join(", ")}`);
			process.exitCode = 1;
			return;
		}
		const permissionMode = permissionModeArg as PermissionMode | undefined;
		const model = flagValue(rest, "--model")?.trim();
		const effortAt = rest.indexOf("--effort");
		if (effortAt !== -1 && effortAt === rest.length - 1) {
			console.error(
				`--effort needs a level. Claude and codex: ${EFFORT_LEVELS.claude.join(", ")}. Copilot: ${EFFORT_LEVELS.copilot.join(", ")}.`,
			);
			process.exitCode = 1;
			return;
		}
		const effort = effortAt === -1 ? undefined : rest[effortAt + 1].trim();
		const visible = rest.includes("--visible");
		const runnerArg = flagValue(rest, "--runner");
		const VALID_RUNNERS = ["claude", "free-code", "cursor", "copilot", "codex"] as const;
		if (runnerArg && !VALID_RUNNERS.includes(runnerArg as (typeof VALID_RUNNERS)[number])) {
			console.error(`Invalid --runner '${runnerArg}'. Choices: ${VALID_RUNNERS.join(", ")}`);
			process.exitCode = 1;
			return;
		}
		const runner = runnerArg as (typeof VALID_RUNNERS)[number] | undefined;
		// `--runner` is a shortcut for the spawn consumer on trigger hooks. If the
		// caller passed --consumer explicitly that wins; otherwise pick the spawn
		// consumer for the chosen runner (default claude). It has no effect on
		// --queue hooks, whose default consumer stays "queue".
		const defaultConsumers =
			mode === "trigger" ? [`spawn:${runner ?? "claude"}`] : ["queue"];
		const hookConsumers = consumers.length > 0 ? consumers : defaultConsumers;
		// Refused before anything is written: a wrong level, or a runner without levels, stores nothing.
		if (effort) {
			const problem = effortProblem(effort, hookConsumers);
			if (problem) {
				console.error(problem);
				process.exitCode = 1;
				return;
			}
		}

		const hook: HookConfig = {
			mode,
			consumers: hookConsumers,
			...(secret ? { secret } : {}),
			...(hmacSecret ? { hmacSecret } : {}),
			...(promptTemplate ? { promptTemplate } : {}),
			...(workdir ? { workdir } : {}),
			...(permissionMode ? { permissionMode } : {}),
			...(model ? { model } : {}),
			...(effort ? { effort } : {}),
			...(visible ? { visible } : {}),
		};
		cfg.hooks[name] = hook;
		saveConfig(cfg);
		console.log(describeHook(name, hook, cfg));
		return;
	}

	if (cmd === "rm") {
		const name = rest[0];
		if (!name || !cfg.hooks[name]) {
			console.error(`Hook '${name}' does not exist.`);
			process.exitCode = 1;
			return;
		}
		delete cfg.hooks[name];
		saveConfig(cfg);
		console.log(`Hook '${name}' removed.`);
		return;
	}

	if (cmd === "url") {
		const name = rest[0];
		if (!name || !cfg.hooks[name]) {
			console.error(`Hook '${name}' does not exist.`);
			process.exitCode = 1;
			return;
		}
		console.log(describeHook(name, cfg.hooks[name], cfg));
		return;
	}

	if (cmd === "events") {
		const name = rest[0];
		const events = listEvents(name, 20);
		if (events.length === 0) {
			console.log("No events recorded yet.");
			return;
		}
		for (const e of events) {
			console.log(
				`#${e.id} ${e.hook} [${e.consumer}] ${e.status} received=${e.receivedAt}${e.error ? ` error=${e.error}` : ""}`,
			);
		}
		return;
	}

	if (cmd === "test") {
		const name = rest[0];
		const hook = name ? cfg.hooks[name] : undefined;
		if (!name || !hook) {
			console.error(`Hook '${name}' does not exist.`);
			process.exitCode = 1;
			return;
		}
		const bodyArg = flagValue(rest, "--body") ?? JSON.stringify({ test: true, at: new Date().toISOString() });
		const sessionId = flagValue(rest, "--session-id");
		const url = `http://${cfg.host}:${cfg.port}/hook/${encodeURIComponent(name)}`;
		const headers: Record<string, string> = { "content-type": "application/json" };
		if (hook.secret) headers["x-webhook-secret"] = hook.secret;
		if (hook.hmacSecret) {
			headers["x-signature"] = `sha256=${crypto.createHmac("sha256", hook.hmacSecret).update(bodyArg).digest("hex")}`;
		}
		if (sessionId) headers.sessionid = sessionId;

		try {
			const res = await fetch(url, { method: "POST", headers, body: bodyArg });
			const text = await res.text();
			console.log(`${res.status} ${text}`);
		} catch (err) {
			console.error(`Could not reach broker at ${url}. Is it running (\`awb start\`)? ${String(err)}`);
			process.exitCode = 1;
		}
		return;
	}

	usage();
	process.exitCode = 1;
}

main();
