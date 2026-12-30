import AsyncStorage from "@react-native-async-storage/async-storage";
import type { QueryClient } from "@tanstack/react-query";
import * as Application from "expo-application";
import { AppState } from "react-native";

/**
 * The last answers behind the main tabs, kept on this phone so the app opens on them instead of on grey
 * placeholders while it asks the server again. Only the signed-in person's own reads and the public directory
 * are listed here. Leader-private data (applicants, notes, votes, resumés) is never added: it stays in memory
 * (lib/private-memory.ts). Signing out, or another account signing in, deletes all of it.
 */
const SAVED = ["me", "home.view", "applications.view", "calendar.view", "explore.directory", "clubs.saved", "events.savedIds"];
const PREFIX = "outclass:screen:";
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Larger answers are not kept: Android's storage refuses rows of about 2 MB. */
const MAX_LENGTH = 700_000;
const WRITE_DELAY_MS = 1500;
/**
 * The age given to a restored answer: the oldest there is, so every screen that shows one also asks the server
 * for the current one, however long that screen usually trusts its data.
 */
const RESTORED_AT = 1;
type Saved = { build: string; at: number; data: unknown };

/** An update can change the shape of an answer, so a copy is only read by the build that wrote it. */
const build = () => `${Application.nativeApplicationVersion}/${Application.nativeBuildVersion}`;
const keyFor = (userId: string, operation: string) => `${PREFIX}${userId}:${operation}`;

let owner: string | null = null;
let stop: (() => void) | null = null;
// One storage change at a time, so a write already on its way can never land after a sign-out's delete.
let queue: Promise<unknown> = Promise.resolve();
const enqueue = (work: () => Promise<unknown>) => (queue = queue.then(work).catch(() => {}));

/**
 * Puts this account's saved answers in the cache. Call before anything reads it, then `keepSavingScreens`.
 * `current` is asked once storage has answered: by then another account may have signed in, and must get none of it.
 */
export async function restoreScreens(client: QueryClient, userId: string, current: () => boolean = () => true) {
  try {
    const rows = await AsyncStorage.multiGet(SAVED.map(operation => keyFor(userId, operation)));
    if (!current()) return;
    rows.forEach(([, text], index) => {
      if (!text) return;
      try {
        const saved = JSON.parse(text) as Saved;
        const key = [SAVED[index], null];
        if (saved.build !== build() || !(Date.now() - saved.at < MAX_AGE_MS) || client.getQueryData(key) !== undefined) return;
        client.setQueryData(key, saved.data, { updatedAt: RESTORED_AT });
      } catch { /* an unreadable copy: that screen loads as it did before */ }
    });
  } catch { /* storage unavailable: every screen loads from the server */ }
}

/** Saves each listed answer shortly after it arrives, for this account until it signs out. */
export function keepSavingScreens(client: QueryClient, userId: string) {
  if (owner === userId && stop) return;
  stop?.();
  owner = userId;
  const waiting = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    const operations = [...waiting];
    waiting.clear();
    if (!operations.length) return;
    void enqueue(async () => {
      if (owner !== userId) return;
      for (const operation of operations) {
        const state = client.getQueryState([operation, null]);
        if (state?.data === undefined || owner !== userId) continue;
        // An account still without a profile is held on finishing it; a copy of that must not greet it once it's done.
        const unfinished = operation === "me" && !(state.data as { profile?: unknown }).profile;
        const text = JSON.stringify({ build: build(), at: state.dataUpdatedAt, data: state.data } satisfies Saved);
        if (unfinished || text.length > MAX_LENGTH) await AsyncStorage.removeItem(keyFor(userId, operation));
        else await AsyncStorage.setItem(keyFor(userId, operation), text);
      }
    });
  };
  const unsubscribe = client.getQueryCache().subscribe(event => {
    if (event.type !== "updated" || event.action.type !== "success") return;
    const [operation, input] = event.query.queryKey as [string, unknown];
    if (input !== null || event.query.queryKey.length !== 2 || !SAVED.includes(operation) || event.query.state.dataUpdatedAt === RESTORED_AT) return;
    waiting.add(operation);
    timer ??= setTimeout(flush, WRITE_DELAY_MS);
  });
  // Leaving the app may be the last moment it runs.
  const leaving = AppState.addEventListener("change", state => { if (state !== "active") flush(); });
  stop = () => { clearTimeout(timer); unsubscribe(); leaving.remove(); stop = null; };
}

/** Stops saving and deletes every saved answer, whoever's it is. */
export function clearSavedScreens(): Promise<unknown> {
  stop?.();
  owner = null;
  return enqueue(async () => {
    const keys = (await AsyncStorage.getAllKeys()).filter(key => key.startsWith(PREFIX));
    if (keys.length) await AsyncStorage.multiRemove(keys);
  });
}

/**
 * Whether an answer is still only this phone's saved copy, with the server's on its way. A screen that can't
 * find its club or application in one keeps loading rather than saying it doesn't exist.
 */
export const unconfirmed = (query: { isPending: boolean; isFetching: boolean; dataUpdatedAt: number }) =>
  query.isPending || (query.isFetching && query.dataUpdatedAt === RESTORED_AT);
