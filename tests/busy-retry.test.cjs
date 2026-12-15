// The browser's quiet retry for a busy save (lib/busy-retry.ts): which failures retry, the backoff
// bounds and exact budget boundary, "already submitted" on a retry as success, stopping when the page
// goes away or the sign-in changes, the real client unwrap boundary, and that the load test's virtual
// student (scripts/loadtest/lib.mjs) uses the same numbers and the same case table.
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
  const { retryWhileBusy, isBusyRetryAborted, BusyRetryAbortedError } = retry()
  const controller = new AbortController()
  let calls = 0, slept = 0
  // A controlled sleep: the page goes away while the wait is pending.
  const sleep = (ms, signal) => new Promise((resolve, reject) => { slept++; signal.addEventListener('abort', () => reject(new BusyRetryAbortedError())); queueMicrotask(() => controller.abort()) })
  await assert.rejects(retryWhileBusy(async () => { calls++; throw refusal('WRITE_TIMEOUT') }, { signal: controller.signal, sleep, random: () => 0.5 }), error => isBusyRetryAborted(error))
  assert.deepEqual([calls, slept], [1, 1])
  // Already aborted (a save flushed while the page closes): the attempt still runs and its result returns.
  calls = 0
  assert.equal(await retryWhileBusy(async () => { calls++; return 'saved' }, { signal: controller.signal }), 'saved')
  await assert.rejects(retryWhileBusy(async () => { calls++; throw refusal('WRITE_TIMEOUT') }, { signal: controller.signal }), error => isBusyRetryAborted(error) && error.cause.code === 'WRITE_TIMEOUT')
  assert.equal(calls, 2, 'no retry after the page went away')
  // The real sleep ends at once on abort.
  const live = new AbortController(), started = Date.now()
  const pending = retryWhileBusy(async () => { throw refusal('WRITE_TIMEOUT') }, { signal: live.signal, random: () => 0.999999, onRetry: () => queueMicrotask(() => live.abort()) })
  await assert.rejects(pending, error => isBusyRetryAborted(error))
  assert.ok(Date.now() - started < 1000)
})

test('exact budget boundary: a retry whose wait ends exactly at the deadline runs; one ms later it does not', async () => {
  const { retryWhileBusy } = retry()
  const busy = refusal('WRITE_TIMEOUT')
  for (const [start, expectRetry] of [[150_000 - 750, true], [150_000 - 749, false]]) {
    let t = 0, calls = 0
    // The first attempt itself takes `start` ms; the wait before retry 1 is 750 ms (random 0.5).
    const value = retryWhileBusy(async () => { if (++calls === 1) { t += start; throw busy } return 'ok' }, { now: () => t, sleep: async ms => { t += ms }, random: () => 0.5 })
    if (expectRetry) assert.equal(await value, 'ok')
    else await assert.rejects(value, error => error === busy)
    assert.equal(calls, expectRetry ? 2 : 1)
  }
  // A shared deadline overrides the default budget.
  let t = 0, calls = 0
  await assert.rejects(retryWhileBusy(async () => { calls++; throw busy }, { now: () => t, sleep: async ms => { t += ms }, random: () => 0.5, deadline: 2_250 }), error => error === busy)
  assert.equal(calls, 3, 'waits of 750 and 1500 fit in 2250 ms; the third would not')
})

test('a wait that ends past the deadline starts no retry, as when the device sleeps through the wait', async () => {
  const { retryWhileBusy } = retry()
  const busy = refusal('WRITE_TIMEOUT')
  let t = 0, calls = 0
  // The wait was planned to fit (750 ms of a 150 s budget), but the clock moved 160 s while it ran.
  await assert.rejects(retryWhileBusy(async () => { calls++; throw busy }, { now: () => t, sleep: async ms => { t += ms + 160_000 }, random: () => 0.5 }), error => error === busy)
  assert.equal(calls, 1, 'no attempt after the deadline')
  // A wait that ends inside the deadline still retries.
  t = 0; calls = 0
  assert.equal(await retryWhileBusy(async () => { if (++calls === 1) throw busy; return 'ok' }, { now: () => t, sleep: async ms => { t += ms }, random: () => 0.5 }), 'ok')
  assert.equal(calls, 2)
})

