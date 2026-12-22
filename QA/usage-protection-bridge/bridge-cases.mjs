// QA for the usage-protection bridge changes: the pre-start check (B1), the usage-limit
// failure (B2) and the capabilities (B3), cases C1-C8.
//
// It starts its OWN broker (broker/daemon.ts, from QA_BRIDGE_DIR or this repo) as a child
// process, on a free port that is never a live port (8890, 8893, 8993, 8994), with a temporary
// AWB_HOME, fake claude / codex / copilot binaries first on PATH, and a small fake hub on
// loopback for the callbacks. No provider is called and no quota is spent. It stops only the
// processes it started (by PID) and deletes its temporary folders.
//
// Prints one PASS or FAIL line per case, then `QA SUMMARY planned=8 passed=<n> failed=<n>`,
// writes results.json next to this file, and exits non-zero on any failure. When QA_AWB_URL is
// set (the QA stack), C8 also checks that the broker there lists the capabilities.

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as httpServer } from 'node:http'
import { createServer as netServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const here = dirname(fileURLToPath(import.meta.url))
const bridge = resolve(process.env.QA_BRIDGE_DIR || join(here, '..', '..'))
const LIVE_PORTS = new Set([8890, 8893, 8993, 8994])
const PLANNED = 8
const SECRET = 'qa-secret' // invented
const HOOK = 'qa'
const CAPABILITIES = ['preflight', 'failure_kind']
const LIMIT_TEXT = "You've hit your session limit · resets 5:40pm (Europe/Madrid)" // the known Claude case

const tmp = mkdtempSync(join(tmpdir(), 'awb-qa-bridge-'))
const home = join(tmp, 'awb')
const bin = join(tmp, 'bin')
const fixtures = join(tmp, 'fixtures')
const brokerLog = join(tmp, 'broker.log')
for (const dir of [home, bin, fixtures, join(tmp, 'wd')]) mkdirSync(dir, { recursive: true })

const children = [] // every child process this script starts, stopped by PID at the end
const cases = []
const hub = { url: '', seen: [], answers: new Map() }
let broker = null
let brokerPort = 0
let hubServer = null

// --- Fake agent CLIs -----------------------------------------------------------------------------
// Each run records itself in its workdir (runs.log, args-<pid>.txt), sleeps on a "slow" prompt,
// then prints the fixture named in fake.env and exits with the code it was given.
const FAKE_CLI = [
	'#!/bin/sh',
	'# QA fake agent CLI: prints a fixture and exits with the given code. No provider is called.',
	'run="$PWD"',
	'echo "run $$" >> "$run/runs.log"',
	'printf \'%s\\n\' "$@" > "$run/args-$$.txt"',
	'case "$*" in *\'"slow": true\'*) sleep 1 ;; esac',
	'if [ -f "$run/fake.env" ]; then . "$run/fake.env"; fi',
	'if [ -n "$OUT" ] && [ -f "$OUT" ]; then cat "$OUT"; fi',
	'exit "${EXIT:-0}"',
	'',
].join('\n')
for (const cli of ['claude', 'codex', 'copilot']) writeFileSync(join(bin, cli), FAKE_CLI, { mode: 0o755 })

// Fixtures. The claude envelope and the known reset text are the operator's known case; the
// codex turn.failed layout follows the local codex rollout error object. The copilot text is a
// community phrase used only as a negative: copilot's real limit output is not confirmed, so the
// adapter does not match it. Other texts are invented and only check that nothing is reported.
const FIXTURES = {
	'claude-ok.json': JSON.stringify({ type: 'result', result: 'done', session_id: 'qa-session-ok' }),
	'claude-limit.json': JSON.stringify({ type: 'result', is_error: true, api_error_status: 429, error: 'rate_limit', result: LIMIT_TEXT, session_id: 'qa-claude-session-1' }),
	'claude-429.json': JSON.stringify({ type: 'result', is_error: true, api_error_status: 429, error: 'rate_limit', result: 'Server is temporarily limiting requests (not your usage limit)', session_id: 'qa-claude-429' }),
	'claude-ordinary.json': JSON.stringify({ type: 'result', is_error: true, api_error_status: 400, error: 'invalid_request', result: 'Prompt is too long for this model.', session_id: 'qa-claude-ordinary' }),
	'claude-auth.json': JSON.stringify({ type: 'result', is_error: true, api_error_status: 401, error: 'authentication_failed', result: 'Authentication failed for this request.', session_id: 'qa-claude-auth' }),
	'claude-success-limit.json': JSON.stringify({ type: 'result', is_error: false, result: LIMIT_TEXT, session_id: 'qa-claude-success' }),
	'codex-limit.jsonl': [
		{ type: 'thread.started', thread_id: 'qa-codex-thread-1' },
		{ type: 'turn.started' },
		{ type: 'turn.failed', error: { message: 'You’ve hit your usage limit. Upgrade to Pro (https://example.invalid/upgrade).', codex_error_info: 'usage_limit_exceeded' } },
	].map((o) => JSON.stringify(o)).join('\n') + '\n',
	'copilot-quota.txt': 'You have exceeded your premium request allowance.\n',
}
for (const [name, text] of Object.entries(FIXTURES)) writeFileSync(join(fixtures, name), text)
const fixture = (name) => join(fixtures, name)

// --- Small helpers ------------------------------------------------------------------------------

/** The JSON body of a request, or the raw text when it is not JSON. */
function parseJson(raw) {
	try {
		return JSON.parse(raw)
	} catch {
		return { raw }
	}
}

const check = (name, ok, detail = '') => ({ name, ok: Boolean(ok), detail: ok ? '' : String(detail) })
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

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

function spawnTracked(cmd, args) {
	const child = spawn(cmd, args, { stdio: 'ignore' })
	children.push(child)
	return child
}

const brokerUrl = (path) => `http://127.0.0.1:${brokerPort}${path}`

function workdir(name) {
	const dir = join(tmp, 'wd', name)
	mkdirSync(dir, { recursive: true })
	return dir
}

function fakeAgent(dir, out, exit) {
	writeFileSync(join(dir, 'fake.env'), `OUT='${out}'\nEXIT=${exit}\n`)
}

function useHook({ consumer, dir }) {
	writeFileSync(
		join(home, 'hooks.json'),
		JSON.stringify({
			host: '127.0.0.1',
			port: brokerPort,
			maxBodyBytes: 1000000,
			publicBaseUrl: null,
			hooks: { [HOOK]: { mode: 'trigger', secret: SECRET, consumers: [consumer], workdir: dir } },
		}, null, 2),
		{ mode: 0o600 },
	)
}

const runCount = (dir) => (existsSync(join(dir, 'runs.log')) ? readFileSync(join(dir, 'runs.log'), 'utf8').split('\n').filter(Boolean).length : 0)
const runPids = (dir) => (existsSync(join(dir, 'runs.log')) ? readFileSync(join(dir, 'runs.log'), 'utf8').split('\n').filter(Boolean).map((l) => Number(l.split(' ')[1])) : [])

/** The prompts (argument files) of the runs in `dir` whose body carries this label. */
function argsFor(dir, tag) {
	return readdirSync(dir)
		.filter((f) => f.startsWith('args-'))
		.map((f) => readFileSync(join(dir, f), 'utf8'))
		.filter((text) => text.includes(`"label": "${tag}"`))
}

/** The workdir lock file, computed the way the broker computes it (sha1 of the resolved workdir). */
function lockFor(dir) {
	return join(home, 'locks', `${createHash('sha1').update(resolve(dir)).digest('hex').slice(0, 16)}.lock`)
}

/** True while another process holds the lock (a non-blocking probe). */
function lockHeld(file) {
	mkdirSync(dirname(file), { recursive: true })
	return spawnSync('flock', ['-n', file, 'true']).status !== 0
}

const kindsOf = (tag) => hub.seen.filter((e) => e.tag === tag).map((e) => e.kind)
const resultOf = (tag) => hub.seen.find((e) => e.kind === 'result' && e.tag === tag)?.body
const waitResult = (tag, ms = 15000) => waitFor(() => resultOf(tag) !== undefined, `the result of ${tag}`, ms)

async function submit(tag, { preflightUrl, noPreflight = false, slow = false } = {}) {
	const body = { jobId: tag, label: tag, callbackUrl: `${hub.url}/result/${tag}`, startedCallbackUrl: `${hub.url}/started/${tag}` }
	if (!noPreflight) body.preflightUrl = preflightUrl ?? `${hub.url}/preflight/${tag}`
	if (slow) body.slow = true
	const res = await fetch(brokerUrl(`/hook/${HOOK}`), {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'x-webhook-secret': SECRET },
		body: JSON.stringify(body),
	})
	if (res.status !== 200) throw new Error(`the broker answered ${res.status} to a submit`)
}

