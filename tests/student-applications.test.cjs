const {unwrapActions}=require('./helpers/action-result.cjs');
const { splitReceipt } = require('./helpers/application-receipt.cjs')
const {clubWriteMock}=require('./helpers/club-write-mock.cjs');
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
const { UVA, schoolScope } = require('./helpers/school-scope.cjs')
function load(file, mocks = {}) {
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', code)(name => name in mocks ? mocks[name] : name.startsWith("@/") ? load(name.replace("@/", "") + ".ts",mocks) : require(name), mod, mod.exports)
  return mod.exports
}
const helpers = load('lib/student-applications.ts')
const clubId = '00000000-0000-4000-8000-000000000001'
const questionId = '00000000-0000-4000-8000-000000000002'
const question = { id: questionId, prompt: 'Why this club?', type: 'ESSAY', required: true, wordLimit: 3 }
function setup({ status = 'DRAFTING', profile = true, questions = [question], testRequirement = 'OPTIONAL', userId = 'student', applicationOpen = true, applicationDeadline = null } = {}) {
  const calls = []
  const tx = {
    $queryRaw: async()=>[],
    club: { findUnique: async () => ({ schoolId: UVA.id, testRequirement, applicationOpen, applicationDeadline }) },
    studentProfile: { findUnique: async () => profile ? (typeof profile === 'object' ? { phone: '+14345550123', ...profile } : { id: 'profile', phone: '+14345550123' }) : null },
    applicationQuestion: { findMany: async args => { calls.push(['questions', args]); return questions } },
    pipelineRound: { findFirst: async () => ({ id: 'first-round' }) },
    recruitmentCycle: { findMany: async () => [] },
    application: {
      // The current application is the student's non-rejected one for the club.
      findFirst: async args => { calls.push(['owner', args]); return { id: 'app', status } },
      updateMany: async args => { calls.push(['update', args]); return { count: status === 'DRAFTING' ? 1 : 0 } },
    },
    applicationAnswer: {
      deleteMany: async args => calls.push(['delete', args]),
      createMany: async args => calls.push(['answers', args]),
    },
  }
  const actions = unwrapActions(load('actions/applications.ts', {
    '@/lib/student-applications': helpers,
    '@/utils/school-scope': schoolScope(),
    '@/utils/auth': { requireAuth: async () => ({ user: { id: userId } }) },
    '@/utils/club-write-transaction': clubWriteMock({ clubWriteTransaction: async fn => fn(tx) }),
    '@/utils/prisma': { prisma: { $transaction: async fn => fn(tx) } },
    'next/cache': { revalidatePath: () => {} },
  }))
  return { ...actions, calls }
}
test('draft permits incomplete and over-limit essays; submission enforces requirements', () => {
  assert.deepEqual(helpers.answerErrors([question], [], false), {})
  assert.ok(helpers.answerErrors([question], [], true)[questionId])
  const answers = [{ questionId, response: 'one two three four' }]
  assert.deepEqual(helpers.answerErrors([question], answers, false), {})
  assert.ok(helpers.answerErrors([question], answers, true)[questionId])
  assert.equal(helpers.wordCount('  one\n two\tthree  '), 3)
})
test('question ownership, duplicates, and unsafe attachment links are rejected', () => {
  assert.ok(Object.keys(helpers.answerErrors([question], [{ questionId: 'foreign', response: 'answer' }], false)).length)
  assert.ok(helpers.answerErrors([question], [{ questionId, response: 'a' }, { questionId, response: 'b' }], false)[questionId])
  assert.ok(helpers.answerErrors([{ ...question, type: 'FILE_UPLOAD' }], [{ questionId, response: 'javascript:alert(1)' }], false)[questionId])
})
test('draft save is authenticated, conditional on draft state, and preserves status', async () => {
  const { saveApplicationDraft, calls } = setup()
  await saveApplicationDraft({ clubId, answers: [{ questionId, response: '' }] })
  assert.deepEqual(calls.find(([name]) => name === 'owner')[1].where, { studentId: 'student', clubId, status: { not: 'REJECTED' } })
  const update = calls.find(([name]) => name === 'update')[1]
  assert.deepEqual(update.where, { id: 'app', studentId: 'student', status: 'DRAFTING' })
  // The draft also records the form version it was written against (status is unchanged).
  assert.deepEqual(Object.keys(update.data).sort(), ['formVersion', 'status'])
  assert.equal(update.data.status, 'DRAFTING')
  assert.match(update.data.formVersion, /^fv1:[0-9a-f]{64}$/)
})
test('draft save and repeat submission cannot overwrite submitted answers', async () => {
  for (const method of ['saveApplicationDraft', 'submitApplication']) {
    const context = setup({ status: 'SUBMITTED' })
    await assert.rejects(context[method]({ clubId, answers: [{ questionId, response: 'My answer' }] }), /already been submitted/)
    assert.equal(context.calls.some(([name]) => name === 'delete'), false)
  }
})
test('closed and past-deadline applications allow draft saves but reject submission before any answer writes', async () => {
  const input={clubId,answers:[{questionId,response:'My answer'}]}
  for(const configuration of [{applicationOpen:false},{applicationDeadline:new Date('2000-01-01')}]) {
    const closed=setup(configuration)
    await assert.rejects(closed.submitApplication(input),/closed/)
    assert.equal(closed.calls.some(([name])=>['update','delete','answers'].includes(name)),false)
    await closed.saveApplicationDraft(input)
    assert.equal(closed.calls.find(([name])=>name==='update')[1].data.status,'DRAFTING')
  }
})
test('submission requires profile and validated responses before writing', async () => {
  const missing = setup({ profile: false })
  await assert.rejects(missing.submitApplication({ clubId, answers: [] }), /profile/)
  assert.equal(missing.calls.length, 0)
  const invalid = setup()
  await assert.rejects(invalid.submitApplication({ clubId, answers: [] }), /needs a response/)
  assert.equal(invalid.calls.some(([name]) => name === 'update'), false)
})
test('submission transitions once to the first round and saves exact answers', async () => {
  const { submitApplication, calls } = setup()
  assert.deepEqual(splitReceipt(await submitApplication({ clubId, answers: [{ questionId, response: 'My answer' }] }), [{ questionId, response: 'My answer' }]), { success: true, applicationId: 'app' })
  const update = calls.find(([name]) => name === 'update')[1]
  assert.equal(update.data.status, 'SUBMITTED')
  assert.equal(update.data.roundId, 'first-round')
  assert.ok(update.data.submittedAt instanceof Date)
  assert.deepEqual(calls.find(([name]) => name === 'answers')[1].data, [{ applicationId: 'app', questionId, response: 'My answer' }])
})

