import { useEffect, useState } from "react";
import { Dimensions, Keyboard, Platform, TextInput } from "react-native";

/** Longer than the keyboard takes to arrive, so a field that called for it has focus by then. */
const SETTLE_MS = 600;

/**
 * Whether the on-screen keyboard is up (iOS reports it as it starts to move, Android once it has).
 * Folding or turning an iPhone Duo can announce a keyboard that never comes, or not say that one went, and the
 * tab bar then stayed hidden. So an announcement counts only while a field has focus: it is checked again once
 * the keyboard would have arrived, and whenever the window changes size.
 */
export function useKeyboardShown(): boolean {
  const [shown, setShown] = useState(() => Keyboard.isVisible());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { if (!TextInput.State.currentlyFocusedInput()) setShown(false); }, SETTLE_MS);
    };
    const show = Keyboard.addListener(Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow", () => { setShown(true); check(); });
    const hide = Keyboard.addListener(Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide", () => setShown(false));
    const resize = Dimensions.addEventListener("change", check);
    return () => { clearTimeout(timer); show.remove(); hide.remove(); resize.remove(); };
  }, []);
  return shown;
}

/**
 * Android only: how far the keyboard reaches into the screen, in points (0 on iOS and while hidden).
 * The app draws edge to edge, where Android no longer shrinks the window for the keyboard, so a
 * scrolling form shrinks itself by this much to keep the focused field above it.
 */
export function useAndroidKeyboardInset(): number {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const show = Keyboard.addListener("keyboardDidShow", event => setHeight(Math.max(0, event.endCoordinates.height)));
    const hide = Keyboard.addListener("keyboardDidHide", () => setHeight(0));
    return () => { show.remove(); hide.remove(); };
  }, []);
  return height;
}
