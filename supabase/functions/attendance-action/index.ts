import { createSupabaseAdminClient } from '../_shared/supabaseClients.ts';
import {
  createAttendanceActionHandler,
  type AttendanceRecord,
  type EmployeeIdentity,
  type LateApprovalRecord,
} from './handler.ts';

const supabaseAdmin = createSupabaseAdminClient();

const handler = createAttendanceActionHandler({
  allowedOrigins: Deno.env.get('ALLOWED_ORIGINS'),

  async getAuthUserIdFromJwt(jwt: string): Promise<string | null> {
    const { data, error } = await supabaseAdmin.auth.getUser(jwt);
    if (error || !data?.user?.id) {
      return null;
    }
    return data.user.id;
  },

  async getUserRole(userId: string): Promise<string | null> {
    const { data, error } = await supabaseAdmin
      .from('profiles')
      .select('role')
      .eq('id', userId)
      .maybeSingle();

    if (error || !data) {
      return null;
    }
    return data.role;
  },

  async getEmployeeByAuthUserId(userId: string): Promise<EmployeeIdentity | null> {
    const { data, error } = await supabaseAdmin
      .from('employees')
      .select('id, employee_code, full_name, is_active, shift_check_in, shift_check_out')
      .eq('auth_user_id', userId)
      .maybeSingle();

    if (error || !data) {
      return null;
    }
    return data;
  },

  async getCompanyHolidayName(isoDate: string): Promise<string | null> {
    const { data, error } = await supabaseAdmin
      .from('company_holidays')
      .select('holiday_name')
      .eq('holiday_date', isoDate)
      .maybeSingle();

    if (error) {
      throw new Error(`Holiday lookup failed: ${error.message}`);
    }
    return data?.holiday_name ?? null;
  },

  async getAttendanceForDate(
    employeeId: string,
    attendanceDate: string
  ): Promise<AttendanceRecord | null> {
    const { data, error } = await supabaseAdmin
      .from('attendance')
      .select(
        'id, employee_id, attendance_date, status, check_in, check_out, is_late, scheduled_check_in, scheduled_check_out, admin_note, created_at, updated_at'
      )
      .eq('employee_id', employeeId)
      .eq('attendance_date', attendanceDate)
      .maybeSingle();

    if (error) {
      throw new Error(`Attendance lookup failed: ${error.message}`);
    }
    return data ?? null;
  },

  async insertCheckIn({
    employeeId,
    attendanceDate,
    checkInIso,
    isLate,
    scheduledCheckIn,
    scheduledCheckOut,
  }): Promise<AttendanceRecord> {
    const { data, error } = await supabaseAdmin
      .from('attendance')
      .insert({
        employee_id: employeeId,
        attendance_date: attendanceDate,
        status: 'present',
        check_in: checkInIso,
        is_late: isLate,
        scheduled_check_in: scheduledCheckIn,
        scheduled_check_out: scheduledCheckOut,
      })
      .select(
        'id, employee_id, attendance_date, status, check_in, check_out, is_late, scheduled_check_in, scheduled_check_out, admin_note, created_at, updated_at'
      )
      .single();

    if (error || !data) {
      throw error ?? new Error('Check-in insert failed');
    }
    return data;
  },

  async checkInWithLateApproval({
    employeeId,
    attendanceDate,
    checkInIso,
    expectedCheckInIso,
    lateMinutes,
    employeeReason,
    scheduledCheckIn,
    scheduledCheckOut,
  }): Promise<{ attendance: AttendanceRecord; lateApproval: LateApprovalRecord }> {
    const { data, error } = await supabaseAdmin.rpc('employee_check_in_with_late_approval', {
      p_employee_id: employeeId,
      p_attendance_date: attendanceDate,
      p_check_in: checkInIso,
      p_expected_check_in: expectedCheckInIso,
      p_late_minutes: lateMinutes,
      p_employee_reason: employeeReason,
      p_scheduled_check_in: scheduledCheckIn,
      p_scheduled_check_out: scheduledCheckOut,
    });

    if (error || !data) {
      throw error ?? new Error('Atomic late check-in RPC failed');
    }

    const result = data as {
      attendance: AttendanceRecord;
      lateApproval: LateApprovalRecord;
    };
    return result;
  },

  async updateCheckOutIfUnset({ attendanceId, checkOutIso }): Promise<AttendanceRecord | null> {
    const { data, error } = await supabaseAdmin
      .from('attendance')
      .update({ check_out: checkOutIso })
      .eq('id', attendanceId)
      .not('check_in', 'is', null)
      .is('check_out', null)
      .select(
        'id, employee_id, attendance_date, status, check_in, check_out, is_late, scheduled_check_in, scheduled_check_out, admin_note, created_at, updated_at'
      )
      .maybeSingle();

    if (error) {
      throw new Error(`Check-out update failed: ${error.message}`);
    }
    return data ?? null;
  },

  async writeAuditLog(entry): Promise<void> {
    const { error } = await supabaseAdmin.from('audit_logs').insert({
      actor_id: entry.actor_id,
      action: entry.action,
      table_name: entry.table_name,
      record_id: entry.record_id,
      old_data: entry.old_data ?? null,
      new_data: entry.new_data ?? null,
    });

    if (error) {
      console.error('Audit log insert failed:', error.message);
    }
  },
});

Deno.serve(handler);
