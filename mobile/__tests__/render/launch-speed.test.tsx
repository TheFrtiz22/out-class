/**
 * Opening the app without waiting for the network (lib/stored-session.ts, lib/saved-screens.ts, lib/prefetch.ts):
 * the saved session and screens show first, the server is still asked, and nothing outlives a sign-out or
 * reaches another account.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { createClient } from "@supabase/supabase-js";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react-native";
import * as Application from "expo-application";
import type { ReactNode } from "react";
import { api as mockedApi, ApiError } from "~/lib/api";
import { AuthProvider, useAuth } from "~/lib/auth";
import { usePrefetchScreens } from "~/lib/prefetch";
import { createQueryClient, useApiQuery } from "~/lib/query";
import { clearSavedScreens, keepSavingScreens, restoreScreens, unconfirmed } from "~/lib/saved-screens";
import { secureStorage } from "~/lib/secure-storage";
import { SESSION_KEY, storedSession } from "~/lib/stored-session";
import { supabase } from "~/lib/supabase";
import { session } from "./session";

const realApi = (jest.requireActual("~/lib/api") as typeof import("~/lib/api")).api;
const auth = supabase.auth as unknown as Record<string, jest.Mock>;
const get = mockedApi.get as jest.Mock;
const expired = { ...session, expires_at: 1 };
const other = { ...session, access_token: "other-token", user: { ...session.user, id: "user-2" } };
const unreachable = { data: { session: null }, error: { name: "AuthRetryableFetchError", message: "Network request failed", status: 0 } };
const me = { profile: { firstName: "Ada" }, memberships: [] };
const PREFIX = "outclass:screen:";

const build = `${Application.nativeApplicationVersion}/${Application.nativeBuildVersion}`;
const keep = (userId: string, operation: string, data: unknown, extra: object = {}) =>
  AsyncStorage.setItem(`${PREFIX}${userId}:${operation}`, JSON.stringify({ build, at: Date.now(), data, ...extra }));
const savedKeys = async () => (await AsyncStorage.getAllKeys()).filter(key => key.startsWith(PREFIX)).sort();

let client: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}><AuthProvider>{children}</AuthProvider></QueryClientProvider>;
let emit: (event: string, next: unknown) => void;

beforeEach(async () => {
  client = createQueryClient();
  await clearSavedScreens();
  await AsyncStorage.clear();
  await secureStorage.removeItem(SESSION_KEY);
  get.mockReset();
  auth.getSession.mockImplementation(() => Promise.resolve({ data: { session }, error: null }));
  auth.signOut.mockImplementation(() => Promise.resolve({ error: null }));
  auth.onAuthStateChange.mockImplementation((listener: typeof emit) => { emit = listener; return { data: { subscription: { unsubscribe: jest.fn() } } }; });
});
afterEach(async () => { await clearSavedScreens(); client.clear(); });

describe("the session at launch", () => {
  test("opens signed in, on the saved screens, before Auth has answered", async () => {
    await secureStorage.setItem(SESSION_KEY, JSON.stringify(expired));
    await keep("user-1", "me", me);
    auth.getSession.mockImplementation(() => new Promise(() => {}));
    const { result } = await renderHook(useAuth, { wrapper });
    await waitFor(() => expect(result.current.session?.user.id).toBe("user-1"));
    expect(client.getQueryData(["me", null])).toEqual(me);
  });

  test("Supabase's own client announcing the stored session at launch keeps the saved screens", async () => {
    // The real client, because what it announces and when is the point: a SIGNED_IN for the session it finds here.
    await secureStorage.setItem(SESSION_KEY, JSON.stringify(session));
    await keep("user-1", "me", me);
    const real = createClient("https://placeholder.supabase.co", "key", { auth: { storage: secureStorage, storageKey: SESSION_KEY, persistSession: true, autoRefreshToken: false, detectSessionInUrl: false } });
    const events: string[] = [];
    auth.getSession.mockImplementation(() => real.auth.getSession());
    auth.onAuthStateChange.mockImplementation((listener: typeof emit) => real.auth.onAuthStateChange((event, next) => { events.push(event); listener(event, next); }));
    const { result } = await renderHook(useAuth, { wrapper });
    await waitFor(() => expect(events).toContain("INITIAL_SESSION"));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(events).toContain("SIGNED_IN");
    expect(result.current.session?.user.id).toBe("user-1");
    expect(client.getQueryData(["me", null])).toEqual(me);
    expect(await savedKeys()).toHaveLength(1);
  });

  test.each(["SIGNED_IN", "TOKEN_REFRESHED"])("%s for the same account while the saved screens are being read keeps them", async event => {
    await secureStorage.setItem(SESSION_KEY, JSON.stringify(expired));
    await keep("user-1", "me", me);
    auth.getSession.mockImplementation(() => new Promise(() => {}));
    const renewed = { ...session, access_token: "renewed" };
    auth.onAuthStateChange.mockImplementation((listener: typeof emit) => { listener(event, renewed); return { data: { subscription: { unsubscribe: jest.fn() } } }; });
    const { result } = await renderHook(useAuth, { wrapper });
    await waitFor(() => expect(result.current.session?.access_token).toBe("renewed"));
    expect(client.getQueryData(["me", null])).toEqual(me);
    expect(await savedKeys()).toHaveLength(1);
  });

  test("an expired session renewed at launch never drops a screen that is already asking for its data", async () => {
    // Before: the renewal looked like another account, the cache was cleared under Home, and Home stayed on placeholders.
    await secureStorage.setItem(SESSION_KEY, JSON.stringify(expired));
    let renew: () => void = () => {};
    auth.getSession.mockImplementation(() => new Promise(resolve => { renew = () => { emit("TOKEN_REFRESHED", session); resolve({ data: { session }, error: null }); }; }));
    let answer: (value: unknown) => void = () => {};
    get.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    // Only the read, as on Home: nothing re-renders it when the session changes, so a cleared query is never asked again.
    const { result } = await renderHook(() => useApiQuery("home.view"), { wrapper });
    await waitFor(() => expect(get).toHaveBeenCalled());
    await act(async () => { renew(); });
    await act(async () => { answer({ agenda: [] }); });
    await waitFor(() => expect(result.current.data).toEqual({ agenda: [] }));
  });

  test("offline with an expired session stays signed in", async () => {
    await secureStorage.setItem(SESSION_KEY, JSON.stringify(expired));
    await keep("user-1", "me", me);
    auth.getSession.mockImplementation(() => Promise.resolve(unreachable));
    const { result } = await renderHook(useAuth, { wrapper });
    await act(async () => { emit("INITIAL_SESSION", null); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(result.current.session?.user.id).toBe("user-1");
    expect(await savedKeys()).toHaveLength(1);
  });

  test("a session Auth no longer accepts signs out and takes the saved screens with it", async () => {
    await secureStorage.setItem(SESSION_KEY, JSON.stringify(expired));
    await keep("user-1", "me", me);
    auth.getSession.mockImplementation(() => Promise.resolve({ data: { session: null }, error: { name: "AuthApiError", status: 400, message: "Invalid Refresh Token" } }));
    const { result } = await renderHook(useAuth, { wrapper });
    await waitFor(() => expect(result.current.session).toBeNull());
    await waitFor(async () => expect(await savedKeys()).toEqual([]));
    expect(client.getQueryData(["me", null])).toBeUndefined();
  });

  test("nothing stored, or something unreadable, is signed out", async () => {
    expect(await storedSession()).toBeNull();
    await secureStorage.setItem(SESSION_KEY, "{not json");
    expect(await storedSession()).toBeNull();
    auth.getSession.mockImplementation(() => Promise.resolve({ data: { session: null }, error: null }));
    const { result } = await renderHook(useAuth, { wrapper });
    await waitFor(() => expect(result.current.session).toBeNull());
  });

  test("another account signing in never sees or keeps the first one's screens", async () => {
    await secureStorage.setItem(SESSION_KEY, JSON.stringify(session));
    await keep("user-1", "me", me);
    const { result } = await renderHook(useAuth, { wrapper });
    await waitFor(() => expect(client.getQueryData(["me", null])).toEqual(me));
    await act(async () => { emit("SIGNED_IN", other); });
    expect(result.current.session?.user.id).toBe("user-2");
    expect(client.getQueryData(["me", null])).toBeUndefined();
    await waitFor(async () => expect(await savedKeys()).toEqual([]));
  });

  test("another account signing in while the saved screens are still being read gets none of them", async () => {
    await secureStorage.setItem(SESSION_KEY, JSON.stringify(session));
    await keep("user-1", "me", me);
    const rows = await AsyncStorage.multiGet([`${PREFIX}user-1:me`]);
    let answer: (value: typeof rows) => void = () => {};
    const read = jest.spyOn(AsyncStorage, "multiGet").mockImplementationOnce(() => new Promise(resolve => { answer = resolve as typeof answer; }));
    const { result } = await renderHook(useAuth, { wrapper });
    await waitFor(() => expect(read).toHaveBeenCalled());
    await act(async () => { emit("SIGNED_IN", other); });
    await act(async () => { answer(rows); });
    expect(result.current.session?.user.id).toBe("user-2");
    expect(client.getQueryData(["me", null])).toBeUndefined();
  });

  test("Sign out deletes the saved screens", async () => {
    await secureStorage.setItem(SESSION_KEY, JSON.stringify(session));
    await keep("user-1", "me", me);
    const { result } = await renderHook(useAuth, { wrapper });
    await waitFor(() => expect(result.current.session).toBeTruthy());
    await act(async () => { await result.current.signOut(); });
    expect(await savedKeys()).toEqual([]);
  });

  test("a request that can't renew the session says offline, not signed out", async () => {
    auth.getSession.mockImplementation(() => Promise.resolve(unreachable));
    const fetched = jest.spyOn(globalThis, "fetch");
    await expect(realApi.get("me")).rejects.toMatchObject({ code: "OFFLINE" });
    expect(fetched).not.toHaveBeenCalled();
    fetched.mockRestore();
  });
});

describe("saved screens", () => {
  /** Lets the delayed write run. */
  const written = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 1700)); });

  test("only the listed reads are written; leader, notes and profile reads never are", async () => {
    keepSavingScreens(client, "user-1");
    client.setQueryData(["me", null], me);
    client.setQueryData(["home.view", null], { agenda: [] });
    client.setQueryData(["profile", null], { profile: {} });
    client.setQueryData(["meetings", { clubId: "c" }], []);
    client.setQueryData(["leader", "leader.overview", { clubId: "c", view: "recruiting" }], { secret: true });
    client.setQueryData(["leader", "me", null], { secret: true });
    await written();
    expect(await savedKeys()).toEqual([`${PREFIX}user-1:home.view`, `${PREFIX}user-1:me`]);
  });

  test("a sign-out before the delayed write leaves nothing behind", async () => {
    keepSavingScreens(client, "user-1");
    client.setQueryData(["me", null], me);
    await clearSavedScreens();
    await written();
    expect(await savedKeys()).toEqual([]);
  });

  test("an account without a profile yet is not saved", async () => {
    keepSavingScreens(client, "user-1");
    client.setQueryData(["me", null], { ...me, profile: null });
    await written();
    expect(await savedKeys()).toEqual([]);
  });

  test("a copy from another build, another account or over a week ago is not used", async () => {
    await keep("user-1", "me", me, { build: "0.0.1/1" });
    await keep("user-1", "home.view", {}, { at: Date.now() - 8 * 24 * 60 * 60 * 1000 });
    await keep("user-2", "calendar.view", {});
    await restoreScreens(client, "user-1");
    expect(client.getQueryCache().getAll()).toHaveLength(0);
  });

  test("a restored copy is always out of date, so its screen asks the server too", async () => {
    await keep("user-1", "me", me);
    await restoreScreens(client, "user-1");
    const query = client.getQueryCache().find({ queryKey: ["me", null] })!;
    expect(query.isStaleByTime(5 * 60_000)).toBe(true);
    const { dataUpdatedAt } = query.state;
    expect(unconfirmed({ isPending: false, isFetching: true, dataUpdatedAt })).toBe(true);
    // The server answered, or could not be reached: the screen says what it knows.
    expect(unconfirmed({ isPending: false, isFetching: false, dataUpdatedAt })).toBe(false);
    expect(unconfirmed({ isPending: false, isFetching: true, dataUpdatedAt: Date.now() })).toBe(false);
  });
});

