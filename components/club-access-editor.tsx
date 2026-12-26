"use client"
import { userMessage } from "@/lib/user-message"
import "@/components/shell/responsive-workspace.css"
import { useState } from "react"
import {
  getClubAccess,
  inviteClubManager as inviteClubManagerAction,
  updateClubAccess as updateClubAccessAction,
  revokeClubInvitation as revokeClubInvitationAction,
} from "@/actions/club-access"
import { useAuth } from "@/contexts/auth-context"
import { canDelegatePermission, clubPermissions, isOwnerDelegatedPermission, permissionTemplates, permissionLabels, hasPermission } from "@/lib/permissions"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { unwrapped } from "@/lib/action-result"
const updateClubAccess = unwrapped(updateClubAccessAction)
const inviteClubManager = unwrapped(inviteClubManagerAction)
const revokeClubInvitation = unwrapped(revokeClubInvitationAction)
export function ClubAccessEditor({
  clubId,
  initial,
  selectedMemberId,
  inviteOnly = false,
  onSaved,
}: {
  selectedMemberId?: string
  inviteOnly?: boolean
  onSaved?: () => Promise<void>
  clubId: string
  initial: {
    members: Awaited<ReturnType<typeof getClubAccess>>["members"]
    invitations: Pick<Awaited<ReturnType<typeof getClubAccess>>["invitations"][number], "id" | "email" | "permissions" | "expiresAt">[]
  }
}) {
  const { user, refreshUser } = useAuth()
  const actor = user?.memberships.find(m => m.clubId === clubId)
  const [data, setData] = useState(initial),
    [email, setEmail] = useState(""),
    [selected, setSelected] = useState<string[]>(initial.members.find(m => m.id === selectedMemberId)?.permissions || []),
    [memberId, setMemberId] = useState(selectedMemberId || ""),
    [owner, setOwner] = useState(initial.members.find(m => m.id === selectedMemberId)?.isOwner || false),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState("")
  const target = data.members.find(m => m.id === memberId)
  const higherAuthority = !!target && !actor?.isOwner && (target.isOwner || target.permissions.some(p => !canDelegatePermission(actor, p)))
  async function run(action: () => Promise<unknown>) {
    let ownerRefreshed = false
    setBusy(true)
    setMessage("")
    try {
      await action()
      if (onSaved) { await onSaved(); ownerRefreshed = true }
      else {
        const updated = await getClubAccess(clubId)
        setData(updated)
        if (memberId) { const member = updated.members.find(m => m.id === memberId); setSelected(member?.permissions || []); setOwner(member?.isOwner || false) }
      }
      setMessage("Access updated.")
    } catch (e) {
      setMessage(userMessage(e, "Could not save."))
    } finally {
      // Refresh self-access even when a successful revocation prevents the subsequent access read.
      if (!ownerRefreshed) try { await refreshUser() } catch { /* The next server action still rechecks access. */ }
      setBusy(false)
    }
  }
  return (
    <div className="space-y-5" data-saving={busy} data-unsaved={target ? JSON.stringify([...selected].sort()) !== JSON.stringify([...target.permissions].sort()) || owner !== target.isOwner : !!email.trim()}>
      <p className="text-sm leading-6 text-muted-foreground">
        These apply only to this club. Owners have every capability, and only owners can make or change owners.
      </p>
      <fieldset disabled={busy || higherAuthority || !hasPermission(actor, "leaders.manage")} className="space-y-4">
        {!selectedMemberId && !inviteOnly && <label className="block">
          Person
          <NativeSelect
            className="mt-2 block w-full"
            value={memberId}
            onChange={(e) => {
              const member = data.members.find((m) => m.id === e.target.value)
              setMemberId(e.target.value)
              setSelected(member?.permissions || [])
              setOwner(member?.isOwner || false)
            }}
          >
            <option value="">Invite another UVA account</option>
            {data.members.map((m) => (
              <option key={m.id} value={m.id}>
                {m.user.email}
                {m.isOwner ? " · Owner" : ""}
              </option>
            ))}
          </NativeSelect>
        </label>}
        {!memberId && (
          <label className="block">
            UVA email
            <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
        )}
        <label className="block">
          Start with a template
          <NativeSelect
            className="mt-2 block min-h-11 w-full max-w-full"
            defaultValue=""
            onChange={(e) => {
              if (e.target.value)
                setSelected([
                  ...permissionTemplates[e.target.value as keyof typeof permissionTemplates].filter(p => canDelegatePermission(actor, p)),
                ])
            }}
          >
            <option value="">Custom capabilities</option>
            {Object.keys(permissionTemplates).map((key) => (
              <option key={key}>{key}</option>
            ))}
          </NativeSelect>
        </label>
        <p className="text-xs leading-5 text-muted-foreground">Anonymous reviewers need only “Review applications”. Seeing names, revealing identities, moving applicants and recording decisions also need “View identified applicants”. “Export club data to CSV” only downloads what the member can already see. “Upload and approve interview schedules” books interviews from a sheet; panels still need an owner’s approval. Imports and exports are owners only: only an owner can give or take them away.</p>
        <div className="grid gap-x-3 sm:grid-cols-2">
          {clubPermissions.map((p) => (
            <label key={p} className="flex min-h-11 items-center gap-3">
              <input
                type="checkbox"
                className="oc-checkbox"
                checked={selected.includes(p)}
                disabled={!canDelegatePermission(actor, p)}
                onChange={(e) =>
                  setSelected(e.target.checked ? [...selected, p] : selected.filter((v) => v !== p))
                }
              />
              <span>{permissionLabels[p]}{isOwnerDelegatedPermission(p) && <span className="text-muted-foreground"> · Owners only</span>}</span>
            </label>
          ))}
        </div>
        {memberId && (
          <label className="flex min-h-11 items-center gap-3">
            <input type="checkbox" className="oc-checkbox" disabled={!actor?.isOwner} checked={owner} onChange={(e) => setOwner(e.target.checked)} />
            Club owner
          </label>
        )}
        <div className="flex flex-wrap gap-2">
        <Button
          onClick={() =>
            void run(async () => {
              if (memberId)
                await updateClubAccess({ clubId, memberId, permissions: selected, isOwner: owner })
              else
                await inviteClubManager({
                  clubId,
                  email,
                  permissions: selected as (typeof clubPermissions)[number][],
                })
            })
          }
        >
          {memberId ? "Save access" : "Create invitation"}
        </Button>
        {memberId && <Button variant="outline" onClick={() => void run(() => updateClubAccess({ clubId, memberId, permissions: [], isOwner: false }))}>Revoke management access</Button>}
        </div>
      </fieldset>
      {higherAuthority && <p className="text-sm text-muted-foreground">Only an owner can change this member’s higher-authority access.</p>}
      <p role="status" className="text-sm empty:hidden">{message}</p>
      {!selectedMemberId && <><h2 className="oc-section-heading">Pending invitations</h2>
      {data.invitations.length ? <p className="text-sm text-muted-foreground">
        OutClass doesn’t email these invitations. Send each person their invitation link yourself.
      </p> : <p className="text-sm text-muted-foreground">No pending invitations.</p>}
      {data.invitations.map((i) => (
        <div key={i.id} className="flex flex-wrap items-center gap-3 border-b py-3">
          <span className="min-w-0 break-all">{i.email}</span>
          <a className="text-sm underline underline-offset-4" href={`/invitations/${i.id}`}>
            Invitation link
          </a>
          <Button
            variant="outline"
            disabled={busy || !hasPermission(actor, "leaders.manage")}
            onClick={() => void run(() => revokeClubInvitation(clubId, i.id))}
          >
            Revoke
          </Button>
        </div>
      ))}</>}
    </div>
  )
}
