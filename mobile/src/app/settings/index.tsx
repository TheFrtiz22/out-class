import * as Application from "expo-application";
import { useRouter } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { Header, useHeaderInset } from "~/components/header";
import { CalendarPlus, ChevronRight, ExternalLink, Mail } from "~/components/icons";
import { CalendarFeedSheet } from "~/components/profile/calendar-feed-sheet";
import { Text } from "~/components/text";
import { Card, Divider, Press, ScreenScroll, Segmented, TARGET } from "~/components/ui";
import { CONTACT_EMAIL, INDEPENDENCE_NOTE, emailSupport, openLegalPage } from "~/lib/legal";
import { type AppearancePreference, useTheme } from "~/lib/theme";

// The web's Settings overview (lib/settings-navigation.ts `personalSettingsSections`), same labels and descriptions.
// Blocked clubs is the app's own (App Store 1.2).
const sections = [
  { id: "account", label: "Account & Security", description: "Your sign-in information and account security.", route: "/settings/account" },
  { id: "notifications", label: "Notifications", description: "Choose which club updates and reminders reach your email.", route: "/settings/notifications" },
  { id: "availability", label: "Availability", description: "Keep one availability schedule across all your clubs.", route: "/settings/availability" },
  { id: "interests", label: "Interests", description: "What you’re into, so we can suggest clubs. Only you see this.", route: "/settings/interests" },
  { id: "interviews", label: "Interview schedule", description: "Your approved interview panels across all your clubs.", route: "/settings/interviews" },
  { id: "blocked", label: "Blocked clubs", description: "Clubs you’ve hidden from Explore and your inbox.", route: "/settings/blocked-clubs" },
] as const;

// The external-link icon says a row opens the website; `hint` says the same to a screen reader.
// Terms, Privacy and a way to reach the developer, inside the app (App Store 1.2 and 5.1.1).
const legal = [
  { id: "terms", label: "Terms of Service", description: "", hint: "Opens on the OutClass website.", open: () => openLegalPage("/terms"), icon: ExternalLink },
  { id: "privacy", label: "Privacy Policy", description: "", hint: "Opens on the OutClass website.", open: () => openLegalPage("/privacy"), icon: ExternalLink },
  { id: "copyright", label: "Copyright and DMCA", description: "Our copyright agent and how to send a notice.", hint: "Opens on the OutClass website.", open: () => openLegalPage("/copyright"), icon: ExternalLink },
  { id: "contact", label: "Contact us", description: `Questions, problems or a request about your data: ${CONTACT_EMAIL}`, hint: "", open: emailSupport, icon: Mail },
] as const;

export default function SettingsOverview() {
  const { colors, appearance, setAppearance } = useTheme();
  const router = useRouter();
  const top = useHeaderInset();
  const [feed, setFeed] = useState(false);

  return (
    <View style={{ flex: 1 }}>
      <ScreenScroll top={top} testID="settings-screen">
        <Card padded={false} style={{ paddingHorizontal: 16 }} accessibilityLabel="Settings overview">
          {sections.map((section, index) => {
            return (
              <View key={section.id}>
                {index ? <Divider /> : null}
                <Press large testID={`settings-${section.id}`} accessibilityRole="button" accessibilityLabel={`${section.label}. ${section.description}`}
                  onPress={() => router.push(section.route as never)}
                  style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 14, minHeight: TARGET + 12 }}>
                  <View style={{ flex: 1, gap: 3 }}>
                    <Text variant="bodyStrong">{section.label}</Text>
                    <Text variant="small">{section.description}</Text>
                  </View>
                  <ChevronRight size={18} color={colors.mutedForeground} />
                </Press>
              </View>
            );
          })}
        </Card>

        <Card style={{ gap: 12 }} testID="settings-appearance">
          <View style={{ gap: 3 }}>
            <Text variant="bodyStrong" accessibilityRole="header">Appearance</Text>
            <Text variant="small">System matches your phone’s light or dark setting.</Text>
          </View>
          <Segmented<AppearancePreference> label="Appearance" value={appearance} onChange={setAppearance}
            options={[{ value: "system", label: "System" }, { value: "light", label: "Light" }, { value: "dark", label: "Dark" }]} />
        </Card>

        <Card padded={false} style={{ paddingHorizontal: 16 }}>
          <Press large testID="settings-calendar-feed" accessibilityLabel="Calendar subscription. Add OutClass to your calendar" onPress={() => setFeed(true)} style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 14, minHeight: TARGET + 12 }}>
            <CalendarPlus size={22} color={colors.mutedForeground} />
            <View style={{ flex: 1, gap: 3 }}>
              <Text variant="bodyStrong">Calendar subscription</Text>
              <Text variant="small">Add OutClass to your calendar</Text>
            </View>
            <ChevronRight size={18} color={colors.mutedForeground} />
          </Press>
        </Card>
        <Card padded={false} style={{ paddingHorizontal: 16 }} testID="settings-legal">
          <Text variant="caption" accessibilityRole="header" style={{ paddingTop: 14 }}>Legal and support</Text>
          {legal.map((item, index) => (
            <View key={item.id}>
              {index ? <Divider /> : null}
              <Press large testID={`settings-${item.id}`} accessibilityRole={item.id === "contact" ? "button" : "link"} accessibilityLabel={[`${item.label}.`, item.description, item.hint].filter(Boolean).join(" ")} onPress={item.open}
                style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 14, minHeight: TARGET + 12 }}>
                <View style={{ flex: 1, gap: 3 }}>
                  <Text variant="bodyStrong">{item.label}</Text>
                  {item.description ? <Text variant="small" selectable={item.id === "contact"}>{item.description}</Text> : null}
                </View>
                <item.icon size={18} color={colors.mutedForeground} />
              </Press>
            </View>
          ))}
        </Card>
        <Text variant="caption" align="center" testID="settings-independence">{INDEPENDENCE_NOTE}</Text>
        {Application.nativeApplicationVersion ? (
          <Text variant="caption" align="center" testID="settings-version" style={{ marginTop: 4 }}>
            OutClass {Application.nativeApplicationVersion}{Application.nativeBuildVersion ? ` (${Application.nativeBuildVersion})` : ""}
          </Text>
        ) : null}
      </ScreenScroll>
      <Header title="Settings" back />
      <CalendarFeedSheet open={feed} onClose={() => setFeed(false)} />
    </View>
  );
}
