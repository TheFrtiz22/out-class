"use client"
import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from "react"
import { useAuth } from "@/contexts/auth-context"
import { useDemoMode } from "@/contexts/demo-context"
import { inFlightWorkspaceReads } from "@/lib/in-flight-workspace-reads"
import { getAssignedInterviewRooms } from "@/lib/workspace-api"

type Reads = ReturnType<typeof inFlightWorkspaceReads>
const Context = createContext<{ schedule: Reads; list: Reads } | null>(null)
const changes = ["outclass:panels-changed", "outclass:interview-rounds-changed", "outclass:demo-change"]
function useInvalidation(reads: Reads) {
  useEffect(() => {
    const invalidate = () => reads.invalidate()
    // Fence pre-command snapshots before child refresh listeners dispatch.
    changes.forEach(name => window.addEventListener(name, invalidate, true))
    return () => { reads.invalidate(); changes.forEach(name => window.removeEventListener(name, invalidate, true)) }
  }, [reads])
}
export function InterviewReadScope({ clubId, children }: { clubId: string; children: ReactNode }) {
  const { user, isImpersonating, readAuthority } = useAuth(), demo = useDemoMode()
  // The whole identity snapshot includes membership/capabilities, interview grants,
  // suspension and privacy versions. Support entry/exit refreshes that snapshot.
  // Auth token changes rotate the opaque epoch. This owner never outlives the UI.
  const reads = useMemo(inFlightWorkspaceReads, [user, isImpersonating, readAuthority, clubId, demo.isDemoEnabled])
  // My interviews compares the account by content (as components/selected-club-workspace.tsx does): a re-sent
  // identical user must not blank the list and read it again. Schedule keeps object identity, because it reloads
  // when an approval refreshes the user. The time zone is left out: the list's reads return instants, and a first
  // visit saves the device's zone in the background, which replaces the user twice.
  const account = useMemo(() => user ? JSON.stringify({ ...user, timezone: undefined }) : null, [user])
  const list = useMemo(inFlightWorkspaceReads, [account, isImpersonating, readAuthority, clubId, demo.isDemoEnabled])
  useInvalidation(reads)
  useInvalidation(list)
  const value = useMemo(() => ({ schedule: reads, list }), [reads, list])
  return <Context.Provider value={value}>{children}</Context.Provider>
}
export function useAssignedInterviewRooms(clubId: string, view: "schedule" | "list" = "schedule") {
  const reads = useContext(Context)?.[view]
  return useCallback(() => reads ? reads.read(`assigned:${clubId}`, () => getAssignedInterviewRooms(clubId)) : getAssignedInterviewRooms(clubId), [reads, clubId])
}
