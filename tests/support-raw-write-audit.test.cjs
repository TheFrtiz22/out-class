// Raw SQL writes pass the ORM's support (view-as) audit by (utils/prisma.ts audits model writes only),
// so each raw write an impersonated leader can reach records a support audit just before it.
const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs')
const read = file => fs.readFileSync(file, 'utf8')

test('voting candidate reorder: the support audit directly precedes the raw UPDATE', () => {
  const source = read('actions/voting-session-setup.ts')
  assert.match(source, /import \{auditSupportAction\} from "@\/utils\/support-audit";/)
  assert.match(source, /await auditSupportAction\('platform\.impersonation\.voting-candidate-reorder',s\.id\);\n\s*await tx\.\$executeRaw\(Prisma\.sql`UPDATE "VotingCandidate"/)
})

test('roster import: both raw row updates are audited before their savepoint', () => {
  const source = read('actions/roster-import.ts')
  for (const savepoint of ['roster_bulk', 'roster_settle'])
    assert.match(source, new RegExp(`await auditSupportAction\\("platform\\.impersonation\\.roster-import-rows", record\\.id\\);\\n\\s*await tx\\.\\$executeRaw\`SAVEPOINT ${savepoint}\``), savepoint)
})

test('event flyer cleanup record: audited first, and an audit failure cannot skip the cleanup', () => {
  const source = read('actions/event-flyers.ts')
  assert.match(source, /await auditSupportAction\("platform\.impersonation\.event-flyer-cleanup", eventId\)\.catch\(\(\) => \{\}\);\n\s*await prisma\.\$executeRaw`INSERT INTO "EventFlyerDeletion"/)
})

test('every raw write in these actions is a statement listed above or transaction control', () => {
  const allowed = /^(SAVEPOINT|ROLLBACK TO SAVEPOINT|RELEASE SAVEPOINT|UPDATE "RosterImportRow"|UPDATE "VotingCandidate"|INSERT INTO "EventFlyerDeletion")/
  for (const file of ['actions/voting-session-setup.ts', 'actions/roster-import.ts', 'actions/event-flyers.ts'])
    for (const match of read(file).matchAll(/\$executeRaw(?:\(Prisma\.sql)?`([^`]*)`/g))
      assert.match(match[1].trim(), allowed, `${file}: ${match[1].trim().slice(0, 40)}`)
})
