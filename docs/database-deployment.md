# Authoritative database and Storage deployment

**prisma/migrations is the only application-schema migration history.** Prisma also carries the corrective private-resume Storage patch. The unchanged Supabase remote snapshot is archived under supabase/archive for comparison, not execution. Supabase CLI migration replay is disabled in config.toml. database/attendance.sql is an obsolete reference design, not deployable schema; do not apply it. Do not run both histories, use db push to reconcile drift, reset an existing database, or blindly mark migrations applied.

## Existing installations: stop and reconcile first

1. Take a recoverable database backup and schema-only dump; record Storage bucket policies/settings separately. Use a restored staging copy. Preserve auth identities, object bytes, and application IDs.
2. Inspect both tracking tables, if present: public._prisma_migrations and supabase_migrations.schema_migrations. Inspect actual tables, constraints, enums, triggers, grants, policies and indexes. History entries alone are not evidence of an equivalent schema.
3. Compare the actual public schema with the committed Prisma baseline and each additive migration. The archived remote snapshot overlaps the baseline but is not equivalent: it contains multiple enum naming conventions and a public resume SELECT policy. Do not replay it or infer a baseline from its timestamp.
4. If Prisma history is already aligned, investigate failed/checksum-divergent migrations and review pending SQL before deployment. Never edit previously applied migrations to silence a checksum problem.
5. If application tables exist without a matching Prisma baseline, prepare a reviewed, installation-specific additive reconciliation plan on the restored copy. Preserve records and dependencies; do not cast/drop duplicate enums or recreate tables speculatively. Only after verifying the exact effects of a migration may an operator use prisma migrate resolve --applied for that migration. Marking an entire chain applied without checking every change is unsafe.
6. Compare counts/IDs and sensitive records before/after; run permission and Storage smoke tests. Then apply the same reviewed reconciliation to the intended database. The repository cannot determine live drift without inspecting that database.

After reconciliation, npm run db:deploy uses Prisma migrate deploy and rejects an active conflicting Supabase SQL history. The repository guard is not a remote drift detector or a baseline approval. Run prisma migrate status and inspect the reviewed plan first. Generate Prisma Client and deploy the application after the required migrations.

## Hosted migrations (production only)

There is no staging database (owner decision, 2026-11-09). A schema change is rehearsed on disposable PostgreSQL in the PR (`pnpm run test:migrations` and its tests), dry-run against production, then applied to production before the code that needs it is deployed. The production build's read-only schema check (`prebuild`) refuses to publish code whose columns are missing, so applying late blocks a release; it never breaks the live site.

**From GitHub Actions:** `.github/workflows/database-migrate.yml` (Actions → Database migrations → Run workflow) runs `prisma migrate deploy` against production, by hand only. Inputs: `ref` (the branch, tag or commit whose `prisma/migrations` to apply; default `main`) and `dry_run` (default on: lists pending migrations and applies nothing; it fails on a connection, credential, failed or divergent-history error). Runs queue behind each other and are never cancelled mid-migration. The job checks out the ref without credentials, installs without scripts, runs `scripts/check-migration-path.cjs`, shows `prisma migrate status`, applies, and confirms the status is current.

One-time owner setup (repository Settings → Environments): create `production`, add the secret `MIGRATION_DATABASE_URL` (the operator connection string in direct or session mode, not the transaction pooler; never commit it or paste it into chat), and enable **Required reviewers** with the owner. Every run then waits for that approval, which shows the run name ("Migrate production from <ref>").

**From an owner's machine:** with the operator connection in `DATABASE_URL` for that terminal only, run `npx prisma migrate status`, check that only the expected migrations are pending, then `npm run db:deploy` and `npx prisma migrate status` again.

Order for a schema change: merge-ready PR, dry run, apply (approve), then merge the PR (or redeploy `main` if it merged first).

### Who owns the tables

Since `20261127010000_postgres_owned_tables` the migration operator (`postgres`, the role behind `MIGRATION_DATABASE_URL` and the owner of `_prisma_migrations`) owns every application table, so migrations alter tables as their owner. The runtime role `outclass_production_app` owns nothing and has no DDL, `TRUNCATE`, `REFERENCES` or `TRIGGER`; it reads and writes rows through explicit grants and policies. Run migrations only as the ledger's owner: that migration refuses any other role, and a different operator would leave tables with mixed owners. Design, lock behaviour, verification queries and the emergency rollback (`scripts/db/rollback-postgres-owned-tables.sql`, not a migration, owner approval) are in [the ownership note](agent-ops/postgres-owned-tables-2026-11-27.md).

A migration that creates a table must, in the same file, enable row-level security, grant `outclass_production_app` only the commands the server needs, and add one permissive policy per command for that role (pattern: `20261118120000_meeting_check_in_pass`). Do not write `OWNER TO outclass_production_app`, and do not add a deny policy `TO PUBLIC`: the older `AS RESTRICTIVE FOR ALL TO PUBLIC USING (false)` pattern now blocks the runtime role as well, so name `anon, authenticated`. `tests/postgres-owned-tables.test.cjs` fails on both and on any table the runtime role cannot reach. Create the runtime role before the first deploy on a new installation.

If applying a migration fails, nothing has changed when the migration is a single transaction, but Prisma may leave an unfinished ledger row. The workflow then stops with `P3009` on every run, dry runs included, and has no step to clear it. From an owner's machine with the operator connection: check the schema is unchanged, run `npx prisma migrate resolve --rolled-back <migration name>`, confirm with `npx prisma migrate status`, then re-run the workflow.

