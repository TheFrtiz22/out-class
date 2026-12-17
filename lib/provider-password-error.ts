/**
 * Supabase Auth can refuse a password that OutClass's own rule (lib/password-policy.ts) accepts: hosted
 * Auth checks breached passwords, and a project can require more kinds of characters. These are the
 * provider's refusals in our own words. Supabase's message text is never shown as is.
 */
type ProviderError = { code?: string; status?: number; message?: string; reasons?: unknown };

export const BREACHED_PASSWORD_MESSAGE =
  "That password has appeared in a data breach, so it can't be used. Choose a different one.";
export const SAME_PASSWORD_MESSAGE = "Choose a password that's different from your current password.";

function characterGroups(message: string | undefined) {
  // "Password should contain at least one character of each: abc…xyzABC…XYZ, 0123456789"
  const list = message?.split(/each:\s*/)[1];
  if (!list) return null;
  // Groups are separated by ", "; the symbol group itself contains a bare comma.
  const names = [...new Set(list.split(", ").map((group) => {
    const lower = /[a-z]/.test(group), upper = /[A-Z]/.test(group);
    if (lower && upper) return "one letter";
    if (lower) return "one lowercase letter";
    if (upper) return "one uppercase letter";
    if (/[0-9]/.test(group)) return "one number";
    return "one symbol";
  }))];
  if (!names.length) return null;
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The reason a new password was refused, or null when the error is not about the password itself. */
export function providerPasswordIssue(error: ProviderError | null | undefined): string | null {
  if (!error) return null;
  if (error.code === "same_password") return SAME_PASSWORD_MESSAGE;
  if (error.code !== "weak_password") return null;
  const reasons = Array.isArray(error.reasons) ? error.reasons.map(String) : [];
  if (reasons.includes("pwned")) return BREACHED_PASSWORD_MESSAGE;
  if (reasons.includes("characters")) {
    const groups = characterGroups(error.message);
    return groups
      ? `Your password needs at least ${groups}.`
      : "Your password needs more kinds of characters. Mix letters, numbers and symbols.";
  }
  if (reasons.includes("length")) return "Use a longer password.";
  return "That password can't be used. Choose a different one.";
}