describe("reading ahead", () => {
  const plain = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const operations = () => get.mock.calls.map(([operation]) => operation as string).sort();

  test("signing in reads Home at once, and the other tabs only once Home is up", async () => {
    get.mockImplementation(async () => ({}));
    const { rerender } = await renderHook(({ open }: { open: boolean }) => usePrefetchScreens(true, open), { wrapper: plain, initialProps: { open: false } });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 800)); });
    expect(operations()).toEqual(["applications.view", "home.view"]);
    await rerender({ open: true });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 800)); });
    expect(operations()).toEqual(["applications.view", "calendar.view", "clubs.saved", "explore.directory", "home.view", "profile"]);
  });

  test("a screen this phone already has something for is not read ahead", async () => {
    get.mockImplementation(async () => ({}));
    for (const operation of ["home.view", "applications.view", "calendar.view", "explore.directory", "clubs.saved", "profile"]) client.setQueryData([operation, null], {});
    await renderHook(() => usePrefetchScreens(true, true), { wrapper: plain });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 800)); });
    expect(get).not.toHaveBeenCalled();
  });

  test("a refused read ahead is not an unhandled error", async () => {
    get.mockImplementation(async () => { throw new ApiError(403, "FORBIDDEN", "No"); });
    await renderHook(() => usePrefetchScreens(true, false), { wrapper: plain });
    await waitFor(() => expect(client.getQueryState(["home.view", null])?.status).toBe("error"));
  });
});
