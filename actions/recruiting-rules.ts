"use server"
import { lockOperationalClub } from "@/lib/club-suspension"
import type { AppTransactionClient } from "@/utils/prisma";

import { Prisma } from "@prisma/client"
import { prisma } from "@/utils/prisma"
import { requireClubPermission } from "@/utils/auth"
import { hasPermission } from "@/lib/permissions"
import { revalidatePath } from "next/cache"
import { ActionError, actionResult } from "@/lib/action-result"
import { boundedParse } from "@/lib/bounded-input"
import { applyRuleSchema, buildRulePreview, ruleEligibleStatuses, ruleEventLimit, ruleLabel, ruleScopeSchema, saveRuleSchema, validateRuleRequirement } from "@/lib/recruiting-rules"
import type { z } from "zod"

async function scopedRound(tx: AppTransactionClient, scope: z.infer<typeof ruleScopeSchema>) {
  const round = await tx.pipelineRound.findFirst({
    where: { id: scope.roundId, clubId: scope.clubId, archivedAt: null },
    include: { screeningRule: true, club: { select: { testRequirement: true } } },
  })
  if (!round) throw new ActionError("This round was archived or removed. Refresh and choose another round.", "STALE")
  return round
}

export async function getRecruitingRules(clubId: string) {
  ruleScopeSchema.shape.clubId.parse(clubId)
  const { membership } = await requireClubPermission(clubId, ["recruitment.manage"])
  const rounds = await prisma.pipelineRound.findMany({
    where: { clubId, archivedAt: null }, orderBy: { order: "asc" },
    select: { id: true, name: true, anonymousReview: true, screeningRule: true },
  })
  const club = await prisma.club.findUniqueOrThrow({ where: { id: clubId }, select: { testRequirement: true } })
  // Recruiting events a rule can require attendance at: this club's applicant-facing events, newest first.
  const events = await prisma.meeting.findMany({
    where: { clubId, audience: "RECRUITMENT" }, orderBy: { date: "desc" }, take: ruleEventLimit,
    select: { id: true, title: true, date: true },
  })
  return { rounds, events, canIdentify: hasPermission(membership, "applicants.identify"), testRequirement: club.testRequirement, canPreview: hasPermission(membership, "applications.review"), canApply: hasPermission(membership, "applications.review") && hasPermission(membership, "decisions.manage") }
}

export async function saveRecruitingRule(input: z.infer<typeof saveRuleSchema>) {
  return actionResult(() => saveRecruitingRuleCommand(input), "saveRecruitingRule")
}

