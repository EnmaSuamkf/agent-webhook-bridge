// QA for the per-hook reasoning effort: contract E1 (a hook's `effort` reaches each CLI's flag),
// E2 (the capability) and the awb side (`awb add --effort`), cases C1-C9.
//
// It starts its OWN broker (broker/daemon.ts from this repo, or QA_BRIDGE_DIR) on a free port that
// is never a live port (8890, 8893, 8993, 8994), with a temporary AWB_HOME, a temporary HOME and
// temporary folders, and fake claude, copilot, codex, agent (Cursor), free-code and docker binaries
// first on PATH. The fakes record their arguments in their workdir and print a marker; no provider
// is called and no quota is spent. C9 runs the installed claude, copilot and codex with --help only,
// from the temporary HOME. It stops only the processes it started (by PID) and deletes its
// temporary folders.
//
// Prints one PASS or FAIL line per case, then `QA SUMMARY planned=9 passed=<n> failed=<n>`, writes
// results.json next to this file, and exits non-zero on any failure. When QA_AWB_URL is set (the QA
// stack), C7 also checks that the broker there lists the capabilities.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as netServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const here = dirname(fileURLToPath(import.meta.url))
const bridge = resolve(process.env.QA_BRIDGE_DIR || join(here, '..', '..'))
const LIVE_PORTS = new Set([8890, 8893, 8993, 8994])
const PLANNED = 9
const SECRET = 'qa-secret' // invented
const DONE = 'QA-FAKE-DONE'
const IMAGE = 'qa-agent-image'
const CLAUDE_SID = 'qa-claude-session'
const COPILOT_SID = '6f1c2f0e-3b7a-4c55-9a39-0d6c1e8b7a42'
const CODEX_SID = '01234567-aaaa-bbbb-cccc-0123456789ab'
const CAPABILITIES = ['preflight', 'failure_kind', 'effort']
const ORIGINAL_PATH = process.env.PATH || ''
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// The temporary folder name avoids the word "effort": the run logs carry their workdir paths, and
// the checks below look for effort lines.
const tmp = mkdtempSync(join(tmpdir(), 'awb-qa-bridge-cases-'))
const home = join(tmp, 'awb') // AWB_HOME of the broker
const cliHome = join(tmp, 'awb-cli') // AWB_HOME of the awb command line (C8)
const userHome = join(tmp, 'home') // HOME of the broker, its agents and the --help runs (C9)
const bin = join(tmp, 'bin')
const brokerLog = join(tmp, 'broker.log')
const FREE_SESSION_FILE = join(home, 'sessions', 'qa-free.jsonl')
for (const dir of [home, cliHome, userHome, bin, join(tmp, 'wd')]) mkdirSync(dir, { recursive: true })

const children = [] // every child process this script starts, stopped by PID at the end
const cases = []
let broker = null
let brokerPort = 0

// --- Fake agent CLIs -----------------------------------------------------------------------------
// Each run writes its argv (one argument per line) to args-<pid>.txt in its workdir, prints the
// marker and exits 0. The broker's run log therefore ends with the marker once the run is over.
const FAKE_CLI = [
	'#!/bin/sh',
	'# QA fake agent CLI: records its argv in its workdir, prints a marker and exits 0. No provider is called.',
	'printf \'%s\\n\' "$@" > "$PWD/args-$$.txt"',
	`echo ${DONE}`,
	'exit 0',
	'',
].join('\n')
for (const name of ['claude', 'copilot', 'codex', 'agent', 'free-code', 'docker']) writeFileSync(join(bin, name), FAKE_CLI, { mode: 0o755 })

// --- Small helpers ------------------------------------------------------------------------------

// `actual` is what the check saw (an argv, a log line, a status), whether it passed or not, so the report can show it.
const check = (name, ok, detail = '') => ({ name, ok: Boolean(ok), actual: String(detail), detail: ok ? '' : String(detail) })
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const countOf = (args, x) => args.filter((a) => a === x).length
/** The `# effort ignored …` lines of a run log. */
const effortNotes = (log) => log.split('\n').filter((l) => l.startsWith('# effort ignored'))

