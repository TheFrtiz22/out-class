"use client";
import { isAccessRevoked, UserFacingError } from "@/lib/action-result"
import { userMessage } from "@/lib/user-message"
import { FINAL_INTERVIEW_THOUGHTS_WORD_LIMIT, interviewThoughtWordCount } from "@/lib/interview-final-thoughts";
import { LoadingState } from "@/components/ui/loading-state"
import { useInterviewOfflineNotes } from "@/hooks/use-interview-offline-notes";
import { focusQuietly, useKeepFocusedFieldVisible } from "@/hooks/use-keep-focused-field-visible";
import { AutosaveStatus } from "@/components/ui/autosave-status";
import { connectionMessage, connectionProblem, type ConnectionProblem } from "@/lib/autosave-store";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { animateQuestionCompletion, captureQuestionCompletion, type QuestionCompletionOrigin } from "@/lib/interview-question-motion";
import {
  getInterviewKit,
  openInterviewSession,
  saveInterviewSession,
  getPreviousInterviewScores,
} from "@/lib/workspace-api";
import {
  emptyInterviewDraft,
  type InterviewDraft,
  type InterviewSessionData,
} from "@/lib/interview-kits";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { composerEnter } from "@/lib/composer-enter";
import { Input } from "@/components/ui/input";
import { ArrowRight, CheckCircle2, Plus, X } from "@/components/icons";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useInterviewWorkspace } from "@/hooks/use-interview-workspace";
import type { KitQuestion } from "@/lib/interview-kits";
// Demo-only simulation helpers load on demand so live interview sessions do not ship the demo store.
const demoCollaboration = () => import("@/lib/demo/interview-collaboration");
import { InterviewTimer } from "@/components/interview-timer";
import { InterviewRoomChat } from "@/components/interview-room-chat";
import { EarlierRounds, RoundScore } from "@/components/interview-review-references";
import { Panel } from "@/components/ui/panel";
export function InterviewKitSession({
  clubId,
  applicationId,
  roundId,
  formRef,
  onState,
  onComplete,
  onNextApplicant,
  onReturnToList,
  onAccessRevoked,
  context,
  toolbar,
  initialSession,
  advancing = false,
  room,
  onExitRoom,
  demoGuide,
  review = false,
}: {
  /** An application-review or case round: the closing step says "Review" rather than "Interview". */
  review?: boolean;
  /** The room's own header (club badge, round, presence, Exit). Without it the participants show in a plain row. */
  room?: { club: string; badge: string; round?: string };
  /** The room header's Exit: the same unsaved-work check as the focus frame's Exit. */
  onExitRoom?: () => void;
  /** Demo mode's sample interview guide, shown with the collaboration simulation in one demo chip. */
  demoGuide?: ReactNode;
  context?: ReactNode;
  toolbar?: (completed: boolean) => ReactNode;
  initialSession?: InterviewSessionData;
  advancing?: boolean;
  clubId: string;
  applicationId: string;
  roundId: string;
  formRef: RefObject<HTMLFormElement | null>;
  onState: (dirty: boolean, busy: boolean) => void;
  onComplete: (
    evaluation: NonNullable<
      Awaited<ReturnType<typeof saveInterviewSession>>["evaluation"]
    >,
    next: boolean,
  ) => void;
  onNextApplicant?: (clientId: string, invitationId?: string) => Promise<boolean>;
  onReturnToList?: () => void;
  /** The server refused with ACCESS_REVOKED: the room shows its "no longer have access" state.
   * Unsaved notes stay on this device through useInterviewOfflineNotes when the room unmounts;
   * `unsavedNotes` says whether there were any, so the room can say so. */
  onAccessRevoked?: (unsavedNotes: boolean) => void;
}) {
  const [session, setSession] = useState<InterviewSessionData | null>(initialSession || null),
    [draft, setDraft] = useState<InterviewDraft>(
      structuredClone(initialSession?.draft || emptyInterviewDraft),
    ),
    [saved, setSaved] = useState(initialSession ? JSON.stringify(initialSession.draft) : ""),
    [saving, setSaving] = useState(false),
    [connection, setConnection] = useState<ConnectionProblem | null>(null),
    [completing, setCompleting] = useState(false),
    // The score the interviewer pressed Submit review for: submitting is final, so it is confirmed first.
    [confirmScore, setConfirmScore] = useState<number | null>(null),
    [error, setError] = useState(""),
    [newQuestion, setNewQuestion] = useState(""),
    [retry, setRetry] = useState(0);
  const [activeQuestion, setActiveQuestion] = useState("");
  const accessRevoked = useRef(onAccessRevoked); accessRevoked.current = onAccessRevoked;
  const collaboration = useInterviewWorkspace({ clubId, applicationId, roundId }, !!session, reportAccessRevoked);
  // Hoisted: the refs it reads are set by the time any server response arrives.
  function reportAccessRevoked() { accessRevoked.current?.(JSON.stringify(draftRef.current) !== savedRef.current); }
  // For the timer and score/review widgets: passed only when the room handles ACCESS_REVOKED, so outside
  // the room they keep their inline message. A refusal arriving after this session closed is ignored.
  const widgetAccessRevoked = onAccessRevoked ? () => { if (mounted.current) reportAccessRevoked(); } : undefined;
  const sharedRevision = useRef(-1);
  const personalQuestion = useRef(false);
  const suppressQuestionFocus = useRef(false);
  const [sharedQuestion, setSharedQuestion] = useState<KitQuestion | null>(null);
  const [pendingQuestion, setPendingQuestion] = useState<{ question: KitQuestion; by: string; revision: number } | null>(null);
  const [collaborationMessage, setCollaborationMessage] = useState("");
  const [selecting, setSelecting] = useState(false);
  const selectionSequence = useRef(0);
  const selectionIntent = useRef<{ question: KitQuestion; sequence: number } | null>(null);
  const selectionFlight = useRef<Promise<void> | null>(null);
  const [shareFailed, setShareFailed] = useState<KitQuestion | null>(null);
  const activeQuestionRef = useRef(activeQuestion); activeQuestionRef.current = activeQuestion;
  const activeNotes = useRef<HTMLTextAreaElement>(null);
  const questionOpenedAt = useRef<number | null>(null);
  function finishQuestionTiming() {
    if (questionOpenedAt.current === null || !formRef.current) return;
    // Opt-in, local DOM diagnostics only: no telemetry, content or credentials.
    formRef.current.dataset.questionOpenMs = (performance.now() - questionOpenedAt.current).toFixed(1);
    formRef.current.dataset.questionEditorFocused = String(document.activeElement === activeNotes.current);
    questionOpenedAt.current = null;
  }
  const composing = useRef(false);
  const [offScriptOpen, setOffScriptOpen] = useState(false);
  const activeHeading = useRef<HTMLHeadingElement>(null);
  const bankControl = useRef<HTMLButtonElement>(null);
  const [closingQuestion, setClosingQuestion] = useState(false);
  const closingQuestionRef = useRef(false);
  const addingOffScript = useRef(false);
  // An original question is saved before it opens; one id per entry makes retries idempotent.
  const pendingOriginalId = useRef<string | null>(null);
  const originalControl = useRef<HTMLButtonElement>(null);
  const originalField = useRef<HTMLTextAreaElement>(null);
  const [addingOriginal, setAddingOriginal] = useState(false);
  const [originalError, setOriginalError] = useState("");
  const questionFocusAfterSave = useRef<"bank" | "notes" | null>(null);
  useLayoutEffect(() => {
    if (closingQuestion || !questionFocusAfterSave.current) return;
    const target = questionFocusAfterSave.current === "bank" ? bankControl.current : activeNotes.current;
    questionFocusAfterSave.current = null;
    // Quiet: the question completion motion is running; no keyboard reveal scroll may fight it.
    if (target) focusQuietly(target);
  }, [closingQuestion, activeQuestion]);
  const completionSource = useRef<HTMLDivElement>(null);
  const [completionMotion, setCompletionMotion] = useState<{ id: string; origin: QuestionCompletionOrigin } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const miscellaneousNotes = useRef<HTMLTextAreaElement>(null);
  const [expandedQuestions, setExpandedQuestions] = useState<string[]>([]);
  const [ending, setEnding] = useState(false);
  const endingRef = useRef(false);
  type Flight = { id: string; prompt: string; notes: string; from: { left: number; top: number; width: number; height: number } };
  const [flights, setFlights] = useState<Flight[]>([]);
  const flightNodes = useRef(new Map<string, HTMLDivElement>());
  const questionNodes = useRef(new Map<string, HTMLElement>());
  const rowNodes = useRef(new Map<string, HTMLLIElement>());
  useLayoutEffect(() => {
    if (!completionMotion) return;
    let current = true;
    const source = completionSource.current, row = rowNodes.current.get(completionMotion.id);
    const finish = () => {
      if (current && mounted.current) setCompletionMotion(null);
    };
    if (!source || !row) { finish(); return; }
    const cancel = animateQuestionCompletion(completionMotion.origin, source, row, finish);
    return () => { current = false; cancel(); };
  }, [completionMotion]);
  useEffect(() => {
    if (!flights.length) return;
    const animations: Animation[] = [];
    let current = true;
    const settle = () => setFlights([]);
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    window.addEventListener("resize", settle);
    reducedMotion.addEventListener("change", settle);
    // Let previously expanded right-panel rows finish collapsing before measuring
    // the new landing slots. Their final geometry stays fixed for the whole flight.
    void (async () => {
    const reviews = formRef.current?.querySelectorAll<HTMLElement>(".oc-question-review") || [];
    const collapsing = [...reviews].flatMap(el => { el.getBoundingClientRect(); return el.getAnimations(); });
    await Promise.allSettled(collapsing.map(a => a.finished));
    if (!current) return;
    for (const [index, flight] of flights.entries()) {
      const moving = flightNodes.current.get(flight.id), row = rowNodes.current.get(flight.id);
      if (!moving || !row) continue;
      const target = row.getBoundingClientRect();
      // Travel below the stationary notes before crossing into the right column.
      // Inner text keeps its original width; only its clipping surface contracts.
      const y = target.top - flight.from.top, x = target.left - flight.from.left;
      animations.push(moving.animate([
        { transform: "translate(0,0)", width: `${flight.from.width}px`, height: `${flight.from.height}px`, offset: 0 },
        { transform: `translate(0,${Math.max(0, y)}px)`, width: `${flight.from.width}px`, height: `${flight.from.height}px`, offset: .3 },
        { transform: `translate(${x}px,${y}px)`, width: `${target.width}px`, height: `${target.height}px`, offset: 1 },
      ], { duration: 1040, delay: index * 90, easing: "cubic-bezier(.4,0,.16,1)", fill: "both" }));
      // Opacity has its own clock: movement easing must not start the fade early.
      animations.push(moving.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 320, delay: 720 + index * 90, easing: "ease", fill: "both" }));
      animations.push(row.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 320, delay: 720 + index * 90, easing: "ease", fill: "both" }));
    }
    const middle = closingHeading.current?.closest(".oc-post-interview");
    if (middle) animations.push(middle.animate([{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "translateY(0)" }], { duration: 360, fill: "both", easing: "ease" }));
    await Promise.allSettled(animations.map(a => a.finished));
    if (current) setFlights([]);
    })();
    return () => { current = false; animations.forEach(a => a.cancel()); window.removeEventListener("resize", settle); reducedMotion.removeEventListener("change", settle); };
  }, [flights, formRef]);
  const [history, setHistory] = useState<Awaited<ReturnType<typeof getPreviousInterviewScores>> | null>(null);
  const [historyError, setHistoryError] = useState("");
  const [historyRetry, setHistoryRetry] = useState(0);
  const closing = draft.postInterview === true;
  function setClosing(value: boolean) { setDraft(d => ({ ...d, postInterview: value })); }
  const [nextBusy, setNextBusy] = useState(false);
  const nextBusyRef = useRef(false);
  const [nextError, setNextError] = useState("");
  const [noMoreApplicants, setNoMoreApplicants] = useState(false);
  const [failedFinish, setFailedFinish] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [library, setLibrary] = useState<InterviewSessionData["questions"]>([]);
  const [libraryError, setLibraryError] = useState("");
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryRetry, setLibraryRetry] = useState(0);
  useEffect(() => {
    if (!libraryOpen) return;
    let current = true;
    setLibraryError("");
    setLibraryLoading(true);
    getInterviewKit(clubId, roundId).then(result => { if (current) setLibrary(result.questions) }).catch(e => {
      if (!current) return;
      if (isAccessRevoked(e) && accessRevoked.current) { reportAccessRevoked(); return; }
      setLibraryError("Current kit unavailable. Your session snapshot is still available.");
    }).finally(() => { if (current) setLibraryLoading(false); });
    return () => { current = false };
  }, [clubId, roundId, libraryOpen, libraryRetry]);
  useLayoutEffect(() => {
    if (activeQuestion) {
      setCompletionMotion(null);
      if (!suppressQuestionFocus.current) (activeNotes.current || activeHeading.current)?.focus();
      if (questionOpenedAt.current !== null && formRef.current) {
        formRef.current.dataset.questionOpenMs = (performance.now() - questionOpenedAt.current).toFixed(1);
        formRef.current.dataset.questionEditorFocused = String(document.activeElement === activeNotes.current);
        questionOpenedAt.current = null;
      }
    }
    suppressQuestionFocus.current = false;
  }, [activeQuestion, formRef]);
  useEffect(() => {
    if (!closing || session?.completedAt) return;
    let current = true; setHistory(null); setHistoryError("");
    getPreviousInterviewScores({ clubId, applicationId, roundId }).then(value => { if (current) setHistory(value); }).catch(e => {
      if (!current) return;
      if (isAccessRevoked(e) && accessRevoked.current) { reportAccessRevoked(); return; }
      setHistoryError("Score history unavailable.");
    });
    return () => { current = false; };
  }, [closing, session?.completedAt, clubId, applicationId, roundId, historyRetry]);
  const closingHeading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => { if ((closing || session?.completedAt) && (typeof document === "undefined" || document.activeElement !== miscellaneousNotes.current)) closingHeading.current?.focus({ preventScroll: true }); }, [closing, session?.completedAt]);
  const savingRef = useRef(false),
    mounted = useRef(true),
    sessionRef = useRef<InterviewSessionData | null>(initialSession || null);
  const draftRef = useRef(draft), savedRef = useRef(saved);
  savedRef.current = saved;
  const pendingSave = useRef<Promise<boolean | undefined> | null>(null);
  const finishingRef = useRef(false);
  draftRef.current = draft;
  const serialized = JSON.stringify(draft),
    dirty = !!session && !session.completedAt && serialized !== saved;
  function openSharedQuestion(question: KitQuestion, focus: boolean) {
    const record = sessionRef.current;
    if (!record || record.completedAt || draftRef.current.postInterview) return;
    if (!record.questions.some(q => q.id === question.id) && !draftRef.current.additionalQuestions.some(q => q.id === question.id)) {
      if (draftRef.current.additionalQuestions.length >= 30) { setCollaborationMessage("Your session has reached its question limit. Your private notes are safe."); return; }
      setDraft(d => d.additionalQuestions.some(q => q.id === question.id) ? d : ({ ...d, additionalQuestions: [...d.additionalQuestions, { id: question.id, question: question.prompt, bankQuestion: { guidance: question.guidance }, notes: "" }] }));
    }
    personalQuestion.current = false;
    suppressQuestionFocus.current = !focus;
    setSharedQuestion(question); setActiveQuestion(question.id); setPendingQuestion(null); setLibraryOpen(false);
  }
  useEffect(() => {
    const view = collaboration.view;
    if (!view || session?.completedAt || closing || view.revision <= sharedRevision.current) return;
    sharedRevision.current = view.revision;
    if (!view.selection) return;
    const { question, by } = view.selection;
    if (sharedQuestion?.id === question.id && activeQuestion === question.id) return;
    const element = document.activeElement;
    const typing = composing.current || !!element && !!formRef.current?.contains(element) && (element.tagName === "TEXTAREA" || element.tagName === "INPUT" || (element as HTMLElement).isContentEditable);
    if (dirty || typing || personalQuestion.current || saving || selecting || closingQuestion || ending) setPendingQuestion({ question, by, revision: view.revision });
    else { openSharedQuestion(question, false); setCollaborationMessage(by === "You" ? "" : `${by} selected this question.`); }
  // Incoming state never substitutes a draft or focuses a field.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collaboration.view, closing, session?.completedAt]);
  function selectBankQuestion(question: KitQuestion) {
    if (sessionRef.current?.completedAt || draftRef.current.postInterview || closingQuestionRef.current || endingRef.current) return;
    if (typeof window !== "undefined" && new URLSearchParams(window.location?.search).has("interviewTiming")) questionOpenedAt.current = performance.now();
    const pinned = sessionRef.current?.questions.find(q => q.id === question.id);
    const extra = draftRef.current.additionalQuestions.find(q => q.id === question.id && q.bankQuestion);
    const local = pinned || (extra ? { id: extra.id, prompt: extra.question, guidance: extra.bankQuestion!.guidance } : question);
    openSharedQuestion(local, true);
    if (activeQuestionRef.current === local.id) { activeNotes.current?.focus(); finishQuestionTiming(); }
    selectionIntent.current = { question: local, sequence: ++selectionSequence.current };
    setSelecting(true); setShareFailed(null); setCollaborationMessage("");
    if (!savingRef.current && JSON.stringify(draftRef.current) !== savedRef.current) void persist();
    if (selectionFlight.current) return;
    const flight = (async () => {
      while (selectionIntent.current && mounted.current && !sessionRef.current?.completedAt && !draftRef.current.postInterview) {
        const intent = selectionIntent.current; selectionIntent.current = null;
        try {
          const result = await collaboration.select(intent.question.id);
          sharedRevision.current = Math.max(sharedRevision.current, result.revision);
          if (mounted.current && intent.sequence === selectionSequence.current && activeQuestionRef.current === intent.question.id && !draftRef.current.postInterview) setSharedQuestion(result.question);
        } catch (e) {
          // Removed from the panel: stop sharing (no "could not be shared" or retry); the room takes over.
          if (isAccessRevoked(e) && accessRevoked.current) { selectionIntent.current = null; if (mounted.current) reportAccessRevoked(); return; }
          if (mounted.current && intent.sequence === selectionSequence.current) { setShareFailed(intent.question); setCollaborationMessage("This question is open locally, but could not be shared. Your private draft is retained."); }
        }
      }
    })();
    selectionFlight.current = flight;
    void flight.finally(() => { if (selectionFlight.current === flight) selectionFlight.current = null; if (mounted.current) setSelecting(false); });
  }
  async function acceptPendingQuestion() {
    if (!pendingQuestion || composing.current) return;
    if (!savingRef.current && JSON.stringify(draftRef.current) !== savedRef.current) void persist();
    openSharedQuestion(pendingQuestion.question, true);
    setCollaborationMessage(pendingQuestion.by === "You" ? "" : `${pendingQuestion.by} selected this question.`);
  }
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    let current = true;
    // The queue already authorized and loaded this exact destination. A keyed
    // subtree owns its state; do not reopen it and overwrite typing after arrival.
    if (initialSession && retry === 0) return;
    openInterviewSession({ clubId, applicationId, roundId })
      .then((record) => {
        if (current) {
          sessionRef.current = record;
          setSession(record);
          setDraft(record.draft);
          setSaved(JSON.stringify(record.draft));
          setError("");
        }
      })
      .catch((e) => {
        if (current && isAccessRevoked(e) && accessRevoked.current) { reportAccessRevoked(); return; }
        if (current)
          setError(
            userMessage(e, "Could not open interview."),
          );
      });
    return () => {
      current = false;
    };
  }, [clubId, applicationId, roundId, retry, initialSession]);
  useEffect(() => {
    onState(dirty || !!newQuestion.trim(), saving || closingQuestion);
    return () => onState(false, false);
  }, [dirty, saving, closingQuestion, newQuestion, onState]);
  async function persist(complete = false, next = false, patch?: Partial<InterviewDraft>): Promise<boolean | undefined> {
    if (finishingRef.current || (complete && recovery.recovery != null)) return;
    if (complete) { finishingRef.current = true; setCompleting(true); }
    try {
      // Completion owns the queue before waiting. Blur/visibility flushes must
      // not start another draft write ahead of the explicit submission.
      while (pendingSave.current) await pendingSave.current;
      if (!complete && finishingRef.current) return;
      const record = sessionRef.current;
      if (!record || record.completedAt) return;
      if (complete && draftRef.current.score === null) {
        setError("Choose an overall score before ending the post-interview.");
        return false;
      }
      if (complete && interviewThoughtWordCount(draftRef.current.finalInterviewThoughts) > FINAL_INTERVIEW_THOUGHTS_WORD_LIMIT) {
        setError(`${review ? "Final thoughts" : "Final interview thoughts"} must be 50 words or fewer. Shorten your draft, then retry.`);
        return false;
      }
      if (complete && newQuestion.trim()) {
        setError("Add or clear the additional question before completing.");
        return;
      }
      savingRef.current = true;
      setSaving(true);
      setError("");
      setConnection(null);
      setFailedFinish(false);
      const snapshot = structuredClone({ ...draftRef.current, ...patch });
      const request = (async () => { try {
        const result = await saveInterviewSession({
          clubId,
          applicationId,
          roundId,
          revision: record.revision,
          draft: snapshot,
          complete,
        });
        if (complete && (!result.session.completedAt || !result.evaluation)) {
          throw Error("Submission was not acknowledged.");
        }
        sessionRef.current = { ...record, ...result.session };
        if (mounted.current) {
          setSession(sessionRef.current);
          savedRef.current = JSON.stringify(snapshot);
          setSaved(savedRef.current);
          // Apply the saved patch to the live ref now: a follow-up save in this same tick must not send the pre-patch draft.
          if (patch) { draftRef.current = { ...draftRef.current, ...patch }; setDraft(current => ({ ...current, ...patch })); }
          if (complete && result.evaluation) { setActiveQuestion(""); setDraft(result.session.draft); onComplete(result.evaluation, next); }
        }
        return true;
      } catch (failure) {
        // Removed from the panel: not a failed save. No retry; the room switches to its access-removed state.
        if (isAccessRevoked(failure) && accessRevoked.current) { if (mounted.current) reportAccessRevoked(); return false; }
        if (mounted.current) setFailedFinish(complete);
        // Private notes stay in memory and this tab's sessionStorage only; they save when the connection returns.
        if (mounted.current) {
          const problem = connectionProblem(failure);
          setConnection(problem);
          setError(problem ? connectionMessage(problem, recoveryRef.current?.copyScope ?? "tab") : userMessage(failure, "Your interview could not be saved. Retry, or refresh your access and revision."));
        }
        return false;
      } finally {
        savingRef.current = false;
        if (mounted.current) {
          setSaving(false);
        }
      } })();
      pendingSave.current = request;
      try { return await request; } finally { if (pendingSave.current === request) pendingSave.current = null; }
    } finally {
      if (complete) {
        finishingRef.current = false;
        if (mounted.current) setCompleting(false);
      }
    }
  }
  async function flushLatest() {
    if (pendingSave.current) await pendingSave.current;
    while (!finishingRef.current && sessionRef.current && !sessionRef.current.completedAt && JSON.stringify(draftRef.current) !== savedRef.current) {
      if (!(await persist())) throw new UserFacingError("Your private notes are retained. Retry before leaving.");
    }
  }
  // Unsaved private notes also survive a dropped connection and a reload: encrypted on this device (docs/interview-offline-notes.md).
  const recovery = useInterviewOfflineNotes({ scope: { clubId, applicationId, roundId }, session, draft, saved, dirty, restore: setDraft, flush: flushLatest, reconnect: () => setRetry(v => v + 1) });
  // The on-screen keyboard must not cover the field being typed in (phones and tablets).
  useKeepFocusedFieldVisible(formRef);
  const recoveryRef = useRef(recovery); recoveryRef.current = recovery;
  const notesKept = recovery.copyScope === false ? "" : recovery.copyScope === "device" ? " · notes kept on this device" : " · notes kept in this tab";
  useEffect(() => { if (!error) setConnection(null); }, [error]);
  useEffect(() => {
    const form = formRef.current;
    if (!form) return;
    form.addEventListener("focusout", recovery.onBlur);
    return () => form.removeEventListener("focusout", recovery.onBlur);
  }, [formRef, recovery.onBlur]);
  useEffect(() => {
    if (!dirty || !session || session.completedAt || error || recovery.recovery != null) return;
    const timer = setTimeout(() => {
      if (!savingRef.current && !finishingRef.current && !endingRef.current) void persist();
    }, 800);
    return () => clearTimeout(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serialized, saved, session?.id, saving, error, recovery.recovery]);
  if (!session)
    return (
      error ? <div className="space-y-3">{recovery.offlineBanner && <AutosaveStatus save={{ state: "offline", error: recovery.offlineBanner, flush: async () => setRetry(v => v + 1) }} />}<div role="alert" className="space-y-3"><p>{error}</p><Button variant="outline" onClick={() => setRetry(v => v + 1)}>Retry</Button></div>{recovery.unopenedText && <Textarea readOnly rows={6} aria-label="Your unsaved notes on this device (read-only)" value={recovery.unopenedText} />}</div> : <LoadingState label="Preparing your interview…" layout="interview" rows={3} />
    );
  function note(questionId: string, notes: string) {
    setDraft((d) => ({
      ...d,
      questionNotes: [
        ...d.questionNotes.filter((n) => n.questionId !== questionId),
        { questionId, notes },
      ],
    }));
  }
  const questions = [
    ...session.questions.map(q => ({ id: q.id, prompt: q.prompt, guidance: q.guidance, extra: false })),
    ...draft.additionalQuestions.map(q => ({ id: q.id, prompt: q.question, guidance: q.bankQuestion?.guidance || "", extra: true, bank: !!q.bankQuestion })),
  ];
  const ownActive = questions.find(q => q.id === activeQuestion);
  const active = ownActive && sharedQuestion?.id === ownActive.id && !personalQuestion.current ? { ...ownActive, ...sharedQuestion } : ownActive;
  const completedIds = session.draft.completedQuestionIds || [];
  const completed = questions.filter(q => completedIds.includes(q.id));
  const available = questions.filter(q => !completedIds.includes(q.id));
  const used = questions.filter(q => completedIds.includes(q.id) || (q.extra ? draft.additionalQuestions.some(n => n.id === q.id) : draft.questionNotes.some(n => n.questionId === q.id)));
  const reviewed = closing || session.completedAt ? used : completed;
  const disabled = !!session.completedAt || completing || closingQuestion || recovery.recovery != null;
  function questionNotes(id: string) { return draft.additionalQuestions.find(q => q.id === id)?.notes ?? draft.questionNotes.find(q => q.questionId === id)?.notes ?? ""; }
  function key(guidance: string) { return guidance ? <details className="oc-answer-key"><summary>Club answer key</summary><p className="oc-question-guidance">{guidance}</p></details> : null; }
  async function endInterview() {
    if (endingRef.current || sessionRef.current?.completedAt || closing) return;
    if (newQuestion.trim()) { setError("Add or cancel your original question before ending the interview."); return; }
    endingRef.current = true; setEnding(true);
    const moving: Flight[] = typeof window !== "undefined" && window.matchMedia("(min-width: 1024px) and (prefers-reduced-motion: no-preference)").matches ? used.filter(q => !completedIds.includes(q.id)).flatMap(q => {
      const source = questionNodes.current.get(q.id);
      if (!source || !source.animate) return [];
      const r = source.getBoundingClientRect();
      return [{ id: q.id, prompt: q.prompt, notes: questionNotes(q.id), from: { left: r.left, top: r.top, width: r.width, height: Math.min(r.height, 220) } }];
    }) : [];
    const ok = await persist(false, false, { postInterview: true });
    if (ok && mounted.current) {
      setExpandedQuestions([]); setFlights(moving);
      setAnnouncement(`${review ? "Review" : "Post-interview"} draft saved. Choose your score when ready.`);
    }
    endingRef.current = false; if (mounted.current) setEnding(false);
  }
  function scoreKey(event: KeyboardEvent<HTMLInputElement>) {
    if (disabled || event.altKey || event.ctrlKey || event.metaKey) return;
    // Arrow keys move a whole point; Shift + arrows keep half points within reach.
    const arrow = event.shiftKey ? 0.5 : 1;
    const steps: Record<string, number> = { ArrowLeft: -arrow, ArrowDown: -arrow, ArrowRight: arrow, ArrowUp: arrow, PageDown: -1, PageUp: 1 };
    if (event.key !== "Home" && event.key !== "End" && !(event.key in steps)) return;
    // Own the keyboard step rather than reading a potentially stale native value
    // on keyup. Prevent the browser from applying the same step a second time.
    event.preventDefault();
    setDraft(current => ({ ...current, score: event.key === "Home" ? 1 : event.key === "End" ? 10 : Math.max(1, Math.min(10, Math.round((current.score ?? 1) * 2) / 2 + steps[event.key])) }));
  }
  const libraryQuestions = (library.length ? library : session.questions).filter(q => `${q.prompt} ${q.guidance}`.toLowerCase().includes(search.toLowerCase()));
  async function closeQuestion() {
    if (!active || disabled || closingQuestionRef.current) return;
    closingQuestionRef.current = true;
    setClosingQuestion(true);
    const origin = !completedIds.includes(active.id) ? captureQuestionCompletion(completionSource.current) : null;
    const ok = await persist(false, false, { completedQuestionIds: [...new Set([...(draft.completedQuestionIds || []), active.id])] });
    if (mounted.current) {
      questionFocusAfterSave.current = ok ? "bank" : "notes";
      if (ok) {
        setActiveQuestion(""); setLibraryOpen(false); setAnnouncement("Question saved and moved to your completed questions.");
        setClosingQuestion(false); closingQuestionRef.current = false;
        if (origin) setCompletionMotion({ id: active.id, origin });
      }
      setClosingQuestion(false);
    }
    closingQuestionRef.current = false;
  }
  async function submitOffScript() {
    if (addingOffScript.current || disabled || ending) return;
    const prompt = newQuestion.trim();
    if (!prompt) { setOriginalError("Enter a question before adding it."); return; }
    if (draftRef.current.additionalQuestions.length >= 30) { setOriginalError("Your session has reached its question limit."); return; }
    addingOffScript.current = true; setAddingOriginal(true); setOriginalError("");
    const id = pendingOriginalId.current ??= crypto.randomUUID();
    // Current interview only: the draft's additional questions, never the club's master kit. No answer key.
    const additionalQuestions = [...draftRef.current.additionalQuestions.filter(q => q.id !== id), { id, question: prompt, notes: "" }];
    const ok = await persist(false, false, { additionalQuestions });
    addingOffScript.current = false;
    if (!mounted.current) return;
    setAddingOriginal(false);
    if (ok) {
      pendingOriginalId.current = null;
      setNewQuestion(""); setOffScriptOpen(false); setLibraryOpen(false); setError("");
      // Saved first, then shared like a bank question: the room follows it; notes stay private.
      selectBankQuestion({ id, prompt, guidance: "" });
      setAnnouncement("Original question added and shared with the room. Your private notes are ready.");
    } else {
      // Keep the typed question and offer an explicit retry; the general save banner is not the recovery path here.
      setError("");
      setOriginalError("Couldn’t save your question. Your text is still here.");
      setTimeout(() => originalField.current?.focus(), 0);
    }
  }
  function cancelOriginal() {
    if (addingOffScript.current) return;
    setNewQuestion(""); setOffScriptOpen(false); setOriginalError(""); pendingOriginalId.current = null;
    originalControl.current?.focus();
  }
  async function refreshRevision() {
    if (savingRef.current) return;
    savingRef.current = true; setSaving(true);
    try {
      const fresh = await openInterviewSession({ clubId, applicationId, roundId });
      if (fresh.completedAt) { sessionRef.current = fresh; setSession(fresh); setFailedFinish(false); setError("Submitted elsewhere. Your unsaved text remains visible but cannot be submitted again. Reopen the interview to read the saved review."); return; }
      sessionRef.current = fresh; setSession(fresh);
      setDraft(local => ({ ...local, completedQuestionIds: [...new Set([...(fresh.draft.completedQuestionIds || []), ...(local.completedQuestionIds || [])])], additionalQuestions: [...fresh.draft.additionalQuestions.filter(q => !local.additionalQuestions.some(l => l.id === q.id)), ...local.additionalQuestions] }));
      setError("Revision refreshed. Review your retained text, then choose Retry save.");
    } catch (e) { setError(userMessage(e, "Could not refresh access and revision.")); }
    finally { savingRef.current = false; setSaving(false); }
  }
  async function nextApplicant() {
    if (!sessionRef.current?.completedAt || nextBusyRef.current || !onNextApplicant) return;
    nextBusyRef.current = true; setNextBusy(true); setNextError("");
    try {
      const found = await onNextApplicant(collaboration.clientId);
      if (mounted.current) setNoMoreApplicants(!found);
    } catch (e) {
      // Removed from the panel: the room shows its access-removed state; no advance happened.
      if (isAccessRevoked(e) && accessRevoked.current) { if (mounted.current) reportAccessRevoked(); return; }
      if (mounted.current) setNextError("Could not load the next applicant. Your submitted review is safe. Retry to check your current access and assignments.");
    } finally {
      nextBusyRef.current = false;
      if (mounted.current) setNextBusy(false);
    }
  }
  const simulation = collaboration.view?.simulated ? <><p>Alex is simulated. This does not demonstrate real multi-user behavior.</p><Button type="button" variant="ghost" onClick={async () => { (await demoCollaboration()).simulateDemoInterviewSelection({ clubId, applicationId, roundId }); void collaboration.refresh(); }}>Simulate question selection</Button><Button type="button" variant="ghost" onClick={async () => { (await demoCollaboration()).simulateDemoInterviewChat({ clubId, applicationId, roundId }); void collaboration.refresh(); }}>Simulate chat message</Button><Button type="button" variant="ghost" onClick={async () => { const simulation = await demoCollaboration(); try { simulation.simulateDemoInterviewAdvance({ clubId, applicationId, roundId }); void collaboration.refresh(); } catch { setCollaborationMessage("No sample candidates left."); } }}>Simulate next-candidate invitation</Button></> : null;
  const chat = <InterviewRoomChat key={session.id} scope={{ clubId, applicationId, roundId }} chat={collaboration.view ? collaboration.view.chat ?? null : undefined} onSent={collaboration.refresh} onAccessRevoked={widgetAccessRevoked} />;
  return <form ref={formRef} id="interview-evaluation" className="oc-focused-interview min-w-0" data-unsaved={dirty || !!newQuestion.trim()} data-saving={saving} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} onSubmit={e => { e.preventDefault(); }}>
    {room && <div className="oc-room-topbar">
      <div className="oc-room-title"><span className="oc-room-badge" aria-hidden="true">{room.badge}</span><span className="oc-room-title-text"><span className="sr-only">{room.club} · </span>{room.round || room.club}</span></div>
      {(demoGuide || simulation) && <Popover><PopoverTrigger asChild><Button type="button" variant="accent" size="sm" className="oc-room-demo-chip">{demoGuide ? `Demo mode · ${room.badge} interview guide` : "Demo collaboration simulation"}</Button></PopoverTrigger>
        <PopoverContent align="start" className="oc-room-demo-guide w-96 max-w-[calc(100vw-2rem)] space-y-4">{demoGuide}{simulation && <section aria-label="Demo collaboration simulation" className="space-y-2 border-t pt-3 text-sm"><h3 className="font-medium">Demo collaboration simulation</h3>{simulation}</section>}</PopoverContent></Popover>}
      <div className="oc-room-topbar-end">
        <div className="oc-room-presence" role="group" aria-label="Room participants">
          {collaboration.view ? <><span className="oc-room-avatars" aria-hidden="true">{collaboration.view.participants.slice(0, 4).map(p => <Avatar key={p.id} className="oc-room-avatar" title={p.name}><AvatarFallback>{participantInitials(p.name)}</AvatarFallback></Avatar>)}</span><span className="sr-only">{collaboration.view.participants.map(p => p.name).join(", ")}</span><span>In this room</span></> : <span>Connecting to panel…</span>}
          {collaboration.error && <span role="status">{collaboration.error} <Button type="button" variant="ghost" size="sm" onClick={() => void collaboration.refresh()}>Retry connection</Button></span>}
        </div>
        {chat}
        {onExitRoom && <Button type="button" variant="outline" className="oc-room-exit" onClick={onExitRoom}><X aria-hidden="true" />Exit</Button>}
      </div>
    </div>}
    <header className="oc-room-header">
      <div className="oc-room-toolbar-start">{toolbar?.(!!session.completedAt)}</div>
      {!session.completedAt && <InterviewTimer key={session.id} scope={{ clubId, applicationId, roundId }} shared={collaboration.view?.timer} paused={closing || !!session.completedAt} timing={collaboration.view?.timing !== undefined ? collaboration.view.timing : session.timing} onAccessRevoked={widgetAccessRevoked} />}
      {recovery.recovery != null && <AutosaveStatus save={{ ...recovery, state: "idle", error: "", flush: flushLatest }} />}
      {recovery.deviceNotice && <p role="status" className="text-xs text-muted-foreground">{recovery.deviceNotice}</p>}
      {recovery.offlineBanner && !session.completedAt && <AutosaveStatus save={{ state: "offline", error: recovery.offlineBanner, flush: flushLatest }} />}
      <div className="oc-room-save"><span role="status" aria-live="polite">{session.completedAt ? "Submitted · Read only" : error ? (connection === "offline" ? `Offline${notesKept}` : connection === "unreachable" ? `Couldn’t reach OutClass${notesKept}` : "Couldn’t save") : saving || dirty ? "Saving…" : "All changes saved"}</span>{error && !session.completedAt && <Button type="button" variant="ghost" disabled={saving} onClick={() => void persist(failedFinish)}>Retry</Button>}{!session.completedAt && !closing && <Button type="button" disabled={advancing || ending || closingQuestion || completing} onClick={() => void endInterview()}>{ending ? "Saving interview…" : "End current interview"}</Button>}</div>
    </header>
    <p role="status" aria-live="polite" className="sr-only">{announcement}</p>
    {!room && <div className="oc-room-collaboration" aria-label="Room participants">
      <span>{collaboration.view ? `${collaboration.view.participants.map(p => p.name).join(" · ")} · In this room` : "Connecting to panel…"}</span>
      {collaboration.error && <span role="status">{collaboration.error} <Button type="button" variant="ghost" onClick={() => void collaboration.refresh()}>Retry connection</Button></span>}
      {chat}
      {simulation && <details><summary>Demo collaboration simulation</summary>{simulation}</details>}
    </div>}
    <div className="oc-interview-columns grid items-start">
      {context}
      <div className="oc-question-workspace min-w-0">
        <div className="oc-candidate-content">
        {collaborationMessage && <p role="status" className="text-xs text-muted-foreground">{collaborationMessage}</p>}
        {selecting && <p role="status" className="text-xs text-muted-foreground">Sharing question… You can keep typing.</p>}
        {shareFailed && <Button type="button" variant="ghost" disabled={!!session.completedAt || closing} onClick={() => selectBankQuestion(shareFailed)}>Retry sharing question</Button>}
        {pendingQuestion && !closing && !session.completedAt && <div className="oc-shared-question-pending" role="status"><span>{pendingQuestion.by} selected a question. Your private work stays here.</span><Button type="button" variant="outline" disabled={saving || completing || closingQuestion || ending} onClick={() => void acceptPendingQuestion()}>Open question</Button></div>}
        {error && <div role="alert" className="space-y-2 text-sm text-destructive">{error} Your text remains here.<div className="flex flex-wrap gap-2"><Button type="button" variant="outline" disabled={saving || !!session.completedAt} onClick={() => void persist(failedFinish)}>{failedFinish ? "Retry end post-interview" : "Retry save"}</Button><Button type="button" variant="ghost" disabled={saving} onClick={() => void refreshRevision()}>Load latest version, keep my text</Button></div></div>}
        {(!closing && !session.completedAt) || (session.completedAt && activeQuestion) ? <>
        {session.completedAt && <Button type="button" variant="ghost" onClick={() => setActiveQuestion("")}>Back to submitted review</Button>}
        <div className="oc-question-heading"><h2 tabIndex={-1} data-candidate-focus>Interview questions</h2><div className="oc-question-heading-actions"><Button ref={bankControl} type="button" variant="outline" disabled={closingQuestion || ending} aria-expanded={libraryOpen} aria-controls="interview-bank" onClick={() => setLibraryOpen(v => !v)}>Question bank</Button>{!session.completedAt && <Button ref={originalControl} type="button" variant="outline" className="oc-add-original" aria-label="Add original question" aria-expanded={offScriptOpen} aria-controls="interview-original-question" disabled={disabled || ending || addingOriginal} onClick={() => { if (offScriptOpen) cancelOriginal(); else { setOriginalError(""); setOffScriptOpen(true); } }}><Plus aria-hidden="true" />Add question</Button>}</div></div>
        {offScriptOpen && !session.completedAt && <fieldset id="interview-original-question" disabled={completing || closingQuestion || ending || addingOriginal} className="oc-original-question space-y-2"><label htmlFor="new-interview-question" className="text-sm font-medium">Original question</label>
          {/* eslint-disable-next-line jsx-a11y/no-autofocus -- The interviewer explicitly opened the question field; focus enters its labelled field. */}
          <Textarea ref={originalField} id="new-interview-question" autoFocus rows={2} maxLength={3000} aria-describedby="original-question-keyboard" aria-invalid={!!originalError} value={newQuestion} onChange={e => { setNewQuestion(e.target.value); if (originalError) setOriginalError(""); }} onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); cancelOriginal(); return; } composerEnter(e, () => void submitOffScript()); }} />
          {originalError && <p role="alert" className="text-sm text-destructive">{originalError}</p>}
          <div className="flex flex-wrap items-center gap-2"><Button type="button" variant="outline" size="sm" disabled={!newQuestion.trim() || addingOriginal || draft.additionalQuestions.length >= 30} onClick={() => void submitOffScript()}>{addingOriginal ? "Adding…" : originalError && newQuestion.trim() ? "Retry" : "Add question"}</Button><Button type="button" variant="ghost" size="sm" disabled={addingOriginal} onClick={cancelOriginal}>Cancel</Button></div>
          <p id="original-question-keyboard" className="text-xs text-muted-foreground">Enter to add · Shift+Enter for a new line · Esc to cancel</p></fieldset>}
        <a href="#interview-completed" className="inline-flex min-h-11 items-center text-sm underline underline-offset-4 lg:hidden">Your completed questions · {completed.length}</a>
        {libraryOpen && <Panel as="section" id="interview-bank" aria-label="Round question bank" className="space-y-3">
          {session.instructions && <p className="whitespace-pre-wrap text-xs text-muted-foreground">{session.instructions}</p>}
          <h3 className="text-sm font-medium">Round question bank</h3><p className="text-xs text-muted-foreground">Browse the current kit. Existing interview questions keep their original wording.</p>
          <Input aria-label="Search question bank" placeholder="Search questions…" value={search} onChange={e => setSearch(e.target.value)} />
          {libraryLoading && <LoadingState label="Loading round question bank…" layout="rows" rows={2} />}
          {libraryError && <p role="alert">{libraryError} <Button type="button" variant="ghost" onClick={() => setLibraryRetry(v => v + 1)}>Retry bank</Button></p>}
          <ul className="space-y-3">{libraryQuestions.map(q => { const existing = questions.find(item => item.id === q.id); return <li key={q.id} className="space-y-2 border-t pt-3"><p className="break-words text-sm font-medium">{q.prompt}</p>{key(q.guidance)}<Button type="button" size="sm" variant="outline" disabled={disabled || (!existing && draft.additionalQuestions.length >= 30)} onClick={() => void selectBankQuestion(q)}>{existing ? "Open shared question" : "Use question"}</Button></li>; })}</ul>
          {!libraryLoading && !libraryQuestions.length && <p className="text-sm text-muted-foreground">No matching questions in this bank.</p>}
        </Panel>}
        <div ref={completionSource} className="oc-question-completion-source">
        {!active && <section className="oc-question-agenda" aria-label="Available questions"><h3>Available questions · {available.length}</h3><ol>{available.map(q => <li key={q.id}><button ref={el => { if (el) questionNodes.current.set(q.id, el); else questionNodes.current.delete(q.id); }} type="button" disabled={ending || closingQuestion} onClick={() => void selectBankQuestion(q)} className="oc-question-row"><span>{q.prompt}</span>{q.extra && !("bank" in q && q.bank) && <span className="oc-question-kind">Off-script</span>}</button></li>)}</ol>{!available.length && <p className="text-sm text-muted-foreground">Browse the bank or reopen a completed question.</p>}</section>}
        {active ? <section ref={el => { if (el) questionNodes.current.set(active.id, el); else questionNodes.current.delete(active.id); }} className="oc-active-question space-y-4" aria-label="Active question">
          <Button type="button" variant="ghost" onClick={() => { setActiveQuestion(""); setLibraryOpen(false); bankControl.current?.focus(); }}>Back to question bank</Button>
          <h3 ref={activeHeading} tabIndex={-1} className="break-words">{active.prompt}</h3>
          {completedIds.includes(active.id) && <p className="text-xs text-primary">Completed by you{session.completedAt ? " · Read only" : " · Notes can still be revised"}</p>}
          {key(active.guidance)}
          <label htmlFor={`active-notes-${active.id}`}>Your private notes</label>
          <Textarea ref={activeNotes} id={`active-notes-${active.id}`} disabled={disabled || ending} rows={8} maxLength={10000} aria-describedby={!session.completedAt ? "question-notes-keyboard" : undefined} onKeyDown={e => composerEnter(e, () => { if (!disabled && !ending) return closeQuestion(); })} value={active.extra ? draft.additionalQuestions.find(q => q.id === active.id)?.notes || "" : draft.questionNotes.find(q => q.questionId === active.id)?.notes || ""} onChange={e => active.extra ? setDraft(d => ({ ...d, additionalQuestions: d.additionalQuestions.map(q => q.id === active.id ? { ...q, notes: e.target.value } : q) })) : note(active.id, e.target.value)} />
          {!session.completedAt && <p id="question-notes-keyboard" className="text-xs text-muted-foreground">Enter to save &amp; close · Shift+Enter for a new line</p>}
          {!session.completedAt && <Button type="button" disabled={ending || closingQuestion || completing} onClick={() => void closeQuestion()}>{closingQuestion ? "Saving question…" : "Save & close"}</Button>}
        </section> : null}
        </div>
        </> : <section aria-label={session.completedAt ? "Submitted review" : review ? "Your score" : "Post-interview"} className="oc-post-interview space-y-5" style={flights.length ? { opacity: 0 } : undefined}>
          <h2 ref={closingHeading} tabIndex={-1} data-candidate-focus>{session.completedAt ? (review ? "Review complete" : "Interview complete") : review ? "Your score" : "Post-interview"}</h2><p className="text-sm text-muted-foreground">{session.completedAt ? "Your review was submitted and is read only. Other interviewers finish independently." : "Take time to discuss before choosing your own score."}</p>
          {session.completedAt && <RoundScore review={review} scope={{ clubId, applicationId, roundId }} onAccessRevoked={widgetAccessRevoked} />}
          <a href="#interview-completed" className="inline-flex min-h-11 items-center text-sm underline underline-offset-4 lg:hidden">Miscellaneous notes and question review</a>
          <fieldset disabled={disabled} className="space-y-3"><label htmlFor="final-interview-thoughts">{review ? "Final thoughts" : "Final interview thoughts"}</label>
            {session.completedAt ? <p className="whitespace-pre-wrap break-words">{draft.finalInterviewThoughts || "None recorded."}</p> : <><p id="final-interview-thoughts-help" className="text-sm text-muted-foreground">Summarize your assessment in 2–3 sentences. Maximum 50 words.</p><Textarea id="final-interview-thoughts" rows={4} aria-describedby="final-interview-thoughts-help final-interview-thoughts-count" aria-invalid={interviewThoughtWordCount(draft.finalInterviewThoughts) > FINAL_INTERVIEW_THOUGHTS_WORD_LIMIT} value={draft.finalInterviewThoughts || ""} onChange={e => setDraft(d => ({ ...d, finalInterviewThoughts: e.target.value }))} /><p id="final-interview-thoughts-count" role="status" className={interviewThoughtWordCount(draft.finalInterviewThoughts) > FINAL_INTERVIEW_THOUGHTS_WORD_LIMIT ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>{interviewThoughtWordCount(draft.finalInterviewThoughts)} / 50 words</p>{interviewThoughtWordCount(draft.finalInterviewThoughts) > FINAL_INTERVIEW_THOUGHTS_WORD_LIMIT && <p className="text-sm text-destructive">Shorten your draft to 50 words before submitting. Your text is retained.</p>}</>}
            {draft.applicantQuestions && <section aria-label="Historical applicant questions"><h3>Questions the applicant asked · Historical</h3><p className="whitespace-pre-wrap break-words">{draft.applicantQuestions}</p></section>}
            {!session.completedAt && (historyError || history === null || history.length > 0) && <div className="oc-score-history"><h3>Your last {history?.length && history.length > 1 ? `${history.length} scores` : "score"} in this room</h3>{historyError ? <p role="alert">{historyError} <Button type="button" variant="ghost" onClick={() => setHistoryRetry(v => v + 1)}>Retry history</Button></p> : history === null ? <LoadingState label="Loading your scores…" layout="rows" rows={2} /> : <ul>{history.map(h => <li key={h.id}><span>{h.name}</span><span>{h.score} / 10</span></li>)}</ul>}</div>}
            <label htmlFor="interview-score" className="block">Your score · <span aria-live="polite">{draft.score === null ? "Not scored" : `${draft.score} / 10`}</span></label>
            {session.completedAt ? null : <input id="interview-score" type="range" min={1} max={10} step={0.5} value={draft.score ?? 1} disabled={disabled} aria-valuetext={draft.score === null ? "Not scored; interact to select a score" : `${draft.score} out of 10`} className="min-h-11 w-full accent-foreground cursor-pointer disabled:opacity-50" onChange={e => { const score = Number(e.currentTarget.value); setDraft(d => ({ ...d, score })); }} onPointerUp={e => { const score = Number(e.currentTarget.value); setDraft(d => ({ ...d, score })); }} onKeyDown={scoreKey} />}
            {!session.completedAt && <p className="text-xs text-muted-foreground">{draft.score === null ? "Drag to choose a score from 1 to 10, or use the arrow keys." : "1 to 10. Arrow keys move a whole point; hold Shift for half points."}</p>}
          </fieldset>
          {!session.completedAt ? <div className="flex flex-wrap gap-2"><Button type="button" disabled={completing || ending || draft.score === null || interviewThoughtWordCount(draft.finalInterviewThoughts) > FINAL_INTERVIEW_THOUGHTS_WORD_LIMIT} onClick={() => setConfirmScore(draft.score)}>{completing ? "Submitting…" : "Submit review"}</Button><Button type="button" variant="ghost" disabled={ending || completing} onClick={() => { setExpandedQuestions([]); setClosing(false); }}>Keep interviewing</Button>{draft.score === null && !completing && <p className="basis-full text-xs text-muted-foreground">Choose a score to submit your review.</p>}{draft.score !== null && confirmScore === draft.score && <div role="group" aria-label="Confirm your score" className="basis-full space-y-2 rounded-xl border p-3 text-sm"><p>Submit a score of {draft.score} / 10? You can&apos;t change your score or final thoughts after you submit.</p><div className="flex flex-wrap gap-2"><Button type="button" disabled={completing || ending || interviewThoughtWordCount(draft.finalInterviewThoughts) > FINAL_INTERVIEW_THOUGHTS_WORD_LIMIT} onClick={() => void persist(true)}>{completing ? "Submitting…" : `Submit ${draft.score} / 10`}</Button><Button type="button" variant="ghost" disabled={completing} onClick={() => setConfirmScore(null)}>Change score</Button></div></div>}</div> : <div className="space-y-3">
            {nextError && <p role="alert" className="text-sm text-destructive">{nextError}</p>}
            {noMoreApplicants && <p role="status" className="font-medium">No more applicants</p>}
            {onNextApplicant && <Button type="button" disabled={nextBusy} onClick={() => void nextApplicant()}>{nextBusy ? "Loading next candidate…" : noMoreApplicants ? "Check for new assignments" : <>Next candidate<ArrowRight size={16} aria-hidden="true" /></>}</Button>}
            {onReturnToList && <Button type="button" variant="outline" disabled={nextBusy} onClick={onReturnToList}>Return to interview list</Button>}
          </div>}
        </section>}
        </div>
      </div>
      <aside id="interview-completed" tabIndex={-1} aria-label="Your notes and completed questions" className="min-w-0">
        <div className="oc-candidate-content">
        <div className="oc-miscellaneous-notes"><label htmlFor="additional-interview-notes">Miscellaneous notes</label><Textarea ref={miscellaneousNotes} id="additional-interview-notes" rows={5} maxLength={20000} disabled={!!session.completedAt || completing || recovery.recovery != null} value={draft.additionalNotes ?? draft.overallReview} onChange={e => setDraft(d => ({ ...d, additionalNotes: e.target.value }))} /></div>
        <EarlierRounds key={`${applicationId}:${roundId}`} scope={{ clubId, applicationId, roundId }} onAccessRevoked={widgetAccessRevoked} />
        <h2>{closing || session.completedAt ? "Your question notes" : "Completed questions"} <span className="oc-completed-count">{reviewed.length}</span></h2>
        <ul>{reviewed.map(q => { const notes = questionNotes(q.id), open = expandedQuestions.includes(q.id), done = completedIds.includes(q.id); return <li key={q.id} style={flights.some(f => f.id === q.id) ? { opacity: 0 } : undefined} ref={el => { if (el) rowNodes.current.set(q.id, el); else rowNodes.current.delete(q.id); }}>
          <button type="button" aria-expanded={open} aria-controls={`question-review-${q.id}`} onClick={() => setExpandedQuestions(ids => open ? ids.filter(id => id !== q.id) : [...ids, q.id])} className="oc-completed-row">
            {done ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" /> : <span className="oc-used-indicator" aria-hidden="true">·</span>}
            <span><span className="oc-completed-prompt">{q.prompt}</span><span className="oc-question-kind">{done ? "Completed" : "Used · Not marked complete"}{q.extra && !("bank" in q && q.bank) ? " · Off-script" : ""}</span>{notes && <span className="oc-note-preview">{notes}</span>}</span>
          </button>
          <div id={`question-review-${q.id}`} className="oc-question-review" data-open={open} inert={!open}><div><div className="oc-question-review-content">
            <p className="text-sm">{q.prompt}</p>{key(q.guidance)}<label htmlFor={`review-notes-${q.id}`}>Your private notes</label>
            <Textarea id={`review-notes-${q.id}`} rows={4} maxLength={10000} disabled={disabled} value={notes} onChange={e => q.extra ? setDraft(d => ({ ...d, additionalQuestions: d.additionalQuestions.map(item => item.id === q.id ? { ...item, notes: e.target.value } : item) })) : note(q.id, e.target.value)} />
            {!closing && !session.completedAt && <Button type="button" variant="ghost" onClick={() => { personalQuestion.current = true; setSharedQuestion(null); setActiveQuestion(q.id); setExpandedQuestions([]); }}>Reopen question</Button>}
          </div></div></div>
        </li>; })}</ul>
        {!reviewed.length && <p className="oc-completed-empty text-sm text-muted-foreground">{closing || session.completedAt ? "No question notes recorded." : "Saved questions appear here."}</p>}
        </div>
      </aside>
    </div>
    {collaboration.view?.invitation && <aside className="oc-room-invitation" aria-label="Invitation to another interview" role="status"><p>{collaboration.view.invitation.sender} moved to {collaboration.view.invitation.candidate}’s interview. Would you like to join?</p>{!session.completedAt && <p>Finish your current review before joining.</p>}<div><Button type="button" disabled={nextBusy || completing || saving} onClick={() => {
      if (!session.completedAt) { setCollaborationMessage("Finish your current review before joining."); return; }
      const invitationId = collaboration.view!.invitation!.id;
      if (!onNextApplicant || nextBusyRef.current) return;
      nextBusyRef.current = true; setNextBusy(true);
      void onNextApplicant(collaboration.clientId, invitationId).catch(e => { if (!mounted.current) return; if (isAccessRevoked(e) && accessRevoked.current) { reportAccessRevoked(); return; } setCollaborationMessage("Could not join. Retry after checking current assignments; your review is safe."); }).finally(() => { nextBusyRef.current = false; if (mounted.current) setNextBusy(false); });
    }}>Proceed</Button>{!session.completedAt && <Button type="button" variant="outline" disabled={saving || completing || ending} onClick={() => { if (!closing) void endInterview(); else closingHeading.current?.focus({ preventScroll: false }); }}>Finish current review</Button>}<Button type="button" variant="ghost" disabled={nextBusy} onClick={() => void collaboration.dismiss(collaboration.view!.invitation!.id).catch(e => { if (!mounted.current) return; if (isAccessRevoked(e) && accessRevoked.current) { reportAccessRevoked(); return; } setCollaborationMessage("Could not dismiss the invitation. Retry Stay here."); })}>Stay here</Button></div></aside>}
    {flights.map(f => <div key={f.id} ref={el => { if (el) flightNodes.current.set(f.id, el); else flightNodes.current.delete(f.id); }} className="oc-question-flight" aria-hidden="true" inert style={{ left: f.from.left, top: f.from.top, width: f.from.width, height: f.from.height }}><div style={{ width: f.from.width }}><p>{f.prompt}</p>{f.notes && <p className="oc-note-preview">{f.notes}</p>}</div></div>)}
  </form>;
}

/** Up to two initials for a room participant's avatar (the full names are read out beside it). */
function participantInitials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return (parts.length > 1 ? [parts[0], parts[parts.length - 1]] : parts).map(part => Array.from(part)[0] ?? "").join("").toLocaleUpperCase();
}
