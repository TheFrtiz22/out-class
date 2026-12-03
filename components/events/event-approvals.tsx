"use client";
import { userMessage } from "@/lib/user-message"
import { useTimeZone } from "@/contexts/time-zone"
import { LoadingState } from "@/components/ui/loading-state"
import { useEffect, useState, useRef } from "react";
import { listEventApprovals, reviewCampusEvent as reviewCampusEventAction } from "@/actions/campus-events";
import {
  type ManagedCampusEvent,
  eventDateLabel,
  eventTimeLabel,
  eventScheduleLabel,
} from "@/lib/campus-events";
import { EventFlyer } from "./event-flyer";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { SegmentedControl } from "@/components/ui/segmented-control";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import "./events.css";
import { unwrapped } from "@/lib/action-result"
const reviewCampusEvent = unwrapped(reviewCampusEventAction)
export function EventApprovals() {
  const timeZone = useTimeZone();
  const origin = useRef<HTMLButtonElement | null>(null),
    queueTabs = useRef<HTMLDivElement | null>(null),
    decided = useRef(false);
  const [status, setStatus] = useState("PENDING"),
    [events, setEvents] = useState<ManagedCampusEvent[]>([]),
    [count, setCount] = useState(0),
    [selected, setSelected] = useState<ManagedCampusEvent | null>(null),
    [reason, setReason] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(true),
    [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    listEventApprovals(status)
      .then((r) => {
        if (active) {
          setEvents(r.events);
          setCount(r.pendingCount);
        }
      })
      .catch((e) => {
        if (active) setError(userMessage(e, "Could not load approvals."));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [status, retry]);
  async function decide(approved: boolean) {
    if (!selected) return;
    setBusy(true);
    setError("");
    try {
      await reviewCampusEvent({
        eventId: selected.id,
        revision: selected.revision,
        approved,
        reason,
      });
      decided.current = true;
      setSelected(null);
      setReason("");
      setRetry((n) => n + 1);
    } catch (e) {
      setError(userMessage(e, "Review failed."));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label="Event approvals">
      <div className="oc-event-management-tabs" ref={queueTabs}>
        <SegmentedControl
          label="Approval status"
          value={status}
          onChange={setStatus}
          options={[
            { value: "PENDING", label: `Pending (${count})` },
            { value: "PUBLISHED", label: "Approved" },
            { value: "REJECTED", label: "Rejected" },
          ]}
        />
      </div>
      {error && !selected && (
        <p role="alert">
          {error}{" "}
          <Button variant="outline" onClick={() => setRetry((n) => n + 1)}>
            Retry
          </Button>
        </p>
      )}
      {loading ? (
        <LoadingState label="Loading event submissions…" layout="cards" rows={3} />
      ) : (
        <div className="oc-managed-events">
          {events.length ? (
            events.map((e) => (
              <article className="oc-managed-event" key={e.id}>
                <div aria-hidden="true">
                  <EventFlyer event={e} />
                </div>
                <div>
                  <h2 className="font-semibold">{e.title}</h2>
                  <p className="text-sm">Hosted by {e.clubName}</p>
                  <p className="text-sm text-muted-foreground">
                    {eventScheduleLabel(e, timeZone)} ·{" "}
                    {e.location}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Submitted{" "}
                    {e.submittedAt
                      ? `${eventDateLabel(e.submittedAt, timeZone)} · ${eventTimeLabel(e.submittedAt, timeZone, true)}`
                      : "—"}
                  </p>
                </div>
                <div className="oc-event-actions">
                  <Button
                    variant="outline"
                    onClick={(click) => {
                      origin.current = click.currentTarget;
                      decided.current = false;
                      setSelected(e);
                      setReason("");
                      setError("");
                    }}
                  >
                    {status === "PENDING" ? "Review submission" : "View event"}
                  </Button>
                </div>
              </article>
            ))
          ) : (
            <EmptyState density="compact" tone="subtle" title={`No ${status.toLowerCase()} submissions`} description={status === "PENDING" ? "New club events waiting for review will show up here." : "Nothing to show for this status yet."} />
          )}
        </div>
      )}
      <Dialog
        open={!!selected}
        onOpenChange={(open) => {
          if (!open && !busy) setSelected(null);
        }}
      >
        {selected && (
          <DialogContent
            className="oc-event-detail"
            onCloseAutoFocus={(event) => {
              const target = decided.current
                ? queueTabs.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')
                : origin.current;
              if (target?.isConnected) {
                event.preventDefault();
                target.focus();
              }
            }}
          >
            <div className="oc-pulled-flyer" aria-hidden="true">
              <EventFlyer event={selected} />
            </div>
            <div className="oc-event-detail-copy">
              <p className="oc-eyebrow">
                {selected.category} · {selected.status.toLowerCase()}
              </p>
              <DialogTitle className="oc-event-title">
                {selected.title}
              </DialogTitle>
              <DialogDescription>
                Hosted by {selected.clubName} · Revision {selected.revision}
              </DialogDescription>
              <dl className="oc-event-facts">
                <div>
                  <dt>Date & time</dt><dd>{eventScheduleLabel(selected, timeZone)}</dd>
                </div>
                <div>
                  <dt>Location</dt>
                  <dd>{selected.location}</dd>
                </div>
                <div>
                  <dt>RSVP</dt>
                  <dd>
                    {selected.rsvpEnabled
                      ? selected.rsvpRequired
                        ? "Required"
                        : "Optional"
                      : "Disabled"}{" "}
                    ·{" "}
                    {selected.capacity === null
                      ? "Unlimited capacity"
                      : `${selected.capacity} capacity`}
                  </dd>
                </div>
                {selected.rsvpDeadline && (
                  <div>
                    <dt>RSVP deadline</dt>
                    <dd>
                      {eventDateLabel(selected.rsvpDeadline, timeZone)} ·{" "}
                      {eventTimeLabel(selected.rsvpDeadline, timeZone, true)}
                    </dd>
                  </div>
                )}
              </dl>
              <p className="oc-event-description">{selected.description}</p>
              <p className="text-sm">
                Contact: {selected.contact || "Not specified"}
              </p>
              {selected.rejectionReason && (
                <p className="text-sm">
                  Rejection reason: {selected.rejectionReason}
                </p>
              )}
              {selected.status === "PENDING" && (
                <div className="space-y-3">
                  <div className="oc-field">
                    <Label htmlFor="event-review-reason">Review note</Label>
                    <Textarea
                      id="event-review-reason"
                      aria-describedby="event-review-reason-help"
                      maxLength={1000}
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                    />
                    <p id="event-review-reason-help" className="text-xs text-muted-foreground">Required to reject (at least 5 characters). Optional to approve.</p>
                  </div>
                  <Button
                    className="w-full"
                    disabled={busy}
                    onClick={() => void decide(true)}
                  >
                    Approve and publish
                  </Button>
                  <Button
                    className="w-full"
                    variant="outline"
                    disabled={busy || reason.trim().length < 5}
                    onClick={() => void decide(false)}
                  >
                    Reject
                  </Button>
                  <p className="text-xs text-muted-foreground">
                    This decision is audited. Your own club’s submissions
                    require another administrator.
                  </p>
                </div>
              )}
              {error && (
                <p role="alert" className="mt-3 text-sm text-destructive">
                  {error}
                </p>
              )}
            </div>
          </DialogContent>
        )}
      </Dialog>
    </section>
  );
}
