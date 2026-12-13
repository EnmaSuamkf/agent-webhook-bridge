// Keep test metadata private to the disposable fixture. Never emit test output.
export default async function* report(events) {
  const results = []
  for await (const { type, data } of events) {
    if (type !== 'test:pass' && type !== 'test:fail') continue
    results.push({
      name: data.name,
      assertion: type === 'test:fail' && data.details?.error?.cause?.code === 'ERR_ASSERTION',
      passed: type === 'test:pass' && !data.skip && !data.todo
    })
  }
  yield JSON.stringify(results)
}
