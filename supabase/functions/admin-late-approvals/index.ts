import { createSupabaseAdminClient } from '../_shared/supabaseClients.ts';
import {
  createAdminLateApprovalsHandler,
  type LateApprovalFilters,
  type LateApprovalItem,
} from './handler.ts';

const supabaseAdmin = createSupabaseAdminClient();

const APPROVAL_SELECT =
  'id, attendance_id, employee_id, attendance_date, actual_check_in, expected_check_in, late_minutes, employee_reason, approval_status, decided_by, admin_decision_note, decided_at, created_at, updated_at, employee:employees(employee_code, full_name, is_active), attendance:attendance(status, is_late, check_out)';

const handler = createAdminLateApprovalsHandler({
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

  async listLateApprovals(filters: LateApprovalFilters): Promise<LateApprovalItem[]> {
    let query = supabaseAdmin
      .from('late_check_in_approvals')
      .select(APPROVAL_SELECT)
      .order('attendance_date', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(200);

    if (filters.approvalStatus) {
      query = query.eq('approval_status', filters.approvalStatus);
    }
    if (filters.employeeId) {
      query = query.eq('employee_id', filters.employeeId);
    }
    if (filters.date) {
      query = query.eq('attendance_date', filters.date);
    }
    if (filters.dateFrom) {
      query = query.gte('attendance_date', filters.dateFrom);
    }
    if (filters.dateTo) {
      query = query.lte('attendance_date', filters.dateTo);
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(`Late approvals list failed: ${error.message}`);
    }

    return (data ?? []) as unknown as LateApprovalItem[];
  },

  async findLateApprovalById(approvalId: string): Promise<LateApprovalItem | null> {
    const { data, error } = await supabaseAdmin
      .from('late_check_in_approvals')
      .select(APPROVAL_SELECT)
      .eq('id', approvalId)
      .maybeSingle();

    if (error) {
      throw new Error(`Late approval lookup failed: ${error.message}`);
    }
    return (data as unknown as LateApprovalItem) ?? null;
  },

  async updateLateApprovalDecision(approvalId, input): Promise<LateApprovalItem | null> {
    const { data, error } = await supabaseAdmin
      .from('late_check_in_approvals')
      .update(input)
      .eq('id', approvalId)
      .eq('approval_status', 'pending')
      .select(APPROVAL_SELECT)
      .maybeSingle();

    if (error) {
      throw error;
    }
    return data ? (data as unknown as LateApprovalItem) : null;
  },

  async writeAuditLog(entry): Promise<void> {
    const { error } = await supabaseAdmin.from('audit_logs').insert({
      actor_id: entry.actor_id,
      action: entry.action,
      table_name: entry.table_name,
      record_id: entry.record_id,
      old_data: entry.old_data,
      new_data: entry.new_data,
    });

    if (error) {
      console.error('Audit log insert failed:', error.message);
    }
  },
});

Deno.serve(handler);