function freePort() {
	return new Promise((resolvePort, reject) => {
		const probe = netServer()
		probe.on('error', reject)
		probe.listen(0, '127.0.0.1', () => {
			const port = probe.address().port
			probe.close(() => (LIVE_PORTS.has(port) ? resolvePort(freePort()) : resolvePort(port)))
		})
	})
}

async function waitFor(cond, what, ms = 15000) {
	const end = Date.now() + ms
	while (!(await cond())) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
		await delay(25)
	}
}

const alive = (pid) => {
	try {
		process.kill(pid, 0)
		return true
	} catch (err) {
		return err.code === 'EPERM'
	}
}

async function stopPid(pid) {
	try {
		process.kill(pid, 'SIGTERM')
	} catch {
		return
	}
	for (let i = 0; i < 30; i++) {
		if (!alive(pid)) return
		await delay(100)
	}
	try {
		process.kill(pid, 'SIGKILL')
	} catch {
		// already gone
	}
}

const brokerUrl = (path) => `http://127.0.0.1:${brokerPort}${path}`

/** A workdir of its own for one hook: runs of different hooks never share a lock or an argv file. */
function wd(name) {
	const dir = join(tmp, 'wd', name)
	mkdirSync(dir, { recursive: true })
	return dir
}

/** Overwrites hooks.json. The broker re-reads it on every request, so the next submit sees it. */
function writeHooks(hooks) {
	writeFileSync(
		join(home, 'hooks.json'),
		JSON.stringify({ host: '127.0.0.1', port: brokerPort, maxBodyBytes: 1000000, publicBaseUrl: null, hooks }, null, 2),
		{ mode: 0o600 },
	)
}

function hookFor(name, consumer, { effort, sandbox } = {}) {
	const hook = { mode: 'trigger', secret: SECRET, consumers: [consumer], workdir: wd(name), promptTemplate: 'go' }
	if (effort !== undefined) hook.effort = effort
	if (sandbox) hook.sandbox = sandbox
	return hook
}

/** The argv of each agent run recorded in the hook's workdir, one array per run. */
function argvRuns(name) {
	return readdirSync(wd(name))
		.filter((f) => /^args-\d+\.txt$/.test(f))
		.map((f) => readFileSync(join(wd(name), f), 'utf8').split('\n').slice(0, -1))
}

/** The run log of the hook's (only) run, or null before it exists. */
function logOf(name) {
	const dir = join(home, 'logs')
	if (!existsSync(dir)) return null
	const pattern = new RegExp(`^${name}-\\d+\\.log$`)
	const last = readdirSync(dir).filter((f) => pattern.test(f)).sort().at(-1)
	return last ? { path: join(dir, last), text: readFileSync(join(dir, last), 'utf8') } : null
}

/**
 * Registers the hook with the given effort, submits one event, and waits until the agent has run
 * and printed its marker. Returns the argv the fake received and the run log.
 */
async function runAgent(name, consumer, { effort, sandbox, sessionId } = {}) {
	writeHooks({ [name]: hookFor(name, consumer, { effort, sandbox }) })
	const headers = { 'content-type': 'application/json', 'x-webhook-secret': SECRET }
	if (sessionId) headers.sessionid = sessionId
	const res = await fetch(brokerUrl(`/hook/${name}`), { method: 'POST', headers, body: '{}' })
	if (res.status !== 200) throw new Error(`the broker answered ${res.status} to a submit`)
	await waitFor(() => logOf(name)?.text.includes(DONE) ?? false, `the run of ${name} to finish`)
	const runs = argvRuns(name)
	if (runs.length !== 1) throw new Error(`${name}: ${runs.length} agent runs recorded, expected 1`)
	return { argv: runs[0], log: logOf(name).text }
}

// --- The child broker ----------------------------------------------------------------------------

