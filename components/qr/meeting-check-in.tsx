"use client";
import { useTimeZone } from "@/contexts/time-zone";
import { formatDateTime } from "@/lib/time-format";
import { userMessage } from "@/lib/user-message"
import { PageHeader } from "@/components/ui/page-header";
import { LoadingState } from "@/components/ui/loading-state"
import { useEffect, useRef, useState } from "react";
import { busyRetryClass, isBusyRetryAborted, retryWhileBusy, SignInChangedError } from "@/lib/busy-retry";
import { useAuth } from "@/contexts/auth-context";
import { ALUMNI_REFUSALS, isAlumniProfile } from "@/lib/graduation";
import { useDemoMode } from "@/contexts/demo-mode";
import { checkInMeeting as checkInMeetingAction, getMeeting as getMeetingAction } from "@/actions/meetings";
import { unwrapped } from "@/lib/action-result";
const checkInLive = unwrapped(checkInMeetingAction), getMeetingLive = unwrapped(getMeetingAction);

// Students open this page on a phone right after scanning. Import the two live
// Server Actions directly; the full workspace adapter (every feature plus the
// demo store and seed data) loads only when Demo Mode is enabled.
const demoWorkspace = () => import("@/lib/workspace-api");
async function getMeeting(demo: boolean, id: string) {
  return demo ? (await demoWorkspace()).getMeeting(id) : getMeetingLive(id);
}
async function checkInMeeting(demo: boolean, id: string, token: string) {
  return demo ? (await demoWorkspace()).checkInMeeting(id, token) : checkInLive(id, token);
}
const online = () => navigator.onLine;
/** A code lasts 90 seconds, so retrying a busy server for longer than this cannot succeed. */
const RETRY_FOR_MS = 60_000;
import type { CheckInResult } from "@/lib/meetings";
import { Button } from "@/components/ui/button";
export function MeetingCheckIn() {
  const { user, loading, currentSessionUserId } = useAuth(),
    demo = useDemoMode(), timeZone = useTimeZone();
  const [id, setId] = useState(""),
    [token, setToken] = useState(""),
    [title, setTitle] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [ready, setReady] = useState(false),
    [retrying, setRetrying] = useState(false),
    [result, setResult] = useState<CheckInResult | null>(null);
  useEffect(() => {
    const url = new URL(window.location.href);
    setId(url.searchParams.get("meetingId") || "");
    setToken(
      (previous) =>
        previous ||
        new URLSearchParams(url.hash.slice(1)).get("token") ||
        url.searchParams.get("token") ||
        "",
    );
    if (url.hash)
      window.history.replaceState(null, "", url.pathname + url.search);
  }, []);
  const page = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = (page.current = new AbortController());
    return () => controller.abort();
  }, []);
  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    if (user && id)
      retryWhileBusy(() => getMeeting(demo.isDemoEnabled, id), { signal: controller.signal, deadline: Date.now() + RETRY_FOR_MS, online })
        .then((m) => {
          if (current) { setTitle(m.title); setReady(true); }
        })
        .catch((e) => {
          if (!current || isBusyRetryAborted(e)) return;
          // Only the title is missing when the server was busy: checking in still works, and reloading
          // would lose the code. A refusal keeps the button off.
          if (busyRetryClass(e, online()) !== "final") setReady(true);
          else setError(userMessage(e, "Meeting unavailable or access denied. Check the link or ask the club for a new one."));
        });
    return () => {
      current = false;
      controller.abort();
    };
  }, [user?.id, id]);
  return (
    <div className="space-y-5">
      <PageHeader title="Meeting check-in" />
      {demo.isDemoEnabled && (
        <p className="text-sm text-muted-foreground">
          Demo check-in is local to this browser. It does not record real
          attendance.
        </p>
      )}
      {loading ? (
        <LoadingState label="Checking your session…" layout="inline" rows={3} />
      ) : !user ? (
        <>
          <p>
            This records your attendance at a club meeting. Sign in with your
            UVA account, then scan the current code again. Codes expire quickly
            to protect attendance.
          </p>
          <Button asChild className="w-fit">
            <a href={`/login?next=${encodeURIComponent(`/check-in${id ? `?meetingId=${encodeURIComponent(id)}` : ""}`)}`}>Sign in</a>
          </Button>
        </>
      ) : !demo.isDemoEnabled && isAlumniProfile(user.profile) ? (
        <p role="status">{ALUMNI_REFUSALS.checkIn}</p>
      ) : !id || !token ? (
        <p role="alert">
          This link does not contain a current meeting code. Scan the QR
          displayed by the meeting leader. Static attendance links are no longer
          accepted.
        </p>
      ) : result ? (
        <div role="status">
          <h2 className="oc-section-heading ">
            {result.status === "already-checked-in"
              ? "You’re already checked in"
              : "You’re checked in"}
          </h2>
          <p className="mt-3">{title}</p>
          <p className="mt-2 text-sm text-muted-foreground">
            Recorded {formatDateTime(result.checkedInAt, timeZone, { zone: "short" })}. Your
            original attendance timestamp is preserved.
          </p>
        </div>
      ) : (
        <>
          <p>{title || "Confirm your attendance at this meeting."}</p>
          <Button
            disabled={busy || !ready}
            onClick={async () => {
              setBusy(true);
              setError("");
              try {
                setResult(await retryWhileBusy(() => checkInMeeting(demo.isDemoEnabled, id, token), {
                  signal: page.current?.signal, deadline: Date.now() + RETRY_FOR_MS, online, onRetry: () => setRetrying(true),
                  // Never sent as another account that signed in (another tab) while this one was waiting.
                  canSend: () => { const current = currentSessionUserId(); return current === undefined || current === user.id; },
                }));
              } catch (e) {
                if (isBusyRetryAborted(e)) return;
                if (e instanceof SignInChangedError) return setError("Your sign-in changed, so you weren’t checked in. Scan the current code again.");
                setError(
                  userMessage(e, "Check-in failed. Please try again."),
                );
              } finally {
                setBusy(false);
                setRetrying(false);
              }
            }}
          >
            {busy ? "Checking in…" : "Check in"}
          </Button>
          {retrying && <p role="status" className="text-sm text-muted-foreground">Busy right now. Still trying, so keep this page open.</p>}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      <a
        className="inline-flex min-h-11 items-center text-sm underline"
        href={id ? `/meetings/${id}` : "/meetings"}
      >
        Meeting agenda and resources
      </a>
    </div>
  );
}