async function abort(tag) {
	const res = await fetch(brokerUrl(`/hook/${HOOK}/abort`), {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'x-webhook-secret': SECRET },
		body: JSON.stringify({ jobId: tag }),
	})
	return res.json()
}

/** resetsAt is the next 5:40pm in Madrid (checked by reading the instant back in that zone), or null. */
function isNextMadridReset(iso) {
	const at = Date.parse(iso)
	if (Number.isNaN(at) || at <= Date.now() || at - Date.now() > 25 * 3600e3) return false
	return new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Madrid', hour: 'numeric', minute: '2-digit' }).format(new Date(at)) === '5:40 PM'
}

// --- The fake hub (callbacks and the pre-start check) ----------------------------------------------

async function startHub() {
	const port = await freePort()
	hubServer = httpServer((req, res) => {
		const [kind, tag = ''] = decodeURIComponent(req.url || '').split('/').filter(Boolean)
		let raw = ''
		req.on('data', (chunk) => {
			raw += chunk
		})
		req.on('end', async () => {
			try {
				const at = Date.now()
				if (kind === 'preflight') {
					hub.seen.push({ kind, tag, at, body: parseJson(raw) })
					const answer = hub.answers.get(tag) ?? { status: 200, body: '{"proceed":true}' }
					if (answer.hang) return // never answers: the broker's abort or its 20 s limit ends the request
					if (answer.delayMs) await delay(answer.delayMs)
					res.writeHead(answer.status ?? 200, { 'content-type': 'application/json' })
					res.end(answer.body ?? '{"proceed":true}')
					return
				}
				if (kind === 'started') hub.seen.push({ kind, tag, at })
				if (kind === 'result') hub.seen.push({ kind, tag, at, body: JSON.parse(raw) })
				res.end('ok')
			} catch {
				try {
					res.statusCode = 500
					res.end()
				} catch {
					// the caller went away
				}
			}
		})
	})
	await new Promise((resolveListen) => hubServer.listen(port, '127.0.0.1', resolveListen))
	hub.url = `http://127.0.0.1:${port}`
}

