/** Opening the app: the curtain after the splash waits for the app and then goes away (tests/mobile-launch.test.cjs checks that the two match). */
import { act, render, screen } from "@testing-library/react-native";
import { LaunchCurtain } from "~/components/launch-curtain";

type Frames = { callback: (frame: { timeSincePreviousFrame: number | null }) => void; isActive: boolean }[];
const { __frameCallbacks: frames } = jest.requireMock("react-native-reanimated") as { __frameCallbacks: Frames };
const curtain = () => screen.queryByTestId("launch-curtain", { includeHiddenElements: true });
const draw = (gap: number | null) => act(async () => { const last = frames[frames.length - 1]!; if (last.isActive) last.callback({ timeSincePreviousFrame: gap }); });

describe("launch", () => {
  test("it stays until the app is ready and never takes a touch", async () => {
    await render(<LaunchCurtain open={false} />);
    for (let i = 0; i < 60; i++) await draw(16);
    expect(curtain()!.props.pointerEvents).toBe("none");
  });

  test("a frame held up by the first screen doesn't skip the animation, which still ends", async () => {
    const view = await render(<LaunchCurtain open={false} />);
    await view.rerender(<LaunchCurtain open />);
    await draw(null);
    for (let i = 0; i < 5; i++) await draw(900);
    expect(curtain()).not.toBeNull();
    for (let i = 0; i < 20; i++) await draw(16);
    expect(curtain()).toBeNull();
  });
});
