"use client";
import { userMessage } from "@/lib/user-message"
import { useState } from "react";
import { useRouter } from "next/navigation";
import { requestClubClaim } from "@/actions/club-workspace";
import { unwrapAction } from "@/lib/action-result";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
export function ClaimForm({ clubId }: { clubId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        setBusy(true);
        setError("");
        try {
          unwrapAction(await requestClubClaim(clubId, String(data.get("evidence"))));
          router.refresh();
        } catch (error) {
          setError(
            userMessage(error, "Could not submit. Please try again."),
          );
        } finally {
          setBusy(false);
        }
      }}
    >
      <label className="block font-medium" htmlFor="evidence">
        Your role and supporting evidence
      </label>
      <p id="evidence-help" className="text-sm text-muted-foreground">
        Tell us your role and link something that proves it, like a leadership page. Only OutClass sees this. Don’t include passwords or ID documents.
      </p>
      <Textarea
        id="evidence"
        name="evidence"
        aria-describedby="evidence-help"
        required
        minLength={10}
        maxLength={3000}
        rows={7}
        disabled={busy}
      />
      {error && <p role="alert">{error}</p>}
      <Button disabled={busy} type="submit">
        {busy ? "Submitting…" : "Submit for review"}
      </Button>
    </form>
  );
}
