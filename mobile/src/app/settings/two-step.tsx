import { QR_IVORY } from "@outclass/shared/qr";
import { useQueryClient } from "@tanstack/react-query";
import * as Clipboard from "expo-clipboard";
import { useEffect, useRef, useState } from "react";
import { Linking, View } from "react-native";
import { SvgXml } from "react-native-svg";
import { Field } from "~/components/field";
import { Header, useHeaderInset } from "~/components/header";
import { Copy, ExternalLink } from "~/components/icons";
import { TurnstileSheet } from "~/components/turnstile";
import { Text } from "~/components/text";
import { Button, Card, ScreenScroll, Skeleton } from "~/components/ui";
import { ApiError, errorMessage } from "~/lib/api";
import { config } from "~/lib/config";
import { haptics } from "~/lib/haptics";
import { useApiQuery } from "~/lib/query";
import type { SignupOptions } from "~/lib/signup";
import { useTheme } from "~/lib/theme";
import { CODE_LENGTH, RECOVERY_NOTE, TWO_STEP_STATUS, authenticatorLink, cleanCode, qrMarkup, refreshAfterTwoStep, twoStep, type TwoStepAction, type TwoStepSetup, type TwoStepStatus } from "~/lib/two-step";

type Step = "idle" | "password" | "setup" | "disable";

/**
 * Two-step sign-in in Settings (components/settings/two-step-settings.tsx on the website): turn it on
 * with an authenticator app on this phone or another device, or turn it off with a current code. The
 * server applies the website's rules; platform administrators keep theirs.
 */
