import { ActionError } from "@/lib/action-result"
import { scholarStatusSchema } from "@/lib/scholar-status"
import { actShape } from "@/lib/test-scores"
import { graduationYearSchemaFor } from "@/lib/graduation-years"
import { z } from "zod"
import { phoneSchema } from "@/lib/phone"
import type { Experience, StudentProfile } from "@prisma/client"

export const genderValues = ["Male", "Female", "Other", "Prefer not to say"] as const
export const pronounValues = ["He/Him", "She/Her", "They/Them", "Other"] as const
/** Existing importer supports three decimal places; preserve that precision on the 4.0 scale. */
export const gpaSchema = z.number().finite().min(0).max(4).refine(v => Math.abs(v * 1000 - Math.round(v * 1000)) < 1e-8, "Use at most three decimal places for GPA (out of 4.0).")
/** Historical incompatible values are retained in storage, never represented as verified 4.0 GPA. */
export function supportedGpa(value: unknown): number | null {
  const parsed = gpaSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
export const profileEducationFields = {
  highSchool: z.string().trim().max(200).nullable().optional(),
  gender: z.enum(genderValues).nullable().optional(),
  pronouns: z.enum(pronounValues).nullable().optional(),
  transferStudent: z.boolean().optional(),
}
export type FullStudentProfile = StudentProfile & { experiences: Experience[] }
/** Shared normalization for profile imports; internal storage keys never become URLs. */
export function normalizeWebUrl(value: string): string {
  const text = value.trim()
  if (!text || text.startsWith("/") || /^https?:\/\/\//i.test(text) || /[\s\\\x00-\x1f]/.test(text)) throw new Error("Enter a valid web URL")
  const explicit = /^[a-z][a-z0-9+.-]*:/i.test(text)
  if (explicit && !/^https?:\/\//i.test(text)) throw new Error("Use an http or https URL")
  const url = new URL(explicit ? text : `https://${text}`)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i.test(url.hostname)) throw new Error("Enter a valid web URL")
  return url.href
}
export const webUrlSchema = z.string().transform((value, ctx) => {
  try { return normalizeWebUrl(value) } catch { ctx.addIssue({ code: 'custom', message: 'Enter a valid web URL' }); return z.NEVER }
})
export const headshotUrlSchema = z.string().trim().refine(value => !!value && storagePathSchema.safeParse(value).success, "Use an uploaded OutClass profile photo")
export const linkedinUrlSchema = webUrlSchema.refine(value => { try { return /(^|\.)linkedin\.com$/i.test(new URL(value).hostname) } catch { return false } }, "Use a LinkedIn URL")
// Validates file bytes for uploads and for files already in Storage (interview pins, recruiter reads).
// Its size ceiling is the stored-file limit; the smaller one-request upload limit (lib/upload-limits.ts)
// is enforced at each upload entry point, so earlier uploads up to this size stay readable.
export function validateProfileFile(bytes: Uint8Array, type: string, kind: 'resume' | 'headshot' | 'flyer') {
  if (!bytes.length) throw new ActionError("Choose a file")
  if (bytes.length > (kind === 'headshot' ? 5 : 10) * 1024 * 1024) throw new ActionError(kind === 'resume' ? "Choose a PDF up to 10 MB" : kind === 'flyer' ? "Choose an image up to 10 MB" : "Choose an image up to 5 MB")
  const starts = (signature: number[]) => signature.every((v, i) => bytes[i] === v)
  if (kind === 'resume') {
    if (!['application/pdf', 'application/octet-stream', ''].includes(type) || !starts([37,80,68,70,45])) throw new ActionError("Choose a valid PDF")
    return 'application/pdf'
  }
  const detected = starts([137,80,78,71,13,10,26,10]) ? 'image/png' : starts([255,216,255]) ? 'image/jpeg' : starts([82,73,70,70]) && [87,69,66,80].every((v,i) => bytes[i+8] === v) ? 'image/webp' : null
  if (!detected || (type && type !== detected)) throw new ActionError("Choose a JPEG, PNG or WebP image")
  return detected
}
export const storagePathSchema = z.string().trim().refine((val) => {
  if (!val) return true; // allow empty strings when chained with .or(literal(""))
  // Reject URLs and absolute paths
  if (val.includes('://') || val.startsWith('/') || val.startsWith('data:') || val.startsWith('javascript:')) return false;
  // Reject path traversal
  if (val.includes('..') || /[\\%?#\x00-\x1f\x7f]/.test(val)) return false;
  
  const parts = val.split('/');
  if (parts.length !== 2) return false; // Expected format: uuid/filename
  
  // First part must be a valid UUID
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!uuidRegex.test(parts[0])) return false;
  
  // Second part must not be empty
  if (parts[1].length === 0) return false;
  
  return true;
}, "Invalid storage path");

export const resumeReferenceSchema = z.string().trim().transform((value, ctx) => {
  if (!value || storagePathSchema.safeParse(value).success) return value
  try { return normalizeWebUrl(value) } catch { ctx.addIssue({ code: 'custom', message: 'Enter a valid resumé URL or upload a PDF' }); return z.NEVER }
})
export function isPrivateResume(value: string) { return !!value && storagePathSchema.safeParse(value).success }

/** `storedGradYear` lets an edit keep the year already on file (see lib/graduation-years.ts). */
export const profileSectionSchemaFor = (storedGradYear?: number | null) => z.discriminatedUnion("section", [
  z.object({
    section: z.literal("identity"),
    firstName: z.string().trim().min(1, "Add your first name.").max(100),
    lastName: z.string().trim().min(1, "Add your last name.").max(100),
    headshotUrl: headshotUrlSchema.nullable().or(z.literal("")).optional(),
  }),
  z.object({
    section: z.literal("education"),
    ...profileEducationFields,
    scholarStatus: scholarStatusSchema.optional(),
    ...actShape,
    major: z.string().trim().min(1, "Add your major.").max(200),
    gradYear: graduationYearSchemaFor(storedGradYear),
    gpa: gpaSchema.nullable().optional(),
    satScore: z.number().int().min(400).max(1600).nullable(),
  }),
  z.object({
    section: z.literal("experience"),
    experiences: z
      .array(
        z.object({
          title: z.string().trim().min(1, "Add a role or project for each experience.").max(200),
          subtitle: z.string().trim().min(1, "Add an organization for each experience.").max(200),
          period: z.string().trim().max(100),
        }),
      )
      .max(50),
  }),
  z.object({
    section: z.literal("links"),
    linkedinUrl: linkedinUrlSchema.nullable().or(z.literal("")),
    resumeUrl: resumeReferenceSchema.nullable().or(z.literal("")),
  }),
  // Appended last: lib/resume-import.ts reads the first three options by position.
  z.object({
    section: z.literal("contact"),
    phone: phoneSchema,
  }),
])
export const profileSectionSchema = profileSectionSchemaFor()
export type ProfileSection = z.infer<typeof profileSectionSchema>["section"]
export function safeProfileUrl(value?: string | null) {
  return value && /^https?:\/\//i.test(value) ? value : undefined
}
export function resolveResumeUrl(value?: string | null) {
  if (!value) return undefined;
  if (/^https?:\/\//i.test(value) || value.startsWith('/')) return value;
  return `/api/resumes?path=${encodeURIComponent(value)}`;
}
/** Recruiter links carry application scope, never caller-selected private object paths. */
export function resolveRecruitingResumeUrl(value: string | null | undefined, clubId: string, applicationId: string) {
  if (!value) return undefined;
  if (isPrivateResume(value)) return `/api/recruiting-resumes?clubId=${encodeURIComponent(clubId)}&applicationId=${encodeURIComponent(applicationId)}`;
  return safeProfileUrl(value) ? value : undefined;
}
export function profileChecklist(profile: FullStudentProfile) {
  return [
    { label: "Name", complete: Boolean(profile.firstName.trim() && profile.lastName.trim()) },
    { label: "Education", complete: Boolean(profile.major.trim() && profile.gradYear) },
    { label: "Resumé", complete: Boolean(resolveResumeUrl(profile.resumeUrl)) },
    { label: "Experience", complete: (profile.experiences ?? []).some(item => item.title.trim()) },
    { label: "LinkedIn", complete: Boolean(safeProfileUrl(profile.linkedinUrl)) },
  ]
}

/** An experience row with something in it; blank rows stay in the editor but are never saved. */
export function hasExperienceContent(item: { title: string; subtitle: string; period: string }) {
  return [item.title, item.subtitle, item.period].some(value => (value ?? "").trim())
}

/** Compare only this section so independent profile sections can save concurrently. */
export function profileSectionSnapshot(profile: object, section: ProfileSection) {
  const source = profile as Record<string, unknown>
  // Blank rows are left out, so an editor still holding one matches the saved list it came from.
  if (section === "experience") return JSON.stringify((source.experiences as { title: string; subtitle: string; period: string }[] ?? []).filter(hasExperienceContent).map(({ title, subtitle, period }) => ({ title, subtitle, period })))
  const keys = section === "identity" ? ["firstName", "lastName", "headshotUrl"] : section === "links" ? ["linkedinUrl", "resumeUrl"] : section === "contact" ? ["phone"] : ["highSchool", "gender", "pronouns", "transferStudent", "major", "gradYear", "scholarStatus", "gpa", "satScore", "actScore", "actEnglish", "actMath", "actReading", "actScience"]
  return JSON.stringify(keys.map(key => [key, source[key] ?? null]))
}

const gpaFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 3 })
/** A GPA as it reads on a transcript: 4 → "4.00", 3.7 → "3.70", 3.875 → "3.875". */
export function formatGpa(gpa: number) {
  return Number.isFinite(gpa) ? gpaFormat.format(gpa) : String(gpa)
}
