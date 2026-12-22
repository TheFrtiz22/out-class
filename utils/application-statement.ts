import { ActionError } from "@/lib/action-result"
import { CLUB_SUSPENDED_MESSAGE } from "@/lib/club-suspension"
import { APPLICATIONS_CLOSED_MESSAGE, APPLICATION_ALREADY_SUBMITTED_MESSAGE } from "@/lib/student-applications"

/**
 * The application save as one statement: public.outclass_save_application (migration
 * 20261130120000_application_single_statement_save; the 15-argument version with the prompt in its
 * question fingerprint and the stored form version, 20261217120000_question_replacement_form_version). The action reads and validates first,
 * outside any transaction; this call then takes the club and student locks, re-checks what that
 * read used and writes, in one round trip that holds a pooled server connection only while it
 * runs. Nothing here decides who may apply: identity, school scope and answer validation stay in
 * actions/applications.ts.
 */
export type ApplicationStatementInput = {
  studentId: string
  clubId: string
  schoolId: string
  submit: boolean
  now: Date
  /** The club's requirement the profile was checked against (submit only). */
  testRequirement: string | null
  /** The profile facts the early read used, or null when the student has no profile. */
  profile: { alumni: boolean; phone: string | null; sat: number | null; act: number | null } | null
  /** The questions the answers were validated against, in form order. */
  questions: { id: string; prompt: string; type: string; required: boolean; options: string[]; wordLimit: number | null; characterLimit: number | null; showIf: unknown }[]
  roundId: string
  /** The student's open application the early read found, or null for none. */
  applicationId: string | null
  /** Whether the early read used the active cycle (submit, or a new application), and its id. */
  checkCycle: boolean
  cycleId: string | null
  /** The stored answers the other-tab check compared against, or null when none was made. */
  expectedAnswers: { questionId: string; response: string }[] | null
  answers: { questionId: string; response: string }[]
  /** The form version of `questions` (lib/application-form-version.ts), stored on the application. */
  formVersion: string
}

/** `written`: saved. `stale`: something the early read used changed and nothing was written; run the
 * interactive path. `unavailable`: the function is missing or not executable here; run the interactive path. */
export type ApplicationStatementOutcome = { kind: "written"; applicationId: string } | { kind: "stale"; reason: string } | { kind: "unavailable" }

type RawClient = { $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T> }

/** After a missing or non-executable function, skip the one-statement path (and its early reads) this long. */
export const STATEMENT_UNAVAILABLE_BACKOFF_MS = 60_000
let unavailableUntil = 0

/** False while the function was recently found unavailable, or when OUTCLASS_APPLY_SINGLE_STATEMENT=off. */
export function applicationStatementEnabled(now = Date.now()) {
  return process.env.OUTCLASS_APPLY_SINGLE_STATEMENT !== "off" && now >= unavailableUntil
}

/** The SQLSTATE of a failed raw query: Prisma's engine puts it in `meta.code`, a driver adapter in
 * `meta.driverAdapterError.cause.originalCode`; both write "Code: `42883`" into the message. */
export function rawQuerySqlState(error: unknown): string | null {
  const e = error as { code?: unknown; meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } }; message?: unknown } | null
  if (!e || typeof e !== "object") return null
  for (const code of [e.meta?.code, e.meta?.driverAdapterError?.cause?.originalCode, e.code])
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) && !/^P\d{4}$/.test(code)) return code
  const quoted = typeof e.message === "string" ? /Code: `([0-9A-Z]{5})`/.exec(e.message) : null
  return quoted ? quoted[1] : null
}

/** Every text PostgreSQL reported for a failed raw query (engine message, adapter cause, meta). */
function rawQueryMessages(error: unknown): string {
  const e = error as { message?: unknown; meta?: { message?: unknown; driverAdapterError?: { cause?: { originalMessage?: unknown; message?: unknown } } } } | null
  if (!e || typeof e !== "object") return ""
  return [e.message, e.meta?.message, e.meta?.driverAdapterError?.cause?.originalMessage, e.meta?.driverAdapterError?.cause?.message].filter(m => typeof m === "string").join("\n")
}

/** This function itself is not installed (42883) or not executable by this role (42501). Only an
 * error that names outclass_save_application counts: a missing function or a denied table inside its
 * body is a real fault and surfaces. The call is one autocommit statement, so either way nothing was
 * written; this one alone falls back to the interactive path. */
