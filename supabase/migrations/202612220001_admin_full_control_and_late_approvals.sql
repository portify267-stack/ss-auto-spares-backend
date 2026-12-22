-- Stage A Migration (Revised): Admin Full Control & Late Check-In Approval System
-- Non-destructive, additive migration preserving all existing tables, data, and RLS.
--
-- IMPORTANT: Review carefully before executing. Do not run automatically.

BEGIN;

-- 1. Track explicit admin overrides on public.attendance without breaking existing rows.
ALTER TABLE public.attendance
  ADD COLUMN IF NOT EXISTS is_admin_override boolean NOT NULL DEFAULT false;

-- 2. Grant service_role DELETE on public.attendance for audited Admin deletion of
--    incorrect attendance records. Client roles (anon/authenticated) remain read-only.
GRANT DELETE ON TABLE public.attendance TO service_role;

-- 3. Create public.late_check_in_approvals table for the Late Check-In Approval workflow.
--    Uses ON DELETE SET NULL on attendance_id so approval history is preserved if an
--    Admin deletes an incorrect attendance record.
CREATE TABLE IF NOT EXISTS public.late_check_in_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attendance_id uuid NULL UNIQUE REFERENCES public.attendance(id) ON DELETE SET NULL,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  attendance_date date NOT NULL,
  actual_check_in timestamptz NOT NULL,
  expected_check_in timestamptz NOT NULL,
  late_minutes integer NOT NULL CHECK (late_minutes >= 0),
  employee_reason text NULL,
  approval_status text NOT NULL DEFAULT 'pending'
    CHECK (approval_status IN ('pending', 'approved', 'rejected')),
  decided_by uuid NULL REFERENCES auth.users(id),
  admin_decision_note text NULL,
  decided_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_late_approvals_status_date
  ON public.late_check_in_approvals (approval_status, attendance_date DESC);

CREATE INDEX IF NOT EXISTS idx_late_approvals_employee_date
  ON public.late_check_in_approvals (employee_id, attendance_date DESC);

DROP TRIGGER IF EXISTS late_approvals_updated_at ON public.late_check_in_approvals;
CREATE TRIGGER late_approvals_updated_at
  BEFORE UPDATE ON public.late_check_in_approvals
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

-- 4. Enable RLS and apply least-privilege grants on public.late_check_in_approvals.
ALTER TABLE public.late_check_in_approvals ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.late_check_in_approvals FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN
  ON TABLE public.late_check_in_approvals FROM authenticated;
GRANT SELECT ON TABLE public.late_check_in_approvals TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.late_check_in_approvals TO service_role;

DROP POLICY IF EXISTS admin_read_all_late_approvals ON public.late_check_in_approvals;
CREATE POLICY admin_read_all_late_approvals
  ON public.late_check_in_approvals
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

DROP POLICY IF EXISTS employee_read_own_late_approvals ON public.late_check_in_approvals;
CREATE POLICY employee_read_own_late_approvals
  ON public.late_check_in_approvals
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.employees e
      WHERE e.id = late_check_in_approvals.employee_id
        AND e.auth_user_id = (SELECT auth.uid())
        AND e.is_active = true
    )
  );

-- 5. Atomic RPC for late check-in + pending late approval creation in ONE transaction.
--    Restricted exclusively to service_role; never callable by anon or authenticated.
CREATE OR REPLACE FUNCTION public.employee_check_in_with_late_approval(
  p_employee_id uuid,
  p_attendance_date date,
  p_check_in timestamptz,
  p_expected_check_in timestamptz,
  p_late_minutes integer,
  p_employee_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_is_active boolean;
  v_attendance public.attendance%ROWTYPE;
  v_approval public.late_check_in_approvals%ROWTYPE;
  v_clean_reason text;
BEGIN
  IF p_employee_id IS NULL OR p_attendance_date IS NULL OR p_check_in IS NULL OR p_expected_check_in IS NULL THEN
    RAISE EXCEPTION 'Invalid late check-in arguments';
  END IF;

  SELECT e.is_active
    INTO v_is_active
  FROM public.employees e
  WHERE e.id = p_employee_id;

  IF v_is_active IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Active employee account required' USING ERRCODE = '42501';
  END IF;

  v_clean_reason := NULLIF(left(trim(COALESCE(p_employee_reason, '')), 300), '');

  -- Both inserts execute inside the same transaction; any error rolls back both.
  INSERT INTO public.attendance (
    employee_id,
    attendance_date,
    status,
    check_in,
    is_late,
    is_admin_override
  )
  VALUES (
    p_employee_id,
    p_attendance_date,
    'present',
    p_check_in,
    true,
    false
  )
  RETURNING * INTO v_attendance;

  INSERT INTO public.late_check_in_approvals (
    attendance_id,
    employee_id,
    attendance_date,
    actual_check_in,
    expected_check_in,
    late_minutes,
    employee_reason,
    approval_status
  )
  VALUES (
    v_attendance.id,
    p_employee_id,
    p_attendance_date,
    p_check_in,
    p_expected_check_in,
    GREATEST(1, COALESCE(p_late_minutes, 1)),
    v_clean_reason,
    'pending'
  )
  RETURNING * INTO v_approval;

  RETURN jsonb_build_object(
    'attendance', to_jsonb(v_attendance),
    'lateApproval', to_jsonb(v_approval)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.employee_check_in_with_late_approval(uuid, date, timestamptz, timestamptz, integer, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.employee_check_in_with_late_approval(uuid, date, timestamptz, timestamptz, integer, text)
  TO service_role;

COMMIT;
