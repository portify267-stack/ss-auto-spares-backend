import { buildCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import { normalizeTimeOfDay } from '../_shared/dates.ts';
import { isValidPinFormat } from '../_shared/pinHash.ts';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMPLOYEE_CODE_PATTERN = /^[A-Za-z0-9_-]{2,32}$/;

export interface SafeEmployeeRecord {
  id: string;
  employee_code: string;
  full_name: string;
  is_active: boolean;
  shift_check_in: string;
  shift_check_out: string;
  created_at: string;
  updated_at: string;
}

export interface InternalEmployeeRecord extends SafeEmployeeRecord {
  auth_user_id: string | null;
}

export interface AdminAuditLogInput {
  actor_id: string;
  action: string;
  table_name: string;
  record_id: string | null;
  old_data?: Record<string, unknown> | null;
  new_data?: Record<string, unknown> | null;
}

export interface AdminEmployeesDeps {
  allowedOrigins?: string;
  getAuthUserIdFromJwt: (jwt: string) => Promise<string | null>;
  isAdminUser: (userId: string) => Promise<boolean>;
  hashPin: (pin: string) => Promise<string>;
  findEmployeeById: (employeeId: string) => Promise<InternalEmployeeRecord | null>;
  hasDuplicateEmployeeCode: (code: string, excludeEmployeeId?: string) => Promise<boolean>;
  hasDuplicateActiveName: (fullName: string, excludeEmployeeId?: string) => Promise<boolean>;
  createAuthUser: (email: string, password: string) => Promise<string>;
  deleteAuthUser: (authUserId: string) => Promise<void>;
  banAuthUser: (authUserId: string, banDuration: '876000h' | 'none') => Promise<void>;
  provisionEmployeeRecords: (input: {
    authUserId: string;
    employeeCode: string;
    fullName: string;
    pinHash: string;
    shiftCheckIn: string;
    shiftCheckOut: string;
  }) => Promise<string>;
  updateEmployeeDetails: (
    employeeId: string,
    updates: {
      employee_code?: string;
      full_name?: string;
      is_active?: boolean;
      shift_check_in?: string;
      shift_check_out?: string;
    }
  ) => Promise<SafeEmployeeRecord>;
  updateEmployeePinHash: (employeeId: string, pinHash: string) => Promise<void>;
  writeAuditLog: (entry: AdminAuditLogInput) => Promise<void>;
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.get('authorization');
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? null;
}

function generateRandomPassword(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function buildInternalEmployeeEmail(): string {
  return `emp.${crypto.randomUUID()}@internal.ssautospares.local`;
}

function isUniqueViolationError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const maybeCode = (error as { code?: string }).code;
  const maybeMessage = (error as { message?: string }).message ?? '';
  return maybeCode === '23505' || maybeMessage.toLowerCase().includes('duplicate key');
}

export function createAdminEmployeesHandler(deps: AdminEmployeesDeps) {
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

    // 1. Validate JWT and verify admin role server-side on every request.
    const token = extractBearerToken(req);
    if (!token) {
      return jsonResponse({ error: 'Authentication required.' }, 401, origin, deps.allowedOrigins);
    }

    const adminUserId = await deps.getAuthUserIdFromJwt(token);
    if (!adminUserId) {
      return jsonResponse({ error: 'Invalid or expired session.' }, 401, origin, deps.allowedOrigins);
    }

    const isAdmin = await deps.isAdminUser(adminUserId);
    if (!isAdmin) {
      return jsonResponse({ error: 'Forbidden: admin access required.' }, 403, origin, deps.allowedOrigins);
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

    const body = payload as Record<string, unknown>;
    const action = typeof body.action === 'string' ? body.action.trim() : '';

    try {
      switch (action) {
        case 'create': {
          const employeeCode =
            typeof body.employeeCode === 'string' ? body.employeeCode.trim() : '';
          const fullName = typeof body.fullName === 'string' ? body.fullName.trim() : '';
          const pin = body.pin;
          const shiftCheckIn = normalizeTimeOfDay(body.shiftCheckIn);
          const shiftCheckOut = normalizeTimeOfDay(body.shiftCheckOut);

          if (!EMPLOYEE_CODE_PATTERN.test(employeeCode)) {
            return jsonResponse(
              {
                error:
                  'Employee code must be 2–32 characters using letters, numbers, hyphens, or underscores.',
              },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          if (fullName.length < 2 || fullName.length > 120) {
            return jsonResponse(
              { error: 'Full name must be between 2 and 120 characters.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          if (!isValidPinFormat(pin)) {
            return jsonResponse(
              { error: 'PIN must be exactly 4 numeric digits.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          if (!shiftCheckIn || !shiftCheckOut) {
            return jsonResponse(
              { error: 'Valid regular check-in and check-out times (HH:MM) are required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          if (shiftCheckIn === shiftCheckOut) {
            return jsonResponse(
              { error: 'Regular check-in time and check-out time cannot be identical.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          if (await deps.hasDuplicateEmployeeCode(employeeCode)) {
            return jsonResponse(
              { error: 'An employee with this employee code already exists.' },
              409,
              origin,
              deps.allowedOrigins
            );
          }

          if (await deps.hasDuplicateActiveName(fullName)) {
            return jsonResponse(
              { error: 'An active employee with this full name already exists.' },
              409,
              origin,
              deps.allowedOrigins
            );
          }

          // Hash PIN before creating Auth user so hashing failures abort cleanly.
          const pinHash = await deps.hashPin(pin);
          const authUserId = await deps.createAuthUser(
            buildInternalEmployeeEmail(),
            generateRandomPassword()
          );

          let employeeId: string;
          try {
            employeeId = await deps.provisionEmployeeRecords({
              authUserId,
              employeeCode,
              fullName,
              pinHash,
              shiftCheckIn,
              shiftCheckOut,
            });
          } catch (provisionError) {
            // Compensating rollback: clean up orphaned Auth user if DB transaction failed.
            try {
              await deps.deleteAuthUser(authUserId);
            } catch (cleanupError) {
              console.error('Failed to rollback orphaned auth user:', cleanupError);
            }

            if (isUniqueViolationError(provisionError)) {
              return jsonResponse(
                { error: 'Employee code or active full name already exists.' },
                409,
                origin,
                deps.allowedOrigins
              );
            }
            throw provisionError;
          }

          const created = await deps.findEmployeeById(employeeId);
          await deps.writeAuditLog({
            actor_id: adminUserId,
            action: 'ADMIN_EMPLOYEE_CREATED',
            table_name: 'public.employees',
            record_id: employeeId,
            new_data: {
              employee_code: employeeCode,
              full_name: fullName,
              is_active: true,
              shift_check_in: shiftCheckIn,
              shift_check_out: shiftCheckOut,
            },
          });

          await deps.writeAuditLog({
            actor_id: adminUserId,
            action: 'ADMIN_EMPLOYEE_SHIFT_CREATED',
            table_name: 'public.employees',
            record_id: employeeId,
            new_data: {
              employee_code: employeeCode,
              full_name: fullName,
              shift_check_in: shiftCheckIn,
              shift_check_out: shiftCheckOut,
              created_at: new Date().toISOString(),
            },
          });

          return jsonResponse(
            {
              employee: created
                ? {
                    id: created.id,
                    employee_code: created.employee_code,
                    full_name: created.full_name,
                    is_active: created.is_active,
                    shift_check_in: created.shift_check_in,
                    shift_check_out: created.shift_check_out,
                    created_at: created.created_at,
                    updated_at: created.updated_at,
                  }
                : {
                    id: employeeId,
                    employee_code: employeeCode,
                    full_name: fullName,
                    is_active: true,
                    shift_check_in: shiftCheckIn,
                    shift_check_out: shiftCheckOut,
                  },
            },
            201,
            origin,
            deps.allowedOrigins
          );
        }

        case 'update': {
          const employeeId = typeof body.employeeId === 'string' ? body.employeeId.trim() : '';
          if (!UUID_PATTERN.test(employeeId)) {
            return jsonResponse({ error: 'Valid employeeId is required.' }, 400, origin, deps.allowedOrigins);
          }

          const existing = await deps.findEmployeeById(employeeId);
          if (!existing) {
            return jsonResponse({ error: 'Employee not found.' }, 404, origin, deps.allowedOrigins);
          }

          const updates: { employee_code?: string; full_name?: string } = {};

          if (body.employeeCode !== undefined) {
            const employeeCode =
              typeof body.employeeCode === 'string' ? body.employeeCode.trim() : '';
            if (!EMPLOYEE_CODE_PATTERN.test(employeeCode)) {
              return jsonResponse(
                {
                  error:
                    'Employee code must be 2–32 characters using letters, numbers, hyphens, or underscores.',
                },
                400,
                origin,
                deps.allowedOrigins
              );
            }
            if (await deps.hasDuplicateEmployeeCode(employeeCode, employeeId)) {
              return jsonResponse(
                { error: 'An employee with this employee code already exists.' },
                409,
                origin,
                deps.allowedOrigins
              );
            }
            updates.employee_code = employeeCode;
          }

          if (body.fullName !== undefined) {
            const fullName = typeof body.fullName === 'string' ? body.fullName.trim() : '';
            if (fullName.length < 2 || fullName.length > 120) {
              return jsonResponse(
                { error: 'Full name must be between 2 and 120 characters.' },
                400,
                origin,
                deps.allowedOrigins
              );
            }
            if (existing.is_active && (await deps.hasDuplicateActiveName(fullName, employeeId))) {
              return jsonResponse(
                { error: 'An active employee with this full name already exists.' },
                409,
                origin,
                deps.allowedOrigins
              );
            }
            updates.full_name = fullName;
          }

          if (Object.keys(updates).length === 0) {
            return jsonResponse(
              { error: 'No valid fields provided for update.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          const updated = await deps.updateEmployeeDetails(employeeId, updates);
          await deps.writeAuditLog({
            actor_id: adminUserId,
            action: 'ADMIN_EMPLOYEE_UPDATED',
            table_name: 'public.employees',
            record_id: employeeId,
            old_data: {
              employee_code: existing.employee_code,
              full_name: existing.full_name,
            },
            new_data: updates,
          });

          return jsonResponse({ employee: updated }, 200, origin, deps.allowedOrigins);
        }

        case 'update_shift': {
          const employeeId = typeof body.employeeId === 'string' ? body.employeeId.trim() : '';
          if (!UUID_PATTERN.test(employeeId)) {
            return jsonResponse({ error: 'Valid employeeId is required.' }, 400, origin, deps.allowedOrigins);
          }

          const shiftCheckIn = normalizeTimeOfDay(body.shiftCheckIn);
          const shiftCheckOut = normalizeTimeOfDay(body.shiftCheckOut);

          if (!shiftCheckIn || !shiftCheckOut) {
            return jsonResponse(
              { error: 'Valid regular check-in and check-out times (HH:MM) are required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          if (shiftCheckIn === shiftCheckOut) {
            return jsonResponse(
              { error: 'Regular check-in time and check-out time cannot be identical.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          const existing = await deps.findEmployeeById(employeeId);
          if (!existing) {
            return jsonResponse({ error: 'Employee not found.' }, 404, origin, deps.allowedOrigins);
          }

          const updated = await deps.updateEmployeeDetails(employeeId, {
            shift_check_in: shiftCheckIn,
            shift_check_out: shiftCheckOut,
          });

          await deps.writeAuditLog({
            actor_id: adminUserId,
            action: 'ADMIN_EMPLOYEE_SHIFT_UPDATED',
            table_name: 'public.employees',
            record_id: employeeId,
            old_data: {
              shift_check_in: existing.shift_check_in,
              shift_check_out: existing.shift_check_out,
            },
            new_data: {
              shift_check_in: shiftCheckIn,
              shift_check_out: shiftCheckOut,
              updated_at: new Date().toISOString(),
            },
          });

          return jsonResponse({ employee: updated }, 200, origin, deps.allowedOrigins);
        }

        case 'reset_pin': {
          const employeeId = typeof body.employeeId === 'string' ? body.employeeId.trim() : '';
          const newPin = body.newPin;

          if (!UUID_PATTERN.test(employeeId)) {
            return jsonResponse({ error: 'Valid employeeId is required.' }, 400, origin, deps.allowedOrigins);
          }

          if (!isValidPinFormat(newPin)) {
            return jsonResponse(
              { error: 'New PIN must be exactly 4 numeric digits.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          const existing = await deps.findEmployeeById(employeeId);
          if (!existing) {
            return jsonResponse({ error: 'Employee not found.' }, 404, origin, deps.allowedOrigins);
          }

          const pinHash = await deps.hashPin(newPin);
          await deps.updateEmployeePinHash(employeeId, pinHash);

          await deps.writeAuditLog({
            actor_id: adminUserId,
            action: 'ADMIN_EMPLOYEE_PIN_RESET',
            table_name: 'private.employee_credentials',
            record_id: employeeId,
            new_data: { lockout_cleared: true },
          });

          return jsonResponse({ success: true }, 200, origin, deps.allowedOrigins);
        }

        case 'deactivate': {
          const employeeId = typeof body.employeeId === 'string' ? body.employeeId.trim() : '';
          if (!UUID_PATTERN.test(employeeId)) {
            return jsonResponse({ error: 'Valid employeeId is required.' }, 400, origin, deps.allowedOrigins);
          }

          const existing = await deps.findEmployeeById(employeeId);
          if (!existing) {
            return jsonResponse({ error: 'Employee not found.' }, 404, origin, deps.allowedOrigins);
          }

          const updated = await deps.updateEmployeeDetails(employeeId, { is_active: false });
          if (existing.auth_user_id) {
            await deps.banAuthUser(existing.auth_user_id, '876000h');
          }

          await deps.writeAuditLog({
            actor_id: adminUserId,
            action: 'ADMIN_EMPLOYEE_DEACTIVATED',
            table_name: 'public.employees',
            record_id: employeeId,
            old_data: { is_active: existing.is_active },
            new_data: { is_active: false },
          });

          return jsonResponse({ employee: updated }, 200, origin, deps.allowedOrigins);
        }

        case 'reactivate': {
          const employeeId = typeof body.employeeId === 'string' ? body.employeeId.trim() : '';
          if (!UUID_PATTERN.test(employeeId)) {
            return jsonResponse({ error: 'Valid employeeId is required.' }, 400, origin, deps.allowedOrigins);
          }

          const existing = await deps.findEmployeeById(employeeId);
          if (!existing) {
            return jsonResponse({ error: 'Employee not found.' }, 404, origin, deps.allowedOrigins);
          }

          if (!existing.is_active && (await deps.hasDuplicateActiveName(existing.full_name, employeeId))) {
            return jsonResponse(
              { error: 'Another active employee already uses this full name.' },
              409,
              origin,
              deps.allowedOrigins
            );
          }

          const updated = await deps.updateEmployeeDetails(employeeId, { is_active: true });
          if (existing.auth_user_id) {
            await deps.banAuthUser(existing.auth_user_id, 'none');
          }

          await deps.writeAuditLog({
            actor_id: adminUserId,
            action: 'ADMIN_EMPLOYEE_REACTIVATED',
            table_name: 'public.employees',
            record_id: employeeId,
            old_data: { is_active: existing.is_active },
            new_data: { is_active: true },
          });

          return jsonResponse({ employee: updated }, 200, origin, deps.allowedOrigins);
        }

        default:
          return jsonResponse({ error: 'Unsupported action.' }, 400, origin, deps.allowedOrigins);
      }
    } catch {
      return jsonResponse(
        { error: 'Unable to process employee management request right now.' },
        500,
        origin,
        deps.allowedOrigins
      );
    }
  };
}
