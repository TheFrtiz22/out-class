import { useEffect, useRef, useState } from "react";
import { Dimensions, type HostInstance, Keyboard, type NativeScrollEvent, type NativeSyntheticEvent, Platform, type ScrollViewInstance, TextInput } from "react-native";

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

/** Air between the field being typed in and the keyboard. */
const FIELD_GAP = 14;

/**
 * iOS: spread onto a full-height form's ScrollView that has `automaticallyAdjustKeyboardInsets`. That prop scrolls until
 * the text clears the keyboard, which leaves the field's own edge resting on it; this carries on to leave a gap. It works
 * from the field's place in the form, so it lands on the same spot however far the native scroll has got.
 */
export function useFieldGap() {
  const ref = useRef<ScrollViewInstance>(null);
  const innerViewRef = useRef<HostInstance>(null);
  const offset = useRef(0);
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    const show = Keyboard.addListener("keyboardWillShow", event => {
      const field = TextInput.State.currentlyFocusedInput(), form = innerViewRef.current;
      const { height, screenY } = event.endCoordinates;
      if (!field || !form || !height) return;
      field.measureLayout(form, (_x, y, _width, fieldHeight) => {
        const target = y + fieldHeight + FIELD_GAP - screenY;
        if (target > offset.current) ref.current?.scrollTo({ y: target, animated: true });
      }, () => {});
    });
    return () => show.remove();
  }, []);
  return { ref, innerViewRef, scrollEventThrottle: 16, onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => { offset.current = event.nativeEvent.contentOffset.y; } };
}
