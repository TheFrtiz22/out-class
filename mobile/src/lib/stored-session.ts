import type { Session } from "@supabase/supabase-js";
import { config } from "~/lib/config";
import { secureStorage } from "~/lib/secure-storage";

const url = config.supabaseUrl || "https://placeholder.supabase.co";
/** Where Supabase keeps this phone's session: its own default name, given to the client in supabase.ts too so the two can't differ. */
export const SESSION_KEY = `sb-${new URL(url).hostname.split(".")[0]}-auth-token`;

/**
 * The session as this phone last saved it, with no request. Supabase's own `getSession` first renews a session
 * that is over an hour old, so opening the app used to wait on the network, and offline it read as signed out.
 * This only decides which screens to open: every request still carries a token from `getSession`, and the server
 * checks it.
 */
export async function storedSession(): Promise<Session | null> {
  try {
    const value = JSON.parse(await secureStorage.getItem(SESSION_KEY) ?? "null") as Session | null;
    return value?.access_token && value.refresh_token && value.user?.id ? value : null;
  } catch { return null; }
}
