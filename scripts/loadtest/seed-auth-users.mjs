// Creates the load-test students' Supabase Auth users (confirmed, password from the run secret)
// through the GoTrue admin API, in parallel batches, skipping users that already exist.
// The admin API (not SQL into auth.users) keeps identities, password hashing and any
// GoTrue-version details exactly as real accounts have them. Prints counts only.
// Env: LOADTEST_SUPABASE_URL, LOADTEST_SUPABASE_SERVICE_ROLE_KEY, LOADTEST_DATABASE_URL. Args: students.
import { spawnSync } from "node:child_process";
import { assertLoadtestTarget } from "./guard.mjs";
import { MAX_STUDENTS, studentEmail, studentId, studentPassword } from "./layout.mjs";

const env = process.env;
assertLoadtestTarget(env, ["LOADTEST_SUPABASE_URL", "LOADTEST_SUPABASE_SERVICE_ROLE_KEY", "LOADTEST_DATABASE_URL"]);
const students = Number(process.argv[2] || MAX_STUDENTS);
if (!Number.isInteger(students) || students < 1 || students > MAX_STUDENTS) throw new Error(`students must be 1..${MAX_STUDENTS}`);
const concurrency = Number(env.LOADTEST_ADMIN_CONCURRENCY || 16);
const key = env.LOADTEST_SUPABASE_SERVICE_ROLE_KEY;
const base = env.LOADTEST_SUPABASE_URL.replace(/\/$/, "");

// Existing load-test Auth users (ids only).
const listed = spawnSync("psql", [env.LOADTEST_DATABASE_URL, "-XAtq", "-v", "ON_ERROR_STOP=1", "-c",
  "SELECT id::text FROM auth.users WHERE email LIKE 'lt-%@virginia.edu'"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
if (listed.status !== 0) { console.error("Could not list existing Auth users (psql failed)."); process.exit(1); }
const existing = new Set(listed.stdout.split("\n").filter(Boolean));
const todo = [];
for (let i = 1; i <= students; i++) if (!existing.has(studentId(i))) todo.push(i);
console.log(`Auth users: ${students - todo.length} already present, ${todo.length} to create.`);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const counts = { created: 0, alreadyExisted: 0, failed: 0 };
const failures = new Map();
async function create(i) {
  for (let attempt = 1; attempt <= 6; attempt++) {
    let status = 0, code = "network";
    try {
      const response = await fetch(`${base}/auth/v1/admin/users`, {
        method: "POST",
        headers: { apikey: key, authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({
          id: studentId(i), email: studentEmail(i), password: studentPassword(i, key), email_confirm: true,
          user_metadata: { first_name: "Load", last_name: `Tester ${String(i).padStart(5, "0")}` },
        }),
        signal: AbortSignal.timeout(30000),
      });
      status = response.status;
      const body = await response.json().catch(() => ({}));
      code = String(body.error_code || body.code || status);
      if (response.ok) { counts.created++; return; }
      if (status === 422 && /exists|registered/i.test(code + " " + (body.msg || body.message || ""))) { counts.alreadyExisted++; return; }
    } catch { /* network error: retry */ }
    if (status && status !== 429 && status < 500) { counts.failed++; failures.set(code, (failures.get(code) || 0) + 1); return; }
    await sleep(Math.min(30000, 500 * 2 ** attempt) + Math.random() * 250);
  }
  counts.failed++; failures.set("retries-exhausted", (failures.get("retries-exhausted") || 0) + 1);
}

let next = 0, done = 0;
const started = Date.now();
await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, async () => {
  while (next < todo.length) {
    await create(todo[next++]);
    if (++done % 1000 === 0) console.log(`  ${done}/${todo.length} processed`);
  }
}));
console.log(`Auth users created ${counts.created}, already existed ${counts.alreadyExisted}, failed ${counts.failed} in ${((Date.now() - started) / 1000).toFixed(1)}s.`);
for (const [code, n] of failures) console.log(`  failure ${code}: ${n}`);
if (counts.failed) process.exit(1);
