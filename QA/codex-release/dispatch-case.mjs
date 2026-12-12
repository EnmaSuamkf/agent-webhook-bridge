import assert from 'node:assert/strict'
import { writeFileSync, mkdirSync } from 'node:fs'
import { Server, Socket } from 'node:net'
import { basename } from 'node:path'

const dir = process.cwd()
assert.match(basename(dir), /^QA-dispatch-/)
assert.equal(process.env.AWB_HOME, dir + '/awb')
assert.equal(process.env.PATH.split(':')[0], dir)
mkdirSync(process.env.AWB_HOME)
Server.prototype.listen = Socket.prototype.connect = () => { throw Error('Offline fixture') }
const { dispatch } = await import('../../broker/dispatch.ts')
const id = '01234567-aaaa-bbbb-cccc-0123456789ab'
const evidence = []
for (const turn of ['new', 'resume', 'incomplete', 'switched']) {
  const events = [
    { type: 'thread.started', thread_id: turn === 'switched' ? '01234567-aaaa-bbbb-cccc-0123456789ac' : id },
    { type: 'item.completed', item: { type: 'agent_message', text: 'QA-first' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'QA-' + turn } }
  ]
  if (turn !== 'incomplete') events.push({ type: 'turn.completed' })
  const jsonl = events.map(e => JSON.stringify(e)).join('\n')
  writeFileSync(dir + '/codex', '#!' + process.execPath + '\n' +
    'const args = process.argv.slice(2)\n' +
    'if (args.includes("resume") !== ' + (turn !== 'new') + ' || ' +
    '(args.includes("resume") && args[args.indexOf("resume")+1] !== "' + id + '")) process.exit(2)\n' +
    'console.log(' + JSON.stringify(jsonl) + ')\n', { mode: 0o700 })
  const name = 'QA-' + turn
  const callbackUrl = 'http://127.0.0.1:8994/QA-' + turn
  const { promise, resolve, reject } = Promise.withResolvers()
  const timer = setTimeout(() => reject(Error('Callback missing')), 4000)
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), callbackUrl)
    resolve(JSON.parse(init.body))
    return new Response('ok')
  }
  dispatch(name, { consumers: ['spawn:codex'], workdir: dir, prompt: name },
    { hook: name, headers: turn === 'new' ? {} : { sessionid: id },
      receivedAt: new Date().toISOString(), body: { callbackUrl } }, () => {})
  const payload = await promise
  clearTimeout(timer)
  if (turn === 'new' || turn === 'resume') {
    assert.equal(payload.ok, true)
    assert.equal(payload.session_id, id)
    assert.equal(payload.result, name)
    evidence.push({ turn, session_id: id, result: name })
  } else {
    assert.equal(payload.ok, false)
    assert.match(payload.error, /invalid or incomplete turn/)
    evidence.push({ turn, rejected: true })
  }
}
console.log(JSON.stringify(evidence))
