import { buildCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import { isValidPinFormat } from '../_shared/pinHash.ts';

export const GENERIC_LOGIN_ERROR = 'Invalid employee name or PIN.';
export const LOCKED_ERROR =
  'Account temporarily locked due to multiple failed attempts. Please try again later.';
export const RATE_LIMIT_ERROR = 'Too many login attempts. Please try again later.';

export interface EmployeeLoginContext {
  employee_id: string;
  auth_user_id: string | null;
  is_active: boolean;
  pin_hash: string | null;
  failed_attempts: number;
  locked_until: string | null;
}

export interface FailedAttemptResult {
  failed_attempts: number;
  locked_until: string | null;
  is_locked: boolean;
}

export interface IpRateLimitResult {
  is_blocked: boolean;
  blocked_until: string | null;
}

export interface GeneratedMagicLink {
  hashedToken: string;
  verificationType: string;
}

export interface AuthSessionTokens {
  access_token: string;
  refresh_token: string;
}

export interface AuthUserLookup {
  email: string | null;
  bannedUntil: string | null;
}

export interface AuditLogInput {
  actor_id: string | null;
  action: string;
  table_name: string;
  record_id: string | null;
  new_data?: Record<string, unknown>;
}

export interface EmployeeLoginDeps {
  allowedOrigins?: string;
  ipPepper: string;
  now?: () => Date;
  verifyPin: (pin: string, encodedHash: string) => Promise<boolean>;
  checkIpRateLimit: (ipHash: string) => Promise<IpRateLimitResult>;
  getEmployeeLoginContext: (normalizedName: string) => Promise<EmployeeLoginContext | null>;
  recordFailedPinAttempt: (employeeId: string) => Promise<FailedAttemptResult>;
  resetPinAttempts: (employeeId: string) => Promise<void>;
  getAuthUser: (authUserId: string) => Promise<AuthUserLookup | null>;
  generateMagicLink: (email: string) => Promise<GeneratedMagicLink>;
  verifyOtp: (hashedToken: string, verificationType: string) => Promise<AuthSessionTokens>;
  writeAuditLog: (entry: AuditLogInput) => Promise<void>;
}

export function extractClientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }

  const cfIp = req.headers.get('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;

  return 'unknown';
}

