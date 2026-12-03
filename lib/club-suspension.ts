import { ActionError } from "@/lib/action-result";
import type { AppTransactionClient } from "@/utils/prisma";
export const CLUB_SUSPENDED_MESSAGE = "This club is suspended. Club operations are unavailable until an administrator restores it.";
/** Additional club-state gate; never substitutes for membership/capability authorization. */
export async function assertClubOperational(tx: Pick<AppTransactionClient, "$queryRaw">, clubId: string) {
  await tx.$queryRaw`SELECT id FROM "Club" WHERE id=${clubId} FOR SHARE`;
  await assertClubNotSuspended(tx, clubId);
}
/** The suspension check alone, without the lock: only for a read made before a write that re-checks
 * suspension under the club lock itself (public.outclass_save_application). */
export async function assertClubNotSuspended(db: Pick<AppTransactionClient, "$queryRaw">, clubId: string) {
  const suspended = await db.$queryRaw<{ id: string }[]>`SELECT id FROM "Club" WHERE id=${clubId} AND "suspendedAt" IS NOT NULL`;
  if (suspended.length) throw new ActionError(CLUB_SUSPENDED_MESSAGE, "CLUB_SUSPENDED");
}
/** Serialize an operation with Admin suspension/restoration before checking current state. */
export async function lockOperationalClub(tx: Pick<AppTransactionClient, "$queryRaw">, clubId: string) {
  await tx.$queryRaw`SELECT id FROM "Club" WHERE id=${clubId} FOR UPDATE`;
  await assertClubOperational(tx, clubId);
}