export function isStatementUnavailable(error: unknown) {
  const state = rawQuerySqlState(error)
  if (state !== "42883" && state !== "42501") return false
  const text = rawQueryMessages(error)
  return state === "42883"
    ? /function (public\.)?outclass_save_application\(.*\) does not exist/.test(text)
    : /permission denied for function outclass_save_application\b/.test(text)
}

/** The role's statement_timeout cancelled the call (57014). The interactive path's 10 s timeout cannot be
 * set from inside the statement; this path reports the same busy wording instead of failing. */
export class StatementTimeoutError extends Error {
  constructor(cause: unknown) { super("The application save statement was cancelled by statement_timeout.", { cause }); this.name = "StatementTimeoutError" }
}

/** Maps the function's result code to the action's outcome; the refusals keep the interactive path's exact messages and codes. */
export function applicationStatementOutcome(row: { result?: unknown; application_id?: unknown } | undefined): ApplicationStatementOutcome {
  // STALE_<INPUT>: names the input that changed, for logs; any of them hands over to the interactive path.
  if (typeof row?.result === "string" && /^STALE(_[A-Z_]+)?$/.test(row.result)) return { kind: "stale", reason: row.result }
  switch (row?.result) {
    case "OK":
      if (typeof row.application_id === "string" && row.application_id) return { kind: "written", applicationId: row.application_id }
      break
    case "SUSPENDED": throw new ActionError(CLUB_SUSPENDED_MESSAGE, "CLUB_SUSPENDED")
    case "CLOSED": throw new ActionError(APPLICATIONS_CLOSED_MESSAGE)
    case "SUBMITTED": throw new ActionError(APPLICATION_ALREADY_SUBMITTED_MESSAGE)
  }
  throw new Error("Unexpected application save result.")
}

// Answers go as written. A lone UTF-16 surrogate or U+0000 fails here as it fails on the interactive
// path (Prisma's request encoding, PostgreSQL text), so neither path stores it and behaviour matches.
const pairs = (answers: { questionId: string; response: string }[]) => JSON.stringify(answers.map(a => [a.questionId, a.response]))

/** One round trip. Conflicts (deadlock, serialization) and lock timeouts are rethrown for the caller's
 * retry and contention handling, exactly as the interactive transaction's are. */
export async function runApplicationStatement(db: RawClient, input: ApplicationStatementInput): Promise<ApplicationStatementOutcome> {
  let rows: { result: string; application_id: string | null }[]
  try {
    // No parameter is ever NULL: JSON goes as text ('null' for none) and absent ids as '', cast and
    // NULLIF-ed inside the function, so no engine has to type a NULL parameter.
    rows = await db.$queryRaw<{ result: string; application_id: string | null }[]>`
      SELECT result, application_id FROM public.outclass_save_application(
        ${input.studentId}::text, ${input.clubId}::text, ${input.schoolId}::text, ${input.submit}::boolean,
        ${input.now.toISOString()}::timestamptz, ${input.testRequirement ?? ""}::text,
        ${JSON.stringify(input.profile)}::text, ${JSON.stringify(input.questions)}::text,
        ${input.roundId}::text, ${input.applicationId ?? ""}::text,
        ${input.checkCycle}::boolean, ${input.cycleId ?? ""}::text,
        ${input.expectedAnswers === null ? "null" : pairs(input.expectedAnswers)}::text, ${pairs(input.answers)}::text,
        ${input.formVersion}::text)`
  } catch (error) {
    if (rawQuerySqlState(error) === "57014") throw new StatementTimeoutError(error)
    if (!isStatementUnavailable(error)) throw error
    unavailableUntil = Date.now() + STATEMENT_UNAVAILABLE_BACKOFF_MS
    // No server-side Sentry helper exists to reuse; warn-level structured logs carry no ids or values.
    console.warn(JSON.stringify({ event: "application.statement.unavailable", code: rawQuerySqlState(error) }))
    return { kind: "unavailable" }
  }
  const outcome = applicationStatementOutcome(rows[0])
  // A steady stream of one reason means the early read and the function disagree (for example a new
  // ApplicationQuestion column): every save then pays both paths. No ids or values are logged.
  if (outcome.kind === "stale") console.warn(JSON.stringify({ event: "application.statement.stale", reason: outcome.reason }))
  return outcome
}
