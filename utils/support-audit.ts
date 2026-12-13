import { AsyncLocalStorage } from "node:async_hooks";
import { cookies } from "next/headers";
import { PLATFORM_VIEW_COOKIE } from "@/lib/platform-view-as";
// Type only: utils/prisma.ts imports this module, so the client itself is loaded lazily below.
import type { AppTransactionClient } from "@/utils/prisma";

// A lexical async scope prevents recursion while resolving the REAL administrator.
// Never use enterWith: it could leak identity between concurrent requests.
export const supportInternal = new AsyncLocalStorage<boolean>();
type SupportSession = NonNullable<Awaited<ReturnType<typeof import("@/utils/platform-view-as").platformViewSession>>>;
// Explicit callback scope only: never cache an identity across requests or after
// the transaction. The validator uses this transaction's connection, not Auth HTTP.
export const supportTransactionScope = new AsyncLocalStorage<{
  session: SupportSession | null;
  validate: () => Promise<void>;
}>();
export async function supportContext(): Promise<SupportSession | null> {
  if (supportInternal.getStore()) return null;
  const transaction = supportTransactionScope.getStore();
  if (transaction) {
    await transaction.validate();
    return transaction.session;
  }
  let jar;
  try { jar = await cookies(); } catch (error) {
    if (error instanceof Error && /outside a request scope/.test(error.message)) return null;
    throw error;
  }
  if (!jar.has(PLATFORM_VIEW_COOKIE)) return null;
  return supportInternal.run(true, async () => {
    const { platformViewSession } = await import("@/utils/platform-view-as");
    const session = await platformViewSession();
    if (!session) throw new Error("Impersonation expired or unavailable. Exit impersonation to continue.");
    return session;
  });
}

/** True when this request carries, or runs inside, a support session. It reads only the
 * cookie or the active transaction scope and makes no Auth call, so it is cheap to ask before
 * choosing a write path. It never grants authority: callers that get true must still go
 * through supportContext(), which validates the session and refuses an expired one. */
export async function supportRequested(): Promise<boolean> {
  if (supportInternal.getStore()) return false;
  const transaction = supportTransactionScope.getStore();
  if (transaction) return transaction.session !== null;
  let jar;
  try { jar = await cookies(); } catch (error) {
    if (error instanceof Error && /outside a request scope/.test(error.message)) return false;
    throw error;
  }
  return jar.has(PLATFORM_VIEW_COOKIE);
}

/** External side effects (e.g. signed Storage capabilities) also require an audit before issuance.
 * Inside a transaction pass its client as `db`: the record then commits or rolls back with the
 * writes it describes and needs no second connection while the transaction holds locks. */
export async function auditSupportAction(action: string, targetId: string, db?: Pick<AppTransactionClient, "auditLog">) {
  const session = await supportContext();
  if (!session) return;
  const client = db ?? (await import("@/utils/prisma")).prisma;
  await supportInternal.run(true, () => client.auditLog.create({ data: {
    actorId: session.actorId, effectiveUserId: session.targetUserId,
    supportSessionId: session.id, action, targetId,
    details: { outcome: "attempt", reason: session.reason },
  } }));
}
