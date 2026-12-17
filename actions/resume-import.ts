"use server"
import { requireAuth } from "@/utils/auth"
import { prisma } from "@/utils/prisma"
import { validateProfileFile } from "@/lib/student-profile"
import { extractPdfText } from "@/lib/resume-pdf"
import { extractResumeProposal, confirmImportSchema, importBaseline } from "@/lib/resume-import"
import { uploadProfileFile } from "@/actions/storage"
import { UserFacingError, unwrapAction } from "@/lib/action-result"
import { revalidatePath } from "next/cache"
import { applyGraduationYearChange, SUPPORT_YEAR_CHANGE_MESSAGE } from "@/utils/graduation"
import { boundedSafeParse } from "@/lib/bounded-input"
import { limitAction } from "@/lib/rate-limit-action"
import { RATE_LIMIT_MESSAGE, RATE_LIMITS } from "@/lib/rate-limit"
import { REQUEST_UPLOAD_MAX_BYTES, REQUEST_UPLOAD_MAX_LABEL } from "@/lib/upload-limits"

const failure = (code: string, message: string) => ({ ok: false as const, code, message })
/** Reading a resumé runs the PDF worker, so both readers share one per-account budget. */
async function overResumeLimit(userId: string) {
  return !(await limitAction(RATE_LIMITS.resumeImport, { userId })).ok
}

const INVALID_PDF = "INVALID_PDF"
/** The one PDF in the form, checked for size, name and signature. Throws a message written for the person. */
async function readResumeFile(input: FormData) {
  if (input.getAll("file").length !== 1 || Array.from(input.keys()).some(k => k !== "file")) throw Error("Choose only a PDF file; storage paths and owners cannot be supplied.")
  const file = input.get("file")
  if (!file || typeof file === "string" || !file.size) throw Error("Choose a PDF resumé.")
  if (file.size > REQUEST_UPLOAD_MAX_BYTES) throw Error(`Choose a PDF up to ${REQUEST_UPLOAD_MAX_LABEL}.`)
  if (!/\.pdf$/i.test(file.name)) throw Error("Choose a PDF file.")
  const bytes = new Uint8Array(await file.arrayBuffer())
  try { validateProfileFile(bytes, file.type, "resume") } catch { throw Error(INVALID_PDF) }
  return { file, bytes }
}
function importFailure(error: unknown) {
  const message = error instanceof Error ? error.message : ""
  if (message === INVALID_PDF) return failure("INVALID_PDF", "Choose a valid PDF resumé. Other file types are unsupported.")
  // A refusal from the upload (file checks, the hourly upload limit) is already written for the person.
  if (error instanceof UserFacingError || /^(Choose |Provide |Complete your |No meaningful text|The PDF contains|PDF processing|PDF extraction|This PDF is|Password-protected|Private document storage|Support uploads|Upload failed|Could not prepare upload)/.test(message)) return failure("IMPORT_REJECTED", message)
  return failure("EXTRACTION_FAILED", "Could not read this PDF. Export a new text-based resumé PDF and try again.")
}

/**
 * Sign-up prefill: reads a signed-in student's resumé into suggestions for the onboarding form.
 * Nothing is stored here: no profile write and no upload. The file is attached, if the student keeps
 * it, by the onboarding form's own upload when they finish.
 */
export async function readResumeForOnboarding(input: FormData) {
  const { user } = await requireAuth()
  if (await overResumeLimit(user.id)) return failure("RATE_LIMITED", RATE_LIMIT_MESSAGE)
  try {
    const { bytes } = await readResumeFile(input)
    return { ok: true as const, proposal: extractResumeProposal(await extractPdfText(bytes)) }
  } catch (error) { return importFailure(error) }
}

export async function prepareResumeImport(input: FormData) {
  const { user } = await requireAuth()
  if (await overResumeLimit(user.id)) return failure("RATE_LIMITED", RATE_LIMIT_MESSAGE)
  try {
    const { file, bytes } = await readResumeFile(input)
    const profile = await prisma.studentProfile.findUnique({ where: { userId: user.id }, include: { experiences: true } })
    if (!profile) throw Error("Complete your student profile before importing a resumé.")
    const proposal = extractResumeProposal(await extractPdfText(bytes))
    // Storage remains independent of confirmation, exactly as in the attachment editor.
    const upload = new FormData(); upload.set("kind", "resume"); upload.set("file", file)
    const { reference } = unwrapAction(await uploadProfileFile(upload))
    return { ok: true as const, proposal, baseline: importBaseline(profile), reference }
  } catch (error) { return importFailure(error) }
}
export async function confirmResumeImport(input: unknown) {
  const { user, impersonation } = await requireAuth()
  const parsed = boundedSafeParse(confirmImportSchema, input)
  if (!parsed.success) return failure("INVALID_PROFILE", "Check the selected profile values before saving.")
  const { patch, experiences, baseline, resumeReference } = parsed.data
  if (resumeReference && !resumeReference.startsWith(`${user.id}/`)) return failure("INVALID_ATTACHMENT", "You can only attach your own resumé.")
  if (!Object.keys(patch).length && !experiences.length && !resumeReference) return failure("NO_CHANGES", "Select at least one change to save.")
  try {
    const profile = await prisma.$transaction(async tx => {
      // User, then profile: the lock order of every profile save and applyGraduationYearChange.
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${user.id} FOR UPDATE`
      await tx.$queryRaw`SELECT id FROM "StudentProfile" WHERE "userId"=${user.id} FOR UPDATE`
      const current = await tx.studentProfile.findUnique({ where: { userId: user.id }, include: { experiences: true } })
      if (!current) throw Error("PROFILE_MISSING")
      for (const field of [...Object.keys(patch), ...(resumeReference ? ["resumeUrl"] : [])]) {
        if (!(field in baseline) || baseline[field as keyof typeof baseline] !== current[field as keyof typeof current]) throw Error("PROFILE_CHANGED")
      }
      const key = (v: { title: string; subtitle: string; period: string }) => [v.title, v.subtitle, v.period].map(s => s.trim().toLowerCase()).join("\u0000")
      const seen = new Set(current.experiences.map(key))
      const additions = experiences.filter(v => { const k = key(v); if (seen.has(k)) return false; seen.add(k); return true })
      if (current.experiences.length + additions.length > 50) throw Error("EXPERIENCE_LIMIT")
      if (patch.gradYear !== undefined) await applyGraduationYearChange(tx, user.id, patch.gradYear, { supportSession: !!impersonation })
      return tx.studentProfile.update({ where: { userId: user.id }, data: { ...patch, ...(resumeReference ? { resumeUrl: resumeReference } : {}), ...(additions.length ? { experiences: { create: additions } } : {}) }, include: { experiences: true } })
    }, { isolationLevel: "Serializable" })
    revalidatePath("/", "layout")
    return { ok: true as const, profile }
  } catch (error) {
    const reason = error instanceof Error ? error.message : ""
    if (reason === "PROFILE_CHANGED") return failure("PROFILE_CHANGED", "Your profile changed since extraction. Close this review and import again before replacing values.")
    if (reason === SUPPORT_YEAR_CHANGE_MESSAGE) return failure("FORBIDDEN", SUPPORT_YEAR_CHANGE_MESSAGE)
    if (reason === "EXPERIENCE_LIMIT") return failure("EXPERIENCE_LIMIT", "Your profile can contain up to 50 experience entries. Remove some proposed entries.")
    return failure("SAVE_FAILED", "Your changes could not be saved. No imported profile changes were applied; retry or reload your profile.")
  }
}
