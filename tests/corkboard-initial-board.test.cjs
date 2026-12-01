const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs')
const read = file => fs.readFileSync(file, 'utf8')

test('/corkboard renders the unfiltered public board on the server, cached and invalidated with event changes', () => {
  const page = read('app/(workspace)/corkboard/page.tsx')
  assert.match(page, /const readDefaultBoard = \(\) => getDefaultPublicCorkboard\(\)/)
  // Cached per school: the school id is the cached function's argument, so it is part of the key.
  assert.match(read('actions/campus-events.ts'), /unstable_cache\(\(schoolId: string\) => readPublicCorkboard\(schoolId, eventFiltersSchema\.parse\(\{\}\), null\), \["public-corkboard-default"\], \{ revalidate: 60, tags: \["club-directory"\] \}\)/)
  assert.match(page, /<CorkboardView initialBoard=\{initialBoard\} \/>/)
  assert.match(page, /readDefaultBoard\(\)\.catch\(\(\) => undefined\)/, 'a failed read falls back to the client load')
  // The board is a school-wide list (tag club-directory); event changes revalidate it and the club's page.
  assert.match(read('actions/campus-events.ts'), /function refresh\(clubId\?: string\) \{[\s\S]*?revalidatePublicClub\(clubId, \{ directory: true \}\);/, 'event changes invalidate the cached board')
  assert.match(read('lib/public-club-cache.ts'), /if \(options\.directory\) revalidateTag\(CLUB_DIRECTORY_TAG\)/)
  assert.match(read('lib/public-club-cache.ts'), /export const CLUB_DIRECTORY_TAG = "club-directory"/)
})

test('the board starts from the server data and fetches only for later filters, retries or account changes', () => {
  const board = read('components/events/public-event-board.tsx')
  assert.match(board, /useState<CampusEvent\[\]>\(initialBoard\?\.events \?\? \[\]\)/)
  assert.match(board, /\[loading, setLoading\] = useState\(!initialBoard\)/)
  assert.match(board, /if \(seeded\.current\) \{\s*seeded\.current = false;\s*if \(filters === initialFilters && retry === 0\) return;/)
})

test('public event reads select no reviewer, submitter or rejection fields', () => {
  const source = read('actions/campus-events.ts')
  const select = /const publicEventSelect = \{[\s\S]*?\} as const;/.exec(source)[0]
  for (const field of ['submittedBy', 'rejectionReason', 'reviewedAt', 'submittedAt']) assert.doesNotMatch(select, new RegExp(field))
  assert.match(source, /getPublicCampusEvent[\s\S]*?select: publicEventSelect/)
  assert.match(source, /getPublicCorkboard[\s\S]*?select: publicEventSelect/)
})
