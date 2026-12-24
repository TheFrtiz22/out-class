"use client"
import { useEffect, useState } from "react"
import { minuteClock } from "@/lib/minute-clock"
import { serverClock } from "@/lib/server-clock"

export function useWelcomeClock() {
  // Identical server/first-client render; the time is read only after hydration, by the server's
  // clock as this device can tell it (lib/server-clock.ts), so a countdown is not off by the device's error.
  const [now, setNow] = useState<Date | null>(null)
  useEffect(() => {
    const tick = () => setNow(new Date(serverClock.now()))
    const stopOffset = serverClock.subscribe(tick)
    const stopMinute = minuteClock.subscribe(tick)
    return () => { stopOffset(); stopMinute() }
  }, [])
  return now
}
