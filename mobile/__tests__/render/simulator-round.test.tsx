/** What the iPhone Duo, iPad and iPhone simulators showed on Dec 30. */
import { act, fireEvent, renderHook, screen } from "@testing-library/react-native";
import { Dimensions, Keyboard, TextInput } from "react-native";
import { clubLine } from "~/components/ui";
import { useFieldGap, useKeyboardShown } from "~/lib/keyboard";
import { captureConsole, releaseConsole, renderRoute } from "./harness";

beforeEach(captureConsole);
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); releaseConsole(); });

describe("the tab bar's keyboard check", () => {
  type Listener = (event?: unknown) => void;
  const setup = async (focused: () => unknown) => {
    const on: Record<string, Listener> = {};
    jest.spyOn(Keyboard, "addListener").mockImplementation(((name: string, listener: Listener) => { on[name] = listener; return { remove: () => {} }; }) as never);
    let resize: Listener = () => {};
    jest.spyOn(Dimensions, "addEventListener").mockImplementation(((_: string, listener: Listener) => { resize = listener; return { remove: () => {} }; }) as never);
    jest.spyOn(TextInput.State, "currentlyFocusedInput").mockImplementation(focused as never);
    const hook = await renderHook(() => useKeyboardShown());
    jest.useFakeTimers();
    return { on, hook, resize: () => resize() };
  };
  const later = () => act(async () => { jest.advanceTimersByTime(700); });

  test("a keyboard announced with no field in focus doesn't keep the tab bar away", async () => {
    const { on, hook } = await setup(() => null);
    await act(async () => on.keyboardWillShow!());
    expect(hook.result.current).toBe(true);
    await later();
    expect(hook.result.current).toBe(false);
  });
  test("a real one stays until it goes, and one that went unannounced is noticed when the window changes", async () => {
    let field: unknown = {};
    const { on, hook, resize } = await setup(() => field);
    await act(async () => on.keyboardWillShow!());
    await later();
    expect(hook.result.current).toBe(true);
    field = null;
    await act(async () => resize());
    await later();
    expect(hook.result.current).toBe(false);
  });
});

test("the fade under a title follows the width of a turned iPad, behind a solid title area", async () => {
  await renderRoute(require("~/app/(tabs)/profile").default, { mode: "rich" });
  const fade = () => screen.getByTestId("header-fade", { includeHiddenElements: true });
  for (const width of [1032, 1376]) {
    await fireEvent(fade(), "layout", { nativeEvent: { layout: { x: 0, y: 0, width, height: 80 } } });
    expect(JSON.stringify(fade().children.length)).toBe("2");
    expect((fade().children[1] as { props: { width?: unknown } }).props.width).toBe(width);
  }
});

test("a navy club's line shows on dark cards and is untouched on light ones", () => {
  expect(clubLine("#142d4e", false)).toBe("#142d4e");
  expect(clubLine("#142d4e", true)).not.toBe("#142d4e");
  expect(clubLine("#EAAA00", true).toLowerCase()).toBe("#eaaa00");
});

test("a form scrolls on until its field stands clear of the keyboard, and never back", async () => {
  jest.useFakeTimers();
  const on: Record<string, (event: unknown) => void> = {};
  jest.spyOn(Keyboard, "addListener").mockImplementation(((name: string, listener: (event: unknown) => void) => { on[name] = listener; return { remove: () => {} }; }) as never);
  // A tap: the keyboard is announced first, and the field reports focus after it.
  const focused = jest.spyOn(TextInput.State, "currentlyFocusedInput").mockReturnValue(undefined as never);
  const { result } = await renderHook(() => useFieldGap());
  const scrollTo = jest.fn();
  result.current.ref.current = { scrollTo } as never;
  result.current.innerViewRef.current = {} as never;
  const keyboard = { endCoordinates: { height: 336, screenY: 538 } };
  on.keyboardWillShow!(keyboard);
  focused.mockReturnValue({ measureLayout: (_: unknown, done: (...box: number[]) => void) => done(24, 600, 340, 48) } as never);
  jest.advanceTimersByTime(60);
  expect(scrollTo).toHaveBeenLastCalledWith({ y: 124, animated: true });
  result.current.onScroll({ nativeEvent: { contentOffset: { y: 124 } } } as never);
  on.keyboardDidShow!(keyboard);
  expect(scrollTo).toHaveBeenCalledTimes(1);
});
