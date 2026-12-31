/** Two Android drawing faults seen while taking the store screenshots (Dec 30). */
import { screen } from "@testing-library/react-native";
import { Platform, StyleSheet } from "react-native";
import { ids } from "./fixtures";
import { captureConsole, releaseConsole, renderRoute } from "./harness";

const flat = (node: { props: Record<string, unknown> }) => StyleSheet.flatten(node.props.style as never) as Record<string, unknown>;
const ios = Platform.OS;

beforeEach(() => { captureConsole(); Object.defineProperty(Platform, "OS", { value: "android", configurable: true }); });
afterEach(() => { Object.defineProperty(Platform, "OS", { value: ios, configurable: true }); releaseConsole(); });

test("the glass surface is solid, so text scrolling under the bottom bar never shows through", async () => {
  const { Glass } = require("~/components/glass") as typeof import("~/components/glass");
  await renderRoute(() => <Glass testID="glass" />);
  expect(flat(screen.getByTestId("glass")).backgroundColor).toMatch(/^#[0-9a-f]{6}$/i);
});

test("the check-in title gets the full width, so its last word isn't dropped", async () => {
  await renderRoute(require("~/app/leader/[clubId]/check-in/[meetingId]").default, { params: { clubId: ids.leaderClub, meetingId: ids.meeting } });
  const title = screen.getByRole("header");
  expect(flat(title).textAlign).toBe("center");
  const block = flat(title.parent!);
  expect(block.alignSelf).toBe("stretch");
  expect(block.alignItems).toBeUndefined();
});

test("Caslon titles get enough line height that g, p and y keep their tails; iOS keeps the tighter lines", async () => {
  const { Text } = require("~/components/text") as typeof import("~/components/text");
  const shown = () => <><Text variant="title">Consulting application</Text><Text variant="display" style={{ fontSize: 28, lineHeight: 34 }}>Maggie Quigley</Text><Text variant="body">Body</Text></>;
  const ratio = (label: string) => { const style = flat(screen.getByText(label)); return Number(style.lineHeight) / Number(style.fontSize); };
  const view = await renderRoute(shown);
  // The font's own height is 0.97 above the line and 0.26 below.
  expect(ratio("Consulting application")).toBeGreaterThanOrEqual(1.23);
  expect(ratio("Maggie Quigley")).toBeGreaterThanOrEqual(1.23);
  expect(ratio("Body")).toBeCloseTo(1.6);
  await view.unmount();
  Object.defineProperty(Platform, "OS", { value: "ios", configurable: true });
  await renderRoute(shown);
  expect(ratio("Consulting application")).toBeCloseTo(1.14);
  expect(ratio("Maggie Quigley")).toBeCloseTo(34 / 28);
});
