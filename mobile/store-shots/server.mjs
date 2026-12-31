/**
 * A stand-in for the OutClass API and sign-in, for store screenshots only (README.md here). It listens on this
 * computer, holds nothing but content.ts, talks to no database and accepts any email and password.
 */
import { createServer } from "node:http";
import { answers, ids } from "./content.ts";

// Blocks behave as the real server does, for the block check only (block-check.yaml).
const blocked = new Set();
const directory = answers["explore.directory"];
answers["explore.directory"] = () => ({ ...directory, clubs: directory.clubs.filter(club => !blocked.has(club.id)) });
answers["clubs.blocked"] = () => directory.clubs.filter(club => blocked.has(club.id)).map(({ id, name, color, logoUrl }) => ({ clubId: id, name, color, logoUrl }));
answers["clubs.block"] = input => { if (input.blocked) blocked.add(input.clubId); else blocked.delete(input.clubId); return { ok: true, blocked: input.blocked }; };
answers["reports.content"] = { ok: true, message: "Thanks. Our team will review this." };

const PORT = Number(process.env.PORT ?? 4010);
const base64url = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const session = () => {
  const expires_at = Math.floor(Date.now() / 1000) + 86_400;
  const user = { id: ids.user, aud: "authenticated", role: "authenticated", email: "avery@example.edu", app_metadata: { provider: "email", providers: ["email"] }, user_metadata: {}, created_at: "2026-09-01T00:00:00Z" };
  // Unsigned on purpose: a real OutClass server refuses it.
  const access_token = `${base64url({ alg: "none", typ: "JWT" })}.${base64url({ sub: ids.user, exp: expires_at, aal: "aal1", session_id: ids.user })}.screenshots`;
  return { access_token, token_type: "bearer", expires_in: 86_400, expires_at, refresh_token: "screenshots", user };
};

createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  const send = (status, body) => { response.writeHead(status, { "Content-Type": "application/json" }); response.end(JSON.stringify(body)); };
  let raw = "";
  for await (const chunk of request) raw += chunk;
  if (url.pathname === "/auth/v1/token") return send(200, session());
  if (url.pathname === "/auth/v1/user") return send(200, session().user);
  if (url.pathname === "/auth/v1/logout") return send(204, null);
  const operation = url.pathname.match(/^\/api\/mobile\/v1\/([\w.]+)$/)?.[1];
  if (!operation || !(operation in answers)) {
    console.log(`no answer: ${request.method} ${url.pathname}`);
    return send(404, { error: { code: "NOT_FOUND", message: "Not in the screenshot data." } });
  }
  let input;
  try { input = JSON.parse(request.method === "GET" ? url.searchParams.get("input") ?? "null" : raw || "null"); } catch { input = null; }
  const answer = answers[operation];
  send(200, { data: (typeof answer === "function" ? answer(input ?? undefined) : answer) ?? null });
}).listen(PORT, "127.0.0.1", () => console.log(`Screenshot server on http://localhost:${PORT}`));
