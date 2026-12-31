"use client";
import { LoadingState } from "@/components/ui/loading-state"

import { useEffect, useRef, useState } from 'react';
import { getOrganizationInvitations } from '@/actions/club-onboarding';
import { invitationProfileDefaults, type InvitationProfileDefaults } from '@/lib/organization-claiming';
import { Button } from '@/components/ui/button';
import { Panel } from "@/components/ui/panel";

type Invitations = Awaited<ReturnType<typeof getOrganizationInvitations>>;
/** Verified suggestions only. Joining/claiming is offered after the existing profile wizard. */
export function InvitationProfileSuggestions({ enabled, onDefaults }: { enabled: boolean; onDefaults: (defaults: InvitationProfileDefaults) => void }) {
  const [invitations, setInvitations] = useState<Invitations>([]), [loading, setLoading] = useState(enabled), [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  const callback = useRef(onDefaults); callback.current = onDefaults;
  useEffect(() => {
    if (!enabled) return;
    let current = true; setLoading(true); setFailed(false); setInvitations([]);
    getOrganizationInvitations(true).then(result => { if (current) { setInvitations(result); callback.current(invitationProfileDefaults(result)); } })
      .catch(() => { if (current) setFailed(true); }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [enabled, attempt]);
  if (!enabled) return null;
  if (loading) return <LoadingState label="Checking for profile details from your invitations… You can edit your profile below." layout="inline" rows={3} />;
  if (failed) return <div className="mb-5 space-y-2 rounded-xl border p-4"><p className="text-sm text-muted-foreground">Couldn’t check for invitations. Finish your profile and they’ll show up later.</p><Button variant="ghost" onClick={() => setAttempt(value => value + 1)}>Retry profile suggestions</Button></div>;
  if (!invitations.length) return null;
  const owners = invitations.filter(invitation => invitation.requestedRole === 'OWNER');
  return <Panel as="section" className="mb-6 space-y-3 sm:p-5" aria-label="Welcome to your organizations">
    {owners.length ? owners.map(invitation => <p key={invitation.id} className="font-medium">You’re the designated administrator for {invitation.club.name}.</p>) : <p className="font-medium">Your organizations are waiting for you.</p>}
    <p className="text-sm leading-6 text-muted-foreground">We filled in your name and graduation year from your invitation. Check them below. Your invitations come next{owners.length ? ', with a Claim organization button for your administrator requests' : ''}.</p>
  </Panel>;
}
