/**
 * Made-up clubs and students for the store screenshots (README.md here). No real club, person or
 * university: the listing names no school. Keyed by mobile API operation, in the shapes the app reads
 * (src/lib/types.ts). `import type` only, so Node runs this file without a build step.
 */
import type { InterviewEntry } from "../src/components/leader/interviews";
import type { RoomSnapshot } from "../src/components/voting/room";
import type {
  AgendaEvent, ApplicantSchedule, ApplicationsView, CalendarView, ClubDirectory, HomeApplication, HomeView, InboxRows, Me, Meeting, Membership,
  MyApplicationSummary, PublicClub, StudentApplication, TaskNotification,
} from "../src/lib/types";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const ids = {
  user: uuid(1), consulting: uuid(11), outdoors: uuid(12), debate: uuid(13), robotics: uuid(14), singers: uuid(15), investment: uuid(16), film: uuid(17), service: uuid(18),
  draft: uuid(21), submitted: uuid(22), interview: uuid(23), round: uuid(31), interviewRound: uuid(32), meeting: uuid(41), voting: uuid(51), candidate: uuid(61), question: (n: number) => uuid(70 + n), slot: (n: number) => uuid(100 + n),
};

/** An Eastern wall-clock time `days` from today (the app shows Eastern). */
function eastern(days: number, hour: number, minute = 0): Date {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
  const guess = new Date(`${today}T00:00:00Z`);
  guess.setUTCDate(guess.getUTCDate() + days);
  guess.setUTCHours(hour, minute);
  const shown = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }).format(guess);
  return new Date(+guess + ((guess.getUTCHours() - Number(shown) + 24) % 24) * 3_600_000);
}
const iso = (days: number, hour: number, minute = 0) => eastern(days, hour, minute).toISOString();
const label = (date: Date, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", ...options }).format(date);

type ClubSeed = { id: string; name: string; initials: string; color: string; category: string; pitch: string; open?: number; members: number; commitment: string };
const clubs: ClubSeed[] = [
  { id: ids.consulting, name: "Northstar Consulting", initials: "NC", color: "#0F2E56", category: "Consulting", pitch: "Student teams solving real problems for local nonprofits.", open: 8, members: 48, commitment: "4-6 hours a week" },
  { id: ids.robotics, name: "Circuit Robotics", initials: "CR", color: "#B4451F", category: "Engineering", pitch: "Design, build and compete with a new robot every year.", open: 9, members: 62, commitment: "5-8 hours a week" },
  { id: ids.debate, name: "Open Floor Debate", initials: "OF", color: "#5B3A8C", category: "Academic", pitch: "Weekly practice rounds and travel tournaments for every level.", open: 12, members: 35, commitment: "3-5 hours a week" },
  { id: ids.outdoors, name: "Trailhead Outdoors", initials: "TO", color: "#2F6B3C", category: "Recreation", pitch: "Hikes, climbs and paddles nearly every weekend.", open: 20, members: 140, commitment: "Come when you can" },
  { id: ids.singers, name: "The Lanterns A Cappella", initials: "TL", color: "#9A6A12", category: "Performing Arts", pitch: "Twelve voices, two concerts and one very old van.", open: 14, members: 12, commitment: "6 hours a week" },
  { id: ids.investment, name: "Harbor Investment Group", initials: "HI", color: "#1F5E73", category: "Finance", pitch: "Learn to research and pitch a stock from the ground up.", open: 10, members: 40, commitment: "3-5 hours a week" },
  { id: ids.film, name: "Second Reel Film Society", initials: "SR", color: "#7A2E46", category: "Arts & Media", pitch: "We make short films and screen everyone else's.", open: 11, members: 54, commitment: "2-4 hours a week" },
  { id: ids.service, name: "Neighbors Service Corps", initials: "NS", color: "#3E5C8A", category: "Service", pitch: "Tutoring, food drives and weekend builds.", open: 16, members: 88, commitment: "2 hours a week" },
];
const seed = (id: string) => clubs.find(club => club.id === id)!;

const publicClub = (club: ClubSeed): PublicClub => ({
  id: club.id, name: club.name, logoText: club.initials, logoUrl: null, bannerUrl: null, color: club.color, category: club.category, pitch: club.pitch,
  description: club.pitch, tags: [], acceptanceRate: null, aumValue: null, timeCommitment: null, source: "database",
  marketing: {
    memberCount: club.members, showMembers: true, commitment: club.commitment,
    benefits: ["Mentorship from older members", "Weekly workshops", "End-of-term showcase"],
    sections: [
      { title: "About us", kind: "about", visible: true, body: `${club.pitch} New members join a small team in their first week, with an experienced lead to help them settle in. No experience is needed.`, cards: [] },
      { title: "How joining works", kind: "recruitment", visible: true, body: "Send a short written application, then meet two of our members for a relaxed 20-minute conversation.", cards: [] },
    ],
    faqs: [{ question: "Do I need experience?", answer: "No. We teach what you need in the first month." }],
  },
  claimed: true, directorySource: null, applicationAvailable: club.open !== undefined,
  applicationDeadline: club.open === undefined ? null : iso(club.open, 23, 59),
  rounds: club.open === undefined ? [] : [{ id: ids.round, name: "Written application", order: 1 }, { id: ids.interviewRound, name: "Interview", order: 2 }],
  requirements: [], publicEvents: [{ id: uuid(80), title: "Information session", date: iso(6, 18), endDate: iso(6, 19), location: "Student Center, Room 204", description: null }],
});
const directory: ClubDirectory = { clubs: clubs.map(publicClub) };

const membership = (n: number, id: string, extra: Partial<Membership>): Membership => {
  const club = seed(id);
  return { id: uuid(200 + n), clubId: id, accessRole: "MEMBER", role: "MEMBER", title: null, status: "ACTIVE", alumniSince: null, isOwner: false, permissions: [],
    club: { id, slug: club.name.toLowerCase().replace(/[^a-z]+/g, "-"), name: club.name, shortName: null, color: club.color, logoUrl: null, category: club.category }, ...extra };
};
const leading = membership(1, ids.outdoors, { accessRole: "OWNER", role: "PRESIDENT", title: "President", isOwner: true, permissions: ["meetings.attendance", "meetings.manage", "applications.review", "decisions.start", "decisions.vote", "tasks.manage"] });
const profile: Me["profile"] = { id: uuid(2), firstName: "Avery", lastName: "Collins", computingId: null, major: "Economics", gradYear: 2029, graduatedAt: null, graduationConfirmedAt: null, pronouns: null, phone: null, bio: null, linkedinUrl: null, resumeUrl: null, headshotUrl: null, gpa: null, postGradEmployer: null, postGradRole: null };
const me: Me & { applications: MyApplicationSummary[] } = {
  id: ids.user, email: "avery@example.edu", role: "STUDENT", profile, memberships: [leading, membership(2, ids.film, {}), membership(3, ids.service, {})], adminRoles: [leading],
  applications: [{ id: ids.draft, clubId: ids.consulting, roundId: ids.round, status: "DRAFTING" }, { id: ids.submitted, clubId: ids.investment, roundId: ids.round, status: "SUBMITTED" }, { id: ids.interview, clubId: ids.debate, roundId: ids.interviewRound, status: "INTERVIEWING" }],
};

const event = (n: number, clubId: string, type: string, title: string, day: number, hour: number, minutes: number, location: string, extra: Partial<AgendaEvent> = {}): AgendaEvent => {
  const start = eastern(day, hour), club = seed(clubId);
  return { id: `meeting-${uuid(300 + n)}`, clubId, startTime: start.toISOString(), endTime: new Date(+start + minutes * 60_000).toISOString(), date: new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(start),
    day: Number(label(start, { day: "numeric" })), time: label(start, { hour: "numeric", minute: "2-digit" }), title, club: club.name, color: club.color, type, location, durationMinutes: minutes, ...extra };
};
const deadline = event(9, ids.consulting, "Deadline", "Northstar Consulting application due", 8, 23, 0, "", { startTime: iso(8, 23, 59), endTime: iso(8, 23, 59), time: "11:59 PM" });
const agenda: AgendaEvent[] = [
  event(1, ids.film, "Other", "Screening night", 1, 19, 90, "Library Theater", { response: "GOING" }),
  event(2, ids.outdoors, "Other", "Trip planning meeting", 5, 18, 60, "Student Center, Room 110"),
  event(3, ids.consulting, "Interest Meeting", "Information session", 6, 18, 60, "Student Center, Room 204", { response: "GOING" }),
  event(4, ids.debate, "Interview", "Interview: Open Floor Debate", 7, 15, 20, "Hall B, Room 12", { bookingSlotId: ids.slot(1), applicationId: ids.interview }),
  event(5, ids.service, "Other", "Community food drive", 4, 10, 120, "Community Pantry"),
  event(6, ids.outdoors, "Other", "Sunrise ridge hike", 3, 7, 240, "Meet at the North Gate", { response: "GOING" }),
  deadline,
  event(7, ids.film, "Other", "Editing workshop", 9, 19, 60, "Media Lab"),
].sort((a, b) => a.startTime.localeCompare(b.startTime));

const homeApplication = (id: string, clubId: string, status: string, statusLabel: string, extra: Partial<HomeApplication> = {}): HomeApplication =>
  ({ id, clubId, name: seed(clubId).name, color: seed(clubId).color, logoUrl: null, status, statusCode: status.toLowerCase(), statusLabel, draft: status === "DRAFTING", closed: false, intakeClosed: false, ...extra });
const homeApplications = [
  homeApplication(ids.draft, ids.consulting, "DRAFTING", "Draft", { responsesSaved: 2, deadline }),
  homeApplication(ids.interview, ids.debate, "INTERVIEWING", "Interview"),
  homeApplication(ids.submitted, ids.investment, "SUBMITTED", "Submitted"),
];
const task: TaskNotification = { id: uuid(400), clubId: ids.film, club: seed(ids.film).name, color: seed(ids.film).color, logoUrl: null, title: "Pick your crew for the winter short", preview: "Choose the role you'd like on set.", urgent: false, read: false, createdAt: iso(-1, 12), cta: "Open task", taskHref: `/tasks?clubId=${ids.film}`, taskActivity: { assignmentId: uuid(401), dueAt: iso(4, 20), needsSubmission: true } };
const home: HomeView = { generatedAt: new Date().toISOString(), applications: homeApplications, agenda, agendaCount: agenda.length, nextAction: { kind: "application", application: homeApplications[0]! }, tasks: [task], unread: 2, inboxUnread: 2 };
const calendar: CalendarView = { generatedAt: new Date().toISOString(), events: agenda };

const questions = [
  { id: ids.question(1), prompt: "Why do you want to join Northstar?", type: "ESSAY", required: true, options: null, wordLimit: 200 },
  { id: ids.question(2), prompt: "Which kind of project interests you most?", type: "MULTIPLE_CHOICE", required: true, options: ["Community health", "Education", "Small business"], wordLimit: null },
  { id: ids.question(3), prompt: "Tell us about a time you worked on a team.", type: "ESSAY", required: true, options: null, wordLimit: 200 },
];
const application = (id: string, clubId: string, status: string, statusLabel: string, stage: StudentApplication["stage"], extra: Partial<StudentApplication> = {}): StudentApplication => ({
  id, clubId, status, statusCode: status.toLowerCase(), statusLabel, stage, submittedAt: status === "DRAFTING" ? null : iso(-6, 14), decision: false, attention: status !== "SUBMITTED", nextStep: "The club is reviewing your application.",
  intakeClosed: false, deadlineLabel: null, submittedLabel: status === "DRAFTING" ? null : label(eastern(-6, 14), { month: "short", day: "numeric" }), progress: { completed: 3, total: 3, percent: 100, ready: true }, interview: null,
  statusProgress: { stages: [{ id: "SUBMITTED", name: "Submitted" }, { id: "IN_REVIEW", name: "In review" }, { id: "INTERVIEWING", name: "Interview" }, { id: "DECIDED", name: "Decision" }], current: status === "DRAFTING" ? "SUBMITTED" : status, previous: [] },
  history: [], recruitmentOffer: null, offerStatus: null, decisionLetters: [], attachments: {}, testRequirementLabel: "", profileNote: null,
  club: { name: seed(clubId).name, color: seed(clubId).color, logoUrl: null, applicationOpen: true, applicationDeadline: iso(8, 23, 59), testRequirement: "NONE", questions }, round: { id: ids.round, name: "Written application", order: 1 }, answers: [], ...extra,
});
const applications: StudentApplication[] = [
  application(ids.draft, ids.consulting, "DRAFTING", "Draft", "drafts", {
    nextStep: "Finish your answers and submit.", deadlineLabel: `${label(eastern(8, 23), { weekday: "long", month: "long", day: "numeric" })} at 11:59 PM`, progress: { completed: 2, total: 3, percent: 67, ready: false, nextQuestionId: ids.question(3) },
    answers: [
      { questionId: ids.question(1), response: "Last summer I helped a food pantry move its sign-up sheet online, and the line got shorter the same week. I'd like to do more of that: small, practical changes that make a group's work easier. Northstar's nonprofit projects are the closest thing I've found on campus." },
      { questionId: ids.question(2), response: "Community health" },
    ],
  }),
  application(ids.submitted, ids.investment, "SUBMITTED", "Submitted", "in-review"),
  application(ids.interview, ids.debate, "INTERVIEWING", "Interview", "interviews", { nextStep: "Pick an interview time.", round: { id: ids.interviewRound, name: "Interview", order: 2 } }),
];
const applicationsView: ApplicationsView = {
  generatedAt: new Date().toISOString(), userId: ids.user, alumni: false, alumniRefusals: { respond: "", book: "" }, initialStage: "drafts", applications,
  stages: [{ id: "drafts", label: "Drafts", count: 1 }, { id: "in-review", label: "In review", count: 1 }, { id: "interviews", label: "Interviews", count: 1 }, { id: "decisions", label: "Decisions", count: 0 }],
};

const slot = (n: number, day: number, hour: number, minute: number) => ({ id: ids.slot(n), startTime: iso(day, hour, minute), endTime: new Date(+eastern(day, hour, minute) + 20 * 60_000).toISOString(), capacity: 1, booked: 0 });
const schedule: ApplicantSchedule = {
  applicationId: ids.interview, clubName: seed(ids.debate).name, roundName: "Interview", booking: null, publicationState: "PUBLISHED", allowCancellation: true, allowRescheduling: true, conflictingTimes: 0,
  rooms: [{ id: uuid(90), name: "Hall B, Room 12", location: "Hall B, Room 12", kind: "IN_PERSON", duration: 20, isOpen: true, slots: [slot(1, 7, 15, 0), slot(2, 7, 15, 30), slot(3, 7, 16, 0), slot(4, 7, 16, 30), slot(5, 8, 11, 0), slot(6, 8, 11, 30), slot(7, 8, 13, 0), slot(8, 9, 14, 0)] }],
};

const meeting: Meeting = { id: ids.meeting, clubId: ids.outdoors, title: "Trip planning meeting", description: null, date: new Date(Date.now() - 10 * 60_000).toISOString(), endDate: new Date(Date.now() + 50 * 60_000).toISOString(), location: "Student Center, Room 110", audience: "MEMBERS", isPublic: false, agenda: null, recap: null, resources: null, revision: 1, club: { name: seed(ids.outdoors).name } };
const people = ["Jordan Ellis", "Sam Rivera", "Priya Nair", "Noah Bennett", "Lena Fischer", "Theo Park", "Maya Okafor", "Eli Santos"];
const attendance = Array.from({ length: 34 }, (_, index) => ({ id: uuid(500 + index), checkedInAt: new Date(Date.now() - index * 9_000).toISOString(), name: people[index % people.length]! }));

const votingRoom: RoomSnapshot = {
  id: ids.voting, clubId: ids.film, cycleId: null, roundId: ids.interviewRound, revision: 14, status: "OPEN", meeting: { name: "New member vote", plannedAt: new Date().toISOString(), location: null, status: "LIVE" },
  currentApplicantId: ids.candidate, passNumber: 1, ballotsReceived: 17, finalizedAt: null, targetSummary: { pass: { kind: "ROUND", label: "Advance to Final round" }, decisions: { pass: 4, hold: 1, notPass: 1, unreviewed: 6, total: 12 } },
  permissions: { leader: false, voter: true, observer: false, canEnd: false, canFinalize: false, canCorrect: false, canDecideWithoutVote: false }, outcomes: [],
  history: [{ number: 1, status: "OPEN", candidates: Array.from({ length: 12 }, (_, index) => ({ applicationId: index === 6 ? ids.candidate : uuid(600 + index), position: index, ballotState: index < 6 ? "CONFIRMED" : index === 6 ? "OPEN" : "PENDING", outcome: index < 6 ? "ACCEPT" as const : "UNREVIEWED" as const, ownBallot: null })) }],
  roundName: "Interview", cycleName: "Spring", nextRoundName: null, undo: null, rule: { mode: "MAJORITY", description: "A simple majority advances." }, ruleResult: null, accessVersion: "v1", ownApplicant: false, joinedSelf: true,
  participation: { voted: 17, eligible: 26 }, votingPaused: false, viewedAt: new Date().toISOString(), viewToken: null, electorateChange: null, joinedParticipants: [],
};
const presentation = { slide: {
  name: "Jordan Ellis", anonymous: false, photo: null, showPhoto: true, profile: [{ field: "major", text: "Media Studies" }, { field: "year", text: "First year", accent: true }],
  facts: [{ field: "score", label: "Average score", value: "8.6", unit: "/10", meta: ["3 reviews"] }, { field: "events", label: "Events attended", value: "4", meta: [] }],
  notes: [{ key: "n1", label: "Interview notes", paragraphs: [{ text: "Came with a clear idea for a five-minute documentary and asked thoughtful questions about how crews are chosen." }] }],
} };

const inbox: InboxRows = { nextCursor: null, unread: 2, items: [
  { id: uuid(700), clubId: ids.debate, type: "INTERVIEW", title: "Pick your interview time", body: "Interview times are open. Choose one that works for you.", href: "/applications", readAt: null, archivedAt: null, createdAt: iso(-1, 15), club: { name: seed(ids.debate).name, color: seed(ids.debate).color, logoUrl: null } },
  { id: uuid(701), clubId: ids.outdoors, type: "ANNOUNCEMENT", title: "Sunrise hike: bring layers", body: "It will be cold at the top.", href: null, readAt: null, archivedAt: null, createdAt: iso(-1, 11), club: { name: seed(ids.outdoors).name, color: seed(ids.outdoors).color, logoUrl: null } },
] };

/** What each operation answers: a value, or a function of the operation's input. */
export const answers: Record<string, unknown> = {
  "auth.signupOptions": { termsRequired: false, turnstileSiteKey: null, graduationYears: ["2027", "2028", "2029", "2030"] },
  "auth.twoStep.status": { available: false, pending: false, enabled: false, required: false, passwordAccount: true },
  "me": me,
  "home.view": home,
  "calendar.view": calendar,
  "explore.directory": directory,
  "club": (input: { club?: string } | undefined) => ({ club: directory.clubs.find(club => club.id === input?.club) ?? directory.clubs[0] }),
  "clubs.saved": { items: [] },
  "events.board": { events: [], clubs: [], total: 0, hasMore: false },
  "events.savedIds": [], "events.myRsvps": [], "events.rsvp": { going: false },
  "interests": { interests: ["consulting"], goals: ["career"], weeklyHours: "3-5", selectivity: null, revision: 1, completed: true, dismissed: false },
  "applications.view": applicationsView,
  "interviews.schedule": schedule,
  "interviews.panels": [],
  "inbox": inbox,
  "push.settings": { enabled: false, subscribed: false },
  "meetings": (input: { clubId?: string } | undefined) => input?.clubId === ids.outdoors ? [meeting] : [],
  "meetings.meeting": meeting,
  "meetings.checkIn.issue": { expiresAt: new Date(Date.now() + 90_000).toISOString(), shortCode: "demo2027", shortUrl: "https://out-class.net/q/demo2027" },
  "meetings.attendance": attendance,
  "tasks.workspace": (input: { clubId?: string } | undefined) => ({ clubId: input?.clubId ?? ids.film, manage: false, memberId: uuid(202), tasks: [] }),
  "voting.rooms": [], "voting.room": votingRoom, "voting.presentation": presentation, "voting.summary": { revision: 1, rounds: [], labels: [] },
  "voting.joinInfo": { status: "JOINED", meeting: { name: "New member vote", plannedAt: null, location: null } },
  "leader.pipelinePage": {
    rounds: [], profileFields: { major: false, academicYear: false, photo: false }, page: { total: 24, baseTotal: 24, next: null },
    applications: [["Maya", "Lin"], ["Owen", "Brooks"], ["Priya", "Shah"]].map(([firstName, lastName], index) => ({
      id: uuid(800 + index), studentId: uuid(810 + index), roundId: ids.round, status: "SUBMITTED",
      student: { email: `student${index + 1}@example.edu`, studentProfile: { firstName, lastName, major: null, academicYear: null, headshotUrl: null } },
      roundScore: { average: null, submitted: 0, required: 2, provisional: false },
    })),
  },
  "leader.overview": { operations: {
    rounds: [{ id: ids.round, name: "Written application", count: 24, pending: 6 }],
    bookings: [{ id: uuid(820), candidate: "Maya Lin", slot: { startTime: iso(6, 16), location: "Student Center, Room 110" } }],
    votes: [{ id: uuid(830), mode: "LIVE", state: "DRAFT", joinOpenedAt: null, round: { name: "Trip leaders" } }],
  } },
  "leader.interviewRooms": [] satisfies InterviewEntry[],
  "leader.announcements": [{ id: uuid(840), title: "Sunrise hike: bring layers", body: "It will be cold at the top.", audience: "MEMBERS", publishedAt: iso(-1, 11), _count: { notifications: 139 } }],
  "availability.mine": { document: { accountId: ids.user, revision: 1, schedule: { timezone: "America/New_York", weekly: [[], [], [], [], [], [], []], weeklySubmitted: true, exceptions: {} } }, rounds: [] },
};

/** The eight screenshots, in listing order. */
export const shots = [
  { name: "01-home", link: "outclass://", testID: "home-screen", caption: "Everything you have coming up" },
  { name: "02-explore", link: "outclass://explore", testID: "explore-count", caption: "Find your clubs" },
  { name: "03-club", link: `outclass://club/${ids.robotics}`, caption: "See what a club is about" },
  { name: "04-application", link: `outclass://application/${ids.draft}`, caption: "Apply with one profile" },
  { name: "05-interview", link: `outclass://interview/${ids.interview}`, caption: "Pick a time that works" },
  { name: "06-calendar", link: "outclass://calendar", caption: "Interviews, meetings and events together" },
  { name: "07-check-in", link: `outclass://leader/${ids.outdoors}/check-in/${ids.meeting}`, testID: "host-code", caption: "Check everyone in with one code" },
  { name: "08-vote", link: `outclass://voting/${ids.voting}?clubId=${ids.film}`, testID: "voting-applicant", caption: "Vote with your club" },
];
