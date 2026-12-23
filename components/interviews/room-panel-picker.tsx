"use client"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { Plus } from "@/components/icons"

export type RoomPanelMember = { id: string; name: string; participate: boolean }
const note = (member: RoomPanelMember) => member.participate ? "" : " (review permissions required)"
/** Search matches the person's name only, never their id. */
const byName = (_value: string, search: string, keywords?: string[]) => (keywords ?? []).join(" ").toLowerCase().includes(search.trim().toLowerCase()) ? 1 : 0

/**
 * One room's proposed interviewers: the people on its panel as checkboxes, and "Add someone" with search
 * for everyone else. It only edits the draft; saving and approving stay with Interviewer access.
 */
export function RoomPanelPicker({ roomName, members, saved, former: inactive, chosen, disabled = false, onChange }: {
  roomName: string; members: RoomPanelMember[]
  /** The room's saved panel; these people stay listed while unticked, until the change is saved. */
  saved: string[]
  /** People on the saved panel who are no longer active; listed so an owner can take them off. */
  former: { id: string; name: string }[]
  chosen: string[]; disabled?: boolean; onChange: (next: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  // People added here stay listed if unticked again, so the checkbox (and keyboard focus) does not vanish.
  const [added, setAdded] = useState<string[]>([])
  const former = inactive.map(member => ({ ...member, name: `${member.name} (no longer active)`, participate: true }))
  const listed = [...members.filter(m => saved.includes(m.id) || chosen.includes(m.id) || added.includes(m.id)), ...former]
  const others = members.filter(m => !listed.includes(m))
  return <div className="space-y-2">
    {listed.length ? <ul aria-label={`Interviewers for ${roomName}`} className="flex flex-wrap gap-x-4">{listed.map(member => <li key={member.id} className="min-w-0"><label className="flex min-h-11 items-center gap-2 break-words">
      <input type="checkbox" disabled={disabled} checked={chosen.includes(member.id)} onChange={e => onChange(e.target.checked ? [...chosen, member.id] : chosen.filter(id => id !== member.id))} />{member.name}{note(member)}
    </label></li>)}</ul> : <p className="text-sm text-muted-foreground">No interviewers yet.</p>}
    {!disabled && others.length > 0 && <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild><Button type="button" variant="outline" aria-label={`Add someone to ${roomName}`}><Plus aria-hidden="true" size={16} />Add someone</Button></PopoverTrigger>
      <PopoverContent align="start" collisionPadding={8} aria-label={`Add someone to ${roomName}`} className="w-[min(20rem,calc(100vw-2rem))] p-0">
        <Command filter={byName}>
          <CommandInput placeholder="Search by name" aria-label={`Search members to add to ${roomName}`} />
          <CommandList className="max-h-[min(18rem,calc(var(--radix-popover-content-available-height)-3rem))]">
            <CommandEmpty>No member matches.</CommandEmpty>
            {others.map(member => <CommandItem key={member.id} value={member.id} keywords={[member.name]} className="min-h-11" onSelect={() => { setAdded(ids => [...ids, member.id]); onChange([...chosen, member.id]); setOpen(false) }}>
              <span className="min-w-0 flex-1 break-words">{member.name}{note(member) && <span className="text-muted-foreground">{note(member)}</span>}</span>
            </CommandItem>)}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>}
  </div>
}