// --- The child broker ----------------------------------------------------------------------------

async function startBroker() {
	brokerPort = await freePort()
	useHook({ consumer: 'spawn:claude', dir: join(tmp, 'wd') })
	const out = openSync(brokerLog, 'a')
	broker = spawn(process.execPath, [join(bridge, 'broker', 'daemon.ts')], {
		cwd: bridge,
		env: { ...process.env, AWB_HOME: home, PATH: `${bin}:${process.env.PATH}` },
		stdio: ['ignore', out, out],
	})
	closeSync(out)
	children.push(broker)
	await waitFor(async () => {
		try {
			return (await fetch(brokerUrl('/health'))).ok
		} catch {
			return false
		}
	}, 'the broker to listen', 20000)
}

// --- The cases -----------------------------------------------------------------------------------

/** C1 proceed: the agent runs once, in the order preflight, started, result. */
async function C1() {
	const dir = workdir('c1')
	useHook({ consumer: 'spawn:claude', dir })
	fakeAgent(dir, fixture('claude-ok.json'), 0)
	await submit('c1')
	await waitResult('c1')
	const r = resultOf('c1') ?? {}
	return [
		check('order: preflight, started, result', same(kindsOf('c1'), ['preflight', 'started', 'result']), JSON.stringify(kindsOf('c1'))),
		check('the agent ran once', runCount(dir) === 1, `runs=${runCount(dir)}`),
		check('ok, with the envelope result', r.ok === true && r.result === 'done', JSON.stringify(r)),
	]
}

