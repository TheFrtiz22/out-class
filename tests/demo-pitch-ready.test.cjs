const { test } = require("node:test")
const assert = require("node:assert/strict")
const { harness } = require("./helpers/demo-harness.cjs")

const PLACEHOLDER = /Fictional response|DEMO \/ SAMPLE|Sample recruitment team|sample interest meeting|Demo application status|Your sample recruiting record/

test("a season saved on an earlier day is rebuilt for today; the same day keeps the presenter's work", () => {
  const h = harness(), { demoStore, demoToday, DEMO_KEY } = h.load("lib/demo/store.ts"), { createDemoSeed } = h.load("lib/demo/seed.ts")
  const today = demoToday()
  localStorage.setItem(DEMO_KEY, JSON.stringify(createDemoSeed("2026-01-05")))
  demoStore.start()
  assert.equal(demoStore.get().anchor, "2026-01-05", "start() alone never discards a saved season")
  assert.equal(demoStore.freshen(), true)
  assert.equal(demoStore.get().anchor, today)
  const mii = demoStore.get().clubs[0]
  assert.ok(+mii.deadline > Date.now(), "MII's deadline is ahead of today")
  demoStore.mutate(s => { s.readNotifications.push("kept-today") })
  assert.equal(demoStore.freshen(), false, "a season from today is left alone")
  assert.ok(demoStore.get().readNotifications.includes("kept-today"))
  demoStore.reset(today)
  assert.equal(demoStore.get().anchor, today)
  assert.ok(!demoStore.get().readNotifications.includes("kept-today"))
  demoStore.stop()
})

test("applicant files and visible copy read like real records", () => {
  const h = harness(), { createDemoSeed } = h.load("lib/demo/seed.ts")
  const s = createDemoSeed("2026-12-20"), mii = s.clubs[0]
  const submitted = s.applications.filter(a => a.clubId === mii.id && a.status !== "DRAFTING")
  assert.ok(submitted.length > 30)
  for (const app of submitted) assert.ok(app.answers.length >= 2 && app.answers.every(a => a.response.length > 40), `answers for ${app.id}`)
  const responses = new Set(submitted.map(a => a.answers[0].response))
  assert.ok(responses.size >= 6, "answers vary between applicants")
  const visible = JSON.stringify([s.clubs.map(c => [c.description, c.tagline, c.rounds.map(r => r.name)]), s.meetings.map(m => [m.title, m.description, m.location]), submitted.map(a => a.answers)])
  assert.doesNotMatch(visible, PLACEHOLDER)
  assert.doesNotMatch(JSON.stringify(mii.rounds.map(r => r.name)), /Sample/)
  const order = mii.rounds.map(r => r.name)
  assert.equal(order.at(-1), "Final Decision", "added interview rounds come before the final decision")
  const surnames = new Set(s.applications.filter(a => a.clubId === mii.id).map(a => s.students.find(p => p.id === a.studentId).profile.lastName))
  assert.ok(surnames.size >= 10, "MII's applicants have varied surnames")
  assert.ok(!s.students.slice(1).some(p => p.profile.headshotUrl === "/demo/sample-headshot.svg"), "no shared stand-in face")
  assert.ok(JSON.stringify(s).length < 3_000_000, "the saved season stays well under browser storage limits")
})

test("Home, tasks and notifications agree on a fresh season", () => {
  const h = harness(), { demoStore, demoNotifications, studentApplications } = h.load("lib/demo/store.ts")
  demoStore.start(); demoStore.reset(h.load("lib/demo/store.ts").demoToday())
  const s = demoStore.get(), me = s.students[0].id
  const overdue = s.tasks.flatMap(t => t.assignments.filter(a => a.userId === me && !a.submittedAt && +new Date(t.dueAt) < Date.now()))
  assert.equal(overdue.length, 0, "nothing is overdue for the presenter on the day of a pitch")
  const updates = demoNotifications().filter(n => n.id.startsWith("update-"))
  assert.ok(updates.length > 0)
  for (const n of updates) {
    assert.doesNotMatch(JSON.stringify(n), PLACEHOLDER)
    assert.doesNotMatch(n.body.join(" "), /\b[A-Z]{4,}_?[A-Z]*\b/, "no raw status values in the message")
  }
  assert.ok(studentApplications().some(a => a.status === "DRAFTING"), "an application to finish on stage")
  assert.ok(!studentApplications().some(a => a.clubId === s.clubs[4].id), "TAMID membership has no stray TAMID application")
  demoStore.stop()
})

