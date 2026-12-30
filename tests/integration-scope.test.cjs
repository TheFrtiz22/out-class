const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { scope, runnerFiles, ALWAYS, FULL } = require('../.github/scripts/integration-scope.cjs')
// js-yaml is a transitive dependency (not hoisted), so resolve it from pnpm's store directory.
const yaml = require(require.resolve('js-yaml', { paths: fs.readdirSync('node_modules/.pnpm').filter(d => d.startsWith('js-yaml@')).map(d => path.resolve('node_modules/.pnpm', d, 'node_modules')) }))

const { jobs, concurrency } = yaml.load(fs.readFileSync('.github/workflows/disposable-integrations.yml', 'utf8'))
const extras = (...files) => {
  const result = scope({ files })
  return [...result.native, ...result.applicant, ...(result.browser ? ['browser'] : []), ...(result.storage ? ['storage'] : [])]
    .filter(name => ![...ALWAYS.native, ...ALWAYS.applicant].includes(name)).sort()
}
const DECIDING = ['audiences', 'browser', 'scheduler']

test('#750, which broke the live-voting browser test unnoticed, now runs it', () => {
  // The application files #750 changed.
  const files = ['actions/voting-room-finalization.ts', 'actions/voting-room.ts', 'components/live-voting/room-meeting.tsx',
    'lib/club-export-workbook.ts', 'lib/club-exports.ts', 'lib/decision-release.ts', 'lib/demo/voting-room.ts']
  assert.deepEqual(extras(...files), DECIDING)
  assert.deepEqual(extras('actions/voting-room-finalization.ts'), DECIDING, 'the finalize action alone is enough')
})

test('each covered area runs its suites', () => {
  const cases = {
    'app/(focus)/voting/rooms/[sessionId]/page.tsx': DECIDING,
    'app/(focus)/vote/page.tsx': DECIDING,
    'lib/ranked-review.ts': DECIDING,
    'actions/review-decisions.ts': DECIDING,
    'components/live-voting/decide-page.tsx': DECIDING,
    'actions/evaluations.ts': DECIDING,
    'actions/recruitment-management.ts': [...DECIDING, 'dashboards'].sort(),
    'lib/pipeline-page.ts': [...DECIDING, 'dashboards'].sort(),
    'lib/interview-round-workflow.ts': [...DECIDING, 'dashboards'].sort(),
    'actions/crm.ts': [...DECIDING, 'dashboards'].sort(),
    'lib/attendance.ts': ['browser'],
    'app/(focus)/check-in/page.tsx': ['browser'],
    'actions/meetings.ts': ['browser'],
    'actions/club-access.ts': ['browser', 'dashboards', 'shell'],
    'lib/permissions.ts': ['browser', 'dashboards', 'shell'],
    'lib/organization-authorization.ts': ['browser', 'dashboards', 'shell'],
    'utils/auth.ts': ['browser', 'dashboards', 'shell'],
    'app/api/club-exports/route.ts': ['browser'],
    'actions/roster-import.ts': ['browser'],
    'actions/applicant-import.ts': ['browser'],
    'components/interview-schedule-importer.tsx': ['browser'],
    'lib/csv.ts': ['browser'],
    'prisma/schema.prisma': [...DECIDING, 'dashboards', 'shell'].sort(),
  }
  for (const [file, expected] of Object.entries(cases)) {
    if (!file.includes('schema')) assert.ok(fs.existsSync(file), `${file} moved: update this test and AREAS`)
    assert.deepEqual(extras(file), expected, file)
  }
})

test('unrelated changes run only the required suites', () => {
  for (const file of ['docs/voting.md', 'components/ui/sheet.tsx', 'components/share/share-sheet.tsx', 'lib/qr/export.ts', 'lib/club-logo-background.ts',
    'app/privacy/page.tsx', 'mobile/app/voting.tsx', 'tests/voting-engine.test.cjs', 'tests/application-upload-e2e.test.cjs']) {
    assert.deepEqual(extras(file), [], file)
  }
  const none = scope({ files: [] })
  assert.deepEqual([none.native, none.applicant, none.browser, none.storage], [ALWAYS.native, ALWAYS.applicant, false, false])
})