test('submission enforces club SAT/ACT policy; drafts remain available without required scores', async () => {
  const input = { clubId, answers: [{ questionId, response: 'My answer' }] }
  await setup({testRequirement:'SAT_OR_ACT',profile:{actScore:32}}).submitApplication(input)
  await setup({testRequirement:'SAT_OR_ACT',profile:{satScore:1500}}).submitApplication(input)
  await assert.rejects(setup({testRequirement:'BOTH',profile:{actScore:32}}).submitApplication(input), /SAT\/ACT requirement/)
  await setup({testRequirement:'BOTH',profile:{actScore:32,satScore:1500}}).submitApplication(input)
  await setup({testRequirement:'BOTH'}).saveApplicationDraft(input)
})

test('FILE_UPLOAD accepts private owned paths and external links but rejects unsafe/foreign attachments', async () => {
 const fileQuestion={...question,type:'FILE_UPLOAD'},path=clubId+'/application.pdf'
 assert.deepEqual(helpers.answerErrors([fileQuestion],[{questionId,response:path}],true),{})
 assert.deepEqual(helpers.answerErrors([fileQuestion],[{questionId,response:'https://example.test/document.pdf'}],true),{})
 assert.equal(helpers.applicationAttachmentUrl(path,'application',questionId),'/api/application-attachments?applicationId=application&questionId='+questionId)
 for(const response of ['javascript:alert(1)',clubId+'/../secret.pdf',clubId+'/%2e%2e.pdf',clubId+'/folder/file.pdf',clubId+'/file.pdf?other',clubId+'/file.pdf#fragment'])
   assert.ok(helpers.answerErrors([fileQuestion],[{questionId,response}],false)[questionId])
 const h=setup({questions:[fileQuestion]})
 await assert.rejects(h.saveApplicationDraft({clubId,answers:[{questionId,response:path}]}),/own uploaded/)
 assert.ok(!h.calls.some(call=>call[0]==='update'))
})

