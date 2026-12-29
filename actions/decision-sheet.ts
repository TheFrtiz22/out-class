"use server";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AppStatus } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { prisma, type AppTransactionClient } from "@/utils/prisma";
import { requireClubPermission } from "@/utils/auth";
import { authorizeClubTransaction } from "@/lib/club-transaction-authorization";
import { clubWriteTransaction } from "@/utils/club-write-transaction";
import { auditSupportAction } from "@/utils/support-audit";
import { clubHasFeature } from "@/utils/club-features";
import { ActionError, actionResult } from "@/lib/action-result";
import { DECISION_SHEET_IMPORT_PERMISSIONS, hasPermission } from "@/lib/permissions";
import { anonymousApplicantLabel } from "@/lib/anonymous-review";
import {
  DECISION_NOTE_CONTEXT, DECISION_SHEET_MAX_BYTES, classifyDecisionSheet, decisionSheetPlanKey, decisionSheetSummary, parseDecisionSheet,
  type DecisionSheetCandidate, type DecisionSheetInputRow, type DecisionSheetPreviewRow,
} from "@/lib/decision-sheet";

/**
 * Decision sheet upload (lib/decision-sheet.ts). Preview reads only. Confirm classifies the same file
 * again under locks, refuses if the result changed since the preview, then stages each ready row the
 * way stageDecision does (actions/review-decisions.ts) and saves notes as additional observations.
 * Nothing reaches applicants until Decide › Send.
 */
// Recording decisions from a sheet is a president-granted upload (lib/permissions.ts OWNER_DELEGATED_PERMISSIONS).
const decideCaps = DECISION_SHEET_IMPORT_PERMISSIONS;
const input = z.object({
  clubId: z.string().uuid(),
  filename: z.string().trim().min(1).max(255).regex(/\.csv$/i, "Choose a CSV file."),
  csv: z.string().max(DECISION_SHEET_MAX_BYTES),
}).strict();
const confirmInput = input.extend({ planKey: z.string().max(400_000) }).strict();

export type DecisionSheetPreview = {
  rows: DecisionSheetPreviewRow[]; summary: ReturnType<typeof decisionSheetSummary>
  planKey: string; alreadyImportedAt: string | null
};
export type DecisionSheetResult = { staged: number; notes: number };

async function classify(tx: AppTransactionClient, clubId: string, userId: string, rows: DecisionSheetInputRow[], lock: boolean) {
  const member = await authorizeClubTransaction(tx, clubId, userId, decideCaps, lock ? { sharedClubLock: true } : { readOnly: true });
  if (!(await clubHasFeature(tx, clubId, "csvExport"))) throw new ActionError("Decision sheets aren't turned on for this club yet.", "FORBIDDEN");
  const ids = [...new Set(rows.map(row => row.outclassId.toLowerCase()).filter(id => /^[0-9a-f-]{36}$/.test(id)))];
  const computingIds = [...new Set(rows.map(row => row.computingId.trim().toLowerCase()).filter(Boolean))];
  const or = [...(ids.length ? [{ id: { in: ids } }] : []), ...(computingIds.length ? [{ student: { studentProfile: { is: { computingId: { in: computingIds, mode: "insensitive" as const } } } } }] : [])];
  const found = or.length ? await tx.application.findMany({ where: { clubId, status: { not: "DRAFTING" }, OR: or }, select: { id: true } }) : [];
  // Lock the matched applications in id order (as sendStagedDecisions does), then read them.
  if (lock && found.length) await tx.$queryRaw`SELECT id FROM "Application" WHERE "clubId"=${clubId} AND id=ANY(${found.map(app => app.id)}::text[]) ORDER BY id FOR UPDATE`;
  const apps = found.length ? await tx.application.findMany({ where: { clubId, id: { in: found.map(app => app.id) } },
    select: { id: true, status: true, roundId: true, studentId: true, recruitmentCycleId: true, round: { select: { name: true, anonymousReview: true } },
      student: { select: { studentProfile: { select: { firstName: true, lastName: true, computingId: true } } } } } }) : [];
  const appIds = apps.map(app => app.id);
  const [rounds, blindRounds, recusals, staged] = await Promise.all([
    tx.pipelineRound.findMany({ where: { clubId, archivedAt: null }, select: { id: true, name: true, order: true, type: true } }),
    // Blind rounds an applicant can be in: active ones, and archived ones that still hold submitted applications.
    tx.pipelineRound.count({ where: { clubId, anonymousReview: true, OR: [{ archivedAt: null }, { applications: { some: { status: { not: "DRAFTING" } } } }] } }),
    appIds.length ? tx.applicantRecusal.findMany({ where: { clubId, memberId: member.id, liftedAt: null, applicationId: { in: appIds } }, select: { applicationId: true } }) : [],
    appIds.length ? tx.stagedDecision.findMany({ where: { clubId, applicationId: { in: appIds } }, select: { applicationId: true } }) : [],
  ]);
  const candidates: DecisionSheetCandidate[] = apps.map(app => {
    const profile = app.student.studentProfile, anonymous = app.round.anonymousReview;
    return { id: app.id, status: app.status, roundId: app.roundId, roundName: app.round.name, anonymous,
      label: anonymous ? anonymousApplicantLabel(app.id) : profile ? `${profile.firstName} ${profile.lastName}` : "Applicant",
      computingId: anonymous ? null : profile?.computingId ?? null, studentId: app.studentId, hasCycle: !!app.recruitmentCycleId };
  });
  const preview = classifyDecisionSheet(rows, {
    candidates, rounds, importerUserId: userId,
    recused: new Set(recusals.map(r => r.applicationId)), staged: new Set(staged.map(s => s.applicationId)),
    canSaveNotes: hasPermission(member, "applications.review") && hasPermission(member, "applicants.identify"),
    hasBlindRound: blindRounds > 0,
  });
  return { member, preview, cycleOf: new Map(apps.map(app => [app.id, app.recruitmentCycleId])), roundOf: new Map(apps.map(app => [app.id, app.roundId])) };
}

