// Mints Supabase sessions for this runner's share of students BEFORE the synchronized start and
// writes the k6 input file (cookie header, club, answers per student) to a private path on the
// runner. Sessions never leave the runner: no artifact, no log line contains a token or cookie.
// GoTrue rate-limits password sign-in per IP; 429s back off and retry (docs/loadtest.md lists the
// branch Auth rate limits to raise first).
// Env: LOADTEST_SUPABASE_URL, LOADTEST_SUPABASE_PUBLISHABLE_KEY, LOADTEST_SUPABASE_SERVICE_ROLE_KEY,
//      LT_STUDENTS, LT_RUNNERS, LT_RUNNER, LT_OUT (file path), LT_MINT_CONCURRENCY, LT_DEADLINE_MS.
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { assertLoadtestTarget, projectRef } from "./guard.mjs";
import { answersFor, clubFor, clubId, clubSlug, shard, studentEmail, studentPassword } from "./layout.mjs";

/** @supabase/ssr's chunk limit (utils/chunker.ts MAX_CHUNK_SIZE) for the URI-encoded value. */
export const MAX_CHUNK_SIZE = 3180;

/**
 * The browser cookies @supabase/ssr 0.12 writes for a session with its default
 * cookieEncoding "base64url": name sb-<ref>-auth-token, value "base64-" + base64url(JSON),
 * split into <name>.0, <name>.1 ... when longer than MAX_CHUNK_SIZE. Base64url needs no URI
 * escaping, so chunk lengths are plain string lengths.
 */
export function authCookies(ref, session) {
  const name = `sb-${ref}-auth-token`;
  const value = "base64-" + Buffer.from(JSON.stringify(session), "utf8").toString("base64url");
  if (value.length <= MAX_CHUNK_SIZE) return [{ name, value }];
  const chunks = [];
  for (let i = 0; i * MAX_CHUNK_SIZE < value.length; i++) chunks.push({ name: `${name}.${i}`, value: value.slice(i * MAX_CHUNK_SIZE, (i + 1) * MAX_CHUNK_SIZE) });
  return chunks;
}

export const cookieHeader = (cookies) => cookies.map(({ name, value }) => `${name}=${value}`).join("; ");

/** The session auth-js stores after a password grant (expires_at added when GoTrue omits it). */
export function storedSession(token, nowSeconds = Math.floor(Date.now() / 1000)) {
  return { ...token, expires_at: token.expires_at ?? nowSeconds + Number(token.expires_in || 3600) };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const env = process.env;
  assertLoadtestTarget(env, ["LOADTEST_SUPABASE_URL", "LOADTEST_SUPABASE_PUBLISHABLE_KEY", "LOADTEST_SUPABASE_SERVICE_ROLE_KEY"]);
  const students = Number(env.LT_STUDENTS), runners = Number(env.LT_RUNNERS), runner = Number(env.LT_RUNNER);
  const concurrency = Number(env.LT_MINT_CONCURRENCY || 8);
  const deadline = Number(env.LT_DEADLINE_MS || 0);
  if (!env.LT_OUT) throw new Error("LT_OUT is required");
  const base = env.LOADTEST_SUPABASE_URL.replace(/\/$/, "");
  const ref = projectRef(base);
  const publishable = env.LOADTEST_SUPABASE_PUBLISHABLE_KEY;
  const secret = env.LOADTEST_SUPABASE_SERVICE_ROLE_KEY;
  const mine = shard(students, runners, runner);
  const rows = new Array(mine.length);
  const counts = { ok: 0, rateLimited: 0, retries: 0, failed: 0 };
  const failures = new Map();

  async function mint(position) {
    const i = mine[position];
    for (let attempt = 1; attempt <= 12; attempt++) {
      let status = 0, retryAfter = 0, code = "network";
      try {
        const response = await fetch(`${base}/auth/v1/token?grant_type=password`, {
          method: "POST",
          headers: { apikey: publishable, "content-type": "application/json" },
          body: JSON.stringify({ email: studentEmail(i), password: studentPassword(i, secret) }),
          signal: AbortSignal.timeout(30000),
        });
        status = response.status;
        retryAfter = Number(response.headers.get("retry-after")) || 0;
        const body = await response.json().catch(() => ({}));
        if (response.ok && body.access_token && body.refresh_token) {
          const c = clubFor(i);
          rows[position] = { i, club: clubId(c), slug: clubSlug(c), cookie: cookieHeader(authCookies(ref, storedSession(body))), answers: answersFor(i) };
          counts.ok++;
          return;
        }
        code = String(body.error_code || body.code || status);
      } catch { /* network error: retry */ }
      if (status === 429) counts.rateLimited++;
      if (status && status !== 429 && status < 500) { counts.failed++; failures.set(code, (failures.get(code) || 0) + 1); return; }
      counts.retries++;
      await sleep(retryAfter ? retryAfter * 1000 : Math.min(60000, 1000 * 2 ** Math.min(attempt, 6)) + Math.random() * 1000);
      if (deadline && Date.now() > deadline) break;
    }
    counts.failed++; failures.set("retries-exhausted", (failures.get("retries-exhausted") || 0) + 1);
  }

  const started = Date.now();
  let next = 0, done = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, mine.length) }, async () => {
    while (next < mine.length) {
      await mint(next++);
      if (++done % 250 === 0) console.log(`  minted ${done}/${mine.length}`);
    }
  }));
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`Sessions: ${counts.ok}/${mine.length} minted in ${seconds}s (429 responses ${counts.rateLimited}, retries ${counts.retries}, failed ${counts.failed}).`);
  for (const [code, n] of failures) console.log(`  failure ${code}: ${n}`);
  mkdirSync(dirname(env.LT_OUT), { recursive: true, mode: 0o700 });
  // Students whose session could not be minted are left out and reported, never sent without auth.
  writeFileSync(env.LT_OUT, JSON.stringify(rows.filter(Boolean)), { mode: 0o600 });
  // Aggregate counts only (no emails, ids or tokens): merged into the run report.
  if (env.LT_COUNTS_OUT) writeFileSync(env.LT_COUNTS_OUT, JSON.stringify({ runner, planned: mine.length, minted: counts.ok, rateLimited: counts.rateLimited, failed: counts.failed, failuresByCode: Object.fromEntries(failures), seconds: Number(seconds) }));
  if (!counts.ok) process.exit(1);
  if (deadline && Date.now() > deadline) { console.error("Minting finished after the synchronized start; raise the Auth rate limits or move start_at later."); process.exit(1); }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
