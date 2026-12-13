const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')

const workflow = fs.readFileSync('.github/workflows/database-migrate.yml', 'utf8')
const verifyJob = workflow.slice(workflow.indexOf('\n  verify-ref:'), workflow.indexOf('\n  migrate:'))
const migrateJob = workflow.slice(workflow.indexOf('\n  migrate:'))
const steps = migrateJob.slice(migrateJob.indexOf('    steps:'))
const resolveScript = () => {
  const step = verifyJob.slice(verifyJob.indexOf('name: Require a commit on main'))
  return step.slice(step.indexOf('run: |') + 6).split('\n').map(line => line.slice(10)).join('\n')
}

test('database migrations run only by hand, one at a time, bound to the production environment', () => {
  assert.match(workflow, /\non:\n  workflow_dispatch:\n/)
  assert.doesNotMatch(workflow, /\n  (push|pull_request|pull_request_target|schedule|workflow_run):/, 'no automatic trigger can migrate a database')
  // There is no staging database: no input can pick a target, so the run always waits for production's reviewers.
  assert.doesNotMatch(workflow, /staging|inputs\.environment/)
  assert.match(workflow, /\n    environment: production\n/, 'the secret comes from the production environment, so its approval rules apply')
  assert.match(workflow, /group: database-migrate-production\n  cancel-in-progress: false/, 'a running migration is never cancelled by a second run')
  assert.match(workflow, /\npermissions:\n  contents: read\n/)
})

test('a dry run is the default and applies nothing', () => {
  assert.match(workflow, /dry_run:[\s\S]*?type: boolean\n        default: true/)
  for (const step of ['Apply migrations', 'Confirm the history is current']) {
    assert.match(workflow, new RegExp(`name: ${step}\\n        if: \\$\\{\\{ !inputs\\.dry_run \\}\\}`), `${step} is skipped on a dry run`)
  }
})

test('only Prisma migrate deploy changes the database, after the migration-path guard', () => {
  assert.equal((workflow.match(/prisma migrate deploy/g) || []).length, 1)
  assert.doesNotMatch(workflow, /migrate (reset|dev)|db push|db execute|--accept-data-loss|--force-reset|supabase /)
  assert.ok(steps.indexOf('check-migration-path.cjs') < steps.indexOf('prisma migrate deploy'))
})

