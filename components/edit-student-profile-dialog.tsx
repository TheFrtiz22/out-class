"use client"
import { UserFacingError } from "@/lib/action-result"
import { userMessage } from "@/lib/user-message"
import { graduationYearOptions } from "@/lib/graduation-years"
import { useAutosave } from "@/hooks/use-autosave"
import { AutosaveStatus } from "@/components/ui/autosave-status"

import { useEffect, useRef, useState, type ReactNode, type FormEvent } from "react"
import { profilePhotoSource } from "@/lib/profile-photo"
import { ProfilePhotoCrop } from "@/components/profile-photo-crop"
import { Camera, Plus, Trash2, Upload } from "@/components/icons"
import { getStudentProfile, updateStudentProfileSection } from "@/lib/workspace-api"
import { uploadProfileFile } from "@/lib/workspace-api"
import { useAuth } from "@/contexts/auth-context"
import { useDemoMode } from "@/contexts/demo-context"
import { profileSectionSnapshot, hasExperienceContent, gpaSchema, genderValues, pronounValues, type FullStudentProfile, type ProfileSection } from "@/lib/student-profile"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { scholarPrograms, scholarLabels, toggleScholar } from "@/lib/scholar-status";
import { SegmentedControl } from "@/components/ui/segmented-control"
import { NativeSelect } from "@/components/ui/native-select"
import { REQUEST_UPLOAD_MAX_BYTES, REQUEST_UPLOAD_MAX_LABEL } from "@/lib/upload-limits"

