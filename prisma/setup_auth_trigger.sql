-- Canonical sign-up trigger: auth.users AFTER INSERT -> public."User".
-- Production (OutClass 1.0) ran this without the app-review exception when read with pg_get_functiondef on
-- 2026-12-08; the exception is live only once the owner applies this file again.
-- Supabase Auth owns auth.users, so this file is applied by hand (see docs/database-reconciliation.md),
-- not by Prisma. It never rewrites a public."User" id: an email that already belongs to a different
-- public user is rejected for manual identity review.

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
DECLARE
  normalized_email text;
  existing_user_id text;
BEGIN
  -- Only the normal Auth sign-up path may run this.
  IF TG_RELID <> 'auth.users'::regclass OR TG_WHEN <> 'AFTER' OR TG_LEVEL <> 'ROW' OR TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'This function is only permitted for normal Auth signup';
  END IF;

  IF NEW.email IS NULL THEN
    RAISE EXCEPTION 'Email is required';
  END IF;

  -- Normalize, then restrict to @virginia.edu. The one exception is the app-store reviewer's exact
  -- address on our own domain (lib/app-review.ts); the server refuses it unless OUTCLASS_APP_REVIEW is on.
  normalized_email := lower(trim(NEW.email));

  IF normalized_email !~ '^[a-z0-9]+([._+-][a-z0-9]+)*@virginia\.edu$' AND normalized_email <> 'appreview@out-class.net' THEN
    RAISE EXCEPTION 'Only @virginia.edu email addresses are allowed';
  END IF;

  -- Email is not an identity key. Preserve public-only records and reject sign-up
  -- collisions rather than moving their primary key (and cascading relations).
  SELECT id INTO existing_user_id FROM public."User" WHERE lower(email) = normalized_email LIMIT 1;

  IF existing_user_id IS NOT NULL AND existing_user_id <> NEW.id::text THEN
    RAISE EXCEPTION 'Email belongs to a different public user; manual identity review required';
  END IF;

  -- Sync only the same Auth ID. The unique email constraint also rejects races.
  -- Never update public.User.id or create replacement credential storage.
  INSERT INTO public."User" (id, email, role, "createdAt")
  VALUES (NEW.id::text, normalized_email, 'STUDENT'::public."AppRole", COALESCE(NEW.created_at, now()))
  ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = '';

-- Firing a trigger does not check EXECUTE, so browser-facing roles get none
-- (as in migration 20261109130000_new_user_trigger_execute). Owner and service_role keep theirs.
REVOKE EXECUTE ON FUNCTION public.handle_new_user() FROM PUBLIC;
DO $grants$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE EXECUTE ON FUNCTION public.handle_new_user() FROM %I', r);
    END IF;
  END LOOP;
END
$grants$;

-- Drop trigger if it already exists to allow safe re-runs
DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;

-- AFTER INSERT: the new auth.users row must exist before public."User" references it.
CREATE TRIGGER on_auth_user_created
AFTER INSERT ON auth.users
FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();
