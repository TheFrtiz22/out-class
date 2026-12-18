import { createHash } from "node:crypto"
export { FORM_CHANGED_CODE, FORM_CHANGED_MESSAGE, FORM_VERSION_PATTERN } from "@/lib/student-applications"

/**
 * The version of a club's application form: "fv1:" and the SHA-256 of what its active questions
 * ask, in form order. A save or submit names the version the student's screen showed; the server
 * refuses one made against another version (FORM_CHANGED) and stores the version on the
 * application, so a receipt and a reviewer can tell which form an answer was given on.
 *
 * It is a content hash, not a counter: any change to a question's wording, type, choices, limits,
 * requirement, follow-up rule or position gives a new version, and saving the same form again keeps
 * the old one. Server-only (node:crypto).
 */
export type FormVersionQuestion = {
  id: string
  prompt: string
  type: string
  required: boolean
  options: string[]
  wordLimit: number | null
  characterLimit?: number | null
  showIf?: unknown
}

/** JSON with object keys sorted, so the same follow-up rule always hashes the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value && typeof value === "object")
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`
  return JSON.stringify(value ?? null)
}

/** `questions` must be the club's active questions in form order (order, then id). */
export function applicationFormVersion(questions: readonly FormVersionQuestion[]): string {
  const form = questions.map(q => [q.id, q.prompt, q.type, q.required, q.options, q.wordLimit ?? null, q.characterLimit ?? null, q.showIf ?? null])
  return `fv1:${createHash("sha256").update(canonical(form), "utf8").digest("hex")}`
}