test("changing a suite's runner, tests or helpers runs that suite; changing the rules runs everything", () => {
  assert.ok(extras('tests/live-voting-multi-person-e2e.test.cjs').includes('browser'))
  assert.ok(extras('tests/helpers/onboarding-e2e.cjs').includes('browser'))
  assert.ok(extras('scripts/run-onboarding-e2e.cjs').includes('browser'))
  assert.deepEqual(extras('tests/scheduler-release-native.test.cjs'), ['scheduler'])
  assert.deepEqual(extras('tests/campus-event-discovery.test.cjs'), ['events'])
  for (const file of runnerFiles().keys()) assert.ok(fs.existsSync(file), `${file} does not exist`)
  for (const file of ['.github/workflows/disposable-integrations.yml', '.github/scripts/integration-scope.cjs']) {
    assert.deepEqual(scope({ files: [file] }), { ...scope({ full: true }), reasons: [`changes ${file}`] })
  }
})

test("the script reads the pull request's own changes, including the old path of a moved file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integration-scope-'))
  try {
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' })
    const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text) }
    git('init', '-q', '-b', 'main')
    write('lib/voting-engine.ts', 'export const a = 1\n'.repeat(20)); git('add', '.'); git('commit', '-qm', 'base')
    git('switch', '-qc', 'pr'); git('mv', 'lib/voting-engine.ts', 'lib/tally.ts'); git('commit', '-qm', 'move')
    // Main moves on in another area; the PR must not be charged for it.
    git('switch', '-q', 'main'); write('lib/permissions.ts', 'x\n'); git('add', '.'); git('commit', '-qm', 'other')
    git('merge', '-q', '--no-ff', '-m', 'merge', 'pr')
    const output = path.join(dir, 'output')
    const run = (full) => {
      fs.writeFileSync(output, '')
      execFileSync(process.execPath, [path.resolve('.github/scripts/integration-scope.cjs')], { cwd: dir, stdio: 'pipe', env: { ...process.env, FULL_RUN: full, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: '' } })
      return Object.fromEntries(fs.readFileSync(output, 'utf8').trim().split('\n').map(line => [line.slice(0, line.indexOf('=')), JSON.parse(line.slice(line.indexOf('=') + 1))]))
    }
    assert.deepEqual(run('false'), { native: ['security', 'audiences', 'transactions', 'scheduler'], applicant: ['application-writing'], browser: true, storage: false })
    assert.deepEqual(run('true'), { ...FULL, browser: true, storage: true })
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('the workflow obeys the script, and runs everything when the script fails', () => {
  assert.equal(jobs['native-postgres'].strategy.matrix.suite, `\${{ fromJSON(needs.changes.outputs.native || '${JSON.stringify(FULL.native)}') }}`)
  assert.equal(jobs['applicant-workflow-regressions'].strategy.matrix.suite, `\${{ fromJSON(needs.changes.outputs.applicant || '${JSON.stringify(FULL.applicant)}') }}`)
  // !cancelled() keeps a failed `changes` job from skipping these: GitHub counts a skipped required check as passed.
  for (const job of ['native-postgres', 'applicant-workflow-regressions']) assert.equal(jobs[job].if, '${{ !cancelled() }}')
  assert.equal(jobs['authenticated-next-supabase'].if, "${{ !cancelled() && needs.changes.outputs.browser != 'false' }}")
  assert.equal(jobs['local-storage'].if, "${{ !cancelled() && needs.changes.outputs.storage != 'false' }}")
  assert.match(jobs.changes.steps.at(-1).env.FULL_RUN, /github\.event_name != 'pull_request' \|\| .*'full-ci'/)
})

test('the nightly report waits for every other job, and only it can write', () => {
  const report = jobs['report-nightly-failure']
  assert.deepEqual([...report.needs].sort(), Object.keys(jobs).filter(name => name !== 'report-nightly-failure').sort())
  assert.match(report.if, /always\(\) && github\.event_name == 'schedule' && .*'failure'.*'cancelled'/)
  assert.deepEqual(report.permissions, { contents: 'read', actions: 'read', issues: 'write' })
  for (const [name, job] of Object.entries(jobs)) if (job !== report) assert.equal(job.permissions, undefined, name)
  assert.match(concurrency.group, /'schedule' && '-nightly'/)
  assert.doesNotMatch(fs.readFileSync('.github/workflows/disposable-integrations.yml', 'utf8'), /secrets\./)
})
