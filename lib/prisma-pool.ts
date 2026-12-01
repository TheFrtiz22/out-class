/**
 * Per-instance Prisma pool bounds for a PgBouncer/Supavisor transaction pooler.
 *
 * Every Vercel function instance owns its own Prisma pool. Without
 * `connection_limit` Prisma sizes it at num_cpus * 2 + 1, and each instance opens
 * up to that many pooler clients as a page fans out queries (Home runs about
 * seven in parallel). Hundreds of instances then exceed the pooler's client
 * limit (Supavisor EMAXCONN) and every later request waits for a connection.
 *
 * 2 is the smallest safe limit: an interactive transaction holds one connection
 * while support-impersonation audits (utils/prisma.ts) and reads outside the
 * transaction (getStudentDashboardData's Promise.all) need a second; with 1 they
 * would wait on themselves until `pool_timeout`. 2 is not deadlock-free: an
 * instance serving two impersonated interactive transactions at once holds both
 * connections while each audit write waits for a third, and both fail with P2024
 * after `pool_timeout` (support sessions only; the student sees the busy wording).
 * Parallel page reads queue on the
 * two connections instead of opening more. `pool_timeout` (seconds, Prisma's
 * default is 10) makes a request that cannot get a connection fail quickly rather
 * than stacking waits until the 60 s function timeout.
 *
 * Explicit URL parameters always win, so an environment can be tuned without a
 * code change. Direct (non-pooler) URLs are returned unchanged.
 */
export const POOLER_CONNECTION_LIMIT = 2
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
  // Load test only: release idle pooler clients quickly so warm-but-idle instances do not hold the 200 client slots.
  if (!url.searchParams.has("max_idle_connection_lifetime")) { url.searchParams.set("max_idle_connection_lifetime", "2"); changed = true }
  return changed ? url.toString() : raw
}