async function saveRecruitingRuleCommand(input: z.infer<typeof saveRuleSchema>) {
  const parsed = boundedParse(saveRuleSchema, input)
  const { user } = await requireClubPermission(parsed.clubId, ["recruitment.manage"])
  const saved = await prisma.$transaction(async tx => {
    await lockOperationalClub(tx, parsed.clubId);
    const round = await scopedRound(tx, parsed)
    validateRuleRequirement(parsed.thresholds, round.club.testRequirement)
    if ((round.screeningRule?.revision ?? 0) !== parsed.expectedRevision) throw new ActionError("Someone else changed this round's rules. Refresh to see them, then save again.", "STALE")
    const eventIds = parsed.thresholds.requiredEventIds
    if (eventIds.length && await tx.meeting.count({ where: { id: { in: eventIds }, clubId: parsed.clubId } }) !== eventIds.length)
      throw new ActionError("Choose events from this club.")
    const data = { ...parsed.thresholds, revision: parsed.expectedRevision + 1 }
    const rule = round.screeningRule
      ? await tx.recruitingRule.update({ where: { roundId: parsed.roundId }, data })
      : await tx.recruitingRule.create({ data: { roundId: parsed.roundId, ...data } })
    // Flags belong to a specific saved rule version, never silently carry them into another.
    await tx.recruitingRuleFlag.deleteMany({ where: { roundId: parsed.roundId } })
    await tx.auditLog.create({ data: { actorId: user.id, clubId: parsed.clubId, targetId: parsed.roundId, action: "recruiting.rules.save", details: { before: round.screeningRule ? { minGpa: round.screeningRule.minGpa, minSat: round.screeningRule.minSat, minAct: round.screeningRule.minAct, requiredEventIds: round.screeningRule.requiredEventIds, revision: round.screeningRule.revision } : null, after: data } } })
    return rule
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
  revalidatePath(`/club/${parsed.clubId}/workspace`)
  return saved
}

async function preview(tx: AppTransactionClient, scope: z.infer<typeof ruleScopeSchema>, canIdentify: boolean) {
  const round = await scopedRound(tx, scope)
  if (!round.anonymousReview && !canIdentify) throw new Error("Applicant identity permission is required for this round.")
  if (!round.screeningRule) throw new ActionError("Save this round's rules before previewing.", "NO_RULE")
  const { minGpa, minSat, minAct, requiredEventIds = [], revision } = round.screeningRule
  // Only this club's required events that have already started count; a deleted event simply drops out.
  const heldEventIds = requiredEventIds.length
    ? (await tx.meeting.findMany({ where: { id: { in: requiredEventIds }, clubId: scope.clubId, date: { lte: new Date() } }, select: { id: true } })).map(event => event.id)
    : []
  const applications = await tx.application.findMany({
    where: { clubId: scope.clubId, roundId: scope.roundId, status: { in: ruleEligibleStatuses as ("SUBMITTED" | "IN_REVIEW" | "INTERVIEWING")[] } },
    select: { id: true, status: true, student: { select: { studentProfile: { select: { gpa: true, satScore: true, actScore: true } }, ...(heldEventIds.length ? { attendances: { where: { eventId: { in: heldEventIds } }, select: { eventId: true } } } : {}) } } },
    orderBy: { id: "asc" },
  })
  return buildRulePreview(scope, revision, { minGpa, minSat, minAct, requiredEventIds }, round.club.testRequirement, applications.map(app => {
    const student = app.student as typeof app.student & { attendances?: { eventId: string }[] }
    return { id: app.id, status: app.status, gpa: student.studentProfile?.gpa ?? null, satScore: student.studentProfile?.satScore ?? null, actScore: student.studentProfile?.actScore ?? null, ...(heldEventIds.length ? { attendedEventIds: (student.attendances ?? []).map(a => a.eventId) } : {}) }
  }), { heldEventIds })
}

export async function previewRecruitingRule(input: z.infer<typeof ruleScopeSchema>) {
  return actionResult(() => previewRecruitingRuleCommand(input), "previewRecruitingRule")
}

async function previewRecruitingRuleCommand(input: z.infer<typeof ruleScopeSchema>) {
  const scope = ruleScopeSchema.parse(input)
  const { membership } = await requireClubPermission(scope.clubId, ["recruitment.manage", "applications.review"])
  return prisma.$transaction(tx => preview(tx, scope, hasPermission(membership, "applicants.identify")), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

export async function applyRecruitingRuleFlags(input: z.infer<typeof applyRuleSchema>) {
  return actionResult(() => applyRecruitingRuleFlagsCommand(input), "applyRecruitingRuleFlags")
}

async function applyRecruitingRuleFlagsCommand(input: z.infer<typeof applyRuleSchema>) {
  const parsed = applyRuleSchema.parse(input)
  const { user, membership } = await requireClubPermission(parsed.clubId, ["recruitment.manage", "applications.review", "decisions.manage"])
  const result = await prisma.$transaction(async tx => {
    await lockOperationalClub(tx, parsed.clubId);
    const fresh = await preview(tx, { clubId: parsed.clubId, roundId: parsed.roundId }, hasPermission(membership, "applicants.identify"))
    if (fresh.fingerprint !== parsed.fingerprint) throw new ActionError("Applicants or rules changed since your preview. Preview again before applying flags.", "STALE")
    const matches = fresh.results.filter(result => result.outcome === "flag")
    await tx.recruitingRuleFlag.deleteMany({ where: { roundId: parsed.roundId } })
    if (matches.length) await tx.recruitingRuleFlag.createMany({ data: matches.map(result => ({ roundId: parsed.roundId, applicationId: result.id, ruleRevision: fresh.revision, reasons: result.reasons, flaggedBy: user.id })) })
    await tx.auditLog.create({ data: { actorId: user.id, clubId: parsed.clubId, targetId: parsed.roundId, action: "recruiting.rules.flag", details: { revision: fresh.revision, fingerprint: fresh.fingerprint, applicationIds: matches.map(result => result.id) } } })
    return { flagged: matches.length }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
  revalidatePath(`/club/${parsed.clubId}/workspace`)
  return result
}

export async function getRecruitingRuleFlags(input: z.infer<typeof ruleScopeSchema>) {
  const scope = ruleScopeSchema.parse(input)
  const { membership } = await requireClubPermission(scope.clubId, ["recruitment.manage", "applications.review"])
  const round = await scopedRound(prisma, scope)
  if (!round.anonymousReview && !hasPermission(membership, "applicants.identify")) throw new Error("Applicant identity permission is required for this round.")
  const flags = await prisma.recruitingRuleFlag.findMany({
    where: { roundId: scope.roundId, application: { clubId: scope.clubId, roundId: scope.roundId, status: { in: ruleEligibleStatuses as ("SUBMITTED" | "IN_REVIEW" | "INTERVIEWING")[] } } },
    select: { applicationId: true, ruleRevision: true, reasons: true, flaggedAt: true },
    orderBy: { applicationId: "asc" },
  })
  return flags.map(flag => ({ ...flag, label: ruleLabel(flag.applicationId) }))
}

export async function clearRecruitingRuleFlags(input: z.infer<typeof ruleScopeSchema>) {
  return actionResult(() => clearRecruitingRuleFlagsCommand(input), "clearRecruitingRuleFlags")
}

async function clearRecruitingRuleFlagsCommand(input: z.infer<typeof ruleScopeSchema>) {
  const scope = ruleScopeSchema.parse(input)
  const { user } = await requireClubPermission(scope.clubId, ["recruitment.manage", "applications.review", "decisions.manage"])
  await prisma.$transaction(async tx => {
    await lockOperationalClub(tx, scope.clubId);
    await scopedRound(tx, scope)
    await tx.recruitingRuleFlag.deleteMany({ where: { roundId: scope.roundId } })
    await tx.auditLog.create({ data: { actorId: user.id, clubId: scope.clubId, targetId: scope.roundId, action: "recruiting.rules.clear", details: { roundId: scope.roundId } } })
  })
  revalidatePath(`/club/${scope.clubId}/workspace`)
  return { success: true }
}