/** C2 deferred: proceed:false never runs the agent; the result is notStarted with the reason; the next queued run starts. */
async function C2() {
	const dir = workdir('c2')
	useHook({ consumer: 'spawn:claude', dir })
	fakeAgent(dir, fixture('claude-ok.json'), 0)
	hub.answers.set('c2-deferred', { status: 200, body: JSON.stringify({ proceed: false, reason: 'qa_deferred' }) })
	await submit('c2-deferred')
	await submit('c2-next') // queued behind the deferred run on the same workdir
	await waitResult('c2-next')
	const d = resultOf('c2-deferred') ?? {}
	return [
		check('deferred: preflight then result only, no started callback', same(kindsOf('c2-deferred'), ['preflight', 'result']), JSON.stringify(kindsOf('c2-deferred'))),
		check('deferred: ok false, notStarted true, the reason', d.ok === false && d.notStarted === true && d.reason === 'qa_deferred', JSON.stringify(d)),
		check('deferred: the agent never ran for it', argsFor(dir, 'c2-deferred').length === 0, `args=${argsFor(dir, 'c2-deferred').length}`),
		check('the next queued run started and finished', same(kindsOf('c2-next'), ['preflight', 'started', 'result']) && runCount(dir) === 1 && resultOf('c2-next')?.ok === true, JSON.stringify(kindsOf('c2-next'))),
	]
}

/** C3 queued: the check waits for the workdir lock, both behind an earlier run and behind an outside flock. */
async function C3() {
	const checks = []
	const dir = workdir('c3-queue')
	useHook({ consumer: 'spawn:claude', dir })
	fakeAgent(dir, fixture('claude-ok.json'), 0)
	await submit('c3-slow', { slow: true })
	await submit('c3-second')
	await waitResult('c3-second')
	const firstResult = hub.seen.findIndex((e) => e.kind === 'result' && e.tag === 'c3-slow')
	const secondCheck = hub.seen.findIndex((e) => e.kind === 'preflight' && e.tag === 'c3-second')
	checks.push(check('queued run: its check comes after the earlier run finished', firstResult >= 0 && secondCheck > firstResult, `result=${firstResult} check=${secondCheck}`))

	const outside = workdir('c3-outside')
	useHook({ consumer: 'spawn:claude', dir: outside })
	fakeAgent(outside, fixture('claude-ok.json'), 0)
	const lock = lockFor(outside)
	mkdirSync(dirname(lock), { recursive: true })
	let releasedAt = 0
	const holder = spawnTracked('flock', [lock, 'sleep', '1.2'])
	holder.once('exit', () => {
		releasedAt = Date.now()
	})
	await waitFor(() => lockHeld(lock), 'the outside holder to take the lock')
	await submit('c3-outside')
	await delay(500)
	const checkedWhileHeld = kindsOf('c3-outside').includes('preflight')
	await waitFor(() => releasedAt > 0, 'the outside holder to let go', 10000)
	await waitResult('c3-outside')
	const checkedAt = hub.seen.find((e) => e.kind === 'preflight' && e.tag === 'c3-outside')?.at ?? 0
	checks.push(check('outside flock: no check while the holder keeps the lock', !checkedWhileHeld))
	checks.push(check('outside flock: the check comes after the holder lets go', releasedAt > 0 && checkedAt >= releasedAt, `released=${releasedAt} checked=${checkedAt}`))
	checks.push(check('outside flock: the run then finished', runCount(outside) === 1 && resultOf('c3-outside')?.ok === true))
	return checks
}

