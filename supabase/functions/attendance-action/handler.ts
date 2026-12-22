import { buildCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import {
  evaluateShiftCheckInWindow,
  getIstDateTimeParts,
  normalizeTimeOfDay,
} from '../_shared/dates.ts';

export { evaluateShiftCheckInWindow };

export type AttendanceAction = 'check_in' | 'check_out';

export interface AttendanceRecord {
  id: string;
  employee_id: string;
  attendance_date: string;
  status: 'present' | 'absent' | 'leave' | 'holiday';
  check_in: string | null;
  check_out: string | null;
  is_late: boolean;
  scheduled_check_in?: string | null;
  scheduled_check_out?: string | null;
  admin_note: string | null;
  created_at: string;
  updated_at: string;
}

export interface EmployeeIdentity {
  id: string;
  employee_code: string;
  full_name: string;
  is_active: boolean;
  shift_check_in: string;
  shift_check_out: string;
}

export interface AttendanceAuditLogInput {
  actor_id: string;
  action: string;
  table_name: string;
  record_id: string | null;
  old_data?: Record<string, unknown> | null;
  new_data?: Record<string, unknown> | null;
}

export interface LateApprovalRecord {
  id: string;
  attendance_id: string;
  employee_id: string;
  attendance_date: string;
  actual_check_in: string;
  expected_check_in: string;
  late_minutes: number;
  employee_reason: string | null;
  approval_status: 'pending' | 'approved' | 'rejected';
}

export interface AttendanceActionDeps {
  allowedOrigins?: string;
  now?: () => Date;
  getAuthUserIdFromJwt: (jwt: string) => Promise<string | null>;
  getUserRole: (userId: string) => Promise<string | null>;
  getEmployeeByAuthUserId: (userId: string) => Promise<EmployeeIdentity | null>;
  getCompanyHolidayName: (isoDate: string) => Promise<string | null>;
  getAttendanceForDate: (
    employeeId: string,
    attendanceDate: string
  ) => Promise<AttendanceRecord | null>;
  insertCheckIn: (input: {
    employeeId: string;
    attendanceDate: string;
    checkInIso: string;
    isLate: boolean;
    scheduledCheckIn: string;
    scheduledCheckOut: string;
  }) => Promise<AttendanceRecord>;
  checkInWithLateApproval?: (input: {
    employeeId: string;
    attendanceDate: string;
    checkInIso: string;
    expectedCheckInIso: string;
    lateMinutes: number;
    employeeReason: string | null;
    scheduledCheckIn: string;
    scheduledCheckOut: string;
  }) => Promise<{ attendance: AttendanceRecord; lateApproval: LateApprovalRecord }>;
  updateCheckOutIfUnset: (input: {
    attendanceId: string;
    checkOutIso: string;
  }) => Promise<AttendanceRecord | null>;
  writeAuditLog: (entry: AttendanceAuditLogInput) => Promise<void>;
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.get('authorization');
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? null;
}

function isUniqueViolationError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const maybeCode = (error as { code?: string }).code;
  const maybeMessage = (error as { message?: string }).message ?? '';
  return maybeCode === '23505' || maybeMessage.toLowerCase().includes('duplicate key');
}

