// Finds the deployed build's Server Action id for submitApplication (actions/applications.ts) by
// loading a load-test club's page and scanning the client chunks it references, then proves the
// id is live with an unauthenticated call (requireAuth redirects it, so nothing is written).
// Fails loudly when the id is missing or ambiguous. Prints the id (not a secret) and writes
// action_id=<id> to $GITHUB_OUTPUT when set.
// Env: LOADTEST_BASE_URL, LOADTEST_BYPASS_SECRET; optional LT_ACTION_ID (operator override).
import { appendFileSync } from "node:fs";
import { assertLoadtestTarget } from "./guard.mjs";
import { clubId, clubSlug } from "./layout.mjs";
import { classifyActionResponse, encodeActionBody, findActionIds, routerStateHeader } from "./lib.mjs";

const env = process.env;
assertLoadtestTarget(env, ["LOADTEST_BASE_URL", "LOADTEST_BYPASS_SECRET"]);
const base = env.LOADTEST_BASE_URL.replace(/\/$/, "");
const headers = { "x-vercel-protection-bypass": env.LOADTEST_BYPASS_SECRET };
const NAME = "submitApplication";
const slug = clubSlug(1);

async function text(url) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`GET ${new URL(url).pathname} answered ${response.status}`);
  return response.text();
}

let id = (env.LT_ACTION_ID || "").trim();
if (id) {
  if (!/^[0-9a-f]{40,}$/.test(id)) throw new Error("LT_ACTION_ID is not an action id");
  console.log("Using the operator-supplied action id.");
} else {
  const html = await text(`${base}/club/${slug}`);
  const scripts = [...new Set([...html.matchAll(/["'](\/_next\/static\/[^"'?#]+\.js)/g)].map((m) => m[1]))];
  const found = new Set(findActionIds(html, NAME));
  for (const path of scripts) for (const match of findActionIds(await text(base + path), NAME)) found.add(match);
  // Fallback: chunks loaded on demand are listed only in the webpack runtime's id -> hash map.
  if (!found.size) {
    const runtime = scripts.find((path) => /\/webpack-[^/]+\.js$/.test(path));
    if (runtime) {
      const source = await text(base + runtime);
      const pairs = [...source.matchAll(/(\d+):"([0-9a-f]{8,20})"/g)].slice(0, 2000);
      for (const [, chunk, hash] of pairs) {
        const path = `/_next/static/chunks/${chunk}.${hash}.js`;
        if (scripts.includes(path)) continue;
        try { for (const match of findActionIds(await text(base + path), NAME)) found.add(match); } catch { /* not every pair is a chunk */ }
        if (found.size) break;
      }
    }
  }
  console.log(`Scanned ${scripts.length} page scripts for ${NAME}.`);
  if (found.size !== 1) {
    console.error(`::error::Expected exactly one ${NAME} action id in the deployed client chunks, found ${found.size}. Pass the action_id input to override.`);
    process.exit(1);
  }
  id = [...found][0];
}

// Liveness: an unauthenticated call must reach the action (requireAuth redirects), not 404 it.
const probe = await fetch(`${base}/club/${slug}`, {
  method: "POST", redirect: "manual", signal: AbortSignal.timeout(60000),
  headers: { ...headers, accept: "text/x-component", "next-action": id, "next-router-state-tree": routerStateHeader(slug), "content-type": "text/plain;charset=UTF-8", origin: base },
  body: encodeActionBody([{ clubId: clubId(1), answers: [] }]),
});
const verdict = classifyActionResponse({ status: probe.status, headers: Object.fromEntries(probe.headers), body: await probe.text() });
console.log(`Action id ${id}; unauthenticated probe: HTTP ${probe.status} (${verdict.cls}).`);
if (verdict.cls === "action-not-found" || !verdict.cls.startsWith("redirect:")) {
  console.error("::error::The deployment did not treat this id as the submitApplication action (expected an auth redirect).");
  process.exit(1);
}
if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `action_id=${id}\n`);
