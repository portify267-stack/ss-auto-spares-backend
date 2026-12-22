-- Stage 8 Incremental Migration: Profile Insert Grant for Provisioning,
-- Atomic PIN Lockout & IP Rate-Limit Helpers, and Atomic Employee DB Provisioning.
--
-- IMPORTANT: Review carefully before executing. Do not run automatically.

BEGIN;

-- 1. Grant INSERT on public.profiles to service_role so admin-employees
--    can provision role = 'employee' rows during employee creation.
GRANT INSERT ON TABLE public.profiles TO service_role;

-- 2. IP-based rate-limit table in private schema (keyed by salted SHA-256 hash of client IP).
CREATE TABLE IF NOT EXISTS private.login_rate_limits (
  ip_hash text PRIMARY KEY,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  window_started_at timestamptz NOT NULL DEFAULT now(),
  blocked_until timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE private.login_rate_limits ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE private.login_rate_limits FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE private.login_rate_limits TO service_role;

-- 3. Atomic failed PIN attempt recorder (prevents parallel request race conditions).
--    Placed in public schema for PostgREST RPC access, but restricted exclusively to service_role.
CREATE OR REPLACE FUNCTION public.record_failed_pin_attempt(
  p_employee_id uuid,
  p_max_attempts integer DEFAULT 5,
  p_lockout_minutes integer DEFAULT 15
)
RETURNS TABLE (
  failed_attempts integer,
  locked_until timestamptz,
  is_locked boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_attempts integer;
  v_locked_until timestamptz;
BEGIN
  INSERT INTO private.employee_login_attempts (
    employee_id,
    failed_attempts,
    locked_until,
    last_attempt_at,
    updated_at
  )
  VALUES (
    p_employee_id,
    1,
    CASE WHEN p_max_attempts <= 1 THEN now() + make_interval(mins => p_lockout_minutes) ELSE NULL END,
    now(),
    now()
  )
  ON CONFLICT (employee_id) DO UPDATE
  SET
    failed_attempts = CASE
      WHEN private.employee_login_attempts.locked_until IS NOT NULL
           AND private.employee_login_attempts.locked_until > now()
        THEN private.employee_login_attempts.failed_attempts
      WHEN private.employee_login_attempts.locked_until IS NOT NULL
           AND private.employee_login_attempts.locked_until <= now()
        THEN 1
      ELSE private.employee_login_attempts.failed_attempts + 1
    END,
    locked_until = CASE
      WHEN private.employee_login_attempts.locked_until IS NOT NULL
           AND private.employee_login_attempts.locked_until > now()
        THEN private.employee_login_attempts.locked_until
      WHEN (
        CASE
          WHEN private.employee_login_attempts.locked_until IS NOT NULL
               AND private.employee_login_attempts.locked_until <= now()
            THEN 1
          ELSE private.employee_login_attempts.failed_attempts + 1
        END
      ) >= p_max_attempts
        THEN now() + make_interval(mins => p_lockout_minutes)
      ELSE NULL
    END,
    last_attempt_at = now(),
    updated_at = now()
  RETURNING
    private.employee_login_attempts.failed_attempts,
    private.employee_login_attempts.locked_until
  INTO v_attempts, v_locked_until;

  RETURN QUERY
  SELECT
    v_attempts,
    v_locked_until,
    (v_locked_until IS NOT NULL AND v_locked_until > now());
END;
$$;

REVOKE ALL ON FUNCTION public.record_failed_pin_attempt(uuid, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_failed_pin_attempt(uuid, integer, integer) TO service_role;

-- 4. Atomic IP rate-limit check & increment (restricted exclusively to service_role).
CREATE OR REPLACE FUNCTION public.check_and_increment_ip_rate_limit(
  p_ip_hash text,
  p_max_attempts integer DEFAULT 20,
  p_window_minutes integer DEFAULT 15
)
RETURNS TABLE (
  is_blocked boolean,
  blocked_until timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_blocked_until timestamptz;
BEGIN
  INSERT INTO private.login_rate_limits (
    ip_hash,
    attempt_count,
    window_started_at,
    blocked_until,
    updated_at
  )
  VALUES (
    p_ip_hash,
    1,
    now(),
    CASE WHEN p_max_attempts <= 1 THEN now() + make_interval(mins => p_window_minutes) ELSE NULL END,
    now()
  )
  ON CONFLICT (ip_hash) DO UPDATE
  SET
    attempt_count = CASE
      WHEN private.login_rate_limits.blocked_until IS NOT NULL
           AND private.login_rate_limits.blocked_until > now()
        THEN private.login_rate_limits.attempt_count
      WHEN private.login_rate_limits.window_started_at + make_interval(mins => p_window_minutes) <= now()
        THEN 1
      ELSE private.login_rate_limits.attempt_count + 1
    END,
    window_started_at = CASE
      WHEN private.login_rate_limits.blocked_until IS NOT NULL
           AND private.login_rate_limits.blocked_until > now()
        THEN private.login_rate_limits.window_started_at
      WHEN private.login_rate_limits.window_started_at + make_interval(mins => p_window_minutes) <= now()
        THEN now()
      ELSE private.login_rate_limits.window_started_at
    END,
    blocked_until = CASE
      WHEN private.login_rate_limits.blocked_until IS NOT NULL
           AND private.login_rate_limits.blocked_until > now()
        THEN private.login_rate_limits.blocked_until
      WHEN private.login_rate_limits.window_started_at + make_interval(mins => p_window_minutes) > now()
           AND (private.login_rate_limits.attempt_count + 1) >= p_max_attempts
        THEN now() + make_interval(mins => p_window_minutes)
      ELSE NULL
    END,
    updated_at = now()
  RETURNING private.login_rate_limits.blocked_until
  INTO v_blocked_until;

  RETURN QUERY
  SELECT
    (v_blocked_until IS NOT NULL AND v_blocked_until > now()),
    v_blocked_until;
END;
$$;

REVOKE ALL ON FUNCTION public.check_and_increment_ip_rate_limit(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_and_increment_ip_rate_limit(text, integer, integer) TO service_role;

-- 5. Atomic DB provisioning helper for employees (profiles + employees + employee_credentials
--    created in a single transaction after auth.users creation). Restricted to service_role.
CREATE OR REPLACE FUNCTION public.provision_employee_records(
  p_auth_user_id uuid,
  p_employee_code text,
  p_full_name text,
  p_pin_hash text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_employee_id uuid;
BEGIN
  IF p_auth_user_id IS NULL
     OR length(trim(COALESCE(p_employee_code, ''))) = 0
     OR length(trim(COALESCE(p_full_name, ''))) = 0
     OR length(trim(COALESCE(p_pin_hash, ''))) = 0 THEN
    RAISE EXCEPTION 'Invalid employee provisioning arguments';
  END IF;

  INSERT INTO public.profiles (id, role)
  VALUES (p_auth_user_id, 'employee');

  INSERT INTO public.employees (employee_code, full_name, auth_user_id, is_active)
  VALUES (trim(p_employee_code), trim(p_full_name), p_auth_user_id, true)
  RETURNING id INTO v_employee_id;

  INSERT INTO private.employee_credentials (employee_id, pin_hash)
  VALUES (v_employee_id, p_pin_hash);

  RETURN v_employee_id;
END;
$$;

REVOKE ALL ON FUNCTION public.provision_employee_records(uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.provision_employee_records(uuid, text, text, text) TO service_role;

-- 6. Service-role-only lookup for employee login (avoids exposing private schema to PostgREST).
CREATE OR REPLACE FUNCTION public.get_employee_login_context(
  p_normalized_name text
)
RETURNS TABLE (
  employee_id uuid,
  auth_user_id uuid,
  is_active boolean,
  pin_hash text,
  failed_attempts integer,
  locked_until timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RETURN QUERY
  SELECT
    e.id,
    e.auth_user_id,
    e.is_active,
    ec.pin_hash,
    COALESCE(ela.failed_attempts, 0),
    ela.locked_until
  FROM public.employees e
  LEFT JOIN private.employee_credentials ec ON ec.employee_id = e.id
  LEFT JOIN private.employee_login_attempts ela ON ela.employee_id = e.id
  WHERE lower(trim(e.full_name)) = lower(trim(p_normalized_name))
  ORDER BY e.is_active DESC, e.created_at DESC
  LIMIT 1;
END;
$$;

REVOKE ALL ON FUNCTION public.get_employee_login_context(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_employee_login_context(text) TO service_role;

-- 7. Service-role-only reset for failed PIN attempts (used on successful login & admin PIN reset).
CREATE OR REPLACE FUNCTION public.reset_pin_attempts(
  p_employee_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO private.employee_login_attempts (
    employee_id,
    failed_attempts,
    locked_until,
    last_attempt_at,
    updated_at
  )
  VALUES (p_employee_id, 0, NULL, now(), now())
  ON CONFLICT (employee_id) DO UPDATE
  SET
    failed_attempts = 0,
    locked_until = NULL,
    updated_at = now();
END;
$$;

REVOKE ALL ON FUNCTION public.reset_pin_attempts(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_pin_attempts(uuid) TO service_role;

-- 8. Service-role-only PIN hash update + lockout reset (used by admin-employees).
CREATE OR REPLACE FUNCTION public.update_employee_pin_hash(
  p_employee_id uuid,
  p_pin_hash text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO private.employee_credentials (employee_id, pin_hash, updated_at)
  VALUES (p_employee_id, p_pin_hash, now())
  ON CONFLICT (employee_id) DO UPDATE
  SET
    pin_hash = EXCLUDED.pin_hash,
    updated_at = now();

  PERFORM public.reset_pin_attempts(p_employee_id);
END;
$$;

REVOKE ALL ON FUNCTION public.update_employee_pin_hash(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_employee_pin_hash(uuid, text) TO service_role;

COMMIT;