export function createAttendanceActionHandler(deps: AttendanceActionDeps) {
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

    // 1. Validate JWT, employee role, and active status on every request.
    const token = extractBearerToken(req);
    if (!token) {
      return jsonResponse({ error: 'Authentication required.' }, 401, origin, deps.allowedOrigins);
    }

    const userId = await deps.getAuthUserIdFromJwt(token);
    if (!userId) {
      return jsonResponse({ error: 'Invalid or expired session.' }, 401, origin, deps.allowedOrigins);
    }

    const role = await deps.getUserRole(userId);
    if (role !== 'employee') {
      return jsonResponse(
        { error: 'Forbidden: employee access required.' },
        403,
        origin,
        deps.allowedOrigins
      );
    }

    const employee = await deps.getEmployeeByAuthUserId(userId);
    if (!employee || !employee.is_active) {
      return jsonResponse(
        { error: 'Forbidden: active employee account required.' },
        403,
        origin,
        deps.allowedOrigins
      );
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

    const action = (payload as Record<string, unknown>).action;
    if (action !== 'check_in' && action !== 'check_out') {
      return jsonResponse(
        { error: 'Action must be "check_in" or "check_out".' },
        400,
        origin,
        deps.allowedOrigins
      );
    }

    try {
      // Always use server-side timestamp; never accept client-provided timestamps.
      const serverNow = getNow();
      const serverNowIso = serverNow.toISOString();
      const ist = getIstDateTimeParts(serverNow);

      // 2. Enforce Sunday and company holiday rule.
      const holidayName = await deps.getCompanyHolidayName(ist.date);
      if (ist.isSunday || holidayName !== null) {
        const holidayLabel = ist.isSunday ? 'Sunday' : holidayName;
        return jsonResponse(
          {
            error: `Today (${ist.date}) is a holiday (${holidayLabel}). Attendance check-in/check-out is not permitted.`,
          },
          400,
          origin,
          deps.allowedOrigins
        );
      }

      if (action === 'check_in') {
        const existing = await deps.getAttendanceForDate(employee.id, ist.date);
        if (existing) {
          return jsonResponse(
            { error: 'Attendance has already been recorded for today.' },
            409,
            origin,
            deps.allowedOrigins
          );
        }

        const scheduledCheckIn = normalizeTimeOfDay(employee.shift_check_in);
        const scheduledCheckOut = normalizeTimeOfDay(employee.shift_check_out);
        if (!scheduledCheckIn || !scheduledCheckOut) {
          return jsonResponse(
            { error: 'Shift timings are not properly configured. Please contact an administrator.' },
            500,
            origin,
            deps.allowedOrigins
          );
        }

        const windowCheck = evaluateShiftCheckInWindow(ist, scheduledCheckIn);
        if (!windowCheck.allowed) {
          return jsonResponse({ error: windowCheck.reason }, 400, origin, deps.allowedOrigins);
        }

        let created: AttendanceRecord;
        let lateApproval: LateApprovalRecord | null = null;
        try {
          if (windowCheck.isLate && deps.checkInWithLateApproval) {
            const expectedCheckIn = new Date(`${ist.date}T${scheduledCheckIn}+05:30`);
            const lateMinutes = Math.max(
              1,
              Math.floor((serverNow.getTime() - expectedCheckIn.getTime()) / 60000)
            );
            const rawReason = (payload as Record<string, unknown>).lateReason;
            const employeeReason =
              typeof rawReason === 'string' && rawReason.trim().length > 0
                ? rawReason.trim().slice(0, 300)
                : null;

            const atomicResult = await deps.checkInWithLateApproval({
              employeeId: employee.id,
              attendanceDate: ist.date,
              checkInIso: serverNowIso,
              expectedCheckInIso: expectedCheckIn.toISOString(),
              lateMinutes,
              employeeReason,
              scheduledCheckIn,
              scheduledCheckOut,
            });
            created = atomicResult.attendance;
            lateApproval = atomicResult.lateApproval;
          } else {
            created = await deps.insertCheckIn({
              employeeId: employee.id,
              attendanceDate: ist.date,
              checkInIso: serverNowIso,
              isLate: windowCheck.isLate,
              scheduledCheckIn,
              scheduledCheckOut,
            });
          }
        } catch (insertError) {
          if (isUniqueViolationError(insertError)) {
            return jsonResponse(
              { error: 'Attendance has already been recorded for today.' },
              409,
              origin,
              deps.allowedOrigins
            );
          }
          throw insertError;
        }

        await deps.writeAuditLog({
          actor_id: userId,
          action: 'EMPLOYEE_CHECK_IN',
          table_name: 'public.attendance',
          record_id: created.id,
          new_data: {
            employee_id: employee.id,
            attendance_date: created.attendance_date,
            status: created.status,
            check_in: created.check_in,
            is_late: created.is_late,
            scheduled_check_in: scheduledCheckIn,
            scheduled_check_out: scheduledCheckOut,
            late_approval_id: lateApproval?.id ?? null,
          },
        });

        return jsonResponse(
          { attendance: created, lateApproval },
          201,
          origin,
          deps.allowedOrigins
        );
      }

      // action === 'check_out'
      const existing = await deps.getAttendanceForDate(employee.id, ist.date);
      if (!existing || !existing.check_in) {
        return jsonResponse(
          { error: 'No active check-in found for today. Please check in first.' },
          400,
          origin,
          deps.allowedOrigins
        );
      }

      if (existing.check_out !== null) {
        return jsonResponse(
          { error: 'You have already checked out today.' },
          409,
          origin,
          deps.allowedOrigins
        );
      }

      const updated = await deps.updateCheckOutIfUnset({
        attendanceId: existing.id,
        checkOutIso: serverNowIso,
      });

      // Concurrent check-out race lost: another request already set check_out.
      if (!updated) {
        return jsonResponse(
          { error: 'You have already checked out today.' },
          409,
          origin,
          deps.allowedOrigins
        );
      }

      await deps.writeAuditLog({
        actor_id: userId,
        action: 'EMPLOYEE_CHECK_OUT',
        table_name: 'public.attendance',
        record_id: updated.id,
        old_data: { check_out: null },
        new_data: {
          employee_id: employee.id,
          attendance_date: updated.attendance_date,
          check_out: updated.check_out,
        },
      });

      return jsonResponse({ attendance: updated }, 200, origin, deps.allowedOrigins);
    } catch {
      return jsonResponse(
        { error: 'Unable to process attendance action right now. Please try again.' },
        500,
        origin,
        deps.allowedOrigins
      );
    }
  };
}
