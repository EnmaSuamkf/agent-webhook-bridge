import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server, Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
import { registerHooks } from 'node:module'
import { environment, probe, root } from './stack.mjs'

const suite = 'adapters/spawn-runner/codex.test.ts'

// The test worker runs the existing adapter fixtures without a broker of its own.
if (process.env.QA_CODEX_WORKER === '1') {
  Server.prototype.listen = () => { throw Error('Nested listener forbidden') }
  Socket.prototype.connect = () => { throw Error('Offline adapter fixtures only') }
  // Run each negative control in a fresh worker. Only the adapter's in-memory
  // module changes. The test inputs and expected values stay identical.
  const control = process.env.QA_CONTROL
  if (control === 'session_id' || control === 'result') {
    const { changeOutput } = await import('./contract.mjs')
    await changeOutput(control, process.env.QA_MARKER)
  } else if (control) {
    const adapter = new URL('../../adapters/spawn-runner/codex.ts', import.meta.url).href
    registerHooks({
      load(url, context, next) {
        const loaded = next(url, context)
        if (url !== adapter) return loaded
        let source = readFileSync(new URL(url), 'utf8')
        for (const value of control.split('|')) {
          for (const quote of ['"', "'", '`']) {
            source = source.replaceAll(quote + value + quote, quote + 'QA-invalid' + quote)
          }
        }
        return { ...loaded, source }
      }
    })
  }
} else {
  const cases = []
  let dispatchEvidence
  let tests
  let stage
  async function check(id, title, run) {
    stage = 'broker readiness'
    try {
      await run()
      cases.push({ id, title, passed: true })
    } catch {
      cases.push({ id, title, passed: false, stage })
      console.error(id, 'failed during', stage)
    }
    console.log(id, title, cases.at(-1).passed ? 'PASS' : 'FAIL')
  }

  async function fixtures(control = '') {
    stage = 'broker readiness'
    const home = await probe()
    if (!control && tests) return tests
    stage = control ? 'negative control ' + control : 'baseline adapter tests'
    const dir = mkdtempSync(home + '/QA-adapter-')
    try {
      // Only a test-supplied executable may impersonate Codex.
      writeFileSync(dir + '/codex', '#!/bin/sh\nexit 126\n', { mode: 0o700 })
      const report = dir + '/QA-' + randomUUID()
      const result = spawnSync(process.execPath, [
        '--experimental-strip-types', '--import', import.meta.url,
        '--test', '--test-reporter', new URL('./reporter.mjs', import.meta.url).href,
        '--test-reporter-destination', report, suite
      ], {
        cwd: root, encoding: 'utf8', timeout: 60000,
        env: { ...environment(dir), QA_CODEX_WORKER: '1', QA_CONTROL: control,
          QA_MARKER: dir + '/QA-observed' }
      })
      assert.equal(result.status, control ? 1 : 0)
      const events = JSON.parse(readFileSync(report, 'utf8'))
      if (control) {
        if (control === 'session_id' || control === 'result')
          assert.equal(readFileSync(dir + '/QA-observed', 'utf8'), 'QA-observed')
        // A crash or failed import cannot count as detecting the change.
        assert.ok(events.some(event => event.assertion && tests.includes(event.name)))
        return
      }
      assert.ok(events.length > 0 && events.every(event => event.passed))
      tests = events.map(event => event.name)
      return tests
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  await check('C1', 'Fresh broker GET /health on loopback port 8994', probe)
  await check('C2', 'New and resumed turns, final answer and rejected thread changes', async () => {
    const spec = await fixtures()
    stage = 'resume, incomplete turn and switched thread coverage'
    for (const pattern of [/resum/i,
      /incomplete|missing|without|unfinished|truncat|partial|no turn|never complet/i,
      /switch|different|mismatch|chang|another|wrong|unexpected|drift/i])
      assert.ok(spec.some(name => pattern.test(name)))
    for (const field of ['session_id', 'result']) await fixtures(field)
    stage = 'spawn:codex dispatch callbacks'
    const dir = mkdtempSync((await probe()) + '/QA-dispatch-')
    try {
      const run = spawnSync(process.execPath, ['--experimental-strip-types',
        root + 'QA/codex-release/dispatch-case.mjs'], {
        cwd: dir, env: environment(dir), encoding: 'utf8', timeout: 20000
      })
      assert.equal(run.status, 0)
      dispatchEvidence = JSON.parse(run.stdout)
      assert.equal(dispatchEvidence.length, 4)
      console.log('spawn:codex', JSON.stringify(dispatchEvidence))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  await check('C3', 'Read-only, workspace-write and explicit full-access arguments', async () => {
    await fixtures()
    for (const mode of ['read-only', 'workspace-write',
      'danger-full-access|--dangerously-bypass-approvals-and-sandbox'])
      await fixtures(mode)
  })

  const passed = cases.filter(item => item.passed).length
  const summary = { planned: 3, executed: cases.length, passed, failed: cases.length - passed }
  writeFileSync(new URL('./api-results.json', import.meta.url),
    JSON.stringify({ ...summary, cases, dispatchEvidence }, null, 2) + '\n')
  assert.deepEqual(JSON.parse(readFileSync(new URL('./api-results.json', import.meta.url))),
    JSON.parse(JSON.stringify({ ...summary, cases, dispatchEvidence })))
  console.log(JSON.stringify(summary))
  if (summary.failed || summary.executed !== summary.planned) process.exitCode = 1
}