async function startBroker() {
	writeHooks({})
	const out = openSync(brokerLog, 'a')
	broker = spawn(process.execPath, [join(bridge, 'broker', 'daemon.ts')], {
		cwd: bridge,
		env: { ...process.env, AWB_HOME: home, HOME: userHome, PATH: `${bin}:${ORIGINAL_PATH}`, CURSOR_MCP_WARMUP_MS: '0' },
		stdio: ['ignore', out, out],
	})
	closeSync(out)
	children.push(broker)
	await waitFor(
		async () => {
			try {
				return (await fetch(brokerUrl('/health'))).ok
			} catch {
				return false
			}
		},
		'the broker to listen',
		20000,
	)
}

// The arguments the runners get with no effort (what the broker builds today), per runner.
const ROOT = ['-p', 'go', '--output-format', 'json']
const COPILOT_BASE = ['-p', 'go', '--output-format', 'json', '--stream', 'off', '--no-auto-update', '--no-color', '--no-ask-user']
const READ_ONLY = ['--available-tools=view,grep,glob', '--deny-tool=write', '--deny-tool=shell']
const CODEX_BASE = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only']
const cursorArgs = (name) => ['-p', 'go', '--output-format', 'json', '--trust', '--approve-mcps', '--workspace', wd(name)]
const freeArgs = () => ['-p', 'go', '--mode', 'json', '--session', FREE_SESSION_FILE, '--tools', 'read,grep,find,ls', '--no-rag-server']

// --- The cases -----------------------------------------------------------------------------------

/** C1: claude gets --effort high once, for a new and for a resumed session. */
async function C1() {
	const checks = []
	const fresh = await runAgent('c1-claude-new', 'spawn:claude', { effort: 'high' })
	checks.push(check('new session: argv is exactly -p go --output-format json --effort high', same(fresh.argv, [...ROOT, '--effort', 'high']), JSON.stringify(fresh.argv)))
	const resumed = await runAgent('c1-claude-resumed', 'spawn:claude', { effort: 'high', sessionId: CLAUDE_SID })
	checks.push(check('resumed session: argv is exactly --resume <id> ... --effort high', same(resumed.argv, ['--resume', CLAUDE_SID, ...ROOT, '--effort', 'high']), JSON.stringify(resumed.argv)))
	const counts = `--effort: ${countOf(fresh.argv, '--effort')} new, ${countOf(resumed.argv, '--effort')} resumed`
	checks.push(check('--effort appears exactly once in each run', countOf(fresh.argv, '--effort') === 1 && countOf(resumed.argv, '--effort') === 1, counts))
	return checks
}

/** C2: copilot gets --reasoning-effort high once, for a new and for a resumed session. */
async function C2() {
	const checks = []
	const fresh = await runAgent('c2-copilot-new', 'spawn:copilot', { effort: 'high' })
	const sid = fresh.argv[9] ?? ''
	checks.push(
		check(
			'new session: copilot base, a fresh --session-id, read-only tools, then --reasoning-effort high',
			same(fresh.argv.slice(0, 9), COPILOT_BASE) && sid.startsWith('--session-id=') && UUID_RE.test(sid.slice('--session-id='.length)) && same(fresh.argv.slice(10), [...READ_ONLY, '--reasoning-effort', 'high']),
			JSON.stringify(fresh.argv),
		),
	)
	const resumed = await runAgent('c2-copilot-resumed', 'spawn:copilot', { effort: 'high', sessionId: COPILOT_SID })
	checks.push(check('resumed session: argv is exactly --resume=<id> ... --reasoning-effort high', same(resumed.argv, [...COPILOT_BASE, `--resume=${COPILOT_SID}`, ...READ_ONLY, '--reasoning-effort', 'high']), JSON.stringify(resumed.argv)))
	const counts = `--reasoning-effort: ${countOf(fresh.argv, '--reasoning-effort')} new, ${countOf(resumed.argv, '--reasoning-effort')} resumed`
	checks.push(check('--reasoning-effort appears exactly once in each run', countOf(fresh.argv, '--reasoning-effort') === 1 && countOf(resumed.argv, '--reasoning-effort') === 1, counts))
	return checks
}

