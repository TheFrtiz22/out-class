// Presenter mode: the pitch script lives in the product, not in a doc the presenter has to remember.
// Each step says what to say and where to go; "Go" switches to the right view and highlights what to click.

export type PresenterView = "student" | "leader"
export type PresenterStep = {
  id: string
  chapter: string
  title: string
  /** What to say, in one or two sentences. */
  say: string
  /** What to do on screen, when there is something to click. */
  doThis?: string
  view: PresenterView
  /** Student views are /preview query strings; club views are workspace query strings. */
  route: string
  /** Visible text of the control to highlight after Go. */
  highlight?: string
}
export type PresenterTrack = { id: "pitch" | "walkthrough"; name: string; minutes: number; steps: string[] }

export const MII_CLUB_ID = "de000000-0000-4000-8000-000000400000"

export const PRESENTER_STEPS: PresenterStep[] = [
  { id: "problem", chapter: "The problem", title: "Recruiting runs on five tools", view: "student", route: "workspace=student&view=student-dashboard",
    say: "Applying to five clubs at UVA means five Google Forms, a spreadsheet, an email chain and a GroupMe. Club leaders run all of it by hand. OutClass puts it in one place." },
  { id: "home", chapter: "Student", title: "One home for everything", view: "student", route: "workspace=student&view=student-dashboard",
    say: "This is Jordan, a second-year. Applications, interviews, club tasks and events all land here, and Home shows what needs Jordan today." },
  { id: "profile", chapter: "Student", title: "One profile, every application", view: "student", route: "workspace=student&view=student-profile",
    say: "Jordan fills in a profile once. Every application reuses it, so nobody types their GPA, résumé or major twelve times." },
  { id: "explore", chapter: "Student", title: "Find clubs", view: "student", route: "workspace=student&view=explore",
    say: "Every club on Grounds, searchable by interest. Students see deadlines, what it takes, and can save clubs to come back to.", doThis: "Type a word like \"consulting\" in search.", highlight: "Search clubs" },
  { id: "events", chapter: "Student", title: "Every info session in one feed", view: "student", route: "workspace=student&view=corkboard",
    say: "Info sessions and coffee chats from every club in one place. RSVP in one tap, and it goes on the calendar." },
  { id: "apply", chapter: "Student", title: "Apply in a minute", view: "student", route: "workspace=student&view=tracker&section=applications",
    say: "Jordan's AIF application is half done. The profile is already attached; only the club's own questions are left.", doThis: "Click Continue draft, finish the answer and submit.", highlight: "Continue draft" },
  { id: "book", chapter: "Student", title: "Book an interview", view: "student", route: "workspace=student&view=tracker&section=applications&tab=interviews",
    say: "GMG invited Jordan to interview. Jordan picks a time that works, and it lands on the calendar. No email back and forth.", doThis: "Click Review interview and pick a time.", highlight: "Review interview" },
  { id: "switch", chapter: "Club", title: "Now the other side", view: "leader", route: "section=overview",
    say: "For the demo, Jordan also runs MII's recruiting, so we can follow one application from both sides. Same account, now in the club's workspace." },
  { id: "recruiting", chapter: "Club", title: "Recruiting at a glance", view: "leader", route: "section=recruitment&tool=overview",
    say: "Everything the recruiting team needs to do, in one place: applications to read, interviews to schedule, voting to run, offers out." },
  { id: "review", chapter: "Club", title: "Review applications", view: "leader", route: "section=recruitment&tool=applicants",
    say: "Every applicant in one list, with the same profile and the club's own questions. Members grade, leave notes and advance people with one key.", doThis: "Open an applicant, give a grade and advance.", highlight: "Review applicants" },
  { id: "interviews", chapter: "Club", title: "Interviews without the spreadsheet", view: "leader", route: "section=recruitment&tool=interviews&interviewTab=schedule",
    say: "Set times, assign interviewers, publish. Applicants book themselves, and interviewers take notes in one shared interview view." },
  { id: "voting", chapter: "Club", title: "Run the selection meeting live", view: "leader", route: "section=recruitment&tool=decisions",
    say: "Members join from their phones. Each applicant comes up on the projector, votes arrive as members cast them, and the leader confirms the outcome.", doThis: "Open the Voting room, start a session, then open voting and watch the ballots come in.", highlight: "Open Voting room" },
  { id: "members", chapter: "Club", title: "Run the club after recruiting", view: "leader", route: "section=calendar",
    say: "Once people join, OutClass keeps working: meetings, events with QR check-in, announcements and tasks for the whole team." },
  { id: "close", chapter: "Close", title: "Free, and live at UVA in February", view: "student", route: "workspace=student&view=student-dashboard",
    say: "OutClass is free for students and clubs. Five UVA clubs start recruiting on it in February, and it is built to add a new school in about two days." },
]

