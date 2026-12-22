"use client"
// Presenter mode (Demo only). A slim guide that walks the presenter through the pitch: what to say,
// where to go, and what to click. Press G to show or hide it. "Presenter window" opens the guide on a
// second screen and drives this window over a BroadcastChannel, so the projector shows only the product.
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { useRouter } from "next/navigation"
import { useDemoMode } from "@/contexts/demo-context"
import { loadDemoStore } from "@/lib/demo/loader"
import { Button } from "@/components/ui/button"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { ArrowLeft, ArrowRight, CheckCircle2, Monitor, RotateCcw, TriangleAlert, X } from "@/components/icons"
import { PRESENTER_TRACKS, presenterHref, presenterPreflight, trackSteps, type PresenterStep, type PresenterTrack } from "@/lib/demo/presenter-script"
import "./presenter-guide.css"

const STORE_KEY = "outclass.demo.presenter.v1"
const CHANNEL = "outclass-demo-presenter"
type TrackId = PresenterTrack["id"]
/** `used`: once the guide has been opened, its launcher stays out of sight (G brings the guide back). */
type Saved = { open: boolean; used: boolean; track: TrackId; step: number }
type Message = { type: "go" | "sync"; track: TrackId; step: number } | { type: "hello" }
const initial: Saved = { open: false, used: false, track: "walkthrough", step: 0 }

const clampStep = (track: TrackId, step: number) => Math.max(0, Math.min(trackSteps(track).length - 1, Number.isInteger(step) ? step : 0))
const isTrack = (value: unknown): value is TrackId => PRESENTER_TRACKS.some(t => t.id === value)
function readSaved(): Saved {
  try {
    const value = JSON.parse(sessionStorage.getItem(STORE_KEY) || "null")
    if (value && isTrack(value.track)) return { open: !!value.open, used: !!value.used, track: value.track, step: clampStep(value.track, value.step) }
  } catch { /* Storage can be unavailable; the guide starts closed. */ }
  return initial
}
function writeSaved(value: Saved) {
  try { sessionStorage.setItem(STORE_KEY, JSON.stringify(value)) } catch { /* Best effort only. */ }
}
const typing = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
const dialogOpen = () => !!document.querySelector("[role=dialog], [role=alertdialog]")
const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches

/** Outline the control the presenter should click next, by its visible text or label. */
function highlight(text: string) {
  const wanted = text.toLowerCase()
  const match = [...document.querySelectorAll<HTMLElement>("button, a, input, [role=tab]")].find(el => {
    if (el.closest(".oc-presenter")) return false
    const label = (el.getAttribute("aria-label") || (el as HTMLInputElement).placeholder || el.textContent || "").trim().toLowerCase()
    return label.includes(wanted) && el.offsetParent !== null
  })
  if (!match) return null
  match.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" })
  match.classList.add("oc-presenter-highlight")
  return window.setTimeout(() => match.classList.remove("oc-presenter-highlight"), 4500)
}

