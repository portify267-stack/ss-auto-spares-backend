import { buildCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import {
  getIstDateTimeParts,
  isValidCalendarDate,
  parseTimeToSeconds,
} from '../_shared/dates.ts';

export { isValidCalendarDate };

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VALID_STATUSES = ['present', 'absent', 'leave', 'holiday'] as const;

export type AttendanceStatus = (typeof VALID_STATUSES)[number];

export interface AdminAttendanceRecord {
  id: string;
  employee_id: string;
  attendance_date: string;
  status: AttendanceStatus;
  check_in: string | null;
  check_out: string | null;
  is_late: boolean;
  is_admin_override: boolean;
  scheduled_check_in?: string | null;
  scheduled_check_out?: string | null;
  admin_note: string | null;
  edited_by: string | null;
  created_at: string;
  updated_at: string;
  employee?: {
    employee_code: string;
    full_name: string;
    is_active: boolean;
  } | null;
  late_approval?: {
    id: string;
    approval_status: 'pending' | 'approved' | 'rejected';
    late_minutes: number;
    employee_reason: string | null;
    admin_decision_note: string | null;
    decided_at: string | null;
  } | null;
}

export interface AttendanceListFilters {
  date?: string;
  dateFrom?: string;
  dateTo?: string;
  employeeId?: string;
  status?: AttendanceStatus;
  limit: number;
  offset: number;
}

export interface AdminAttendanceAuditInput {
  actor_id: string;
  action: string;
  table_name: string;
  record_id: string;
  old_data?: Record<string, unknown> | null;
  new_data: Record<string, unknown> | null;
}

export interface AdminAttendanceDeps {
  allowedOrigins?: string;
  getAuthUserIdFromJwt: (jwt: string) => Promise<string | null>;
  isAdminUser: (userId: string) => Promise<boolean>;
  employeeExists: (employeeId: string) => Promise<boolean>;
  getEmployeeShift?: (
    employeeId: string
  ) => Promise<{ shift_check_in: string; shift_check_out: string } | null>;
  listAttendance: (filters: AttendanceListFilters) => Promise<AdminAttendanceRecord[]>;
  findAttendanceById: (attendanceId: string) => Promise<AdminAttendanceRecord | null>;
  findAttendanceByEmployeeAndDate: (
    employeeId: string,
    attendanceDate: string
  ) => Promise<AdminAttendanceRecord | null>;
  createAttendance: (input: {
    employee_id: string;
    attendance_date: string;
    status: AttendanceStatus;
    check_in: string | null;
    check_out: string | null;
    is_late: boolean;
    is_admin_override: boolean;
    scheduled_check_in?: string | null;
    scheduled_check_out?: string | null;
    admin_note: string;
    edited_by: string;
  }) => Promise<AdminAttendanceRecord>;
  updateAttendance: (
    attendanceId: string,
    input: {
      status?: AttendanceStatus;
      check_in?: string | null;
      check_out?: string | null;
      is_late?: boolean;
      is_admin_override: boolean;
      admin_note: string;
      edited_by: string;
    }
  ) => Promise<AdminAttendanceRecord>;
  deleteAttendance: (attendanceId: string) => Promise<void>;
  writeAuditLog: (entry: AdminAttendanceAuditInput) => Promise<void>;
}

export function calculateIsLateIst(
  checkInIso: string,
  scheduledCheckIn = '08:30:00'
): boolean {
  const ist = getIstDateTimeParts(new Date(checkInIso));
  const totalSeconds = ist.hour * 3600 + ist.minute * 60 + ist.second;
  const cutoffSeconds = parseTimeToSeconds(scheduledCheckIn);
  return totalSeconds > cutoffSeconds;
}

export function isAfterGracePeriodIst(
  checkInIso: string,
  scheduledCheckIn = '08:30:00'
): boolean {
  const ist = getIstDateTimeParts(new Date(checkInIso));
  const totalSeconds = ist.hour * 3600 + ist.minute * 60 + ist.second;
  const graceEndSeconds = parseTimeToSeconds(scheduledCheckIn) + 3600;
  return totalSeconds > graceEndSeconds;
}

function parseIsoTimestamp(value: unknown): Date | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms);
}

