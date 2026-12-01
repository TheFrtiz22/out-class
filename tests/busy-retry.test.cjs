// The browser's quiet retry for a busy save (lib/busy-retry.ts): which failures retry, the backoff
// bounds and budget, "already submitted" on a retry as success, stopping when the page goes away,
// and that the load test's virtual student (scripts/loadtest/lib.mjs) uses the same numbers.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loader } = require('./helpers/communications-loader.cjs')

const retry = () => loader({})('lib/busy-retry.ts')
const refusal = (code, message = 'x') => Object.assign(new Error(message), { userFacing: true, code })
const clock = () => { let t = 0; return { now: () => t, sleep: async ms => { t += ms }, advance: ms => { t += ms } } }

test('only busy refusals, network failures and server errors retry; everything else is final', () => {
  const { busyRetryClass } = retry()
  for (const code of ['WRITE_TIMEOUT', 'WRITE_CONFLICT', 'AUTH_UNAVAILABLE']) assert.equal(busyRetryClass(refusal(code), true), 'busy')
  for (const code of ['ACTION_REFUSED', 'TOO_LONG', 'ALUMNI_REFUSED', 'CLUB_SUSPENDED', 'ACCESS_REVOKED', 'DEMO_REFUSED']) assert.equal(busyRetryClass(refusal(code), true), 'final', code)
  // Validation refusals stay final even while offline.
  assert.equal(busyRetryClass(refusal('ACTION_REFUSED'), false), 'final')
  assert.equal(busyRetryClass(new TypeError('Failed to fetch'), true), 'network')
  assert.equal(busyRetryClass(new Error('anything'), false), 'network', 'offline')
  // Next 15's Server Action rejections: a masked thrown error (digest) and a non-RSC 5xx/timeout page.
  assert.equal(busyRetryClass(Object.assign(new Error('An error occurred in the Server Components render.'), { digest: '123' }), true), 'server')
  assert.equal(busyRetryClass(new Error('An unexpected response was received from the server.'), true), 'server')
  // Bugs and handled errors are never retried.
  for (const error of [new TypeError('x is not a function'), new RangeError('bad'), Object.assign(new (class OfflineError extends Error {})('o')), null, 'busy', { code: 'WRITE_TIMEOUT' }])
    assert.equal(busyRetryClass(error, true), 'final')
})

test('backoff is full jitter: 250 ms floor, 1.5 s doubling, 20 s cap', () => {
  const { busyRetryDelay, BUSY_RETRY_POLICY } = retry()
  assert.deepEqual({ ...BUSY_RETRY_POLICY }, { baseDelayMs: 1500, maxDelayMs: 20000, minDelayMs: 250, budgetMs: 150000, maxServerErrorAttempts: 4 })
  const top = n => busyRetryDelay(n, () => 0.999999)
  assert.deepEqual([1, 2, 3, 4, 5, 6, 20].map(top), [1499, 2999, 5999, 11999, 19999, 19999, 19999])
  for (const n of [1, 4, 30]) assert.equal(busyRetryDelay(n, () => 0), 250)
  for (let n = 1; n < 12; n++) for (let i = 0; i < 50; i++) {
    const d = busyRetryDelay(n)
    assert.ok(d >= 250 && d <= Math.min(20000, 1500 * 2 ** (n - 1)), `retry ${n}: ${d}`)
  }
})

test('busy keeps retrying until success; the caller sees each retry', async () => {
  const { retryWhileBusy } = retry()
  const c = clock(), seen = []
  let calls = 0
  const value = await retryWhileBusy(async () => { if (++calls < 4) throw refusal('WRITE_TIMEOUT'); return 'saved' }, { ...c, random: () => 0.5, onRetry: info => seen.push(info) })
  assert.equal(value, 'saved')
  assert.equal(calls, 4)
  assert.deepEqual(seen.map(s => [s.retry, s.delayMs, s.kind]), [[1, 750, 'busy'], [2, 1500, 'busy'], [3, 3000, 'busy']])
})

test('the budget ends retries at about 2.5 minutes with the last error unchanged', async () => {
  const { retryWhileBusy } = retry()
  const c = clock(), busy = refusal('WRITE_TIMEOUT', 'This is taking longer than usual. Try again in a moment.')
  let calls = 0
  // Each attempt itself takes 5 s (fail-fast server), waits are the maximum the jitter allows.
  await assert.rejects(retryWhileBusy(async () => { calls++; c.advance(5000); throw busy }, { ...c, random: () => 0.999999 }), error => error === busy)
  assert.ok(c.now() <= 150000 + 5000, `gave up at ${c.now()} ms`)
  assert.ok(c.now() >= 150000 - 20000 - 5000, `kept trying until near the budget (${c.now()} ms)`)
  assert.ok(calls >= 8 && calls <= 12, `${calls} attempts`)
})

