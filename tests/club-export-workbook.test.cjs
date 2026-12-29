// The "Export several…" Excel workbook, opened and read back: tab order, shared columns, row order,
// frozen filtered header, widths, cell types, the Summary tab and the file name. The route and the
// export builders are the real ones; only the database and the session are stubbed.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const zlib = require('node:zlib')
const ts = require('typescript')
function load(file, mocks = {}) {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(n => n in mocks ? mocks[n] : n.startsWith('@/lib/') ? load(n.replace('@/', '') + '.ts', mocks) : require(n), mod, mod.exports)
  return mod.exports
}
const { exportWorkbookSheets, workbookFilename, applicantLeadHeader } = load('lib/club-export-workbook.ts')
const { buildWorkbook } = load('lib/xlsx.ts')
const { anonymousApplicantLabel } = load('lib/anonymous-review.ts')

// ---- A small .xlsx reader: unzip, then read sheets, cells and styles from the XML. ----
function unzip(buf) {
  const files = {}
  for (let i = 0; i + 30 < buf.length && buf.readUInt32LE(i) === 0x04034b50;) {
    const size = buf.readUInt32LE(i + 18), nameLen = buf.readUInt16LE(i + 26), extra = buf.readUInt16LE(i + 28), start = i + 30 + nameLen + extra
    files[buf.subarray(i + 30, i + 30 + nameLen).toString('utf8')] = zlib.inflateRawSync(buf.subarray(start, start + size)).toString('utf8')
    i = start + size
  }
  return files
}
const unescape = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
const columnIndex = ref => [...ref.match(/^[A-Z]+/)[0]].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1
function openWorkbook(buf) {
  const files = unzip(buf)
  const styles = files['xl/styles.xml']
  const formats = Object.fromEntries([...styles.matchAll(/<numFmt numFmtId="(\d+)" formatCode="([^"]*)"\/>/g)].map(m => [m[1], m[2]]))
  const fonts = [...styles.match(/<fonts[^>]*>(.*?)<\/fonts>/)[1].matchAll(/<font>(.*?)<\/font>/g)].map(m => m[1])
  const fills = [...styles.match(/<fills[^>]*>(.*?)<\/fills>/)[1].matchAll(/<fill>(.*?)<\/fill>/g)].map(m => m[1])
  const xfs = [...styles.match(/<cellXfs[^>]*>(.*?)<\/cellXfs>/)[1].matchAll(/<xf ([^>]*?)(?:\/>|>(.*?)<\/xf>)/g)].map(m => {
    const attr = name => m[1].match(new RegExp(`${name}="(\\d+)"`))?.[1]
    return { format: formats[attr('numFmtId')] ?? null, bold: fonts[attr('fontId')].includes('<b/>'), fill: fills[attr('fillId')].match(/patternType="solid"><fgColor rgb="(\w+)"/)?.[1] ?? null, wrap: /wrapText="1"/.test(m[2] ?? '') }
  })
  const rels = Object.fromEntries([...files['xl/_rels/workbook.xml.rels'].matchAll(/<Relationship Id="(\w+)"[^>]*Target="([^"]+)"/g)].map(m => [m[1], m[2]]))
  const sheets = [...files['xl/workbook.xml'].matchAll(/<sheet name="([^"]*)" sheetId="\d+" r:id="(\w+)"\/>/g)].map(([, name, rid]) => {
    const xml = files[`xl/${rels[rid]}`]
    const rows = []
    for (const [, r, body] of xml.matchAll(/<row r="(\d+)">(.*?)<\/row>/gs)) {
      const row = rows[r - 1] = []
      for (const [, ref, s, inline, inner] of body.matchAll(/<c r="([A-Z]+\d+)"(?: s="(\d+)")?( t="inlineStr")?>(.*?)<\/c>/gs)) {
        const style = xfs[Number(s ?? 0)]
        row[columnIndex(ref)] = inline ? { type: 'text', value: unescape(inner.match(/<t[^>]*>(.*?)<\/t>/s)[1]), style }
          : { type: style.format ? 'date' : 'number', value: Number(inner.match(/<v>(.*?)<\/v>/)[1]), style }
      }
    }
    const value = (r, c) => rows[r]?.[c]?.value ?? ''
    return { name: unescape(name), xml, rows, value,
      header: (rows[0] ?? []).map(cell => cell?.value ?? ''),
      column: title => { const c = (rows[0] ?? []).findIndex(cell => cell?.value === title); assert.ok(c >= 0, `${name} has a "${title}" column`); return rows.slice(1).map(row => row?.[c]) },
      frozenHeader: /<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"\/>/.test(xml),
      filter: xml.match(/<autoFilter ref="([A-Z0-9:]+)"\/>/)?.[1] ?? null,
      widths: [...xml.matchAll(/<col min="(\d+)" max="\1" width="([\d.]+)" customWidth="1"\/>/g)].map(m => Number(m[2])) }
  })
  return { files, sheets, sheet: name => { const found = sheets.find(s => s.name === name); assert.ok(found, `tab ${name}`); return found } }
}
const columnLetters = count => { let name = ''; for (let n = count; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name; return name }
/** Excel's serial number for a calendar date and time. */
const serial = (y, m, d, hh = 0, mm = 0) => Date.UTC(y, m - 1, d, hh, mm) / 86400000 + 25569

// ---- Fixtures: a club with three rounds (one blind), five applicants, one voting session. ----
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const clubId = id(9001), roundApp = id(801), roundFinal = id(802), roundBlind = id(803)
const rounds = [{ id: roundApp, name: 'Application', order: 0 }, { id: roundBlind, name: 'Blind essays', order: 1 }, { id: roundFinal, name: 'Final vote', order: 2 }]
const application = (n, first, last, status, roundId, over = {}) => ({ id: id(n), clubId, roundId, status, studentId: `s${n}`, round: { anonymousReview: roundId === roundBlind, name: rounds.find(r => r.id === roundId).name },
  evaluations: [], interviewAssignments: [], anonymousReviewText: null, answers: [], submittedAt: new Date(`2026-12-0${n}T15:00:00Z`), recruitmentCycle: { name: 'Fall 2026' },
  student: { email: `${first.toLowerCase()}${n}@virginia.edu`, studentProfile: { firstName: first, lastName: last, gradYear: 2028, computingId: `cid${n}`, major: 'Econ', scholarStatus: null } }, ...over })
// Database order is submission order, on purpose not name order.
const applications = [
  application(1, 'Zed', 'Adams', 'IN_REVIEW', roundApp, { answers: [{ questionId: id(101), response: 'Because I like markets.\nAnd people.' }, { questionId: id(102), response: 'zed@example.com' }] }),
  application(2, 'Amy', 'Young', 'ACCEPTED', roundFinal, { answers: [{ questionId: id(101), response: 'x'.repeat(400) }] }),
  application(3, 'Bob', 'adams', 'INTERVIEWING', roundFinal),
  application(4, 'Hidden', 'Person', 'REJECTED', roundBlind, { anonymousReviewText: 'Strong essays.' }),
  // Submitted at 02:00 UTC: the CSV writes that UTC day (Dec 5), and the workbook must show the same day.
  application(5, 'Éva', 'Ábel', 'WAITLISTED', roundApp, { submittedAt: new Date('2026-12-05T02:00:00Z') }),
]
// A question called "Email": its column must survive even though Email is also a shared column.
const questions = [{ id: id(101), prompt: 'Why this club?', type: 'ESSAY', required: false, options: [], wordLimit: null, characterLimit: null, showIf: null, archivedAt: null },
  { id: id(102), prompt: 'Email', type: 'SHORT_TEXT', required: false, options: [], wordLimit: null, characterLimit: null, showIf: null, archivedAt: null }]
const ballots = (...d) => d.map(decision => ({ decision }))
const sessions = [{ id: id(900), mode: 'LIVE', autoAdvance: 'NONE', threshold: 0, leaderMemberIds: [], _count: { participants: 3 }, startedAt: new Date('2026-12-10T23:30:00Z'), createdAt: new Date('2026-12-09T00:00:00Z'), endedAt: null, finalizedAt: null,
  round: { name: 'Final vote' }, candidates: [{ applicationId: id(2), position: 0 }, { applicationId: id(3), position: 1 }],
  passes: [{ number: 1, state: 'COMPLETED', candidates: [
    { applicationId: id(2), ballotState: 'CONFIRMED', confirmedDecision: 'PASS', withoutVote: false, override: null, ballots: ballots('PASS', 'PASS', 'NOT_PASS') },
    { applicationId: id(3), ballotState: 'CONFIRMED', confirmedDecision: 'HOLD', withoutVote: false, override: null, ballots: ballots('HOLD', 'PASS', 'HOLD') }] }] }]
const members = [
  { title: null, cohort: 'Spring 2025', isOwner: false, accessRole: 'MEMBER', role: 'GENERAL_MEMBER', interviewOffices: [], user: { email: 'tom@virginia.edu', studentProfile: { firstName: 'Tom', lastName: 'Zhou', gradYear: 2027, computingId: 'tz1a' }, applications: [] } },
  { title: 'President', cohort: null, isOwner: true, accessRole: 'OWNER', role: 'PRESIDENT', interviewOffices: [], user: { email: 'ann@virginia.edu', studentProfile: { firstName: 'Ann', lastName: 'Baker', gradYear: 2026, computingId: 'ab2c' }, applications: [] } },
]
const person = (first, last, email) => ({ email, studentProfile: { firstName: first, lastName: last }, applications: [] })
const attendance = [
  { checkedInAt: new Date('2026-12-02T01:30:00Z'), event: { title: 'General meeting', date: new Date('2026-12-02T00:00:00Z') }, student: person('Tom', 'Zhou', 'tom@virginia.edu') },
  { checkedInAt: new Date('2026-12-02T01:31:00Z'), event: { title: 'General meeting', date: new Date('2026-12-02T00:00:00Z') }, student: person('Ann', 'Baker', 'ann@virginia.edu') },
]
const rsvps = [{ createdAt: new Date('2026-11-20T17:05:00Z'), event: { title: 'Info night', date: new Date('2026-12-05T00:00:00Z') }, user: person('Ann', 'Baker', 'ann@virginia.edu') }]

function harness({ member = { id: 'm1', userId: 'u1', isOwner: true, status: 'ACTIVE' }, timezone = 'America/Chicago', clubName = 'Test Club' } = {}) {
  const state = { audits: [], roundQueries: [] }
  state.tx = () => tx
  const matching = where => applications.filter(a => (!where.roundId || a.roundId === where.roundId) && (!where.id?.in || where.id.in.includes(a.id))
    && (!where.status?.in || where.status.in.includes(a.status)) && (!where.status?.not || a.status !== where.status.not))
  const tx = {
    club: { findUniqueOrThrow: async () => ({ name: clubName, profileFieldVisibility: null }), findUnique: async () => ({ features: { csvExport: true } }) },
    application: { findMany: async q => { assert.equal(q.where.clubId, clubId); return matching(q.where) } },
    pipelineRound: { findMany: async q => { assert.deepEqual(q.where, { clubId }); state.roundQueries.push(q); return rounds } },
    applicationQuestion: { findMany: async () => questions },
    stagedDecision: { findMany: async () => [] },
    applicantRecusal: { findMany: async () => [] },
    votingSession: { findMany: async () => sessions },
    clubMember: { findMany: async q => q.where.userId ? [] : members },
    eventAttendance: { findMany: async () => attendance },
    eventRsvp: { findMany: async () => rsvps },
    importedEventRsvp: { findMany: async () => [] },
    auditLog: { create: async q => { state.audits.push(q.data) } },
  }
  const mod = load('app/api/club-exports/route.ts', {
    '@/utils/club-features': load('utils/club-features.ts', { 'server-only': {} }),
    '@/utils/support-audit': { auditSupportAction: async () => {} },
    '@/utils/prisma': { prisma: { $transaction: async fn => fn(tx), auditLog: { findMany: async () => [] } } },
    '@/utils/auth': { requireClubPermission: async () => ({ user: { id: 'u1', timezone }, membership: member }) },
    '@/lib/club-transaction-authorization': { authorizeClubTransaction: async () => member },
  })
  state.get = query => mod.GET(new Request(`https://out-class.net/api/club-exports?clubId=${clubId}&${query}`))
  state.open = async query => { const res = await state.get(query); assert.equal(res.status, 200, query); return { res, book: openWorkbook(Buffer.from(await res.arrayBuffer())) } }
  return state
}
const everyKind = 'rsvps,roster,decision-sheet,answers,attendance,voting-results,applicants' // ticked in a jumbled order
const applicantTabs = ['Applicants', 'Voting results', 'Answers', 'Decision sheet']
const texts = cells => cells.map(cell => cell?.value ?? '')

test('tab order: Summary first, then the fixed order, whatever order the exports were ticked in', async () => {
  const { book } = await harness().open(`format=xlsx&kinds=${everyKind}`)
  assert.deepEqual(book.sheets.map(s => s.name), ['Summary', 'Applicants', 'Voting results', 'Answers', 'Decision sheet', 'Roster', 'Attendance', 'RSVPs'])
})

test('only the ticked tabs are included; Summary appears exactly when a recruiting export is ticked', async () => {
  const s = harness()
  assert.deepEqual((await s.open('format=xlsx&kinds=rsvps,decision-sheet')).book.sheets.map(x => x.name), ['Summary', 'Decision sheet', 'RSVPs'])
  assert.deepEqual((await s.open('format=xlsx&kinds=answers')).book.sheets.map(x => x.name), ['Summary', 'Answers'])
  assert.deepEqual((await s.open('format=xlsx&kinds=voting-results,roster')).book.sheets.map(x => x.name), ['Summary', 'Voting results', 'Roster'])
  const plain = harness()
  assert.deepEqual((await plain.open('format=xlsx&kinds=attendance,roster')).book.sheets.map(x => x.name), ['Roster', 'Attendance'])
  assert.deepEqual(plain.roundQueries, [], 'no round is read for a workbook without a recruiting tab')
})

test('column order: every applicant tab starts with the same seven headers, then its own columns', async () => {
  const { book } = await harness().open(`format=xlsx&kinds=${everyKind}`)
  assert.deepEqual([...applicantLeadHeader], ['Last name', 'First name', 'Computing ID', 'Email', 'Round', 'Status', 'Outcome'])
  for (const name of applicantTabs) assert.deepEqual(book.sheet(name).header.slice(0, 7), [...applicantLeadHeader], name)
  assert.deepEqual(book.sheet('Applicants').header.slice(7), ['Grad year', 'Role within org', 'Exec', 'Recruitment cycle', 'Decision not sent', 'Submitted', 'Average score', 'Reviews submitted'])
  assert.deepEqual(book.sheet('Voting results').header.slice(7), ['Session', 'OutClass ID', 'Pass 1: Pass', 'Pass 1: Not pass', 'Pass 1: Hold', 'Pass 1: Outcome', 'Decided without a vote'])
  // A question the club named "Email" keeps its own column after the shared ones.
  assert.deepEqual(book.sheet('Answers').header.slice(7), ['OutClass ID', 'Why this club?', 'Email', 'Anonymous review summary'])
  assert.deepEqual(book.sheet('Decision sheet').header.slice(7), ['OutClass ID', 'Note'])
  // No shared header is repeated under another name or a second time (the Answers question aside).
  for (const name of ['Applicants', 'Voting results', 'Decision sheet']) {
    const header = book.sheet(name).header
    assert.equal(new Set(header).size, header.length, name)
    assert.ok(!header.includes('Final outcome'), name)
  }
  assert.deepEqual(book.sheet('Roster').header, ['Last name', 'First name', 'Computing ID', 'Email', 'Grad year', 'Role within org', 'Exec', 'Recruitment cycle'])
})

test('shared columns are filled on every applicant tab from the same row, under the blind-round rules', async () => {
  const { book } = await harness().open(`format=xlsx&kinds=${everyKind}`)
  const row = (name, last) => { const sheet = book.sheet(name), r = sheet.rows.findIndex((cells, i) => i > 0 && cells[0]?.value === last); assert.ok(r > 0, `${name} ${last}`); return texts(Array.from(sheet.rows[r])) }
  assert.deepEqual(row('Applicants', 'Young').slice(0, 7), ['Young', 'Amy', 'cid2', 'amy2@virginia.edu', 'Final vote', 'Accepted', 'Accepted'])
  assert.deepEqual(row('Answers', 'Young').slice(0, 8), ['Young', 'Amy', 'cid2', 'amy2@virginia.edu', 'Final vote', 'Accepted', 'Accepted', id(2)])
  // Voting results: Outcome is the vote's final outcome, Status the applicant's status.
  assert.deepEqual(row('Voting results', 'Young').slice(0, 9), ['Young', 'Amy', 'cid2', 'amy2@virginia.edu', 'Final vote', 'Accepted', 'Pass', 'Final vote · 2026-12-10', id(2)])
  assert.deepEqual(row('Voting results', 'adams').slice(0, 7), ['adams', 'Bob', 'cid3', 'bob3@virginia.edu', 'Final vote', 'Interview', 'Hold'])
  // Decision sheet: Outcome stays blank for the club to fill in; only applicants still waiting are listed.
  assert.deepEqual(row('Decision sheet', 'Adams').slice(0, 8), ['Adams', 'Zed', 'cid1', 'zed1@virginia.edu', 'Application', 'In review', '', id(1)])
  assert.deepEqual(texts(book.sheet('Decision sheet').column('Outcome')), ['', '', ''])
  assert.deepEqual(texts(book.sheet('Applicants').column('Outcome')).sort(), ['Accepted', 'Pending', 'Pending', 'Rejected', 'Waitlisted'])
  // The blind-round applicant: anonymous label, no computing ID or email, on every tab; the real name never appears.
  const label = anonymousApplicantLabel(id(4)).slice('Applicant '.length)
  for (const name of ['Applicants', 'Answers']) assert.deepEqual(row(name, label).slice(0, 7), [label, 'Applicant', '', '', 'Blind essays', 'Not selected', 'Rejected'], name)
  for (const sheet of book.sheets) assert.doesNotMatch(sheet.xml, /Hidden|Person|hidden4@|cid4/, sheet.name)
  // The answer to the question named "Email" is still that applicant's answer, in its own column.
  assert.equal(row('Answers', 'Adams')[9], 'zed@example.com')
})

test('rows: last name, then first name, ignoring case and accents, on every applicant tab and the roster', async () => {
  const { book } = await harness().open(`format=xlsx&kinds=${everyKind}`)
  const names = name => book.sheet(name).rows.slice(1).map(row => `${row[0]?.value ?? ''}, ${row[1]?.value ?? ''}`)
  const label = anonymousApplicantLabel(id(4)).slice('Applicant '.length)
  const collator = new Intl.Collator('en', { sensitivity: 'base' })
  const inOrder = list => list.every((value, i) => i === 0 || collator.compare(list[i - 1].split(', ')[0], value.split(', ')[0]) < 0
    || (collator.compare(list[i - 1].split(', ')[0], value.split(', ')[0]) === 0 && collator.compare(list[i - 1].split(', ')[1], value.split(', ')[1]) <= 0))
  // Same last name ("adams" / "Adams"): Bob before Zed. Database order was Zed, Amy, Bob, (blind), Éva.
  const named = ['Ábel, Éva', 'adams, Bob', 'Adams, Zed', 'Young, Amy']
  assert.deepEqual(names('Applicants').filter(n => !n.startsWith(label)), named)
  assert.deepEqual(names('Answers').filter(n => !n.startsWith(label)), named)
  assert.deepEqual(names('Decision sheet'), ['Ábel, Éva', 'adams, Bob', 'Adams, Zed'])
  assert.deepEqual(names('Voting results'), ['adams, Bob', 'Young, Amy'])
  assert.deepEqual(names('Roster'), ['Baker, Ann', 'Zhou, Tom'])
  for (const name of [...applicantTabs, 'Roster']) assert.ok(inOrder(names(name)), `${name}: ${names(name).join(' | ')}`)
  // Each row moved as a whole: the OutClass ID still belongs to the name beside it.
  const answers = book.sheet('Answers')
  assert.deepEqual(answers.rows.slice(1).filter(r => r[0].value !== label).map(r => r[7].value), [id(5), id(3), id(1), id(2)])
  // Attendance keeps its own order: by meeting, then check-in time.
  assert.deepEqual(texts(book.sheet('Attendance').column('Last name')), ['Zhou', 'Baker'])
})

test('header row: bold on a light fill, frozen, with a filter over the whole table', async () => {
  const { book } = await harness().open(`format=xlsx&kinds=${everyKind}`)
  for (const sheet of book.sheets.filter(s => s.name !== 'Summary')) {
    assert.ok(sheet.frozenHeader, `${sheet.name} header frozen`)
    const last = columnLetters(sheet.header.length)
    assert.equal(sheet.filter, `A1:${last}${sheet.rows.length}`, `${sheet.name} filter`)
    assert.equal(sheet.rows[0].length, sheet.header.length)
    for (const cell of sheet.rows[0]) {
      assert.equal(cell.style.bold, true, `${sheet.name} "${cell.value}" bold`)
      assert.match(cell.style.fill, /^FF[EF][0-9A-F]{5}$/, `${sheet.name} "${cell.value}" light fill`)
    }
    for (const row of sheet.rows.slice(1)) for (const cell of row) if (cell) assert.equal(cell.style.bold, false)
  }
  const summary = book.sheet('Summary')
  assert.equal(summary.frozenHeader, false); assert.equal(summary.filter, null)
})

test('cell types: dates are dates, counts are numbers, text stays text (never a formula)', async () => {
  const { book } = await harness().open(`format=xlsx&kinds=${everyKind}`)
  const applicants = book.sheet('Applicants')
  // Submitted: the same calendar day the CSV writes, as a real date. Rows are Ábel(5), adams(3), Adams(1), Young(2), blind(4) in some position.
  const submitted = applicants.column('Submitted')
  for (const cell of submitted) { assert.equal(cell.type, 'date'); assert.equal(cell.style.format, 'yyyy-mm-dd'); assert.ok(Number.isInteger(cell.value)) }
  assert.equal(submitted[texts(applicants.column('Last name')).indexOf('Young')].value, serial(2026, 12, 2))
  assert.equal(submitted[texts(applicants.column('Last name')).indexOf('Ábel')].value, serial(2026, 12, 5), 'same day as the CSV, not shifted to the reader zone')
  for (const cell of applicants.column('Grad year').filter(Boolean)) assert.deepEqual([cell.type, cell.value], ['number', 2028])
  for (const title of ['Last name', 'Computing ID', 'Email', 'Round', 'Status', 'Outcome']) for (const cell of applicants.column(title).filter(Boolean)) assert.equal(cell.type, 'text', title)
  // Vote counts are numbers; the outcome beside them is text.
  const voting = book.sheet('Voting results'), amy = texts(voting.column('Last name')).indexOf('Young')
  assert.deepEqual(['Pass 1: Pass', 'Pass 1: Not pass', 'Pass 1: Hold'].map(t => { const c = voting.column(t)[amy]; return [c.type, c.value] }), [['number', 2], ['number', 1], ['number', 0]])
  assert.equal(voting.column('Pass 1: Outcome')[amy].type, 'text')
  // Attendance: the meeting day as a date, the check-in as a date and time in the reader's zone (Chicago: 01:30 UTC is 19:30 the day before).
  const attendanceTab = book.sheet('Attendance')
  assert.deepEqual(attendanceTab.header, ['Meeting', 'Meeting date', 'First name', 'Last name', 'Email', 'Checked in (Central Time)'])
  const day = attendanceTab.column('Meeting date')[0], at = attendanceTab.column('Checked in (Central Time)')[0]
  assert.deepEqual([day.type, day.style.format, day.value], ['date', 'yyyy-mm-dd', serial(2026, 12, 2)])
  assert.deepEqual([at.type, at.style.format], ['date', 'yyyy-mm-dd hh:mm'])
  assert.ok(Math.abs(at.value - serial(2026, 12, 1, 19, 30)) < 1e-5, String(at.value))
  const rsvp = book.sheet('RSVPs').column('RSVP at (Central Time)')[0]
  assert.ok(Math.abs(rsvp.value - serial(2026, 11, 20, 11, 5)) < 1e-5, String(rsvp.value))
  for (const sheet of book.sheets) assert.doesNotMatch(sheet.xml, /<f>|t="s"/, sheet.name)
  // The reader's zone decides; without a saved zone it is Eastern.
  const eastern = (await harness({ timezone: null }).open('format=xlsx&kinds=attendance')).book.sheet('Attendance')
  assert.ok(Math.abs(eastern.column('Checked in (Eastern Time)')[0].value - serial(2026, 12, 1, 20, 30)) < 1e-5)
})

test('column widths follow the column type; long answers wrap at a capped width', async () => {
  const { book } = await harness().open(`format=xlsx&kinds=${everyKind}`)
  for (const sheet of book.sheets.filter(s => s.name !== 'Summary')) assert.equal(sheet.widths.length, sheet.header.length, `${sheet.name}: a width for every column`)
  const width = (name, title) => { const sheet = book.sheet(name); return sheet.widths[sheet.header.indexOf(title)] }
  const answers = book.sheet('Answers')
  assert.equal(width('Answers', 'Why this club?'), 60, 'a 400-character answer is capped at 60 and wraps')
  // Columns 8 to 10: the two questions (the second is the one named "Email") and the anonymous summary.
  for (const c of [8, 9, 10]) for (const cell of answers.rows.slice(1).map(row => row[c]).filter(Boolean)) assert.equal(cell.style.wrap, true, answers.header[c])
  assert.equal(answers.rows.slice(1).flatMap(row => [row[8], row[9], row[10]]).filter(Boolean).length, 4)
  for (const cell of answers.column('Last name')) assert.equal(cell.style.wrap, false)
  assert.equal(width('Answers', 'OutClass ID'), 38)
  assert.equal(width('Applicants', 'Submitted'), 13)
  assert.ok(width('Applicants', 'Email') >= 24 && width('Applicants', 'Email') <= 36)
  assert.ok(width('Applicants', 'Grad year') <= 14)
  assert.ok(width('Applicants', 'Last name') >= 14 && width('Applicants', 'Last name') <= 26)
  assert.equal(width('Attendance', 'Checked in (Central Time)'), 18)
  for (const sheet of book.sheets) for (const w of sheet.widths) assert.ok(w >= 10 && w <= 60, `${sheet.name} width ${w}`)
})

test('Summary: club, round, export date, and applicant counts by round, outcome and status', async () => {
  const { book } = await harness().open(`format=xlsx&kinds=${everyKind}`)
  const summary = book.sheet('Summary')
  const pairs = summary.rows.map(row => row?.length ? [row[0]?.value ?? '', row[1]?.value ?? ''] : null)
  assert.deepEqual(pairs.slice(0, 3), [['Export summary', ''], ['Club', 'Test Club'], ['Round', 'All rounds']])
  const exported = summary.rows[3][1]
  assert.deepEqual([summary.rows[3][0].value, exported.type, exported.style.format], ['Exported', 'date', 'yyyy-mm-dd'])
  assert.ok(Math.abs(exported.value - (Date.now() / 86400000 + 25569)) < 2, 'today')
  assert.deepEqual(pairs.slice(4, 6), [['Applicants', 5], ['Counted from', 'Applicants tab']])
  const section = title => { const start = pairs.findIndex(p => p && p[0] === title && p[1] === 'Applicants'); assert.ok(start > 0, title)
    const end = pairs.findIndex((p, i) => i > start && !p); return pairs.slice(start + 1, end < 0 ? undefined : end) }
  // Rounds in the club's own order; every decision group listed; statuses in pipeline order.
  assert.deepEqual(section('Round'), [['Application', 2], ['Blind essays', 1], ['Final vote', 2]])
  assert.deepEqual(section('Outcome'), [['Pending', 2], ['Accepted', 1], ['Waitlisted', 1], ['Rejected', 1]])
  assert.deepEqual(section('Status'), [['In review', 1], ['Interview', 1], ['Waitlisted', 1], ['Accepted', 1], ['Not selected', 1]])
  for (const p of [...section('Round'), ...section('Outcome'), ...section('Status')]) assert.equal(typeof p[1], 'number')
  // Section headings carry the header style.
  assert.equal(summary.rows[pairs.findIndex(p => p && p[0] === 'Outcome' && p[1] === 'Applicants')][0].style.bold, true)
})

test('Summary for one round, and when only a narrower tab is ticked, counts what the workbook holds', async () => {
  const oneRound = (await harness().open(`format=xlsx&kinds=applicants,roster&roundId=${roundFinal}`)).book.sheet('Summary')
  assert.deepEqual(oneRound.rows.slice(1, 6).map(r => [r[0].value, r[1].type === 'date' ? 'date' : r[1].value]), [['Club', 'Test Club'], ['Round', 'Final vote'], ['Exported', 'date'], ['Applicants', 2], ['Counted from', 'Applicants tab']])
  // Decision sheet alone: only applicants still waiting for a decision exist in the workbook, and the Summary says so.
  const sheetOnly = (await harness().open('format=xlsx&kinds=decision-sheet')).book.sheet('Summary')
  assert.deepEqual([sheetOnly.value(4, 1), sheetOnly.value(5, 1)], [3, 'Decision sheet tab (applicants waiting for a decision)'])
  // Voting results alone: each applicant once, however many sessions list them.
  const votes = (await harness().open('format=xlsx&kinds=voting-results')).book.sheet('Summary')
  assert.deepEqual([votes.value(4, 1), votes.value(5, 1)], [2, 'Voting results tab (applicants in a voting session)'])
  // A round id from another club names nothing.
  const foreign = await harness().open(`format=xlsx&kinds=applicants&roundId=${id(777)}`)
  assert.equal(foreign.book.sheet('Summary').value(2, 1), 'Unknown round')
  assert.equal(foreign.book.sheet('Applicants').rows.length, 1)
})

test('voting results: the exporter\'s own application shows no status unless they lead the session', async () => {
  const me = { id: 'm-me', userId: 's2', status: 'ACTIVE', permissions: ['data.export', 'decisions.manage', 'decisions.start', 'applicants.identify'] }
  const { book } = await harness({ member: me }).open('format=xlsx&kinds=voting-results')
  const voting = book.sheet('Voting results'), mine = texts(voting.column('Last name')).indexOf('Young')
  assert.deepEqual([texts(voting.column('Status'))[mine], texts(voting.column('Outcome'))[mine]], ['', ''])
  assert.equal(texts(voting.column('Status'))[1 - mine], 'Interview')
  const summary = book.sheet('Summary').rows.filter(r => r?.length).map(r => [r[0]?.value, r[1]?.value])
  assert.ok(summary.some(([label, count]) => label === 'Not shown' && count === 1), 'counted, without revealing the status')
  assert.ok(!summary.some(([label, count]) => label === 'Accepted' && count > 0), 'the hidden status is not counted under its name')
})

test('file name: club, round and date, safe for a file system and a download header', async () => {
  const now = new Date('2026-12-18T15:00:00Z')
  const name = (clubName, round, kinds = ['applicants']) => workbookFilename({ clubName, round, kinds, now, timeZone: 'America/New_York' })
  assert.equal(name('McIntire Investment Institute', 'Final Vote'), 'McIntire Investment Institute - Final Vote - export - 2026-12-18.xlsx')
  assert.equal(name('Test Club', null), 'Test Club - All rounds - export - 2026-12-18.xlsx')
  assert.equal(name('Test Club', 'Final Vote', ['roster', 'rsvps']), 'Test Club - export - 2026-12-18.xlsx', 'no round without a recruiting tab')
  assert.equal(name('Café Société', 'Ronda única'), 'Cafe Societe - Ronda unica - export - 2026-12-18.xlsx')
  assert.equal(name('../../etc/passwd', 'a/b\\c:d*e?f"g<h>i|j'), 'etc passwd - a b c d e f g h i j - export - 2026-12-18.xlsx')
  assert.equal(name('"; filename="evil.exe\r\nSet-Cookie: x=1', '  ...  '), 'filename evil.exe Set-Cookie x 1 - Round - export - 2026-12-18.xlsx')
  assert.equal(name('社团', '🎉'), 'Club - Round - export - 2026-12-18.xlsx')
  assert.ok(name('x'.repeat(300), 'y'.repeat(300)).length <= 130)
  // The date is the reader's day, not the UTC day.
  assert.match(workbookFilename({ clubName: 'A', kinds: ['roster'], now: new Date('2026-12-19T02:00:00Z'), timeZone: 'America/Chicago' }), /2026-12-18\.xlsx$/)
  for (const hostile of ['a/b', 'CON', 'x\u0000y', 'tab\there', '100% "fun"', 'semi;colon', "O'Brien & Sons (UVA)"]) {
    const file = name(hostile, hostile)
    assert.match(file, /^[A-Za-z0-9 _.()&'-]+\.xlsx$/, file)
    assert.doesNotMatch(file, /^[ .]|[\\/:*?"<>|;%\r\n\t]/, file)
  }
  // Through the route, in the download header.
  const s = harness({ clubName: 'Test: Club/"A"' })
  const { res } = await s.open(`format=xlsx&kinds=applicants,roster&roundId=${roundFinal}`)
  assert.match(res.headers.get('content-disposition'), /^attachment; filename="Test Club A - Final vote - export - \d{4}-\d{2}-\d{2}\.xlsx"$/)
  assert.match((await s.open('format=xlsx&kinds=applicants')).res.headers.get('content-disposition'), /filename="Test Club A - All rounds - export - \d{4}-\d{2}-\d{2}\.xlsx"$/)
})

test('the separate CSV downloads and the audit row are unchanged', async () => {
  const s = harness()
  const csv = async kind => { const res = await s.get(`kind=${kind}`); assert.equal(res.status, 200); assert.match(res.headers.get('content-disposition'), new RegExp(`filename="test-club-${kind}-\\d{4}-\\d{2}-\\d{2}\\.csv"`)); return (await res.text()).replace(/^\uFEFF/, '').split('\r\n') }
  const applicantsCsv = await csv('applicants')
  assert.equal(applicantsCsv[0], 'First name,Last name,Grad year,Role within org,Exec,Recruitment cycle,Email,Computing ID,Status,Round,Decision not sent,Submitted,Average score,Reviews submitted')
  assert.match(applicantsCsv[1], /^Zed,Adams,2028,,,Fall 2026,zed1@virginia\.edu,cid1,In review,Application,,2026-12-01,/, 'submission order, plain text date')
  assert.equal((await csv('answers'))[0], 'OutClass ID,First name,Last name,Computing ID,Round,Status,Why this club?,Email,Anonymous review summary')
  assert.equal((await csv('decision-sheet'))[0], 'OutClass ID,Computing ID,First name,Last name,Round,Status,Outcome,Note')
  assert.equal((await csv('voting-results'))[0], 'Session,OutClass ID,First name,Last name,Pass 1: Pass,Pass 1: Not pass,Pass 1: Hold,Pass 1: Outcome,Final outcome,Decided without a vote')
  assert.equal((await csv('attendance'))[1], 'General meeting,2026-12-02,Tom,Zhou,tom@virginia.edu,2026-12-02T01:30:00.000Z')
  for (const kind of ['answers', 'decision-sheet', 'voting-results']) assert.doesNotMatch((await csv(kind)).join('\n'), /@virginia\.edu/, `${kind} CSV gained no email`)
  // The workbook's audit row: the kinds as ticked and the row count of each export, as before.
  const w = harness()
  await w.open('format=xlsx&kinds=roster,applicants')
  assert.deepEqual(w.audits, [{ actorId: 'u1', action: 'club.export.workbook', targetId: clubId, clubId, details: { kinds: ['roster', 'applicants'], rows: { roster: 2, applicants: 5 } } }])
})

test('the layout only arranges: an export without applicant columns or rows still makes a valid tab', () => {
  const sheets = exportWorkbookSheets({ clubName: 'Club', timeZone: 'America/New_York', now: new Date('2026-12-18T15:00:00Z'), exports: [
    { kind: 'roster', table: { header: ['First name', 'Last name', 'Email', 'Computing ID'], rows: [] } },
    { kind: 'applicants', table: { header: ['First name', 'Last name', 'Submitted'], rows: [], applicants: [], shared: [0, 1] } }] })
  const book = openWorkbook(buildWorkbook(sheets))
  assert.deepEqual(book.sheets.map(s => s.name), ['Summary', 'Applicants', 'Roster'])
  assert.deepEqual(book.sheet('Applicants').header, [...applicantLeadHeader, 'Submitted'])
  assert.equal(book.sheet('Applicants').filter, 'A1:H1'); assert.ok(book.sheet('Applicants').frozenHeader)
  assert.equal(book.sheet('Summary').value(4, 1), 0)
  // Text that only looks like a date, in a column that is not a date column, stays text.
  const text = openWorkbook(buildWorkbook(exportWorkbookSheets({ clubName: 'Club', exports: [{ kind: 'roster', table: { header: ['First name', 'Last name'], rows: [['2026-12-18', '=SUM(A1)']] } }] }))).sheet('Roster')
  assert.deepEqual(text.rows[1].map(c => [c.type, c.value]), [['text', '=SUM(A1)'], ['text', '2026-12-18']])
})

test('a member who may not identify applicants gets labels only: no name, computing ID or email on any tab', async () => {
  const member = { id: 'm2', userId: 'u2', status: 'ACTIVE', permissions: ['data.export', 'recruitment.manage', 'decisions.manage'] }
  // The route refuses such a member outright.
  const refused = harness({ member })
  assert.equal((await refused.get('format=xlsx&kinds=applicants,answers,decision-sheet,voting-results')).status, 403); assert.deepEqual(refused.audits, [])
  // And the builders themselves release nothing to them, should that check ever change.
  const builders = load('lib/club-exports.ts'), tx = refused.tx()
  const book = openWorkbook(buildWorkbook(exportWorkbookSheets({ clubName: 'Test Club', exports: [
    { kind: 'applicants', table: await builders.applicantExport(tx, clubId, member) }, { kind: 'answers', table: await builders.answersExport(tx, clubId, member) },
    { kind: 'decision-sheet', table: await builders.decisionSheetExport(tx, clubId, member) }, { kind: 'voting-results', table: await builders.votingResultsExport(tx, clubId, member) }] })))
  for (const name of applicantTabs) {
    const sheet = book.sheet(name)
    assert.ok(sheet.rows.length > 1, name)
    assert.deepEqual(texts(sheet.column('Computing ID')).filter(Boolean), [], `${name} computing ID`)
    assert.deepEqual(texts(sheet.rows.slice(1).map(row => row[3])).filter(Boolean), [], `${name} email`)
    assert.ok(texts(sheet.column('First name')).every(value => value === 'Applicant'), name)
    assert.doesNotMatch(sheet.xml, /@virginia\.edu|cid\d|Adams|adams|Young|Ábel|Zed|Amy|Bob|Éva/, name)
  }
})

test('with the clock fixed: the file name and the Summary date are the reader\'s day', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-19T02:00:00Z') }) // still Dec 18 in Chicago
  const { res, book } = await harness({ timezone: 'America/Chicago' }).open(`format=xlsx&kinds=applicants&roundId=${roundFinal}`)
  assert.equal(res.headers.get('content-disposition'), 'attachment; filename="Test Club - Final vote - export - 2026-12-18.xlsx"')
  const exported = book.sheet('Summary').rows[3][1]
  assert.deepEqual([exported.type, exported.value], ['date', serial(2026, 12, 18)])
  const utc = await harness({ timezone: 'Europe/London' }).open('format=xlsx&kinds=roster')
  assert.equal(utc.res.headers.get('content-disposition'), 'attachment; filename="Test Club - export - 2026-12-19.xlsx"')
})

test('more than 26 columns, and text made only of digits', () => {
  const questions = Array.from({ length: 30 }, (_, i) => `Question ${i + 1}`)
  const table = { header: ['OutClass ID', 'First name', 'Last name', 'Computing ID', 'Round', 'Status', ...questions],
    rows: [[id(1), 'Ada', 'Lee', '0012345', 'Application', 'In review', ...questions.map((_, i) => i === 29 ? '2026-12-18' : `0${i}`)]],
    applicants: [{ id: id(1), lastName: 'Lee', firstName: 'Ada', computingId: '0012345', email: 'ada@virginia.edu', round: 'Application', status: 'In review', outcome: 'Pending', group: 'Pending' }], shared: [1, 2, 3, 4, 5] }
  const answers = openWorkbook(buildWorkbook(exportWorkbookSheets({ clubName: 'Club', exports: [{ kind: 'answers', table }] }))).sheet('Answers')
  assert.equal(answers.header.length, 38); assert.equal(answers.filter, 'A1:AL2'); assert.equal(answers.widths.length, 38)
  assert.equal(answers.header[37], 'Question 30')
  assert.match(answers.xml, /<c r="AL2"[^>]*t="inlineStr">/)
  // A computing ID or answer that is all digits, or an answer that looks like a date, stays the text that was typed.
  assert.deepEqual([answers.rows[1][2].type, answers.rows[1][2].value], ['text', '0012345'])
  assert.deepEqual([answers.rows[1][8].type, answers.rows[1][8].value], ['text', '00'])
  assert.deepEqual([answers.rows[1][37].type, answers.rows[1][37].value], ['text', '2026-12-18'])
})

test('the round is named only when a ticked tab is narrowed to it', async () => {
  // Voting results takes no round filter: a round id sent with it alone must not label the Summary or the file.
  const { res, book } = await harness().open(`format=xlsx&kinds=voting-results,roster&roundId=${roundApp}`)
  assert.equal(book.sheet('Summary').value(2, 1), 'All rounds')
  assert.match(res.headers.get('content-disposition'), /filename="Test Club - All rounds - export - /)
  assert.equal(book.sheet('Voting results').rows.length, 3)
})

test('every export kind has a tab; the interview schedule sits after the decision sheet, exactly as exported', () => {
  const { clubExportKinds } = load('lib/club-exports-access.ts')
  const { workbookTabOrder } = load('lib/club-export-workbook.ts')
  assert.deepEqual([...workbookTabOrder].sort(), [...clubExportKinds].sort(), 'no export kind is left out of the workbook')
  assert.deepEqual(workbookTabOrder.slice(0, 5), ['applicants', 'voting-results', 'answers', 'decision-sheet', 'interview-schedule'])
  // The sheet is filled in and uploaded back: same columns, same row order, and its date and times stay text.
  const header = ['OutClass ID', 'Computing ID', 'First name', 'Last name', 'Round', 'Date', 'Start', 'End', 'Time zone', 'Room', 'Location', 'Interviewers']
  const rows = [[id(2), 'zz9z', 'Zed', 'Young', 'Interviews', '2026-12-21', '09:30', '10:00', 'America/New_York', 'Room A', '', 'ann@virginia.edu'],
    [id(1), 'aa1a', 'Amy', 'Adams', 'Interviews', '', '', '', 'America/New_York', '', '', '']]
  const sheets = exportWorkbookSheets({ clubName: 'Club', round: 'Interviews', exports: [{ kind: 'roster', table: { header: ['First name', 'Last name'], rows: [] } }, { kind: 'interview-schedule', table: { header, rows } }] })
  const book = openWorkbook(buildWorkbook(sheets))
  assert.deepEqual(book.sheets.map(s => s.name), ['Interview schedule', 'Roster'], 'no Summary without an applicant tab')
  const tab = book.sheet('Interview schedule')
  assert.deepEqual(tab.header, header)
  assert.deepEqual(tab.rows.slice(1).map(row => header.map((_, c) => row[c]?.value ?? '')), rows)
  for (const cell of tab.rows[1].filter(Boolean)) assert.equal(cell.type, 'text')
  assert.ok(tab.frozenHeader); assert.equal(tab.filter, 'A1:L3'); assert.equal(tab.widths.length, 12)
  assert.equal(workbookFilename({ clubName: 'Club', kinds: ['interview-schedule'], round: 'Interviews', now: new Date('2026-12-18T15:00:00Z'), timeZone: 'America/New_York' }), 'Club - Interviews - export - 2026-12-18.xlsx')
})

test('interview results tab: after the interview schedule, export order kept, submitted time in the reader’s zone, notes wrap', () => {
  const { workbookTabOrder } = load('lib/club-export-workbook.ts')
  assert.equal(workbookTabOrder.indexOf('interview-results'), workbookTabOrder.indexOf('interview-schedule') + 1)
  const header = ['OutClass ID', 'Computing ID', 'First name', 'Last name', 'Round', 'Interviewer', 'Submitted', 'Score', 'Final thoughts', 'Applicant’s questions', 'Additional notes']
  const rows = [[id(2), 'zz9z', 'Zed', 'Young', 'Interview', 'Ivy Chen', '2026-12-18T23:40:00.000Z', '8.5', 'Sharp on markets', 'Mentoring?', 'Strong fit'],
    [id(1), '', 'Applicant 1A2B', '', 'Interview review', 'Ivy Chen', '', '7', '', '', '']]
  const sheets = exportWorkbookSheets({ clubName: 'Club', round: 'Interview', timeZone: 'America/New_York', exports: [{ kind: 'interview-results', table: { header, rows } }] })
  const book = openWorkbook(buildWorkbook(sheets))
  assert.deepEqual(book.sheets.map(s => s.name), ['Interview results'], 'no Summary without an applicant tab')
  const tab = book.sheet('Interview results')
  assert.deepEqual(tab.header, [...header.slice(0, 6), 'Submitted (Eastern Time)', ...header.slice(7)])
  assert.deepEqual(tab.rows.slice(1).map(row => row[0]?.value), [id(2), id(1)], 'kept in export order, not re-sorted by name')
  assert.equal(tab.rows[1][6].type, 'date', 'a real date and time'); assert.equal(tab.rows[2][6] ?? null, null)
  assert.equal(tab.rows[1][7].value, '8.5', 'the score as written')
  assert.equal(workbookFilename({ clubName: 'Club', kinds: ['interview-results'], round: 'Interview', now: new Date('2026-12-18T15:00:00Z'), timeZone: 'America/New_York' }), 'Club - Interview - export - 2026-12-18.xlsx')
})