function parseAdminNote(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 3 || trimmed.length > 500) return null;
  return trimmed;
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

function validateCorrectionPayload(
  body: Record<string, unknown>,
  scheduledCheckIn = '08:30:00'
):
  | {
      ok: true;
      status: AttendanceStatus;
      checkInIso: string | null;
      checkOutIso: string | null;
      isLate: boolean;
      adminNote: string;
    }
  | { ok: false; error: string } {
  const status = body.status;
  if (
    typeof status !== 'string' ||
    !(VALID_STATUSES as readonly string[]).includes(status)
  ) {
    return { ok: false, error: 'Status must be "present", "absent", "leave", or "holiday".' };
  }

  const adminNote = parseAdminNote(body.adminNote);
  if (!adminNote) {
    return {
      ok: false,
      error: 'An admin note (3–500 characters) is required for every manual correction.',
    };
  }

  if (status === 'absent' || status === 'leave' || status === 'holiday') {
    if (body.checkIn !== undefined && body.checkIn !== null && body.checkIn !== '') {
      return {
        ok: false,
        error: `Check-in timestamp cannot be set when status is "${status}".`,
      };
    }
    if (body.checkOut !== undefined && body.checkOut !== null && body.checkOut !== '') {
      return {
        ok: false,
        error: `Check-out timestamp cannot be set when status is "${status}".`,
      };
    }

    return {
      ok: true,
      status: status as AttendanceStatus,
      checkInIso: null,
      checkOutIso: null,
      isLate: false,
      adminNote,
    };
  }

  // status === 'present' — Admin may provide checkIn only, checkIn + checkOut, or omit checkIn when overriding
  let checkInDate: Date | null = null;
  if (body.checkIn !== undefined && body.checkIn !== null && body.checkIn !== '') {
    checkInDate = parseIsoTimestamp(body.checkIn);
    if (!checkInDate) {
      return { ok: false, error: 'Invalid check-in timestamp format.' };
    }
  }

  let checkOutDate: Date | null = null;
  if (body.checkOut !== undefined && body.checkOut !== null && body.checkOut !== '') {
    checkOutDate = parseIsoTimestamp(body.checkOut);
    if (!checkOutDate) {
      return { ok: false, error: 'Invalid check-out timestamp format.' };
    }
    if (!checkInDate) {
      return {
        ok: false,
        error: 'Check-out cannot be saved without a check-in timestamp on a record.',
      };
    }
    if (checkOutDate.getTime() < checkInDate.getTime()) {
      return {
        ok: false,
        error: 'Check-out timestamp cannot be earlier than check-in timestamp.',
      };
    }
  }

  const checkInIso = checkInDate ? checkInDate.toISOString() : null;
  const checkOutIso = checkOutDate ? checkOutDate.toISOString() : null;

  const isLate =
    typeof body.overrideIsLate === 'boolean'
      ? body.overrideIsLate
      : checkInIso
        ? calculateIsLateIst(checkInIso, scheduledCheckIn)
        : false;

  return {
    ok: true,
    status: 'present',
    checkInIso,
    checkOutIso,
    isLate,
    adminNote,
  };
}

