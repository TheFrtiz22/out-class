# Moving production from us-west-2 to us-east-1

> **Done 2026-12-04.** Production moved to `nwjrfutbhqgrvwffzmqa` (us-east-1) and `iad1`.
> Lessons for next time:
> - Production connects as **`postgres`**, not `outclass_production_app`. `scripts/check-release-database.cjs` requires it, and the app reads `auth.sessions`. Build the Vercel database values with `write-postgres-vars.sh`. `set-app-password.sh` only sets the unused app role.
> - A plain restore picks up the new project's default `anon`/`authenticated` grants on every table. Revoke them, and the matching default privileges, to match production before switching.
> - The Management API returns Auth secrets in a transformed form. Re-enter the SMTP password and CAPTCHA secret by hand.

Supabase can't change a project's region in place, so production is copied into a new
project in East US (N. Virginia). The Vercel functions move from `pdx1` (Portland) to
`iad1` (Washington, D.C.) at the same moment, so app and database sit next to each other.

Old project: `htlgjluegmdwfjkzzwic` (us-west-2). It stays untouched and is only paused
after the new one has run cleanly for two weeks.

What users notice: everyone is signed out once. Passwords, profiles, applications and files carry over.

## 1. Create the new project (dashboard)

- New project in the OutClass org, name `OutClass`, region **East US (North Virginia)**.
- Generate a strong database password and keep it in your password manager.
- Settings to match the old project: compute size, SSL enforcement, network restrictions,
  Data API exposed schemas, backups. Claude checks these with you.

## 2. Copy the database (Terminal, about 2 minutes)

```bash
brew install postgresql@17      # once
bash scripts/region-move/copy-database.sh
```

You need both projects' Session pooler strings (Connect button, Session pooler tab) with the
database password filled in. If you don't know the old project's postgres password, reset it under
Database > Settings. The site doesn't use that login, so resetting it doesn't affect anything.

The script copies the schema, all `public` data and the user accounts, checks that row counts
match, gives the app role (`outclass_production_app`) a new password, and saves the new Vercel
database values to `~/outclass-region-move/vercel-production-db-vars.txt`.

Then Claude re-creates the sign-up trigger and the 15 storage policies on the new project and
compares the schemas.

## 3. Copy Storage files

```bash
bash scripts/region-move/copy-storage.sh
```

## 4. Copy Auth settings

```bash
bash scripts/region-move/copy-auth-config.sh
```

Re-enter any secrets it lists (usually the Resend SMTP password and the Turnstile secret), then
turn CAPTCHA back on.

## 5. Switch over

1. Supabase dashboard (new project) > Settings > Integrations > Vercel: connect `out-class`. This
   updates `NEXT_PUBLIC_SUPABASE_URL` and the publishable and secret keys. Then disconnect the old project.
2. In Vercel, replace the five Production database variables with the values from
   `vercel-production-db-vars.txt`.
3. Merge the region PR (`vercel.json`: `pdx1` → `iad1`). That deploy picks up the new variables.
4. Claude runs smoke checks: home, login, sign-up email, apply flow, file upload, crons.
5. Delete `~/outclass-region-move` and revoke the personal access token.

## Rolling back

Until the old project is paused, rolling back means putting the old Vercel variables back and
redeploying the previous production build. Anything written to the new project in the meantime
would have to be copied back, so decide within the first hour.
