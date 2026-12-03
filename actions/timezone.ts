"use server"

import { cookies } from "next/headers"
import { revalidatePath } from "next/cache"
import { PLATFORM_VIEW_COOKIE } from "@/lib/platform-view-as"
import { DEMO_COOKIE } from "@/lib/demo/access"
import { isTimeZone } from "@/lib/time-format"
import { requireAuth } from "@/utils/auth"
import { prisma } from "@/utils/prisma"

type Result = { timezone: string | null } | { error: string }

/** Only the account holder sets their zone: never a support (view-as) session, never Demo Mode. */
async function accountHolder() {
  const jar = await cookies()
  if (jar.has(PLATFORM_VIEW_COOKIE)) return { user: null, error: "Only the account holder can change their time zone. Exit impersonation first." }
  if (jar.get(DEMO_COOKIE)?.value === "1") return { user: null, error: "Exit Demo Mode to change your time zone." }
  const { user, impersonation } = await requireAuth()
  if (impersonation) return { user: null, error: "Only the account holder can change their time zone. Exit impersonation first." }
  return { user, error: null }
}

/**
 * First signed-in visit (sign-up, or a later sign-in while none is saved): record the device's
 * zone. Writes only while the column is NULL, so it can never replace a zone the person chose.
 * Returns the zone now saved.
 */
export async function recordDetectedTimezone(input: unknown): Promise<Result> {
  if (!isTimeZone(input)) return { error: "Choose a valid time zone." }
  const holder = await accountHolder()
  if (!holder.user) return { error: holder.error }
  const { count } = await prisma.user.updateMany({ where: { id: holder.user.id, timezone: null }, data: { timezone: input } })
  if (count) { revalidatePath("/", "layout"); return { timezone: input } }
  const saved = await prisma.user.findUnique({ where: { id: holder.user.id }, select: { timezone: true } })
  return { timezone: saved?.timezone ?? null }
}

/** The person's own choice, from Settings or from accepting the "your device is set to…" prompt. */
export async function saveTimezone(input: unknown): Promise<Result> {
  if (!isTimeZone(input)) return { error: "Choose a valid time zone." }
  const holder = await accountHolder()
  if (!holder.user) return { error: holder.error }
  await prisma.user.update({ where: { id: holder.user.id }, data: { timezone: input } })
  revalidatePath("/", "layout")
  return { timezone: input }
}