test('the connection string stays a secret, only in the steps that use it, and inputs never reach a shell line', () => {
  assert.match(workflow, /DATABASE_URL: \$\{\{ secrets\.MIGRATION_DATABASE_URL \}\}/)
  assert.doesNotMatch(workflow, /echo[^\n]*\$DATABASE_URL|printenv|\benv\b\s*$|set -x/m, 'the URL is never printed')
  // No job-level env: a secret is mapped only into the steps that need it, never into checkout or install.
  assert.doesNotMatch(workflow, /\n    env:\n/, 'no job-level env')
  assert.doesNotMatch(workflow, /\nenv:\n/, 'no workflow-level env')
  for (const line of workflow.split('\n').filter(line => /secrets\./.test(line))) {
    assert.match(line, /^ {10}DATABASE_URL: \$\{\{ secrets\.MIGRATION_DATABASE_URL \}\}$/, `secret only as a step env: ${line.trim()}`)
  }
  for (const name of ['Pending migrations', 'Apply migrations', 'Confirm the history is current']) {
    const step = steps.slice(steps.indexOf(`name: ${name}`)).split('\n      - ')[0]
    assert.match(step, /DATABASE_URL: \$\{\{ secrets\.MIGRATION_DATABASE_URL \}\}/, `${name} gets the URL`)
  }
  const install = steps.slice(steps.indexOf('pnpm install')).split('\n      - ')[0]
  assert.doesNotMatch(install, /DATABASE_URL/, 'dependency install never sees the URL')
  // An input may appear only as a checkout ref, a step condition or a step env mapping, never in a shell line.
  for (const line of workflow.slice(workflow.indexOf('\njobs:')).split('\n').filter(line => /\$\{\{\s*(inputs|github\.event)/.test(line))) {
    assert.match(line, /^\s+(ref|if|INPUT_REF|ALLOW_UNMERGED): /, `no expression interpolation in shell: ${line.trim()}`)
  }
  assert.equal((workflow.match(/persist-credentials: false/g) || []).length, 2)
})

test('the ref must be a commit on main before the production job, unless allow_unmerged is set', () => {
  assert.match(workflow, /allow_unmerged:[\s\S]*?type: boolean\n        default: false/)
  assert.ok(workflow.indexOf('\n  verify-ref:') < workflow.indexOf('\n  migrate:'))
  assert.doesNotMatch(verifyJob, /environment:|secrets\./, 'the check runs before approval and holds no secret')
  assert.match(migrateJob, /\n    needs: verify-ref\n/)
  // The production job checks out the verified commit, never the ref again.
  assert.match(steps, /ref: \$\{\{ needs\.verify-ref\.outputs\.sha \}\}/)
  assert.doesNotMatch(steps, /ref: \$\{\{ inputs\.ref \}\}/)
  assert.match(verifyJob, /git merge-base --is-ancestor "\$sha" refs\/remotes\/origin\/main/)
  // fetch-depth 0 already has origin/main; a second fetch without credentials fails on a private repository.
  assert.match(verifyJob, /fetch-depth: 0/)
  assert.doesNotMatch(verifyJob, /git fetch/)
  assert.match(workflow, /run-name: .*\$\{\{ inputs\.allow_unmerged && ' \(UNMERGED\)' \|\| '' \}\}"/)
})

test('the ref check accepts commits on main, refuses others, and warns with the migration diff when allowed', () => {
  const { execFileSync } = require('node:child_process'), os = require('node:os'), path = require('node:path')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-ref-'))
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' } }).trim()
  const origin = path.join(root, 'origin'), clone = path.join(root, 'clone')
  fs.mkdirSync(origin)
  git(origin, 'init', '-q', '-b', 'main')
  fs.mkdirSync(path.join(origin, 'prisma/migrations/1_base'), { recursive: true })
  fs.writeFileSync(path.join(origin, 'prisma/migrations/1_base/migration.sql'), 'select 1;\n')
  git(origin, 'add', '.'); git(origin, 'commit', '-q', '-m', 'base')
  const mainSha = git(origin, 'rev-parse', 'HEAD')
  git(origin, 'switch', '-q', '-c', 'feature/x')
  fs.mkdirSync(path.join(origin, 'prisma/migrations/2_feature'))
  fs.writeFileSync(path.join(origin, 'prisma/migrations/2_feature/migration.sql'), 'select 2;\n')
  git(origin, 'add', '.'); git(origin, 'commit', '-q', '-m', 'feature')
  const featureSha = git(origin, 'rev-parse', 'HEAD')
  git(origin, 'switch', '-q', '-c', 'feature/tooling')
  fs.writeFileSync(path.join(origin, 'package.json'), '{"scripts":{"preinstall":"echo changed"}}\n')
  git(origin, 'add', '.'); git(origin, 'commit', '-q', '-m', 'tooling')
  git(origin, 'switch', '-q', 'main')
  git(root, 'clone', '-q', origin, clone)
  // The check must work offline from the checkout: no fetch, so an unreachable remote changes nothing.
  git(clone, 'remote', 'set-url', 'origin', 'https://unreachable.invalid/repo.git')
  const run = (ref, allow) => {
    const output = path.join(root, 'out'), summary = path.join(root, 'summary')
    fs.writeFileSync(output, ''); fs.writeFileSync(summary, '')
    try {
      const stdout = execFileSync('bash', ['-c', resolveScript()], { cwd: clone, encoding: 'utf8', stdio: 'pipe', env: { PATH: process.env.PATH, HOME: root, INPUT_REF: ref, ALLOW_UNMERGED: allow ? 'true' : 'false', GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary } })
      return { code: 0, stdout, output: fs.readFileSync(output, 'utf8'), summary: fs.readFileSync(summary, 'utf8') }
    } catch (error) { return { code: error.status, stdout: `${error.stdout}${error.stderr}`, output: fs.readFileSync(output, 'utf8') } }
  }
  try {
    assert.equal(run('main').output, `sha=${mainSha}\n`)
    assert.equal(run(mainSha).code, 0)
    const refused = run('feature/x', false)
    assert.equal(refused.code, 1)
    assert.match(refused.stdout, /::error::Commit [0-9a-f]{40} is not on main/)
    assert.equal(run(featureSha, false).code, 1)
    const allowed = run('feature/x', true)
    assert.equal(allowed.code, 0)
    assert.equal(allowed.output, `sha=${featureSha}\n`)
    assert.match(allowed.stdout, new RegExp(`::warning::UNMERGED COMMIT ${featureSha}`))
    assert.match(allowed.stdout, /A\s+prisma\/migrations\/2_feature\/migration\.sql/)
    assert.match(allowed.summary, /WARNING: migrating from an unmerged commit[\s\S]*2_feature/)
    assert.doesNotMatch(allowed.stdout, /CHANGES TOOLING/)
    assert.match(allowed.summary, /Tooling \(package\.json[^\n]*unchanged from main/)
    const tooling = run('feature/tooling', true)
    assert.equal(tooling.code, 0)
    assert.match(tooling.stdout, /::warning::UNMERGED COMMIT [0-9a-f]{40} CHANGES TOOLING/)
    assert.match(tooling.stdout, /package\.json \|/)
    assert.match(tooling.summary, /WARNING: this commit changes tooling[\s\S]*package\.json/)
    assert.equal(run('no-such-branch', true).code, 1)
    assert.equal(run('--output=/tmp/x', true).code, 1, 'an option-shaped ref is refused, not interpreted')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a dry run passes only when status lists pending migrations, never on a connection or history error', () => {
  const step = steps.slice(steps.indexOf('name: Pending migrations'), steps.indexOf('name: Apply migrations'))
  assert.doesNotMatch(step, /\|\|\s*(echo|true)/, 'status failures are not swallowed')
  assert.match(step, /Following migrations\? ha\(s\|ve\) not yet been applied/)
  assert.match(step, /error\|failed\|P1\[0-9\]\{3\}\|P3\[0-9\]\{3\}\|are different\|drift/)
  assert.match(step, /\n {10}exit 1$/m)
})

test('the status classifier accepts pending migrations and rejects real failures', () => {
  const { execFileSync } = require('node:child_process'), os = require('node:os'), path = require('node:path')
  const step = steps.slice(steps.indexOf('name: Pending migrations'), steps.indexOf('name: Apply migrations'))
  const script = step.slice(step.indexOf('run: |') + 6).split('\n').map(line => line.slice(10)).join('\n')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-status-'))
  const run = (output, code) => {
    fs.writeFileSync(path.join(dir, 'pnpm'), `#!/bin/sh\ncat <<'OUT'\n${output}\nOUT\nexit ${code}\n`, { mode: 0o755 })
    try { execFileSync('bash', ['-c', script], { env: { PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir }, stdio: 'pipe' }); return 0 } catch (error) { return error.status }
  }
  assert.equal(run('Database schema is up to date!', 0), 0)
  assert.equal(run('Following migration have not yet been applied:\n20261109120000_club_short_name', 1), 0)
  assert.equal(run('Following migrations have not yet been applied:\na\nb', 1), 0)
  assert.equal(run("Error: P1001: Can't reach database server at `db.example:5432`", 1), 1)
  assert.equal(run('Error: P1000: Authentication failed against database server', 1), 1)
  assert.equal(run('Following migration have failed:\n20261109120000_club_short_name', 1), 1)
  assert.equal(run('Your local migration history and the migrations table from your database are different', 1), 1)
  fs.rmSync(dir, { recursive: true, force: true })
})
