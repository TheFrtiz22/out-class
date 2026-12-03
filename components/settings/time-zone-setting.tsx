"use client"

import { useEffect, useMemo, useState } from "react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { CheckIcon, ChevronDown } from "@/components/icons"
import { useTimeZoneSetting } from "@/contexts/time-zone"
import { detectTimeZone, formatTime } from "@/lib/time-format"
import { TIMEZONE_OPTIONS, timeZoneLabel } from "@/lib/timezone-options"

/** Settings → Account: the zone every time in OutClass is shown in, and that emails to this account use. */
export function TimeZoneSetting() {
  const { timeZone, saved, canChange, change } = useTimeZoneSetting()
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [message, setMessage] = useState(""), [error, setError] = useState("")
  const [device, setDevice] = useState<string | null>(null), [now, setNow] = useState<Date | null>(null)
  useEffect(() => { setDevice(detectTimeZone()); setNow(new Date()) }, [])
  // A zone saved from a device whose runtime knows it, but which the list does not, still shows as chosen.
  const options = useMemo(() => TIMEZONE_OPTIONS.some(option => option.value === timeZone) ? TIMEZONE_OPTIONS : [{ value: timeZone, label: timeZone, city: "", search: timeZone }, ...TIMEZONE_OPTIONS], [timeZone])
  const current = options.find(option => option.value === timeZone)

  async function choose(zone: string) {
    setOpen(false); setMessage(""); setError("")
    if (zone === saved) return
    setBusy(true)
    try {
      const failure = await change(zone)
      if (failure) setError(failure); else setMessage(`Times now show in ${timeZoneLabel(zone)}.`)
    } catch { setError("Could not save your time zone. Try again.") }
    finally { setBusy(false) }
  }

  return <section className="space-y-3 py-5">
    <h2 className="oc-section-heading" id="time-zone-heading">Time zone</h2>
    <p className="text-sm leading-6 text-muted-foreground">Interview, event, meeting and deadline times are shown in this time zone, here and in emails.</p>
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" role="combobox" aria-expanded={open} aria-controls="time-zone-list" aria-haspopup="listbox" aria-labelledby="time-zone-heading time-zone-value" disabled={busy || !canChange} className="w-full max-w-md justify-between font-normal">
          <span id="time-zone-value" className="truncate">{current ? `${current.label}${current.city ? ` · ${current.city}` : ""}` : timeZone}</span>
          <ChevronDown aria-hidden="true" className="size-4 shrink-0 opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[min(28rem,calc(100vw-2rem))] p-0">
        <Command>
          <CommandInput placeholder="Search by city, name or offset" aria-label="Search time zones" />
          <CommandList id="time-zone-list">
            <CommandEmpty>No time zone matches.</CommandEmpty>
            {options.map(option => <CommandItem key={option.value} value={option.value} keywords={[option.search]} onSelect={() => void choose(option.value)}>
              <span className="min-w-0 flex-1 truncate">{option.label}{option.city && <span className="text-muted-foreground"> · {option.city}</span>}</span>
              {option.value === timeZone && <CheckIcon aria-hidden="true" className="size-4 shrink-0" />}
            </CommandItem>)}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
    {now && <p className="text-sm text-muted-foreground">It is now {formatTime(now, timeZone)}.</p>}
    {canChange && device && device !== timeZone && <p className="text-sm text-muted-foreground">This device is set to {timeZoneLabel(device)}. <Button variant="link" className="h-auto p-0" disabled={busy} onClick={() => void choose(device)}>Use it</Button></p>}
    {!canChange && <p className="text-sm text-muted-foreground">Your time zone can’t be changed in Demo Mode or an administrator support session.</p>}
    {message && <p role="status" className="text-sm">{message}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </section>
}