export default function TwoStepSettings() {
  const top = useHeaderInset();
  const { colors } = useTheme();
  const client = useQueryClient();
  const status = useApiQuery<TwoStepStatus>(TWO_STEP_STATUS);
  const [step, setStep] = useState<Step>("idle");
  const [setup, setSetup] = useState<TwoStepSetup | null>(null);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [copied, setCopied] = useState(false);
  const [challenge, setChallenge] = useState(false);
  const passwordAccount = status.data?.passwordAccount ?? false;
  // The same site key sign-in uses (settings/account.tsx): the build's own, else the server's.
  const options = useApiQuery<SignupOptions>("auth.signupOptions", undefined, { anonymous: true, staleTime: 10 * 60_000, enabled: passwordAccount });
  const siteKey = config.turnstileSiteKey || options.data?.turnstileSiteKey || null;
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (copiedTimer.current) clearTimeout(copiedTimer.current); }, []);

  const reset = () => { setStep("idle"); setSetup(null); setPassword(""); setCode(""); setError(""); setCopied(false); };

  async function run(input: TwoStepAction, done: (answer: Awaited<ReturnType<typeof twoStep>>) => void | Promise<void>) {
    if (busy) return;
    setBusy(true); setError(""); setMessage("");
    try {
      await done(await twoStep(input));
      haptics.confirm();
    } catch (reason) {
      haptics.error();
      setCode("");
      if (reason instanceof ApiError && reason.code === "SETUP_EXPIRED") reset();
      setError(errorMessage(reason, "Two-step sign-in is temporarily unavailable."));
    } finally {
      setBusy(false);
    }
  }

  const enroll = (extra: { password?: string; turnstileToken?: string } = {}) => run({ action: "enroll", ...extra }, answer => {
    if (!answer.setup) throw new ApiError(503, "UNAVAILABLE", "Two-step sign-in is temporarily unavailable.");
    setSetup(answer.setup); setPassword(""); setStep("setup");
  });
  // Password accounts re-enter their password, with the same quick check as sign-in when one is set up.
  const continueWithPassword = () => { if (!password) return; if (siteKey) setChallenge(true); else enroll({ password }); };
  const confirm = () => setup && run({ action: "confirm", factorId: setup.factorId, code }, async answer => {
    reset(); setMessage(answer.message ?? "Two-step sign-in is on.");
    await refreshAfterTwoStep(client);
  });
  const disable = () => run({ action: "disable", code }, async answer => {
    reset(); setMessage(answer.message ?? "Two-step sign-in is off.");
    await refreshAfterTwoStep(client);
  });

  async function copyKey() {
    if (!setup) return;
    await Clipboard.setStringAsync(setup.secret).catch(() => {});
    setCopied(true); haptics.confirm();
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(false), 4000);
  }
  async function openAuthenticator() {
    const link = setup ? authenticatorLink(setup.uri) : null;
    if (!link) return;
    try { await Linking.openURL(link); }
    catch { setError("No authenticator app on this phone opened the link. Copy the setup key into your app instead."); }
  }

  const enabled = status.data?.enabled ?? false;
  const markup = setup ? qrMarkup(setup.qr) : null;
  const codeField = (label: string, testID: string, onDone: () => void) => (
    <Field label={label} testID={testID} value={code} onChangeText={value => setCode(cleanCode(value))} keyboardType="number-pad"
      textContentType="oneTimeCode" autoComplete="one-time-code" maxLength={CODE_LENGTH} returnKeyType="go" onSubmitEditing={() => { if (code.length === CODE_LENGTH) onDone(); }} editable={!busy} />
  );

  return (
    <View style={{ flex: 1 }}>
      <ScreenScroll top={top} automaticallyAdjustKeyboardInsets testID="settings-two-step-screen">
        <Card style={{ gap: 12 }}>
          <Text variant="section" accessibilityRole="header">Two-step sign-in</Text>
          {status.isPending ? <View style={{ gap: 10 }}><Skeleton width="85%" /><Skeleton width={150} height={44} radius={22} /></View>
            : status.isError && !status.data ? (
              <View style={{ gap: 8 }}>
                <Text variant="small" color={colors.destructive} accessibilityRole="alert">{errorMessage(status.error)}</Text>
                <Button variant="secondary" size="compact" label="Try again" onPress={() => status.refetch()} />
              </View>
            ) : !status.data?.available ? (
              <Text variant="small" testID="two-step-unavailable">Two-step sign-in isn’t available yet.</Text>
            ) : (
              <>
                <Text variant="small" testID="two-step-state">{enabled ? "On. Signing in asks for a code from your authenticator app." : "Off. Add a code from an authenticator app to every sign-in."}</Text>
                {step === "setup" && setup ? (
                  <View style={{ gap: 12 }} testID="two-step-setup">
                    <Text variant="small">Add OutClass to an authenticator app such as Google Authenticator, 1Password or Authy, then enter the 6-digit code it shows.</Text>
                    {authenticatorLink(setup.uri) ? <Button variant="secondary" icon={ExternalLink} label="Add to authenticator app" testID="two-step-open-app" onPress={openAuthenticator} /> : null}
                    <View style={{ gap: 4 }}>
                      <Text variant="small">Or enter this setup key</Text>
                      <Text variant="bodyStrong" selectable testID="two-step-secret" style={{ fontVariant: ["tabular-nums"], letterSpacing: 1 }}>{setup.secret}</Text>
                    </View>
                    <Button variant="secondary" size="compact" icon={Copy} label={copied ? "Copied" : "Copy setup key"} testID="two-step-copy" onPress={copyKey} />
                    {markup ? (
                      <View style={{ gap: 6 }}>
                        <Text variant="small">Or scan it from another device</Text>
                        <View style={{ alignSelf: "flex-start", backgroundColor: QR_IVORY, padding: 8, borderRadius: 12, borderWidth: 1, borderColor: colors.border }} accessible accessibilityRole="image" accessibilityLabel="QR code to add OutClass to your authenticator app" testID="two-step-qr">
                          <SvgXml xml={markup} width={180} height={180} />
                        </View>
                      </View>
                    ) : null}
                    {codeField("Authenticator code", "two-step-confirm-code", confirm)}
                    <Button label="Verify and turn on" testID="two-step-confirm" loading={busy} disabled={code.length !== CODE_LENGTH} onPress={confirm} />
                    <Button variant="ghost" label="Cancel" testID="two-step-cancel" disabled={busy} onPress={reset} />
                  </View>
                ) : step === "password" ? (
                  <View style={{ gap: 12 }} testID="two-step-password-step">
                    <Field label="Current password" testID="two-step-password" secureTextEntry autoComplete="current-password" textContentType="password" value={password} onChangeText={setPassword} editable={!busy} returnKeyType="go" onSubmitEditing={continueWithPassword} />
                    <Button label="Continue" testID="two-step-continue" loading={busy} disabled={!password} onPress={continueWithPassword} />
                    <Button variant="ghost" label="Cancel" testID="two-step-cancel" disabled={busy} onPress={reset} />
                  </View>
                ) : step === "disable" ? (
                  <View style={{ gap: 12 }} testID="two-step-disable-step">
                    {codeField("Current authenticator code", "two-step-disable-code", disable)}
                    <Button variant="destructive" label="Turn off" testID="two-step-disable-confirm" loading={busy} disabled={code.length !== CODE_LENGTH} onPress={disable} />
                    <Button variant="ghost" label="Cancel" testID="two-step-cancel" disabled={busy} onPress={reset} />
                  </View>
                ) : enabled ? (
                  status.data.required ? <Text variant="small" testID="two-step-required">Required for platform administrators.</Text>
                    : <Button variant="secondary" label="Turn off" testID="two-step-turn-off" onPress={() => { setError(""); setMessage(""); setStep("disable"); }} />
                ) : (
                  <Button variant="secondary" label="Turn on" testID="two-step-turn-on" loading={busy}
                    onPress={() => { setError(""); setMessage(""); if (passwordAccount) setStep("password"); else enroll(); }} />
                )}
                {!passwordAccount && step === "idle" && !enabled ? <Text variant="small">If you signed in more than 10 minutes ago, sign out and back in first.</Text> : null}
              </>
            )}
          <Text variant="small" testID="two-step-recovery-note">{RECOVERY_NOTE}</Text>
          {message ? <Text variant="small" color={colors.foreground} accessibilityLiveRegion="polite" testID="two-step-message">{message}</Text> : null}
          {error ? <Text variant="small" color={colors.destructive} accessibilityRole="alert" testID="two-step-settings-error">{error}</Text> : null}
        </Card>
      </ScreenScroll>
      <Header title="Two-step sign-in" back />
      <TurnstileSheet open={challenge} siteKey={siteKey} purpose="turning on two-step sign-in" onClose={() => setChallenge(false)} onToken={token => { setChallenge(false); enroll({ password, turnstileToken: token }); }} />
    </View>
  );
}