test('owned private attachments persist unchanged in drafts and submissions',async()=>{
 for(const method of ['saveApplicationDraft','submitApplication']){
  const h=setup({userId:clubId,questions:[{...question,type:'FILE_UPLOAD'}]})
  const response=clubId+'/application.pdf'
  await h[method]({clubId,answers:[{questionId,response}]})
  assert.equal(h.calls.find(call=>call[0]==='answers')[1].data[0].response,response)
 }
})

test('student status projection remains owned and exposes only public round names and booking details', async () => {
  let query
  const actions = unwrapActions(load('actions/applications.ts', {
    '@/utils/auth': { requireAuth: async () => ({ user: { id: 'authenticated-student' } }) },
    '@/utils/prisma': { prisma: { application: { findMany: async input => { query = input; return [] } } } },
    'next/cache': { revalidatePath() {} },
  }))
  await actions.getStudentApplications()
  assert.deepEqual(query.where, { studentId: 'authenticated-student' })
  assert.deepEqual(query.select.club.select.pipelineRounds, { where: { archivedAt: null }, select: { id: true, name: true, order: true }, orderBy: { order: 'asc' } })
  assert.deepEqual(query.select.round.select, { id: true, name: true, order: true })
  assert.deepEqual(query.select.bookings.select, { id: true, roundId: true, slot: { select: { startTime: true, endTime: true, location: true } } })
  assert.equal(query.select.scores, undefined)
  assert.equal(query.select.notes, undefined)
})

test('submission requires a phone number on the profile; drafts still save without one', async () => {
  const body = { clubId, answers: [{ questionId, response: 'My answer' }] }
  for (const phone of [null, '', '4345550123', 'not a number']) {
    const missing = setup({ profile: { id: 'profile', phone } })
    await assert.rejects(missing.submitApplication(body), /Add a phone number to your profile before submitting/)
    assert.equal(missing.calls.some(call => call[0] === 'update'), false)
    assert.deepEqual(splitReceipt(await setup({ profile: { id: 'profile', phone } }).saveApplicationDraft(body), body.answers), { success: true, applicationId: 'app' })
  }
  assert.deepEqual(splitReceipt(await setup({ profile: { id: 'profile', phone: '+442079460958' } }).submitApplication(body), body.answers), { success: true, applicationId: 'app' })
})

test('short answers: the server refuses submission over the club character limit before any write; drafts save up to the maximum', async () => {
  const short = { id: questionId, prompt: 'Preferred name?', type: 'SHORT_ANSWER', required: true, wordLimit: null, characterLimit: 5 }
  const over = setup({ questions: [short] })
  await assert.rejects(over.submitApplication({ clubId, answers: [{ questionId, response: 'Samuel' }] }), /within 5 characters/)
  await assert.rejects(over.submitApplication({ clubId, answers: [{ questionId, response: 'Sa\nm' }] }), /one line/)
  assert.equal(over.calls.some(([name]) => name === 'update' || name === 'answers' || name === 'delete'), false)
  const draft = setup({ questions: [short] })
  await draft.saveApplicationDraft({ clubId, answers: [{ questionId, response: 'Samuel' }] })
  assert.deepEqual(draft.calls.find(([name]) => name === 'answers')[1].data, [{ applicationId: 'app', questionId, response: 'Samuel' }])
  const huge = setup({ questions: [short] })
  await assert.rejects(huge.saveApplicationDraft({ clubId, answers: [{ questionId, response: 'x'.repeat(501) }] }), /within 500 characters/)
  assert.equal(huge.calls.some(([name]) => name === 'answers'), false)
  const ok = setup({ questions: [short] })
  assert.deepEqual(splitReceipt(await ok.submitApplication({ clubId, answers: [{ questionId, response: 'Sam' }] }), [{ questionId, response: 'Sam' }]), { success: true, applicationId: 'app' })
})