export const PRESENTER_TRACKS: PresenterTrack[] = [
  { id: "pitch", name: "5-minute pitch", minutes: 5, steps: ["problem", "home", "apply", "switch", "review", "voting", "close"] },
  { id: "walkthrough", name: "15-minute walkthrough", minutes: 15, steps: PRESENTER_STEPS.map(s => s.id) },
]

export function presenterHref(step: Pick<PresenterStep, "view" | "route">, clubId = MII_CLUB_ID) {
  return step.view === "leader" ? `/club/${clubId}/workspace?${step.route}` : `/preview?${step.route}`
}

export function trackSteps(trackId: PresenterTrack["id"]) {
  const track = PRESENTER_TRACKS.find(t => t.id === trackId) ?? PRESENTER_TRACKS[0]
  return track.steps.map(id => PRESENTER_STEPS.find(s => s.id === id)!).filter(Boolean)
}

type DemoLike = {
  anchor: string
  students: { id: string }[]
  clubs: { id: string; rounds: { id: string; name: string }[] }[]
  applications: { studentId: string; clubId: string; status: string }[]
  memberships: { clubId: string; status?: string; isOwner?: boolean; permissions?: string[] }[]
  meetings: { isPublic: boolean; audience: string; date: Date | string }[]
  bookingFlow?: { publishedSlots?: Record<string, { startTime: string }[]> }
}
export type PreflightCheck = { id: string; label: string; ok: boolean; detail: string }

/** Is this presentation ready to give today? Each failing check is fixed by Reset Demo. */
export function presenterPreflight(s: DemoLike, today: string, now = Date.now()): PreflightCheck[] {
  const presenter = s.students[0]?.id
  const draft = s.applications.some(a => a.studentId === presenter && a.status === "DRAFTING")
  const invitedTimes = Object.values(s.bookingFlow?.publishedSlots ?? {}).flat().filter(slot => +new Date(slot.startTime) > now).length
  const voters = s.memberships.filter(m => m.clubId === s.clubs[0]?.id && m.status !== "LEFT" && !m.isOwner && m.permissions?.includes("decisions.vote")).length
  const events = s.meetings.filter(m => m.isPublic && m.audience === "RECRUITMENT" && +new Date(m.date) > now).length
  return [
    { id: "dates", label: "Dates are current", ok: s.anchor === today, detail: s.anchor === today ? "Deadlines and interviews are ahead of today." : "This season was built on an earlier day. Reset to move it to today." },
    { id: "draft", label: "An application to submit", ok: draft, detail: draft ? "The AIF draft is ready to finish on stage." : "The AIF draft was already submitted." },
    { id: "booking", label: "Interview times to book", ok: invitedTimes > 0, detail: invitedTimes ? `${invitedTimes} open GMG interview times.` : "No open interview times left to book." },
    { id: "voting", label: "Members for live voting", ok: voters >= 5, detail: voters >= 5 ? `${voters} MII members will join and vote.` : "Too few voting members for the live room." },
    { id: "events", label: "Upcoming events", ok: events > 0, detail: events ? `${events} info sessions and coffee chats coming up.` : "No upcoming events to show." },
  ]
}