test("events, RSVPs and saves work from the demo store", () => {
  const h = harness(), { demoStore, demoToday } = h.load("lib/demo/store.ts"), events = h.load("lib/demo/campus-events.ts")
  demoStore.start(); demoStore.reset(demoToday())
  const board = events.getPublicCorkboard({})
  assert.ok(board.events.length >= 20, "every claimed club has upcoming info sessions")
  assert.ok(board.events.every(e => +new Date(e.endDate) > Date.now()))
  const first = board.events[0]
  assert.equal(events.getCampusEventRsvp(first.id).going, false)
  const before = first.rsvpCount
  const rsvp = events.setCampusEventRsvp({ eventId: first.id, going: true })
  assert.equal(rsvp.ok, true); assert.equal(rsvp.count, before + 1)
  assert.deepEqual(events.getMyCampusEventRsvps().map(r => r.eventId), [first.id])
  assert.equal(events.setSavedCampusEvent({ eventId: first.id, saved: true }).ok, true)
  assert.deepEqual(events.getPublicCorkboard({ savedOnly: true }).events.map(e => e.id), [first.id])
  assert.ok(events.listClubCampusEvents(demoStore.get().clubs[0].id).length >= 2)
  assert.equal(h.calls(), 0)
  demoStore.stop()
})

test("the live voting room has members, and their votes follow the applicant's scores", () => {
  const h = harness(), { demoStore, demoToday } = h.load("lib/demo/store.ts"), sim = h.load("lib/demo/voting-simulation.ts")
  demoStore.start(); demoStore.reset(demoToday())
  const s = demoStore.get(), owner = s.memberships.find(m => m.clubId === s.clubs[0].id && m.isOwner)
  const voters = sim.simulatedVoters(s, { clubId: s.clubs[0].id, leaderMemberIds: [owner.id] })
  assert.ok(voters.length >= 5 && voters.length <= 12)
  assert.ok(!voters.some(v => v.id === owner.id))
  const round = s.clubs[0].rounds.find(r => r.name === "Interview")
  const pool = s.applications.filter(a => a.clubId === s.clubs[0].id && a.roundId === round.id && a.status === "INTERVIEWING")
  assert.ok(pool.every(a => a.evaluations.some(e => e.roundId === round.id && typeof e.score === "number")), "every Interview-round applicant has an interview score")
  const strong = { ...s, applications: [{ ...pool[0], evaluations: [{ score: 9.5 }] }] }, weak = { ...s, applications: [{ ...pool[0], evaluations: [{ score: 5 }] }] }
  const passes = state => voters.filter(v => sim.simulatedChoice(state, pool[0].id, v.id) === "PASS").length
  assert.ok(passes(strong) > passes(weak))
  assert.equal(sim.simulatedChoice(s, pool[0].id, voters[0].id), sim.simulatedChoice(s, pool[0].id, voters[0].id), "deterministic")
  demoStore.stop()
})

test("presenter guide: every step has a real destination and a fresh season passes pre-flight", () => {
  const h = harness(), script = h.load("lib/demo/presenter-script.ts"), { demoStore, demoToday } = h.load("lib/demo/store.ts")
  const views = ["student-dashboard", "inbox", "student-profile", "explore", "corkboard", "my-clubs", "calendar", "tracker", "status"]
  for (const track of script.PRESENTER_TRACKS) {
    const steps = script.trackSteps(track.id)
    assert.equal(steps.length, track.steps.length)
    for (const step of steps) {
      const href = script.presenterHref(step, "club-id")
      if (step.view === "student") assert.ok(views.includes(new URL(href, "https://x").searchParams.get("view")), href)
      else assert.match(href, /^\/club\/club-id\/workspace\?section=/)
      assert.ok(step.say.length > 40)
    }
  }
  demoStore.start(); demoStore.reset(demoToday())
  const checks = script.presenterPreflight(demoStore.get(), demoToday())
  assert.deepEqual(checks.filter(c => !c.ok).map(c => c.id), [])
  assert.equal(script.presenterPreflight({ ...demoStore.get(), anchor: "2026-01-01" }, demoToday()).find(c => c.id === "dates").ok, false)
  demoStore.stop()
})

