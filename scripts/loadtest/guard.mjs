// Fail-closed target guard for the load-test harness (docs/loadtest.md).
// Every load-test script calls assertLoadtestTarget() before touching anything. It refuses
// production (by project ref or domain) and anything that does not clearly name the disposable
// load-test Supabase branch and a Vercel preview of the load-test git branch. Never prints a value.

export const LOADTEST_REF = "rwotkyakwecibdpzvcms";
export const FORBIDDEN = ["nwjrfutbhqgrvwffzmqa", "htlgjluegmdwfjkzzwic", "out-class.net"];

const fail = (message) => {
  const error = new Error(`LOADTEST_GUARD: ${message}`);
  error.code = "LOADTEST_GUARD";
  throw error;
};

/**
 * Checks the named values that are set. `require` lists the names that must be present.
 * Values are only inspected, never echoed: messages name the variable, not its content.
 */
export function assertLoadtestTarget(env, require = []) {
  for (const name of require) if (!env[name]) fail(`${name} is not set`);
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string" || !name.startsWith("LOADTEST_")) continue;
    const lower = value.toLowerCase();
    for (const forbidden of FORBIDDEN) if (lower.includes(forbidden)) fail(`${name} names production`);
  }
  const database = env.LOADTEST_DATABASE_URL;
  if (database !== undefined && !database.includes(LOADTEST_REF)) fail("LOADTEST_DATABASE_URL does not name the load-test branch");
  if (database !== undefined && !/^postgres(ql)?:\/\//.test(database)) fail("LOADTEST_DATABASE_URL must start with postgresql:// (no quotes, spaces or psql command)");
  const supabase = env.LOADTEST_SUPABASE_URL;
  if (supabase !== undefined) {
    let host = "";
    try { host = new URL(supabase).hostname.toLowerCase(); } catch { fail("LOADTEST_SUPABASE_URL is not a URL"); }
    if (host !== `${LOADTEST_REF}.supabase.co`) fail("LOADTEST_SUPABASE_URL is not the load-test branch");
  }
  const base = env.LOADTEST_BASE_URL;
  if (base !== undefined) {
    let url;
    try { url = new URL(base); } catch { fail("LOADTEST_BASE_URL is not a URL"); }
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:") fail("LOADTEST_BASE_URL must be https");
    if (!host.endsWith(".vercel.app") || !host.includes("loadtest")) fail("LOADTEST_BASE_URL is not a Vercel preview of the loadtest branch");
  }
  return true;
}

/** The Supabase project ref that the Auth cookie name is derived from (sb-<ref>-auth-token). */
export function projectRef(supabaseUrl) {
  return new URL(supabaseUrl).hostname.split(".")[0];
}

// CLI: node scripts/loadtest/guard.mjs NAME [NAME...] (names that must be set)
if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    assertLoadtestTarget(process.env, process.argv.slice(2));
    console.log("Load-test target verified (branch " + LOADTEST_REF + ").");
  } catch (error) {
    console.error(error.message);
    process.exit(4);
  }
}
