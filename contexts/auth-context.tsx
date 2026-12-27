"use client"
import { recordWorkspaceRead } from "@/lib/workspace-read-diagnostics";

import { hasOpenWorkspace } from "@/lib/permissions";
import React, { createContext, useContext, useEffect, useState } from 'react';
import type { User, StudentProfile, Application, ClubMember } from '@prisma/client';
import type { AccountClub } from '@/lib/account-data';
import { adoptAutosaveOwner, handleSignedOutEvent } from "@/lib/autosave-store";

export type ExtendedApplication = Omit<Application, "anonymousReviewText"> & { club: AccountClub };
// `features` (pilot switches) is present on live account memberships; demo data omits it.
export type ExtendedMembership = ClubMember & { club: AccountClub & { features?: unknown } };

export type PopulatedUser = User & {
  impersonating?: boolean;
  profile: StudentProfile | null;
  applications: ExtendedApplication[];
  memberships: ExtendedMembership[];
  adminRoles: ExtendedMembership[];
};

interface AuthContextType {
  isImpersonating: boolean;
  /** Opaque browser session epoch; a scope hint, never an authorization result. */
  readAuthority?: object;
  /** Immediate local epoch fence while an Auth notification awaits React commit. */
  isReadAuthorityCurrent: (authority: object | undefined) => boolean;
  /** The account the browser session belongs to right now, from Auth's own notifications: a user id,
   * null after a sign-out, undefined while unknown (before the first notification, Demo Mode, no
   * session listener). Unlike readAuthority it does not change when the access token is refreshed. */
  currentSessionUserId: () => string | null | undefined;
  user: PopulatedUser | null;
  loading: boolean;
  /** Known server session awaiting its initial /api/users/me identity. */
  sessionPending: boolean;
  mutateUser: (newUser: PopulatedUser) => void;
  refreshUser: () => Promise<void>;
  activeClubId: string;
  selectClub: (clubId: string) => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

import { useDemoMode } from "@/contexts/demo-context";

export function AuthProvider({ children, initialUser = null, isImpersonating = false, hasSession = true }: { children: React.ReactNode; initialUser?: PopulatedUser | null; isImpersonating?: boolean; hasSession?: boolean }) {
  const [user, setUser] = useState<PopulatedUser | null>(initialUser);
  const [loading, setLoading] = useState(!initialUser && hasSession);
  const { isDemoEnabled, state, viewAs, demoIdentity } = useDemoMode();
  const [readAuthority, setReadAuthority] = useState<object>({});
  const currentReadAuthority = React.useRef(readAuthority);
  const isReadAuthorityCurrent = React.useCallback((authority: object | undefined) => currentReadAuthority.current === authority, []);
  const sessionUserId = React.useRef<string | null | undefined>(undefined);
  const currentSessionUserId = React.useCallback(() => sessionUserId.current, []);
  useEffect(() => {
    if (isDemoEnabled || !hasSession) return;
    let token: string | undefined, cancelled = false, unsubscribe = () => {};
    // The Supabase browser client loads only for signed-in sessions, keeping it
    // out of every page's root bundle (signed-out visitors never subscribe).
    void import("@/utils/supabase/client").then(({ createClient }) => {
    if (cancelled) return;
    const { data: { subscription } } = createClient().auth.onAuthStateChange((event, session) => {
      // A passive SIGNED_OUT (expiry, revocation, another tab) keeps unsaved copies: they are owner-keyed,
      // and adoptAutosaveOwner clears them if a different account signs in here.
      // An explicit sign-out in another tab (owner marker removed) seals this page's editors too.
      if (event === "SIGNED_OUT") handleSignedOutEvent();
      sessionUserId.current = session?.user?.id ?? null;
      const next = session?.access_token ?? "";
      if (token !== undefined ? next !== token : event !== "INITIAL_SESSION") {
        // Publish the fence before scheduling React's context update. A newly
        // mounted view must not dispatch with the previous rendered epoch.
        const authority = {};
        currentReadAuthority.current = authority;
        recordWorkspaceRead("auth", [event.toLowerCase()]);
        setReadAuthority(authority);
      }
      token = next;
    });
    unsubscribe = () => subscription.unsubscribe();
    });
    return () => { cancelled = true; unsubscribe(); };
  }, [isDemoEnabled, hasSession]);
  const [selectedClubId, setSelectedClubId] = useState("");
  const generation = React.useRef(0), bootstrap = React.useRef({ user: initialUser, demo: isDemoEnabled });
  const pending = React.useRef<{ generation: number; promise: Promise<void> } | null>(null);
  const bootstrapChanged = bootstrap.current.user !== initialUser || bootstrap.current.demo !== isDemoEnabled;
  if (bootstrapChanged) { bootstrap.current = { user: initialUser, demo: isDemoEnabled }; generation.current++; }

  const fetchUser = React.useCallback(() => {
    const owner = generation.current;
    if (pending.current?.generation === owner) return pending.current.promise;
    const promise = (async () => {
    try {
      const res = await fetch('/api/users/me');
      if (res.ok) {
        const data: PopulatedUser = await res.json();
        if (generation.current === owner) setUser(data);
      } else {
        if (generation.current === owner) setUser(null);
      }
    } catch (error) {
      console.error("Failed to fetch user", error);
      if (generation.current === owner) setUser(null);
    } finally {
      if (generation.current === owner) setLoading(false);
    }
    })();
    pending.current = { generation: owner, promise };
    void promise.then(() => { if (pending.current?.promise === promise) pending.current = null; });
    return promise;
  }, []);

  useEffect(() => {
    if (isDemoEnabled) return;
    if (initialUser) { setUser(initialUser); setLoading(false); }
    else if (hasSession) { setUser(null); setLoading(true); void fetchUser(); }
    else { setUser(null); setLoading(false); }
  }, [fetchUser, isDemoEnabled, hasSession, initialUser]);

  const mutateUser = (newUser: PopulatedUser) => {
    setUser(newUser);
  };

  const identity = isDemoEnabled && state && demoIdentity ? demoIdentity as unknown as PopulatedUser : !hasSession ? null : bootstrapChanged ? initialUser : user;
  // A suspended club is never the selected club: it would hide the account's other clubs behind a closed page.
  const workspaces = identity?.memberships.filter(hasOpenWorkspace) || [];
  // Impersonation flips the owner too, so the admin's and the impersonated account's copies never mix.
  const ownerId = !isDemoEnabled ? identity?.id : undefined;
  useEffect(() => { if (ownerId) adoptAutosaveOwner(ownerId); }, [ownerId]);
  const activeClubId = workspaces.find(m => m.clubId === (isDemoEnabled ? state?.perspective.clubId : selectedClubId))?.clubId || workspaces[0]?.clubId || "";
  const selectClub = (clubId: string) => {
    if (!workspaces.some(m => m.clubId === clubId)) return;
    if (isDemoEnabled) viewAs("leader", clubId);
    else setSelectedClubId(clubId);
  };
  return (
    <AuthContext.Provider value={{ isImpersonating, readAuthority, isReadAuthorityCurrent, currentSessionUserId, user: identity, activeClubId, selectClub, loading: isDemoEnabled ? !state : bootstrapChanged ? !initialUser && hasSession : loading, sessionPending: hasSession && !isDemoEnabled && loading && !identity, mutateUser, refreshUser: isDemoEnabled ? async () => {} : fetchUser }}>
      {children}
    </AuthContext.Provider>
  );
}

/** The session where one exists; public pages render without assuming a provider or a signed-in account. */
export function useOptionalAuth() {
  return useContext(AuthContext);
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
