import { UserFacingError } from "@/lib/action-result";
// Shared by server actions and their client callers: production masks thrown
// server-action messages, so contention is returned as a typed result instead.

/** Retries ran out because other writers kept winning the same rows. */
export const TRANSACTION_CONFLICT_MESSAGE = "Someone else just changed this. Try again.";
/** A lock or transaction timeout: the database was busy, nothing was saved. */
export const WRITE_TIMEOUT_MESSAGE = "This is taking longer than usual. Try again in a moment.";

export type ContentionFailure = { ok: false; contention: "conflict" | "timeout"; error: string };

export function isContentionFailure(value: unknown): value is ContentionFailure {
  return !!value && typeof value === "object" && (value as { ok?: unknown }).ok === false && typeof (value as { contention?: unknown }).contention === "string" && typeof (value as { error?: unknown }).error === "string";
}

/** Client side: turn a returned contention failure back into an error carrying its real wording. */
export function unwrapContention<T>(value: T | ContentionFailure): T {
  if (isContentionFailure(value)) throw new UserFacingError(value.error);
  return value as T;
}

/** True for lock waits, transaction timeouts and serialization conflicts: the
 * command did not run and the caller may simply try again. */
export function isWriteContention(error: unknown) {
  const e = error as { code?: unknown; meta?: { code?: unknown }; message?: unknown } | null;
  if (!e || typeof e !== "object") return false;
  if (e.code === "P2028" || e.code === "P2034") return true;
  if (e.meta?.code === "55P03" || e.meta?.code === "40001" || e.meta?.code === "40P01") return true;
  return typeof e.message === "string" && /lock timeout|could not obtain lock|could not serialize access|deadlock detected/i.test(e.message);
}

/** True when every connection was busy: Prisma's pool wait ran out (P2024) or the
 * pooler/server refused another client (Supavisor EMAXCONN, P2037, PostgreSQL
 * 53300 "too many clients"). The command did not run; callers report it like a
 * write timeout. An unreachable database (P1001) is an outage, not load, and
 * stays an unexpected error. */
export function isConnectionPressure(error: unknown) {
  const e = error as { code?: unknown; errorCode?: unknown; meta?: { code?: unknown }; message?: unknown } | null;
  if (!e || typeof e !== "object") return false;
  for (const code of [e.code, e.errorCode, e.meta?.code]) if (code === "P2024" || code === "P2037" || code === "53300") return true;
  return typeof e.message === "string" && /EMAXCONN|max client connections|too many (database )?(clients|connections)|Timed out fetching a new connection from the connection pool/i.test(e.message);
}
