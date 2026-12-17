/**
 * The server's clock as this device can best tell it. Deadlines are decided by the server, so the
 * browser shows open or closed by the server's time, never by a device clock that may be minutes off.
 *
 * Each reading pairs a server time with the device clock when the page saw it. The page always sees a
 * server time some moments after the server read it (render, network, hydration), so every reading
 * makes the server look slightly earlier than it is, never later. The largest offset is therefore the
 * closest, and any error leaves an application looking open a moment longer, for the server to decide.
 *
 * Until a reading arrives the offset is unknown: callers then do not close anything on the device's
 * own clock (`known()` is false) and leave the decision to the server.
 */
type Listener = () => void

export function createServerClock(deviceNow: () => number = () => Date.now()) {
  let offset: number | null = null
  const listeners = new Set<Listener>()
  return {
    /** Records a server time (ms) the page has just received. Returns whether the offset changed. */
    observe(serverTime: number | Date | string | null | undefined, seenAt = deviceNow()) {
      const at = serverTime instanceof Date ? +serverTime : typeof serverTime === "string" ? Date.parse(serverTime) : serverTime
      if (typeof at !== "number" || !Number.isFinite(at) || !Number.isFinite(seenAt)) return false
      const next = at - seenAt
      if (offset !== null && next <= offset) return false
      offset = next
      // After the current render: a reading taken while a view renders (hydration) must not update others mid-render.
      queueMicrotask(() => { for (const listener of [...listeners]) listener() })
      return true
    },
    /** Whether any server time has been seen. */
    known: () => offset !== null,
    /** Server time now, in ms; the device clock while unknown. */
    now: () => deviceNow() + (offset ?? 0),
    /** Offset from the device clock to the server's, or 0 while unknown. */
    offset: () => offset ?? 0,
    subscribe(listener: Listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    /** Tests only. */
    reset() { offset = null },
  }
}

/** The page's one server clock. */
export const serverClock = createServerClock()

/**
 * Whether an application deadline has passed by the server's clock. False while the server's time is
 * unknown: the device clock alone never closes an application; the server decides on submit.
 */
export function deadlinePassed(deadline: Date | string | null | undefined, now = serverClock.now(), known = serverClock.known()) {
  if (!deadline || !known) return false
  const at = +new Date(deadline)
  return Number.isFinite(at) && at <= now
}
