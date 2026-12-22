// Demo Mode only: a live voting room needs people in it. When the presenter starts a
// session, fictional MII members join over a few seconds; when voting opens on an
// applicant, their ballots arrive one by one. Everything stays in the browser store.
// Simulated writes never change the room's revision: the presenter's next command (Close vote, Next)
// was sent against that revision and must not be refused as stale. Equal revisions still refresh the view.
import { demoStore } from "./store"
import { hasPermission } from "@/lib/permissions"
import { MAX_ROOM_VOTERS } from "@/lib/voting-room"

type State = ReturnType<typeof demoStore.get>
type Session = State["votingSessions"][number]

const ROOM_SIZE = 12

function later(ms: number, work: () => void) {
  if (typeof window === "undefined") return
  setTimeout(() => {
    if (!demoStore.active()) return
    try { work() } catch { /* The presenter moved on; a stale simulated step is dropped. */ }
  }, ms)
}

/** Members who would be in the room: active, allowed to vote, not leading it. */
export function simulatedVoters(state: State, session: Pick<Session, "clubId" | "leaderMemberIds">) {
  return state.memberships
    .filter(m => m.clubId === session.clubId && m.status === "ACTIVE" && !session.leaderMemberIds.includes(m.id)
      && hasPermission(m, "applications.review") && hasPermission(m, "decisions.vote"))
    .slice(0, Math.min(ROOM_SIZE, MAX_ROOM_VOTERS))
}

const hash = (text: string) => [...text].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7)

/** A plausible vote: strong evaluations mostly pass, weak ones mostly do not. */
export function simulatedChoice(state: State, applicationId: string, memberId: string): "PASS" | "HOLD" | "NOT_PASS" {
  const scores = state.applications.find(a => a.id === applicationId)?.evaluations.map(e => e.score).filter((s): s is number => typeof s === "number") ?? []
  const average = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 7
  const roll = hash(`${applicationId}:${memberId}`) % 100
  const pass = average >= 8.5 ? 85 : average >= 7.5 ? 65 : average >= 6.5 ? 40 : 15
  const hold = average >= 7.5 ? 10 : 25
  return roll < pass ? "PASS" : roll < pass + hold ? "HOLD" : "NOT_PASS"
}

/** After START: members join the open room a few at a time. */
export function simulateJoins(sessionId: string) {
  const state = demoStore.get(), session = state.votingSessions.find(s => s.id === sessionId)
  if (!session) return
  simulatedVoters(state, session).forEach((member, index) => later(500 + index * 300, () => {
    // Look before writing: after Reset or once the member is in, nothing is saved.
    const room = demoStore.get().votingSessions.find(v => v.id === sessionId)
    if (!room || room.state === "COMPLETED" || room.participants.some(p => p.memberId === member.id && p.joinedAt)) return
    demoStore.mutate(s => {
      const live = s.votingSessions.find(v => v.id === sessionId)!, listed = live.participants.find(p => p.memberId === member.id)
      if (listed) listed.joinedAt = new Date()
      else live.participants.push({ sessionId, memberId: member.id, joinedAt: new Date() })
    })
  }))
}

/** After OPEN_VOTING: each member in the room casts one ballot on the open applicant. */
export function simulateBallots(sessionId: string) {
  const state = demoStore.get(), session = state.votingSessions.find(s => s.id === sessionId)
  if (!session?.activeApplicationId) return
  const applicationId = session.activeApplicationId, passNumber = session.currentPass
  const applicant = state.applications.find(a => a.id === applicationId)
  const voters = simulatedVoters(state, session).filter(m => m.userId !== applicant?.studentId)
  const open = (s: State) => {
    const room = s.votingSessions.find(v => v.id === sessionId)
    const entry = room?.passes.find(p => p.number === passNumber)?.candidates.find(c => c.applicationId === applicationId)
    return room && room.state === "OPEN" && room.activeApplicationId === applicationId && entry?.ballotState === "OPEN" ? { room, entry } : null
  }
  voters.forEach((member, index) => later(900 + index * 450 + (hash(member.id) % 300), () => {
    // Only while the same applicant's vote is still open, and once per member.
    const now = open(demoStore.get())
    if (!now || now.entry.ballots.some(b => b.memberId === member.id)) return
    demoStore.mutate(s => {
      const { room, entry } = open(s)!
      if (!room.participants.some(p => p.memberId === member.id && p.joinedAt)) room.participants.push({ sessionId, memberId: member.id, joinedAt: new Date() })
      entry.ballots.push({ id: crypto.randomUUID(), sessionId, passNumber, applicationId, memberId: member.id, decision: simulatedChoice(s, applicationId, member.id), revision: 0, createdAt: new Date(), updatedAt: null })
    })
  }))
}
