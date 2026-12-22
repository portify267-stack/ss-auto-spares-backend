import { createSupabaseAdminClient } from '../_shared/supabaseClients.ts';
import {
  createAdminAttendanceHandler,
  type AdminAttendanceRecord,
  type AttendanceListFilters,
} from './handler.ts';

const supabaseAdmin = createSupabaseAdminClient();

const ATTENDANCE_SELECT =
  'id, employee_id, attendance_date, status, check_in, check_out, is_late, is_admin_override, scheduled_check_in, scheduled_check_out, admin_note, edited_by, created_at, updated_at, employee:employees(employee_code, full_name, is_active), late_approval:late_check_in_approvals(id, approval_status, late_minutes, employee_reason, admin_decision_note, decided_at)';

function normalizeAttendanceRow(raw: unknown): AdminAttendanceRecord {
  const row = raw as Record<string, unknown>;
  const rawApproval = row.late_approval;
  const lateApproval = Array.isArray(rawApproval)
    ? (rawApproval[0] ?? null)
    : (rawApproval ?? null);

  return {
    ...(row as unknown as AdminAttendanceRecord),
    late_approval: lateApproval as AdminAttendanceRecord['late_approval'],
  };
}

const handler = createAdminAttendanceHandler({
  allowedOrigins: Deno.env.get('ALLOWED_ORIGINS'),

  async getAuthUserIdFromJwt(jwt: string): Promise<string | null> {
    const { data, error } = await supabaseAdmin.auth.getUser(jwt);
    if (error || !data?.user?.id) {
      return null;
    }
    return data.user.id;
  },

  async isAdminUser(userId: string): Promise<boolean> {
    const { data, error } = await supabaseAdmin
      .from('profiles')
      .select('role')
      .eq('id', userId)
      .maybeSingle();

    if (error || !data) {
      return false;
    }
    return data.role === 'admin';
  },

  async employeeExists(employeeId: string): Promise<boolean> {
    const { data, error } = await supabaseAdmin
      .from('employees')
      .select('id')
      .eq('id', employeeId)
      .maybeSingle();

    if (error) {
      throw new Error(`Employee lookup failed: ${error.message}`);
    }
    return Boolean(data?.id);
  },

  async getEmployeeShift(
    employeeId: string
  ): Promise<{ shift_check_in: string; shift_check_out: string } | null> {
    const { data, error } = await supabaseAdmin
      .from('employees')
      .select('shift_check_in, shift_check_out')
      .eq('id', employeeId)
      .maybeSingle();

    if (error) {
      throw new Error(`Employee shift lookup failed: ${error.message}`);
    }
    return data ?? null;
  },

  async listAttendance(filters: AttendanceListFilters): Promise<AdminAttendanceRecord[]> {
    let query = supabaseAdmin
      .from('attendance')
      .select(ATTENDANCE_SELECT)
      .order('attendance_date', { ascending: false })
      .order('created_at', { ascending: false })
      .range(filters.offset, filters.offset + filters.limit - 1);

    if (filters.date) {
      query = query.eq('attendance_date', filters.date);
    }
    if (filters.dateFrom) {
      query = query.gte('attendance_date', filters.dateFrom);
    }
    if (filters.dateTo) {
      query = query.lte('attendance_date', filters.dateTo);
    }
    if (filters.employeeId) {
      query = query.eq('employee_id', filters.employeeId);
    }
    if (filters.status) {
      query = query.eq('status', filters.status);
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(`Attendance list failed: ${error.message}`);
    }

    return (data ?? []).map(normalizeAttendanceRow);
  },

  async findAttendanceById(attendanceId: string): Promise<AdminAttendanceRecord | null> {
    const { data, error } = await supabaseAdmin
      .from('attendance')
      .select(ATTENDANCE_SELECT)
      .eq('id', attendanceId)
      .maybeSingle();

    if (error) {
      throw new Error(`Attendance lookup failed: ${error.message}`);
    }
    return data ? normalizeAttendanceRow(data) : null;
  },

  async findAttendanceByEmployeeAndDate(
    employeeId: string,
    attendanceDate: string
  ): Promise<AdminAttendanceRecord | null> {
    const { data, error } = await supabaseAdmin
      .from('attendance')
      .select(ATTENDANCE_SELECT)
      .eq('employee_id', employeeId)
      .eq('attendance_date', attendanceDate)
      .maybeSingle();

    if (error) {
      throw new Error(`Attendance lookup failed: ${error.message}`);
    }
    return data ? normalizeAttendanceRow(data) : null;
  },

  async createAttendance(input): Promise<AdminAttendanceRecord> {
    const { data, error } = await supabaseAdmin
      .from('attendance')
      .insert(input)
      .select(ATTENDANCE_SELECT)
      .single();

    if (error || !data) {
      throw error ?? new Error('Attendance create failed');
    }
    return normalizeAttendanceRow(data);
  },

  async updateAttendance(attendanceId, input): Promise<AdminAttendanceRecord> {
    const { data, error } = await supabaseAdmin
      .from('attendance')
      .update(input)
      .eq('id', attendanceId)
      .select(ATTENDANCE_SELECT)
      .single();

    if (error || !data) {
      throw error ?? new Error('Attendance update failed');
    }
    return normalizeAttendanceRow(data);
  },

  async deleteAttendance(attendanceId: string): Promise<void> {
    const { error } = await supabaseAdmin
      .from('attendance')
      .delete()
      .eq('id', attendanceId);

    if (error) {
      throw new Error(`Attendance delete failed: ${error.message}`);
    }
  },

  async writeAuditLog(entry): Promise<void> {
    const { error } = await supabaseAdmin.from('audit_logs').insert({
      actor_id: entry.actor_id,
      action: entry.action,
      table_name: entry.table_name,
      record_id: entry.record_id,
      old_data: entry.old_data ?? null,
      new_data: entry.new_data,
    });

    if (error) {
      console.error('Audit log insert failed:', error.message);
    }
  },
});

Deno.serve(handler);
