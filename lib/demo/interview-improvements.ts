import type { DemoState } from "./seed";
import { sampleInterviewKit, emptyInterviewDraft } from "@/lib/interview-kits";
import { snapshotSubmittedQuestions } from "@/lib/interview-review-summary";
import { demoAnswer } from "./content";
/** Answers for an added fixture application, so every applicant has a real file to review. */
function fixtureAnswers(s: DemoState, appId: string, seed: number) {
  const club = s.clubs[0];
  return club.questions.map((q, j) => ({ id: `${appId}-answer-${j}`, applicationId: appId, questionId: q.id, response: demoAnswer({ type: q.type, order: j }, club, seed + j) }));
}
/** Added interview rounds go before the final decision, and the list stays in pipeline order. */
function insertBeforeFinal(club: DemoState["clubs"][number], round: DemoState["clubs"][number]["rounds"][number]) {
  const final = club.rounds.find(r => r.name === "Final Decision");
  if (final) { round.order = final.order; for (const r of club.rounds) if (r.order >= round.order) r.order++; }
  club.rounds.push(round);
  club.rounds.sort((a, b) => a.order - b.order);
}
const id = (n: number) => `de000000-0000-4000-8000-${String(9900000 + n).padStart(12,"0")}`;
export function ensureInterviewImprovements(s: DemoState) {
  const f = s.interviewFoundation;
  f.assignmentNotices ??= [];
  if (f.improvementsSeeded) return;
  const seededAt = new Date(`${s.anchor}T12:00:00Z`);
  const club = s.clubs[0], members = s.memberships.filter(m => m.clubId === club.id), owner = members.find(m => m.isOwner), peer = members.find(m => !m.isOwner);
  const first = club.rounds.find(r => r.name === "Round 1"), interview = club.rounds.find(r => r.name === "Interview");
  if (!owner || !peer || !first || !interview) return;
  let second = club.rounds.find(r => r.name === "Round 2");
  if (!second) { const order = interview.order + 1; for (const r of club.rounds) if (r.order >= order) r.order++; second = { ...structuredClone(interview), id: id(1), name: "Round 2", order, configuration: { instructions: "A 35-minute conversation with two members. Bring one idea you would want to work on.", duration: 35 } }; club.rounds.push(second); club.rounds.sort((a, b) => a.order - b.order); }
  const base = s.applications.find(a => a.clubId === club.id)!;
  const free = s.students.filter(u => !members.some(m => m.userId === u.id) && !s.applications.some(a => a.clubId === club.id && a.studentId === u.id)).slice(-3);
  if (free.length < 3) return;
  free.forEach((student, index) => {
    const appId = id(10 + index); if (s.applications.some(a => a.id === appId)) return;
    const round = index === 0 ? second! : interview;
    const app: DemoState["applications"][number] = { ...structuredClone(base), id: appId, studentId: student.id, roundId: round.id, status: "INTERVIEWING" as const, anonymousReviewText: null, answers: fixtureAnswers(s, appId, 11 + index * 5), evaluations: [], submittedAt: seededAt };
    s.applications.push(app);
    for (const m of [owner,peer]) f.assignments.push({ applicationId: appId, roundId: round.id, memberId: m.id, revokedAt: null });
    const reviewRound = index === 0 ? first : round;
    for (const [reviewerIndex, m] of [owner,peer].entries()) {
      if (index === 2 && reviewerIndex === 1) continue;
      const score = reviewerIndex === 0 ? 8 : 7.5, at = new Date(seededAt.getTime() - 86400000);
      const draft = { ...structuredClone(emptyInterviewDraft), score, postInterview: true, additionalNotes: "Weighed the evidence well and talked through the trade-offs.", applicantQuestions: "Asked about the weekly learning schedule.", completedQuestionIds: [sampleInterviewKit()[0].id], questionNotes: [{ questionId: sampleInterviewKit()[0].id, notes: "Explained what changed their original hypothesis." }] };
      const record = { id: id(20+index*2+reviewerIndex), applicationId: appId, interviewerId: m.id, roundId: reviewRound.id, clubId: club.id, anonymousReview: false, revision: 1, questions: sampleInterviewKit(), draft, completedAt: at.toISOString(), submittedQuestions: snapshotSubmittedQuestions(sampleInterviewKit(),draft) };
      s.interviews.push(record);
      app.evaluations.push({ id: id(30+index*2+reviewerIndex), applicationId: appId, interviewerId: m.id, roundId: reviewRound.id, round: reviewRound.name, score, notes: draft.additionalNotes, applicantQuestions: draft.applicantQuestions, submittedAt: at, createdAt: at });
    }
    f.assignmentNotices!.push({ id: id(40+index), memberId: owner.id, applicationId: appId, roundId: round.id, key: `fixture:${appId}`, title: "Interview assignment", createdAt: seededAt.toISOString() });
  });
  f.improvementsSeeded = true;
}
export function demoAssignmentNotice(s: DemoState, a: DemoState["interviewFoundation"]["assignments"][number], cancelled: boolean) {
  const f = s.interviewFoundation; f.assignmentNotices ??= [];
  const key = `${a.applicationId}:${a.roundId}:${a.memberId}:${a.bookingId || a.notificationVersion || 0}:${cancelled}`;
  if (f.assignmentNotices.some(n => n.key === key)) return;
  f.assignmentNotices.push({ id: crypto.randomUUID(), memberId: a.memberId, applicationId: a.applicationId, roundId: a.roundId, key, title: cancelled ? "Interview assignment changed" : "Interview assignment", createdAt: new Date().toISOString() });
}

