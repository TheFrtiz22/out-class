import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { sameOriginRequest } from "@/lib/request-origin";
import { RATE_LIMITS, limitRequest } from "@/lib/rate-limit";
import { DEMO_COOKIE } from "@/lib/demo/access";
import { PLATFORM_VIEW_COOKIE } from "@/lib/platform-view-as";
import { providerAuthFailure } from "@/lib/admin-failure";
import { runTwoStep, twoStepInput } from "@/lib/two-step-core";
import { userMfaEnabled } from "@/lib/user-mfa";
import { getSessionState } from "@/utils/auth";
import { createClient } from "@/utils/supabase/server";

const noStore = { "Cache-Control": "private, no-store" };
const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers: noStore });

/** Optional two-step sign-in. Every call runs with the account's own Supabase session; the provider
 * stores factors and enforces assurance levels, and this route adds origin, flag and session gates.
 * The rules themselves are shared with the native app (lib/two-step-core.ts). */
export async function POST(request: NextRequest) {
  if (!userMfaEnabled()) return reply({ error: "Not found." }, 404);
  if (!sameOriginRequest(request)) return reply({ error: "Invalid origin." }, 403);
  const limited = limitRequest(request, RATE_LIMITS.twoStep);
  if (limited) return limited;
  const jar = await cookies();
  if (jar.has(PLATFORM_VIEW_COOKIE) || jar.get(DEMO_COOKIE)?.value === "1") return reply({ error: "Two-step sign-in is unavailable in this session." }, 403);
  let body: unknown;
  try { body = await request.json(); } catch { return reply({ error: "Invalid request." }, 400); }
  const parsed = twoStepInput.safeParse(body);
  if (!parsed.success) return reply({ error: "Invalid request." }, 400);
  let state: Awaited<ReturnType<typeof getSessionState>>;
  try { state = await getSessionState(); }
  catch (error) {
    if (providerAuthFailure(error)) return reply({ error: "Sign in again to continue." }, 401);
    console.error(JSON.stringify({ event: "two-step.failure", action: parsed.data.action, name: error instanceof Error ? error.name : "unknown" }));
    return reply({ error: "Two-step sign-in is temporarily unavailable." }, 503);
  }
  const done = await runTwoStep(parsed.data, state, await createClient(jar));
  // The website shows the provider's QR image and the key; the otpauth link is for the app.
  const { uri: _uri, ...answer } = done.body;
  return reply(answer, done.status);
}
