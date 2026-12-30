// Several leaders reviewing at once share a server instance's two database connections (lib/prisma-pool.ts), and
// an export or a 500-applicant list can hold one for a second or two. Prisma's default gives up after waiting two
// seconds for a connection; reads and grades on the review path wait their turn instead.
export const reviewTransactionLimits = { maxWait: 10_000, timeout: 20_000 } as const;