/** One additive fixture migration. Never reset a saved interview or personal draft. */
export function ensureInterviewRoomEntries(s: DemoState) {
  if (s.interviewFoundation.roomEntrySeeded) return;
  const club = s.clubs[0], owner = s.memberships.find(m => m.clubId === club.id && m.isOwner && m.status === "ACTIVE");
  if (!owner) return;
  const template = club.rounds.find(r => r.name === "Interview"), base = s.applications.find(a => a.clubId === club.id);
  if (!template || !base) return;
  const free = s.students.filter(u => u.id !== owner.userId && !s.applications.some(a => a.clubId === club.id && a.studentId === u.id)).slice(0, 2);
  for (const [index, student] of free.entries()) {
    let round = club.rounds.find(r => r.id === id(90 + index));
    if (!round) { round = { ...structuredClone(template), id: id(90 + index), name: index ? "Group discussion" : "Case interview", order: 0 }; insertBeforeFinal(club, round); }
    let app = s.applications.find(a => a.id === id(80 + index));
    if (!app) { app = { ...structuredClone(base), id: id(80 + index), studentId: student.id, roundId: round.id, status: "INTERVIEWING", answers: fixtureAnswers(s, id(80 + index), 23 + index * 3), evaluations: [], submittedAt: new Date(`${s.anchor}T12:00:00Z`) }; s.applications.push(app); }
    const start = new Date(`${s.anchor}T17:00:00Z`); start.setUTCDate(start.getUTCDate() + 2 + index);
    const roomId = id(100 + index), slotId = id(110 + index), emptySlot = id(120 + index);
    const room = { id: roomId, clubId: club.id, roundId: round.id, name: index ? "Discussion room" : "Case room", location: index ? "Clemons Library 202" : "Shannon Library 220", kind: "IN_PERSON", timezone: "America/New_York", duration: 20, buffer: 5, isOpen: true, panelMemberIds: [owner.id], approvedPanelMemberIds: [owner.id], panelApprovedBy: owner.userId, slots: [{ id: slotId, startTime: start.toISOString(), endTime: new Date(+start + 1200000).toISOString(), capacity: 1, booked: 1 }, { id: emptySlot, startTime: new Date(+start + 1800000).toISOString(), endTime: new Date(+start + 3000000).toISOString(), capacity: 1, booked: 0 }] };
    if (!s.interviewRooms.some(r => r.id === roomId)) s.interviewRooms.push(room);
    const p = s.students.find(u => u.id === app.studentId)?.profile;
    if (!s.roomBookings.some(b => b.id === id(130 + index))) s.roomBookings.push({ id: id(130 + index), applicationId: app.id, slotId, roomId, roundId: round.id, candidate: p ? `${p.firstName} ${p.lastName}` : "Applicant", startTime: room.slots[0].startTime, endTime: room.slots[0].endTime, location: room.location });
    if (!s.slots.some(slot => slot.id === id(130 + index))) s.slots.push({ id: id(130 + index), clubId: club.id, applicationId: app.id, interviewerId: owner.id, startTime: start, endTime: new Date(+start + 1200000), location: room.location });
    if (!s.interviewFoundation.assignments.some(a => a.applicationId === app.id && a.roundId === round.id && a.memberId === owner.id)) s.interviewFoundation.assignments.push({ applicationId: app.id, roundId: round.id, memberId: owner.id, revokedAt: null });
  }
  s.interviewFoundation.roomEntrySeeded = true;
}
