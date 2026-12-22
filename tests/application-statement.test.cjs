// The one-statement application save (utils/application-statement.ts, migration
// 20261130120000_application_single_statement_save): result-code mapping, the fallback to the
// interactive path, and how actions/applications.ts chooses between them. The database side
// runs in tests/application-single-statement-native.test.cjs.
const { splitReceipt } = require('./helpers/application-receipt.cjs')
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { loader } = require('./helpers/communications-loader.cjs')
const { clubWriteMock } = require('./helpers/club-write-mock.cjs')
const { UVA, schoolScope } = require('./helpers/school-scope.cjs')

const clubId = '00000000-0000-4000-8000-000000000001', questionId = '00000000-0000-4000-8000-000000000002'
const input = { clubId, answers: [{ questionId, response: 'Because.' }] }
const statementModule = () => loader({})('utils/application-statement.ts')
const MISSING = 'function public.outclass_save_application(text, text, text, boolean, timestamp with time zone, text, text, text, text, text, boolean, text, text, text) does not exist'
const DENIED = 'permission denied for function outclass_save_application'
const rawError = (sqlState, message = 'x') => Object.assign(new Error(`\nInvalid \`prisma.$queryRaw()\` invocation:\n\nRaw query failed. Code: \`${sqlState}\`. Message: \`${message}\``), { code: 'P2010', meta: { code: sqlState, message } })

test('result codes map to the interactive path\'s exact refusals', () => {
  const s = statementModule()
  const suspension = loader({})('lib/club-suspension.ts'), student = loader({})('lib/student-applications.ts')
  assert.deepEqual(s.applicationStatementOutcome({ result: 'OK', application_id: 'app' }), { kind: 'written', applicationId: 'app' })
  assert.deepEqual(s.applicationStatementOutcome({ result: 'STALE_QUESTIONS', application_id: null }), { kind: 'stale', reason: 'STALE_QUESTIONS' })
  assert.deepEqual(s.applicationStatementOutcome({ result: 'STALE', application_id: null }), { kind: 'stale', reason: 'STALE' })
  const refusal = (result, message, code) => assert.throws(() => s.applicationStatementOutcome({ result, application_id: null }), e => e.name === 'ActionError' && e.message === message && e.code === code)
  refusal('SUSPENDED', suspension.CLUB_SUSPENDED_MESSAGE, 'CLUB_SUSPENDED')
  refusal('CLOSED', 'Applications are closed for this club. Your saved draft is retained.', 'ACTION_REFUSED')
  refusal('SUBMITTED', 'This application has already been submitted. Reload to see its current status.', 'ACTION_REFUSED')
  assert.equal(student.APPLICATIONS_CLOSED_MESSAGE, 'Applications are closed for this club. Your saved draft is retained.')
  // Anything else is an unexpected error, never a refusal the student would read.
  for (const row of [undefined, { result: 'OK', application_id: null }, { result: 'NOPE' }])
    assert.throws(() => s.applicationStatementOutcome(row), e => e.name !== 'ActionError')
})

test('the SQLSTATE is read from the engine, a driver adapter or the message', () => {
  const s = statementModule()
  assert.equal(s.rawQuerySqlState(rawError('42883')), '42883')
  assert.equal(s.rawQuerySqlState({ code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '42501' } } } }), '42501')
  assert.equal(s.rawQuerySqlState({ code: 'P2010', message: 'Raw query failed. Code: `40P01`. Message: `deadlock detected`' }), '40P01')
  assert.equal(s.rawQuerySqlState({ code: 'P1001', message: 'unreachable' }), null)
  assert.equal(s.isStatementUnavailable(rawError('42883', MISSING)), true)
  assert.equal(s.isStatementUnavailable(rawError('42501', DENIED)), true)
  // The driver adapter's shape names the function in its cause.
  assert.equal(s.isStatementUnavailable({ code: 'P2010', message: 'Raw query failed.', meta: { driverAdapterError: { cause: { originalCode: '42501', originalMessage: DENIED } } } }), true)
  // A fault inside the body is not "unavailable": it must surface, not fall back.
  assert.equal(s.isStatementUnavailable(rawError('42501', 'permission denied for table ApplicationAnswer')), false)
  assert.equal(s.isStatementUnavailable(rawError('42883', 'function gen_random_uuid() does not exist')), false)
  assert.equal(s.isStatementUnavailable(rawError('40P01')), false)
  assert.equal(s.isStatementUnavailable(rawError('55P03')), false)
})

