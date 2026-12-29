const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { analyze, ROOT } = require('./helpers/club-data-gates.cjs');

// Every server action or route that reads an uploaded club sheet or produces a club data download.
// Each one must refuse when the club's csvExport switch is off, and require a president-only permission
// (OWNER_DELEGATED_PERMISSIONS in lib/permissions.ts). Adding one? Give it both checks, then list it here.
const GATED = [
  // Applicant import
  'actions/applicant-import.ts#previewApplicantImport',
  'actions/applicant-import.ts#confirmApplicantImport',
  // Sign-in sheet
  'actions/attendance-sheet.ts#previewAttendanceSheet',
  'actions/attendance-sheet.ts#confirmAttendanceSheet',
  // RSVP list
  'actions/rsvp-sheet.ts#previewRsvpSheet',
  'actions/rsvp-sheet.ts#confirmRsvpSheet',
  // Reviewer scores and interview results
  'actions/score-import.ts#previewScoreSheet',
  'actions/score-import.ts#confirmScoreSheet',
  // Decision sheet
  'actions/decision-sheet.ts#previewDecisionSheet',
  'actions/decision-sheet.ts#confirmDecisionSheet',
  // Interview schedule (saved for review, so reopening and approving read the sheet again)
  'actions/interview-schedule.ts#previewInterviewSchedule',
  'actions/interview-schedule.ts#saveInterviewSchedule',
  'actions/interview-schedule.ts#getPendingInterviewSchedule',
  'actions/interview-schedule.ts#approveInterviewSchedule',
  // Member roster
  'actions/roster-import.ts#previewRosterImport',
  'actions/roster-import.ts#confirmRosterImport',
  'actions/club-onboarding.ts#recordRosterImport',
  // Club exports: every CSV and the Excel workbook
  'app/api/club-exports/route.ts#GET',
];

// Reach only the shared file-type list (lib/task-file-content.ts): task files may be spreadsheets, stored as
// is, and feedback screenshots use the same checker. No rows are ever read into club data.
// `uses` is pinned: if one of these starts parsing or building a sheet, it fails here.
const ATTACHMENTS = [
  'actions/feedback-reports.ts#submitFeedbackReport',
  'actions/tasks.ts#submitTask',
  'actions/tasks.ts#uploadTaskFile',
];

const FIX = 'Check clubHasFeature(tx, clubId, "csvExport") with `if (!(await …)) throw`, and await requireClubPermission or authorizeClubTransaction with a permission from OWNER_DELEGATED_PERMISSIONS, on every path to the data. Then list it in tests/club-data-gates.test.cjs.';
const current = analyze();
const missing = (overlay, entry) => analyze(overlay, entry.split('#')[0])[entry]?.missing;
const source = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

test('every club sheet upload and club data download checks the csvExport switch and a president-only permission', () => {
  const exempt = new Set(ATTACHMENTS);
  const ungated = Object.entries(current).filter(([entry, r]) => !exempt.has(entry) && r.missing.length).map(([entry, r]) => `${entry} is missing: ${r.missing.join(', ')} (uses ${r.uses.join(', ')})`);
  assert.deepEqual(ungated, [], FIX);
});

test('the list of club data entry points is complete and current', () => {
  assert.deepEqual(Object.keys(current).sort(), [...GATED, ...ATTACHMENTS].sort(), `A club data entry point was added, renamed or removed. ${FIX}`);
});

test('attachments are still only stored', () => {
  for (const entry of ATTACHMENTS) assert.deepEqual(current[entry]?.uses, ['sheet file type'], `${entry} now reads or builds a sheet, so it needs both checks.`);
});

