const { test } = require('node:test'), assert = require('node:assert/strict'), { loader } = require('./helpers/communications-loader.cjs')
const pool = loader({})('lib/prisma-pool.ts')
const params = url => Object.fromEntries(new URL(url).searchParams)

test('a transaction-pooler URL without pool parameters gets the bounded defaults', () => {
  for (const raw of ['postgresql://app:p%40ss@pooler.example.test:6543/postgres', 'postgres://app:secret@pooler.example.test:5432/postgres?pgbouncer=true']) {
    const url = pool.boundedPoolUrl(raw)
    assert.equal(params(url).connection_limit, String(pool.POOLER_CONNECTION_LIMIT))
    assert.equal(params(url).pool_timeout, String(pool.POOLER_POOL_TIMEOUT_SECONDS))
    // Credentials, host, port and database survive unchanged.
    const before = new URL(raw), after = new URL(url)
    for (const part of ['protocol', 'username', 'password', 'host', 'pathname']) assert.equal(after[part], before[part], part)
  }
  assert.ok(pool.POOLER_CONNECTION_LIMIT >= 2, 'an interactive transaction plus one outside query must never wait on itself')
})

test('explicit pool parameters always win and other parameters are kept', () => {
  const raw = 'postgresql://app:secret@pooler.example.test:6543/postgres?pgbouncer=true&connection_limit=7&pool_timeout=20&sslmode=require'
  assert.equal(pool.boundedPoolUrl(raw), raw)
  const partial = params(pool.boundedPoolUrl('postgresql://app:secret@pooler.example.test:6543/postgres?connection_limit=1&sslmode=require'))
  assert.deepEqual(partial, { connection_limit: '1', sslmode: 'require', pool_timeout: String(pool.POOLER_POOL_TIMEOUT_SECONDS) })
  assert.equal(params(pool.boundedPoolUrl('postgresql://app:secret@pooler.example.test:6543/postgres?pool_timeout=0')).pool_timeout, '0')
})

test('direct, local, missing and unparseable URLs are returned unchanged', () => {
  for (const raw of [
    'postgresql://app:secret@db.example.test:5432/postgres',
    'postgresql://fixture@127.0.0.1:58452/test?sslmode=disable&connection_limit=8',
    'postgresql://app:secret@pooler.example.test:6543/postgres?pgbouncer=false&connection_limit=4&pool_timeout=9',
    'not a url', '',
  ]) assert.equal(pool.boundedPoolUrl(raw), raw)
  assert.equal(pool.boundedPoolUrl(undefined), undefined)
  assert.equal(pool.boundedPoolUrl('mysql://app:secret@pooler.example.test:6543/db'), 'mysql://app:secret@pooler.example.test:6543/db')
})
