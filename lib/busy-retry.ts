import { UserFacingError } from "@/lib/action-result"
import { connectionProblem } from "@/lib/autosave-store"

/**
 * Quiet client-side retry for a save the server reported as busy (a surge: every pooled database
 * connection taken, a lock or statement timeout, Auth briefly unreachable). The server fails fast
 * with a returned busy code (actions/applications.ts), so each retry is cheap; the browser waits
 * with exponential backoff and full jitter so thousands of students do not retry in step.
 *
 * Only safe operations use it: an application save or submit is idempotent in effect (a repeated
 * submit is refused as "already submitted" and writes nothing). Refusals a person must act on
 * (validation, closed, another tab) are never retried. Mirrored for the load test in
 * scripts/loadtest/lib.mjs (BUSY_RETRY_POLICY); tests/busy-retry.test.cjs keeps the two equal.
 */
export const BUSY_RETRY_POLICY = {
  /** First backoff ceiling; it doubles each retry. */
  baseDelayMs: 1_500,
  /** Largest backoff ceiling. */
  maxDelayMs: 20_000,
  /** Smallest wait, so a jittered zero never resends at once. */
  minDelayMs: 250,
  /** No retry starts after this long since the first attempt (or after an explicit shared `deadline`).
   * A request already in flight is not cut off: a Server Action cannot be cancelled, and its result
   * is the truth. Its own length is bounded on the server (pool wait 5 s, statement and transaction
   * timeouts, the 60 s function limit), unlike the load test's fixed 30 s per-attempt timeout. */
  budgetMs: 150_000,
  /** Attempts in all when the action threw rather than returned a busy code (see busyRetryClass "server"). */
  maxServerErrorAttempts: 4,
} as const
export type BusyRetryPolicy = typeof BUSY_RETRY_POLICY

/** Returned refusal codes that mean "busy, nothing was saved, try again": lib/write-contention.ts and utils/auth.ts. */
export const BUSY_CODES: readonly string[] = ["WRITE_TIMEOUT", "WRITE_CONFLICT", "AUTH_UNAVAILABLE"]

/** busy: a returned busy code. network: the request never reached OutClass. server: the action threw
 * (Next masks it to a plain Error with a digest) or the platform answered 5xx/timeout. final: anything else.
 *
 * "server" cannot tell load from a fault: the browser sees every thrown server error the same way, so
 * it also covers server bugs and refusals still thrown as plain Errors (an input that fails the schema,
 * two-step sign-in pending, an expired support session, maintenance mode). That is why it is capped at
 * maxServerErrorAttempts (about 10 s of waiting at most) and then the error is shown unchanged. */
export type BusyRetryClass = "busy" | "network" | "server" | "final"

export function busyRetryClass(error: unknown, online?: boolean): BusyRetryClass {
  if (!error || typeof error !== "object") return "final"
  // A returned refusal (lib/action-result.ts UserFacingError): only the busy codes retry.
  if ((error as { userFacing?: unknown }).userFacing === true) {
    const code = (error as { code?: unknown }).code
    return typeof code === "string" && BUSY_CODES.includes(code) ? "busy" : "final"
  }
  if (connectionProblem(error, online) !== null) return "network"
  // Next 15 rejects a Server Action with a plain Error: the server's thrown error (message masked,
  // `digest` set) or "An unexpected response was received from the server." for a 5xx/timeout page.
  // Typed errors (TypeError, ZodError, OfflineError…) are bugs or handled elsewhere: never retried.
  if (error instanceof Error && (error.constructor === Error || typeof (error as { digest?: unknown }).digest === "string")) return "server"
  return "final"
}

/** Full-jitter backoff before retry `retry` (1 = the first retry): uniform in [min, min(max, base·2^(retry−1))]. */
export function busyRetryDelay(retry: number, random: () => number = Math.random, policy: BusyRetryPolicy = BUSY_RETRY_POLICY) {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, retry - 1))
  return Math.max(policy.minDelayMs, Math.floor(random() * ceiling))
}