test('one call sends every re-check input; a missing function backs off without refusing', async () => {
  const s = statementModule()
  const calls = []
  const db = { $queryRaw: async (strings, ...values) => { calls.push({ sql: strings.join('?'), values }); return [{ result: 'OK', application_id: 'app' }] } }
  const base = { studentId: 's', clubId, schoolId: 'school-uva', submit: true, now: new Date('2026-11-30T12:00:00.000Z'), testRequirement: 'OPTIONAL', profile: null, questions: [], roundId: 'r', applicationId: null, checkCycle: true, cycleId: null, expectedAnswers: null, answers: [{ questionId, response: 'A' }], formVersion: `fv1:${'a'.repeat(64)}` }
  assert.deepEqual(await s.runApplicationStatement(db, base), { kind: 'written', applicationId: 'app' })
  assert.equal(calls.length, 1)
  assert.match(calls[0].sql, /FROM public\.outclass_save_application\(/)
  assert.equal(calls[0].values.length, 15)
  assert.equal(calls[0].values[14], base.formVersion, 'the form version the answers were validated against is stored with them')
  // A missing profile and an unmade other-tab check are SQL NULL, not the JSON literal null.
  // No parameter is ever NULL (the Rust engine need not type one): a missing profile and an unmade
  // other-tab check are the JSON text 'null'; absent ids are ''.
  assert.ok(calls[0].values.every(v => v !== null && v !== undefined), JSON.stringify(calls[0].values))
  assert.equal(calls[0].values[6], 'null'); assert.equal(calls[0].values[12], 'null')
  assert.equal(calls[0].values[9], ''); assert.equal(calls[0].values[11], '')
  // and no parameter is cast straight to jsonb: JSON goes as ::text and is cast inside the function.
  assert.doesNotMatch(calls[0].sql, /::jsonb/i)
  assert.doesNotMatch(fs.readFileSync('utils/application-statement.ts', 'utf8'), /\}::jsonb/i)
  assert.equal(calls[0].values[4], '2026-11-30T12:00:00.000Z')
  assert.equal(calls[0].values[13], JSON.stringify([[questionId, 'A']]))

  const warn = console.warn, logged = []
  console.warn = line => logged.push(line)
  try {
    assert.equal(s.applicationStatementEnabled(), true)
    // Any other 42501 surfaces and does not back off.
    const denied = rawError('42501', 'permission denied for table ApplicationAnswer')
    await assert.rejects(s.runApplicationStatement({ $queryRaw: async () => { throw denied } }, base), e => e === denied)
    assert.equal(s.applicationStatementEnabled(), true)
    assert.deepEqual(await s.runApplicationStatement({ $queryRaw: async () => { throw rawError('42883', MISSING) } }, base), { kind: 'unavailable' })
    assert.equal(s.applicationStatementEnabled(), false)
    assert.equal(s.applicationStatementEnabled(Date.now() + s.STATEMENT_UNAVAILABLE_BACKOFF_MS + 1), true)
  } finally { console.warn = warn }
  assert.deepEqual(logged.map(l => JSON.parse(l)), [{ event: 'application.statement.unavailable', code: '42883' }])
  // Contention is the caller's to classify; it is never mistaken for a missing function.
  const deadlock = rawError('40P01')
  await assert.rejects(statementModule().runApplicationStatement({ $queryRaw: async () => { throw deadlock } }, base), e => e === deadlock)
  const previous = process.env.OUTCLASS_APPLY_SINGLE_STATEMENT
  process.env.OUTCLASS_APPLY_SINGLE_STATEMENT = 'off'
  try { assert.equal(statementModule().applicationStatementEnabled(), false) } finally { if (previous === undefined) delete process.env.OUTCLASS_APPLY_SINGLE_STATEMENT; else process.env.OUTCLASS_APPLY_SINGLE_STATEMENT = previous }
})