## One-statement application save (`20261130120000_application_single_statement_save`)

`public.outclass_save_application(...)` lets `submitApplication` and `saveApplicationDraft` write in one round trip instead of an interactive transaction (utils/application-statement.ts). It is SECURITY INVOKER, pins `search_path`, sets `lock_timeout = 3s`, and is executable only by server roles: `outclass_production_app`, `outclass_web_runtime`, and every other non-browser role that can already INSERT and UPDATE `Application` (on Supabase that includes `service_role`, `postgres` and `supabase_admin`). For an INVOKER function that adds no capability: those roles can already write the same rows directly. PUBLIC, `anon` and `authenticated` are revoked, and the migration aborts if any of them can still execute it through another grantor's grant. The deadline, alumni gate and `submittedAt` use the database clock read after the locks. A cancel by the role's statement_timeout (57014) is reported with the busy wording. Either deploy order is safe: while the function is missing or not executable the action falls back to the interactive path (and stops trying for 60 s), so the code can ship before the migration. Preferred order: dry run, apply, then deploy. `OUTCLASS_APPLY_SINGLE_STATEMENT=off` forces the interactive path without a schema change. Support impersonation always uses the interactive path, which audits each write.

## Fresh installations

Provision PostgreSQL (and Supabase Auth/Storage if used). Use npm run db:deploy against an empty application schema, then npx prisma generate. Do not load the archived snapshot. Existing Supabase-managed auth/storage schemas are not replaced by Prisma.

## Private resumes and application attachments

20260928000000_private_resume_storage is an additive, idempotent patch. On Supabase it:
- makes the resumes bucket private, creating it if absent;
- drops the known resumes_select_public policy;
- adds a restrictive SELECT guard for PUBLIC, so another permissive policy cannot expose resumes to browser roles;
- permits authenticated owner-prefix INSERT and restricts broad INSERT policies to that ownership rule (superseded: `20261127000000_profile_storage_server_only` drops the owner-prefix INSERT policies).

Since `20261127000000_profile_storage_server_only`, resumes and headshots are server-only: `uploadProfileFile` checks the bytes, then signs and uploads with the server key, and a restrictive policy denies every browser-role read and write on both buckets (earlier owner-prefix INSERT policies are dropped). **Deploy the code before applying that migration**, the reverse of the usual order: the previous upload action signed with the owner's session, which the migration denies, so applying it first breaks every profile upload until the new code is live. The new code works before and after it. Downloads use service-role signing after live authorization, not browser Storage SELECT. Both upload and download code reject a public bucket. Existing profile downloads remain bound to the current saved resume; application downloads are separately bound to the current saved FILE_UPLOAD answer and application permissions.

On plain PostgreSQL without Storage the patch deliberately skips Storage, leaving application data unchanged. If Storage is provisioned later, run the same migration SQL directly as the Storage-owning deployment role (psql with ON_ERROR_STOP), then verify its effects; do not pretend a skipped Storage patch provisioned a bucket. It can also be used as a standalone emergency privacy patch on a divergent installation before schema reconciliation. This does not reconcile the application migration history. Do not use Prisma migrate deploy blindly on that installation.

Run supabase/task-submissions.sql for the separate private task bucket as described in tasks.md. It is an idempotent bucket provisioning script, not a competing public-schema history.

## Deployment verification

Vercel production builds automatically run the read-only schema check in `prebuild`, using the same runtime connection precedence as the app (`POSTGRES_PRISMA_URL`, then `DATABASE_URL`). Missing configuration, inaccessible tables/columns or database errors fail the build before the custom domain can advance. Preview/local/CI builds skip this production gate. For a deliberate manual check, run `npm run db:check-release` with `OUTCLASS_DATABASE_CHECK_URL` securely set to the intended runtime connection. The check executes no migrations and exposes no connection details. Check migration history separately using operator credentials; the bounded runtime role intentionally cannot read `_prisma_migrations`. See [the October 11 recovery plan](production-auth-recovery.md) for the repaired missing-schema incident and approval gates.

- Check resumes.public = false and headshots.public = false, and inspect pg_policies for the restrictive guards (`outclass_profile_files_server_only` covers every command on both buckets), including any legacy ALL/SELECT grants.
- Using real anon and authenticated tokens, direct resume listing/download must fail, including for the owner. Signed-upload issuance with a browser token must fail for resumes and headshots, for the owner as well as for anyone else; uploads through the app (web and native) must still work, because the server signs them.
- Authorized /api/resumes and /api/application-attachments reads must redirect to short-lived URLs. Deny outsiders, revoked memberships, draft reviewers, anonymous-round reviewers, guessed/old paths, and foreign application/question references.
- Repeat after Storage policy changes. Service-role signing bypasses RLS intentionally; secrets must remain server-only. Previously issued signed URLs remain usable until expiry (five minutes). Previously public downloaded/cached copies cannot be retracted by policy changes.
- Existing legacy external document URLs remain external links; the server does not fetch or sign them. Internal keys must belong to the applicant. Anonymous review continues withholding attachments.
- Local PGlite tests exercise permissive-policy coexistence and row access plus all application migrations. They do not replace real Supabase API/token smoke tests.

No deployment or remote schema reconciliation is implied by local validation. No destructive migration is supplied.
