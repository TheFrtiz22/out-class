import { profilePhotoSource } from "@/lib/profile-photo";
import { supportedGpa } from "@/lib/student-profile";
import { recruitmentProfile, academicYear, type RecruitmentProfile } from "@/lib/recruitment-profile";
import type { Prisma } from "@prisma/client";
export type ReviewApplication = Prisma.ApplicationGetPayload<{
  include: {
    student: {
      include: { studentProfile: { include: { experiences: true } } };
    };
    evaluations: true;
    answers: { include: { question: true } };
    bookings: { include: { slot: true } };
  };
}>;
export type LeaderReviewApplication = Omit<ReviewApplication, "student"> & { student: Omit<ReviewApplication["student"], "studentProfile"> & { studentProfile: RecruitmentProfile | null } };
export function identifiedApplication(app: ReviewApplication, genderVisible = false, photoMode?: "crm"): LeaderReviewApplication {
  return { ...app, student: { id: app.student.id, email: app.student.email, role: app.student.role, createdAt: app.student.createdAt, disabledAt: app.student.disabledAt, timezone: null, studentProfile: app.student.studentProfile ? { ...recruitmentProfile(app.student.studentProfile, genderVisible), headshotUrl: profilePhotoSource(app.student.studentProfile.headshotUrl, { clubId: app.clubId, applicationId: app.id, ...(photoMode ? { mode: photoMode } : {}) }) ?? null } : null } };
}
/** Allowlist projection: never spread applicant/profile/free-text fields into anonymous payloads. */
export function anonymousApplicantLabel(applicationId: string) {
  return `Applicant ${applicationId.replaceAll("-", "").slice(-10).toUpperCase()}`;
}
/** Same anonymous list identity for detail and narrow summary reads. */
export function anonymousListProfile(applicationId: string, p: (({ academicYear: string } | { gradYear: number; transferStudent?: boolean }) & { gpa?: number | null; satScore?: number | null; actScore?: number | null }) | null) {
  return { firstName: "Applicant", lastName: anonymousApplicantLabel(applicationId).slice("Applicant ".length), major: "",
    academicYear: p ? ("academicYear" in p ? p.academicYear : academicYear(p)) : "Year unavailable",
    gpa: supportedGpa(p?.gpa), satScore: p?.satScore ?? null, actScore: p?.actScore ?? null };
}

export function anonymousApplication(
  app: ReviewApplication | LeaderReviewApplication,
  genderVisible = false,
): LeaderReviewApplication {
  const p = app.student.studentProfile;
  const summary = anonymousListProfile(app.id, p);
  return {
    id: app.id,
    clubId: app.clubId,
    roundId: app.roundId,
    status: app.status,
    decisionVersion: 0,
    decisionStateRevision: 0,
    recruitmentCycleId: null,
    studentId: `anonymous-${app.id}`,
    submittedAt: null,
    formVersion: null,
    anonymousReviewText: null,
    student: {
      id: `anonymous-${app.id}`,
      email: "",
      role: "STUDENT",
      createdAt: new Date(0),
      disabledAt: null,
      timezone: null,
      studentProfile: {
        id: `anonymous-${app.id}`,
        userId: `anonymous-${app.id}`,
        firstName: summary.firstName,
        lastName: summary.lastName,
        computingId: "",
        scholarStatus: null,
        major: summary.major,
        academicYear: summary.academicYear,
        gender: genderVisible ? p?.gender ?? null : null,
        gpa: summary.gpa,
        satScore: summary.satScore,
        actScore: summary.actScore,
        actEnglish: p?.actEnglish ?? null,
        actMath: p?.actMath ?? null,
        actReading: p?.actReading ?? null,
        actScience: p?.actScience ?? null,
        bio: app.anonymousReviewText
          ? `Manager-reviewed anonymous content:\n${app.anonymousReviewText}`
          : "Anonymous review: unstructured text, files, contact details, and appointments are withheld to protect identity. No manager-reviewed anonymous content has been prepared yet.",
        linkedinUrl: null,
        resumeUrl: null,
        headshotUrl: null,
        experiences: [],
      },
    },
    answers: [],
    bookings: [],
    evaluations: app.evaluations.map((e) => ({
      id: e.id,
      applicationId: app.id,
      interviewerId: e.interviewerId,
      round: e.round,
      score: e.score,
      // The category breakdown stays private in anonymous review, like notes.
      rubricScores: null,
      notes: null,
      applicantQuestions: null,
      roundId: null,
      submittedAt: null,
      createdAt: new Date(0),
    })),
  };
}

/** Defense in depth, not an automatic de-identification guarantee. A manager must review context. */
export function validateAnonymousText(
  text: string,
  identity: {
    email: string;
    studentProfile: {
      firstName: string;
      lastName: string;
      computingId: string;
    } | null;
  },
) {
  if (/@|https?:|www\.|linkedin|\b(?:\+?\d[\s().-]*){7,}\b/i.test(text))
    throw new Error(
      "Remove contact details, links, and identifying numbers from the anonymous content.",
    );
  const tokens = [
    identity.email,
    identity.studentProfile?.firstName,
    identity.studentProfile?.lastName,
    identity.studentProfile?.computingId,
  ].filter((v): v is string => !!v);
  const words = text.toLocaleLowerCase().split(/[^\p{L}\p{N}_]+/u);
  if (
    tokens.some((token) =>
      token
        .toLocaleLowerCase()
        .split(/[^\p{L}\p{N}_]+/u)
        .some((part) => part && words.includes(part)),
    )
  )
    throw new Error(
      "Remove applicant names and identifiers from the anonymous content.",
    );
}