export function PresenterGuide() {
  const demo = useDemoMode()
  const router = useRouter()
  const [saved, setSaved] = useState<Saved>(initial)
  const [remote, setRemote] = useState(false)
  const [today, setToday] = useState("")
  const channel = useRef<BroadcastChannel | null>(null)
  const timers = useRef<number[]>([])
  const launcher = useRef<HTMLButtonElement>(null), back = useRef<HTMLButtonElement>(null)
  const steps = useMemo(() => trackSteps(saved.track), [saved.track])
  const index = clampStep(saved.track, saved.step), step = steps[index]

  const update = useCallback((change: (value: Saved) => Saved) => setSaved(value => { const next = change(value); writeSaved(next); return next }), [])

  useEffect(() => {
    const isRemote = new URLSearchParams(window.location.search).get("presenter") === "1"
    setRemote(isRemote)
    const stored = readSaved()
    setSaved(isRemote ? { ...stored, open: true, used: true } : stored)
    void loadDemoStore().then(m => setToday(m.demoToday())).catch(() => {})
    const pending = timers.current
    return () => { pending.forEach(clearTimeout); pending.length = 0 }
  }, [])

  // The demo context changes on every store write (each simulated ballot), so the channel and
  // the key listener read the latest values through a ref and are created once.
  const latest = useRef({ demo, router, saved, remote, steps, index })
  latest.current = { demo, router, saved, remote, steps, index }

  const go = useCallback((target: PresenterStep) => {
    const { demo: d, router: r } = latest.current, clubId = d.state?.clubs[0]?.id
    if (!clubId) return
    d.viewAs(target.view, clubId)
    r.push(presenterHref(target, clubId))
    if (target.highlight) {
      let tries = 0
      const look = () => {
        const done = highlight(target.highlight!)
        if (done !== null) timers.current.push(done)
        else if (++tries < 12) timers.current.push(window.setTimeout(look, 250))
      }
      timers.current.push(window.setTimeout(look, 400))
    }
  }, [])

  const post = (message: Message) => channel.current?.postMessage(message)

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return
    const bc = new BroadcastChannel(CHANNEL)
    channel.current = bc
    bc.onmessage = (event: MessageEvent<Message>) => {
      const data = event.data, { remote: isRemote, saved: current } = latest.current
      // A presenter window that just opened asks where the presentation is.
      if (data?.type === "hello") { if (!isRemote) bc.postMessage({ type: "sync", track: current.track, step: current.step } satisfies Message); return }
      if (!data || !isTrack(data.track)) return
      const stepIndex = clampStep(data.track, data.step)
      // The main window keeps its guide open or hidden as the presenter left it: the projector stays clean.
      update(value => ({ ...value, track: data.track, step: stepIndex }))
      if (data.type === "go" && !isRemote) go(trackSteps(data.track)[stepIndex])
    }
    if (remote) bc.postMessage({ type: "hello" } satisfies Message)
    return () => { bc.close(); channel.current = null }
  }, [go, update, remote])

  const move = useCallback((delta: number) => {
    const { saved: current, steps: list, index: at, remote: isRemote } = latest.current
    const next = Math.max(0, Math.min(list.length - 1, at + delta))
    if (next === at) return
    update(value => ({ ...value, step: next }))
    channel.current?.postMessage({ type: "go", track: current.track, step: next } satisfies Message)
    if (!isRemote) go(list[next])
  }, [go, update])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || typing(event.target) || dialogOpen()) return
      const { saved: current, remote: isRemote } = latest.current
      if ((event.key === "g" || event.key === "G") && !isRemote) { event.preventDefault(); update(value => ({ ...value, open: !value.open, used: true })) }
      else if (current.open && event.key === "]") { event.preventDefault(); move(1) }
      else if (current.open && event.key === "[") { event.preventDefault(); move(-1) }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [move, update])

  // Focus never drops to the page: closing with the X moves it to the launcher. Closing with G
  // leaves focus where it was, so the launcher stays out of the projected picture.
  const returnFocus = useRef(false)
  useEffect(() => {
    if (!saved.open && returnFocus.current) launcher.current?.focus({ preventScroll: true })
    returnFocus.current = false
  }, [saved.open])
  useEffect(() => {
    if (saved.open && index === steps.length - 1 && (document.activeElement === document.body || document.activeElement?.closest(".oc-presenter-foot"))) back.current?.focus()
  }, [index, saved.open, steps.length])

  const checks = useMemo(() => demo.state && today ? presenterPreflight(demo.state, today) : [], [demo.state, today])
  const failing = checks.filter(c => !c.ok)

  if (!demo.isDemoEnabled || !demo.state || !step) return null
  // Closed: a quiet link in the demo note (it never floats over page controls). Open: a panel on the page edge.
  if (!saved.open) return (
    <Button ref={launcher} type="button" variant="link" size="sm" className="oc-presenter-launch"
      onClick={() => update(value => ({ ...value, open: true, used: true }))} aria-keyshortcuts="G">
      Presenter guide (G)
    </Button>
  )
  return createPortal(
    <aside className="oc-presenter" data-remote={remote || undefined} aria-label="Presenter guide">
      <header className="oc-presenter-head">
        <SegmentedControl label="Presentation length" size="compact" value={saved.track}
          options={PRESENTER_TRACKS.map(track => ({ value: track.id, label: track.name }))}
          onChange={track => { update(value => ({ ...value, track, step: 0 })); post({ type: "sync", track, step: 0 }) }} />
        {!remote && <Button type="button" size="icon-sm" variant="ghost" aria-label="Hide presenter guide (G)" onClick={() => { returnFocus.current = true; update(value => ({ ...value, open: false, used: true })) }}><X size={16} aria-hidden="true" /></Button>}
      </header>

      {index === 0 && checks.length > 0 && (
        <section className="oc-presenter-preflight" aria-label="Ready to present">
          <p className="oc-presenter-kicker">{failing.length ? "Before you start" : "Ready to present"}</p>
          <ul>{checks.map(check => (
            <li key={check.id} data-ok={check.ok}>
              {check.ok ? <CheckCircle2 size={16} aria-hidden="true" /> : <TriangleAlert size={16} aria-hidden="true" />}
              <span><strong>{check.label}</strong> {check.detail}</span>
            </li>
          ))}</ul>
          {/* Each window keeps its own copy of the demo; only the main window resets the one on screen. */}
          {failing.length > 0 && !remote && <Button type="button" size="sm" variant="glass-primary" onClick={() => demo.resetDemo()}><RotateCcw size={16} aria-hidden="true" />Reset demo for today</Button>}
          {failing.length > 0 && remote && <p className="oc-presenter-keys">Reset the demo from the main window.</p>}
        </section>
      )}

      <section className="oc-presenter-step" aria-live="polite">
        <p className="oc-presenter-kicker">{step.chapter} · {index + 1} of {steps.length}</p>
        <h2>{step.title}</h2>
        <p className="oc-presenter-say">{step.say}</p>
        {step.doThis && <p className="oc-presenter-do">{step.doThis}</p>}
      </section>

      <ol className="oc-presenter-dots" aria-label="Steps">
        {steps.map((s, i) => (
          <li key={s.id}><button type="button" className="oc-presenter-dot" data-current={i === index || undefined} data-done={i < index || undefined}
            aria-label={`${i + 1}. ${s.title}`} aria-current={i === index ? "step" : undefined}
            onClick={() => { update(value => ({ ...value, step: i })); post({ type: "sync", track: saved.track, step: i }) }} /></li>
        ))}
      </ol>

      <footer className="oc-presenter-foot">
        <Button ref={back} type="button" size="sm" variant="ghost" disabled={index === 0} onClick={() => move(-1)} aria-keyshortcuts="[">
          <ArrowLeft size={16} aria-hidden="true" />Back
        </Button>
        <Button type="button" size="sm" variant="glass" onClick={() => { post({ type: "go", track: saved.track, step: index }); if (!remote) go(step) }}>Go to this screen</Button>
        <Button type="button" size="sm" variant="glass-primary" disabled={index === steps.length - 1} onClick={() => move(1)} aria-keyshortcuts="]">
          Next<ArrowRight size={16} aria-hidden="true" />
        </Button>
      </footer>
      {!remote && (
        <Button type="button" size="sm" variant="ghost" className="oc-presenter-window"
          onClick={() => window.open(`/preview?workspace=student&view=student-dashboard&presenter=1`, "outclass-presenter", "popup,width=460,height=760")}>
          <Monitor size={16} aria-hidden="true" />Presenter window
        </Button>
      )}
      <p className="oc-presenter-keys">{remote ? "[ and ] move between steps" : "G shows or hides this guide · [ and ] move between steps"}</p>
    </aside>,
    document.body,
  )
}