test('validation and other refusals are not retried; server errors retry at most 4 attempts', async () => {
  const { retryWhileBusy } = retry()
  const c = clock()
  let calls = 0
  const closed = refusal('ACTION_REFUSED', 'Applications are closed for this club.')
  await assert.rejects(retryWhileBusy(async () => { calls++; throw closed }, c), error => error === closed)
  assert.equal(calls, 1)
  calls = 0
  const thrown = Object.assign(new Error('masked'), { digest: '1' })
  await assert.rejects(retryWhileBusy(async () => { calls++; throw thrown }, c), error => error === thrown)
  assert.equal(calls, 4)
  // Busy failures do not count against the server-error limit.
  calls = 0
  const value = await retryWhileBusy(async () => { calls++; if (calls <= 6) throw calls % 2 ? refusal('WRITE_TIMEOUT') : thrown; return 'ok' }, c)
  assert.equal(value, 'ok'); assert.equal(calls, 7)
})

test('"already submitted" on a retry is success; on the first attempt it is shown as a refusal', async () => {
  const { retryWhileBusy } = retry()
  const { APPLICATION_ALREADY_SUBMITTED_MESSAGE } = loader({})('lib/student-applications.ts')
  const already = refusal('ACTION_REFUSED', APPLICATION_ALREADY_SUBMITTED_MESSAGE)
  const recover = error => error.message === APPLICATION_ALREADY_SUBMITTED_MESSAGE ? { value: 'committed earlier' } : null
  let calls = 0
  const value = await retryWhileBusy(async () => { if (++calls === 1) throw new Error('An unexpected response was received from the server.'); throw already }, { ...clock(), recover })
  assert.equal(value, 'committed earlier')
  await assert.rejects(retryWhileBusy(async () => { throw already }, { ...clock(), recover }), error => error === already)
})

test('aborting stops the wait at once and starts no further attempt; the first attempt always runs', async () => {
  const { retryWhileBusy, isBusyRetryAborted } = retry()
  const controller = new AbortController()
  let calls = 0
  const started = Date.now()
  const pending = retryWhileBusy(async () => { calls++; throw refusal('WRITE_TIMEOUT') }, { signal: controller.signal, random: () => 0.999999, onRetry: () => setTimeout(() => controller.abort(), 20) })
  await assert.rejects(pending, error => isBusyRetryAborted(error))
  assert.equal(calls, 1)
  assert.ok(Date.now() - started < 1000, 'the 1.5 s wait was cut short')
  // Already aborted (a save flushed while the page closes): the attempt still runs and its result returns.
  calls = 0
  assert.equal(await retryWhileBusy(async () => { calls++; return 'saved' }, { signal: controller.signal }), 'saved')
  await assert.rejects(retryWhileBusy(async () => { calls++; throw refusal('WRITE_TIMEOUT') }, { signal: controller.signal }), error => isBusyRetryAborted(error))
  assert.equal(calls, 2, 'no retry after the page went away')
})

test('the form wires the retry: submit and both draft paths, already-submitted recovery, unmount abort, live status', () => {
  const form = fs.readFileSync('components/applications/application-form.tsx', 'utf8')
  assert.equal((form.match(/retryWhileBusy\(/g) || []).length, 2, 'autosave and the explicit save/submit')
  assert.match(form, /useEffect\(\(\) => \{\s*const controller = new AbortController\(\)[\s\S]*?return \(\) => controller\.abort\(\)/)
  assert.match(form, /recover: final \? error => alreadySubmitted\(error\)/, 'only a submit recovers from "already submitted"')
  assert.match(form, /if \(isBusyRetryAborted\(cause\)\) return/)
  assert.match(form, /role="status" aria-live="polite"[^>]*>\s*\{retrying \?/)
  const view = fs.readFileSync('components/views/application-tracker-view.tsx', 'utf8')
  assert.match(view, /if \(options\?\.confirm\) setConfirmSubmitted/, 'a recovered submit re-reads the server state')
})

test('the load test retries with the browser\'s numbers and treats a retried "already submitted" as success', async () => {
  const lib = await import(path.join(__dirname, '..', 'scripts', 'loadtest', 'lib.mjs'))
  const { BUSY_RETRY_POLICY, busyRetryDelay } = retry()
  const { attemptTimeoutMs, ...shared } = lib.BUSY_RETRY_POLICY
  assert.deepEqual(shared, { ...BUSY_RETRY_POLICY })
  assert.equal(attemptTimeoutMs, 30000)
  for (const n of [1, 2, 5, 9]) for (const r of [0, 0.3, 0.999]) assert.equal(lib.busyRetryDelay(n, () => r), busyRetryDelay(n, () => r))
  const { messageClass } = lib
  assert.equal(lib.ALREADY_SUBMITTED_CLASS, `refused:ACTION_REFUSED:${messageClass(loader({})('lib/student-applications.ts').APPLICATION_ALREADY_SUBMITTED_MESSAGE)}`)
})
