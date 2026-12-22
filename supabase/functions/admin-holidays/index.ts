import { createSupabaseAdminClient } from '../_shared/supabaseClients.ts';
import { createAdminHolidaysHandler, type CompanyHolidayRecord } from './handler.ts';

const supabaseAdmin = createSupabaseAdminClient();

const HOLIDAY_SELECT = 'id, holiday_date, holiday_name, created_by, created_at';

const handler = createAdminHolidaysHandler({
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

  async listHolidays(year?: number): Promise<CompanyHolidayRecord[]> {
    let query = supabaseAdmin
      .from('company_holidays')
      .select(HOLIDAY_SELECT)
      .order('holiday_date', { ascending: true });

    if (year !== undefined) {
      query = query.gte('holiday_date', `${year}-01-01`).lte('holiday_date', `${year}-12-31`);
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(`Holiday list failed: ${error.message}`);
    }

    return data ?? [];
  },

  async findHolidayById(holidayId: string): Promise<CompanyHolidayRecord | null> {
    const { data, error } = await supabaseAdmin
      .from('company_holidays')
      .select(HOLIDAY_SELECT)
      .eq('id', holidayId)
      .maybeSingle();

    if (error) {
      throw new Error(`Holiday lookup failed: ${error.message}`);
    }
    return data ?? null;
  },

  async hasDuplicateHolidayDate(holidayDate: string, excludeHolidayId?: string): Promise<boolean> {
    let query = supabaseAdmin
      .from('company_holidays')
      .select('id')
      .eq('holiday_date', holidayDate)
      .limit(1);

    if (excludeHolidayId) {
      query = query.neq('id', excludeHolidayId);
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(`Holiday duplicate check failed: ${error.message}`);
    }

    return (data?.length ?? 0) > 0;
  },

  async createHoliday(input): Promise<CompanyHolidayRecord> {
    const { data, error } = await supabaseAdmin
      .from('company_holidays')
      .insert(input)
      .select(HOLIDAY_SELECT)
      .single();

    if (error || !data) {
      throw error ?? new Error('Holiday create failed');
    }
    return data;
  },

  async updateHoliday(holidayId, updates): Promise<CompanyHolidayRecord> {
    const { data, error } = await supabaseAdmin
      .from('company_holidays')
      .update(updates)
      .eq('id', holidayId)
      .select(HOLIDAY_SELECT)
      .single();

    if (error || !data) {
      throw error ?? new Error('Holiday update failed');
    }
    return data;
  },

  async deleteHoliday(holidayId: string): Promise<void> {
    const { error } = await supabaseAdmin
      .from('company_holidays')
      .delete()
      .eq('id', holidayId);

    if (error) {
      throw new Error(`Holiday delete failed: ${error.message}`);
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
