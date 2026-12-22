-- Stage 7 Migration 2: Active Employee Enforcement in RLS
-- and Unique Normalized Name Index for Active Employees.
--
-- IMPORTANT: Review carefully before executing. Do not run automatically.

BEGIN;

-- 1. Enforce is_active = true in employee self-read policies so deactivated
--    employees immediately lose Data API read access even before JWT expiry.
DROP POLICY IF EXISTS employee_read_own ON public.employees;
CREATE POLICY employee_read_own
  ON public.employees
  FOR SELECT
  TO authenticated
  USING (
    auth_user_id = (SELECT auth.uid())
    AND is_active = true
  );

DROP POLICY IF EXISTS attendance_read_own ON public.attendance;
CREATE POLICY attendance_read_own
  ON public.attendance
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.employees e
      WHERE e.id = attendance.employee_id
        AND e.auth_user_id = (SELECT auth.uid())
        AND e.is_active = true
    )
  );

-- 2. Prevent duplicate normalized names among active employees so
--    name + PIN login remains unambiguous.
CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_active_full_name_unique
  ON public.employees (lower(trim(full_name)))
  WHERE is_active = true;

COMMIT;
