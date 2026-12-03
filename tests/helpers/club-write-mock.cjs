// A '@/utils/club-write-transaction' mock: the real pure retry and contention helpers
// (retryTransactionConflict, isWriteContention, isConnectionPressure, …) with only
// clubWriteTransaction (and any other override) stubbed, so callers that classify
// contention behave as in production. One-statement writes (singleStatementWriteAllowed)
// are off unless a test turns them on: these mocks model the interactive transaction.
const { loader } = require('./communications-loader.cjs')
let real
exports.clubWriteMock = overrides => {
  real ??= loader({ '@/utils/prisma': { prisma: {} }, '@/utils/support-audit': {}, '@/utils/admin-elevation': {} })('utils/club-write-transaction.ts')
  return { ...real, singleStatementWriteAllowed: async () => false, ...overrides }
}
