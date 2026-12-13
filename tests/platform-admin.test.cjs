const { test } = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  ts = require("typescript"),
  { NextRequest } = require("next/server");
function load(file, mocks = {}) {
  const mod = { exports: {} };
  new Function(
    "require",
    "module",
    "exports",
    ts.transpileModule(fs.readFileSync(file, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText,
  )(
    (n) =>
      n in mocks
        ? mocks[n]
        : n === "./supabase/server" && mocks["@/utils/supabase/server"] ? mocks["@/utils/supabase/server"]
        : n === "./prisma" && mocks["@/utils/prisma"] ? mocks["@/utils/prisma"]
        : n.startsWith("@/")
          ? load(n.slice(2) + ".ts", mocks)
          : require(n),
    mod,
    mod.exports,
  );
  return mod.exports;
}
const actor = "00000000-0000-4000-8000-000000000001",
  target = "00000000-0000-4000-8000-000000000002",
  clubId = "00000000-0000-4000-8000-000000000003",
  cookie = "outclass-platform-view";
function sessionHarness() {
  let rows = [],
    logs = [],
    token,
    allowed = true,
    identity = actor,
    targetAdmin = false,
    member = true;
  const tx = {
    $queryRaw: async () => [],
    user: { findUnique: async () => ({ id: target, disabledAt: null }) },
    platformAdmin: {
      findUnique: async () => (targetAdmin ? { active: true } : null),
    },
    clubMember: { findUnique: async () => (member ? { id: "member" } : null) },
    platformViewSession: {
      findMany: async () => rows.filter((r) => !r.endedAt),
      findUnique: async ({ where }) =>
        rows.find(
          (r) => r.tokenHash === where.tokenHash || r.id === where.id,
        ) || null,
      create: async ({ data }) => {
        const r = { id: "session-" + rows.length, ...data, endedAt: null };
        rows.push(r);
        return r;
      },
      update: async ({ where, data }) =>
        Object.assign(
          rows.find((r) => r.id === where.id),
          data,
        ),
      updateMany: async ({ where, data }) => {
        const r = rows.find((r) => r.id === where.id && !r.endedAt);
        if (!r) return { count: 0 };
        Object.assign(r, data);
        return { count: 1 };
      },
    },
    auditLog: { create: async ({ data }) => logs.push(data) },
  };
  const prisma = { ...tx, $transaction: async (fn) => fn(tx) },
    jar = {
      get: () => (token ? { value: token } : undefined),
      has: () => !!token,
    };
  const admin = {
    requirePlatformAdmin: async (options = {}) => {
      if (!allowed || (token && !options.allowViewAs)) throw Error("Denied");
      return { id: identity };
    },
  };
  const mocks = {
    "@/utils/prisma": { prisma },
    "@/utils/platform-admin": admin,
    "next/headers": { cookies: async () => jar },
    "@/utils/supabase/server": {
      createClient: async () => ({
        auth: {
          getUser: async () => ({
            data: { user: { id: identity } },
            error: null,
          }),
        },
      }),
    },
  };
  const helper = load("utils/platform-view-as.ts", mocks);
  mocks["@/utils/platform-view-as"] = helper;
  return {
    api: load("app/api/platform/view-as/route.ts", mocks),
    helper,
    mocks,
    rows: () => rows,
    logs: () => logs,
    setToken: (t) => (token = t),
    revoke: () => (allowed = false),
    otherActor: () => (identity = target),
    targetAdmin: () => (targetAdmin = true),
    noMember: () => (member = false),
  };
}
const req = (body, origin = "https://outclass.test") =>
  new NextRequest("https://outclass.test/api/platform/view-as", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const start = {
  action: "start",
  userId: target,
  clubId,
  reason: "Investigating reported missing tasks.",
  confirmation: "LOG IN AS",
};
test("view-as validates MFA guard, origin, explicit confirmation, target and membership before starting", async () => {
  for (const prepare of [
    (h) => h.revoke(),
    (h) => h.targetAdmin(),
    (h) => h.noMember(),
  ]) {
    const h = sessionHarness();
    prepare(h);
    assert.equal((await h.api.POST(req(start))).status, 403);
    assert.equal(h.rows().length, 0);
  }
  const h = sessionHarness();
  assert.equal((await h.api.POST(req(start, "https://evil.test"))).status, 403);
  assert.equal(
    (await h.api.POST(req({ ...start, confirmation: "" }))).status,
    403,
  );
  assert.equal(
    (await h.api.POST(req({ ...start, userId: actor }))).status,
    403,
  );
  assert.equal(h.rows().length, 0);
});
test("view-as stores only hashed tokens, binds original actor, preserves auth cookies, and audits explicit end", async () => {
  const h = sessionHarness(),
    response = await h.api.POST(req(start));
  assert.equal(response.status, 200);
  assert.equal(response.cookies.getAll().length, 1);
  const token = response.cookies.get(cookie).value;
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.notEqual(h.rows()[0].tokenHash, token);
  assert.equal(h.rows()[0].actorId, actor);
  assert.equal(h.logs()[0].action, "platform.view-as.start");
  h.setToken(token);
  assert.equal((await h.helper.platformViewSession()).targetUserId, target);
  h.otherActor();
  assert.equal(await h.helper.platformViewSession(), null);
  assert.equal((await h.api.POST(req({ action: "end" }))).status, 200);
  assert.equal(
    h.rows()[0].endedAt,
    null,
    "foreign actor cannot end another session record",
  );
  const owner = sessionHarness(),
    issued = await owner.api.POST(req(start));
  owner.setToken(issued.cookies.get(cookie).value);
  const ended = await owner.api.POST(req({ action: "end" }));
  assert.equal(ended.cookies.get(cookie).value, "");
  assert.ok(owner.rows()[0].endedAt);
  assert.equal(owner.logs().at(-1).action, "platform.view-as.end");
  assert.equal(ended.cookies.getAll().length, 1);
});
test("expiry, revoked grants, newly privileged targets and replaced sessions fail closed", async () => {
  const h = sessionHarness(),
    issued = await h.api.POST(req(start));
  h.setToken(issued.cookies.get(cookie).value);
  h.rows()[0].expiresAt = new Date(0);
  assert.equal(await h.helper.platformViewSession(), null);
  assert.equal(h.logs().at(-1).reason, "Session expired");
  const revoked = sessionHarness(),
    token = (await revoked.api.POST(req(start))).cookies.get(cookie).value;
  revoked.setToken(token);
  revoked.revoke();
  await assert.rejects(revoked.helper.platformViewSession(), /Denied/);
  const targetGrant = sessionHarness(),
    t = (await targetGrant.api.POST(req(start))).cookies.get(cookie).value;
  targetGrant.setToken(t);
  targetGrant.targetAdmin();
  assert.equal(await targetGrant.helper.platformViewSession(), null);
  const replaced = sessionHarness();
  await replaced.api.POST(req(start));
  await replaced.api.POST(req(start));
  assert.ok(replaced.rows()[0].endedAt);
  assert.equal(
    replaced.logs().filter((l) => l.action === "platform.view-as.end").length,
    1,
  );
});
test("middleware allows effective application access but denies provider identity changes", async () => {
  let live = 0;
  const { middleware } = load("middleware.ts", {
    "@/utils/supabase/middleware": { createClient: async () => { live++; return new Response("normal"); } },
  });
  const headers = { cookie: `${cookie}=token` };
  for (const path of ["/api/users/me", "/club/x/workspace", "/api/platform/view-as"]) {
    assert.equal((await middleware(new NextRequest(`https://outclass.test${path}`, { headers }))).status, 200);
  }
  for (const path of ["/auth/callback", "/api/auth/password-recovery", "/api/demo", "/platform/login", "/login", "/signup", "/forgot-password", "/reset-password"]) {
    assert.equal((await middleware(new NextRequest(`https://outclass.test${path}`, { headers }))).status, 403);
  }
  assert.equal(live, 2);
});
test("blocked mutation attempts produce attributed audit events and never execute a target mutation", async () => {
  const h = sessionHarness(),
    token = (await h.api.POST(req(start))).cookies.get(cookie).value;
  h.setToken(token);
  const endpoint = load("app/api/platform/view-as/blocked/route.ts", h.mocks);
  const response = await endpoint.POST(
    new NextRequest("https://outclass.test/api/platform/view-as/blocked", {
      method: "POST",
      headers: { "x-outclass-blocked-path": "/club/task" },
    }),
  );
  assert.equal(response.status, 403);
  assert.equal(h.logs().at(-1).action, "platform.view-as.write-blocked");
  assert.equal(h.logs().at(-1).actorId, actor);
  assert.equal(h.logs().at(-1).targetId, target);
});
test("search filters remain server-side and exclude password hashes and view-session tokens", async () => {
  let query,
    logs = [];
  const capture = async (q) => {
    query = q;
    return [];
  };
  const api = load("actions/platform-admin.ts", {
    "@/utils/platform-admin": {
      requirePlatformAdmin: async () => ({ id: actor }),
    },
    "@/utils/prisma": {
      prisma: {
        auditLog: { create: async (d) => logs.push(d), findMany: capture },
        user: { findMany: capture },
        platformViewSession: { findMany: capture },
        clubMember: { findMany: capture },
      },
    },
    "@/lib/demo/validate": { readDemoTemplate: () => {} },
  });
  await api.readPlatformResource("users", 2, {
    query: "student",
    status: "SUSPENDED",
  });
  assert.equal(query.skip, 200);
  assert.equal(query.select.passwordHash, undefined);
  assert.deepEqual(query.where.disabledAt, { not: null });
  assert.equal(query.where.OR[1].email.contains, "student");
  await api.readPlatformResource("view-sessions", 0, { status: "ACTIVE" });
  assert.equal(query.select.tokenHash, undefined);
  assert.equal(query.where.endedAt, null);
  assert.ok(query.where.expiresAt.gt instanceof Date);
  await api.readPlatformResource("audit", 0, {
    clubId,
    userId: actor,
    action: "view-as",
    from: "2026-09-01T00:00:00Z",
    to: "2026-09-25T23:59:59Z",
  });
  assert.equal(query.where.actorId, actor);
  assert.equal(query.where.clubId, clubId);
  assert.equal(query.where.action.contains, "view-as");
  assert.ok(query.where.createdAt.gte instanceof Date);
  await assert.rejects(
    api.readPlatformResource("users", 0, { status: "ACCEPTED" }),
    /valid status/,
  );
  await assert.rejects(
    api.readPlatformResource("audit", 0, {
      from: "2026-09-25T00:00:00Z",
      to: "2026-09-01T00:00:00Z",
    }),
  );
  assert.equal(logs.length, 3);
});

test("admin suspension protects self, privileged administrators, and the last active club owner", async () => {
  let writes = 0,
    privileged = false,
    owned = [],
    others = 0;
  const tx = {
    $queryRaw: async () => [],
    platformAdmin: {
      findUnique: async () => (privileged ? { active: true } : null),
    },
    clubMember: { findMany: async () => owned, count: async () => others },
    user: {
      update: async () => {
        writes++;
      },
    },
    auditLog: { create: async () => {} },
  };
  const api = load("actions/platform-admin.ts", {
    "@/utils/platform-admin": {
      requirePlatformAdmin: async () => ({ id: actor }),
    },
    "@/utils/prisma": { prisma: { $transaction: (fn) => fn(tx) } },
    "@/lib/demo/validate": { readDemoTemplate: () => {} },
  });
  await assert.rejects(
    api.changePlatformResource(
      { kind: "user", id: actor, disabled: true },
      "Valid support reason.",
    ),
    /own administrator/,
  );
  privileged = true;
  await assert.rejects(
    api.changePlatformResource(
      { kind: "user", id: target, disabled: true },
      "Valid support reason.",
    ),
    /protected grant/,
  );
  privileged = false;
  owned = [{ clubId }];
  await assert.rejects(
    api.changePlatformResource(
      { kind: "user", id: target, disabled: true },
      "Valid support reason.",
    ),
    /another active club owner/,
  );
  assert.equal(writes, 0);
  others = 1;
  await api.changePlatformResource(
    { kind: "user", id: target, disabled: true },
    "Valid support reason.",
  );
  assert.equal(writes, 1);
});
test("invalid support context and platform mutations fail closed even if middleware is bypassed", async () => {
  const jar = { has: () => true, get: () => undefined };
  const auth = load("utils/auth.ts", {
    "next/headers": { cookies: async () => jar },
    "@/utils/supabase/server": {
      createClient: async () => {
        throw Error("Must not reach Supabase");
      },
    },
    "@/utils/platform-view-as": { platformViewSession: async () => null },
    "@/utils/prisma": { prisma: {} },
    "next/navigation": {
      redirect: () => {
        throw Error("redirect");
      },
    },
  });
  await assert.rejects(auth.requireAuth(), /[Ee]xit impersonation/g);
  const previous = process.env.OUTCLASS_PLATFORM_ADMIN_IDS;
  process.env.OUTCLASS_PLATFORM_ADMIN_IDS = actor;
  try {
    const guard = load("utils/platform-admin.ts", {
    "@/utils/admin-elevation": { requireAdminElevation: async () => ({}) },
      "@/utils/auth": { requireAuth: async () => ({ user: { id: actor } }) },
      "@/utils/prisma": {
        prisma: {
          platformAdmin: { findUnique: async () => ({ active: true }) },
        },
      },
      "next/headers": { cookies: async () => jar },
      "@/utils/supabase/server": {
        createClient: async () => ({
          auth: {
            mfa: {
              getAuthenticatorAssuranceLevel: async () => ({
                data: { currentLevel: "aal2" },
              }),
            },
          },
        }),
      },
    });
    await assert.rejects(guard.requirePlatformAdmin(), /Exit impersonation/);
    assert.equal(
      (await guard.requirePlatformAdmin({ allowViewAs: true })).id,
      actor,
    );
  } finally {
    if (previous === undefined) delete process.env.OUTCLASS_PLATFORM_ADMIN_IDS;
    else process.env.OUTCLASS_PLATFORM_ADMIN_IDS = previous;
  }
});
test("normal account API queries the authenticated identity without obsolete omit fields", async () => {
  const api = load("app/api/users/me/route.ts", {
    "@/utils/auth": { requireAuth: async () => ({ user: { id: actor }, impersonation: null }) },
    "next/headers": { cookies: async () => ({get:()=>undefined,has:()=>false}) },
    "@/utils/supabase/server": {
      createClient: async () => ({
        auth: {
          getUser: async () => ({
            data: { user: { id: actor, email: "admin@virginia.edu" } },
          }),
        },
      }),
    },
    "@/utils/prisma": {
      prisma: {
        user: {
          findUnique: async (query) => {
            assert.equal(query.omit, undefined);
            assert.deepEqual(query.where, { id: actor });
            assert.deepEqual(query.include.applications.omit, { anonymousReviewText: true });
            return {
              id: actor,
              email: "admin@virginia.edu",
              memberships: [],
              applications: [],
              studentProfile: null,
            };
          },
        },
      },
    },
  });
  const response = await api.GET();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).passwordHash, undefined);
});

test("context synchronization reports only a marker and session ID, never tokens or target data", async () => {
  const h = sessionHarness();
  assert.deepEqual(await (await h.api.GET()).json(), { marker: false, sessionId: null });
  const issued = await h.api.POST(req(start));
  h.setToken(issued.cookies.get(cookie).value);
  const response = await h.api.GET();
  assert.deepEqual(await response.json(), { marker: true, sessionId: h.rows()[0].id });
  assert.match(response.headers.get('cache-control'), /no-store/);
  h.revoke();
  assert.deepEqual(await (await h.api.GET()).json(), { marker: true, sessionId: null });
});

// The (workspace)/platform layout checks platform administration on the server before rendering the
// admin shell. It runs the real requireAuth and requirePlatformAdmin with mocked providers.
function platformLayoutHarness({ user = null, adminIds = actor, grant = true, aal = "aal2", viewCookie = false, grantError = false } = {}) {
  const React = require("react"), path = require("node:path"), cache = {};
  const elevationToken = "a".repeat(64);
  const jar = {
    has: (name) => (name === cookie ? viewCookie : name === "outclass-admin-elevation"),
    get: (name) => (name === cookie ? (viewCookie ? { value: "b".repeat(64) } : undefined) : name === "outclass-admin-elevation" ? { value: elevationToken } : undefined),
  };
  const session = user ? { access_token: "token" } : null;
  const prisma = {
    $queryRaw: async () => [{ live: true, id: "session" }],
    user: { findUnique: async () => (user ? { id: user, email: "admin@virginia.edu", disabledAt: null } : null) },
    platformAdmin: { findUnique: async () => { if (grantError) throw Error("private database details"); return grant ? { active: true } : null; } },
    adminElevation: { findUnique: async () => ({ actorId: user }) },
  };
  const mocks = {
    "next/headers": { cookies: async () => jar },
    "next/navigation": { unstable_rethrow: require("next/dist/client/components/unstable-rethrow.server").unstable_rethrow, redirect: (url) => { throw Object.assign(Error("NEXT_REDIRECT"), { url }); } },
    "@/utils/prisma": { prisma },
    "./prisma": { prisma },
    "@/lib/auth-session": { sessionIdFromVerifiedToken: () => "session" },
    "@/lib/admin-elevation": { ADMIN_ELEVATION_COOKIE: "outclass-admin-elevation", validAdminElevation: (row, id) => !!row && row.actorId === id, freshAdminVerification: () => true },
    "@/utils/supabase/server": { createClient: async () => ({ auth: {
      getSession: async () => ({ data: { session }, error: null }),
      getUser: async () => ({ data: { user: user ? { id: user, email: "admin@virginia.edu", email_confirmed_at: "2026-10-01" } : null }, error: null }),
      getClaims: async () => ({ data: { claims: { session_id: "session" } }, error: null }),
      mfa: { getAuthenticatorAssuranceLevel: async () => ({ data: { currentLevel: aal }, error: null }) },
    } }) },
    "@/components/admin/admin-shell": { AdminShell: ({ children }) => React.createElement("admin-shell", null, children) },
    "@/components/ui/page-header": { PageHeader: ({ title }) => React.createElement("h1", null, title) },
  };
  mocks["./supabase/server"] = mocks["@/utils/supabase/server"];
  function load(file) {
    if (cache[file]) return cache[file].exports;
    const mod = { exports: {} }; cache[file] = mod;
    new Function("require", "module", "exports", "console", ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText)(
      (n) => {
        if (n in mocks) return mocks[n];
        if (n.startsWith("@/") || n.startsWith("./")) {
          const base = n.startsWith("@/") ? path.resolve(n.slice(2)) : path.resolve(path.dirname(file), n);
          const found = [".ts", ".tsx"].map((e) => base + e).find((f) => fs.existsSync(f));
          if (found) return load(found);
        }
        return require(n);
      }, mod, mod.exports, { error: () => {}, log: () => {}, warn: () => {} });
    return mod.exports;
  }
  const previous = process.env.OUTCLASS_PLATFORM_ADMIN_IDS;
  const Layout = load(path.resolve("app/(workspace)/platform/layout.tsx")).default;
  const render = async () => {
    process.env.OUTCLASS_PLATFORM_ADMIN_IDS = adminIds;
    try { return require("react-dom/server").renderToStaticMarkup(await Layout({ children: React.createElement("p", null, "protected admin content") })); }
    finally { if (previous === undefined) delete process.env.OUTCLASS_PLATFORM_ADMIN_IDS; else process.env.OUTCLASS_PLATFORM_ADMIN_IDS = previous; }
  };
  return { render };
}

test("platform layout renders the admin shell only after the server-side admin check", async () => {
  const html = await platformLayoutHarness({ user: actor }).render();
  assert.match(html, /<admin-shell><p>protected admin content<\/p><\/admin-shell>/);
});

test("platform layout redirects anonymous visitors and signed-in non-admins to /platform/login without rendering children", async () => {
  for (const options of [{}, { user: target }, { user: actor, grant: false }, { user: actor, aal: "aal1" }]) {
    await assert.rejects(platformLayoutHarness(options).render(), (e) => e.url === "/platform/login", JSON.stringify(options));
  }
});

test("platform layout explains a failed support session instead of redirecting to the blocked login route", async () => {
  const html = await platformLayoutHarness({ user: target, viewCookie: true }).render();
  assert.match(html, /This support session is unavailable/);
  assert.doesNotMatch(html, /protected admin content/);
});

test("/platform/login sits outside the guarded platform layout and stays reachable for step-up", () => {
  assert.ok(fs.existsSync("app/(focus)/platform/login/page.tsx"));
  assert.equal(fs.existsSync("app/(workspace)/platform/login"), false);
  for (const layout of ["app/(focus)/layout.tsx", "app/layout.tsx", "app/(focus)/platform/layout.tsx", "app/(focus)/platform/login/layout.tsx"]) {
    if (fs.existsSync(layout)) assert.doesNotMatch(fs.readFileSync(layout, "utf8"), /requirePlatformAdmin|platform-admin/, layout);
  }
  assert.match(fs.readFileSync("app/(workspace)/platform/layout.tsx", "utf8"), /requirePlatformAdmin\(\{ allowViewAs: true \}\)/);
});

test("platform layout shows recovery, not admin content or a login redirect, when the check fails operationally", async () => {
  const html = await platformLayoutHarness({ user: actor, grantError: true }).render();
  assert.match(html, /Admin temporarily unavailable/); assert.match(html, /ADMIN_ACCESS_CHECK_FAILED:/);
  assert.doesNotMatch(html, /protected admin content|private database details/);
});

test("platform error boundary keeps failures inside the admin shell with retry and an overview link, and reports them", () => {
  const React = require("react"), path = require("node:path"), reported = [];
  const file = path.resolve("app/(workspace)/platform/error.tsx");
  const mod = { exports: {} };
  new Function("require", "module", "exports", ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText)(
    (n) => n === "@/lib/report-client-error" ? { reportClientError: (e) => reported.push(e) }
      : n === "@/components/ui/page-header" ? { PageHeader: ({ title }) => React.createElement("h1", null, title) }
      : n === "@/components/ui/button" ? { Button: ({ children, asChild, onClick, ...props }) => asChild ? children : React.createElement("button", { ...props, "data-reset": String(!!onClick) }, children) }
      : require(n), mod, mod.exports);
  const html = require("react-dom/server").renderToStaticMarkup(React.createElement(mod.exports.default, { error: Object.assign(Error("private stack details"), { digest: "d" }), reset: () => {} }));
  assert.match(html, /role="alert"/); assert.match(html, /data-reset="true"[^>]*>Try again/); assert.match(html, /href="\/platform"/);
  assert.doesNotMatch(html, /private stack details|\/platform\/login/);
  assert.match(fs.readFileSync(file, "utf8"), /useEffect\(\(\) => reportClientError\(error\), \[error\]\)/);
  // A platform/loading.tsx would turn /platform/view-as's redirect into a second document; loaders stay per page.
  assert.equal(fs.existsSync("app/(workspace)/platform/loading.tsx"), false);
  assert.equal(fs.existsSync("app/(workspace)/platform/global-error.tsx"), false);
});

test("a platform edit of a published campus event's student-visible fields returns it for approval", async () => {
  const meetingId = "00000000-0000-4000-8000-0000000000e1";
  const date = new Date("2030-01-01T15:00:00Z");
  const run = async (change) => {
    const meeting = { id: meetingId, clubId, title: "Info", description: "", date, endDate: null, location: "Hall", audience: "RECRUITMENT", isPublic: true };
    const publication = { eventId: meetingId, status: "PUBLISHED", approvedRevision: 1, publishedAt: new Date() };
    const tx = {
      $queryRaw: async () => [],
      meeting: { findFirst: async ({ where }) => (where.id === meetingId && where.clubId === clubId ? { ...meeting } : null), update: async ({ data }) => { const { revision, ...rest } = data; return Object.assign(meeting, rest); } },
      meetingCheckInToken: { deleteMany: async () => ({}) },
      eventPublication: { updateMany: async ({ where, data }) => { if (where.eventId !== meetingId || publication.status !== where.status) return { count: 0 }; Object.assign(publication, data); return { count: 1 }; } },
      auditLog: { create: async () => {} },
    };
    const api = load("actions/platform-admin.ts", {
      "@/utils/platform-admin": { requirePlatformAdmin: async () => ({ id: actor }) },
      "@/utils/prisma": { prisma: { $transaction: (fn) => fn(tx) } },
      "@/lib/demo/validate": { readDemoTemplate: () => {} },
      "@/lib/public-club-cache": { revalidatePublicClub() {} },
      "next/cache": { revalidatePath() {}, revalidateTag() {} },
    });
    await api.changePlatformResource({ kind: "meeting", id: meetingId, clubId, title: "Info", date: date.toISOString(), location: "Hall", isPublic: true, ...change }, "Valid support reason.");
    return publication;
  };
  assert.deepEqual(await run({ title: "Renamed" }).then((p) => [p.status, p.approvedRevision, p.publishedAt]), ["DRAFT", null, null]);
  assert.equal((await run({ location: "Rice Hall" })).status, "DRAFT");
  // Same visible values (only the revision moves): the approved event stays published.
  assert.equal((await run({})).status, "PUBLISHED");
});
