import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server, Socket } from 'node:net'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { resolve } from 'node:path'

export const root = fileURLToPath(new URL('../../', import.meta.url))
const script = fileURLToPath(import.meta.url)
const daemon = root + 'broker/daemon.ts'
const key = createHash('sha256').update(root).digest('hex').slice(0, 16)
const home = '/tmp/QA-bridge-' + process.getuid() + '-' + key
const state = home + '/owner.json'
const read = path => readFileSync(path, 'utf8')

export function environment(dir) {
  return {
    HOME: dir, TMPDIR: dir, PATH: dir + ':' + process.env.PATH,
    TARGET_HOME: dir + '/target', AWB_HOME: dir + '/awb',
    CODEX_HOME: dir + '/codex', TARGET_SERVER_DB: dir + '/server.db',
    MAIL_TRANSPORT: 'file', AWB_HOST: '127.0.0.1', AWB_PORT: '8994',
    NODE_ENV: 'test'
  }
}

function checkBranch() {
  if (read(root + '.git/HEAD').trim() !== 'ref: refs/heads/main')
    throw Error('Expected main')
}

function owner() {
  const stat = lstatSync(home)
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077))
    throw Error('Unexpected fixture directory')
  const info = JSON.parse(read(state))
  if (info.root !== root || !Number.isSafeInteger(info.pid) || info.pid <= 1 ||
      !/^QA-[a-f0-9-]{36}$/.test(info.id)) throw Error('Unexpected fixture state')
  return info
}

function running({ pid, id }) {
  try {
    const args = read('/proc/' + pid + '/cmdline').split('\0')
    return args.includes(daemon) && args.includes('--import') &&
      args.includes(import.meta.url + '?' + id)
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

// Preload in the disposable daemon only. Bind its HTTP listener to loopback
// even when the broker defaults to a different address or port.
if (process.argv[1] === daemon && import.meta.url.endsWith('?' + process.env.QA_OWNER)) {
  Socket.prototype.connect = () => { throw Error('Outbound connections disabled in QA') }
  const listen = Server.prototype.listen
  Server.prototype.listen = function (...args) {
    const callback = typeof args.at(-1) === 'function' ? [args.at(-1)] : []
    const server = listen.call(this, 8994, '127.0.0.1', ...callback)
    this.once('listening', () => writeFileSync(home + '/ready', process.env.QA_OWNER))
    return server
  }
}

export async function probe() {
  checkBranch()
  const info = owner()
  if (!running(info) || read(home + '/ready') !== info.id) throw Error('Fixture unavailable')
  const response = await fetch('http://127.0.0.1:8994/health', {
    redirect: 'error', signal: AbortSignal.timeout(2000)
  })
  if (response.status !== 200 || !running(info)) throw Error('Health check failed')
  await response.body?.cancel()
  return home
}

async function stop() {
  if (!existsSync(home)) return
  const info = owner()
  if (running(info)) {
    process.kill(info.pid, 'SIGTERM')
    for (let i = 0; i < 100 && running(info); i++) await delay(100)
    if (running(info)) throw Error('Fixture still running')
  }
  if (owner().id === info.id) rmSync(home, { recursive: true })
}

async function start() {
  checkBranch()
  await stop()
  mkdirSync(home, { mode: 0o700 })
  writeFileSync(home + '/codex', '#!/bin/sh\nexit 126\n', { mode: 0o700 })
  const id = 'QA-' + randomUUID()
  const child = spawn(process.execPath, ['--experimental-strip-types', '--import',
    import.meta.url + '?' + id, daemon], {
    cwd: root, env: { ...environment(home), QA_OWNER: id },
    detached: true, stdio: 'ignore'
  })
  child.on('error', () => {})
  if (!child.pid) {
    rmSync(home, { recursive: true })
    throw Error('Spawn failed')
  }
  writeFileSync(state, JSON.stringify({ root, id, pid: child.pid }), { flag: 'wx' })
  child.unref()
  for (let i = 0; i < 100; i++) {
    await delay(100)
    if (child.exitCode !== null || child.signalCode) break
    try { await probe(); return } catch {}
  }
  await stop()
  throw Error('Broker did not become ready')
}

if (resolve(process.argv[1] ?? '') === script) {
  const action = process.argv[2]
  try {
    if (action === 'start') await start()
    else if (action === 'probe') await probe()
    else if (action === 'stop') await stop()
    else throw Error('Unknown action')
    console.log('QA bridge ' + action + ' succeeded')
  } catch {
    console.error('QA bridge operation failed. Check main, fixture ownership and port 8994.')
    process.exitCode = 1
  }
}
