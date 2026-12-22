-- Stage 7 Migration 1: Least-Privilege Grants, Default ACL Hardening,
-- Audit Logs Admin Read Policy, and Function search_path Hardening.
--
-- IMPORTANT: Review carefully before executing. Do not run automatically.

BEGIN;

-- 1. Remove all table privileges from anon on all five public tables.
REVOKE ALL ON TABLE
  public.profiles,
  public.employees,
  public.company_holidays,
  public.attendance,
  public.audit_logs
FROM anon;

-- 2. Remove all write and unnecessary table-level privileges (INSERT, UPDATE, DELETE,
--    TRUNCATE, REFERENCES, TRIGGER, MAINTAIN) from authenticated on all five public tables,
--    while explicitly preserving SELECT (governed by RLS policies).
--    All mutations must go through validated backend Edge Functions.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN
ON TABLE
  public.profiles,
  public.employees,
  public.company_holidays,
  public.attendance,
  public.audit_logs
FROM authenticated;

GRANT SELECT ON TABLE
  public.profiles,
  public.employees,
  public.company_holidays,
  public.attendance,
  public.audit_logs
TO authenticated;

-- 3. Strip unused Dxtm privileges from service_role on public tables before
--    applying exact least-privilege grants below.
REVOKE TRUNCATE, REFERENCES, TRIGGER, MAINTAIN
ON TABLE
  public.profiles,
  public.employees,
  public.company_holidays,
  public.attendance,
  public.audit_logs
FROM service_role;

-- 4. Harden default privileges for future tables created by postgres in public
--    so TRUNCATE/REFERENCES/TRIGGER/MAINTAIN are not auto-granted.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON TABLES
  FROM anon, authenticated, service_role;

-- 5. Grant exact least-privilege permissions required by Edge Functions (service_role).
--    DELETE is intentionally omitted on employees, attendance, profiles, and audit_logs.
GRANT SELECT ON TABLE public.profiles TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.employees TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.attendance TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_holidays TO service_role;
GRANT SELECT, INSERT ON TABLE public.audit_logs TO service_role;

-- 6. Allow authenticated admins to read public.audit_logs via RLS,
--    while keeping INSERT/UPDATE/DELETE blocked for anon and authenticated.
DROP POLICY IF EXISTS admin_read_audit_logs ON public.audit_logs;
CREATE POLICY admin_read_audit_logs
  ON public.audit_logs
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.profiles
      WHERE profiles.id = (SELECT auth.uid())
        AND profiles.role = 'admin'
    )
  );

-- 7. Harden public.set_updated_at() against search_path hijacking.
ALTER FUNCTION public.set_updated_at() SET search_path = '';

COMMIT;
