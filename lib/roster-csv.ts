import { ActionError } from "@/lib/action-result";
import { parseCsvRecords } from "@/lib/csv";
import { normalizeSchoolIdentifier } from "@/lib/club-onboarding";
import { graduationYearRange, isSupportedGraduationYear } from "@/lib/graduation-years";

export const ROSTER_MAX_BYTES = 1024 * 1024;
export const ROSTER_MAX_ROWS = 1000;
export type RosterInputRow = { name: string; year: string; computing_id: string };
export type RosterRow = {
  rowNumber: number; input: RosterInputRow; name: string; year: string;
  identifier: string; normalizedIdentifier: string | null;
  status: "READY" | "INVALID" | "DUPLICATE" | "ALREADY_MEMBER" | "ALREADY_INVITED";
  errors: string[]; warnings: string[]; existingUser: boolean;
};

/** Strict comma-separated CSV, including escaped quotes and quoted newlines. */
export function parseRosterCsv(text: string): RosterInputRow[] {
  const records = parseCsvRecords(text, { maxBytes: ROSTER_MAX_BYTES, maxRows: ROSTER_MAX_ROWS, maxColumns: 3,
    tooManyColumns: "CSV must contain only name, year, and computing_id columns." });
  const headers = records.shift();
  if (!headers) throw new ActionError("CSV is empty.");
  const aliases: Record<string, keyof RosterInputRow> = { name: "name", fullname: "name", year: "year", graduationyear: "year", gradyear: "year", computingid: "computing_id" };
  const columns = headers.map(header => {
    const key = header.trim().toLowerCase().replace(/[ _-]/g, "");
    if (!Object.hasOwn(aliases, key)) throw new ActionError(`Unsupported column: ${header.slice(0, 80)}. Use name, year, computing_id.`);
    return aliases[key];
  });
  if (new Set(columns).size !== columns.length) throw new ActionError("CSV has duplicate column headers.");
  if (!columns.includes("name") || !columns.includes("computing_id")) throw new ActionError("CSV requires name and computing_id columns. Year is optional.");
  if (!records.length) throw new ActionError("CSV contains no data rows.");
  return records.map((values, index) => {
    if (values.length !== columns.length) throw new ActionError(`Data row ${index + 1} has ${values.length} columns; expected ${columns.length}.`);
    const row: RosterInputRow = { name: "", year: "", computing_id: "" };
    columns.forEach((column, i) => { row[column] = values[i]; });
    return row;
  });
}

export function validateRosterRows(inputs: readonly RosterInputRow[], config: { normalization: "TRIM_LOWERCASE" | "TRIM"; validationRegex: string | null }): RosterRow[] {
  const seen = new Set<string>();
  return inputs.map((input, i) => {
    const name = input.name.trim(), year = input.year.trim(), identifier = input.computing_id.replace(/^ +| +$/g, "");
    const errors: string[] = [], warnings: string[] = [];
    let normalizedIdentifier: string | null = null;
    if (!name) errors.push("Missing name");
    else if (name.length > 200 || /[\x00-\x1f\x7f\uFFFD]/.test(input.name) || /^[=+@-]/.test(name) || !/[\p{L}\p{N}]/u.test(name)) errors.push("Malformed name");
    if (!identifier) errors.push("Missing computing ID");
    else try { normalizedIdentifier = normalizeSchoolIdentifier(identifier, config); } catch { errors.push("Malformed computing ID"); }
    if (!year) warnings.push("Missing year");
    else if (!isSupportedGraduationYear(year)) { const { min, max } = graduationYearRange(); errors.push(`Unsupported year; use ${min}–${max} or leave blank`); }
    const duplicate = normalizedIdentifier !== null && seen.has(normalizedIdentifier);
    // Invalid rows never reserve an identity and prevent a later valid row from being used.
    if (normalizedIdentifier && !errors.length) seen.add(normalizedIdentifier);
    if (duplicate) errors.push("Duplicate computing ID in upload");
    return { rowNumber: i + 1, input, name, year, identifier, normalizedIdentifier,
      status: errors.length ? duplicate && errors.length === 1 ? "DUPLICATE" : "INVALID" : "READY", errors, warnings, existingUser: false };
  });
}

export function rosterSummary(rows: readonly RosterRow[]) {
  return { total: rows.length, ready: rows.filter(r => r.status === "READY").length,
    duplicates: rows.filter(r => r.status === "DUPLICATE").length, invalid: rows.filter(r => r.status === "INVALID").length,
    alreadyMember: rows.filter(r => r.status === "ALREADY_MEMBER").length,
    alreadyInvited: rows.filter(r => r.status === "ALREADY_INVITED").length };
}
