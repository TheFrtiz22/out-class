import { getSessionUser, requireAuth } from "@/utils/auth";
import { requireCompletedStudentProfile } from "@/utils/profile-onboarding";
import { getImportedApplication } from "@/actions/applicant-import";
import { SignInCard } from "@/components/landing/sign-in-card";
import { PageHeader } from "@/components/ui/page-header";
import { ClaimImportedApplication } from "@/components/applicant-import/claim-imported-application";

export const metadata = { title: "Your application", robots: { index: false, follow: false } };

/**
 * An application a club imported from another form (actions/applicant-import.ts). The link alone grants
 * nothing and names nothing while signed out: the page shows the application only to a signed-in account
 * whose school email is the one it was submitted with.
 */
export default async function ClaimPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const next = `/claim/${encodeURIComponent(id)}`;
  const { data: { user } } = await getSessionUser();
  if (!user) return <SignInCard eyebrow="Your application" title="A club moved your application onto OutClass" next={next}>
    <p>Sign in with the UVA email you applied with, or create your account with it, to review your answers and submit.</p>
  </SignInCard>;
  const account = await requireAuth({ verifyEmail: true });
  await requireCompletedStudentProfile(account.user.id, next);
  const result = await getImportedApplication(id);
  if (!result.ok) return <div className="max-w-xl space-y-4">
    <PageHeader title="This application isn’t available" />
    <p role="alert">{result.error}</p>
  </div>;
  return <ClaimImportedApplication application={result.data} />;
}