/** The action with a database whose function answers `statement` (a function of the call). */
function harness({ statement, allowed = true, status = 'DRAFTING' } = {}) {
  const seen = { statements: 0, interactive: 0, reads: 0 }
  const models = {
    club: { findUnique: async () => { seen.reads++; return { schoolId: UVA.id, testRequirement: 'OPTIONAL', applicationOpen: true, applicationDeadline: null } } },
    studentProfile: { findUnique: async () => ({ id: 'profile', phone: '+14345550123', graduatedAt: null, satScore: null, actScore: null }) },
    applicationQuestion: { findMany: async () => [{ id: questionId, prompt: 'Why?', type: 'ESSAY', required: true, options: [], wordLimit: 50, showIf: null }] },
    pipelineRound: { findFirst: async () => ({ id: 'round' }) },
    recruitmentCycle: { findMany: async () => [{ id: 'cycle', createdAt: new Date() }] },
    application: { findFirst: async () => ({ id: 'app', status, recruitmentCycleId: null }), updateMany: async () => ({ count: status === 'DRAFTING' ? 1 : 0 }) },
    applicationAnswer: { findMany: async () => [], deleteMany: async () => {}, createMany: async () => {} },
  }
  const prisma = { ...models, $queryRaw: async (strings, ...values) => {
    const sql = strings.join('?')
    if (sql.includes('outclass_save_application')) { seen.statements++; seen.last = values; return statement(seen.statements) }
    return []
  } }
  const tx = { ...models, $queryRaw: async () => [] }
  const api = loader({
    '@/utils/auth': { requireAuth: async () => ({ user: { id: 'student' } }) },
    '@/utils/club-write-transaction': clubWriteMock({ singleStatementWriteAllowed: async () => allowed, clubWriteTransaction: async fn => { seen.interactive++; return fn(tx) } }),
    '@/utils/prisma': { prisma },
    '@/utils/official-panel-schedule': {},
    '@/utils/school-scope': schoolScope(),
    'next/cache': { revalidatePath: () => {} },
  })('actions/applications.ts')
  return { api, seen }
}

test('a written statement is the whole save: no interactive transaction', async () => {
  const { api, seen } = harness({ statement: () => [{ result: 'OK', application_id: 'app' }] })
  const saved = await api.submitApplication(input)
  assert.deepEqual(splitReceipt(saved.data), { success: true, applicationId: 'app' })
  assert.deepEqual([seen.statements, seen.interactive], [1, 0])
  // The early read's facts go to the statement for its re-checks under the locks.
  const [studentId, club, school, submit, , requirement, profile, questions, round, application, checkCycle, cycle, , , formVersion] = seen.last
  assert.deepEqual([studentId, club, school, submit, requirement, round, application, checkCycle, cycle], ['student', clubId, UVA.id, true, 'OPTIONAL', 'round', 'app', true, 'cycle'])
  assert.deepEqual(JSON.parse(profile), { alumni: false, phone: '+14345550123', sat: null, act: null })
  // The prompt is re-checked too: an answer is never stored under a question reworded after the early read.
  assert.deepEqual(JSON.parse(questions), [{ id: questionId, prompt: 'Why?', type: 'ESSAY', required: true, options: [], wordLimit: 50, characterLimit: null, showIf: null }])
  assert.match(formVersion, /^fv1:[0-9a-f]{64}$/)
})

test('stale and missing-function results hand the save to the interactive path', async () => {
  const stale = harness({ statement: () => [{ result: 'STALE_CYCLE', application_id: null }] })
  const warnBefore = console.warn, logged = []; console.warn = line => logged.push(JSON.parse(line))
  try { assert.equal((await stale.api.saveApplicationDraft(input)).ok, true) } finally { console.warn = warnBefore }
  assert.deepEqual([stale.seen.statements, stale.seen.interactive], [1, 1])
  assert.deepEqual(logged, [{ event: 'application.statement.stale', reason: 'STALE_CYCLE' }])

  const warn = console.warn; console.warn = () => {}
  try {
    const missing = harness({ statement: () => { throw rawError('42883', MISSING) } })
    assert.equal((await missing.api.submitApplication(input)).ok, true)
    assert.deepEqual([missing.seen.statements, missing.seen.interactive], [1, 1])
    // Backing off: the next save skips the early read and the statement entirely.
    const reads = missing.seen.reads
    assert.equal((await missing.api.submitApplication(input)).ok, true)
    assert.deepEqual([missing.seen.statements, missing.seen.interactive], [1, 2])
    assert.equal(missing.seen.reads, reads + 1, 'only the interactive path read the club')
  } finally { console.warn = warn }
})