const fileHash = (csv: string) => createHash("sha256").update(csv).digest("hex");
async function previousImport(tx: AppTransactionClient, clubId: string, hash: string) {
  const row = await tx.auditLog.findFirst({ where: { clubId, action: "recruitment.decision-sheet.import", details: { path: ["fileHash"], equals: hash } }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
  return row?.createdAt.toISOString() ?? null;
}

async function previewDecisionSheetCommand(raw: unknown): Promise<DecisionSheetPreview> {
  const data = input.parse(raw);
  const { user } = await requireClubPermission(data.clubId, [...decideCaps]);
  const rows = parseDecisionSheet(data.csv);
  await auditSupportAction("platform.impersonation.decision-sheet.preview", data.clubId);
  return prisma.$transaction(async tx => {
    const { preview } = await classify(tx, data.clubId, user.id, rows, false);
    return { rows: preview, summary: decisionSheetSummary(preview), planKey: decisionSheetPlanKey(preview), alreadyImportedAt: await previousImport(tx, data.clubId, fileHash(data.csv)) };
  }, { timeout: 20000 });
}

async function confirmDecisionSheetCommand(raw: unknown): Promise<DecisionSheetResult> {
  const data = confirmInput.parse(raw);
  const { user } = await requireClubPermission(data.clubId, [...decideCaps]);
  const rows = parseDecisionSheet(data.csv);
  await auditSupportAction("platform.impersonation.decision-sheet.confirm", data.clubId);
  const result = await clubWriteTransaction(async tx => {
    const { member, preview, cycleOf, roundOf } = await classify(tx, data.clubId, user.id, rows, true);
    if (decisionSheetPlanKey(preview) !== data.planKey) throw new ActionError("Some applicants changed since the preview. Nothing was staged; review the sheet again.", "STALE");
    const ready = preview.filter(row => row.status === "READY");
    if (!ready.length) throw new ActionError("No rows are ready to stage.", "INVALID");
    const hash = fileHash(data.csv);
    let notes = 0;
    for (const row of ready) {
      const values = { outcome: row.outcome!, targetStatus: row.target!.targetStatus, targetRoundId: row.target!.targetRoundId,
        expectedStatus: row.expectedStatus as AppStatus, expectedRoundId: row.expectedRoundId!, stagedById: member.id };
      await tx.stagedDecision.upsert({ where: { applicationId: row.applicationId! }, create: { clubId: data.clubId, applicationId: row.applicationId!, ...values }, update: values });
      await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: row.applicationId!, action: "recruitment.decision.staged",
        details: { outcome: row.outcome, targetStatus: row.target!.targetStatus, targetRoundId: row.target!.targetRoundId, source: "decision-sheet", fileHash: hash, rowNumber: row.rowNumber } } });
      if (row.note) {
        // The same note from the same leader is not saved twice (re-uploading a file).
        const duplicate = await tx.applicantObservation.findFirst({ where: { applicationId: row.applicationId!, clubId: data.clubId, authorId: user.id, kind: "ADDITIONAL", body: row.note, interactionContext: DECISION_NOTE_CONTEXT, deletedAt: null }, select: { id: true } });
        if (!duplicate) {
          const id = randomUUID();
          const history = [{ revision: 1, requestId: randomUUID(), body: row.note, interactionContext: DECISION_NOTE_CONTEXT, actorId: user.id, at: new Date().toISOString(), removed: false, reason: "" }];
          await tx.applicantObservation.create({ data: { id, applicationId: row.applicationId!, authorId: user.id, clubId: data.clubId, cycleId: cycleOf.get(row.applicationId!) ?? null,
            roundId: roundOf.get(row.applicationId!) ?? null, kind: "ADDITIONAL", anonymousReview: false, body: row.note, interactionContext: DECISION_NOTE_CONTEXT, revision: 1, history } });
          await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: id, action: "applicant.additional_observation.share",
            details: { applicationId: row.applicationId, revision: 1, source: "decision-sheet", fileHash: hash } } });
          notes++;
        }
      }
    }
    const summary = decisionSheetSummary(preview);
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: data.clubId, action: "recruitment.decision-sheet.import",
      details: { fileHash: hash, filename: data.filename, rows: preview.length, staged: ready.length, skipped: summary.skipped, problems: summary.problems, notes } } });
    return { staged: ready.length, notes };
  }, { maxWait: 5_000, timeout: 60_000 });
  revalidatePath("/", "layout");
  return result;
}

export async function previewDecisionSheet(raw: unknown) {
  return actionResult(() => previewDecisionSheetCommand(raw), "previewDecisionSheet");
}
export async function confirmDecisionSheet(raw: unknown) {
  return actionResult(() => confirmDecisionSheetCommand(raw), "confirmDecisionSheet");
}
