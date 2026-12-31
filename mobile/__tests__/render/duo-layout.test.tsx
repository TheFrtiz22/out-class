/**
 * Where the tabs stand: centred at the bottom on iPad and the unfolded iPhone Duo, and a vertical rail beside the thumb
 * on the closed Duo (owner's request, Dec 30).
 *
 * The iPhone Duo keeps its camera and status along a side edge, and unfolded its screen is wide and nearly square.
 * Full-width screens add the side safe areas to their gutters. Content isn't centred in a fixed column: unfolded,
 * the centre is the folding region (Apple HIG, Designing for iPhone Duo).
 * Found in the iOS Simulator (iPhone Duo): the sign-in hero and every screen ran under the right-edge status column.
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react-native";
import { StyleSheet, Text } from "react-native";
import { State } from "react-native-gesture-handler";
import { fireGestureHandler, getByGestureTestId } from "react-native-gesture-handler/jest-utils";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { useScreenGutters } from "~/components/ui";
import { DOCK_MAX_WIDTH, RAIL_TAB_MIN, RAIL_WIDTH, railTabHeight } from "~/lib/dock";
import { RAIL_STRIP, TabPlacementProvider, tabPlacementFor } from "~/lib/layout";
import { ids } from "./fixtures";
import { captureConsole, loggedCrashes, releaseConsole, renderRoute } from "./harness";
import { routerState } from "./router-state";

beforeEach(captureConsole);
afterEach(releaseConsole);

const phone = { frame: { x: 0, y: 0, width: 393, height: 852 }, insets: { top: 59, left: 0, right: 0, bottom: 34 } };
const duoOpen = { frame: { x: 0, y: 0, width: 880, height: 760 }, insets: { top: 24, left: 0, right: 52, bottom: 20 } };
const duoClosed = { frame: { x: 0, y: 0, width: 466, height: 678 }, insets: { top: 20, left: 0, right: 62, bottom: 20 } };
const iPad = { frame: { x: 0, y: 0, width: 1032, height: 1376 }, insets: { top: 32, left: 0, right: 0, bottom: 20 } };
const duoNarrow = { frame: { x: 0, y: 0, width: 420, height: 760 }, insets: { top: 24, left: 0, right: 52, bottom: 20 } };

function Probe({ base }: { base?: number }) {
  const g = useScreenGutters(base);
  return <Text testID="gutters">{`${g.left},${g.right}`}</Text>;
}
const gutters = async (metrics: typeof phone, base?: number) => {
  await render(<SafeAreaProvider initialMetrics={metrics}><Probe base={base} /></SafeAreaProvider>);
  return screen.getByTestId("gutters").props.children as string;
};

describe("useScreenGutters", () => {
  test("an iPhone keeps the 16pt gutters", async () => expect(await gutters(phone)).toBe("16,16"));
  test("a narrow screen with a status column on the right adds it to the right gutter", async () => expect(await gutters(duoNarrow)).toBe("16,68"));
  test("an unfolded Duo clears the status column without centring a column across the fold", async () => expect(await gutters(duoOpen)).toBe("24,76"));
  test("bars use their own base gutter", async () => expect(await gutters(duoNarrow, 12)).toBe("12,64"));
  test("beside the tab rail, content clears the rail's whole strip", async () => {
    await render(<SafeAreaProvider initialMetrics={duoClosed}><TabPlacementProvider><Probe /></TabPlacementProvider></SafeAreaProvider>);
    expect(screen.getByTestId("gutters").props.children).toBe(`16,${RAIL_STRIP + 4}`);
  });
});

describe("tabPlacementFor", () => {
  const at = (width: number, height: number, insets = { left: 0, right: 0 }, phone = true) => tabPlacementFor({ width, height, insets }, phone);
  test("every ordinary iPhone keeps the bottom dock", () => {
    for (const [width, height] of [[320, 568], [375, 667], [375, 812], [393, 852], [440, 956]]) expect(at(width!, height!).kind).toBe("dock");
  });
  test("the closed Duo stands the tabs on the side its status column is on", () => {
    expect(at(466, 678, { left: 0, right: 62 })).toEqual({ kind: "rail", side: "right", strip: RAIL_STRIP });
    expect(at(466, 678, { left: 62, right: 0 })).toEqual({ kind: "rail", side: "left", strip: RAIL_STRIP });
    expect(at(466, 678, { left: 0, right: 90 })).toMatchObject({ strip: 90 });
  });
  test("a closed Duo that reports no column is known by its shape, on an iPhone only", () => {
    expect(at(466, 678)).toMatchObject({ kind: "rail", side: "right" });
    expect(at(466, 678, undefined, false).kind).toBe("dock"); // an iPad split view
  });
  test("the unfolded Duo and iPad keep the dock, whatever their insets", () => {
    expect(at(951, 669, { left: 0, right: 62 }).kind).toBe("dock");
    expect(at(669, 951).kind).toBe("dock");
    expect(at(1376, 1032, undefined, false).kind).toBe("dock");
  });
  test("rail tabs never shrink below a comfortable target", () => {
    expect(railTabHeight(300, 5)).toBe(RAIL_TAB_MIN);
    expect(RAIL_TAB_MIN).toBeGreaterThanOrEqual(44);
  });
});

describe("screens on an unfolded Duo", () => {
  const flat = (style: unknown): Record<string, number | string> => Object.assign({}, ...[style].flat(Infinity).filter(Boolean));
  const layout = () => require("~/app/(tabs)/_layout").default;
  test.each([["the unfolded Duo", duoOpen], ["iPad", iPad]])("on %s the dock is centred in the content area, at a capped width", async (_name, metrics) => {
    await renderRoute(layout(), { mode: "rich", metrics });
    const bar = flat(screen.getByTestId("tab-bar").props.style);
    expect(bar.alignItems).toBe("center");
    expect(Number(bar.right) - metrics.insets.right).toBe(Number(bar.left) - metrics.insets.left);
    expect(flat(screen.getByTestId("tab-dock").parent!.props.style).maxWidth).toBe(DOCK_MAX_WIDTH);
    expect(screen.queryByTestId("tab-rail")).toBeNull();
    expect(loggedCrashes()).toEqual([]);
  });
  test("closed, the tabs stand in the side strip near the thumb, with the bell and the scanner above them", async () => {
    await renderRoute(layout(), { mode: "rich", metrics: duoClosed });
    const rail = screen.getByTestId("tab-rail");
    const style = flat(rail.props.style);
    expect(style.right).toBe((RAIL_STRIP - RAIL_WIDTH) / 2);
    expect(style.left).toBeUndefined();
    expect(style.bottom).toBe(20);
    expect(flat(screen.getByTestId("tab-dock").props.style).flexDirection).toBe("column");
    expect(within(rail).getAllByRole("tab")).toHaveLength(5);
    expect(within(rail).getByTestId("header-inbox")).toBeTruthy();
    expect(within(rail).getByTestId("header-scan")).toBeTruthy();
    expect(loggedCrashes()).toEqual([]);
  });
  test("closed, sliding down the rail and letting go over Calendar opens Calendar", async () => {
    await renderRoute(layout(), { mode: "rich", metrics: duoClosed });
    await act(async () => { fireEvent(screen.getByTestId("tab-dock"), "layout", { nativeEvent: { layout: { x: 0, y: 0, width: 64, height: 302 } } }); });
    await act(async () => {
      fireGestureHandler(getByGestureTestId("tab-dock-drag"), [{ state: State.BEGAN, x: 32, y: 30 }, { state: State.ACTIVE, x: 32, y: 40 }, { x: 32, y: 120 }, { x: 32, y: 210 }, { state: State.END, x: 32, y: 210 }]);
    });
    expect(routerState.router.navigate).toHaveBeenCalledTimes(1);
    expect(routerState.router.navigate).toHaveBeenCalledWith("/calendar");
  });
  test("unfolded, Calendar keeps the month beside the agenda; on a phone it doesn't", async () => {
    const Calendar = require("~/app/(tabs)/calendar").default;
    const { unmount } = await renderRoute(Calendar, { mode: "rich", metrics: duoOpen });
    expect(screen.getByTestId("calendar-month-pane")).toBeTruthy();
    await unmount();
    await renderRoute(Calendar, { mode: "rich", metrics: phone });
    expect(screen.queryByTestId("calendar-month-pane")).toBeNull();
    expect(loggedCrashes()).toEqual([]);
  });
  test("a scrolling screen pads its content clear of the status column", async () => {
    await renderRoute(require("~/app/(tabs)/index").default, { mode: "rich", metrics: duoOpen });
    const scroll = screen.getByTestId("home-screen");
    const content = flat(scroll.props.contentContainerStyle);
    expect(content.paddingLeft).toBe(24);
    expect(content.paddingRight).toBe(52 + 24);
    expect(loggedCrashes()).toEqual([]);
  });
  // Found on the Duo Simulator: these lists padded a fixed 16pt, so their right-hand controls
  // ran under the status column.
  test.each([
    ["Profile", "~/app/(tabs)/profile", "profile-screen"],
    ["Events", "~/app/events/index", "events-screen"],
    ["Saved clubs", "~/app/saved-clubs", "saved-clubs-screen"],
  ])("%s pads its list clear of the status column", async (_name, path, testID) => {
    await renderRoute(require(path).default, { mode: "rich", metrics: duoOpen });
    const content = flat(screen.getByTestId(testID).props.contentContainerStyle);
    expect(content.paddingLeft).toBe(24);
    expect(content.paddingRight).toBe(52 + 24);
    expect(loggedCrashes()).toEqual([]);
  });
});

test.each([["closed", duoClosed], ["open", duoOpen]])("on the %s Duo, check-in's Leave button clears the clock down the side", async (_name, metrics) => {
  await renderRoute(require("~/app/leader/[clubId]/check-in/[meetingId]").default, { params: { clubId: ids.leaderClub, meetingId: ids.meeting }, metrics });
  const style = StyleSheet.flatten(screen.getByTestId("check-in-host").props.style);
  expect(style.paddingRight).toBeGreaterThanOrEqual(metrics.insets.right + 24);
});
