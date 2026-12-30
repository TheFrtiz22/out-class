/** Opening the app: the curtain after the splash waits for the app and then goes away (tests/mobile-launch.test.cjs checks that the two match). */
import { act, render, screen } from "@testing-library/react-native";
import { LaunchCurtain } from "~/components/launch-curtain";

const wait = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

describe("launch", () => {
  test("it stays until the app is ready, never takes a touch, and is removed once open", async () => {
    const view = await render(<LaunchCurtain open={false} />);
    await wait(700);
    expect(screen.getByTestId("launch-curtain", { includeHiddenElements: true }).props.pointerEvents).toBe("none");
    await view.rerender(<LaunchCurtain open />);
    await wait(900);
    expect(screen.queryByTestId("launch-curtain", { includeHiddenElements: true })).toBeNull();
  });
});