test('removing either check from any real entry point is caught', () => {
  for (const file of new Set(GATED.map(entry => entry.split('#')[0]))) {
    const text = source(file), entries = GATED.filter(entry => entry.startsWith(`${file}#`));
    const noSwitch = analyze({ [file]: text.replaceAll('"csvExport"', '"cloneCycle"') }, file);
    const noPermission = analyze({ [file]: text.replace(/\b(requireClubPermission|authorizeClubTransaction)\(([^;\n]*?)(\[\.\.\.\w+\]|IMPORT_CAPS|decideCaps|caps|needed|clubExportPermissions\[kind\])/g, '$1($2["members.manage"]') }, file);
    for (const entry of entries) {
      assert.deepEqual(noSwitch[entry]?.missing, ['switch'], `${entry} without the switch`);
      assert.deepEqual(noPermission[entry]?.missing, ['permission'], `${entry} without the president-only permission`);
    }
  }
});

test('each export kind needs a president-only permission', () => {
  const file = 'lib/club-exports-access.ts', text = source(file), changed = text.replace('roster: ["data.export", "members.manage"]', 'roster: ["members.manage"]');
  assert.notEqual(changed, text);
  assert.deepEqual(missing({ [file]: changed }, 'app/api/club-exports/route.ts#GET'), ['permission']);
});

const action = body => `"use server";
import { requireClubPermission } from "@/utils/auth";
import { clubHasFeature } from "@/utils/club-features";
import { parseCsvRecords, toCsv } from "@/lib/csv";
import { prisma } from "@/utils/prisma";
${body}`;
const PERMISSION = 'await requireClubPermission(clubId, ["data.export", "members.manage"]);';
const SWITCH = 'if (!(await clubHasFeature(prisma, clubId, "csvExport"))) throw new Error("off");';
const newAction = body => missing({ 'actions/new-sheet.ts': action(`export async function run(clubId: string, csv: string, fast: boolean) { ${body} }`) }, 'actions/new-sheet.ts#run');

test('a new action is caught unless both checks guard the path to the data', () => {
  const read = 'return parseCsvRecords(csv, limits);';
  assert.deepEqual(newAction(`${PERMISSION} ${SWITCH} ${read}`), []);
  assert.deepEqual(newAction(read), ['switch', 'permission']);
  assert.deepEqual(newAction(`${PERMISSION} ${read}`), ['switch']);
  assert.deepEqual(newAction(`${SWITCH} ${read}`), ['permission']);
  // An ordinary leader permission, or another switch, is not enough.
  assert.deepEqual(newAction(`await requireClubPermission(clubId, ["members.manage"]); ${SWITCH} ${read}`), ['permission']);
  assert.deepEqual(newAction(`${PERMISSION} ${SWITCH.replace('csvExport', 'cloneCycle')} ${read}`), ['switch']);
  // The answer has to be awaited and refuse.
  assert.deepEqual(newAction(`${PERMISSION} await clubHasFeature(prisma, clubId, "csvExport"); ${read}`), ['switch']);
  assert.deepEqual(newAction(`${PERMISSION} if (!clubHasFeature(prisma, clubId, "csvExport")) throw 0; ${read}`), ['switch']);
  assert.deepEqual(newAction(`${PERMISSION} if (await clubHasFeature(prisma, clubId, "csvExport")) throw 0; ${read}`), ['switch']);
  // Checks inside one branch don't cover the other.
  assert.deepEqual(newAction(`if (fast) { ${PERMISSION} ${SWITCH} ${read} } ${read}`), ['switch', 'permission']);
  assert.deepEqual(newAction(`if (fast) { ${PERMISSION} ${SWITCH} ${read} } return null;`), []);
});

test('a new entry point is found through helpers, routes, packages and file types', () => {
  const both = ['switch', 'permission'];
  const helper = { 'lib/new-helper.ts': 'import { toCsv } from "@/lib/csv";\nexport const build = (rows: string[][]) => toCsv([], rows);' };
  assert.deepEqual(missing({ ...helper, 'app/api/new/route.ts': 'import { build } from "@/lib/new-helper";\nexport const GET = async () => new Response(build([]));' }, 'app/api/new/route.ts#GET'), both);
  assert.deepEqual(missing({ ...helper, 'actions/new.ts': 'import * as h from "@/lib/new-helper";\nexport async function run() { return h.build([]); }' }, 'actions/new.ts#run'), both);
  assert.deepEqual(missing({ 'actions/new.ts': 'export async function run(tx: any, rows: object[]) { return tx.rosterImport.create({ data: { rows } }); }' }, 'actions/new.ts#run'), both);
  assert.deepEqual(missing({ 'actions/new.ts': 'import Papa from "papaparse";\nexport async function run(t: string) { return Papa.parse(t); }' }, 'actions/new.ts#run'), both);
  assert.deepEqual(missing({ 'actions/new.ts': 'export async function run(t: string) { const x = await import("exceljs"); return x; }' }, 'actions/new.ts#run'), both);
  assert.deepEqual(missing({ 'app/api/new/route.ts': 'export async function GET() { return new Response("a,b", { headers: { "Content-Type": "text/csv" } }); }' }, 'app/api/new/route.ts#GET'), both);
  assert.deepEqual(missing({ 'app/api/new/route.ts': 'import { rosterExport } from "@/lib/club-exports";\nexport async function GET() { return Response.json(await rosterExport()); }' }, 'app/api/new/route.ts#GET'), both);
});
