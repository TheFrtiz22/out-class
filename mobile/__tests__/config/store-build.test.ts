/** What a store build declares: checked here because a mistake only shows up in EAS or in store review. */
// Required at run time so the test project doesn't typecheck app.config.ts (it uses Node's fs and path).
/* eslint-disable @typescript-eslint/no-require-imports */
const appConfig = require("../../app.config");
const config: unknown = appConfig.default;
const eas = require("../../eas.json") as { build: Record<string, { channel?: string; env: { EXPO_PUBLIC_API_URL: string } }> };
const packages = require("../../package.json") as { dependencies: Record<string, string> };
const firebase = require("../../google-services.json") as { client: { client_info: { android_client_info: { package_name: string } } }[] };
/* eslint-enable @typescript-eslint/no-require-imports */
type Resolved = { android: { package: string; googleServicesFile?: string; blockedPermissions: string[] }; plugins: (string | [string, Record<string, unknown>])[] };
const resolved = (typeof config === "function" ? config({ config: {}, projectRoot: process.cwd() }) : config) as Resolved;
const plugin = (name: string) => resolved.plugins.find(entry => Array.isArray(entry) && entry[0] === name)?.[1] as Record<string, unknown> | undefined;

test("Android builds carry this app's Firebase config, which push needs", () => {
  expect(resolved.android.googleServicesFile).toBe("./google-services.json");
  expect(firebase.client.map(client => client.client_info.android_client_info.package_name)).toContain(resolved.android.package);
});

test("store builds call the www host directly: the apex redirect drops the sign-in token on iOS", () => {
  for (const profile of ["preview", "production"]) expect(eas.build[profile]!.env.EXPO_PUBLIC_API_URL).toBe("https://www.out-class.net");
});

test("no build names an update channel while expo-updates is not installed (EAS stops to ask about it)", () => {
  if (packages.dependencies["expo-updates"]) return;
  for (const profile of Object.values(eas.build)) expect(profile.channel).toBeUndefined();
});

test("permissions the app never uses are not declared", () => {
  expect(resolved.android.blockedPermissions).toEqual(expect.arrayContaining(["android.permission.RECORD_AUDIO", "android.permission.WRITE_SETTINGS", "android.permission.SYSTEM_ALERT_WINDOW"]));
  expect(plugin("expo-secure-store")?.faceIDPermission).toBe(false);
  expect(plugin("expo-calendar")?.remindersPermission).toBe(false);
});

test("saved build variables that still name the deleted Supabase project are skipped", () => {
  const pair = appConfig.supabasePair({ EXPO_PUBLIC_SUPABASE_URL: "https://htlgjluegmdwfjkzzwic.supabase.co", EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_old" }, {});
  expect(pair.url).toBe("https://nwjrfutbhqgrvwffzmqa.supabase.co");
  expect(pair.key).not.toBe("sb_publishable_old");
});
