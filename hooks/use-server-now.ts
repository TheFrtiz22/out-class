"use client"

import { useEffect, useState, useSyncExternalStore } from "react"
import { minuteClock } from "@/lib/minute-clock"
import { serverClock } from "@/lib/server-clock"

// The offset from this device's clock to the server's lives in `serverClock`: a server-rendered view's
// render time is one reading, taken when it hydrates (lib/server-clock.ts keeps the closest reading).
const subscribeNever = () => () => {}

/**
 * A minute clock for deadline and event state. While a server-rendered view hydrates, the first render
 * uses `serverNow`, the server's render time, so the markup matches the server's HTML even when the
 * device clock is off. Later renders and later mounts (e.g. returning to the profile from another view)
 * use the server clock (`serverClock`: the device clock plus the closest offset seen), never the stale
 * render time. Before any server time has been seen it is the device clock; callers that close
 * something on a deadline check `serverClock.known()` (lib/server-clock.ts deadlinePassed).
 *
 * Every caller shares the one minute clock in `@/lib/minute-clock` (no per-view timers). `enabled`
 * false (e.g. a closed panel) stops the minute re-renders; turning it on reads the time at once.
 */
export function useServerAnchoredNow(serverNow?: number, enabled = true) {
  const hydrating = useSyncExternalStore(subscribeNever, () => false, () => true)
  const [now, setNow] = useState(() => {
    if (serverNow === undefined || !hydrating) return serverClock.now()
    if (typeof window !== "undefined") serverClock.observe(serverNow)
    return serverNow
  })
  // Also a reading once mounted: if hydration is discarded (React then renders the page on the client) the
  // first reading above never happens. Seen later than it was sent, it never puts the server ahead, and a
  // stale replay (router cache) reads as further behind than the closest reading, so it is ignored.
  useEffect(() => { if (serverNow !== undefined) serverClock.observe(serverNow) }, [serverNow])
  useEffect(() => {
    if (!enabled) return
    const tick = () => setNow(serverClock.now())
    const stopOffset = serverClock.subscribe(tick)
    const stopMinute = minuteClock.subscribe(tick)
    return () => { stopOffset(); stopMinute() }
  }, [enabled])
  return now
}
