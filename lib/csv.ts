import { ActionError } from "@/lib/action-result"

/** RFC 4180 CSV with spreadsheet formula-injection protection. A text cell that
 * begins with = + - @ (or a tab/CR) is prefixed with an apostrophe so Excel,
 * Numbers and Google Sheets show it as text instead of evaluating it. */
export type CsvCell = string | number | null | undefined

export function csvCell(value: CsvCell): string {
  if (value === null || value === undefined) return ""
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : ""
  let text = value
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function toCsv(header: readonly string[], rows: readonly (readonly CsvCell[])[]): string {
  // Leading BOM so Excel opens UTF-8 names correctly.
  return "﻿" + [header, ...rows].map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n"
}

/** A file-name part: lowercase ASCII letters and digits joined by hyphens (accents folded), at most 40
 * characters, so it is safe on every filesystem and inside a quoted Content-Disposition value. */
export function filenamePart(text: string) {
  return text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40).replace(/-$/, "")
}
/** `detail` (a round name, say) is added after the kind when it leaves anything file-name safe. */
export function exportFilename(clubName: string, kind: string, extension: "csv" | "xlsx", now = new Date(), detail = "") {
  const slug = clubName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "club"
  const part = filenamePart(detail)
  return `${slug}-${kind}${part ? `-${part}` : ""}-${now.toISOString().slice(0, 10)}.${extension}`
}
export function csvFilename(clubName: string, kind: string, now = new Date(), detail = "") {
  return exportFilename(clubName, kind, "csv", now, detail)
}

export type CsvReadLimits = { maxBytes: number; maxRows: number; maxColumns: number; tooManyColumns: string; tooManyRows?: string
  /** For sheets with long written answers: a longer cell limit and a message naming the row (the header is row 1). */
  longCells?: { max: number; message: (row: number) => string } }

/** What the wrong one of the two encodings below looks like: a capital with an accent after a small letter ("JosŽ"), a
 * quote, dash or symbol inside a word, or an accented letter where an apostrophe goes ("Applicantís"). */
const MISREAD = /(?<=\p{Ll})(?=[^\x00-\x7f])\p{Lu}|(?<=\p{L})(?=[^\x00-\x7f])\p{Lu}(?=\p{Ll})|[\u0080-\u009f]|(?<=\p{L})[‡†ƒˆ˜‰¸·˙˚˝˛ˇ˘¯◊Ωªº¶§¢¥®©¨´°±¬µ¿¡–](?=\p{L})|(?<=\p{L})‘|(?<=(?<!\p{L})[OD])Õ(?=\p{Lu})|(?<=\p{Ll})’(?!(?:s|t|d|m|ll|re|ve|all|er)(?!\p{L}))(?=\p{Ll})|(?<=\p{Ll})[íÕ](?=(?:s|t|d|m|ll|re|ve)(?!\p{L}))/gu
/** Whether the bytes hold a character written in UTF-8, so a file that isn't valid UTF-8 is a damaged one, not an old encoding. */
function hasUtf8Letter(bytes: Uint8Array) {
  for (let i = 0; i < bytes.length; i++) {
    const more = bytes[i] >= 0xc2 && bytes[i] <= 0xdf ? 1 : bytes[i] >= 0xe0 && bytes[i] <= 0xef ? 2 : bytes[i] >= 0xf0 && bytes[i] <= 0xf4 ? 3 : 0
    if (more && i + more < bytes.length && bytes.subarray(i + 1, i + 1 + more).every(b => b >= 0x80 && b <= 0xbf)) return true
  }
  return false
}
/** A CSV file's text. Excel's plain "CSV (Comma delimited)" isn't UTF-8 but the computer's old encoding, Windows-1252, or
 * Mac Roman on a Mac. Nothing in the file says which, so it is the one whose words look right; `legacy` tells the
 * reader to check the names. */
export function decodeCsv(bytes: ArrayBuffer | Uint8Array): { text: string; legacy: boolean } {
  try { return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), legacy: false } }
  catch {
    const all = new Uint8Array(bytes)
    // Left with its unreadable characters, which parseCsvRecords refuses.
    if (hasUtf8Letter(all)) return { text: new TextDecoder().decode(all), legacy: false }
    const [windows, mac] = ["windows-1252", "macintosh"].map(encoding => new TextDecoder(encoding).decode(bytes))
    const misread = (text: string) => text.match(MISREAD)?.length ?? 0
    return { text: misread(mac) < misread(windows) ? mac : windows, legacy: true }
  }
}

/** Strict comma-separated CSV reader for uploads, including escaped quotes and quoted newlines.
 * Returns every non-blank record, header first. Errors are user-facing ActionErrors. */
export function parseCsvRecords(text: string, limits: CsvReadLimits): string[][] {
  if (new TextEncoder().encode(text).length > limits.maxBytes) throw new ActionError(`CSV must be ${Math.round(limits.maxBytes / (1024 * 1024))} MB or smaller.`)
  if (text.includes("\0")) throw new ActionError("CSV contains unsupported binary content.")
  if (/\uFFFD|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)) throw new ActionError("CSV contains malformed encoding. Export it as UTF-8 CSV again.")
  text = text.replace(/^\uFEFF/, "")
  const records: string[][] = [], maxCell = limits.longCells?.max ?? 2000
  let record: string[] = [], cell = "", state: "plain" | "quoted" | "closed" = "plain"
  function finishCell() {
    record.push(cell); cell = ""; state = "plain"
    if (record.length > limits.maxColumns) throw new ActionError(limits.tooManyColumns)
  }
  function finishRecord() {
    finishCell()
    if (record.length > 1 || record.some(value => value.trim())) records.push(record)
    record = []
    if (records.length > limits.maxRows + 1) throw new ActionError(limits.tooManyRows ?? `CSV cannot exceed ${limits.maxRows} data rows.`)
  }
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (state === "quoted") {
      if (char === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++ } else state = "closed"
      } else cell += char
    } else if (char === ",") finishCell()
    else if (char === "\r" || char === "\n") { finishRecord(); if (char === "\r" && text[i + 1] === "\n") i++ }
    else if (char === '"' && state === "plain" && cell === "") state = "quoted"
    else {
      if (state === "closed" || char === '"') throw new ActionError("Malformed CSV quoting. Export the file as comma-separated CSV again.")
      cell += char
    }
    if (cell.length > maxCell) throw new ActionError(limits.longCells?.message(records.length + 1) ?? "CSV cells cannot exceed 2,000 characters.")
  }
  if (state === "quoted") throw new ActionError("CSV contains an unclosed quoted field.")
  if (cell || record.length || state === "closed") finishRecord()
  return records
}
