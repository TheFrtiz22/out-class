"use client"

import { useCallback, useContext, useEffect, useState } from "react"
import { saveTimezone } from "@/actions/timezone"
import { useOptionalAuth } from "@/contexts/auth-context"
import { DemoContext } from "@/contexts/demo-mode"
import { detectTimeZone, isTimeZone, resolveTimeZone } from "@/lib/time-format"

/** The device's zone, known only after mount so server and first client render agree. */
export function useDeviceTimeZone() {
  const [device, setDevice] = useState<string | null>(null)
  useEffect(() => { setDevice(detectTimeZone()) }, [])
  return device
}

/**
 * The account's time zone setting, read from the signed-in user the app already holds
 * (contexts/auth-context.tsx, User.timezone). Demo Mode and support sessions never write it.
 */
export function useTimeZoneSetting() {
  // Both contexts are read directly: public pages can render without either provider.
  const auth = useOptionalAuth(), demo = !!useContext(DemoContext)?.isDemoEnabled, device = useDeviceTimeZone()
  const user = auth?.user ?? null
  const saved = !demo && isTimeZone(user?.timezone) ? user.timezone : null
  const canChange = !!user && !demo && !auth?.isImpersonating
  const mutateUser = auth?.mutateUser
  /** Save the person's own choice. Resolves to an error message, or null on success. */
  const change = useCallback(async (zone: string) => {
    const result = await saveTimezone(zone)
    if ("error" in result) return result.error
    if (user && mutateUser) mutateUser({ ...user, timezone: result.timezone })
    return null
  }, [user, mutateUser])
  /** After the first detection is recorded: reflect it without another save. */
  const adopt = useCallback((zone: string) => { if (user && mutateUser) mutateUser({ ...user, timezone: zone }) }, [user, mutateUser])
  return { timeZone: resolveTimeZone(saved ?? device), saved, device, canChange, change, adopt }
}

/** The zone times are shown in for lib/time-format.ts: the saved one, else the device's, else the default. */
export function useTimeZone() {
  return useTimeZoneSetting().timeZone
}