export function createAdminAttendanceHandler(deps: AdminAttendanceDeps) {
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
      return jsonResponse(
        { error: 'Forbidden: admin access required.' },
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

    const body = payload as Record<string, unknown>;
    const action = typeof body.action === 'string' ? body.action.trim() : '';

    try {
      switch (action) {
        case 'list': {
          const filters: AttendanceListFilters = {
            limit: 100,
            offset: 0,
          };

          if (body.date !== undefined && body.date !== null && body.date !== '') {
            if (!isValidCalendarDate(body.date)) {
              return jsonResponse({ error: 'Invalid date filter.' }, 400, origin, deps.allowedOrigins);
            }
            filters.date = body.date.trim();
          }

          if (body.dateFrom !== undefined && body.dateFrom !== null && body.dateFrom !== '') {
            if (!isValidCalendarDate(body.dateFrom)) {
              return jsonResponse(
                { error: 'Invalid dateFrom filter.' },
                400,
                origin,
                deps.allowedOrigins
              );
            }
            filters.dateFrom = body.dateFrom.trim();
          }

          if (body.dateTo !== undefined && body.dateTo !== null && body.dateTo !== '') {
            if (!isValidCalendarDate(body.dateTo)) {
              return jsonResponse(
                { error: 'Invalid dateTo filter.' },
                400,
                origin,
                deps.allowedOrigins
              );
            }
            filters.dateTo = body.dateTo.trim();
          }

          if (filters.dateFrom && filters.dateTo && filters.dateFrom > filters.dateTo) {
            return jsonResponse(
              { error: 'dateFrom cannot be later than dateTo.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          if (body.employeeId !== undefined && body.employeeId !== null && body.employeeId !== '') {
            if (typeof body.employeeId !== 'string' || !UUID_PATTERN.test(body.employeeId.trim())) {
              return jsonResponse(
                { error: 'Invalid employeeId filter.' },
                400,
                origin,
                deps.allowedOrigins
              );
            }
            filters.employeeId = body.employeeId.trim();
          }

          if (body.status !== undefined && body.status !== null && body.status !== '') {
            if (
              typeof body.status !== 'string' ||
              !(VALID_STATUSES as readonly string[]).includes(body.status)
            ) {
              return jsonResponse(
                { error: 'Invalid status filter.' },
                400,
                origin,
                deps.allowedOrigins
              );
            }
            filters.status = body.status as AttendanceStatus;
          }

          if (typeof body.limit === 'number' && Number.isInteger(body.limit)) {
            filters.limit = Math.min(Math.max(body.limit, 1), 500);
          }
          if (typeof body.offset === 'number' && Number.isInteger(body.offset)) {
            filters.offset = Math.max(body.offset, 0);
          }

          const records = await deps.listAttendance(filters);
          return jsonResponse({ records }, 200, origin, deps.allowedOrigins);
        }

        case 'create': {
          const employeeId = typeof body.employeeId === 'string' ? body.employeeId.trim() : '';
          if (!UUID_PATTERN.test(employeeId)) {
            return jsonResponse(
              { error: 'Valid employeeId is required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          if (!isValidCalendarDate(body.attendanceDate)) {
            return jsonResponse(
              { error: 'Valid attendanceDate (YYYY-MM-DD) is required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }
          const attendanceDate = body.attendanceDate.trim();

          const shift = deps.getEmployeeShift
            ? await deps.getEmployeeShift(employeeId)
            : (await deps.employeeExists(employeeId))
              ? { shift_check_in: '08:30:00', shift_check_out: '21:30:00' }
              : null;
          if (!shift) {
            return jsonResponse({ error: 'Employee not found.' }, 404, origin, deps.allowedOrigins);
          }

          const validation = validateCorrectionPayload(body, shift.shift_check_in);
          if (!validation.ok) {
            return jsonResponse({ error: validation.error }, 400, origin, deps.allowedOrigins);
          }

          const existing = await deps.findAttendanceByEmployeeAndDate(employeeId, attendanceDate);
          if (existing) {
            return jsonResponse(
              {
                error:
                  'An attendance record already exists for this employee and date. Use update to modify it.',
              },
              409,
              origin,
              deps.allowedOrigins
            );
          }

          let created: AdminAttendanceRecord;
          try {
            created = await deps.createAttendance({
              employee_id: employeeId,
              attendance_date: attendanceDate,
              status: validation.status,
              check_in: validation.checkInIso,
              check_out: validation.checkOutIso,
              is_late: validation.isLate,
              is_admin_override: true,
              scheduled_check_in: shift.shift_check_in,
              scheduled_check_out: shift.shift_check_out,
              admin_note: validation.adminNote,
              edited_by: adminUserId,
            });
          } catch (createError) {
            if (isUniqueViolationError(createError)) {
              return jsonResponse(
                { error: 'An attendance record already exists for this employee and date.' },
                409,
                origin,
                deps.allowedOrigins
              );
            }
            throw createError;
          }

          await deps.writeAuditLog({
            actor_id: adminUserId,
            action: 'ADMIN_ATTENDANCE_CREATED',
            table_name: 'public.attendance',
            record_id: created.id,
            old_data: null,
            new_data: {
              employee_id: created.employee_id,
              attendance_date: created.attendance_date,
              status: created.status,
              check_in: created.check_in,
              check_out: created.check_out,
              is_late: created.is_late,
              is_admin_override: created.is_admin_override,
              admin_note: created.admin_note,
            },
          });

          return jsonResponse({ attendance: created }, 201, origin, deps.allowedOrigins);
        }

        case 'update': {
          const attendanceId =
            typeof body.attendanceId === 'string' ? body.attendanceId.trim() : '';
          if (!UUID_PATTERN.test(attendanceId)) {
            return jsonResponse(
              { error: 'Valid attendanceId is required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          const existing = await deps.findAttendanceById(attendanceId);
          if (!existing) {
            return jsonResponse(
              { error: 'Attendance record not found.' },
              404,
              origin,
              deps.allowedOrigins
            );
          }

          const effectiveScheduledCheckIn = existing.scheduled_check_in ?? '08:30:00';
          const validation = validateCorrectionPayload(body, effectiveScheduledCheckIn);
          if (!validation.ok) {
            return jsonResponse({ error: validation.error }, 400, origin, deps.allowedOrigins);
          }

          const updated = await deps.updateAttendance(attendanceId, {
            status: validation.status,
            check_in: validation.checkInIso,
            check_out: validation.checkOutIso,
            is_late: validation.isLate,
            is_admin_override: true,
            admin_note: validation.adminNote,
            edited_by: adminUserId,
          });

          await deps.writeAuditLog({
            actor_id: adminUserId,
            action: 'ADMIN_ATTENDANCE_UPDATED',
            table_name: 'public.attendance',
            record_id: updated.id,
            old_data: {
              employee_id: existing.employee_id,
              attendance_date: existing.attendance_date,
              status: existing.status,
              check_in: existing.check_in,
              check_out: existing.check_out,
              is_late: existing.is_late,
              is_admin_override: existing.is_admin_override,
              admin_note: existing.admin_note,
            },
            new_data: {
              employee_id: updated.employee_id,
              attendance_date: updated.attendance_date,
              status: updated.status,
              check_in: updated.check_in,
              check_out: updated.check_out,
              is_late: updated.is_late,
              is_admin_override: updated.is_admin_override,
              admin_note: updated.admin_note,
            },
          });

          return jsonResponse({ attendance: updated }, 200, origin, deps.allowedOrigins);
        }

        case 'manual_check_in': {
          const employeeId = typeof body.employeeId === 'string' ? body.employeeId.trim() : '';
          if (!UUID_PATTERN.test(employeeId)) {
            return jsonResponse(
              { error: 'Valid employeeId is required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }
          if (!isValidCalendarDate(body.attendanceDate)) {
            return jsonResponse(
              { error: 'Valid attendanceDate (YYYY-MM-DD) is required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }
          const attendanceDate = body.attendanceDate.trim();
          const checkInDate = parseIsoTimestamp(body.checkIn);
          if (!checkInDate) {
            return jsonResponse(
              { error: 'Valid checkIn timestamp is required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }
          const adminNote = parseAdminNote(body.adminNote);
          if (!adminNote) {
            return jsonResponse(
              { error: 'An admin note (3–500 characters) is required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }
          const shift = deps.getEmployeeShift
            ? await deps.getEmployeeShift(employeeId)
            : (await deps.employeeExists(employeeId))
              ? { shift_check_in: '08:30:00', shift_check_out: '21:30:00' }
              : null;
          if (!shift) {
            return jsonResponse({ error: 'Employee not found.' }, 404, origin, deps.allowedOrigins);
          }

          const checkInIso = checkInDate.toISOString();
          const existing = await deps.findAttendanceByEmployeeAndDate(employeeId, attendanceDate);
          const effectiveScheduledCheckIn = existing?.scheduled_check_in ?? shift.shift_check_in;
          const afterGracePeriod = isAfterGracePeriodIst(checkInIso, effectiveScheduledCheckIn);
          // After the 1-hour grace period, admin manual check-in always records as Late Comer.
          const isLate = afterGracePeriod
            ? true
            : typeof body.overrideIsLate === 'boolean'
              ? body.overrideIsLate
              : calculateIsLateIst(checkInIso, effectiveScheduledCheckIn);

          if (!existing) {
            const created = await deps.createAttendance({
              employee_id: employeeId,
              attendance_date: attendanceDate,
              status: 'present',
              check_in: checkInIso,
              check_out: null,
              is_late: isLate,
              is_admin_override: true,
              scheduled_check_in: shift.shift_check_in,
              scheduled_check_out: shift.shift_check_out,
              admin_note: adminNote,
              edited_by: adminUserId,
            });

            await deps.writeAuditLog({
              actor_id: adminUserId,
              action: 'ADMIN_MANUAL_CHECK_IN',
              table_name: 'public.attendance',
              record_id: created.id,
              old_data: null,
              new_data: {
                employee_id: created.employee_id,
                attendance_date: created.attendance_date,
                status: created.status,
                check_in: created.check_in,
                check_out: created.check_out,
                is_late: created.is_late,
                is_admin_override: created.is_admin_override,
                scheduled_check_in: shift.shift_check_in,
                scheduled_check_out: shift.shift_check_out,
                after_grace_period: afterGracePeriod,
                admin_note: adminNote,
              },
            });

            return jsonResponse({ attendance: created }, 201, origin, deps.allowedOrigins);
          }

          if (
            existing.check_out &&
            Date.parse(existing.check_out) < checkInDate.getTime()
          ) {
            return jsonResponse(
              {
                error:
                  'New check-in time cannot be later than the existing check-out time.',
              },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          const updated = await deps.updateAttendance(existing.id, {
            status: 'present',
            check_in: checkInIso,
            is_late: isLate,
            is_admin_override: true,
            admin_note: adminNote,
            edited_by: adminUserId,
          });

          await deps.writeAuditLog({
            actor_id: adminUserId,
            action: 'ADMIN_MANUAL_CHECK_IN',
            table_name: 'public.attendance',
            record_id: updated.id,
            old_data: {
              employee_id: existing.employee_id,
              attendance_date: existing.attendance_date,
              status: existing.status,
              check_in: existing.check_in,
              check_out: existing.check_out,
              is_late: existing.is_late,
              is_admin_override: existing.is_admin_override,
              admin_note: existing.admin_note,
            },
            new_data: {
              employee_id: updated.employee_id,
              attendance_date: updated.attendance_date,
              status: updated.status,
              check_in: updated.check_in,
              check_out: updated.check_out,
              is_late: updated.is_late,
              is_admin_override: updated.is_admin_override,
              scheduled_check_in: effectiveScheduledCheckIn,
              after_grace_period: afterGracePeriod,
              admin_note: updated.admin_note,
            },
          });

          return jsonResponse({ attendance: updated }, 200, origin, deps.allowedOrigins);
        }

        case 'manual_check_out': {
          const employeeId = typeof body.employeeId === 'string' ? body.employeeId.trim() : '';
          if (!UUID_PATTERN.test(employeeId)) {
            return jsonResponse(
              { error: 'Valid employeeId is required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }
          if (!isValidCalendarDate(body.attendanceDate)) {
            return jsonResponse(
              { error: 'Valid attendanceDate (YYYY-MM-DD) is required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }
          const attendanceDate = body.attendanceDate.trim();
          const checkOutDate = parseIsoTimestamp(body.checkOut);
          if (!checkOutDate) {
            return jsonResponse(
              { error: 'Valid checkOut timestamp is required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }
          const adminNote = parseAdminNote(body.adminNote);
          if (!adminNote) {
            return jsonResponse(
              { error: 'An admin note (3–500 characters) is required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }
          if (!(await deps.employeeExists(employeeId))) {
            return jsonResponse({ error: 'Employee not found.' }, 404, origin, deps.allowedOrigins);
          }

          const existing = await deps.findAttendanceByEmployeeAndDate(employeeId, attendanceDate);
          if (!existing || !existing.check_in) {
            return jsonResponse(
              {
                error:
                  'Cannot save check-out alone when no check-in exists for this date. Please add a check-in first.',
              },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          if (checkOutDate.getTime() < Date.parse(existing.check_in)) {
            return jsonResponse(
              { error: 'Check-out timestamp cannot be earlier than check-in timestamp.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          const updated = await deps.updateAttendance(existing.id, {
            check_out: checkOutDate.toISOString(),
            is_admin_override: true,
            admin_note: adminNote,
            edited_by: adminUserId,
          });

          await deps.writeAuditLog({
            actor_id: adminUserId,
            action: 'ADMIN_MANUAL_CHECK_OUT',
            table_name: 'public.attendance',
            record_id: updated.id,
            old_data: {
              employee_id: existing.employee_id,
              attendance_date: existing.attendance_date,
              status: existing.status,
              check_in: existing.check_in,
              check_out: existing.check_out,
              is_late: existing.is_late,
              is_admin_override: existing.is_admin_override,
              admin_note: existing.admin_note,
            },
            new_data: {
              employee_id: updated.employee_id,
              attendance_date: updated.attendance_date,
              status: updated.status,
              check_in: updated.check_in,
              check_out: updated.check_out,
              is_late: updated.is_late,
              is_admin_override: updated.is_admin_override,
              admin_note: updated.admin_note,
            },
          });

          return jsonResponse({ attendance: updated }, 200, origin, deps.allowedOrigins);
        }

        case 'delete': {
          const attendanceId =
            typeof body.attendanceId === 'string' ? body.attendanceId.trim() : '';
          if (!UUID_PATTERN.test(attendanceId)) {
            return jsonResponse(
              { error: 'Valid attendanceId is required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }
          const adminNote = parseAdminNote(body.adminNote);
          if (!adminNote) {
            return jsonResponse(
              { error: 'A deletion reason (3–500 characters) is required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          const existing = await deps.findAttendanceById(attendanceId);
          if (!existing) {
            return jsonResponse(
              { error: 'Attendance record not found.' },
              404,
              origin,
              deps.allowedOrigins
            );
          }

          await deps.deleteAttendance(attendanceId);

          await deps.writeAuditLog({
            actor_id: adminUserId,
            action: 'ADMIN_ATTENDANCE_DELETED',
            table_name: 'public.attendance',
            record_id: existing.id,
            old_data: {
              employee_id: existing.employee_id,
              attendance_date: existing.attendance_date,
              status: existing.status,
              check_in: existing.check_in,
              check_out: existing.check_out,
              is_late: existing.is_late,
              admin_note: existing.admin_note,
            },
            new_data: { deleted: true, reason: adminNote },
          });

          return jsonResponse({ success: true }, 200, origin, deps.allowedOrigins);
        }

        default:
          return jsonResponse({ error: 'Unsupported action.' }, 400, origin, deps.allowedOrigins);
      }
    } catch {
      return jsonResponse(
        { error: 'Unable to process attendance management request right now.' },
        500,
        origin,
        deps.allowedOrigins
      );
    }
  };
}
