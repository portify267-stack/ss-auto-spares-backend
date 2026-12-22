import type { EmailOtpType } from 'npm:@supabase/supabase-js@2';
import { verifyPin } from '../_shared/pinHash.ts';
import {
  createSupabaseAdminClient,
  createSupabaseAnonClient,
  getRequiredEnv,
} from '../_shared/supabaseClients.ts';
import {
  createEmployeeLoginHandler,
  type EmployeeLoginContext,
  type FailedAttemptResult,
  type IpRateLimitResult,
} from './handler.ts';

const MAX_PIN_ATTEMPTS = 5;
const PIN_LOCKOUT_MINUTES = 15;
const MAX_IP_ATTEMPTS = 20;
const IP_WINDOW_MINUTES = 15;

const supabaseAdmin = createSupabaseAdminClient();
const supabaseAnon = createSupabaseAnonClient();

const handler = createEmployeeLoginHandler({
  allowedOrigins: Deno.env.get('ALLOWED_ORIGINS'),
  ipPepper: getRequiredEnv('IP_RATE_LIMIT_PEPPER'),
  verifyPin,

  async checkIpRateLimit(ipHash: string): Promise<IpRateLimitResult> {
    const { data, error } = await supabaseAdmin.rpc('check_and_increment_ip_rate_limit', {
      p_ip_hash: ipHash,
      p_max_attempts: MAX_IP_ATTEMPTS,
      p_window_minutes: IP_WINDOW_MINUTES,
    });

    if (error) {
      throw new Error(`IP rate limit RPC failed: ${error.message}`);
    }

    const row = Array.isArray(data) ? data[0] : data;
    return {
      is_blocked: Boolean(row?.is_blocked),
      blocked_until: row?.blocked_until ?? null,
    };
  },

  async getEmployeeLoginContext(normalizedName: string): Promise<EmployeeLoginContext | null> {
    const { data, error } = await supabaseAdmin.rpc('get_employee_login_context', {
      p_normalized_name: normalizedName,
    });

    if (error) {
      throw new Error(`Employee lookup RPC failed: ${error.message}`);
    }

    const row = Array.isArray(data) ? data[0] : data;
    return row ?? null;
  },

  async recordFailedPinAttempt(employeeId: string): Promise<FailedAttemptResult> {
    const { data, error } = await supabaseAdmin.rpc('record_failed_pin_attempt', {
      p_employee_id: employeeId,
      p_max_attempts: MAX_PIN_ATTEMPTS,
      p_lockout_minutes: PIN_LOCKOUT_MINUTES,
    });

    if (error) {
      throw new Error(`Record failed attempt RPC failed: ${error.message}`);
    }

    const row = Array.isArray(data) ? data[0] : data;
    return {
      failed_attempts: Number(row?.failed_attempts ?? 0),
      locked_until: row?.locked_until ?? null,
      is_locked: Boolean(row?.is_locked),
    };
  },

  async resetPinAttempts(employeeId: string): Promise<void> {
    const { error } = await supabaseAdmin.rpc('reset_pin_attempts', {
      p_employee_id: employeeId,
    });

    if (error) {
      throw new Error(`Reset PIN attempts RPC failed: ${error.message}`);
    }
  },

  async getAuthUser(authUserId: string) {
    const { data, error } = await supabaseAdmin.auth.admin.getUserById(authUserId);
    if (error || !data?.user) {
      return null;
    }

    return {
      email: data.user.email ?? null,
      bannedUntil:
        (data.user as { banned_until?: string | null }).banned_until ?? null,
    };
  },

  async generateMagicLink(email: string) {
    const { data, error } = await supabaseAdmin.auth.admin.generateLink({
      type: 'magiclink',
      email,
    });

    if (error || !data?.properties?.hashed_token || !data?.properties?.verification_type) {
      throw new Error(`generateLink failed: ${error?.message ?? 'missing token properties'}`);
    }

    return {
      hashedToken: data.properties.hashed_token,
      verificationType: data.properties.verification_type,
    };
  },

  async verifyOtp(hashedToken: string, verificationType: string) {
    const { data, error } = await supabaseAnon.auth.verifyOtp({
      token_hash: hashedToken,
      type: verificationType as EmailOtpType,
    });

    if (error || !data?.session?.access_token || !data?.session?.refresh_token) {
      throw new Error(`verifyOtp failed: ${error?.message ?? 'missing session'}`);
    }

    return {
      access_token: data.session.access_token,
      refresh_token: data.session.refresh_token,
    };
  },

  async writeAuditLog(entry) {
    const { error } = await supabaseAdmin.from('audit_logs').insert({
      actor_id: entry.actor_id,
      action: entry.action,
      table_name: entry.table_name,
      record_id: entry.record_id,
      new_data: entry.new_data ?? null,
    });

    if (error) {
      console.error('Audit log insert failed:', error.message);
    }
  },
});

Deno.serve(handler);
