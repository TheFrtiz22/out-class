import type { AuthChangeEvent, Session } from "@supabase/supabase-js";
import { useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState } from "react-native";
import { clearDeviceDrafts } from "~/lib/autosave";
import { clearPrivateMemory } from "~/lib/private-memory";
import { unregisterPushBeforeSignOut, unregisterPushLocally } from "~/lib/push";
import { clearSavedScreens, keepSavingScreens, restoreScreens } from "~/lib/saved-screens";
import { missingConfigMessage, signInFailure, type SignInFailure } from "~/lib/sign-in-error";
import { storedSession } from "~/lib/stored-session";
import { supabase } from "~/lib/supabase";

type AuthValue = {
  /** undefined while the stored session is being read. */
  session: Session | null | undefined;
  /** null on success; otherwise what to tell the person, and whether a Turnstile check is needed first. */
  signIn: (email: string, password: string, captchaToken?: string) => Promise<SignInFailure | null>;
  /** Ends this account's sessions everywhere, or with `{ thisDeviceOnly: true }` only on this phone. */
  signOut: (options?: { thisDeviceOnly?: boolean }) => Promise<void>;
};
const AuthContext = createContext<AuthValue>({ session: undefined, signIn: async () => null, signOut: async () => {} });

/** Leader-private data held in memory is dropped after this long in the background. */
const BACKGROUND_TIMEOUT_MS = 5 * 60 * 1000;
/** Sign out is done on this device within this long, however bad the connection. */
const SIGN_OUT_DEADLINE_MS = 5000;

/** Auth could not be reached or was down, which says nothing about whether the session is still good. */
export const isUnreachable = (error: unknown) => (error as { name?: string } | null)?.name === "AuthRetryableFetchError";

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const queryClient = useQueryClient();
  const userId = useRef<string | null>(null);
  const signingOut = useRef(false);

  useEffect(() => {
    // Once Auth reports a change (a sign-in, a refresh, a sign-out), what was read at launch no longer counts.
    let superseded = false;
    let opening = true;
    // The app opens on the session and screens saved on this phone, without waiting for the network.
    const opened = (async () => {
      const stored = await storedSession();
      if (!stored) return false;
      await restoreScreens(queryClient, stored.user.id);
      userId.current = stored.user.id;
      keepSavingScreens(queryClient, stored.user.id);
      setSession(stored);
      return true;
    })().finally(() => { opening = false; });
    const confirm = async (current: Session | null, unreachable: boolean) => {
      const provisional = await opened;
      // Offline, a session due for renewal can't be renewed. The person is still signed in; requests say they're offline.
      if (superseded || (!current && provisional && unreachable)) return;
      if ((current?.user.id ?? null) !== userId.current && provisional) { queryClient.clear(); clearPrivateMemory(); }
      userId.current = current?.user.id ?? null;
      if (current) keepSavingScreens(queryClient, current.user.id); else void clearSavedScreens();
      setSession(current);
    };
    // A session that can't be read (an unreadable key-store entry) reads as signed out, never as loading forever.
    supabase.auth.getSession().then(({ data, error }) => confirm(data.session, isUnreachable(error)), () => confirm(null, true));
    const apply = (event: AuthChangeEvent, next: Session | null) => {
      const nextId = next?.user.id ?? null;
      // A different account (or none) must never see the previous account's cached data.
      if (nextId !== userId.current) { queryClient.clear(); clearPrivateMemory(); void clearSavedScreens(); }
      if (nextId) keepSavingScreens(queryClient, nextId);
      // Signed out without Sign out (a revoked or expired session): what signOut() cleans up goes too.
      if (event === "SIGNED_OUT" && !signingOut.current) {
        unregisterPushLocally().catch(() => {});
        clearDeviceDrafts().catch(() => {});
      }
      userId.current = nextId;
      setSession(next);
    };
    const { data } = supabase.auth.onAuthStateChange((event, next) => {
      // The session at launch, which `confirm` handles. Offline it is reported as none.
      if (event === "INITIAL_SESSION") return;
      superseded = true;
      // Supabase announces the stored session as SIGNED_IN while this phone is still reading it. Applied before that
      // read is done, it would look like another account and delete the very screens the app is about to open on.
      if (opening) void opened.then(() => apply(event, next)); else apply(event, next);
    });
    return () => data.subscription.unsubscribe();
  }, [queryClient]);

  useEffect(() => {
    let leftAt: number | null = null;
    const subscription = AppState.addEventListener("change", state => {
      if (state === "background") leftAt = Date.now();
      if (state === "active" && leftAt !== null) {
        if (Date.now() - leftAt > BACKGROUND_TIMEOUT_MS) { clearPrivateMemory(); queryClient.removeQueries({ queryKey: ["leader"] }); }
        leftAt = null;
      }
    });
    return () => subscription.remove();
  }, [queryClient]);

  const signIn = useCallback(async (email: string, password: string, captchaToken?: string) => {
    const missing = missingConfigMessage();
    if (missing) return { message: missing, needsCaptcha: false };
    try {
      const { error } = await supabase.auth.signInWithPassword({ email: email.trim().toLowerCase(), password, options: captchaToken ? { captchaToken } : undefined });
      return error ? signInFailure(error) : null;
    } catch (thrown) {
      // A failure before any answer (a malformed address, a storage error) still gets a message.
      return signInFailure(thrown instanceof Error ? { name: thrown.name, message: thrown.message } : { message: String(thrown) });
    }
  }, []);

  const signOut = useCallback(async ({ thisDeviceOnly = false }: { thisDeviceOnly?: boolean } = {}) => {
    signingOut.current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // One deadline for all of it: a bad connection must not hold Sign out, so after 5 s this device signs out locally.
      let late = false;
      const remote = (async () => {
        // While the session can still authorize it: stop this device's pushes for the account.
        await unregisterPushBeforeSignOut().catch(() => {});
        if (late) return;
        const { error } = await supabase.auth.signOut(thisDeviceOnly ? { scope: "local" } : undefined);
        if (error) throw error;
      })();
      const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => { late = true; reject(new Error("timeout")); }, SIGN_OUT_DEADLINE_MS); });
      await Promise.race([remote, deadline]).catch(() => supabase.auth.signOut({ scope: "local" }));
      queryClient.clear();
      clearPrivateMemory();
      await clearSavedScreens();
      // Unsaved application answers kept on this device for offline recovery go with the account.
      await clearDeviceDrafts().catch(() => {});
    } finally {
      clearTimeout(timer);
      signingOut.current = false;
    }
  }, [queryClient]);

  const value = useMemo(() => ({ session, signIn, signOut }), [session, signIn, signOut]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export const useAuth = () => useContext(AuthContext);
