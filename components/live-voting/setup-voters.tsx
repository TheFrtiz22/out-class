"use client";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { pluralize } from "@/lib/copy/terms";
import { voterRowLine, type VoterRow } from "@/lib/voting-electorate";

export type SetupVoters = { joinableVoterCount: number; voterRoles: VoterRow[]; leadersCantVote: number; canLetLeadersVote: boolean };

/**
 * Setup step 2, Voters: who can join and vote, by role, from the club's stored permissions. Where Recruiting Leads
 * or Interviewers can't vote yet, an owner can turn it on in one press; anyone else is told who can.
 */
export function SetupVotersPanel({ data, onLetLeadersVote }: { data: SetupVoters; onLetLeadersVote: () => Promise<{ updated: number }> }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [done, setDone] = useState(0)
  async function enable() {
    if (busy) return
    setBusy(true); setError("")
    try { setDone((await onLetLeadersVote()).updated) } catch (e) { setError(e instanceof Error && e.message ? e.message : "Couldn’t turn on voting. Try again.") } finally { setBusy(false) }
  }
  const leaders = pluralize(data.leadersCantVote, "Recruiting Lead or Interviewer", "Recruiting Leads and Interviewers")
  return <div aria-live="polite" data-open-electorate="">
    <p><strong>{pluralize(data.joinableVoterCount, "member")}</strong> can join with the join QR and vote, including people who arrive late.</p>
    {data.voterRoles.length > 0 && <ul className="vr-setup-voters" aria-label="Who can vote">{data.voterRoles.map(r => <li key={`${r.role}:${r.reason ?? ""}`} data-can-vote={r.canVote || undefined}>{voterRowLine(r)}</li>)}</ul>}
    {done > 0 && <p role="status">Voting is on for {pluralize(done, "leader")}.</p>}
    {data.leadersCantVote > 0 && (data.canLetLeadersVote
      ? <div className="vr-setup-leaders"><p>Turn on voting for {leaders} in this club. Nothing else in their access changes, and you can turn it off for anyone in Members.</p><Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void enable()}>{busy ? "Turning on…" : "Let leaders vote"}</Button>{error && <p role="alert" className="vr-setup-error">{error}</p>}</div>
      : <p className="vr-setup-help">An owner can turn on voting for {leaders} here.</p>)}
    <p className="vr-setup-help">Alumni and applicants can’t vote. Late arrivals vote from the applicant on screen onward.</p>
  </div>
}