test('onRetry is never called for a final error, nor when the server-error cap ends the retries', async () => {
  const { retryWhileBusy } = retry()
  const seen = []
  await assert.rejects(retryWhileBusy(async () => { throw refusal('ACTION_REFUSED') }, { ...clock(), onRetry: info => seen.push(info) }))
  assert.equal(seen.length, 0)
  await assert.rejects(retryWhileBusy(async () => { throw new Error('An unexpected response was received from the server.') }, { ...clock(), onRetry: info => seen.push(info) }))
  assert.equal(seen.length, 3, 'only the three waits before server-error attempts 2 to 4')
})

test('a plain Error (a thrown server refusal such as maintenance or an expired support session) is retried to the cap, then rethrown unchanged', async () => {
  const { retryWhileBusy } = retry()
  const plain = new Error('An error occurred in the Server Components render.')
  let calls = 0
  await assert.rejects(retryWhileBusy(async () => { calls++; throw plain }, clock()), error => error === plain)
  assert.equal(calls, 4)
})

test('a changed sign-in or a sealed page stops before any attempt and sends nothing more', async () => {
  const { retryWhileBusy, SIGN_IN_CHANGED, SIGN_IN_CHANGED_MESSAGE } = retry()
  let allowed = false, calls = 0
  await assert.rejects(retryWhileBusy(async () => { calls++ }, { canSend: () => allowed }), error => error.userFacing === true && error.code === SIGN_IN_CHANGED && error.message === SIGN_IN_CHANGED_MESSAGE)
  assert.equal(calls, 0)
  allowed = true
  await assert.rejects(retryWhileBusy(async () => { calls++; allowed = false; throw refusal('WRITE_TIMEOUT') }, { ...clock(), canSend: () => allowed }), error => error.code === SIGN_IN_CHANGED)
  assert.equal(calls, 1, 'the retry after the change is never sent')
})

test('the real client boundary: a returned WRITE_TIMEOUT unwraps (lib/workspace-api.ts, lib/action-result.ts) into a busy error; "already submitted" is recognized', async () => {
  const ts = require('typescript')
  const refusalResult = (error, code) => ({ $action: 'outclass.action/v1', ok: false, error, code })
  let answer = refusalResult('This is taking longer than usual. Try again in a moment.', 'WRITE_TIMEOUT')
  // Every action module is a stand-in returning the current answer; everything else is the real code.
  const actionStub = new Proxy({}, { get: () => async () => answer })
  const cache = new Map()
  const load = file => {
    file = path.resolve(file)
    if (cache.has(file)) return cache.get(file).exports
    const mod = { exports: {} }; cache.set(file, mod)
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
    new Function('require', 'module', 'exports', code)(name => name.startsWith('@/actions/') ? actionStub
      : name === '@/lib/demo/loader' ? { demoGate: async () => false, loadDemoWorkspace: async () => ({}) }
      : name === '@/lib/workspace-read' ? { readWorkspace: async () => answer }
      : name.startsWith('@/') ? load(name.slice(2) + '.ts') : require(name), mod, mod.exports)
    return mod.exports
  }
  const api = load('lib/workspace-api.ts')
  const { busyRetryClass } = load('lib/busy-retry.ts')
  const { isAlreadySubmittedRefusal, APPLICATION_ALREADY_SUBMITTED_MESSAGE } = load('lib/student-applications.ts')
  const caught = async call => { try { await call() } catch (error) { return error } assert.fail('expected a refusal') }
  const busy = await caught(() => api.submitApplication({ clubId: 'c', answers: [] }))
  assert.equal(busy.name, 'UserFacingError'); assert.equal(busy.code, 'WRITE_TIMEOUT')
  assert.equal(busyRetryClass(busy, true), 'busy')
  assert.equal(busyRetryClass(await caught(() => api.saveApplicationDraft({ clubId: 'c', answers: [] })), true), 'busy')
  answer = refusalResult(APPLICATION_ALREADY_SUBMITTED_MESSAGE, 'ACTION_REFUSED')
  const done = await caught(() => api.submitApplication({ clubId: 'c', answers: [] }))
  assert.equal(busyRetryClass(done, true), 'final')
  assert.equal(isAlreadySubmittedRefusal(done), true)
  assert.equal(isAlreadySubmittedRefusal(busy), false)
  assert.equal(isAlreadySubmittedRefusal(new Error(APPLICATION_ALREADY_SUBMITTED_MESSAGE)), false, 'only a returned refusal, never a thrown message')
})

