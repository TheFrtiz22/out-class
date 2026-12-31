const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const ts = require("typescript")
const { z } = require("zod")
const { NextRequest } = require("next/server")

const root = path.join(__dirname, "..")
function load(file, mocks = {}) {
  const mod = { exports: {} }
  const code = ts.transpileModule(fs.readFileSync(path.join(root, file), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  new Function("require", "module", "exports", code)(
    n => n in mocks ? mocks[n] : n.startsWith("@/lib/") ? load(n.slice(2) + ".ts", mocks) : require(n),
    mod, mod.exports,
  )
  return mod.exports
}

process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co"
process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "public-test-key"
process.env.SUPABASE_SECRET_KEY = "server-test-key"

const EMAIL = "student@virginia.edu"
const schemas = load("lib/onboarding-schemas.ts", { "@/lib/student-profile": { gpaSchema: z.number(), linkedinUrlSchema: z.string() } })

// In-memory stand-in for Supabase Auth: one account, its stored password, confirmation, metadata and sessions.
// `skewMs` sets the Auth server's clock relative to this process.
// `adminRevokesSessions` models Supabase Auth ending every session when an administrator sets a password.
// `factorsInSession: false` models a session response that does not list the account's factors.
function authServer({ confirmedAt = null, password = null, appMetadata = {}, skewMs = 0, adminRevokesSessions = true, factorsInSession = true } = {}) {
  const account = { id: "user-1", email: EMAIL, password, email_confirmed_at: confirmedAt, confirmation_sent_at: null, app_metadata: { provider: "email", ...appMetadata } }
  const sessions = new Set(), code = "123456", failures = {}, forwardedIps = [], linkTokens = new Set()
  let next = 0
  const authNow = () => new Date(Date.now() + skewMs).toISOString()
  const user = () => ({ id: account.id, email: account.email, email_confirmed_at: account.email_confirmed_at, confirmation_sent_at: account.confirmation_sent_at, app_metadata: { ...account.app_metadata }, ...(factorsInSession ? { factors: account.factors } : {}) })
  const open = () => { const id = `s${++next}`; sessions.add(id); return { access_token: id, user: user() } }
  const server = {
    account, sessions, code, failures, forwardedIps, verifies: 0, authUser: user,
    // Called before each server step so a test can act as another party between steps.
    beforeStep: async () => {},
    signUp(chosen) {
      // Supabase Auth keeps the first password for an address that is still unconfirmed.
      if (account.password === null) account.password = chosen
      if (!account.email_confirmed_at) account.confirmation_sent_at = authNow()
    },
    signInWithPassword(typed) {
      if (!account.email_confirmed_at || typed !== account.password) return { error: { message: "Invalid login credentials" } }
      return { session: open() }
    },
    client(initial = null) {
      let current = initial
      return {
        auth: {
          verifyOtp: async ({ email, token, type, token_hash }) => {
            if (token_hash) {
              assert.equal(type, "magiclink")
              if (!linkTokens.delete(token_hash) || failures.link) return { data: { session: null, user: null }, error: { code: "otp_expired", status: 403 } }
              current = open()
              return { data: { session: current, user: user() }, error: null }
            }
            assert.equal(type, "email")
            if (failures.busy) return { data: { session: null, user: null }, error: { code: "over_request_rate_limit", status: 429 } }
            server.verifies++
            if (email !== account.email || token !== code) return { data: { session: null, user: null }, error: { code: "otp_expired", status: 403 } }
            if (!account.email_confirmed_at) account.email_confirmed_at = authNow()
            current = open()
            return { data: { session: current, user: user() }, error: null }
          },
          updateUser: async ({ password: value }) => {
            if (failures.updateUser) throw new Error("network")
            if (!current || !sessions.has(current.access_token)) return { error: { code: "session_not_found", status: 403 } }
            if (value === account.password) return { error: { code: "same_password", status: 422 } }
            account.password = value
            return { error: null }
          },
          signOut: async ({ scope }) => {
            if (scope === "others") await server.beforeStep("signOut")
            if (scope === "others" && failures.signOut) return { error: { status: 500 } }
            if (scope === "others") for (const id of [...sessions]) { if (id !== current.access_token) sessions.delete(id) }
            if (scope === "local") sessions.delete(current?.access_token)
            return { error: null }
          },
        },
      }
    },
    admin: {
      auth: { admin: {
      mfa: { listFactors: async ({ userId }) => {
        assert.equal(userId, account.id)
        server.factorReads = (server.factorReads ?? 0) + 1
        if (failures.listFactors) return { data: null, error: { status: 500 } }
        return { data: { factors: [...(account.factors ?? [])] }, error: null }
      } },
      updateUserById: async (id, input) => {
        assert.equal(id, account.id)
        await server.beforeStep(input.password ? "adminPassword" : "adminRecord")
        if (input.app_metadata && failures.record) return { error: { status: 500 } }
        // Auth also clears the pending-confirmation time when an administrator sets a password.
        if (input.password) { account.password = input.password; account.confirmation_sent_at = null; if (adminRevokesSessions) sessions.clear() }
        if (input.app_metadata) account.app_metadata = { ...account.app_metadata, ...input.app_metadata }
        return { error: null }
      },
      generateLink: async ({ type, email }) => {
        assert.equal(type, "magiclink")
        assert.equal(email, account.email)
        const hashed = `link-${linkTokens.size + 1}-${Math.random()}`
        linkTokens.add(hashed)
        return { data: { properties: { hashed_token: hashed } }, error: null }
      } } },
    },
  }
  return server
}

// Stand-in for prisma: AuditLog rows plus transaction-scoped advisory locks, with a yield between
// statements so concurrent requests interleave.
function attemptStore() {
  const rows = [], locks = new Map()
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const auditLog = {
    count: async ({ where }) => { await tick(); return rows.filter(r => r.targetId === where.targetId && r.action === where.action && r.createdAt > where.createdAt.gt).length },
    create: async ({ data }) => { await tick(); rows.push({ ...data, createdAt: new Date() }); return data },
  }
  return {
    rows,
    auditLog,
    $transaction: async run => {
      const held = []
      const tx = {
        auditLog,
        $queryRaw: async (strings, key) => {
          assert.match(strings.join("?"), /pg_advisory_xact_lock/)
          while (locks.has(key)) await locks.get(key).promise
          let release
          const promise = new Promise(resolve => { release = resolve })
          locks.set(key, { promise, release })
          held.push(key)
          await tick()
        },
      }
      try { return await run(tx) } finally { for (const key of held) { const lock = locks.get(key); locks.delete(key); lock.release() } }
    },
  }
}

function route(server, { cookies = [], signedIn = null, db = attemptStore() } = {}) {
  const attached = []
  const { POST } = load("app/api/auth/confirm-email/route.ts", {
    "@/utils/admin-elevation": {
      forwardedAuthClient: ip => { server.forwardedIps.push(ip); return server.client() },
      serviceAuthClient: () => process.env.SUPABASE_SECRET_KEY ? server.admin : null,
    },
    "@/utils/supabase/server": { createClient: async () => ({ auth: {
      getUser: async () => ({ data: { user: signedIn }, error: null }),
      setSession: async session => { attached.push(session.access_token); return { error: null } },
    } }) },
    "@/utils/prisma": { prisma: db },
    "next/headers": { cookies: async () => ({ has: name => cookies.includes(name), get: name => cookies.includes(name) ? { value: "1" } : undefined }) },
    "@/lib/onboarding-schemas": schemas,
  })
  const send = (body, ip = "198.51.100.7") => POST(new NextRequest("https://outclass.example/api/auth/confirm-email", {
    method: "POST",
    headers: { origin: "https://outclass.example", host: "outclass.example", "content-type": "application/json", "x-forwarded-for": `${ip}, 10.0.0.1` },
    body: JSON.stringify(body),
  }))
  return { send, attached, db }
}

const REJECTED = "That code isn't valid or has expired. Check it or send yourself a new one."
const LIMITED = "Too many attempts. Wait 15 minutes, then request a new code."

test("normal signup, email code, then password sign-in works", async () => {
  const server = authServer()
  server.signUp("Chosen-Pass-1!")
  const { send, attached } = route(server)
  const response = await send({ email: EMAIL, code: server.code, password: "Chosen-Pass-1!" })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { success: true, passwordUpdated: true, passwordSaved: true })
  assert.equal(attached.length, 1, "the confirmed session is attached to this browser")
  assert.ok(server.signInWithPassword("Chosen-Pass-1!").session, "the signup password signs in after confirmation")
  assert.equal(server.account.app_metadata.outclass_password_secured.email, EMAIL, "the password state is recorded")
})

test("a verified code keeps only the password sent with it and signs out other sessions", async () => {
  const server = authServer()
  server.signUp("Earlier-Pass-1!")
  server.sessions.add("before-confirmation")
  const { send, attached } = route(server)
  const response = await send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" })
  assert.deepEqual(await response.json(), { success: true, passwordUpdated: true, passwordSaved: true })
  assert.ok(!server.sessions.has("before-confirmation"), "a session created before confirmation is revoked")
  assert.deepEqual([...server.sessions], attached, "only the session attached to this browser remains")
  assert.equal(server.signInWithPassword("Earlier-Pass-1!").error?.message, "Invalid login credentials")
  assert.ok(server.signInWithPassword("Owner-Pass-22!").session)
})

test("without a password the stored one is replaced and the owner is still signed in", async () => {
  const server = authServer()
  server.signUp("Earlier-Pass-1!")
  const { send, attached } = route(server)
  const response = await send({ email: EMAIL, code: server.code })
  assert.deepEqual(await response.json(), { success: true, passwordUpdated: true, passwordSaved: false })
  assert.equal(attached.length, 1)
  assert.equal(server.signInWithPassword("Earlier-Pass-1!").error?.message, "Invalid login credentials")
  const stored = server.account.password
  assert.ok(stored.length <= 72 && /[a-z]/.test(stored) && /[A-Z]/.test(stored) && /\d/.test(stored) && /[^\w]/.test(stored))
})

test("a password too short for signup is treated as not supplied", async () => {
  const server = authServer()
  server.signUp("Earlier-Pass-1!")
  const response = await route(server).send({ email: EMAIL, code: server.code, password: "short" })
  assert.deepEqual(await response.json(), { success: true, passwordUpdated: true, passwordSaved: false })
  assert.notEqual(server.account.password, "short")
})

test("an incomplete update leaves the earlier password unusable and a later code finishes it", async () => {
  const server = authServer()
  server.signUp("Earlier-Pass-1!")
  server.failures.updateUser = true
  server.failures.signOut = true
  const first = route(server)
  const failed = await first.send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" })
  assert.equal(failed.status, 503)
  assert.deepEqual(first.attached, [])
  assert.equal(server.signInWithPassword("Earlier-Pass-1!").error?.message, "Invalid login credentials", "the server sets the password when the session cannot")
  assert.equal(server.account.app_metadata.outclass_password_secured, undefined, "nothing is recorded until every step succeeds")
  server.sessions.add("left-over")
  // 61 seconds later, with the same code still valid in this stand-in.
  server.failures.updateUser = false
  server.failures.signOut = false
  const realNow = Date.now
  Date.now = () => realNow() + 61_000
  try {
    const retry = await route(server).send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" })
    assert.deepEqual(await retry.json(), { success: true, passwordUpdated: true, passwordSaved: true })
  } finally { Date.now = realNow }
  assert.ok(!server.sessions.has("left-over"))
  assert.ok(server.signInWithPassword("Owner-Pass-22!").session)
  assert.equal(server.account.app_metadata.outclass_password_secured.email, EMAIL)
})

for (const adminRevokesSessions of [true, false]) {
  test(`a password change from another session before the server sets the password does not remain (administrator update ${adminRevokesSessions ? "ends" : "keeps"} sessions)`, async () => {
    const server = authServer({ adminRevokesSessions })
    server.signUp("Earlier-Pass-1!")
    server.sessions.add("other")
    const events = []
    server.beforeStep = async step => {
      events.push(step)
      // Just before the server sets the password, the other session changes it; afterwards it tries to sign in with it.
      if (step === "adminPassword" && server.sessions.has("other")) server.account.password = "Other-Pass-33!"
      if (step === "signOut" && server.signInWithPassword("Other-Pass-33!").session) events.push("other signed in")
    }
    const { send, attached } = route(server)
    const response = await send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" })
    assert.deepEqual(await response.json(), { success: true, passwordUpdated: true, passwordSaved: true })
    assert.deepEqual(events, ["adminPassword", "signOut", "signOut", "adminRecord"], "server password, new session, sign-out, password again, sign-out, record last")
    assert.equal(server.account.password, "Owner-Pass-22!", "the owner's password wins")
    assert.equal(server.signInWithPassword("Other-Pass-33!").error?.message, "Invalid login credentials")
    assert.deepEqual([...server.sessions], attached, "the attached session is the only one, and it is valid")
  })
}

test("a password change from a session that outlives the server password update does not remain", async () => {
  // If setting the password as administrator did not end sessions, another session could change it again
  // before the first sign-out; the password is set again from the only remaining session.
  const server = authServer({ adminRevokesSessions: false })
  server.signUp("Earlier-Pass-1!")
  server.sessions.add("other")
  let changed = false
  server.beforeStep = async step => {
    if (step === "signOut" && !changed && server.sessions.has("other")) { changed = true; server.account.password = "Other-Pass-33!" }
  }
  const { send, attached } = route(server)
  const response = await send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" })
  assert.deepEqual(await response.json(), { success: true, passwordUpdated: true, passwordSaved: true })
  assert.ok(changed)
  assert.equal(server.account.password, "Owner-Pass-22!")
  assert.equal(server.signInWithPassword("Other-Pass-33!").error?.message, "Invalid login credentials")
  assert.deepEqual([...server.sessions], attached)
})

test("an unfinished account that already has a verified second factor is left unchanged", async () => {
  const server = authServer()
  server.signUp("Earlier-Pass-1!")
  server.account.factors = [{ id: "f1", factor_type: "totp", status: "verified" }]
  server.sessions.add("other")
  const { send, attached } = route(server)
  const response = await send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" })
  assert.equal(response.status, 409)
  assert.match((await response.json()).error, /two-step sign-in/)
  assert.equal(server.account.password, "Earlier-Pass-1!", "no password change")
  assert.equal(server.account.app_metadata.outclass_password_secured, undefined, "nothing recorded")
  assert.ok(server.sessions.has("other"), "no sessions ended")
  assert.deepEqual(attached, [], "no session attached")
  // The factor is read through the service role even when the session response does not list it.
  const hidden = authServer({ factorsInSession: false })
  hidden.signUp("Earlier-Pass-1!")
  hidden.account.factors = [{ id: "f1", factor_type: "totp", status: "verified" }]
  hidden.sessions.add("other")
  const viaAdmin = route(hidden)
  const blocked = await viaAdmin.send({ email: EMAIL, code: hidden.code, password: "Owner-Pass-22!" })
  assert.equal(blocked.status, 409)
  assert.match((await blocked.json()).error, /two-step sign-in/)
  assert.equal(hidden.factorReads, 1)
  assert.equal(hidden.account.password, "Earlier-Pass-1!", "no password change")
  assert.equal(hidden.account.app_metadata.outclass_password_secured, undefined, "nothing recorded")
  assert.ok(hidden.sessions.has("other"), "no sessions ended")
  assert.deepEqual(viaAdmin.attached, [])
  // When the factors cannot be read, nothing changes and the route answers 503.
  hidden.account.factors = []
  hidden.failures.listFactors = true
  const realError = console.error
  console.error = () => {}
  try {
    const unreadable = await route(hidden).send({ email: EMAIL, code: hidden.code, password: "Owner-Pass-22!" })
    assert.equal(unreadable.status, 503)
  } finally { console.error = realError }
  assert.equal(hidden.account.password, "Earlier-Pass-1!", "no password change when factors cannot be read")
  assert.ok(hidden.sessions.has("other"))
  // An unverified (abandoned) enrollment does not block.
  server.account.factors = [{ id: "f2", factor_type: "totp", status: "unverified" }]
  const again = await route(server).send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" })
  assert.equal(again.status, 200)
})

test("code verification is behind the shared per-address limiter", () => {
  const source = fs.readFileSync(path.join(root, "app/api/auth/confirm-email/route.ts"), "utf8")
  const shared = fs.readFileSync(path.join(root, "lib/email-code-session.ts"), "utf8")
  const limit = source.indexOf("limitRequest(request, RATE_LIMITS.emailCode)")
  assert.ok(limit > 0 && limit < source.indexOf("verifyEmailCode("))
  assert.ok(shared.indexOf("recordEmailCodeAttempt(") > 0 && shared.indexOf("recordEmailCodeAttempt(") < shared.indexOf("verifyOtp("))
})

test("without the Supabase secret key the route refuses before using the code", async () => {
  const server = authServer()
  server.signUp("Earlier-Pass-1!")
  const saved = process.env.SUPABASE_SECRET_KEY
  delete process.env.SUPABASE_SECRET_KEY
  const errors = [], realError = console.error
  console.error = message => errors.push(message)
  try {
    const response = await route(server).send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" })
    assert.equal(response.status, 503)
  } finally { process.env.SUPABASE_SECRET_KEY = saved; console.error = realError }
  assert.equal(server.verifies, 0)
  assert.equal(server.account.email_confirmed_at, null)
  assert.equal(errors.length, 1)
})

test("a failed record write returns 503 and logs an error; the next code tries again", async () => {
  const server = authServer()
  server.signUp("Earlier-Pass-1!")
  server.failures.record = true
  const errors = [], realError = console.error
  console.error = message => errors.push(message)
  let failed
  try { failed = await route(server).send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" }) } finally { console.error = realError }
  assert.equal(failed.status, 503)
  assert.deepEqual(errors, ["Email code verified; password state not recorded"])
  server.failures.record = false
  const retry = await route(server).send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" })
  assert.deepEqual(await retry.json(), { success: true, passwordUpdated: true, passwordSaved: true })
  const later = await route(server).send({ email: EMAIL, code: server.code })
  assert.deepEqual(await later.json(), { success: true, passwordUpdated: false, passwordSaved: false }, "no further password change once recorded")
  assert.ok(server.signInWithPassword("Owner-Pass-22!").session)
})

// What club invitations and imported applications check (utils/verified-email-policy.ts).
const { hasConfirmedUniversityEmail } = load("utils/verified-email-policy.ts")
const SECURED = { outclass_password_secured: { userId: "user-1", email: EMAIL } }
const mailboxProven = server => hasConfirmedUniversityEmail({ user: { id: server.account.id, email: server.account.email }, supabaseUser: server.authUser() })

test("a new account that entered its email code counts as a confirmed school email", async () => {
  const server = authServer()
  server.signUp("Owner-Pass-22!")
  assert.equal(mailboxProven(server), false, "not before the code")
  await route(server).send({ email: EMAIL, code: "000000", password: "Owner-Pass-22!" })
  assert.equal(mailboxProven(server), false, "not after a wrong code")
  assert.equal(server.account.app_metadata.outclass_verified_email, undefined)
  assert.equal((await route(server).send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" })).status, 200)
  assert.equal(server.account.confirmation_sent_at, null, "Auth no longer says when the email was sent")
  assert.equal(server.account.app_metadata.outclass_verified_email.method, "email_code_v1")
  assert.equal(mailboxProven(server), true)
})

test("an account that signed up before the record was kept gets it at its next email code", async () => {
  const server = authServer({ confirmedAt: "2026-12-05T12:00:00.123456Z", password: "Owner-Pass-22!", appMetadata: SECURED })
  server.sessions.add("phone")
  assert.equal(mailboxProven(server), false)
  assert.ok(server.signInWithPassword("Owner-Pass-22!").session)
  assert.equal(mailboxProven(server), false, "a password sign-in proves nothing about the mailbox")
  const response = await route(server).send({ email: EMAIL, code: server.code })
  assert.deepEqual(await response.json(), { success: true, passwordUpdated: false, passwordSaved: false })
  assert.equal(mailboxProven(server), true)
  assert.equal(server.account.password, "Owner-Pass-22!")
  assert.ok(server.sessions.has("phone"))
})

test("an account created already confirmed stays refused after password and code sign-ins", async () => {
  for (const appMetadata of [{}, { email_verification_skipped: true }, { outclass_password_secured: { userId: "user-1", email: "earlier@virginia.edu" } }]) {
    const server = authServer({ confirmedAt: "2026-10-05T12:00:00.000Z", password: "Owner-Pass-22!", appMetadata })
    assert.equal(mailboxProven(server), false)
    assert.ok(server.signInWithPassword("Owner-Pass-22!").session)
    assert.equal((await route(server).send({ email: EMAIL, code: server.code })).status, 200)
    assert.equal(server.account.app_metadata.outclass_verified_email, undefined)
    assert.equal(mailboxProven(server), false, "it still needs a password reset, which ends its other sessions")
  }
})

test("an unfinished account created already confirmed passes only once a code has replaced its password and ended its sessions", async () => {
  const server = authServer({ confirmedAt: "2026-12-05T12:00:00.000Z", password: "Earlier-Pass-1!", appMetadata: { email_verification_skipped: true } })
  server.sessions.add("earlier")
  assert.equal(mailboxProven(server), false)
  assert.equal((await route(server).send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" })).status, 200)
  assert.equal(mailboxProven(server), true)
  assert.ok(server.signInWithPassword("Earlier-Pass-1!").error)
  assert.equal(server.sessions.has("earlier"), false)
})

test("a code sign-in whose mailbox record cannot be saved still signs in, stays refused, and the next code saves it", async () => {
  for (const [failure, cause] of [["returned", 500], ["thrown", "network"], ["stalled", "timeout"]]) {
    const server = authServer({ confirmedAt: "2026-12-05T12:00:00.000Z", password: "Owner-Pass-22!", appMetadata: SECURED })
    const update = server.admin.auth.admin.updateUserById, warnings = [], realWarn = console.warn
    server.admin.auth.admin.updateUserById = async () => { if (failure === "thrown") throw new Error("network"); if (failure === "stalled") return new Promise(() => {}); return { error: { status: 500 } } }
    console.warn = message => warnings.push(message)
    let response
    try { response = await route(server).send({ email: EMAIL, code: server.code }) } finally { console.warn = realWarn }
    assert.equal(response.status, 200)
    assert.deepEqual(warnings, [`Email code verified; mailbox proof not recorded (${cause})`])
    assert.equal(mailboxProven(server), false)
    server.admin.auth.admin.updateUserById = update
    assert.equal((await route(server).send({ email: EMAIL, code: server.code })).status, 200)
    assert.equal(mailboxProven(server), true)
  }
})

test("a sign-up whose record write fails is not signed in and is not counted as confirmed", async () => {
  const server = authServer(), realError = console.error
  server.signUp("Owner-Pass-22!")
  server.failures.record = true
  console.error = () => {}
  try { assert.equal((await route(server).send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" })).status, 503) } finally { console.error = realError }
  assert.equal(mailboxProven(server), false)
})

test("the mailbox record counts only for the exact account, address and confirmation, and only from server metadata", () => {
  const { emailCodeProof, hasMailboxProof } = load("lib/mailbox-proof.ts")
  const confirmed = "2026-12-01T12:00:00.123456Z", now = Date.parse("2026-12-02T00:00:00Z")
  const user = { id: "user-1", email: "Student@Virginia.edu", email_confirmed_at: confirmed }
  const proof = emailCodeProof(user, now), auth = { ...user, app_metadata: { outclass_verified_email: proof } }
  assert.equal(proof.email, EMAIL)
  assert.equal(hasMailboxProof(auth, now), true)
  assert.equal(hasMailboxProof({ ...auth, email_confirmed_at: "2026-12-01T12:00:00.123Z" }, now), true, "the same instant in other precision")
  for (const change of [{ id: "other" }, { email: "other@virginia.edu" }, { email: null }, { email_confirmed_at: null }, { email_confirmed_at: "2026-12-01T13:00:00Z" }])
    assert.equal(hasMailboxProof({ ...auth, ...change }, now), false, JSON.stringify(change))
  for (const change of [{ method: "browser" }, { method: undefined }, { userId: "other" }, { email: "other@virginia.edu" }, { emailConfirmedAt: "2026-11-01T00:00:00Z" }, { emailConfirmedAt: undefined }, { verifiedAt: "invalid" }, { verifiedAt: "2026-11-30T00:00:00Z" }, { verifiedAt: "2099-01-01T00:00:00Z" }])
    assert.equal(hasMailboxProof({ ...auth, app_metadata: { outclass_verified_email: { ...proof, ...change } } }, now), false, JSON.stringify(change))
  assert.equal(hasMailboxProof({ ...user, user_metadata: { outclass_verified_email: proof } }, now), false, "browser-editable metadata")
  assert.equal(emailCodeProof({ ...user, email_confirmed_at: null }), null)
  // Auth's clock ahead of this server: the record is dated from the confirmation, never before it, and counts at once.
  const early = Date.parse(confirmed) - 90_000
  assert.equal(hasMailboxProof({ ...user, app_metadata: { outclass_verified_email: emailCodeProof(user, early) } }, early), true)
  assert.equal(emailCodeProof(user, Date.parse(confirmed) - 90_000).verifiedAt, new Date(Date.parse(confirmed)).toISOString())
})

test("once recorded, a code sign-in changes no password and keeps other sessions", async () => {
  const server = authServer({ confirmedAt: "2026-11-20T12:00:00.000Z", password: "Owner-Pass-22!", appMetadata: { outclass_password_secured: { userId: "user-1", email: EMAIL } } })
  server.sessions.add("phone")
  const response = await route(server).send({ email: EMAIL, code: server.code, password: "Typed-Other-3!" })
  assert.deepEqual(await response.json(), { success: true, passwordUpdated: false, passwordSaved: false })
  assert.equal(server.account.password, "Owner-Pass-22!")
  assert.ok(server.sessions.has("phone"))
})

test("accounts confirmed earlier, reset through recovery, or invited keep their password", async () => {
  const { passwordAlreadySecured } = load("lib/email-confirmation.ts")
  const base = { id: "user-1", email: EMAIL, email_confirmed_at: "2026-11-20T12:00:00.000Z", app_metadata: {} }
  assert.equal(passwordAlreadySecured(base), false)
  assert.equal(passwordAlreadySecured({ ...base, email_confirmed_at: "2026-10-01T12:00:00.000Z" }), true)
  assert.equal(passwordAlreadySecured({ ...base, app_metadata: { outclass_verified_email: { method: "password_recovery_v1", userId: "user-1", email: EMAIL } } }), true)
  assert.equal(passwordAlreadySecured({ ...base, invited_at: "2026-11-19T12:00:00.000Z" }), true)
  assert.equal(passwordAlreadySecured({ ...base, app_metadata: { outclass_password_secured: { userId: "user-1", email: "other@virginia.edu" } } }), false, "a record for another address does not count")
  assert.equal(passwordAlreadySecured({ ...base, app_metadata: { outclass_password_secured: { userId: "user-2", email: EMAIL } } }), false, "a record for another account does not count")
})

for (const skewMs of [90_000, -90_000]) {
  test(`behaviour does not depend on the Auth server clock (${skewMs > 0 ? "ahead" : "behind"} by 90 s)`, async () => {
    const server = authServer({ skewMs })
    server.signUp("Earlier-Pass-1!")
    server.sessions.add("before-confirmation")
    const first = await route(server).send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" })
    assert.deepEqual(await first.json(), { success: true, passwordUpdated: true, passwordSaved: true })
    assert.ok(!server.sessions.has("before-confirmation"))
    server.sessions.add("tablet")
    const again = await route(server).send({ email: EMAIL, code: server.code })
    assert.deepEqual(await again.json(), { success: true, passwordUpdated: false, passwordSaved: false })
    assert.ok(server.sessions.has("tablet"))
    assert.ok(server.signInWithPassword("Owner-Pass-22!").session)
  })
}

test("a wrong code, a foreign origin and an administrator view are refused without confirming", async () => {
  const server = authServer()
  server.signUp("Earlier-Pass-1!")
  const wrong = await route(server).send({ email: EMAIL, code: "000000" })
  assert.equal(wrong.status, 400)
  assert.deepEqual(await wrong.json(), { error: REJECTED })
  assert.equal(server.account.email_confirmed_at, null)
  const { POST } = load("app/api/auth/confirm-email/route.ts", {
    "@/utils/admin-elevation": { forwardedAuthClient: () => assert.fail("no verification"), serviceAuthClient: () => ({}) },
    "@/utils/supabase/server": { createClient: async () => assert.fail("no session") },
    "@/utils/prisma": { prisma: {} },
    "next/headers": { cookies: async () => ({ has: () => false, get: () => undefined }) },
    "@/lib/onboarding-schemas": schemas,
  })
  const foreign = await POST(new NextRequest("https://outclass.example/api/auth/confirm-email", {
    method: "POST", headers: { origin: "https://elsewhere.example", host: "outclass.example", "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, code: server.code }),
  }))
  assert.equal(foreign.status, 403)
  const viewing = await route(server, { cookies: ["outclass-platform-view"] }).send({ email: EMAIL, code: server.code })
  assert.equal(viewing.status, 403)
  assert.equal(server.account.email_confirmed_at, null)
})

test("a browser signed in to another account gets 409 and keeps its session", async () => {
  const server = authServer()
  server.signUp("Earlier-Pass-1!")
  const { send, attached, db } = route(server, { signedIn: { id: "user-2", email: "other@virginia.edu" } })
  const response = await send({ email: EMAIL, code: server.code })
  assert.equal(response.status, 409)
  assert.deepEqual(attached, [])
  assert.equal(server.account.email_confirmed_at, null, "the code is not used")
  assert.equal(db.rows.length, 0)
  const same = await route(server, { signedIn: { id: "user-1", email: EMAIL } }).send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" })
  assert.equal(same.status, 200, "the same account may verify a code")
})

test("failed codes are limited per address and network with a clear message, for unknown addresses too", async () => {
  const { EMAIL_CODE_LIMIT_PER_EMAIL_IP } = load("lib/email-confirmation.ts")
  assert.equal(EMAIL_CODE_LIMIT_PER_EMAIL_IP, 8)
  const server = authServer()
  server.signUp("Earlier-Pass-1!")
  const db = attemptStore()
  for (const email of [EMAIL, "nobody@virginia.edu"]) {
    for (let i = 0; i < EMAIL_CODE_LIMIT_PER_EMAIL_IP; i++) {
      const wrong = await route(server, { db }).send({ email, code: "000000" }, "203.0.113.1")
      assert.equal(wrong.status, 400)
      assert.deepEqual(await wrong.json(), { error: REJECTED })
    }
    const before = server.verifies
    const limited = await route(server, { db }).send({ email, code: server.code }, "203.0.113.1")
    assert.equal(limited.status, 429)
    assert.deepEqual(await limited.json(), { error: LIMITED })
    assert.equal(server.verifies, before, "a limited attempt never reaches Supabase Auth")
  }
  assert.equal(server.account.email_confirmed_at, null)
  assert.ok(db.rows.every(r => !r.targetId.includes(EMAIL) && !r.targetId.includes("203.0.113")), "attempt rows hold digests only")
  // Failures from one network do not lock the owner out on another network.
  const owner = await route(server, { db }).send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" }, "198.51.100.20")
  assert.equal(owner.status, 200, "the correct code from another network succeeds")
  assert.equal(server.account.password, "Owner-Pass-22!")
  const other = authServer()
  other.account.email = "classmate@virginia.edu"
  const unaffected = await route(other, { db }).send({ email: "classmate@virginia.edu", code: other.code, password: "Owner-Pass-22!" }, "203.0.113.1")
  assert.equal(unaffected.status, 200, "another address on the same network is not limited")
})

test("failed codes for one address are capped across all networks", async () => {
  const { EMAIL_CODE_LIMIT_PER_EMAIL, EMAIL_CODE_LIMIT_PER_EMAIL_IP } = load("lib/email-confirmation.ts")
  assert.equal(EMAIL_CODE_LIMIT_PER_EMAIL, 50)
  const server = authServer()
  server.signUp("Earlier-Pass-1!")
  const db = attemptStore()
  // Spread across networks, each staying under its own limit.
  for (let i = 0; i < EMAIL_CODE_LIMIT_PER_EMAIL; i++) {
    const network = `203.0.113.${Math.floor(i / (EMAIL_CODE_LIMIT_PER_EMAIL_IP - 1))}`
    assert.equal((await route(server, { db }).send({ email: EMAIL, code: "000000" }, network)).status, 400)
  }
  const before = server.verifies
  const limited = await route(server, { db }).send({ email: EMAIL, code: server.code }, "198.51.100.99")
  assert.equal(limited.status, 429)
  assert.deepEqual(await limited.json(), { error: LIMITED })
  assert.equal(server.verifies, before)
  assert.equal(server.account.email_confirmed_at, null)
})

test("successful codes do not count toward the address limits", async () => {
  const { EMAIL_CODE_LIMIT_PER_EMAIL_IP } = load("lib/email-confirmation.ts")
  const server = authServer()
  server.signUp("Earlier-Pass-1!")
  const db = attemptStore()
  const send = (code, password) => route(server, { db }).send({ email: EMAIL, code, ...(password ? { password } : {}) })
  for (let i = 0; i < EMAIL_CODE_LIMIT_PER_EMAIL_IP - 1; i++) assert.equal((await send("000000")).status, 400)
  for (let i = 0; i < 5; i++) assert.equal((await send(server.code, "Owner-Pass-22!")).status, 200)
  assert.equal((await send("000000")).status, 400, "the last allowed failure")
  assert.equal((await send(server.code)).status, 429)
})

test("code attempts are limited per client network", async () => {
  const { EMAIL_CODE_LIMIT_PER_IP } = load("lib/email-confirmation.ts")
  assert.equal(EMAIL_CODE_LIMIT_PER_IP, 120)
  const db = attemptStore()
  const server = authServer()
  for (let i = 0; i < EMAIL_CODE_LIMIT_PER_IP; i++) {
    const wrong = await route(server, { db }).send({ email: `s${i}@virginia.edu`, code: "000000" }, "198.51.100.9")
    assert.deepEqual(await wrong.json(), { error: REJECTED })
  }
  server.signUp("Earlier-Pass-1!")
  const limited = await route(server, { db }).send({ email: EMAIL, code: server.code }, "198.51.100.9")
  assert.equal(limited.status, 429)
  assert.deepEqual(await limited.json(), { error: LIMITED })
  assert.equal(server.account.email_confirmed_at, null)
  const elsewhere = await route(server, { db }).send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" }, "198.51.100.10")
  assert.equal(elsewhere.status, 200, "another network is not limited")
})

test("a sign-up wave behind one campus address is not limited", async () => {
  const { recordEmailCodeAttempt, recordEmailCodeSuccess, EMAIL_CODE_LIMIT_PER_IP } = load("lib/email-confirmation.ts")
  const { RATE_LIMITS } = load("lib/rate-limit-core.ts")
  const db = attemptStore(), campus = "198.51.100.9", students = 500
  for (let i = 0; i < students; i++) {
    assert.equal(await recordEmailCodeAttempt(db, `s${i}@virginia.edu`, campus), true, `student ${i}`)
    await recordEmailCodeSuccess(db, `s${i}@virginia.edu`, campus)
  }
  assert.ok(RATE_LIMITS.signup.limit >= students && RATE_LIMITS.emailCode.limit >= students)
  // Wrong codes from that address are still bounded across all accounts.
  for (let i = 0; i < EMAIL_CODE_LIMIT_PER_IP; i++) assert.equal(await recordEmailCodeAttempt(db, `w${i}@virginia.edu`, campus), true)
  assert.equal(await recordEmailCodeAttempt(db, "next@virginia.edu", campus), false)
})

test("a code Auth was too busy to check still works and does not count as a failure", async () => {
  const { EMAIL_CODE_BUSY, EMAIL_CODE_LIMIT_PER_EMAIL_IP } = load("lib/email-confirmation.ts")
  const server = authServer(), db = attemptStore()
  server.signUp("Owner-Pass-22!")
  server.failures.busy = true
  for (let i = 0; i <= EMAIL_CODE_LIMIT_PER_EMAIL_IP; i++) {
    const busy = await route(server, { db }).send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" })
    assert.equal(busy.status, 429)
    assert.deepEqual(await busy.json(), { error: EMAIL_CODE_BUSY })
  }
  server.failures.busy = false
  assert.equal((await route(server, { db }).send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" })).status, 200)
})

test("an invalid forwarded address is treated as no address", async () => {
  const server = authServer()
  server.signUp("Earlier-Pass-1!")
  const { send, db } = route(server)
  const response = await send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" }, "not-an-address")
  assert.equal(response.status, 200)
  assert.deepEqual(server.forwardedIps, [undefined])
  assert.ok(db.rows.every(r => !r.targetId.startsWith("ip:")))
})

test("concurrent wrong codes reach Supabase Auth at most the per-network and per-address limits", async () => {
  const { EMAIL_CODE_LIMIT_PER_EMAIL, EMAIL_CODE_LIMIT_PER_EMAIL_IP } = load("lib/email-confirmation.ts")
  const server = authServer()
  server.signUp("Earlier-Pass-1!")
  // One network.
  const db = attemptStore()
  const responses = await Promise.all(Array.from({ length: 30 }, () => route(server, { db }).send({ email: EMAIL, code: "000000" }, "203.0.113.5")))
  const bodies = await Promise.all(responses.map(response => response.json()))
  assert.equal(server.verifies, EMAIL_CODE_LIMIT_PER_EMAIL_IP)
  assert.equal(bodies.filter(body => body.error === REJECTED).length, EMAIL_CODE_LIMIT_PER_EMAIL_IP)
  assert.equal(bodies.filter(body => body.error === LIMITED).length, 30 - EMAIL_CODE_LIMIT_PER_EMAIL_IP)
  assert.equal(db.rows.filter(r => r.targetId.startsWith("email-ip:")).length, EMAIL_CODE_LIMIT_PER_EMAIL_IP, "attempts over the limit are not recorded")
  // Many networks.
  const spread = attemptStore()
  const before = server.verifies
  const many = await Promise.all(Array.from({ length: 80 }, (_, i) => route(server, { db: spread }).send({ email: EMAIL, code: "000000" }, `198.51.100.${i}`)))
  const manyBodies = await Promise.all(many.map(response => response.json()))
  assert.equal(server.verifies - before, EMAIL_CODE_LIMIT_PER_EMAIL)
  assert.equal(manyBodies.filter(body => body.error === LIMITED).length, 80 - EMAIL_CODE_LIMIT_PER_EMAIL)
  assert.equal(spread.rows.filter(r => r.targetId.startsWith("email:")).length, EMAIL_CODE_LIMIT_PER_EMAIL, "attempts over the ceiling are not recorded")
})

test("attempt digests are keyed with the server secret and need one", () => {
  const { attemptKey } = load("lib/email-confirmation.ts")
  const saved = process.env.SUPABASE_SECRET_KEY
  try {
    const keyed = attemptKey("email", EMAIL)
    assert.match(keyed, /^email:[0-9a-f]{64}$/)
    assert.ok(!keyed.includes(EMAIL))
    assert.equal(attemptKey("email", " Student@Virginia.edu "), keyed)
    process.env.SUPABASE_SECRET_KEY = "another-server-key"
    assert.notEqual(attemptKey("email", EMAIL), keyed)
    delete process.env.SUPABASE_SECRET_KEY
    assert.throws(() => attemptKey("email", EMAIL), /secret key/)
  } finally { process.env.SUPABASE_SECRET_KEY = saved }
})

test("the end-user address is forwarded to Supabase Auth with a secret key", async () => {
  const server = authServer()
  server.signUp("Earlier-Pass-1!")
  await route(server).send({ email: EMAIL, code: server.code, password: "Owner-Pass-22!" }, "192.0.2.44")
  assert.deepEqual(server.forwardedIps, ["192.0.2.44"], "the first x-forwarded-for hop")
  const made = []
  const mocks = {
    "@supabase/supabase-js": { createClient: (url, key, options) => { made.push({ key, headers: options.global?.headers }); return {} } },
    "@/lib/admin-failure": {}, "@/lib/admin-elevation": {}, "@/utils/supabase/server": {}, "@/utils/prisma": {}, "next/headers": {},
  }
  const { forwardedAuthClient } = load("utils/admin-elevation.ts", mocks)
  const saved = process.env.SUPABASE_SECRET_KEY
  try {
    process.env.SUPABASE_SECRET_KEY = "sb_secret_example"
    forwardedAuthClient("192.0.2.44")
    forwardedAuthClient(undefined)
    process.env.SUPABASE_SECRET_KEY = "legacy-service-role-jwt"
    forwardedAuthClient("192.0.2.44")
  } finally { process.env.SUPABASE_SECRET_KEY = saved }
  assert.deepEqual(made, [
    { key: "sb_secret_example", headers: { "sb-forwarded-for": "192.0.2.44" } },
    { key: "public-test-key", headers: undefined },
    { key: "public-test-key", headers: undefined },
  ])
})

test("attempts older than the window no longer count", async () => {
  const { recordEmailCodeAttempt, EMAIL_CODE_LIMIT_PER_EMAIL_IP, EMAIL_CODE_WINDOW_MS } = load("lib/email-confirmation.ts")
  const db = attemptStore()
  for (let i = 0; i < EMAIL_CODE_LIMIT_PER_EMAIL_IP; i++) assert.equal(await recordEmailCodeAttempt(db, EMAIL, undefined), true)
  assert.equal(await recordEmailCodeAttempt(db, EMAIL, undefined), false)
  assert.equal(db.rows.length, EMAIL_CODE_LIMIT_PER_EMAIL_IP * 2, "one row per address and per address-and-network; a refused attempt adds none")
  assert.ok(db.rows.every(r => r.action === "auth.email_code.attempt"), "rows are only inserted")
  assert.equal(await recordEmailCodeAttempt(db, EMAIL, undefined, Date.now() + EMAIL_CODE_WINDOW_MS + 1000), true)
})

test("in-app code verification goes through the server route", async () => {
  for (const file of ["components/views/auth-view.tsx", "components/views/student-onboarding-wizard.tsx"]) {
    const source = fs.readFileSync(path.join(root, file), "utf8")
    assert.ok(!source.includes("auth.verifyOtp("), `${file} does not verify codes in the browser`)
    assert.ok(source.includes("confirmEmailCode("), `${file} uses confirmEmailCode`)
  }
  assert.ok(!fs.readFileSync(path.join(root, "lib/signup-password.ts"), "utf8").includes("node:"), "the browser-shared module stays free of server imports")
  const { confirmEmailCode } = load("lib/auth-email.ts")
  const calls = []
  const ok = await confirmEmailCode(" Student@Virginia.edu ", "123456", undefined, async (url, init) => {
    calls.push([url, JSON.parse(init.body)])
    return { ok: true, json: async () => ({ success: true, passwordUpdated: true, passwordSaved: false }) }
  })
  assert.deepEqual(ok, { ok: true, passwordUpdated: true, passwordSaved: false })
  assert.deepEqual(calls, [["/api/auth/confirm-email", { email: EMAIL, code: "123456" }]])
  const failed = await confirmEmailCode(EMAIL, "123456", "x", async () => ({ ok: false, json: async () => ({ error: REJECTED }) }))
  assert.deepEqual(failed, { ok: false, error: REJECTED })
})

function callback(server, { admin = server.admin } = {}) {
  const calls = []
  const { GET } = load("app/auth/callback/route.ts", {
    "next/headers": { cookies: async () => ({ has: () => false }) },
    "@/lib/auth-features": { MICROSOFT_AUTH_ENABLED: true },
    "@/utils/admin-elevation": { serviceAuthClient: () => admin },
    "@/utils/supabase/server": { createClient: async () => {
      let browser = null
      const client = {
        auth: {
          exchangeCodeForSession: async () => {
            calls.push("exchange")
            // A Microsoft sign-in confirms the address and opens a session in this browser.
            if (!server.account.email_confirmed_at) server.account.email_confirmed_at = new Date().toISOString()
            const session = { access_token: `provider-${Math.random()}`, user: { id: server.account.id } }
            server.sessions.add(session.access_token)
            browser = server.client(session)
            return { data: { user: { id: server.account.id, email: server.account.email, email_confirmed_at: server.account.email_confirmed_at, app_metadata: { ...server.account.app_metadata }, identities: server.identities } }, error: null }
          },
          updateUser: input => browser.auth.updateUser(input),
          verifyOtp: async input => { const result = await browser.auth.verifyOtp(input); if (result.data.session) calls.push("new session"); return result },
          signOut: async input => { calls.push(`signOut:${input?.scope ?? "local"}`); return browser.auth.signOut(input ?? { scope: "local" }) },
        },
      }
      return client
    } },
    "@/utils/prisma": { prisma: { user: { upsert: async () => { calls.push("upsert") } } } },
  })
  return { calls, run: async () => { const response = await GET(new Request("https://outclass.test/auth/callback?code=valid&next=%2Fhome")); return response.headers.get("location") } }
}

test("a Microsoft sign-in to an email-and-password account without a recorded password sets an unusable password and continues", async () => {
  const server = authServer()
  server.signUp("Earlier-Pass-1!")
  server.identities = [{ provider: "email" }, { provider: "azure" }]
  server.sessions.add("other")
  const { calls, run } = callback(server)
  assert.equal(await run(), "https://outclass.test/home")
  assert.deepEqual(calls, ["exchange", "new session", "signOut:others", "signOut:others", "upsert"])
  assert.equal(server.signInWithPassword("Earlier-Pass-1!").error?.message, "Invalid login credentials")
  assert.ok(!server.sessions.has("other"))
  assert.equal(server.sessions.size, 1, "the browser keeps one valid session")
  assert.equal(server.account.app_metadata.outclass_password_secured.email, EMAIL)
  // Recorded: a later Microsoft sign-in changes nothing.
  const password = server.account.password
  const again = callback(server)
  assert.equal(await again.run(), "https://outclass.test/home")
  assert.deepEqual(again.calls, ["exchange", "upsert"])
  assert.equal(server.account.password, password)
})

test("Microsoft-only accounts are unaffected and an incomplete update sends the user to the code flow", async () => {
  const server = authServer({ confirmedAt: "2026-11-20T12:00:00.000Z" })
  server.identities = [{ provider: "azure" }]
  const plain = callback(server)
  assert.equal(await plain.run(), "https://outclass.test/home")
  assert.deepEqual(plain.calls, ["exchange", "upsert"])
  server.identities = [{ provider: "email" }, { provider: "azure" }]
  const errors = [], realError = console.error
  console.error = message => errors.push(message)
  try {
    const missing = callback(server, { admin: null })
    assert.equal(await missing.run(), "https://outclass.test/login?error=email-code-required&next=%2Fhome")
    assert.deepEqual(missing.calls, ["exchange", "signOut:local"])
    server.failures.link = true
    const failing = callback(server)
    assert.equal(await failing.run(), "https://outclass.test/login?error=email-code-required&next=%2Fhome")
    assert.ok(!failing.calls.includes("upsert"))
  } finally { console.error = realError }
  assert.equal(errors.length, 2)
  const { authenticationError } = load("lib/auth.ts")
  assert.match(authenticationError("email-code-required"), /code sent to your UVA email/)
})

test("a provider sign-in to an unfinished account with a second factor goes to normal sign-in unchanged", async () => {
  for (const factorsInSession of [true, false]) {
    const server = authServer({ factorsInSession })
    server.signUp("Earlier-Pass-1!")
    server.identities = [{ provider: "email" }, { provider: "azure" }]
    server.account.factors = [{ id: "f1", factor_type: "totp", status: "verified" }]
    server.sessions.add("other")
    const { calls, run } = callback(server)
    assert.equal(await run(), "https://outclass.test/login?error=two-step-required&next=%2Fhome")
    assert.deepEqual(calls, ["exchange", "signOut:local"])
    assert.equal(server.account.password, "Earlier-Pass-1!", "no password change")
    assert.equal(server.account.app_metadata.outclass_password_secured, undefined)
    assert.ok(server.sessions.has("other"), "no other sessions ended")
  }
  const { authenticationError } = load("lib/auth.ts")
  assert.match(authenticationError("two-step-required"), /two-step sign-in/)
})
