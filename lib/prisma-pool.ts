/**
 * Per-instance Prisma pool bounds for a PgBouncer/Supavisor transaction pooler.
 *
 * Every Vercel function instance owns its own Prisma pool. Without
 * `connection_limit` Prisma sizes it at num_cpus * 2 + 1, and each instance opens
 * up to that many pooler clients as a page fans out queries (Home runs about
 * seven in parallel). Hundreds of instances then exceed the pooler's client
 * limit (Supavisor EMAXCONN) and every later request waits for a connection.
 *
 * The limit covers the whole instance: utils/prisma.ts shares one client between pages,
 * Server Actions and API routes. Before that, pages and actions each had a pool of 2, so an
 * instance already used 4; when the pooler was full, one of the two could hold every
 * connection and the other none (docs/loadtest.md, "One pool per instance"). 4 keeps the same
 * total and lets either kind of request use it. In the 1,000-student test a shared limit of 2
 * was several times slower to submit.
 *
 * Never go below 2: an interactive transaction holds one connection
 * while support-impersonation audits (utils/prisma.ts) and reads outside the
 * transaction (getStudentDashboardData's Promise.all) need a second; with 1 they
 * would wait on themselves until `pool_timeout`. No limit is deadlock-free: enough
 * impersonated interactive transactions at once in one instance hold every
 * connection while each audit write waits for another, and they fail with P2024
 * after `pool_timeout` (support sessions only; the student sees the busy wording).
 * Parallel page reads queue on these
 * connections instead of opening more. `pool_timeout` (seconds, Prisma's
 * default is 10) makes a request that cannot get a connection fail quickly rather
 * than stacking waits until the 60 s function timeout.
 *
 * Explicit URL parameters always win, so an environment can be tuned without a
 * code change. Direct (non-pooler) URLs are returned unchanged.
 */
export const POOLER_CONNECTION_LIMIT = 4
export const POOLER_POOL_TIMEOUT_SECONDS = 5

/** True for a transaction-pooler URL: `pgbouncer=true` or Supavisor's transaction port 6543. */
export function isTransactionPoolerUrl(url: URL) {
  return url.searchParams.get("pgbouncer") === "true" || url.port === "6543"
}

/** The runtime URL with pool bounds applied when it targets a transaction pooler. Never logs the URL. */
export function boundedPoolUrl(raw: string | undefined): string | undefined {
  if (!raw) return raw
  let url: URL
  try { url = new URL(raw) } catch { return raw }
  if (!/^postgres(ql)?:$/.test(url.protocol) || !isTransactionPoolerUrl(url)) return raw
  let changed = false
  if (!url.searchParams.has("connection_limit")) { url.searchParams.set("connection_limit", String(POOLER_CONNECTION_LIMIT)); changed = true }
  if (!url.searchParams.has("pool_timeout")) { url.searchParams.set("pool_timeout", String(POOLER_POOL_TIMEOUT_SECONDS)); changed = true }
  return changed ? url.toString() : raw
}
