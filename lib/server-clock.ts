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

/**
 * A clock that a device time correction (NTP, a manual change) does not move. The offset is kept
 * against it, so a phone whose clock is corrected mid-session keeps the server's time. Where a device
 * pauses it in sleep it runs behind, which leaves applications looking open, for the server to decide.
 */
const steadyNow = () => typeof performance !== "undefined" && typeof performance.now === "function" && Number.isFinite(performance.timeOrigin) ? performance.timeOrigin + performance.now() : Date.now()

/** `deviceNow` is the device's wall clock; `steadyClock` the clock the offset is kept against (the wall clock when only `deviceNow` is given). */
export function createServerClock(deviceNow?: () => number, steadyClock?: () => number) {
  const wall = deviceNow ?? (() => Date.now())
  const steady = steadyClock ?? deviceNow ?? steadyNow
  let offset: number | null = null
  const listeners = new Set<Listener>()
  const now = () => offset === null ? wall() : steady() + offset
  return {
    /** Records a server time (ms) the page has just received, seen at `seenAt` on the device clock. Returns whether the clock moved. */
    observe(serverTime: number | Date | string | null | undefined, seenAt = wall()) {
      const at = serverTime instanceof Date ? +serverTime : typeof serverTime === "string" ? Date.parse(serverTime) : serverTime
      if (typeof at !== "number" || !Number.isFinite(at) || !Number.isFinite(seenAt)) return false
      const next = at - (steady() - (wall() - seenAt))
      if (offset !== null && next <= offset) return false
      offset = next
      // After the current render: a reading taken while a view renders (hydration) must not update others mid-render.
      queueMicrotask(() => { for (const listener of [...listeners]) listener() })
      return true
    },
    /** Whether any server time has been seen. */
    known: () => offset !== null,
    /** Server time now, in ms; the device clock while unknown. */
    now,
    /** Server time minus the device clock, or 0 while unknown. */
    offset: () => offset === null ? 0 : now() - wall(),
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