test('the form wires the retry: guard, shared deadline and label, already-submitted recovery, unmount abort, live status', () => {
  const form = fs.readFileSync('components/applications/application-form.tsx', 'utf8')
  assert.equal((form.match(/retryWhileBusy\(/g) || []).length, 2, 'autosave and the explicit save/submit')
  assert.equal((form.match(/canSend: sendGuard\(\)/g) || []).length, 2)
  // The guard follows the session's user id, not the token epoch (a refresh must not stop a retry).
  assert.match(form, /if \(autosaveSealed\(\)\) return false\s*const current = currentSessionUserId\?\.\(\)\s*return current === undefined \|\| \(current !== null && current === owner\)/)
  assert.doesNotMatch(form, /isReadAuthorityCurrent/)
  const auth = fs.readFileSync('contexts/auth-context.tsx', 'utf8')
  assert.match(auth, /sessionUserId\.current = session\?\.user\?\.id \?\? null;/, 'kept current from every Auth notification')
  assert.match(form, /deadline: shared\?\.deadline,\s*onRetry: \(\) => explicit\.current\?\.onRetry\(\)/)
  assert.match(form, /useEffect\(\(\) => \{\s*const controller = new AbortController\(\)[\s\S]*?return \(\) => controller\.abort\(\)/)
  assert.match(form, /recover: final \? error => isAlreadySubmittedRefusal\(error\)/, 'only a submit recovers from "already submitted"')
  assert.match(form, /if \(isBusyRetryAborted\(cause\)\) return/)
  assert.match(form, /role="status" aria-live="polite"[^>]*>\s*\{retrying \?/)
  const view = fs.readFileSync('components/views/application-tracker-view.tsx', 'utf8')
  assert.match(view, /if \(options\?\.confirm\) confirmTickets\.current\.requested\+\+/)
  assert.match(view, /tickets\.handled = tickets\.requested\s*void revalidate\(\)/, 'each confirmation is read once')
})

// One table, both implementations: the browser (busyRetryClass on the error the form sees) and the
// load test (retryClass on the response class k6 records). They differ only where documented.
const CASES = [
  // [label, browser error, k6 class, browser verdict, k6 verdict]
  ['busy timeout', () => refusal('WRITE_TIMEOUT'), 'refused:WRITE_TIMEOUT:this-is-taking-longer-than-usual-try-again', 'busy', 'busy'],
  ['busy conflict', () => refusal('WRITE_CONFLICT'), 'refused:WRITE_CONFLICT:someone-else-just-changed-this-try-again', 'busy', 'busy'],
  ['auth unavailable', () => refusal('AUTH_UNAVAILABLE'), 'refused:AUTH_UNAVAILABLE:we-couldn-t-confirm-your-sign-in-just', 'busy', 'busy'],
  ['closed', () => refusal('ACTION_REFUSED'), 'refused:ACTION_REFUSED:applications-are-closed-for-this-club-your-saved', 'final', 'final'],
  ['too long', () => refusal('TOO_LONG'), 'refused:TOO_LONG:your-answer-is-too-long', 'final', 'final'],
  ['no response', () => new TypeError('Failed to fetch'), 'network:1211', 'network', 'network'],
  ['timeout', () => new TypeError('Load failed'), 'network:timeout', 'network', 'network'],
  ['thrown 500', () => Object.assign(new Error('masked'), { digest: '1' }), 'thrown:http-500', 'server', 'server'],
  ['platform 504', () => new Error('An unexpected response was received from the server.'), 'http-504:FUNCTION_INVOCATION_TIMEOUT', 'server', 'server'],
  ['rate limited', () => new Error('An unexpected response was received from the server.'), 'http-429', 'server', 'server'],
  // Documented difference (docs/loadtest.md): the browser cannot tell a 4xx from a 5xx; k6 stops.
  ['firewall 403', () => new Error('An unexpected response was received from the server.'), 'http-403:FORBIDDEN', 'server', 'final'],
]
test('one case table: browser and load-test retry classes agree except the documented 4xx case', async () => {
  const { busyRetryClass } = retry()
  const lib = await import(path.join(__dirname, '..', 'scripts', 'loadtest', 'lib.mjs'))
  for (const [label, error, cls, browser, k6] of CASES) {
    assert.equal(busyRetryClass(error(), true), browser, `browser: ${label}`)
    assert.equal(lib.retryClass(cls), k6, `k6: ${label}`)
  }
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