/** C4 unknown answers: each one starts the run (a 500, invalid JSON, an unknown value, a refused connection, a timeout). */
async function C4() {
	const unknown = [
		{ name: 'a 500 status', answer: { status: 500, body: 'internal error' } },
		{ name: 'an invalid JSON body', answer: { status: 200, body: 'not json' } },
		{ name: 'an unrecognised proceed value', answer: { status: 200, body: '{"proceed":"no","reason":"x"}' } },
		{ name: 'a refused connection', refused: true },
		{ name: 'no answer within the 20 s limit', answer: { status: 200, delayMs: 21000 } },
	]
	const checks = []
	for (const [i, item] of unknown.entries()) {
		const tag = `c4-${i}`
		const dir = workdir(tag)
		useHook({ consumer: 'spawn:claude', dir })
		fakeAgent(dir, fixture('claude-ok.json'), 0)
		if (item.answer) hub.answers.set(tag, item.answer)
		const preflightUrl = item.refused ? `http://127.0.0.1:${await freePort()}/preflight/${tag}` : undefined
		await submit(tag, { preflightUrl })
		await waitResult(tag, 40000)
		const r = resultOf(tag) ?? {}
		checks.push(check(
			`${item.name}: the run starts and finishes`,
			same(kindsOf(tag).filter((k) => k !== 'preflight'), ['started', 'result']) && runCount(dir) === 1 && r.ok === true,
			JSON.stringify({ kinds: kindsOf(tag), runs: runCount(dir), r }),
		))
	}
	return checks
}

/** C5 abort during the check: no agent, no result callback, the lock is free afterwards, and the next run goes through. */
async function C5() {
	const dir = workdir('c5')
	useHook({ consumer: 'spawn:claude', dir })
	fakeAgent(dir, fixture('claude-ok.json'), 0)
	hub.answers.set('c5-held', { hang: true })
	await submit('c5-held')
	await waitFor(() => kindsOf('c5-held').includes('preflight'), 'the check of c5-held')
	const lock = lockFor(dir)
	const heldWhileWaiting = lockHeld(lock)
	const answer = await abort('c5-held')
	await delay(400)
	const checks = [
		check('the lock was held while the check was pending', heldWhileWaiting),
		check('abort: the waiting run was killed or cancelled', ['killed', 'cancelled_queued'].includes(answer.result), JSON.stringify(answer)),
		check('no agent ran', runCount(dir) === 0, `runs=${runCount(dir)}`),
		check('no started and no result callback', same(kindsOf('c5-held'), ['preflight']), JSON.stringify(kindsOf('c5-held'))),
		check('the lock is free after the abort', !lockHeld(lock)),
	]
	await submit('c5-next')
	await waitResult('c5-next')
	checks.push(check('the next run starts and finishes', runCount(dir) === 1 && resultOf('c5-next')?.ok === true, JSON.stringify(resultOf('c5-next'))))
	return checks
}