/** C3: codex gets -c model_reasoning_effort="high" before resume and before --, new and resumed. */
async function C3() {
	const checks = []
	const fresh = await runAgent('c3-codex-new', 'spawn:codex', { effort: 'high' })
	checks.push(check('new session: argv is exactly ... -c model_reasoning_effort="high" -- go', same(fresh.argv, [...CODEX_BASE, '-c', 'model_reasoning_effort="high"', '--', 'go']), JSON.stringify(fresh.argv)))
	const resumed = await runAgent('c3-codex-resumed', 'spawn:codex', { effort: 'high', sessionId: CODEX_SID })
	checks.push(check('resumed session: argv is exactly ... -c model_reasoning_effort="high" resume <id> -- go', same(resumed.argv, [...CODEX_BASE, '-c', 'model_reasoning_effort="high"', 'resume', CODEX_SID, '--', 'go']), JSON.stringify(resumed.argv)))
	const counts = `-c: ${countOf(fresh.argv, '-c')} new, ${countOf(resumed.argv, '-c')} resumed`
	checks.push(check('-c appears exactly once in each run', countOf(fresh.argv, '-c') === 1 && countOf(resumed.argv, '-c') === 1, counts))
	return checks
}

/** C4: with the field absent or empty, every runner gets the arguments it gets today, and the log has no effort line. */
async function C4() {
	const checks = []
	const runners = [
		{ runner: 'claude', consumer: 'spawn:claude', sessionId: undefined, expect: () => ROOT },
		{ runner: 'copilot', consumer: 'spawn:copilot', sessionId: COPILOT_SID, expect: () => [...COPILOT_BASE, `--resume=${COPILOT_SID}`, ...READ_ONLY] },
		{ runner: 'codex', consumer: 'spawn:codex', sessionId: undefined, expect: () => [...CODEX_BASE, '--', 'go'] },
		{ runner: 'cursor', consumer: 'spawn:cursor', sessionId: undefined, expect: (name) => cursorArgs(name) },
		{ runner: 'free-code', consumer: 'spawn:free-code', sessionId: FREE_SESSION_FILE, expect: () => freeArgs() },
	]
	for (const { runner, consumer, sessionId, expect } of runners) {
		for (const [label, effort] of [['absent', undefined], ['empty', '']]) {
			const name = `c4-${runner}-${label}`
			const run = await runAgent(name, consumer, { effort, sessionId })
			checks.push(check(`${runner}, effort ${label}: arguments are the ones of today`, same(run.argv, expect(name)), JSON.stringify(run.argv)))
			// Any line that mentions effort, not only the `# effort ignored` note: an absent effort must leave no trace.
			const effortLines = run.log.split('\n').filter((l) => /effort/i.test(l))
			checks.push(check(`${runner}, effort ${label}: no effort in the arguments, no line about effort in the log`, !run.argv.some((a) => a.includes('effort')) && effortLines.length === 0, JSON.stringify(effortLines)))
		}
	}
	return checks
}

/** C5: cursor and free-code, an unknown level, and a value with spaces and quotes add nothing; the run goes on; one log line. */
async function C5() {
	const checks = []
	const cursor = await runAgent('c5-cursor-high', 'spawn:cursor', { effort: 'high' })
	checks.push(check('cursor with high: arguments are unchanged', same(cursor.argv, cursorArgs('c5-cursor-high')), JSON.stringify(cursor.argv)))
	checks.push(check('cursor with high: the run went on, and the log has one effort line naming cursor', effortNotes(cursor.log).length === 1 && effortNotes(cursor.log)[0].includes('cursor'), JSON.stringify(effortNotes(cursor.log))))

	const free = await runAgent('c5-free-high', 'spawn:free-code', { effort: 'high', sessionId: FREE_SESSION_FILE })
	checks.push(check('free-code with high: arguments are unchanged', same(free.argv, freeArgs()), JSON.stringify(free.argv)))
	checks.push(check('free-code with high: the run went on, and the log has one effort line naming free-code', effortNotes(free.log).length === 1 && effortNotes(free.log)[0].includes('free-code'), JSON.stringify(effortNotes(free.log))))

	const unknown = await runAgent('c5-claude-turbo', 'spawn:claude', { effort: 'turbo' })
	checks.push(check('claude with turbo: arguments are unchanged', same(unknown.argv, ROOT), JSON.stringify(unknown.argv)))
	checks.push(check('claude with turbo: the run went on, and the log has one effort line naming claude', effortNotes(unknown.log).length === 1 && effortNotes(unknown.log)[0].includes('claude'), JSON.stringify(effortNotes(unknown.log))))

	const spaced = await runAgent('c5-claude-spaced', 'spawn:claude', { effort: 'high low "x"' })
	checks.push(check('claude with spaces and quotes: no part of the value is in the arguments', same(spaced.argv, ROOT), JSON.stringify(spaced.argv)))
	const spacedNotes = effortNotes(spaced.log)
	checks.push(check('claude with spaces and quotes: the run went on, and the log has one effort line naming claude', spacedNotes.length === 1 && spacedNotes[0].includes('claude'), JSON.stringify(spacedNotes)))
	return checks
}

