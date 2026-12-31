import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Field, type FieldRef } from "~/components/field";
import { Mail } from "~/components/icons";
import { Text } from "~/components/text";
import { Button, useScreenGutters } from "~/components/ui";
import { ApiError, errorMessage } from "~/lib/api";
import { useAuth } from "~/lib/auth";
import { haptics } from "~/lib/haptics";
import { useFieldGap } from "~/lib/keyboard";
import { CONTACT_EMAIL, emailSupport } from "~/lib/legal";
import { useTheme } from "~/lib/theme";
import { CODE_LENGTH, RECOVERY_NOTE, cleanCode, refreshAfterTwoStep, twoStep } from "~/lib/two-step";

/**
 * The code step of signing in (the website's /auth/two-step). An account with two-step sign-in on is
 * held here after its password until a current authenticator code is accepted; the root layout sends
 * it here whenever the server answers that the code is still pending, and nothing else opens until then.
 */
export default function TwoStepSignIn() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const gutters = useScreenGutters(24);
  const fieldGap = useFieldGap();
  const client = useQueryClient();
  const { session, signOut } = useAuth();
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [help, setHelp] = useState(false);
  const field = useRef<FieldRef>(null);

  async function verify() {
    if (busy) return;
    if (code.length !== CODE_LENGTH) { setError("Enter the 6-digit code from your authenticator app."); haptics.error(); return; }
    setBusy(true); setError("");
    try {
      await twoStep({ action: "challenge", code });
      haptics.confirm();
      // The new session is in place: the layout moves on once the account reads again.
      await refreshAfterTwoStep(client);
    } catch (reason) {
      haptics.error();
      setCode("");
      if (reason instanceof ApiError && reason.code === "SIGN_IN_AGAIN") { await signOut({ thisDeviceOnly: true }).catch(() => {}); return; }
      setError(errorMessage(reason, "Two-step sign-in is temporarily unavailable."));
      field.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  async function leave() {
    setLeaving(true);
    // Only this phone: the account's other sessions are not this sign-in's to end.
    try { await signOut({ thisDeviceOnly: true }); } finally { setLeaving(false); }
  }

  return (
    // iOS: the scroll view brings the focused field above the keyboard itself, which only shrinking the page did not.
    <KeyboardAvoidingView enabled={Platform.OS === "android"} behavior="padding" style={{ flex: 1, backgroundColor: colors.background }}>
      <ScrollView {...fieldGap} automaticallyAdjustKeyboardInsets keyboardShouldPersistTaps="handled" testID="two-step-screen" contentContainerStyle={{ flexGrow: 1, paddingTop: insets.top + 32, paddingBottom: insets.bottom + 24, ...gutters.padding, gap: 16 }}>
        <View style={{ gap: 6 }}>
          <View style={{ width: 36, height: 3, borderRadius: 2, backgroundColor: colors.brandOrange }} />
          <Text variant="title" accessibilityRole="header">Two-step sign-in</Text>
        </View>
        <Text variant="body" color={colors.mutedForeground}>
          Enter the 6-digit code from your authenticator app{session?.user.email ? ` for ${session.user.email}` : ""}.
        </Text>
        <Field ref={field} label="Authenticator code" testID="two-step-code" value={code} onChangeText={value => setCode(cleanCode(value))}
          keyboardType="number-pad" textContentType="oneTimeCode" autoComplete="one-time-code" maxLength={CODE_LENGTH} autoFocus
          returnKeyType="go" onSubmitEditing={() => verify()} editable={!leaving} />
        {error ? <Text variant="small" color={colors.destructive} accessibilityRole="alert" accessibilityLiveRegion="polite" testID="two-step-error">{error}</Text> : null}
        <Button full size="large" label="Verify" testID="two-step-verify" loading={busy} disabled={code.length !== CODE_LENGTH || leaving} onPress={verify} />
        <Button variant="ghost" label="Lost access to your authenticator?" testID="two-step-help" style={{ alignSelf: "center" }} onPress={() => setHelp(open => !open)} />
        {help ? (
          <View style={{ gap: 10 }} testID="two-step-recovery">
            <Text variant="small">{RECOVERY_NOTE}</Text>
            <Button variant="secondary" icon={Mail} label={`Email ${CONTACT_EMAIL}`} testID="two-step-support" onPress={emailSupport} />
          </View>
        ) : null}
        <Button variant="ghost" label="Sign out" testID="two-step-sign-out" loading={leaving} disabled={busy} style={{ alignSelf: "center" }} onPress={leave} />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