/** C6 usage limit: claude and codex report failure.kind usage_limit (session_id kept); copilot reports no failure. */
async function C6() {
	const checks = []

	const claudeDir = workdir('c6-claude')
	useHook({ consumer: 'spawn:claude', dir: claudeDir })
	fakeAgent(claudeDir, fixture('claude-limit.json'), 1)
	await submit('c6-claude')
	await waitResult('c6-claude')
	const c = resultOf('c6-claude') ?? {}
	checks.push(check('claude: failure.kind is usage_limit', c.failure?.kind === 'usage_limit', JSON.stringify(c)))
	checks.push(check('claude: resetsAt is the next 5:40pm in Madrid, or null', c.failure?.resetsAt === null || isNextMadridReset(c.failure?.resetsAt), JSON.stringify(c.failure)))
	checks.push(check('claude: session_id kept', c.session_id === 'qa-claude-session-1', JSON.stringify(c)))
	checks.push(check('claude: the existing fields are unchanged', c.ok === false && c.exitCode === 1 && c.mode === 'new' && c.error === 'rate_limit' && typeof c.logFile === 'string', JSON.stringify(c)))

	const codexDir = workdir('c6-codex')
	useHook({ consumer: 'spawn:codex', dir: codexDir })
	fakeAgent(codexDir, fixture('codex-limit.jsonl'), 1)
	await submit('c6-codex')
	await waitResult('c6-codex')
	const x = resultOf('c6-codex') ?? {}
	checks.push(check('codex: failure.kind is usage_limit', x.failure?.kind === 'usage_limit', JSON.stringify(x)))
	checks.push(check('codex: resetsAt is null (the CLI gives no zone)', x.failure?.resetsAt === null, JSON.stringify(x.failure)))
	checks.push(check('codex: session_id kept from thread.started', x.session_id === 'qa-codex-thread-1', JSON.stringify(x)))
	checks.push(check('codex: the existing fields are unchanged', x.ok === false && x.exitCode === 1 && x.mode === 'new' && typeof x.logFile === 'string', JSON.stringify(x)))

	// Copilot: no limit format is confirmed, so the adapter detects nothing. A failed run keeps its fields.
	const copilotDir = workdir('c6-copilot')
	useHook({ consumer: 'spawn:copilot', dir: copilotDir })
	fakeAgent(copilotDir, fixture('copilot-quota.txt'), 1)
	await submit('c6-copilot')
	await waitResult('c6-copilot')
	const p = resultOf('c6-copilot') ?? {}
	checks.push(check('copilot: a failed run carries no failure field (not detected)', !('failure' in p), JSON.stringify(p)))
	checks.push(check('copilot: the existing fields are unchanged', p.ok === false && p.exitCode === 1 && p.mode === 'new' && p.result === FIXTURES['copilot-quota.txt'] && typeof p.logFile === 'string', JSON.stringify(p)))
	return checks
}

/** C7 not a limit: a transient 429, an ordinary error, an authentication error and a successful run quoting the limit get no failure. */
async function C7() {
	const checks = []
	const rows = [
		['a transient 429', 'claude-429.json', 1, false],
		['an ordinary error', 'claude-ordinary.json', 1, false],
		['an authentication error', 'claude-auth.json', 1, false],
		['a successful run whose text mentions a usage limit', 'claude-success-limit.json', 0, true],
	]
	for (const [i, [name, file, exit, ok]] of rows.entries()) {
		const tag = `c7-${i}`
		const dir = workdir(tag)
		useHook({ consumer: 'spawn:claude', dir })
		fakeAgent(dir, fixture(file), exit)
		await submit(tag)
		await waitResult(tag)
		const r = resultOf(tag) ?? {}
		checks.push(check(`${name}: no failure field`, !('failure' in r) && r.ok === ok, JSON.stringify(r)))
	}
	return checks
}