// Apply surge (perf/apply-surge): no app-wide cache wipe, one short retry for a rolled-back
// conflict, busy wording for timeouts and pool exhaustion, and fewer statements per submit.
function surge({ failures = [], stored = [], status = 'DRAFTING', existing = true } = {}) {
  const calls = [], revalidated = []
  let attempts = 0
  const tx = {
    $queryRaw: async () => [],
    club: { findUnique: async () => ({ schoolId: UVA.id, testRequirement: 'OPTIONAL', applicationOpen: true, applicationDeadline: null }) },
    studentProfile: { findUnique: async args => { calls.push(['profile', args]); return { id: 'profile', phone: '+14345550123', graduatedAt: null } } },
    applicationQuestion: { findMany: async () => [question] },
    pipelineRound: { findFirst: async () => ({ id: 'first-round' }) },
    recruitmentCycle: { findMany: async () => [] },
    application: {
      findFirst: async () => existing ? { id: 'app', status } : null,
      updateMany: async () => { calls.push(['update']); return { count: status === 'DRAFTING' ? 1 : 0 } },
      create: async () => { calls.push(['create']); return { id: 'new-app' } },
    },
    applicationAnswer: {
      // Stored rows of current (unarchived) questions, with the question relation when it is selected.
      findMany: async ({ select } = {}) => select?.question ? stored.map(row => ({ ...row, question: { archivedAt: null } })) : stored,
      deleteMany: async () => calls.push(['delete']),
      createMany: async () => calls.push(['answers']),
    },
  }
  const actions = load('actions/applications.ts', {
    '@/lib/student-applications': helpers,
    '@/utils/school-scope': schoolScope(),
    '@/utils/auth': { requireAuth: async () => ({ user: { id: 'student' } }) },
    '@/utils/club-write-transaction': clubWriteMock({ clubWriteTransaction: async fn => { attempts++; const failure = failures.shift(); if (failure) throw failure; return fn(tx) } }),
    '@/utils/prisma': { prisma: {} },
    'next/cache': { revalidatePath: (...args) => revalidated.push(args), revalidateTag: (...args) => revalidated.push(args) },
  })
  return { ...actions, calls, revalidated, attempts: () => attempts }
}
const surgeInput = { clubId, answers: [{ questionId, response: 'one two' }] }

