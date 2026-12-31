import { permissionLabels, type ClubPermission } from "@/lib/permissions";
import Link from "next/link";
import { InvitationResponse } from "@/components/invitation-response";
import { prisma } from "@/utils/prisma";
import { getSessionUser, requireAuth } from "@/utils/auth";
import { previewVerifiedSchoolIdentities, prepareVerifiedSchoolAccount } from "@/utils/school-identity";
import { UniversityVerificationError } from "@/utils/verified-email-policy";
import { UNIVERSITY_VERIFICATION_HREF, verificationTitle } from "@/lib/invitation-access";
import { requireCompletedStudentProfile } from "@/utils/profile-onboarding";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { SignInCard } from "@/components/landing/sign-in-card";
import { invitationPreview } from "@/lib/public-link-preview";

export const metadata = { title: "Club invitation", robots: { index: false, follow: false } }
export default async function Invitation({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  // Request-cached: requireAuth below reuses this verification instead of a second Auth call.
  const {
    data: { user },
  } = await getSessionUser();
  if (!user) {
    // Signed out: say what this is and return here after sign-in. Acceptance below still
    // re-verifies the signed-in identity against the invitation; the link alone grants nothing.
    const next = `/invitations/${encodeURIComponent(id)}`;
    const preview = await invitationPreview(id);
    return preview ? (
      <SignInCard eyebrow="Club invitation" title={<>You’ve been invited to join {preview.clubName} as {preview.owner ? "its owner" : `${/^[AEIOU]/.test(preview.role) ? "an" : "a"} ${preview.role.toLowerCase()}`}</>} next={next}>
        <p>Sign in or sign up with the UVA email this was sent to.</p>
      </SignInCard>
    ) : (
      <SignInCard invalid title="This invitation link isn’t valid" next={next}>
        <p>It may have expired or been answered. Ask the club for a new one, or sign in to see yours.</p>
      </SignInCard>
    );
  }
  const account = await requireAuth({ verifyEmail: true });
  const person = account.user;
  await requireCompletedStudentProfile(person.id, `/invitations/${id}`);
  let verificationError: UniversityVerificationError | undefined;
  // Rendering only reads. Identity binding and its audit entry happen in the
  // accept/decline server actions (InvitationResponse) inside their own transaction.
  const identities = await (async () => {
    try {
      await prepareVerifiedSchoolAccount(account, "respond");
      return await previewVerifiedSchoolIdentities(prisma, account);
    } catch (error) {
      if (!(error instanceof UniversityVerificationError)) throw error;
      verificationError = error;
      return [];
    }
  })();
  if (verificationError) return <div className="max-w-xl space-y-4">
    <PageHeader title={verificationError.code === "UNIVERSITY_VERIFICATION_REQUIRED" ? verificationTitle(verificationError.context.school) : "Invitations unavailable"} />
    <p role="alert">{verificationError.message}</p><Button variant="outline" asChild>{verificationError.code === "UNIVERSITY_VERIFICATION_REQUIRED" && verificationError.context.remedy !== "provider" ? <Link href={UNIVERSITY_VERIFICATION_HREF}>Account settings</Link> : <Link href="/clubs">Go to My Clubs</Link>}</Button>
  </div>;
  const invitation = await prisma.clubInvitation.findFirst({
    where: {
      id,
      OR: [
        { schoolIdentityId: null, email: person.email.toLowerCase() },
        { schoolIdentityId: { in: identities.map(identity => identity.id) } },
      ],
      status: "PENDING",
      acceptedAt: null,
      declinedAt: null,
      revokedAt: null,
      expiresAt: { gt: new Date() },
    },
    include: { club: { select: { name: true } } },
  });
  if (!invitation)
    return (
      <div className="max-w-xl space-y-4">
        <PageHeader title="Invitation unavailable" />
        <p className="text-sm leading-7 text-muted-foreground">
          It may have expired, been answered, or gone to a different UVA account. Ask the club for a new one.
        </p>
        <Button variant="outline" asChild><Link href="/clubs">Go to My Clubs</Link></Button>
      </div>
    );
  return (
    <div className="max-w-xl space-y-5">
      <PageHeader title={<>{(invitation.schoolIdentityId && invitation.requestedRole === "OWNER") ? "Claim" : "Join"} {invitation.club.name}</>} />
      <p className="text-sm leading-7 text-muted-foreground">
        Accept with the UVA account this was sent to.
      </p>
      <Panel as="section" aria-labelledby="invitation-access-heading"><h2 id="invitation-access-heading" className="oc-section-heading">Your organization access</h2><ul className="mt-3 flex flex-wrap gap-2">{(invitation.permissions.length ? invitation.permissions : ["membership"]).map(permission => <li key={permission} className="rounded-md bg-muted px-2.5 py-1.5 text-xs leading-5">{permissionLabels[permission as ClubPermission] || "Club membership"}</li>)}</ul></Panel>
      {(invitation.schoolIdentityId && invitation.requestedRole === "OWNER") && <p className="text-sm leading-7">Claiming makes you an owner, with full control of the club.</p>}
      <InvitationResponse id={id} owner={!!invitation.schoolIdentityId && invitation.requestedRole === "OWNER"} />
    </div>
  );
}