/** C6: the flag reaches the CLI's arguments inside docker run, for claude, copilot and codex. */
async function C6() {
	const checks = []
	const sandbox = { kind: 'docker', image: IMAGE }
	const insideImage = (argv) => (argv.indexOf(IMAGE) > 0 ? argv.slice(argv.indexOf(IMAGE) + 1) : null)

	const claude = await runAgent('c6-claude-new', 'spawn:claude', { effort: 'high', sandbox })
	checks.push(check('claude in docker: docker run, and the CLI after the image has --effort high', claude.argv[0] === 'run' && same(insideImage(claude.argv), ['claude', ...ROOT, '--effort', 'high']), JSON.stringify(claude.argv)))

	const copilot = await runAgent('c6-copilot-resumed', 'spawn:copilot', { effort: 'high', sandbox, sessionId: COPILOT_SID })
	checks.push(check('copilot in docker: docker run, and the CLI after the image has --reasoning-effort high', copilot.argv[0] === 'run' && same(insideImage(copilot.argv), ['copilot', ...COPILOT_BASE, `--resume=${COPILOT_SID}`, ...READ_ONLY, '--reasoning-effort', 'high']), JSON.stringify(copilot.argv)))

	const codex = await runAgent('c6-codex-resumed', 'spawn:codex', { effort: 'high', sandbox, sessionId: CODEX_SID })
	checks.push(check('codex in docker: docker run, and the CLI after the image has -c model_reasoning_effort="high" before resume', codex.argv[0] === 'run' && same(insideImage(codex.argv), ['codex', ...CODEX_BASE, '-c', 'model_reasoning_effort="high"', 'resume', CODEX_SID, '--', 'go']), JSON.stringify(codex.argv)))
	return checks
}

/** C7: /health lists preflight, failure_kind and effort; the QA stack too when QA_AWB_URL is set. */
async function C7() {
	const checks = []
	const health = await (await fetch(brokerUrl('/health'))).json()
	checks.push(check('/health: ok, and capabilities are preflight, failure_kind and effort, in that order', health.ok === true && same(health.capabilities, CAPABILITIES), `GET ${brokerUrl('/health')} -> ${JSON.stringify(health)}`))
	if (process.env.QA_AWB_URL) {
		const base = process.env.QA_AWB_URL.replace(/\/$/, '')
		const stack = await fetch(`${base}/health`).then((r) => r.json()).catch((err) => ({ error: String(err) }))
		checks.push(check('QA stack: /health lists the capabilities (QA_AWB_URL)', same(stack.capabilities, CAPABILITIES), `GET ${base}/health -> ${JSON.stringify(stack)}`))
	}
	return checks
}