test('submit and draft save revalidate nothing: no app-wide layout wipe, no re-render of the calling page', async () => {
  for (const method of ['submitApplication', 'saveApplicationDraft']) {
    const context = surge()
    assert.equal((await context[method](surgeInput)).ok, true)
    assert.deepEqual(context.revalidated, [])
  }
  assert.doesNotMatch(fs.readFileSync('actions/applications.ts', 'utf8'), /revalidatePath\(|from "next\/cache"/)
})

test('lock, statement, transaction and pool timeouts return the busy wording without a retry', async () => {
  const { WRITE_TIMEOUT_MESSAGE } = load('lib/write-contention.ts')
  const failures = [
    { code: 'P2024', message: 'Timed out fetching a new connection from the connection pool.' },
    { code: 'P2028', message: 'Transaction API error: Transaction already closed' },
    { code: 'P2010', meta: { code: '55P03' }, message: 'lock timeout' },
    Object.assign(new Error('FATAL: (EMAXCONN) max client connections reached, limit: 200'), { errorCode: undefined }),
  ]
  const warn = console.warn, logged = []
  console.warn = line => logged.push(JSON.parse(line))
  try {
    for (const failure of failures) for (const method of ['submitApplication', 'saveApplicationDraft']) {
      const context = surge({ failures: [failure] })
      const result = await context[method](surgeInput)
      assert.equal(result.ok, false)
      assert.equal(result.code, 'WRITE_TIMEOUT')
      assert.equal(result.error, WRITE_TIMEOUT_MESSAGE)
      assert.equal(context.attempts(), 1, 'a timeout is never retried')
      assert.equal(context.calls.length, 0)
    }
  } finally { console.warn = warn }
  // Path and code only: no ids, messages or student data.
  assert.ok(logged.every(entry => entry.event === 'write.contention.exhausted' && entry.kind === 'timeout' && /^applications\.(submit|save)$/.test(entry.path) && Object.keys(entry).length === 4))
})

// Under a surge the first reads to meet a full pooler are the session check's (utils/auth.ts reads
// auth.sessions with prisma.$queryRaw) and the early reads before the one statement. They return the
// same busy result as the save, so the browser retries (lib/busy-retry.ts) instead of a thrown 500.
test('connection pressure in the session check and early reads returns the busy result; other errors still throw', async () => {
  const { WRITE_TIMEOUT_MESSAGE } = load('lib/write-contention.ts')
  // Prisma's engine raises EMAXCONN from Supavisor as a PrismaClientInitializationError (no code).
  const emaxconn = () => Object.assign(new Error('\nInvalid `prisma.$queryRaw()` invocation:\n\nFATAL: (EMAXCONN) max client connections reached, limit: 200'), { name: 'PrismaClientInitializationError', errorCode: undefined, clientVersion: '6.19.3' })
  const poolWait = () => Object.assign(new Error('Timed out fetching a new connection from the connection pool.'), { code: 'P2024' })
  const context = ({ auth, school, prisma = {}, statement = false }) => load('actions/applications.ts', {
    '@/lib/student-applications': helpers,
    '@/utils/school-scope': { ...schoolScope(), ...(school ? { resolveAccountSchool: school } : {}) },
    '@/utils/auth': { requireAuth: auth || (async () => ({ user: { id: 'student' } })) },
    '@/utils/club-write-transaction': clubWriteMock({ singleStatementWriteAllowed: async () => statement, clubWriteTransaction: async () => { throw new Error('the interactive path must not run') } }),
    '@/utils/prisma': { prisma },
    '@/lib/club-suspension': { assertClubNotSuspended: async () => {}, assertClubOperational: async () => {} },
  })
  const warn = console.warn, logged = []
  console.warn = line => logged.push(JSON.parse(line))
  try {
    const busy = [
      ['session check (EMAXCONN)', { auth: async () => { throw emaxconn() } }],
      ['session check (pool wait)', { auth: async () => { throw poolWait() } }],
      ['school scope read', { school: async () => { throw emaxconn() } }],
      ['early profile read before the one statement', { statement: true, prisma: { studentProfile: { findUnique: async () => { throw emaxconn() } } } }],
    ]
    for (const [label, options] of busy) for (const method of ['submitApplication', 'saveApplicationDraft']) {
      const result = await context(options)[method](surgeInput)
      assert.equal(result.ok, false, label)
      assert.equal(result.code, 'WRITE_TIMEOUT', label)
      assert.equal(result.error, WRITE_TIMEOUT_MESSAGE, label)
    }
    assert.equal(logged.length, busy.length * 2, 'one contention log per busy result')
    assert.ok(logged.every(entry => entry.event === 'write.contention.exhausted' && entry.kind === 'timeout' && /^applications\.(submit|save)$/.test(entry.path)))
    // Not load: a redirect (signed out), an outage (P1001) and a bug keep propagating unchanged, for both actions.
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/;307;' })
    for (const failure of [redirect, Object.assign(new Error("Can't reach database server"), { code: 'P1001' }), new TypeError('x is undefined')])
      for (const method of ['submitApplication', 'saveApplicationDraft'])
        await assert.rejects(context({ auth: async () => { throw failure } })[method](surgeInput), error => error === failure)
    assert.equal(logged.length, busy.length * 2, 'nothing else is logged as contention')
    // Input checks now run inside the try and behave exactly as before: an over-long answer is the
    // TOO_LONG refusal, and a malformed input still throws the schema's error (not busy, not a refusal).
    for (const method of ['submitApplication', 'saveApplicationDraft']) {
      const long = await context({})[method]({ clubId, answers: [{ questionId, response: 'x'.repeat(helpers.MAX_ANSWER_CHARACTERS + 1) }] })
      assert.deepEqual([long.ok, long.code, long.error], [false, 'TOO_LONG', helpers.ANSWER_TOO_LONG_MESSAGE])
      await assert.rejects(context({})[method]({ clubId: 'not-a-uuid', answers: 'nope' }), error => error.name === 'ZodError')
    }
  } finally { console.warn = warn }
})

test('a deadlock victim is re-run once with the student lock and creates exactly one application', async () => {
  const deadlock = { code: 'P2010', meta: { code: '40P01' }, message: 'deadlock detected' }
  const once = surge({ existing: false, failures: [deadlock] })
  const result = await once.submitApplication(surgeInput)
  assert.equal(result.ok, true)
  assert.equal(result.data.applicationId, 'new-app')
  assert.equal(once.attempts(), 2)
  assert.equal(once.calls.filter(([name]) => name === 'create').length, 1)
  const { TRANSACTION_CONFLICT_MESSAGE } = load('lib/write-contention.ts')
  const warn = console.warn; console.warn = () => {}
  try {
    const twice = surge({ existing: false, failures: [deadlock, deadlock, deadlock] })
    const refused = await twice.submitApplication(surgeInput)
    assert.equal(refused.ok, false); assert.equal(refused.code, 'WRITE_CONFLICT'); assert.equal(refused.error, TRANSACTION_CONFLICT_MESSAGE)
    assert.equal(twice.attempts(), 2, 'at most one retry')
    assert.equal(twice.calls.length, 0)
  } finally { console.warn = warn }
})

test('a submit carrying exactly the autosaved answers skips the answer rewrite; any difference rewrites them', async () => {
  const stored = [{ questionId, response: 'one two' }]
  const same = surge({ stored })
  assert.equal((await same.submitApplication({ ...surgeInput, expectedAnswers: helpers.applicationAnswersKey(stored) })).ok, true)
  assert.deepEqual(same.calls.map(([name]) => name), ['profile', 'update'], 'one profile read, the status transition, no answer rewrite')
  const changed = surge({ stored })
  assert.equal((await changed.submitApplication({ clubId, expectedAnswers: helpers.applicationAnswersKey(stored), answers: [{ questionId, response: 'one three' }] })).ok, true)
  assert.deepEqual(changed.calls.map(([name]) => name), ['profile', 'update', 'delete', 'answers'])
  // An empty stored row differs from no row: the stored set is compared exactly.
  const blank = surge({ stored: [] })
  assert.equal((await blank.saveApplicationDraft({ clubId, expectedAnswers: helpers.applicationAnswersKey([]), answers: [{ questionId, response: '' }] })).ok, true)
  assert.deepEqual(blank.calls.map(([name]) => name), ['profile', 'update', 'delete', 'answers'])
  // Without the compare token the stored rows are not read, so they are rewritten as before.
  const untokened = surge({ stored })
  assert.equal((await untokened.submitApplication(surgeInput)).ok, true)
  assert.deepEqual(untokened.calls.map(([name]) => name), ['profile', 'update', 'delete', 'answers'])
})

test('a draft reads only the graduation field; a submit reads the profile once', async () => {
  const draft = surge(); await draft.saveApplicationDraft(surgeInput)
  assert.deepEqual(draft.calls.filter(([name]) => name === 'profile').map(([, args]) => args.select), [{ graduatedAt: true }])
  const submit = surge(); await submit.submitApplication(surgeInput)
  assert.deepEqual(submit.calls.filter(([name]) => name === 'profile').map(([, args]) => args.select), [undefined])
})
