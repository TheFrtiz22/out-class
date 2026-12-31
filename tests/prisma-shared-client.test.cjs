const { test } = require('node:test'), assert = require('node:assert/strict'), { loader } = require('./helpers/communications-loader.cjs')

// Next.js bundles utils/prisma.ts separately for pages, Server Actions and API routes. In one
// server process every copy must use the same client, or each opens its own connection pool.
test('every copy of utils/prisma.ts in one production process shares one database client', () => {
  const previousBase = globalThis.outclassPrismaBase, previousEnv = process.env.NODE_ENV
  delete globalThis.outclassPrismaBase
  process.env.NODE_ENV = 'production'
  let created = 0
  class PrismaClient { constructor() { created++ } $extends() { return this } }
  const mocks = () => ({ '@prisma/client': { PrismaClient }, '@/utils/support-audit': {}, '@/lib/server-phase-trace': { traceDatabaseQuery: (_args, query) => query(), tracePrismaTransactions: client => client } })
  try {
    const page = loader(mocks())('utils/prisma.ts').prisma, action = loader(mocks())('utils/prisma.ts').prisma
    assert.equal(created, 1)
    assert.equal(page, action)
  } finally {
    process.env.NODE_ENV = previousEnv
    if (previousEnv === undefined) delete process.env.NODE_ENV
    if (previousBase === undefined) delete globalThis.outclassPrismaBase; else globalThis.outclassPrismaBase = previousBase
  }
})
