"use server";

import { graduateClubAccessOrNull } from "@/lib/graduate-access";
import { finalRecruitmentStatuses, isInterviewRecruitmentRound } from "@/lib/recruitment-lifecycle";
import { lockOperationalClub } from "@/lib/club-suspension";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma, type AppTransactionClient } from "@/utils/prisma";
import { requireClubPermission } from "@/utils/auth";
import { hasPermission, type ClubPermission } from "@/lib/permissions";
import {
  applicationSettingsSchema,
  pipelineSettingsSchema,
} from "@/lib/club-settings";
import { normalizeProfileFieldVisibility, sameProfileFieldVisibility, saveProfileFieldVisibilityInput } from "@/lib/profile-field-visibility";
import { revalidatePath } from "next/cache";
import { revalidatePublicClub } from "@/lib/public-club-cache";
import { boundedParse } from "@/lib/bounded-input";
import { ActionError, actionResult } from "@/lib/action-result";
import { deadlineInstant } from "@/lib/application-deadline";
import { applicationFormVersion } from "@/lib/application-form-version";
import { randomUUID } from "node:crypto";
async function authorize(
  tx: AppTransactionClient,
  clubId: string,
  userId: string,
  permission: ClubPermission,
) {
  await lockOperationalClub(tx, clubId);
  const [member, user] = await Promise.all([
    tx.clubMember.findUnique({ where: { userId_clubId: { userId, clubId } } }),
    tx.user.findUnique({ where: { id: userId }, select: { disabledAt: true } }),
  ]);
  // A graduate kept as owner is handOverOnly here too (lib/graduate-access.ts).
  if (!user || user.disabledAt || !hasPermission(await graduateClubAccessOrNull(tx, member), permission))
    throw new ActionError("Settings access changed. Reload before editing.");
}
/** After commit: this club's page caches and the school-wide lists its Explore card is in. */
function invalidate(clubId: string) {
  revalidatePublicClub(clubId, { directory: true });
  revalidatePath(`/club/${clubId}`);
  revalidatePath(`/club/${clubId}/workspace`);
  revalidatePath("/", "layout");
}
/** The club's active questions as the editor and the form version read them, in form order. */
const activeQuestions = {
  where: { archivedAt: null },
  orderBy: [{ order: "asc" }, { id: "asc" }],
  select: {
    id: true,
    prompt: true,
    type: true,
    required: true,
    wordLimit: true,
    characterLimit: true,
    options: true,
    showIf: true,
  },
} satisfies Prisma.Club$questionsArgs;
export async function getApplicationSettings(clubId: string) {
  z.string().uuid().parse(clubId);
  await requireClubPermission(clubId, ["application.manage"]);
  const club = await prisma.club.findUniqueOrThrow({
    where: { id: clubId },
    select: {
      name: true,
      applicationOpen: true,
      applicationDeadline: true,
      applicationVersion: true,
      questions: activeQuestions,
    },
  });
  return { ...club, formVersion: applicationFormVersion(club.questions) };
}
async function saveApplicationSettingsCommand(input: unknown) {
  const data = boundedParse(applicationSettingsSchema, input);
  const { user } = await requireClubPermission(data.clubId, [
    "application.manage",
  ]);
  const result = await prisma.$transaction(
    async (tx) => {
      await authorize(tx, data.clubId, user.id, "application.manage");
      const club = await tx.club.findUniqueOrThrow({
        where: { id: data.clubId },
      });
      if (club.applicationVersion !== data.version)
        throw new ActionError(
          "Application configuration changed. Reload before saving.",
        );
      const current = await tx.applicationQuestion.findMany({
        where: { clubId: data.clubId, archivedAt: null },
        include: { _count: { select: { answers: true } } },
      });
      for (const q of data.questions) {
        if (
          (q.type === "MULTIPLE_CHOICE" || q.type === "MULTI_SELECT") &&
          q.options.length === 0 &&
          !current.some(
            (saved) =>
              saved.id === q.id &&
              saved.type === "MULTIPLE_CHOICE" &&
              saved.options.length === 0,
          )
        )
          throw new ActionError(
            "New multiple-choice questions need at least two distinct options.",
          );
      }
      // An id that is not one of the club's active questions but exists is a question this editor
      // still shows after it was replaced or removed (or another club's): never reuse it.
      const unknown = data.questions.map((q) => q.id).filter((id) => !current.some((saved) => saved.id === id));
      if (unknown.length && await tx.applicationQuestion.count({ where: { id: { in: unknown } } }))
        throw new ActionError(
          "A question in this form was replaced or removed since you opened it. Reload before saving.",
        );
      // An answered question never changes what it asks (trigger "ApplicationQuestion_answered_guard"):
      // a new prompt becomes a replacement question with a new id, and the answered one is archived
      // with its prompt and answers, so the student and reviewers still see what was answered.
      const replacements = new Map<string, string>();
      for (const q of data.questions) {
        const saved = current.find((x) => x.id === q.id);
        if (saved?._count.answers && saved.prompt !== q.prompt) replacements.set(q.id, randomUUID());
      }
      const keep = new Set(data.questions.map((q) => q.id));
      for (const q of current.filter((q) => !keep.has(q.id))) {
        // Retain answers and their original prompts. Never cascade away applicant history.
        if (q._count.answers)
          await tx.applicationQuestion.update({
            where: { id: q.id },
            data: { archivedAt: new Date() },
          });
        else await tx.applicationQuestion.delete({ where: { id: q.id } });
      }
      for (const [order, q] of data.questions.entries()) {
        const saved = current.find((x) => x.id === q.id);
        // A follow-up of a replaced choice question follows the replacement.
        const parent = (q.showIf as { questionId?: unknown } | null | undefined)?.questionId;
        const showIf = typeof parent === "string" && replacements.has(parent)
          ? { ...(q.showIf as object), questionId: replacements.get(parent) }
          : q.showIf;
        const fields = {
          prompt: q.prompt,
          type: q.type,
          required: q.required,
          wordLimit: q.type === "ESSAY" ? q.wordLimit : null,
          characterLimit: q.type === "SHORT_ANSWER" ? q.characterLimit : null,
          options: q.type === "MULTIPLE_CHOICE" || q.type === "MULTI_SELECT" ? q.options : [],
          showIf: showIf ?? Prisma.DbNull,
          order,
        };
        if (saved) {
          if (
            saved._count.answers &&
            (saved.type !== q.type ||
              JSON.stringify(saved.options) !== JSON.stringify(fields.options))
          )
            throw new ActionError(
              "A question with saved answers cannot change type or choices. Add a replacement question instead.",
            );
          const replacementId = replacements.get(q.id);
          if (replacementId) {
            await tx.applicationQuestion.update({
              where: { id: q.id },
              data: { archivedAt: new Date() },
            });
            await tx.applicationQuestion.create({
              data: { id: replacementId, clubId: data.clubId, replacesId: q.id, ...fields },
            });
          } else if (
            Object.entries(fields).some(
              ([key, value]) =>
                JSON.stringify(saved[key as keyof typeof saved] ?? null) !==
                JSON.stringify(value === Prisma.DbNull ? null : value),
            )
          )
            await tx.applicationQuestion.update({
              where: { id: q.id },
              data: fields,
            });
        } else
          await tx.applicationQuestion.create({
            data: { id: q.id, clubId: data.clubId, ...fields },
          });
      }
      await tx.club.update({
        where: { id: data.clubId },
        data: {
          applicationOpen: data.open,
          // Eastern Time, resolved the same way the editor shows it (never the server's zone).
          applicationDeadline: data.deadline ? deadlineInstant(data.deadline) : null,
          ...(data.deadline && data.deadlineTimezone ? { applicationDeadlineTimezone: data.deadlineTimezone } : {}),
          applicationVersion: { increment: 1 },
        },
      });
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: "club.application.configure",
          targetId: data.clubId,
          clubId: data.clubId,
          details: {
            questionCount: data.questions.length,
            replacedQuestions: replacements.size,
            open: data.open,
            version: data.version + 1,
          },
        },
      });
      // The saved questions, so the editor carries any replacement's new id into its next save.
      const questions = await tx.applicationQuestion.findMany({ ...activeQuestions, where: { clubId: data.clubId, archivedAt: null } });
      return { version: data.version + 1, formVersion: applicationFormVersion(questions), questions };
    },
    { timeout: 30000 },
  );
  invalidate(data.clubId);
  return result;
}
export async function getPipelineSettings(clubId: string) {
  z.string().uuid().parse(clubId);
  await requireClubPermission(clubId, ["recruitment.manage"]);
  return prisma.club.findUniqueOrThrow({
    where: { id: clubId },
    select: {
      pipelineVersion: true,
      pipelineRounds: {
        orderBy: [{ order: "asc" }, { id: "asc" }],
        select: {
          id: true,
          name: true,
          type: true,
          archivedAt: true,
          anonymousReview: true,
          configuration: true,
          _count: {
            select: {
              applications: true,
              interviewRooms: true,
              interviewRecords: true,
              votingSessions: true,
              scheduledBookings: true,
            },
          },
        },
      },
    },
  });
}
async function savePipelineSettingsCommand(input: unknown) {
  const data = boundedParse(pipelineSettingsSchema, input);
  const { user } = await requireClubPermission(data.clubId, [
    "recruitment.manage",
  ]);
  const result = await prisma.$transaction(
    async (tx) => {
      await authorize(tx, data.clubId, user.id, "recruitment.manage");
      const club = await tx.club.findUniqueOrThrow({
        where: { id: data.clubId },
      });
      if (club.pipelineVersion !== data.version)
        throw new ActionError("Recruiting pipeline changed. Reload before saving.");
      const current = await tx.pipelineRound.findMany({
        where: { clubId: data.clubId },
        include: {
          screeningRule: true,
          _count: {
            select: {
              applications: true,
              interviewRooms: true,
              interviewRecords: true,
              votingSessions: true,
              scheduledBookings: true,
              // Imported applications wait in their round: a round holding any is archived, never deleted.
              importedApplications: true,
              importedScores: true,
            },
          },
        },
      });
      // Never let a different round reuse a label and overwrite an evaluation.
      const historicalLabels = await tx.evaluation.findMany({
        where: { application: { clubId: data.clubId } },
        select: { round: true, roundId: true },
        distinct: ["round", "roundId"],
      });
      const historicalNames = new Set(
        historicalLabels.map((e) => e.round.toLowerCase()),
      );
      for (const proposed of data.rounds) {
        const named = current.find(
          (r) => r.name.toLowerCase() === proposed.name.toLowerCase(),
        );
        const historyConflict = historicalLabels.some(e =>
          e.round.toLowerCase() === proposed.name.toLowerCase() &&
          // Resolved history belongs to its stable round. Unresolved legacy
          // labels may retain their current owner, but cannot be reassigned.
          (e.roundId ? e.roundId !== proposed.id : named?.id !== proposed.id),
        );
        if ((named && named.id !== proposed.id) || historyConflict)
          throw new ActionError(
            "That round name belongs to existing review history. Choose a new name.",
          );
      }
      const keep = new Set(data.rounds.map((r) => r.id));
      for (const r of current.filter((r) => !r.archivedAt && !keep.has(r.id))) {
        if (
          await tx.application.count({
            where: {
              roundId: r.id,
              status: { notIn: [...finalRecruitmentStatuses] },
            },
          })
        )
          throw new ActionError(
            `Move active applicants out of ${r.name} before removing this round.`,
          );
        if (
          (await tx.interviewRoom.count({
            where: { roundId: r.id, isOpen: true },
          })) ||
          (await tx.votingSession.count({
            where: { roundId: r.id, state: { not: "COMPLETED" } },
          }))
        )
          throw new ActionError(
            `Close interview rooms and finish voting sessions before archiving ${r.name}.`,
          );
        if (
          Object.values(r._count).some(Boolean) ||
          (Array.isArray(r.interviewKit) && r.interviewKit.length > 0) ||
          r.bookingPublishedAt ||
          r.screeningRule ||
          historicalNames.has(r.name.toLowerCase())
        )
          await tx.pipelineRound.update({
            where: { id: r.id },
            data: { archivedAt: new Date() },
          });
        else await tx.pipelineRound.delete({ where: { id: r.id } });
      }
      for (const [order, r] of data.rounds.entries()) {
        const saved = current.find((x) => x.id === r.id);
        if (saved?.archivedAt)
          throw new ActionError("Archived rounds cannot be reused. Add a new round.");
        const fields = {
          name: r.name,
          type: r.type,
          order,
          configuration: r.configuration,
        };
        if (saved) {
          if (!isInterviewRecruitmentRound(r.type) && saved.type !== r.type && await tx.application.count({ where: { roundId: r.id, status: "INTERVIEWING" } }))
            throw new ActionError("Move interview applicants to a compatible round before changing this round type.");
          if (
            saved.type !== r.type &&
            (saved._count.interviewRooms ||
              saved._count.interviewRecords ||
              saved._count.scheduledBookings ||
              (Array.isArray(saved.interviewKit) && saved.interviewKit.length > 0) ||
              saved.bookingPublishedAt ||
              saved._count.votingSessions)
          )
            throw new ActionError(
              `The type of ${saved.name} is protected by its interview or voting history.`,
            );
          // roundId is canonical. Evaluation.round is immutable historical evidence,
          // including legacy evaluations whose stable relationship is unresolved.
          await tx.pipelineRound.update({
            where: { id: r.id },
            data: {
              ...fields,
              configuration: {
                ...(saved.configuration as object),
                ...r.configuration,
              },
            },
          });
        } else
          await tx.pipelineRound.create({
            data: { id: r.id, clubId: data.clubId, ...fields },
          });
      }
      await tx.club.update({
        where: { id: data.clubId },
        data: { pipelineVersion: { increment: 1 } },
      });
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: "club.pipeline.configure",
          targetId: data.clubId,
          clubId: data.clubId,
          details: {
            rounds: data.rounds.map((r) => ({
              id: r.id,
              name: r.name,
              type: r.type,
            })),
            version: data.version + 1,
          },
        },
      });
      return { version: data.version + 1 };
    },
    { timeout: 30000 },
  );
  invalidate(data.clubId);
  return result;
}
async function saveClubPreferencesCommand(input: unknown) {
  const data = z
    .object({
      clubId: z.string().uuid(),
      isDiscoverable: z.boolean().optional(),
      invitationEmailEnabled: z.boolean().optional(),
    })
    .strict()
    .parse(input);
  const { user } = await requireClubPermission(data.clubId, ["club.settings"]);
  await prisma.$transaction(async (tx) => {
    await authorize(tx, data.clubId, user.id, "club.settings");
    const { clubId, ...fields } = data;
    await tx.club.update({ where: { id: clubId }, data: fields });
    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: "club.preferences.configure",
        targetId: clubId,
        clubId,
        details: fields,
      },
    });
  });
  invalidate(data.clubId);
}

