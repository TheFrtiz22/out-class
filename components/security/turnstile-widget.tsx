"use client"

import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { TURNSTILE_SITE_KEY, type TurnstileAction } from "@/lib/turnstile"

type TurnstileApi = {
  render: (container: HTMLElement, options: Record<string, unknown>) => string
  reset: (widgetId: string) => void
  remove: (widgetId: string) => void
}
declare global { interface Window { turnstile?: TurnstileApi } }

const SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
let loading: Promise<TurnstileApi> | null = null

/** Interaction that arms a deferred widget. `input` and `change` cover browser autofill, which fills fields without focus. */
export const TURNSTILE_ARM_EVENTS = ["focusin", "pointerdown", "keydown", "input", "change"] as const
/** Without interaction, a deferred widget still loads once the page is idle, no later than about this long after mount. */
export const TURNSTILE_IDLE_FALLBACK_MS = 3000
type IdleScheduler = {
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (handle: never) => void
  requestIdleCallback?: (fn: () => void, options?: { timeout: number }) => unknown
  cancelIdleCallback?: (handle: never) => void
}
/** Calls `arm` once: on the first interaction inside `scope` (events bubble to it), or after the idle fallback. Returns cleanup. */
export function armOnInteraction(scope: EventTarget, arm: () => void, idle: IdleScheduler) {
  let done = false, timer: unknown, idleHandle: unknown
  const cleanup = () => {
    for (const name of TURNSTILE_ARM_EVENTS) scope.removeEventListener(name, fire)
    if (timer !== undefined) idle.clearTimeout(timer as never)
    if (idleHandle !== undefined) idle.cancelIdleCallback?.(idleHandle as never)
  }
  function fire() { if (done) return; done = true; cleanup(); arm() }
  for (const name of TURNSTILE_ARM_EVENTS) scope.addEventListener(name, fire, { passive: true })
  timer = idle.setTimeout(() => {
    timer = undefined
    if (idle.requestIdleCallback) idleHandle = idle.requestIdleCallback(fire, { timeout: 1000 })
    else fire()
  }, TURNSTILE_IDLE_FALLBACK_MS)
  return () => { done = true; cleanup() }
}

export function loadTurnstile() {
  if (window.turnstile) return Promise.resolve(window.turnstile)
  loading ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script")
    script.src = SCRIPT_URL
    script.async = true
    const fail = () => { loading = null; script.remove(); reject(new Error("Turnstile unavailable")) }
    script.onload = () => window.turnstile ? resolve(window.turnstile) : fail()
    script.onerror = fail
    document.head.appendChild(script)
  })
  return loading
}

/**
 * Invisible unless Cloudflare needs the visitor to interact. Tokens are single
 * use: change `resetKey` after every submission so the next one gets a fresh token.
 * If the check cannot load (blocked script, network), it says so and offers a retry.
 * `deferUntilInteraction` waits for the first focus, pointer, key press or input (autofill
 * included) inside the enclosing form before loading Cloudflare's script, or for the page
 * to go idle after about 3 s, so a public page paints without it; the form still refuses
 * to submit until a token arrives.
 */
export function TurnstileWidget({ action, onToken, resetKey = 0, className, deferUntilInteraction = false }: {
  action: TurnstileAction; onToken: (token: string | null) => void; resetKey?: number; className?: string; deferUntilInteraction?: boolean
}) {
  const container = useRef<HTMLDivElement>(null), widget = useRef<string | null>(null)
  const callback = useRef(onToken)
  const [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0)
  const [armed, setArmed] = useState(!deferUntilInteraction)
  useLayoutEffect(() => { callback.current = onToken })

  useEffect(() => {
    if (armed || !TURNSTILE_SITE_KEY || !container.current) return
    // The form the widget belongs to (or, outside a form, its own parent) is where interaction starts.
    const scope = container.current.closest("form") ?? container.current.parentElement
    if (!scope) { setArmed(true); return }
    return armOnInteraction(scope, () => setArmed(true), window as unknown as IdleScheduler)
  }, [armed])

  useEffect(() => {
    if (!TURNSTILE_SITE_KEY || !container.current) return
    if (!armed) return
    let cancelled = false
    loadTurnstile().then(api => {
      if (cancelled || !container.current) return
      widget.current = api.render(container.current, {
        sitekey: TURNSTILE_SITE_KEY, action, appearance: "interaction-only", size: "flexible", theme: "auto",
        // Tokens reach forms only through `callback`; no hidden input is added to the host form.
        "response-field": false,
        callback: (token: string) => { setFailed(false); callback.current(token) },
        "expired-callback": () => callback.current(null),
        "error-callback": () => { callback.current(null); setFailed(true) },
      })
    }).catch(() => { if (!cancelled) { callback.current(null); setFailed(true) } })
    return () => {
      cancelled = true
      // A token from an unmounted widget may already be spent; never reuse it.
      callback.current(null)
      if (widget.current) window.turnstile?.remove(widget.current)
      widget.current = null
    }
  }, [action, attempt, armed])

  useEffect(() => {
    if (!resetKey || !widget.current) return
    callback.current(null)
    window.turnstile?.reset(widget.current)
  }, [resetKey])

  if (!TURNSTILE_SITE_KEY) return null
  return <div className={className}>
    <div ref={container} />
    {failed && <p role="alert" className="text-sm text-destructive">
      The security check couldn’t load. Check your connection or allow challenges.cloudflare.com, then{" "}
      <Button type="button" variant="link" className="h-auto p-0 text-sm underline underline-offset-4" onClick={() => { setFailed(false); setAttempt(value => value + 1) }}>try again</Button>.
    </p>}
  </div>
}