/** Sent before every attempt is refused because the signed-in account changed or signed out (another
 * tab), so one person's answers are never sent under another's session. Shown to the person as is. */
export const SIGN_IN_CHANGED = "SIGN_IN_CHANGED"
export const SIGN_IN_CHANGED_MESSAGE = "Your sign-in changed, so this wasn’t sent. Your responses are still here. Reload to continue."
export class SignInChangedError extends UserFacingError {
  constructor() { super(SIGN_IN_CHANGED_MESSAGE, SIGN_IN_CHANGED); this.name = "SignInChangedError" }
}

/** The page went away (navigation or unmount) while a save was waiting to retry. Callers ignore it. */
export class BusyRetryAbortedError extends Error {
  constructor(cause?: unknown) { super("The retry stopped because the page closed.", { cause }); this.name = "BusyRetryAbortedError" }
}
export const isBusyRetryAborted = (error: unknown) => error instanceof BusyRetryAbortedError

function abortableSleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new BusyRetryAbortedError())
    const done = () => { signal?.removeEventListener("abort", stop); resolve() }
    const timer = setTimeout(done, ms)
    const stop = () => { clearTimeout(timer); reject(new BusyRetryAbortedError()) }
    signal?.addEventListener("abort", stop, { once: true })
  })
}

export type BusyRetryOptions<T> = {
  /** Abort to stop retrying (unmount, navigation): a pending wait ends at once and no further attempt
   * starts (BusyRetryAbortedError). The first attempt always runs and a successful result is always
   * returned, so a save made while a page closes (autosave's last flush) still happens. */
  signal?: AbortSignal
  /** Called before each wait, so the page can show a calm "still working" state. */
  onRetry?: (info: { retry: number; delayMs: number; kind: Exclude<BusyRetryClass, "final"> }) => void
  /** On a retry only (an earlier attempt's outcome is unknown): a failure that proves the earlier
   * attempt committed, such as "already submitted", can be turned into success here. */
  recover?: (error: unknown) => { value: T } | null | undefined
  /** Checked before every attempt, the first included: false stops with SignInChangedError and sends
   * nothing (the account changed or signed out since the save began). */
  canSend?: () => boolean
  /** Absolute time (ms, same clock as `now`) after which no retry starts. Lets a submit and the autosave
   * flush before it share one budget. Defaults to the first attempt's start plus policy.budgetMs. */
  deadline?: number
  policy?: BusyRetryPolicy
  now?: () => number
  random?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  online?: () => boolean | undefined
}

/** Runs `attempt` until it succeeds, fails for a reason that is not busy, or the budget runs out;
 * then the last error is thrown unchanged, so the caller's normal message handling applies. */
export async function retryWhileBusy<T>(attempt: (number: number) => Promise<T>, options: BusyRetryOptions<T> = {}): Promise<T> {
  const { signal, onRetry, recover, canSend, policy = BUSY_RETRY_POLICY, now = Date.now, random = Math.random, sleep = abortableSleep, online = () => undefined } = options
  const deadline = options.deadline ?? now() + policy.budgetMs
  let serverErrors = 0
  for (let number = 1; ; number++) {
    if (canSend && !canSend()) throw new SignInChangedError()
    try {
      return await attempt(number)
    } catch (error) {
      if (isBusyRetryAborted(error)) throw error
      if (number > 1) {
        const recovered = recover?.(error)
        if (recovered) return recovered.value
      }
      const kind = busyRetryClass(error, online())
      if (kind === "final") throw error
      if (kind === "server" && ++serverErrors >= policy.maxServerErrorAttempts) throw error
      const delayMs = busyRetryDelay(number, random, policy)
      if (now() + delayMs > deadline) throw error
      if (signal?.aborted) throw new BusyRetryAbortedError(error)
      onRetry?.({ retry: number, delayMs, kind })
      await sleep(delayMs, signal)
      if (signal?.aborted) throw new BusyRetryAbortedError(error)
      // The wait can end long after it was due (a device that slept through it), so the deadline is
      // checked again before the next attempt starts.
      if (now() > deadline) throw error
    }
  }
}