export async function hashClientIp(ip: string, pepper: string): Promise<string> {
  const encoded = new TextEncoder().encode(`${ip}:${pepper}`);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function isFutureTimestamp(isoTimestamp: string | null | undefined, now: Date): boolean {
  if (!isoTimestamp) return false;
  const parsed = Date.parse(isoTimestamp);
  return Number.isFinite(parsed) && parsed > now.getTime();
}

export function createEmployeeLoginHandler(deps: EmployeeLoginDeps) {
  const getNow = deps.now ?? (() => new Date());

  return async (req: Request): Promise<Response> => {
    const origin = req.headers.get('origin');

    if (req.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: buildCorsHeaders(origin, deps.allowedOrigins),
      });
    }

    if (req.method !== 'POST') {
      return jsonResponse({ error: 'Method not allowed.' }, 405, origin, deps.allowedOrigins);
    }

    let payload: unknown;
    try {
      payload = await req.json();
    } catch {
      return jsonResponse({ error: 'Invalid request body.' }, 400, origin, deps.allowedOrigins);
    }

    if (!payload || typeof payload !== 'object') {
      return jsonResponse({ error: 'Invalid request body.' }, 400, origin, deps.allowedOrigins);
    }

    try {
      const clientIp = extractClientIp(req);
      const ipHash = await hashClientIp(clientIp, deps.ipPepper);
      const rateLimit = await deps.checkIpRateLimit(ipHash);

      if (rateLimit.is_blocked) {
        await deps.writeAuditLog({
          actor_id: null,
          action: 'EMPLOYEE_LOGIN_RATE_LIMITED',
          table_name: 'private.login_rate_limits',
          record_id: null,
          new_data: { blocked_until: rateLimit.blocked_until },
        });
        return jsonResponse({ error: RATE_LIMIT_ERROR }, 429, origin, deps.allowedOrigins);
      }

      const body = payload as Record<string, unknown>;
      const rawName = typeof body.fullName === 'string' ? body.fullName.trim() : '';
      const rawPin = body.pin;

      if (rawName.length < 2 || rawName.length > 120 || !isValidPinFormat(rawPin)) {
        return jsonResponse({ error: GENERIC_LOGIN_ERROR }, 401, origin, deps.allowedOrigins);
      }

      const normalizedName = rawName.toLowerCase();
      const ctx = await deps.getEmployeeLoginContext(normalizedName);

      if (!ctx || !ctx.is_active || !ctx.auth_user_id || !ctx.pin_hash) {
        await deps.writeAuditLog({
          actor_id: ctx?.auth_user_id ?? null,
          action: 'EMPLOYEE_LOGIN_FAILED',
          table_name: 'public.employees',
          record_id: ctx?.employee_id ?? null,
          new_data: {
            reason: !ctx ? 'not_found' : !ctx.is_active ? 'inactive' : 'unlinked_or_no_pin',
          },
        });
        return jsonResponse({ error: GENERIC_LOGIN_ERROR }, 401, origin, deps.allowedOrigins);
      }

      const currentNow = getNow();
      if (isFutureTimestamp(ctx.locked_until, currentNow)) {
        await deps.writeAuditLog({
          actor_id: ctx.auth_user_id,
          action: 'EMPLOYEE_LOGIN_LOCKED',
          table_name: 'private.employee_login_attempts',
          record_id: ctx.employee_id,
          new_data: { locked_until: ctx.locked_until },
        });
        return jsonResponse({ error: LOCKED_ERROR }, 429, origin, deps.allowedOrigins);
      }

      const pinMatches = await deps.verifyPin(rawPin, ctx.pin_hash);
      if (!pinMatches) {
        const attemptResult = await deps.recordFailedPinAttempt(ctx.employee_id);
        await deps.writeAuditLog({
          actor_id: ctx.auth_user_id,
          action: 'EMPLOYEE_LOGIN_FAILED',
          table_name: 'private.employee_login_attempts',
          record_id: ctx.employee_id,
          new_data: {
            reason: 'invalid_pin',
            failed_attempts: attemptResult.failed_attempts,
            is_locked: attemptResult.is_locked,
          },
        });

        if (attemptResult.is_locked) {
          return jsonResponse({ error: LOCKED_ERROR }, 429, origin, deps.allowedOrigins);
        }

        return jsonResponse({ error: GENERIC_LOGIN_ERROR }, 401, origin, deps.allowedOrigins);
      }

      const authUser = await deps.getAuthUser(ctx.auth_user_id);
      if (!authUser || !authUser.email || isFutureTimestamp(authUser.bannedUntil, currentNow)) {
        await deps.writeAuditLog({
          actor_id: ctx.auth_user_id,
          action: 'EMPLOYEE_LOGIN_FAILED',
          table_name: 'auth.users',
          record_id: ctx.employee_id,
          new_data: { reason: 'auth_user_unavailable_or_banned' },
        });
        return jsonResponse({ error: GENERIC_LOGIN_ERROR }, 401, origin, deps.allowedOrigins);
      }

      const magicLink = await deps.generateMagicLink(authUser.email);
      const session = await deps.verifyOtp(magicLink.hashedToken, magicLink.verificationType);

      await deps.resetPinAttempts(ctx.employee_id);
      await deps.writeAuditLog({
        actor_id: ctx.auth_user_id,
        action: 'EMPLOYEE_LOGIN_SUCCESS',
        table_name: 'public.employees',
        record_id: ctx.employee_id,
      });

      return jsonResponse(
        {
          access_token: session.access_token,
          refresh_token: session.refresh_token,
        },
        200,
        origin,
        deps.allowedOrigins
      );
    } catch {
      return jsonResponse(
        { error: 'Unable to process login request right now. Please try again.' },
        500,
        origin,
        deps.allowedOrigins
      );
    }
  };
}