const titles = {
  identity: "Name & photo",
  education: "Education",
  experience: "Experience",
  links: "Links & resumé",
  contact: "Phone",
}
export function EditStudentProfileDialog({
  trigger,
  profile,
  section: initialSection = "identity",
  onSaved,
  sections,
  extra,
  onOpenChange,
}: {
  trigger?: ReactNode
  profile?: FullStudentProfile
  section?: ProfileSection
  onSaved?: (profile: FullStudentProfile) => void
  /** One "Edit profile" entry point: the dialog switches between these sections (saving first). */
  sections?: ProfileSection[]
  /** Extra tools shown in the dialog, e.g. "Import from resumé". A function receives `sync`, which loads a profile saved elsewhere into the open editor. */
  extra?: ReactNode | ((sync: (profile: FullStudentProfile) => void) => ReactNode)
  /** Told when the editor opens and closes, so a parent can keep its trigger on screen while it's open. */
  onOpenChange?: (open: boolean) => void
}) {
  const [section, setSection] = useState<ProfileSection>(initialSection)
  const { user } = useAuth(), demo = useDemoMode()
  const expected = useRef("")
  const photoInput = useRef<HTMLInputElement>(null), resumeInput = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<FullStudentProfile | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [originalPhoto, setOriginalPhoto] = useState<string | null>(null)
  const [originalGpa, setOriginalGpa] = useState<number | null>(null)
  const [storedGradYear, setStoredGradYear] = useState<number | null>(null)
  const scholarship = draft?.scholarStatus as { selections: string[]; other: string } | null | undefined
  const [scholarYes, setScholarYes] = useState(false)
  const [photoSource, setPhotoSource] = useState<string | null>(null)
  useEffect(() => () => { if (photoSource?.startsWith("blob:")) URL.revokeObjectURL(photoSource) }, [photoSource])
  async function begin(value: boolean) {
    if (busy) return
    if (!value) { try { await autosave.flush(); setOpen(false); onOpenChange?.(false) } catch { return }; return }
    setOpen(value)
    onOpenChange?.(true)
    if (value) setSection(initialSection)
    setPhotoSource(null)
    setError("")
    if (!value) return
    setDraft(profile || null)
    // The dialog always reopens on `initialSection`; snapshot that section, not the one shown last time.
    if (profile) expected.current = profileSectionSnapshot(profile, initialSection)
    setOriginalGpa(profile?.gpa ?? null)
    setStoredGradYear(profile?.gradYear ?? null)
    setOriginalPhoto(profile?.headshotUrl ?? null)
    setScholarYes(!!(profile?.scholarStatus as { selections?: string[] } | null)?.selections?.some(v => v !== "NOT_APPLICABLE"))
    if (!profile && user) {
      try {
        const loaded = (await getStudentProfile()).profile
        setDraft(loaded)
        if (loaded) expected.current = profileSectionSnapshot(loaded, initialSection)
        setOriginalGpa(loaded?.gpa ?? null)
        setStoredGradYear(loaded?.gradYear ?? null)
        setOriginalPhoto(loaded?.headshotUrl ?? null)
        setScholarYes(!!(loaded?.scholarStatus as { selections?: string[] } | null)?.selections?.some(v => v !== "NOT_APPLICABLE"))
        if (!loaded) setError("Complete student onboarding before editing your profile.")
      } catch {
        setError("We couldn’t load your profile. Close this window and try again.")
      }
    }
  }
  async function persist(snapshot: FullStudentProfile) {
    if (section === "education" && scholarYes && !snapshot.scholarStatus) throw new UserFacingError("Choose at least one scholar program.")
      const payload =
        section === "identity"
          ? { section, firstName: snapshot.firstName, lastName: snapshot.lastName, ...(snapshot.headshotUrl !== originalPhoto ? { headshotUrl: snapshot.headshotUrl } : {}) }
          : section === "education"
            ? {
                section,
                highSchool: snapshot.highSchool, gender: snapshot.gender, pronouns: snapshot.pronouns, transferStudent: snapshot.transferStudent,
                major: snapshot.major,
                gradYear: snapshot.gradYear,
                scholarStatus: snapshot.scholarStatus ?? null,
                ...(snapshot.gpa !== originalGpa ? { gpa: snapshot.gpa } : {}),
                satScore: snapshot.satScore,
                actScore: snapshot.actScore, actEnglish: snapshot.actEnglish, actMath: snapshot.actMath, actReading: snapshot.actReading, actScience: snapshot.actScience,
              }
            : section === "experience"
              // An entry the student has just added and not typed into yet is not sent; it would only fail the save.
              ? { section, experiences: snapshot.experiences.filter(hasExperienceContent) }
              : section === "contact"
                ? { section, phone: snapshot.phone ?? "" }
                : { section, linkedinUrl: snapshot.linkedinUrl, resumeUrl: snapshot.resumeUrl }
      const result = await updateStudentProfileSection(payload, expected.current)
      if ("error" in result) throw new UserFacingError(result.error || "Unable to save.")
      expected.current = profileSectionSnapshot(result.profile, section)
      onSaved?.(result.profile)
  }
  const autosave = useAutosave({
    identity: `${user?.id}:profile:${section}`, owner: demo.isDemoEnabled ? null : user?.id,
    value: draft, restore: setDraft, enabled: open && !!draft,
    save: async snapshot => { if (snapshot) await persist(snapshot) },
  })
  async function save(event: FormEvent) {
    event.preventDefault()
    try { await autosave.flush(); setOpen(false); onOpenChange?.(false) } catch { /* Retry remains beside the editor. */ }
  }
  async function upload(file?: File, kind: "resume" | "headshot" = "resume") {
    if (!file || !draft) return
    // Checked here: a file over the limit would be refused by the host before the server could say why.
    if (kind === "resume" && file.size > REQUEST_UPLOAD_MAX_BYTES) { setError(`Choose a PDF up to ${REQUEST_UPLOAD_MAX_LABEL}.`); return }
    setBusy(true); setError("")
    try {
      const payload = new FormData(); payload.set("file", file); payload.set("kind", kind)
      const { reference } = await uploadProfileFile(payload)
      setDraft(current => current ? { ...current, [kind === "resume" ? "resumeUrl" : "headshotUrl"]: reference } : current)
    } catch (e) { setError(userMessage(e, "Upload failed. Your saved profile has not changed.")); if (kind === "headshot") throw e }
    finally { setBusy(false) }
  }
  function field(
    key: "firstName" | "lastName" | "highSchool" | "major" | "linkedinUrl" | "resumeUrl",
    label: string,
    required = false,
  ) {
    return (
      <div className="space-y-2">
        <Label htmlFor={`profile-${key}`}>{label}</Label>
        <Input
          id={`profile-${key}`}
          required={required}
          type="text"
          inputMode={key.endsWith("Url") ? "url" : undefined}
          value={draft?.[key] || ""}
          onChange={(event) =>
            setDraft((current) => (current ? { ...current, [key]: event.target.value } : current))
          }
        />
      </div>
    )
  }
  return (
    <Dialog open={open} onOpenChange={begin}>
      <DialogTrigger asChild>
        {trigger || (
          <Button variant="outline" size="sm">
            Edit {titles[section].toLowerCase()}
          </Button>
        )}
      </DialogTrigger>
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-xl"
        // Switching sections keeps one height, so the window doesn't jump as content changes.
        style={{ width: "min(36rem, calc(100vw - 2rem))", ...(sections ? { height: "min(46rem, calc(100dvh - 2rem))", alignContent: "start" } : {}), maxHeight: "calc(100dvh - 2rem)", minHeight: 0, overflowY: "auto" }}
        showCloseButton={!busy}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault()
        }}
        onInteractOutside={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>{sections ? "Edit profile" : titles[section]}</DialogTitle>
          <DialogDescription>{sections ? "Choose a section. Changes save as you go." : "Changes save as you go."}</DialogDescription>
        </DialogHeader>
        {/* The wrapper lets the dialog grid row grow when the sections wrap onto two rows on phones. */}
        {sections && <div className="oc-profile-section-picker"><SegmentedControl label="Profile section" size="compact" value={section} onChange={async next => {
          if (next === section || busy) return
          try { await autosave.flush() } catch { return }
          if (draft) expected.current = profileSectionSnapshot(draft, next as ProfileSection)
          setSection(next as ProfileSection)
        }} options={sections.map(id => ({ value: id, label: titles[id] }))} /></div>}
        {typeof extra === "function" ? extra(synced => { setDraft(synced); expected.current = profileSectionSnapshot(synced, section); setOriginalGpa(synced.gpa ?? null); setOriginalPhoto(synced.headshotUrl ?? null) }) : extra}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {!user ? (
          <p className="text-sm text-muted-foreground">Sign in to edit your saved profile.</p>
        ) : !draft ? (
          <p role="status">
            {error ? "Close this window to return to your profile." : "Loading profile…"}
          </p>
        ) : (
          <form data-autosave-editor="true" data-unsaved={autosave.dirty} data-saving={autosave.saving} onBlur={autosave.onBlur} onSubmit={save} className="space-y-6">
            <AutosaveStatus save={autosave} />
            <fieldset disabled={busy || autosave.recovery != null} className="min-w-0 space-y-5">
              {section === "identity" && (
                <>
                  {field("firstName", "First name", true)}
                  {field("lastName", "Last name", true)}
                  <div className="space-y-2">
                    <Label htmlFor="profile-headshot">Profile photo (JPEG, PNG or WebP, up to 5 MB)</Label>
                    {/* The browser's own file control reads "Choose File · No file chosen"; an OutClass button opens it instead.
                        The input keeps its label for assistive tech and tests but takes no tab stop of its own. */}
                    <input
                      ref={photoInput}
                      id="profile-headshot"
                      type="file"
                      className="sr-only"
                      tabIndex={-1}
                      accept="image/jpeg,image/png,image/webp"
                      onChange={event => {
                        const file = event.target.files?.[0]
                        if (file) { if (file.size > 5 * 1024 * 1024 || !["image/jpeg", "image/png", "image/webp"].includes(file.type)) setError("Choose a JPEG, PNG or WebP image up to 5 MB."); else { setError(""); setPhotoSource(URL.createObjectURL(file)) } }
                        event.target.value = ""
                      }}
                    />
                    {photoSource && <ProfilePhotoCrop source={photoSource} onCancel={() => setPhotoSource(null)} onSave={async file => { await upload(file, "headshot"); setPhotoSource(null) }} />}
                    <div className="flex flex-wrap items-center gap-2">
                      <Button type="button" variant="outline" data-file-picker="photo" onClick={() => photoInput.current?.click()}><Camera className="size-4" aria-hidden="true" />{draft.headshotUrl ? "Replace photo" : "Choose photo"}</Button>
                      {draft.headshotUrl && <Button type="button" variant="outline" onClick={() => setPhotoSource(profilePhotoSource(draft.headshotUrl) ?? null)}>Re-edit photo</Button>}
                      {draft.headshotUrl && <Button type="button" variant="ghost" onClick={() => { setPhotoSource(null); setDraft({ ...draft, headshotUrl: null }) }}>Remove photo</Button>}
                    </div>
                    <p className="text-xs text-muted-foreground">Your photo saves with your other changes.</p>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Your computing ID is managed by your university account.
                  </p>
                </>
              )}
              {section === "education" && (
                <>
                  {field("major", "Major / intended major", true)}
                  <div className="space-y-2">
                    <Label htmlFor="profile-year">Graduation year</Label>
                    {/* Current range plus the year on file, which an existing profile may keep. */}
                    <NativeSelect
                      id="profile-year"
                      className="w-full"
                      required
                      value={String(draft.gradYear)}
                      onChange={(event) =>
                        setDraft({ ...draft, gradYear: Number(event.target.value) })
                      }
                    >
                      {graduationYearOptions(new Date(), storedGradYear).map((year) => <option key={year} value={year}>{year}</option>)}
                    </NativeSelect>
                  </div>
                  {field("highSchool", "High school (optional)")}
                  <div className="grid gap-4 sm:grid-cols-2">{([["gender", "Gender", genderValues], ["pronouns", "Pronouns", pronounValues]] as const).map(([key, label, values]) => <div className="space-y-2" key={key}><Label htmlFor={`profile-${key}`}>{label}</Label><NativeSelect id={`profile-${key}`} className="w-full" value={draft[key] ?? ""} onChange={e => setDraft({ ...draft, [key]: e.target.value || null })}><option value="">Not provided</option>{values.map(v => <option key={v}>{v}</option>)}</NativeSelect></div>)}</div>
                  <p className="text-xs text-muted-foreground">Clubs see your gender only when they turn it on for a round. Pronouns and high school stay on your profile.</p>
                  <label className="flex min-h-11 items-center gap-3 text-sm"><input type="checkbox" checked={draft.transferStudent} onChange={e => setDraft({ ...draft, transferStudent: e.target.checked })} />Transfer student</label>
                  <fieldset className="space-y-3"><legend className="text-sm font-medium">Are you a scholar?</legend>
                    <NativeSelect aria-label="Are you a scholar?"  value={scholarYes ? "yes" : draft.scholarStatus ? "no" : ""} onChange={e => { setScholarYes(e.target.value === "yes"); setDraft({ ...draft, scholarStatus: e.target.value === "no" ? { selections: ["NOT_APPLICABLE"], other: "" } : null }) }}><option value="">Not provided</option><option value="yes">Yes</option><option value="no">No</option></NativeSelect>
                    {scholarYes && <div className="grid gap-3 sm:grid-cols-2">{([...scholarPrograms, "OTHER"] as const).map(selection => <label key={selection} className="flex min-h-11 items-center gap-3 text-sm"><input type="checkbox" checked={!!(draft.scholarStatus as { selections?: string[] } | null)?.selections?.includes(selection)} onChange={e => setDraft({ ...draft, scholarStatus: toggleScholar(draft.scholarStatus, selection, e.target.checked) })} />{scholarLabels[selection]}</label>)}</div>}
                    {scholarYes && scholarship?.selections.includes("OTHER") && <label className="block space-y-2 text-sm">Scholarship name<Input aria-label="Other scholarship name" maxLength={200} value={scholarship.other || ""} onChange={e => setDraft({ ...draft, scholarStatus: { ...scholarship!, other: e.target.value } })} /></label>}
                    <p className="text-xs text-muted-foreground">Clubs you apply to may see this.</p>
                  </fieldset>
                  <div className="grid grid-cols-2 gap-4">
                    {(
                      [
                        ["gpa", "GPA out of 4.0 (optional): college, or high school until you have one", 0, 4, ".001"],
                        ["satScore", "SAT (optional)", 400, 1600, "1"],
                        ["actScore", "ACT composite (optional)", 1, 36, "1"],
                        ["actEnglish", "ACT English (optional)", 1, 36, "1"],
                        ["actMath", "ACT Math (optional)", 1, 36, "1"],
                        ["actReading", "ACT Reading (optional)", 1, 36, "1"],
                        ["actScience", "ACT Science (optional)", 1, 36, "1"],
                      ] as const
                    ).map(([key, label, min, max, step]) => (
                      <div key={key} className="space-y-2">
                        <Label htmlFor={`profile-${key}`}>{label}</Label>
                        <Input
                          id={`profile-${key}`}
                          type="number"
                          {...(key === "gpa" && draft.gpa === originalGpa && draft.gpa != null && !gpaSchema.safeParse(draft.gpa).success ? { step: "any" } : { min, max, step })}
                          value={draft[key] ?? ""}
                          onChange={(event) =>
                            setDraft({
                              ...draft,
                              [key]: event.target.value === "" ? null : Number(event.target.value),
                            })
                          }
                        />
                      </div>
                    ))}
                  </div>
                </>
              )}
              {section === "experience" && (
                <>
                  <p className="text-sm text-muted-foreground">
                    Include internships, research, projects, or leadership. Add your most recent
                    work first; dates are displayed as you enter them.
                  </p>
                  {draft.experiences.map((experience, index) => (
                    <fieldset key={index} className="space-y-3 border-b border-border pb-5">
                      <legend className="mb-3 text-sm font-medium">Experience {index + 1}</legend>
                      {(
                        [
                          ["title", "Role or project"],
                          ["subtitle", "Organization / context"],
                          ["period", "Dates"],
                        ] as const
                      ).map(([key, label]) => (
                        <div key={key} className="space-y-2">
                          <Label htmlFor={`experience-${index}-${key}`}>{label}</Label>
                          <Input
                            id={`experience-${index}-${key}`}
                            required={key !== "period"}
                            value={experience[key]}
                            onChange={(event) =>
                              setDraft({
                                ...draft,
                                experiences: draft.experiences.map((item, i) =>
                                  i === index ? { ...item, [key]: event.target.value } : item,
                                ),
                              })
                            }
                          />
                        </div>
                      ))}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          setDraft({
                            ...draft,
                            experiences: draft.experiences.filter((_, i) => i !== index),
                          })
                        }
                      >
                        <Trash2 className="size-4" />
                        Remove experience {index + 1}
                      </Button>
                    </fieldset>
                  ))}
                  <Button
                    type="button"
                    variant="outline"
                    disabled={draft.experiences.length >= 50}
                    onClick={() =>
                      setDraft({
                        ...draft,
                        experiences: [
                          ...draft.experiences,
                          {
                            id: `new-${draft.experiences.length}`,
                            studentProfileId: draft.id,
                            title: "",
                            subtitle: "",
                            period: "",
                          },
                        ],
                      })
                    }
                  >
                    <Plus className="size-4" />
                    Add experience
                  </Button>
                </>
              )}
              {section === "contact" && (
                <div className="space-y-2">
                  <Label htmlFor="profile-phone">Phone number</Label>
                  <Input
                    id="profile-phone"
                    required
                    type="tel"
                    inputMode="tel"
                    autoComplete="tel"
                    placeholder="(434) 555-0123"
                    aria-describedby="profile-phone-note"
                    value={draft.phone || ""}
                    onChange={(event) => setDraft((current) => (current ? { ...current, phone: event.target.value } : current))}
                  />
                  <p id="profile-phone-note" className="text-xs text-muted-foreground">Required to apply. Clubs call applicants they accept; only a club that accepts you sees it.</p>
                </div>
              )}
              {section === "links" && (
                <>
                  {field("linkedinUrl", "LinkedIn URL")}
                  {field("resumeUrl", "Resumé URL")}
                  <div className="space-y-2">
                    <Label htmlFor="profile-upload">Or upload a resumé (PDF, up to {REQUEST_UPLOAD_MAX_LABEL})</Label>
                    <input
                      ref={resumeInput}
                      id="profile-upload"
                      type="file"
                      className="sr-only"
                      tabIndex={-1}
                      accept="application/pdf"
                      onChange={(event) => {
                        void upload(event.target.files?.[0])
                        event.target.value = ""
                      }}
                    />
                    <Button type="button" variant="outline" data-file-picker="resume" onClick={() => resumeInput.current?.click()}><Upload className="size-4" aria-hidden="true" />Upload resumé</Button>
                  </div>
                  <p className="text-sm text-muted-foreground">
                    Uploads save as you go. Clear the resumé URL to remove the attachment.
                  </p>
                </>
              )}
            </fieldset>
            <div className="flex justify-end gap-2 border-t border-border pt-4">
              <Button type="button" variant="ghost" disabled={busy} onClick={() => void begin(false)}>
                Close
              </Button>
              <Button type="submit" disabled={busy || !!photoSource}>
                {busy ? "Working…" : "Done"}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
