// Several leaders reviewing one club at once: what keeps a busy moment from reading as lost access, and one
// leader's export or autosave from holding up everyone else's grading.
const { test } = require('node:test'), assert = require('node:assert/strict');
const { load, uuid } = require('./helpers/voting-harness.cjs');
const clubId = uuid(1), userId = uuid(2);
const busyErrors = [{ code: 'P2028', message: 'Unable to start a transaction in the given time.' }, { code: 'P2024', message: 'Timed out fetching a new connection from the connection pool.' }];

function exportsRoute(transaction) {
  return load('app/api/club-exports/route.ts', {
    '@/utils/club-features': { clubHasFeature: async () => true },
    '@/utils/support-audit': { auditSupportAction: async () => {} },
    '@/utils/prisma': { prisma: { $transaction: transaction, auditLog: { findMany: async () => [] } } },
    '@/utils/auth': { requireClubPermission: async () => ({ user: { id: userId } }) },
    '@/lib/club-transaction-authorization': { authorizeClubTransaction: async () => ({}) },
  }).GET;
}
const request = (query, init) => new Request(`https://out-class.net/api/club-exports?clubId=${clubId}&${query}`, init);

test('exports take turns on one server instance, wait for a connection, and skip a download that was cancelled', async () => {
  let active = 0, most = 0, runs = 0;
  const GET = exportsRoute(async (_work, options) => {
    assert.ok(options.maxWait >= 10_000); runs++; active++; most = Math.max(most, active);
    await new Promise(resolve => setTimeout(resolve, 20)); active--;
    return { table: { header: ['A'], rows: [] }, clubName: 'Club', roundName: '' };
  });
  const cancel = new AbortController();
  const running = [GET(request('kind=roster')), GET(request('kind=roster', { signal: cancel.signal })), GET(request('kind=roster'))];
  await new Promise(resolve => setTimeout(resolve, 5)); cancel.abort();
  const statuses = (await Promise.all(running)).map(response => response.status);
  assert.deepEqual([statuses[0], statuses[2]], [200, 200]); assert.equal(most, 1); assert.equal(runs, 2);
});

test('an export that waited its turn still runs as its own request, so support audit names the right administrator', async () => {
  const { AsyncLocalStorage } = require('node:async_hooks'), who = new AsyncLocalStorage(), seen = [];
  const GET = exportsRoute(async () => {
    const before = who.getStore(); await new Promise(resolve => setTimeout(resolve, 5)); seen.push([before, who.getStore()]);
    return { table: { header: ['A'], rows: [] }, sheets: [], clubName: 'Club', roundName: '', rounds: [] };
  });
  await Promise.all(['A', 'B', 'C'].map((name, i) => who.run(name, () => GET(request(i === 1 ? 'format=xlsx&kinds=roster' : 'kind=roster')))));
  assert.deepEqual(seen, [['A', 'A'], ['B', 'B'], ['C', 'C']]);
});

test('a busy database answers an export with 503 and try again; a refusal stays 403, and neither blocks the next export', async () => {
  for (const query of ['kind=roster', 'format=xlsx&kinds=roster']) {
    let failure;
    const GET = exportsRoute(async () => { throw failure; });
    for (failure of busyErrors) {
      const response = await GET(request(query));
      assert.equal(response.status, 503); assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.match(await response.text(), /busy right now/);
    }
    failure = new Error('Club access denied.');
    const denied = await GET(request(query)); assert.equal(denied.status, 403); assert.equal(await denied.text(), 'Export unavailable');
  }
});

test('a busy workspace read is 503, so the page offers Try again; a refused one is still 403', async () => {
  let failure;
  const stub = new Proxy({}, { get: (_, name) => name === '__esModule' ? false : name === 'traceWorkspaceRequest' ? run => run() : name === 'cookies' ? async () => ({ get: () => undefined }) : name === 'UniversityVerificationError' ? class extends Error {} : name === 'genderValues' ? ['WOMAN'] : async () => { throw failure; } });
  const { GET } = load('app/api/workspace/route.ts', new Proxy({}, { has: (_, name) => !['zod', '@/lib/bounded-input', '@/lib/write-contention', '@/lib/action-result'].includes(name), get: () => stub }));
  const warn = console.warn; console.warn = () => {};
  try {
    for (failure of [...busyErrors, new Error('Denied')]) {
      const response = await GET(new Request(`http://test/api/workspace?kind=pipelineSettings&args=${encodeURIComponent(JSON.stringify([clubId]))}`));
      assert.equal(response.status, failure.code ? 503 : 403); assert.doesNotMatch(await response.text(), /P20|transaction|pool/i);
    }
  } finally { console.warn = warn; }
});

test('grade drafts hold the club row shared, so graders never wait for each other’s autosaves', async () => {
  const locks = [];
  const tx = {
    $queryRaw: async strings => { const sql = strings.join('?'); const lock = /FROM "Club" .*FOR (UPDATE|SHARE)/.exec(sql); if (lock) locks.push(lock[1]); return []; },
    user: { findUnique: async () => ({ disabledAt: null }) }, club: { findUnique: async () => ({ suspendedAt: null }) },
    clubMember: { findUnique: async () => ({ id: uuid(3), userId, status: 'ACTIVE', permissions: ['applications.review'] }) },
    editorDraft: { findUnique: async () => null, create: async () => ({}) },
  };
  const drafts = load('actions/editor-drafts.ts', {
    '@/utils/auth': { requireAuth: async () => ({ user: { id: userId } }) },
    '@/utils/prisma': { prisma: { $transaction: work => work(tx) } },
    '@/utils/club-write-transaction': { clubWriteTransaction: (work, limits) => { assert.ok(limits.maxWait >= 10_000); return work(tx); } },
  });
  const scope = { kind: 'review', clubId, resourceId: 'applicant:round' };
  assert.equal(await drafts.getEditorDraft(scope), null);
  assert.deepEqual(await drafts.saveEditorDraft({ scope, revision: 0, mutationId: uuid(4), base: '', content: { notes: 'Synthetic' } }), { revision: 1 });
  assert.ok(locks.length >= 2); assert.ok(locks.every(lock => lock === 'SHARE'), locks.join());
});
