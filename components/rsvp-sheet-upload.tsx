"use client"
import { useState } from "react"
import { Upload } from "@/components/icons"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { RsvpSheetImporter } from "@/components/rsvp-sheet-importer"
import { useAuth } from "@/contexts/auth-context"
import { useDemoMode } from "@/contexts/demo-context"
import { clubFeatureOn } from "@/lib/club-features"
import { RSVP_SHEET_IMPORT_PERMISSIONS, hasPermission, type ClubAccess } from "@/lib/permissions"

/** "Upload RSVP list" and its dialog (actions/rsvp-sheet.ts), beside the RSVP export like ClubExportLink:
 * president-granted, behind the club's csvExport switch (read from the signed-in account's own
 * membership), hidden in demo mode, for a published event that hasn't ended. Display only; the server
 * checks each again. */
export function RsvpSheetUpload({ event, membership, onAdded }: { event: { id: string; clubId: string; title: string; status: string; endDate: string }; membership: ClubAccess | null | undefined; onAdded?: () => void }) {
  const demo = useDemoMode(), { user } = useAuth(), [open, setOpen] = useState(false)
  const club = user?.memberships.find(m => m.clubId === event.clubId)?.club
  if (demo.isDemoEnabled || !clubFeatureOn(club, "csvExport") || !RSVP_SHEET_IMPORT_PERMISSIONS.every(permission => hasPermission(membership, permission))
    || event.status !== "PUBLISHED" || +new Date(event.endDate) <= Date.now()) return null
  return <>
    <Button variant="ghost" size="sm" onClick={() => setOpen(true)}><Upload aria-hidden="true" className="size-4" />Upload RSVP list</Button>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent className="max-h-[85dvh] max-w-2xl overflow-y-auto"><DialogTitle>Upload RSVP list</DialogTitle><DialogDescription>{event.title}</DialogDescription>
      <RsvpSheetImporter clubId={event.clubId} eventId={event.id} onAdded={onAdded} /></DialogContent></Dialog>
  </>
}