/** C8: awb add --effort stores and lists; a wrong level and cursor or free-code are refused and store nothing. */
async function C8() {
	const checks = []
	const hooksFile = join(cliHome, 'hooks.json')
	const awb = (...args) => {
		const r = spawnSync(process.execPath, [join(bridge, 'cli', 'awb.ts'), ...args], {
			env: { ...process.env, AWB_HOME: cliHome, HOME: userHome },
			encoding: 'utf8',
			timeout: 20000,
		})
		return { status: r.status, out: r.stdout ?? '', err: r.stderr ?? '' }
	}

	const added = awb('add', 'c8-ok', '--runner', 'claude', '--effort', 'high')
	checks.push(check('awb add --effort high exits 0', added.status === 0, `$ awb add c8-ok --runner claude --effort high -> exit ${added.status}${added.err ? `; ${added.err.trim()}` : ''}`))
	const stored = existsSync(hooksFile) ? JSON.parse(readFileSync(hooksFile, 'utf8')).hooks['c8-ok'] : undefined
	checks.push(check('hooks.json stores effort "high" on the hook', stored?.effort === 'high', `hooks.json: "c8-ok": ${JSON.stringify(stored)}`))
	const listed = awb('list')
	checks.push(check('awb list prints the effort', listed.status === 0 && /^Effort:\s+high$/m.test(listed.out), `$ awb list -> ${listed.out.split('\n').filter((l) => /^(Hook|Effort)/.test(l)).join(' | ')}`))

	const refusals = [
		['an unknown level for claude', ['add', 'c8-turbo', '--runner', 'claude', '--effort', 'turbo'], 'low, medium, high, xhigh, max'],
		['--runner cursor --effort high', ['add', 'c8-cursor', '--runner', 'cursor', '--effort', 'high'], 'model id'],
		['--runner free-code --effort high', ['add', 'c8-free', '--runner', 'free-code', '--effort', 'high'], 'model id'],
	]
	for (const [label, args, needle] of refusals) {
		const before = readFileSync(hooksFile, 'utf8')
		const r = awb(...args)
		checks.push(check(`${label}: refused with a useful message, exit 1`, r.status === 1 && r.err.includes(needle), `$ awb ${args.join(' ')} -> exit ${r.status}; ${r.err.trim()}`))
		const after = readFileSync(hooksFile, 'utf8')
		checks.push(check(`${label}: stores nothing`, after === before, after === before ? `hooks.json unchanged (${before.length} bytes)` : 'hooks.json changed'))
	}
	return checks
}

/** The first executable of this name on the original PATH (the fakes are not on it), or null. */
function realBinary(name) {
	const r = spawnSync('sh', ['-c', `command -v ${name}`], { env: { ...process.env, PATH: ORIGINAL_PATH }, encoding: 'utf8' })
	return r.status === 0 ? r.stdout.trim() : null
}

/** C9: the installed claude, copilot and codex know the flags (help output only, no run). */
async function C9() {
	const checks = []
	const env = { ...process.env, HOME: userHome, CODEX_HOME: join(userHome, '.codex'), PATH: ORIGINAL_PATH }
	// The flag must be listed as a whole token (not a prefix of another flag, such as --config-file), and the help must exit 0.
	const help = (label, name, args, flag) => {
		const path = realBinary(name)
		if (!path) {
			checks.push(check(`${label} --help: the CLI is installed`, false, `${name} is not on PATH`))
			return
		}
		const r = spawnSync(path, args, { env, encoding: 'utf8', timeout: 20000 })
		const text = `${r.stdout ?? ''}${r.stderr ?? ''}`
		const listed = new RegExp(`(^|[\\s,|])${flag}(?![\\w-])`, 'm').test(text)
		checks.push(check(`${label} --help exits 0 and lists ${flag}`, r.status === 0 && listed, `$ ${path} ${args.join(' ')} -> exit ${r.status}; ${text.slice(0, 200)}`))
	}
	help('claude', 'claude', ['--help'], '--effort')
	help('copilot', 'copilot', ['--help'], '--reasoning-effort')
	help('codex exec', 'codex', ['exec', '--help'], '--config')
	return checks
}

