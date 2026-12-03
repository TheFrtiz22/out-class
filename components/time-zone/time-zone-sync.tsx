"use client"

import { useEffect, useRef } from "react"
import { toast } from "sonner"
import { recordDetectedTimezone } from "@/actions/timezone"
import { useTimeZoneSetting } from "@/contexts/time-zone"
import { sameWallClock, timeZonePromptKey, zoneGenericName } from "@/lib/time-zone-prompt"

/**
 * Mounted once in the signed-in shell; renders nothing. On the first signed-in visit with no zone
 * saved (sign-up, or a later sign-in) it records the device's zone. When the device later differs
 * from the saved zone it asks once, in a small dismissible prompt, and changes nothing unless the
 * person agrees.
 */
export function TimeZoneSync() {
  const { saved, device, canChange, change, adopt } = useTimeZoneSetting()
  const recorded = useRef(false), asked = useRef("")

  // Sign-up, or sign-in with nothing saved: keep the device's zone. Never overwrites a saved one.
  useEffect(() => {
    if (!canChange || saved || !device || recorded.current) return
    recorded.current = true
    void recordDetectedTimezone(device).then(result => { if (!("error" in result) && result.timezone) adopt(result.timezone) }).catch(() => { recorded.current = false })
  }, [canChange, saved, device, adopt])

  // The device moved (or the saved zone is from another device): ask, never change silently.
  useEffect(() => {
    if (!canChange || !saved || !device || saved === device || sameWallClock(saved, device)) return
    const key = timeZonePromptKey(saved, device)
    if (asked.current === key) return
    try { if (window.localStorage.getItem(key)) return } catch { /* storage unavailable: ask once per page load */ }
    asked.current = key
    const dismiss = () => { try { window.localStorage.setItem(key, "1") } catch { /* nothing to remember it in */ } }
    toast(`Your device is set to ${zoneGenericName(device)}. Update your timezone?`, {
      id: "time-zone-prompt",
      duration: Infinity,
      closeButton: true,
      action: { label: "Update", onClick: () => { void change(device).then(error => { if (error) toast.error(error); else toast.success(`Times now show in ${zoneGenericName(device)}.`) }) } },
      cancel: { label: "Not now", onClick: dismiss },
      onDismiss: dismiss,
    })
  }, [canChange, saved, device, change])

  return null
}
