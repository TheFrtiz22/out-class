import { z } from "zod";

/**
 * Registry of per-club feature switches, stored in `Club.features` (nullable JSON).
 * Pilot keys default to OFF: NULL, malformed JSON, unknown keys and non-boolean values all
 * read as off, so a stale or hand-edited row can never turn a pilot feature on. Keys in
 * `defaultOnClubFeatures` have graduated from pilot: they read as on unless the stored value is
 * exactly `false`, so a platform admin can still turn one off for a single club. Only platform
 * admins write switches (setAdminClubFeature in actions/admin-clubs.ts); feature code reads them on the
 * server with `clubHasFeature` in utils/club-features.ts and never from the client.
 */
export const clubFeatureKeys = ["csvExport", "cloneCycle", "previouslyApplied", "pushNotifications"] as const;
export type ClubFeatureKey = typeof clubFeatureKeys[number];
export type ClubFeatures = Record<ClubFeatureKey, boolean>;

export const clubFeatureLabels: Record<ClubFeatureKey, string> = {
  csvExport: "CSV export",
  cloneCycle: "Clone recruiting cycle",
  previouslyApplied: "Previously applied",
  pushNotifications: "Push notifications",
};

/** Graduated switches: on for every club unless an admin stored `false` for that club.
 * csvExport (imports and exports) is safe on by default because every action behind it also needs
 * president-granted permissions (OWNER_DELEGATED_PERMISSIONS in lib/permissions.ts). */
export const defaultOnClubFeatures: readonly ClubFeatureKey[] = ["csvExport"];

export function isClubFeatureKey(value: unknown): value is ClubFeatureKey {
  return typeof value === "string" && (clubFeatureKeys as readonly string[]).includes(value);
}

/** Pilot keys: true only when the stored value is exactly `true`.
 * Default-on keys: true unless the stored value is exactly `false`. */
export function isFeatureEnabled(clubFeatures: unknown, key: ClubFeatureKey): boolean {
  if (!isClubFeatureKey(key)) return false;
  const defaultOn = defaultOnClubFeatures.includes(key);
  if (!clubFeatures || typeof clubFeatures !== "object" || Array.isArray(clubFeatures)) return defaultOn;
  if (!Object.prototype.hasOwnProperty.call(clubFeatures, key)) return defaultOn;
  const stored = (clubFeatures as Record<string, unknown>)[key];
  return defaultOn ? stored !== false : stored === true;
}

/** Screens: a membership's club, as loaded for the signed-in account. No club (demo data, not loaded yet)
 * reads as off, as a missing club does on the server (utils/club-features.ts). */
export function clubFeatureOn(club: { features?: unknown } | null | undefined, key: ClubFeatureKey): boolean {
  return !!club && isFeatureEnabled(club.features, key);
}

/** Every registered key with its effective state; unknown keys are dropped. */
export function normalizeClubFeatures(clubFeatures: unknown): ClubFeatures {
  return Object.fromEntries(clubFeatureKeys.map(key => [key, isFeatureEnabled(clubFeatures, key)])) as ClubFeatures;
}

export const setClubFeatureInput = z.object({
  clubId: z.string().uuid(),
  key: z.enum(clubFeatureKeys),
  enabled: z.boolean(),
  // The state the admin last saw: a concurrent change by another admin is a conflict.
  expected: z.boolean(),
  reason: z.string().trim().min(10).max(1000),
}).strict();