/** C8 compatibility: a body without preflightUrl is unchanged; the URL never reaches the prompt; a non-loopback URL is refused; /health lists the capabilities. */
async function C8() {
	const checks = []

	const plainDir = workdir('c8-plain')
	useHook({ consumer: 'spawn:claude', dir: plainDir })
	fakeAgent(plainDir, fixture('claude-ok.json'), 0)
	await submit('c8-plain', { noPreflight: true })
	await waitResult('c8-plain')
	const plain = resultOf('c8-plain') ?? {}
	checks.push(check('no preflightUrl: no check, started then result, as before', same(kindsOf('c8-plain'), ['started', 'result']) && runCount(plainDir) === 1 && plain.ok === true && !('notStarted' in plain) && !('failure' in plain), JSON.stringify(kindsOf('c8-plain'))))

	const promptDir = workdir('c8-prompt')
	useHook({ consumer: 'spawn:claude', dir: promptDir })
	fakeAgent(promptDir, fixture('claude-ok.json'), 0)
	await submit('c8-prompt')
	await waitResult('c8-prompt')
	const prompt = argsFor(promptDir, 'c8-prompt').join('\n')
	checks.push(check('preflightUrl never reaches the prompt', prompt.length > 0 && !prompt.includes('preflightUrl') && !prompt.includes(hub.url) && !prompt.includes('callbackUrl') && !prompt.includes('startedCallbackUrl') && !prompt.includes('"jobId"'), prompt.slice(0, 200)))

	const nonLoopDir = workdir('c8-nonloop')
	useHook({ consumer: 'spawn:claude', dir: nonLoopDir })
	fakeAgent(nonLoopDir, fixture('claude-ok.json'), 0)
	await submit('c8-nonloop', { preflightUrl: 'http://example.com/preflight/c8-nonloop' })
	await waitResult('c8-nonloop')
	checks.push(check('a non-loopback preflightUrl is refused: no check is sent, the run starts', same(kindsOf('c8-nonloop'), ['started', 'result']) && runCount(nonLoopDir) === 1, JSON.stringify(kindsOf('c8-nonloop'))))
	checks.push(check('a non-loopback preflightUrl is logged as ignored', readFileSync(brokerLog, 'utf8').includes('ignoring non-loopback preflightUrl')))

	const health = await (await fetch(brokerUrl('/health'))).json()
	checks.push(check('/health lists the capabilities', same(health.capabilities, CAPABILITIES), JSON.stringify(health)))

	if (process.env.QA_AWB_URL) {
		const base = process.env.QA_AWB_URL.replace(/\/$/, '')
		const stack = await fetch(`${base}/health`).then((r) => r.json()).catch((err) => ({ error: String(err) }))
		checks.push(check('QA stack: /health lists the capabilities (QA_AWB_URL)', same(stack.capabilities, CAPABILITIES), JSON.stringify(stack)))
	}
	return checks
}

const CASES = [
	['C1', 'proceed: the agent runs once, after the check and before started', C1],
	['C2', 'deferred: proceed:false never runs the agent; notStarted with the reason; the next queued run starts', C2],
	['C3', 'queued: the check waits for the workdir lock, behind an earlier run and behind an outside flock', C3],
	['C4', 'unknown answers start the run: 500, invalid JSON, unknown value, refused, timeout', C4],
	['C5', 'abort during the check: no agent, no result callback, the lock is free', C5],
	['C6', 'usage limit: claude and codex report failure.kind usage_limit; copilot reports no failure', C6],
	['C7', 'not a limit: transient 429, ordinary error, authentication error and success quoting a limit get no failure', C7],
	['C8', 'compatibility: no preflightUrl unchanged, URL kept out of the prompt, non-loopback refused, /health capabilities', C8],
]

async function runCase(id, name, body) {
	const began = Date.now()
	const mark = hub.seen.length
	let checks
	try {
		checks = await body()
	} catch (err) {
		checks = [check('the case ran to the end', false, err?.message ?? err)]
	}
	const ok = checks.every((c) => c.ok)
	const failing = checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join(' | ')
	console.log(ok ? `PASS ${id} ${name}` : `FAIL ${id} ${name} -- ${failing}`)
	cases.push({ id, name, status: ok ? 'PASS' : 'FAIL', ms: Date.now() - began, checks, events: hub.seen.slice(mark).map(({ kind, tag, body }) => (body === undefined ? { kind, tag } : { kind, tag, body })) })
}

// --- Stop everything this script started, then clean up ------------------------------------------

async function teardown() {
	if (broker) await stopPid(broker.pid)
	if (hubServer) {
		hubServer.closeAllConnections()
		await new Promise((resolveClose) => hubServer.close(resolveClose))
	}
	for (const child of children) {
		if (alive(child.pid)) await stopPid(child.pid)
	}
	// Every agent run the fake CLIs recorded must be gone by now; any survivor is stopped and counted.
	let leftover = 0
	for (const name of readdirSync(join(tmp, 'wd'))) {
		for (const pid of runPids(join(tmp, 'wd', name))) {
			if (alive(pid)) {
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
		await startHub()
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
		passed,
		failed,
		leftoverProcesses: leftover,
		qaStackChecked: Boolean(process.env.QA_AWB_URL),
		bridge: relative(here, bridge) || '.',
		generatedAt: new Date().toISOString(),
		cases: cases.map(({ id, name, status, ms, checks, events }) => ({ id, name, status, ms, checks, events })),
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
