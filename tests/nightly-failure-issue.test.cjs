const { test } = require('node:test')
const assert = require('node:assert/strict')
const { run, TITLE, MARKER } = require('../.github/scripts/nightly-failure-issue.cjs')

const JOBS = [
  { name: 'Native PostgreSQL / security', status: 'completed', conclusion: 'success', html_url: 'https://github.com/o/r/job/1' },
  { name: 'Local Auth, settings and navigation', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/o/r/job/2', steps: [{ name: 'Install', conclusion: 'success' }, { name: 'Run journeys', conclusion: 'failure' }] },
  { name: 'Applicant workflow / shell', status: 'completed', conclusion: 'cancelled', html_url: 'https://github.com/o/r/job/3', steps: [] },
  { name: 'Skipped job', status: 'completed', conclusion: 'skipped', html_url: 'https://github.com/o/r/job/4' },
  { name: 'Report a failed nightly run', status: 'in_progress', conclusion: null, html_url: 'https://github.com/o/r/job/5' },
]

async function report(open) {
  const calls = []
  const listJobsForWorkflowRun = () => {}
  const listForRepo = () => {}
  const github = {
    paginate: async (method, params) => { calls.push(['list', params]); return method === listForRepo ? open : JOBS },
    rest: {
      actions: { listJobsForWorkflowRun },
      issues: {
        listForRepo,
        create: async params => { calls.push(['create', params]); return { data: { html_url: 'new' } } },
        createComment: async params => { calls.push(['comment', params]) },
      },
    },
  }
  await run({ github, core: { info() {} }, context: { repo: { owner: 'o', repo: 'r' }, runId: 42, sha: 'a'.repeat(40), serverUrl: 'https://github.com' } })
  return { writes: calls.filter(([kind]) => kind !== 'list'), lists: calls.filter(([kind]) => kind === 'list').map(([, params]) => params) }
}

test('the first failing night opens one issue, assigned to the owner, naming the failed jobs', async () => {
  const { writes, lists } = await report([])
  assert.equal(writes.length, 1)
  const [kind, issue] = writes[0]
  assert.equal(kind, 'create')
  assert.equal(issue.title, TITLE)
  assert.deepEqual(issue.assignees, ['o'])
  assert.ok(issue.body.includes(MARKER))
  assert.ok(issue.body.includes('https://github.com/o/r/actions/runs/42'))
  assert.match(issue.body, /\[Local Auth, settings and navigation\]\(https:\/\/github\.com\/o\/r\/job\/2\): failure at "Run journeys"/)
  assert.match(issue.body, /\[Applicant workflow \/ shell\]\(.*\): cancelled/)
  assert.doesNotMatch(issue.body, /security|Skipped job|Report a failed/)
  assert.equal(lists[1].creator, 'github-actions[bot]', "someone else's issue cannot capture the reports")
  assert.equal(lists[1].state, 'open', 'a closed issue is not reused')
})

test('later failing nights comment on the open issue instead of opening another', async () => {
  const { writes } = await report([
    { number: 5, body: 'Unrelated' },
    { number: 6, body: MARKER, pull_request: {} },
    { number: 7, body: `Earlier night\n${MARKER}`, html_url: 'x' },
  ])
  assert.equal(writes.length, 1)
  assert.equal(writes[0][0], 'comment')
  assert.equal(writes[0][1].issue_number, 7)
  assert.match(writes[0][1].body, /Local Auth, settings and navigation/)
})
