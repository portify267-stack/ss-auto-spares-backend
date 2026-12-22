import { hashPin } from '../_shared/pinHash.ts';
import { createSupabaseAdminClient } from '../_shared/supabaseClients.ts';
import {
  createAdminEmployeesHandler,
  type InternalEmployeeRecord,
  type SafeEmployeeRecord,
} from './handler.ts';

const supabaseAdmin = createSupabaseAdminClient();

const handler = createAdminEmployeesHandler({
  allowedOrigins: Deno.env.get('ALLOWED_ORIGINS'),
  hashPin,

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

  async findEmployeeById(employeeId: string): Promise<InternalEmployeeRecord | null> {
    const { data, error } = await supabaseAdmin
      .from('employees')
      .select(
        'id, employee_code, full_name, is_active, shift_check_in, shift_check_out, auth_user_id, created_at, updated_at'
      )
      .eq('id', employeeId)
      .maybeSingle();

    if (error) {
      throw new Error(`Employee lookup failed: ${error.message}`);
    }

    return data ?? null;
  },

  async hasDuplicateEmployeeCode(code: string, excludeEmployeeId?: string): Promise<boolean> {
    let query = supabaseAdmin
      .from('employees')
      .select('id')
      .eq('employee_code', code)
      .limit(1);

    if (excludeEmployeeId) {
      query = query.neq('id', excludeEmployeeId);
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(`Employee code check failed: ${error.message}`);
    }

    return (data?.length ?? 0) > 0;
  },

  async hasDuplicateActiveName(fullName: string, excludeEmployeeId?: string): Promise<boolean> {
    const normalized = fullName.trim().toLowerCase();
    let query = supabaseAdmin
      .from('employees')
      .select('id, full_name')
      .eq('is_active', true);

    if (excludeEmployeeId) {
      query = query.neq('id', excludeEmployeeId);
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(`Active name check failed: ${error.message}`);
    }

    return (data ?? []).some((row) => row.full_name.trim().toLowerCase() === normalized);
  },

  async createAuthUser(email: string, password: string): Promise<string> {
    const { data, error } = await supabaseAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });

    if (error || !data?.user?.id) {
      throw new Error(`Auth user creation failed: ${error?.message ?? 'unknown error'}`);
    }

    return data.user.id;
  },

  async deleteAuthUser(authUserId: string): Promise<void> {
    const { error } = await supabaseAdmin.auth.admin.deleteUser(authUserId);
    if (error) {
      throw new Error(`Auth user deletion failed: ${error.message}`);
    }
  },

  async banAuthUser(authUserId: string, banDuration: '876000h' | 'none'): Promise<void> {
    const { error } = await supabaseAdmin.auth.admin.updateUserById(authUserId, {
      ban_duration: banDuration,
    });

    if (error) {
      throw new Error(`Auth user ban update failed: ${error.message}`);
    }
  },

  async provisionEmployeeRecords(input): Promise<string> {
    const { data, error } = await supabaseAdmin.rpc('provision_employee_records', {
      p_auth_user_id: input.authUserId,
      p_employee_code: input.employeeCode,
      p_full_name: input.fullName,
      p_pin_hash: input.pinHash,
      p_shift_check_in: input.shiftCheckIn,
      p_shift_check_out: input.shiftCheckOut,
    });

    if (error || !data) {
      throw error ?? new Error('Employee provisioning RPC failed');
    }

    return data as string;
  },

  async updateEmployeeDetails(employeeId, updates): Promise<SafeEmployeeRecord> {
    const { data, error } = await supabaseAdmin
      .from('employees')
      .update(updates)
      .eq('id', employeeId)
      .select(
        'id, employee_code, full_name, is_active, shift_check_in, shift_check_out, created_at, updated_at'
      )
      .single();

    if (error || !data) {
      throw error ?? new Error('Employee update failed');
    }

    return data;
  },

  async updateEmployeePinHash(employeeId: string, pinHash: string): Promise<void> {
    const { error } = await supabaseAdmin.rpc('update_employee_pin_hash', {
      p_employee_id: employeeId,
      p_pin_hash: pinHash,
    });

    if (error) {
      throw new Error(`PIN reset RPC failed: ${error.message}`);
    }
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
