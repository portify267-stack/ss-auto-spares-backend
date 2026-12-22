-- Stage 21 Migration: Individual Employee Shift Timing & Historical Shift Snapshots
-- Non-destructive, additive migration preserving all existing employees, attendance,
-- late approvals, RLS policies, and audit logs.
--
-- IMPORTANT: Review carefully before executing. Do not run automatically.

BEGIN;

-- 1. Add individual shift timing columns to public.employees.
--    Existing rows receive safe defaults matching the prior 08:30 AM – 09:30 PM policy.
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS shift_check_in time NOT NULL DEFAULT '08:30:00'::time,
  ADD COLUMN IF NOT EXISTS shift_check_out time NOT NULL DEFAULT '21:30:00'::time;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'employees_shift_times_valid'
      AND conrelid = 'public.employees'::regclass
  ) THEN
    ALTER TABLE public.employees
      ADD CONSTRAINT employees_shift_times_valid
      CHECK (shift_check_in <> shift_check_out);
  END IF;
END;
$$;

-- 2. Add historical shift snapshot columns to public.attendance so editing an
--    employee's future shift never alters past attendance records or reports.
ALTER TABLE public.attendance
  ADD COLUMN IF NOT EXISTS scheduled_check_in time NULL,
  ADD COLUMN IF NOT EXISTS scheduled_check_out time NULL;

UPDATE public.attendance
SET
  scheduled_check_in = COALESCE(scheduled_check_in, '08:30:00'::time),
  scheduled_check_out = COALESCE(scheduled_check_out, '21:30:00'::time)
WHERE scheduled_check_in IS NULL OR scheduled_check_out IS NULL;

-- 3. Update public.provision_employee_records to accept and validate shift timings.
DROP FUNCTION IF EXISTS public.provision_employee_records(uuid, text, text, text);

CREATE OR REPLACE FUNCTION public.provision_employee_records(
  p_auth_user_id uuid,
  p_employee_code text,
  p_full_name text,
  p_pin_hash text,
  p_shift_check_in time DEFAULT '08:30:00'::time,
  p_shift_check_out time DEFAULT '21:30:00'::time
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
     OR length(trim(COALESCE(p_pin_hash, ''))) = 0
     OR p_shift_check_in IS NULL
     OR p_shift_check_out IS NULL THEN
    RAISE EXCEPTION 'Invalid employee provisioning arguments';
  END IF;

  IF p_shift_check_in = p_shift_check_out THEN
    RAISE EXCEPTION 'Shift check-in and check-out times cannot be identical';
  END IF;

  INSERT INTO public.profiles (id, role)
  VALUES (p_auth_user_id, 'employee');

  INSERT INTO public.employees (
    employee_code,
    full_name,
    auth_user_id,
    is_active,
    shift_check_in,
    shift_check_out
  )
  VALUES (
    trim(p_employee_code),
    trim(p_full_name),
    p_auth_user_id,
    true,
    p_shift_check_in,
    p_shift_check_out
  )
  RETURNING id INTO v_employee_id;

  INSERT INTO private.employee_credentials (employee_id, pin_hash)
  VALUES (v_employee_id, p_pin_hash);

  RETURN v_employee_id;
END;
$$;

REVOKE ALL ON FUNCTION public.provision_employee_records(uuid, text, text, text, time, time)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.provision_employee_records(uuid, text, text, text, time, time)
  TO service_role;

-- 4. Update public.employee_check_in_with_late_approval to snapshot the employee's
--    assigned shift timings atomically on the attendance record.
DROP FUNCTION IF EXISTS public.employee_check_in_with_late_approval(uuid, date, timestamptz, timestamptz, integer, text);

CREATE OR REPLACE FUNCTION public.employee_check_in_with_late_approval(
  p_employee_id uuid,
  p_attendance_date date,
  p_check_in timestamptz,
  p_expected_check_in timestamptz,
  p_late_minutes integer,
  p_employee_reason text DEFAULT NULL,
  p_scheduled_check_in time DEFAULT NULL,
  p_scheduled_check_out time DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_emp RECORD;
  v_attendance public.attendance%ROWTYPE;
  v_approval public.late_check_in_approvals%ROWTYPE;
  v_clean_reason text;
BEGIN
  IF p_employee_id IS NULL OR p_attendance_date IS NULL OR p_check_in IS NULL OR p_expected_check_in IS NULL THEN
    RAISE EXCEPTION 'Invalid late check-in arguments';
  END IF;

  SELECT e.is_active, e.shift_check_in, e.shift_check_out
    INTO v_emp
  FROM public.employees e
  WHERE e.id = p_employee_id;

  IF v_emp.is_active IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Active employee account required' USING ERRCODE = '42501';
  END IF;

  v_clean_reason := NULLIF(left(trim(COALESCE(p_employee_reason, '')), 300), '');

  INSERT INTO public.attendance (
    employee_id,
    attendance_date,
    status,
    check_in,
    is_late,
    is_admin_override,
    scheduled_check_in,
    scheduled_check_out
  )
  VALUES (
    p_employee_id,
    p_attendance_date,
    'present',
    p_check_in,
    true,
    false,
    COALESCE(p_scheduled_check_in, v_emp.shift_check_in),
    COALESCE(p_scheduled_check_out, v_emp.shift_check_out)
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

REVOKE ALL ON FUNCTION public.employee_check_in_with_late_approval(uuid, date, timestamptz, timestamptz, integer, text, time, time)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.employee_check_in_with_late_approval(uuid, date, timestamptz, timestamptz, integer, text, time, time)
  TO service_role;

COMMIT;