test("live room: simulated members join after Start, ballots land on the open applicant only, and the presenter's revision stays valid", async (t) => {
  const h = harness(), { demoStore } = h.load("lib/demo/store.ts")
  global.window ??= global
  t.after(() => { if (global.window === global) delete global.window })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  demoStore.start(); demoStore.mutate(s => { s.perspective = { role: "leader", clubId: s.clubs[0].id } })
  const state = demoStore.get(), clubId = state.clubs[0].id, roundId = state.clubs[0].rounds.find(r => r.name === "Interview").id
  const leader = state.memberships.find(m => m.clubId === clubId && m.isOwner), api = h.load("lib/voting-room-api.ts")
  const setup = await api.getLiveVotingSetup({ clubId, roundId, cycleId: clubId })
  const ids = setup.applicants.filter(a => state.applications.find(x => x.id === a.id)?.studentId !== leader.userId).slice(0, 2).map(a => a.id)
  const sessionId = crypto.randomUUID(), scope = { clubId, sessionId }
  await api.createLiveVotingRoom({ ...scope, cycleId: clubId, roundId, applicationIds: ids, leaderMemberIds: [leader.id] })
  const command = async action => { const room = await api.getLiveVotingRoom(scope); return api.commandLiveVotingRoom({ ...scope, requestId: crypto.randomUUID(), revision: room.revision, action, applicationId: room.activeApplicationId ?? undefined, passNumber: room.currentPass, confirmed: true }) }
  const session = () => demoStore.get().votingSessions.find(s => s.id === sessionId)
  assert.equal((await command("START")).ok, true)
  t.mock.timers.tick(6000)
  const joined = session().participants.filter(p => p.joinedAt).length
  assert.ok(joined >= 5, `members joined: ${joined}`)
  const before = await api.getLiveVotingRoom(scope)
  assert.equal((await command("OPEN_VOTING")).ok, true)
  const opened = await api.getLiveVotingRoom(scope)
  t.mock.timers.tick(1500)
  const entry = () => session().passes.at(-1).candidates.find(c => c.applicationId === ids[0])
  const early = entry().ballots.length
  assert.ok(early > 0 && early < joined, "ballots arrive one by one")
  // A command sent against the revision read before the simulated ballots is still accepted.
  const close = await api.commandLiveVotingRoom({ ...scope, requestId: crypto.randomUUID(), revision: opened.revision, action: "CLOSE_VOTING", applicationId: ids[0], passNumber: opened.currentPass, confirmed: true })
  assert.equal(close.ok, true, JSON.stringify(close))
  assert.ok(before.revision <= opened.revision)
  t.mock.timers.tick(10000)
  assert.equal(entry().ballots.length, early, "no ballot lands after the vote closed")
  // After Reset the room is gone: pending timers write nothing.
  await command("OPEN_VOTING").catch(() => {})
  let writes = 0; const save = localStorage.setItem.bind(localStorage); localStorage.setItem = (...args) => { writes++; save(...args) }
  demoStore.reset(); writes = 0
  t.mock.timers.tick(20000)
  assert.equal(writes, 0)
  assert.equal(h.calls(), 0)
  demoStore.stop()
})

test("the Demo provider dates the season from today on open and on Reset", () => {
  const source = require("node:fs").readFileSync("contexts/demo-context.tsx", "utf8")
  assert.match(source, /demoStore\.start\(template\)\s*\n(\s*\/\/[^\n]*\n)*\s*demoStore\.freshen\(\)/)
  assert.match(source, /demoStore\.reset\(loadedStore\.demoToday\(\)\)/)
})

test("Demo voting summary never counts retired board sessions as open voting", () => {
  const h = harness(), { demoStore } = h.load("lib/demo/store.ts"), { demoDashboardSummary } = h.load("lib/demo/dashboard-summary.ts")
  demoStore.start(); demoStore.mutate(s => { s.perspective = { role: "leader", clubId: s.clubs[0].id } })
  const s = demoStore.get(), owner = s.memberships.find(m => m.clubId === s.clubs[0].id && m.isOwner)
  const legacy = s.votingSessions.filter(v => v.mode === "LEGACY" && !v.publishedAt).map(v => v.id)
  assert.ok(legacy.length > 0, "the seed keeps an unpublished board session as history")
  const votes = demoDashboardSummary(s.clubs[0].id, owner.id).votes.map(v => v.id)
  for (const id of legacy) assert.ok(!votes.includes(id))
  demoStore.stop()
})

test("bell unread: Demo counts every unread row like the Inbox; live counts durable rows once", () => {
  const h = harness(), { shellUnreadCount } = h.load("lib/notification-unread.ts")
  const rows = [{ read: false }, { read: true }, { durableId: "d1", read: false }, { durableId: "d2", read: false }]
  assert.equal(shellUnreadCount(rows, 0, true), 3)
  assert.equal(shellUnreadCount(rows, 7, false), 1 + 7)
})
