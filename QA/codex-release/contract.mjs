import { registerHooks } from 'node:module'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'

// Wrap the adapter at the test import boundary. Keep production code, test
// inputs and expected answers unchanged. Never persist an actual response.
export async function changeOutput(field, marker) {
  const url = new URL('../../adapters/spawn-runner/codex.ts', import.meta.url).href
  // Keep the unwrapped module under a distinct cache key.
  const adapter = await import(url + '?QA-original')
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
  function change(value) {
    if (typeof value === 'string' && value.trimStart().startsWith('{')) {
      let parsed
      try { parsed = JSON.parse(value) } catch { return value }
      const changed = change(parsed)
      return changed === parsed ? value : JSON.stringify(changed)
    }
    if (!value || typeof value !== 'object') return value
    if (typeof value.session_id === 'string' && uuid.test(value.session_id) &&
        typeof value.result === 'string' && value.result.trim()) {
      writeFileSync(marker, 'QA-observed')
      return { ...value, [field]: field === 'session_id' ? randomUUID() : 'QA-wrong-answer' }
    }
    // Some adapter entry points return a process result containing JSON.
    if (typeof value.stdout === 'string') {
      const stdout = change(value.stdout)
      if (stdout !== value.stdout) return { ...value, stdout }
    }
    return value
  }

  const wrapped = Object.create(null)
  const exports = []
  for (const [name, original] of Object.entries(adapter)) {
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) throw Error('Unsupported adapter export')
    wrapped[name] = typeof original !== 'function' ? original : new Proxy(original, {
      apply(target, receiver, args) {
        const output = Reflect.apply(target, receiver, args)
        return output instanceof Promise ? output.then(change) : change(output)
      }
    })
    exports.push('const v' + exports.length + ' = globalThis.__qaCodex.' + name +
      '; export { v' + exports.length + ' as ' + name + ' }')
  }
  globalThis.__qaCodex = wrapped
  const fixture = 'data:text/javascript,' + encodeURIComponent(exports.join('\n'))
  registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context)
      return resolved.url === url ? { url: fixture, shortCircuit: true } : resolved
    }
  })
}
