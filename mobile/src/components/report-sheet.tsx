import { useMutation } from "@tanstack/react-query";
import * as WebBrowser from "expo-web-browser";
import { useRef, useState } from "react";
import { ScrollView, View, useWindowDimensions } from "react-native";
import { type BlockTarget, useSetClubBlock } from "~/components/block-club";
import { ChoiceChips } from "~/components/choice-chips";
import { Field } from "~/components/field";
import { Flag } from "~/components/icons";
import { Sheet } from "~/components/sheet";
import { Text } from "~/components/text";
import { Button, IconButton } from "~/components/ui";
import { api, errorMessage } from "~/lib/api";
import { config } from "~/lib/config";
import { haptics } from "~/lib/haptics";
import { useTheme } from "~/lib/theme";

/** What can be reported: the web's report targets (lib/content-reports.ts `reportTargetSchema`). */
export type ReportTarget = { type: "club"; id: string } | { type: "event"; id: string } | { type: "event-flyer"; eventId: string } | { type: "announcement"; id: string };
type Reason = "SPAM" | "HARASSMENT" | "INAPPROPRIATE" | "IMPERSONATION" | "COPYRIGHT" | "OTHER";
// Same labels as the web's `reportReasonLabels`.
const reasons: { value: Reason; label: string }[] = [
  { value: "SPAM", label: "Spam" },
  { value: "HARASSMENT", label: "Harassment or bullying" },
  { value: "INAPPROPRIATE", label: "Inappropriate content" },
  { value: "IMPERSONATION", label: "Impersonation" },
  { value: "COPYRIGHT", label: "Copyright infringement" },
  { value: "OTHER", label: "Something else" },
];
const DETAILS_MAX = 1000;
/** `reportContent` answers refusals as data, not as an HTTP error. */
type ReportResult = { ok: true; message: string; dmcaHref?: string } | { ok: false; error: string };

/**
 * Report objectionable content to the OutClass team (App Store guideline 1.2). The server checks
 * the person can see the target, refuses their own club's content, dedupes and rate-limits, and
 * never tells the club who reported it. With `club`, a sent report also offers to block that club.
 */
export function ReportSheet({ open, onClose, target, subject, club }: { open: boolean; onClose: () => void; target: ReportTarget; subject: string; club?: BlockTarget }) {
  const { colors } = useTheme();
  const { height } = useWindowDimensions();
  const [reason, setReason] = useState<Reason | null>(null);
  const [details, setDetails] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ message: string; dmcaHref?: string } | null>(null);
  const block = useSetClubBlock();
  const [blocked, setBlocked] = useState(false);
  // Each send gets a number; closing the sheet bumps it, so a late answer never lands on a reopened sheet.
  const attempt = useRef(0);
  const send = useMutation({
    mutationFn: (_attempt: number) => api.post<ReportResult>("reports.content", { target, reason, details: details.trim() }),
    onSuccess: (result, sent) => {
      if (sent !== attempt.current) return;
      if (result.ok) { haptics.confirm(); setDone({ message: result.message, dmcaHref: result.dmcaHref }); }
      else { haptics.error(); setError(result.error); }
    },
    onError: (reason, sent) => { if (sent !== attempt.current) return; haptics.error(); setError(errorMessage(reason, "Could not send your report. Try again.")); },
  });
  function close() {
    attempt.current += 1;
    onClose();
    setReason(null); setDetails(""); setError(null); setDone(null); setBlocked(false);
  }
  return (
    <Sheet open={open} onClose={close} title={`Report ${subject}`} dismissible={!send.isPending && !block.isPending} testID="report-sheet">
      {done ? (
        <View style={{ gap: 14 }}>
          <Text variant="body" accessibilityRole="alert" testID="report-done">{done.message}</Text>
          {done.dmcaHref ? <Text variant="small">Copyright owners can also send a formal notice to our designated copyright agent.</Text> : null}
          {done.dmcaHref ? <Button variant="secondary" full label="How to send a notice" testID="report-dmca" onPress={() => { WebBrowser.openBrowserAsync(`${config.apiUrl}${done.dmcaHref}`).catch(() => {}); }} /> : null}
          {blocked && club ? <Text variant="body" accessibilityRole="alert" testID="report-blocked">{club.name} is blocked. You can unblock it in Settings.</Text> : null}
          {error ? <Text variant="small" color={colors.destructive} accessibilityRole="alert" testID="report-block-error">{error}</Text> : null}
          {club && !blocked ? <Button variant="secondary" full label={`Block ${club.name}`} accessibilityHint="Hides this club and stops its announcements" testID="report-block" loading={block.isPending} disabled={block.isPending} onPress={() => { setError(null); block.mutate({ club, blocked: true }, { onSuccess: () => setBlocked(true), onError: cause => setError(errorMessage(cause, "Couldn’t block this club. Try again.")) }); }} /> : null}
          <Button full label="Done" testID="report-close" disabled={block.isPending} onPress={close} />
        </View>
      ) : (
        <View style={{ gap: 14 }}>
          {/* Large text or a short screen can make the form taller than the sheet: it scrolls, and Send stays below it. */}
          <ScrollView testID="report-form-scroll" style={{ maxHeight: height * 0.5 }} contentContainerStyle={{ gap: 14 }} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
            <Text variant="small">Tell the OutClass team what’s wrong. The club won’t see who reported it.</Text>
            <ChoiceChips label="Reason" testID="report-reason" options={reasons} value={reason} onChange={value => { setReason(value); setError(null); }} />
            <Field label="Details (optional)" testID="report-details" value={details} onChangeText={setDetails} multiline maxLength={DETAILS_MAX} />
            {error ? <Text variant="small" color={colors.destructive} accessibilityRole="alert" testID="report-error">{error}</Text> : null}
          </ScrollView>
          <Button full label="Send report" testID="report-send" loading={send.isPending} disabled={!reason || send.isPending} onPress={() => { setError(null); send.mutate(attempt.current); }} />
        </View>
      )}
    </Sheet>
  );
}

/** A header button that opens the report sheet. */
export function ReportButton({ target, subject, club, testID = "report-open" }: { target: ReportTarget; subject: string; club?: BlockTarget; testID?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <IconButton icon={Flag} label={`Report ${subject}`} testID={testID} onPress={() => setOpen(true)} />
      <ReportSheet open={open} onClose={() => setOpen(false)} target={target} subject={subject} club={club} />
    </>
  );
}
