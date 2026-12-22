import { createSupabaseAdminClient } from '../_shared/supabaseClients.ts';
import {
  createAttendanceReportsHandler,
  type ReportAttendanceRow,
  type ReportEmployee,
} from './handler.ts';

const supabaseAdmin = createSupabaseAdminClient();

const handler = createAttendanceReportsHandler({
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

  async listEmployees(employeeId?: string): Promise<ReportEmployee[]> {
    let query = supabaseAdmin
      .from('employees')
      .select('id, employee_code, full_name, is_active')
      .order('employee_code', { ascending: true });

    if (employeeId) {
      query = query.eq('id', employeeId);
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(`Employees lookup failed: ${error.message}`);
    }
    return data ?? [];
  },

  async listCompanyHolidayDates(startDate: string, endDate: string): Promise<string[]> {
    const { data, error } = await supabaseAdmin
      .from('company_holidays')
      .select('holiday_date')
      .gte('holiday_date', startDate)
      .lte('holiday_date', endDate);

    if (error) {
      throw new Error(`Holiday lookup failed: ${error.message}`);
    }
    return (data ?? []).map((row) => row.holiday_date);
  },

  async listAttendanceInRange(
    startDate: string,
    endDate: string,
    employeeId?: string
  ): Promise<ReportAttendanceRow[]> {
    let query = supabaseAdmin
      .from('attendance')
      .select('employee_id, attendance_date, status, is_late, is_admin_override, check_in')
      .gte('attendance_date', startDate)
      .lte('attendance_date', endDate);

    if (employeeId) {
      query = query.eq('employee_id', employeeId);
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(`Attendance lookup failed: ${error.message}`);
    }
    return (data ?? []) as ReportAttendanceRow[];
  },
});

Deno.serve(handler);