test('statement refusals, retries and timeouts keep the interactive path\'s envelopes', async () => {
  const info = console.info; console.info = () => {}
  const warn = console.warn; const warned = []; console.warn = line => warned.push(JSON.parse(line))
  try {
    const submitted = harness({ statement: () => [{ result: 'SUBMITTED', application_id: null }] })
    const refused = await submitted.api.saveApplicationDraft(input)
    assert.deepEqual([refused.ok, refused.code, refused.error], [false, 'ACTION_REFUSED', 'This application has already been submitted. Reload to see its current status.'])
    assert.equal(submitted.seen.interactive, 0)

    const suspended = harness({ statement: () => [{ result: 'SUSPENDED', application_id: null }] })
    assert.equal((await suspended.api.submitApplication(input)).code, 'CLUB_SUSPENDED')

    // A deadlock victim was rolled back whole: one re-run of the statement.
    const deadlock = harness({ statement: n => { if (n === 1) throw rawError('40P01'); return [{ result: 'OK', application_id: 'app' }] } })
    assert.equal((await deadlock.api.submitApplication(input)).ok, true)
    assert.deepEqual([deadlock.seen.statements, deadlock.seen.interactive], [2, 0])

    // A lock timeout is not retried and reads as the shared busy wording.
    const busy = harness({ statement: () => { throw rawError('55P03') } })
    const timeout = await busy.api.submitApplication(input)
    assert.deepEqual([timeout.ok, timeout.code], [false, 'WRITE_TIMEOUT'])
    assert.deepEqual([busy.seen.statements, busy.seen.interactive], [1, 0])
    assert.deepEqual(warned.at(-1), { event: 'write.contention.exhausted', path: 'applications.submit', kind: 'timeout', code: '55P03' })

    // The role's statement_timeout cancelling the statement (57014) reads as the same busy wording, not a 500.
    const cancelled = harness({ statement: () => { throw rawError('57014', 'canceling statement due to statement timeout') } })
    const busyAgain = await cancelled.api.submitApplication(input)
    assert.deepEqual([busyAgain.ok, busyAgain.code], [false, 'WRITE_TIMEOUT'])
    assert.deepEqual([cancelled.seen.statements, cancelled.seen.interactive], [1, 0])
    assert.deepEqual(warned.at(-1), { event: 'write.contention.exhausted', path: 'applications.submit', kind: 'timeout', code: '57014' })

    // A real fault inside the function body surfaces as an unexpected error, with no fallback.
    const fault = harness({ statement: () => { throw rawError('42501', 'permission denied for table ApplicationAnswer') } })
    await assert.rejects(fault.api.submitApplication(input), /permission denied for table/)
    assert.equal(fault.seen.interactive, 0)
  } finally { console.info = info; console.warn = warn }
})