/** The club's leader-facing applicant profile fields, normalized to the shared defaults. */
export async function getProfileFieldVisibility(clubId: string) {
  z.string().uuid().parse(clubId);
  await requireClubPermission(clubId, ["club.settings"]);
  const club = await prisma.club.findUniqueOrThrow({ where: { id: clubId }, select: { profileFieldVisibility: true } });
  return { fields: normalizeProfileFieldVisibility(club.profileFieldVisibility) };
}

async function saveProfileFieldVisibilityCommand(input: unknown) {
  const data = saveProfileFieldVisibilityInput.parse(input);
  const { user } = await requireClubPermission(data.clubId, ["club.settings"]);
  const fields = normalizeProfileFieldVisibility(data.fields);
  await prisma.$transaction(async (tx) => {
    await authorize(tx, data.clubId, user.id, "club.settings");
    const club = await tx.club.findUniqueOrThrow({ where: { id: data.clubId }, select: { profileFieldVisibility: true } });
    const current = normalizeProfileFieldVisibility(club.profileFieldVisibility);
    // An identical retry is accepted; a change made by another leader since loading is not.
    if (!sameProfileFieldVisibility(current, normalizeProfileFieldVisibility(data.expected)) && !sameProfileFieldVisibility(current, fields))
      throw new ActionError("Profile field settings changed. Reload before editing.");
    await tx.club.update({ where: { id: data.clubId }, data: { profileFieldVisibility: fields } });
    await tx.auditLog.create({
      data: { actorId: user.id, action: "club.profile_fields.configure", targetId: data.clubId, clubId: data.clubId, details: fields },
    });
  });
  invalidate(data.clubId);
  return { fields };
}

export async function saveClubPreferences(...args: Parameters<typeof saveClubPreferencesCommand>) {
  return actionResult(() => saveClubPreferencesCommand(...args), "saveClubPreferences")
}

export async function saveApplicationSettings(...args: Parameters<typeof saveApplicationSettingsCommand>) {
  return actionResult(() => saveApplicationSettingsCommand(...args), "saveApplicationSettings")
}

export async function savePipelineSettings(...args: Parameters<typeof savePipelineSettingsCommand>) {
  return actionResult(() => savePipelineSettingsCommand(...args), "savePipelineSettings")
}

export async function saveProfileFieldVisibility(...args: Parameters<typeof saveProfileFieldVisibilityCommand>) {
  return actionResult(() => saveProfileFieldVisibilityCommand(...args), "saveProfileFieldVisibility")
}
