/** Inner padding of the tab dock; the selection pill and the tab slots sit inside it. */
export const DOCK_PADDING = 6;
/**
 * Tab sizes, close to Instagram's tab bar: a tall bar nearly the width of the phone, with large icons
 * and readable labels. The dock is DOCK_TAB_HEIGHT + 2 × DOCK_PADDING tall (74pt).
 */
export const DOCK_TAB_HEIGHT = 62;
export const DOCK_ICON = 26;

/** Widest the dock grows on iPad and the unfolded Duo, where it sits centred: past this the tabs drift too far apart to read as one bar. */
export const DOCK_MAX_WIDTH = 460;

/** The closed Duo's vertical bar (lib/layout.tsx `TabPlacement`): its width, and the tallest and shortest its tabs get. */
export const RAIL_WIDTH = 64;
export const RAIL_TAB_MAX = 58;
export const RAIL_TAB_MIN = 46;
/** Height kept free above the rail for the camera and the system's status column. */
const RAIL_TOP_CLEAR = 150;
/** Each rail tab's height in the space `available` (the window less the bottom inset and what sits above the rail). */
export function railTabHeight(available: number, count: number) {
  const fit = Math.floor((available - RAIL_TOP_CLEAR - DOCK_PADDING * 2) / Math.max(1, count));
  return Math.min(RAIL_TAB_MAX, Math.max(RAIL_TAB_MIN, fit));
}

/**
 * The tab slot under a point along the dock (its x, or its y on the vertical rail), as a fractional index (0 is the centre of the first
 * tab, `count - 1` the centre of the last), clamped to the dock. The selection pill follows this
 * while dragged; rounding it gives the tab it locks onto on release.
 */
export function slotAt(at: number, length: number, count: number) {
  "worklet";
  if (count < 1 || length <= DOCK_PADDING * 2) return 0;
  const slot = (length - DOCK_PADDING * 2) / count;
  return Math.min(count - 1, Math.max(0, (at - DOCK_PADDING) / slot - 0.5));
}

/**
 * Where the pill comes to rest when a finger lets go: a drop lands on the tab under the finger,
 * and a cancelled drag (the system took the touch, say) goes back to the tab you are on.
 */
export function restingSlot(position: number, dropped: boolean, current: number) {
  "worklet";
  return dropped ? Math.round(position) : current;
}