test('support impersonation keeps the audited interactive transaction', async () => {
  const { api, seen } = harness({ allowed: false, statement: () => assert.fail('no statement during impersonation') })
  assert.equal((await api.submitApplication(input)).ok, true)
  assert.deepEqual([seen.statements, seen.interactive], [0, 1])
  assert.match(fs.readFileSync('utils/club-write-transaction.ts', 'utf8'), /export async function singleStatementWriteAllowed\(\) \{\n\s*return !\(await supportRequested\(\)\);/)
})

test('supportRequested reads only the support cookie or transaction scope and never calls Auth', async () => {
  const ts = require('typescript')
  const source = fs.readFileSync('utils/support-audit.ts', 'utf8')
  let cookie = false, cookieError = null, authCalls = 0
  const mocks = {
    'next/headers': { cookies: async () => { if (cookieError) throw cookieError; return { has: name => cookie && name === 'outclass_view_as' } } },
    '@/lib/platform-view-as': { PLATFORM_VIEW_COOKIE: 'outclass_view_as' },
    '@/utils/platform-view-as': { platformViewSession: async () => { authCalls++; return null } },
  }
  const m = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(n => n in mocks ? mocks[n] : require(n), m, m.exports)
  const { supportRequested, supportContext, supportInternal, supportTransactionScope } = m.exports
  assert.equal(await supportRequested(), false, 'no cookie: a student request may take the one-statement path')
  cookie = true
  assert.equal(await supportRequested(), true, 'a support cookie keeps the interactive path')
  assert.equal(authCalls, 0, 'deciding the path makes no Auth call')
  await assert.rejects(supportContext(), /Impersonation expired/, 'an expired support session is still refused by supportContext')
  assert.equal(authCalls, 1)
  assert.equal(await supportInternal.run(true, () => supportRequested()), false, 'internal audit scope is not a support request')
  assert.equal(await supportTransactionScope.run({ session: null, validate: async () => {} }, () => supportRequested()), false)
  assert.equal(await supportTransactionScope.run({ session: { id: 's' }, validate: async () => { throw new Error('must not validate') } }, () => supportRequested()), true, 'inside a support transaction, no revalidation is triggered')
  cookieError = new Error('cookies was called outside a request scope')
  assert.equal(await supportRequested(), false, 'outside a request there is no support session')
  cookieError = new Error('boom')
  await assert.rejects(supportRequested(), /boom/, 'other cookie errors still throw')
  assert.equal(authCalls, 1)
})

test('the migration takes the interactive path\'s locks in its order and is executable by server roles only', () => {
  const sql = fs.readFileSync('prisma/migrations/20261130120000_application_single_statement_save/migration.sql', 'utf8')
  const share = sql.indexOf('FROM "Club" c WHERE c.id = p_club_id FOR SHARE'), update = sql.indexOf('FROM "User" u WHERE u.id = p_student_id FOR UPDATE')
  assert.ok(share > 0 && update > share, 'club FOR SHARE, then the student FOR UPDATE')
  assert.match(sql, /SECURITY INVOKER/); assert.doesNotMatch(sql, /SECURITY DEFINER/)
  assert.match(sql, /SET search_path = pg_catalog, public\nSET lock_timeout = '3s'/)
  assert.match(sql, /^BEGIN;\nSET LOCAL lock_timeout = '3s';\nSET LOCAL statement_timeout = '10s';/m)
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.outclass_save_application\(/)
  assert.match(sql, /REVOKE ALL ON FUNCTION %s FROM PUBLIC/); assert.match(sql, /ARRAY\['anon', 'authenticated'\]/)
  assert.match(sql, /'outclass_production_app', 'outclass_web_runtime'/)
})

test('every ApplicationQuestion column is re-checked by the statement or deliberately left out', () => {
  // A new question column that validation reads (PR #532's characterLimit, for one) must join both
  // fingerprints, in a new CREATE OR REPLACE migration and in saveInOneStatement, or a change to it
  // between the early read and the locks would go unnoticed.
  const schema = fs.readFileSync('prisma/schema.prisma', 'utf8')
  const model = /model ApplicationQuestion \{([\s\S]*?)\n\}/.exec(schema)[1]
  const scalars = model.split('\n').map(line => /^\s*(\w+)\s+(\w+)(\[\])?\??/.exec(line)).filter(Boolean)
    .filter(([, , type]) => /^(String|Int|Boolean|Json|DateTime|Float|QuestionType)$/.test(type)).map(([, name]) => name).sort()
  // The newest migration that defines the function is the one the action calls.
  const defining = fs.readdirSync('prisma/migrations').sort().reverse()
    .map(name => `prisma/migrations/${name}/migration.sql`).filter(file => fs.existsSync(file))
    .find(file => /CREATE OR REPLACE FUNCTION public\.outclass_save_application\(/.test(fs.readFileSync(file, 'utf8')))
  const sql = fs.readFileSync(defining, 'utf8')
  const sqlKeys = [...(/jsonb_build_object\(\s*'id', q\.id([\s\S]*?)\) ORDER BY q\."order"/.exec(sql)[0].matchAll(/'(\w+)',/g))].map(m => m[1]).sort()
  const action = fs.readFileSync('actions/applications.ts', 'utf8')
  const tsKeys = [...(/questions: plan\.questions\.map\(q => \(\{([^}]*)\}\)\)/.exec(action)[1].matchAll(/(\w+): q\./g))].map(m => m[1]).sort()
  assert.deepEqual(tsKeys, sqlKeys)
  // Not compared: the owning club and archive time (both filtered on), order (it fixes the array
  // order both sides compare) and the replaced question's id (history, not what the form asks).
  // The prompt is compared since 20261217120000: an answer is never stored under a reworded question.
  const leftOut = ['archivedAt', 'clubId', 'order', 'replacesId']
  assert.deepEqual(scalars, [...sqlKeys, ...leftOut].sort())
})
