const {unwrapActions}=require('./helpers/action-result.cjs');
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const ts = require("typescript")
function load(file, mocks = {}) {
  const mod = { exports: {} }
  const code = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  new Function("require", "module", "exports", code)(
    (name) => (name in mocks ? mocks[name] : name.startsWith("@/") ? load(name.slice(2)+".ts", mocks) : require(name)),
    mod,
    mod.exports,
  )
  return mod.exports
}
const permissions = load("lib/permissions.ts"),
  authPolicy = load("lib/auth.ts")
const clubId = "00000000-0000-4000-8000-000000000001",
  memberId = "00000000-0000-4000-8000-000000000002",
  inviteId = "00000000-0000-4000-8000-000000000003"
test("capabilities never derive from legacy roles; owner and custom grants are contextual", () => {
  assert.equal(permissions.hasPermission({ role: "PRESIDENT" }, "decisions.manage"), false)
  assert.equal(
    permissions.hasPermission({ permissions: ["applications.review"] }, "decisions.manage"),
    false,
  )
  assert.equal(
    permissions.hasPermission({ permissions: ["decisions.manage"] }, "decisions.manage"),
    true,
  )
  assert.equal(permissions.hasPermission({ isOwner: true }, "leaders.manage"), true)
  assert.equal(permissions.hasWorkspace({ permissions: [] }), false)
})
test("server capability guard scopes membership, rejects legacy admin and demo writes", async () => {
  let membership = { role: "PRESIDENT", permissions: [], isOwner: false },
    demo = false
  const api = load("utils/auth.ts", {
    "@/utils/platform-view-as": { platformViewSession: async () => null },
    "@/lib/permissions": permissions,
    "@/lib/demo/access": { DEMO_COOKIE: "demo" },
    "@/lib/auth": authPolicy,
    "./supabase/server": {
      createClient: async () => ({
        auth: {
          getSession: async () => require('./helpers/auth-session.cjs').sessionFor('actor'),
          getUser: async () => ({
            data: { user: { id: "actor", email: "actor@virginia.edu", email_confirmed_at: "2026-01-01" } },
            error: null,
          }),
        },
      }),
    },
    "next/headers": { headers: async () => new Headers(), cookies: async () => ({ has: () => false, get: () => (demo ? { value: "1" } : undefined) }) },
    "./prisma": {
      prisma: {
        $queryRaw: async strings => strings.join('').includes('FROM auth.sessions') ? [{live:true}] : [],
        user: { findUnique: async () => null, upsert: async () => ({ id: "actor", role: "CLUB_ADMIN" }) },
        clubMember: {
          findUnique: async ({ where }) => {
            assert.deepEqual(where, { userId_clubId: { userId: "actor", clubId } })
            return membership
          },
        },
      },
    },
    "next/navigation": {
      redirect: () => {
        throw new Error("Unauthenticated")
      },
    },
  })
  await assert.rejects(api.requireClubPermission(clubId, ["decisions.manage"]), /permission/)
  membership = { isOwner: false, permissions: ["applications.review"] }
  await api.requireClubPermission(clubId, ["applications.review"])
  await assert.rejects(api.requireClubPermission(clubId, ["applicants.identify"]), /permission/)
  demo = true
  await assert.rejects(api.requireClubPermission(clubId, []), /Demo Mode/)
})
test("platform access requires independent server allowlist, database grant, and MFA", async () => {
  const saved = process.env.OUTCLASS_PLATFORM_ADMIN_IDS
  let grant = null,
    aal = "aal1"
  const guard = load("utils/platform-admin.ts", {
    "@/utils/admin-elevation": { requireAdminElevation: async () => ({}) },
    "@/utils/auth": { requireAuth: async () => ({ user: { id: "actor", role: "CLUB_ADMIN" } }) },
    "@/utils/prisma": { prisma: { platformAdmin: { findUnique: async () => grant } } },
    "@/utils/supabase/server": {
      createClient: async () => ({
        auth: {
          mfa: { getAuthenticatorAssuranceLevel: async () => ({ data: { currentLevel: aal } }) },
        },
      }),
    },
    "next/headers": { headers: async () => new Headers(), cookies: async () => ({ has: () => false }) },
  })
  try {
    delete process.env.OUTCLASS_PLATFORM_ADMIN_IDS
    await assert.rejects(guard.requirePlatformAdmin(), /denied/)
    process.env.OUTCLASS_PLATFORM_ADMIN_IDS = "actor"
    await assert.rejects(guard.requirePlatformAdmin(), /denied/)
    grant = { active: true }
    await assert.rejects(guard.requirePlatformAdmin(), /authenticator/)
    aal = "aal2"
    assert.equal((await guard.requirePlatformAdmin()).id, "actor")
    grant.active = false
    await assert.rejects(guard.requirePlatformAdmin(), /denied/)
  } finally {
    if (saved === undefined) delete process.env.OUTCLASS_PLATFORM_ADMIN_IDS
    else process.env.OUTCLASS_PLATFORM_ADMIN_IDS = saved
  }
})
function accessHarness(actor, target, invitation, options = {}) {
  let writes = 0,
    logs = 0
  const tx = {
    user: { findUnique: async () => ({ email: "target@virginia.edu", disabledAt: options.disabledInviter ? new Date() : null }) },
    $queryRaw: async () => [],
    studentProfile: { findUnique: async () => ({ graduatedAt: null }) },
    clubMember: {
      findUnique: async () => actor,
      findFirst: async () => target,
      count: async () => 1,
      update: async () => {
        writes++
      },
      upsert: async () => {
        writes++
      },
    },
    clubInvitation: {
      findMany: async () => [],
      updateMany: async ({ where, data }) => {
        assert.equal(where.acceptedAt, null)
        assert.ok(data.revokedAt instanceof Date)
      },
      findUnique: async () => invitation,
      update: async () => {
        writes++
      },
      create: async () => {
        writes++
        return { id: inviteId }
      },
    },
    auditLog: {
      create: async () => {
        logs++
      },
    },
  }
  return {
    api: unwrapActions(load("actions/club-access.ts", {
      "@/utils/verified-email-policy": { ...load('utils/verified-email-policy.ts'), requireVerifiedEmailPolicy: async () => {} },
      "@/utils/prisma": { prisma: { $transaction: async (fn) => fn(tx) } },
      "@/utils/auth": {
        requireAuth: async () => ({ user: { id: "actor", email: "actor@virginia.edu", email_confirmed_at: "2026-01-01" }, supabaseUser: { id: "actor", email: "actor@virginia.edu", email_confirmed_at: "2026-01-01", confirmation_sent_at: '2026-09-01', email_confirmed_at: options.unverified ? null : "2026-09-25", app_metadata: { email_verification_skipped: !!options.skippedVerification } } }),
      },
      "@/lib/permissions": permissions,
      "@/lib/auth": authPolicy,
    })),
    writes: () => writes,
    logs: () => logs,
  }
}
test("access editing cannot escalate or remove the last owner", async () => {
  let h = accessHarness(
    { isOwner: false, permissions: ["leaders.manage"] },
    { id: memberId, isOwner: false, permissions: [] },
  )
  await assert.rejects(
    h.api.updateClubAccess({ clubId, memberId, isOwner: false, permissions: ["decisions.manage"] }),
    /higher-authority/,
  )
  assert.equal(h.writes(), 0)
  h = accessHarness(
    { isOwner: true, permissions: [] },
    { id: memberId, isOwner: true, permissions: [] },
  )
  await assert.rejects(
    h.api.updateClubAccess({ clubId, memberId, isOwner: false, permissions: [] }),
    /last owner/,
  )
  assert.equal(h.writes(), 0)
  h = accessHarness(
    { isOwner: true, permissions: [] },
    { id: memberId, isOwner: false, permissions: [] },
  )
  await h.api.updateClubAccess({ clubId, memberId, isOwner: false, permissions: ["tasks.manage"] })
  assert.equal(h.writes(), 1)
  assert.equal(h.logs(), 1)
})
test("imports and exports: only an owner gives them out or takes them away, even from a holder", async () => {
  const presidentOnly = ["data.export", "applicants.import", "interviews.import", "decisions.import", "attendance.import", "members.import", "rsvps.import", "scores.import"]
  // A vice president the owner trusted with exports and access management still can't pass exports on.
  const vp = { isOwner: false, status: "ACTIVE", permissions: ["leaders.manage", "members.manage", "tasks.manage", ...presidentOnly] }
  for (const permission of presidentOnly) {
    const h = accessHarness(vp, { id: memberId, isOwner: false, permissions: [] })
    await assert.rejects(h.api.updateClubAccess({ clubId, memberId, isOwner: false, permissions: [permission] }), /higher-authority/, permission)
    assert.equal(h.writes(), 0, permission)
  }
  // Nor take one away from someone who holds it, even while changing something else.
  let h = accessHarness(vp, { id: memberId, isOwner: false, status: "ACTIVE", permissions: ["tasks.manage", "data.export"] })
  await assert.rejects(h.api.updateClubAccess({ clubId, memberId, isOwner: false, permissions: ["tasks.manage"] }), /higher-authority/)
  assert.equal(h.writes(), 0)
  // Ordinary permissions the VP holds still pass on as before.
  h = accessHarness(vp, { id: memberId, isOwner: false, status: "ACTIVE", permissions: [] })
  await h.api.updateClubAccess({ clubId, memberId, isOwner: false, permissions: ["tasks.manage"] })
  assert.equal(h.writes(), 1)
  // An invitation from a non-owner can't carry them either.
  h = accessHarness(vp, null)
  await assert.rejects(h.api.inviteClubManager({ clubId, email: "new@virginia.edu", permissions: ["data.export"] }), /cannot grant/)
  assert.equal(h.writes(), 0)
  // The owner can give and remove each one.
  for (const permission of presidentOnly) {
    h = accessHarness({ isOwner: true, status: "ACTIVE", permissions: [] }, { id: memberId, isOwner: false, status: "ACTIVE", permissions: [] })
    await h.api.updateClubAccess({ clubId, memberId, isOwner: false, permissions: [permission] })
    assert.equal(h.writes(), 1, permission)
  }
  h = accessHarness({ isOwner: true, status: "ACTIVE", permissions: [] }, { id: memberId, isOwner: false, status: "ACTIVE", permissions: ["data.export"] })
  await h.api.updateClubAccess({ clubId, memberId, isOwner: false, permissions: [] })
  assert.equal(h.writes(), 1)
})
test("only an owner names an Admin, including by ticking an Admin's exact permissions", async () => {
  const adminPermissions = [...load("lib/club-onboarding.ts").onboardingRolePermissions.ADMIN]
  const target = { id: memberId, isOwner: false, status: "ACTIVE", permissions: [] }
  let h = accessHarness({ isOwner: false, status: "ACTIVE", accessRole: "ADMIN", permissions: adminPermissions }, target)
  await assert.rejects(h.api.updateClubAccess({ clubId, memberId, isOwner: false, permissions: adminPermissions }), /Only an owner/)
  assert.equal(h.writes(), 0)
  h = accessHarness({ isOwner: true, status: "ACTIVE", permissions: [] }, target)
  await h.api.updateClubAccess({ clubId, memberId, isOwner: false, permissions: adminPermissions })
  assert.equal(h.writes(), 1)
})
test("no role but owner comes with imports or exports; the rule has one list", () => {
  const presidentOnly = ["data.export", "applicants.import", "interviews.import", "decisions.import", "attendance.import", "members.import", "rsvps.import", "scores.import"]
  assert.deepEqual([...permissions.OWNER_DELEGATED_PERMISSIONS], presidentOnly)
  for (const p of presidentOnly) assert.ok(permissions.clubPermissions.includes(p), p)
  const onboarding = load("lib/club-onboarding.ts", { "@/lib/permissions": permissions })
  for (const [role, granted] of Object.entries(onboarding.onboardingRolePermissions))
    for (const p of presidentOnly) assert.equal(granted.includes(p), role === "OWNER", `${role} ${p}`)
  for (const [name, granted] of Object.entries(permissions.permissionTemplates))
    for (const p of presidentOnly) assert.equal(granted.includes(p), false, `template ${name} ${p}`)
  // Admins keep every other permission.
  assert.deepEqual(onboarding.onboardingRolePermissions.ADMIN, permissions.clubPermissions.filter(p => !presidentOnly.includes(p)))
  // canDelegatePermission: owners only for the list, holders otherwise; a graduate kept as owner hands over only.
  const owner = { isOwner: true, status: "ACTIVE", permissions: [] }
  const holder = { isOwner: false, status: "ACTIVE", permissions: ["data.export", "tasks.manage"] }
  assert.equal(permissions.canDelegatePermission(owner, "data.export"), true)
  assert.equal(permissions.canDelegatePermission(holder, "data.export"), false)
  assert.equal(permissions.canDelegatePermission(holder, "tasks.manage"), true)
  assert.equal(permissions.canDelegatePermission({ ...owner, handOverOnly: true }, "data.export"), false)
  assert.equal(permissions.canDelegatePermission({ ...owner, alumniSince: "2026-05-01" }, "data.export"), false)
  assert.equal(permissions.canDelegatePermission({ ...owner, status: "REMOVED" }, "data.export"), false)
  assert.equal(permissions.canDelegatePermission(null, "data.export"), false)
  // Only an owner names or changes an Admin, as when Admin meant every permission.
  const authz = load("lib/organization-authorization.ts", { "@/lib/permissions": permissions, "@/lib/club-onboarding": onboarding })
  const nonOwnerAdmin = { isOwner: false, status: "ACTIVE", permissions: onboarding.onboardingRolePermissions.ADMIN }
  assert.equal(onboarding.canGrantOnboardingRole(nonOwnerAdmin, "ADMIN"), false)
  assert.equal(onboarding.canGrantOnboardingRole(owner, "ADMIN"), true)
  assert.equal(onboarding.canGrantOnboardingRole(nonOwnerAdmin, "RECRUITING_ADMIN"), true, "lesser roles unchanged")
  assert.equal(authz.canControlOrganizationAccess(nonOwnerAdmin, { accessRole: "ADMIN", isOwner: false, permissions: [] }), false)
  assert.equal(authz.canControlOrganizationAccess(owner, { accessRole: "ADMIN", isOwner: false, permissions: [] }), true)
  assert.equal(authz.canChangeOrganizationRole(nonOwnerAdmin, { accessRole: "MEMBER", isOwner: false, status: "ACTIVE", permissions: [] }, "ADMIN"), false)
  // An Admin with member management can still remove themselves, not another Admin.
  const meAdmin = { ...nonOwnerAdmin, id: "m1", accessRole: "ADMIN" }
  assert.equal(authz.canRemoveOrganizationMember(meAdmin, meAdmin), true)
  assert.equal(authz.canRemoveOrganizationMember(meAdmin, { ...meAdmin, id: "m2" }), false)
  assert.equal(authz.canRemoveOrganizationMember({ ...owner, id: "o" }, { ...meAdmin, id: "m2" }), true)
  // Accepting an invitation re-checks the inviter with the same rule.
  assert.match(fs.readFileSync("utils/club-onboarding.ts", "utf8"), /invitation\.permissions\.some\(p => !canDelegatePermission\(inviter, p\)\)/)
  // A holder can still use what the owner gave them.
  assert.equal(permissions.hasPermission(holder, "data.export"), true)
  // The decision-sheet and sign-in-sheet uploads authorize with the shared lists.
  assert.match(fs.readFileSync("actions/decision-sheet.ts", "utf8"), /const decideCaps = DECISION_SHEET_IMPORT_PERMISSIONS;/)
  assert.match(fs.readFileSync("actions/attendance-sheet.ts", "utf8"), /const caps = ATTENDANCE_SHEET_IMPORT_PERMISSIONS;/)
  assert.deepEqual([...permissions.DECISION_SHEET_IMPORT_PERMISSIONS], ["decisions.import", "decisions.manage", "applicants.identify"])
  assert.deepEqual([...permissions.ATTENDANCE_SHEET_IMPORT_PERMISSIONS], ["attendance.import", "meetings.attendance"])
  assert.deepEqual([...permissions.ROSTER_IMPORT_PERMISSIONS], ["members.import", "members.manage"])
})
test("invitations bind acceptance to verified email, expiry, and current inviter authority", async () => {
  const base = {
    id: inviteId,
    status: "PENDING", requestedRole: "MEMBER",
    clubId,
    email: "actor@virginia.edu",
    invitedBy: "owner",
    expiresAt: new Date(Date.now() + 100000),
    permissions: ["decisions.manage"],
  }
  for (const invitation of [
    { ...base, email: "someone@virginia.edu" },
    { ...base, expiresAt: new Date(0) },
    { ...base, revokedAt: new Date() },
    { ...base, acceptedAt: new Date() },
  ]) {
    const h = accessHarness({ isOwner: true }, null, invitation)
    await assert.rejects(h.api.acceptClubInvitation(inviteId), /unavailable|expired/)
    assert.equal(h.writes(), 0)
  }
  const revoked = accessHarness({ permissions: [] }, null, base)
  await assert.rejects(revoked.api.acceptClubInvitation(inviteId), /no longer/)
  assert.equal(revoked.writes(), 0)
  const valid = accessHarness({ isOwner: true, permissions: [] }, null, base)
  await valid.api.acceptClubInvitation(inviteId)
  assert.equal(valid.writes(), 2)
  assert.equal(valid.logs(), 1)
})
test("every platform action checks its guard before reading or mutating data", async () => {
  const api = load("actions/platform-admin.ts", {
    "@/utils/platform-admin": {
      requirePlatformAdmin: async () => {
        throw new Error("Denied")
      },
    },
    "@/utils/prisma": {
      prisma: new Proxy(
        {},
        {
          get() {
            throw new Error("Database accessed before authorization")
          },
        },
      ),
    },
    "@/lib/permissions": permissions,
    "@/lib/demo/validate": { readDemoTemplate: () => {} },
  })
  await assert.rejects(api.readPlatformResource("users"), /Denied/)
  await assert.rejects(api.changePlatformResource({}, "legitimate reason"), /Denied/)
  await assert.rejects(api.inspectPlatformUser("user", "legitimate reason"), /Denied/)
})

 test("suspended inviters and unverified recipient emails cannot grant access", async () => {
  const invite={id:inviteId,status:"PENDING",requestedRole:"MEMBER",clubId,email:"actor@virginia.edu",invitedBy:"owner",expiresAt:new Date(Date.now()+100000),permissions:["tasks.manage"]}
  for(const options of [{disabledInviter:true},{unverified:true},{skippedVerification:true}]) {
    const h=accessHarness({isOwner:true,permissions:[]},null,invite,options)
    await assert.rejects(h.api.acceptClubInvitation(inviteId), /no longer|Verify/)
    assert.equal(h.writes(),0)
  }
 })

 test("ownership cannot be transferred to a suspended account", async () => {
   const h=accessHarness({isOwner:true,permissions:[]},{id:memberId,userId:"target",isOwner:false,permissions:[]},null,{disabledInviter:true})
   await assert.rejects(h.api.updateClubAccess({clubId,memberId,isOwner:true,permissions:[]}),/active account/)
   assert.equal(h.writes(),0)
 })