const CASES = [
	['C1', 'claude: --effort high once, for a new and a resumed session', C1],
	['C2', 'copilot: --reasoning-effort high once, for a new and a resumed session', C2],
	['C3', 'codex: -c model_reasoning_effort="high" before resume and before --, new and resumed', C3],
	['C4', 'no effort: absent or empty leaves all five runners unchanged, and the log has no effort line', C4],
	['C5', 'not supported: cursor, free-code, an unknown level and spaces and quotes add nothing; the run goes on; one log line', C5],
	['C6', 'docker sandbox: the flag reaches the CLI arguments inside docker run, for claude, copilot and codex', C6],
	['C7', '/health lists preflight, failure_kind and effort (and the QA stack when QA_AWB_URL is set)', C7],
	['C8', 'awb add --effort high is stored and listed; a wrong level and cursor or free-code are refused and store nothing', C8],
	['C9', 'the installed claude, copilot and codex --help know --effort, --reasoning-effort and --config', C9],
]

/**
 * The number of checks each case must run. A case that ends early, or skips a check, fails: "not tested" is not a pass.
 * C7 runs one more check when QA_AWB_URL points at the QA stack.
 */
const EXPECTED = { C1: 3, C2: 3, C3: 3, C4: 20, C5: 8, C6: 3, C7: process.env.QA_AWB_URL ? 2 : 1, C8: 9, C9: 3 }

async function runCase(id, name, body) {
	const began = Date.now()
	let checks
	let executed = true
	try {
		checks = await body()
	} catch (err) {
		executed = false
		checks = [check('the case ran to the end', false, err?.message ?? err)]
	}
	const expected = EXPECTED[id]
	const ranAll = checks.length === expected
	const ok = executed && ranAll && checks.every((c) => c.ok)
	const failing = [
		...(ranAll ? [] : [`ran ${checks.length} of ${expected} checks`]),
		...checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`),
	].join(' | ')
	console.log(ok ? `PASS ${id} ${name}` : `FAIL ${id} ${name} -- ${failing}`)
	cases.push({ id, name, status: ok ? 'PASS' : 'FAIL', ms: Date.now() - began, executed, expectedChecks: expected, checks })
}

// --- Stop everything this script started, then clean up ------------------------------------------

/** Stops the broker, and any fake run still alive. A PID is stopped only when it is one of our fakes (its command line names our temporary folder). */
async function teardown() {
	if (broker && alive(broker.pid)) await stopPid(broker.pid)
	let leftover = 0
	for (const name of readdirSync(join(tmp, 'wd'))) {
		for (const f of readdirSync(join(tmp, 'wd', name)).filter((x) => /^args-\d+\.txt$/.test(x))) {
			const pid = Number(f.slice('args-'.length, -'.txt'.length))
			let cmdline = ''
			try {
				cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
			} catch {
				continue // gone
			}
			if (cmdline.includes(tmp)) {
				leftover++
				await stopPid(pid)
			}
		}
	}
	return leftover
}

async function main() {
	let setupError = null
	try {
		brokerPort = await freePort()
		await startBroker()
	} catch (err) {
		setupError = err
	}
	for (const [id, name, body] of CASES) {
		await runCase(id, name, setupError ? async () => { throw setupError } : body)
	}
	const leftover = await teardown()

	const passed = cases.filter((c) => c.status === 'PASS').length
	const failed = PLANNED - passed
	const report = {
		planned: PLANNED,
		executed: cases.filter((c) => c.executed).length,
		passed,
		failed,
		leftoverProcesses: leftover,
		qaStackChecked: Boolean(process.env.QA_AWB_URL),
		bridge: relative(here, bridge) || '.',
		generatedAt: new Date().toISOString(),
		cases,
	}
	writeFileSync(join(here, 'results.json'), JSON.stringify(report, null, 2) + '\n')
	rmSync(tmp, { recursive: true, force: true })
	if (leftover > 0) console.log(`WARN ${leftover} agent process(es) were still running at the end and were stopped`)
	console.log(`QA SUMMARY planned=${PLANNED} passed=${passed} failed=${failed}`)
	process.exitCode = failed > 0 || leftover > 0 ? 1 : 0
}

for (const signal of ['SIGINT', 'SIGTERM']) {
	process.on(signal, async () => {
		await teardown()
		rmSync(tmp, { recursive: true, force: true })
		process.exit(130)
	})
}

await main()
