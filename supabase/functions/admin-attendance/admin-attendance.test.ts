import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  calculateIsLateIst,
  createAdminAttendanceHandler,
  isValidCalendarDate,
  type AdminAttendanceAuditInput,
  type AdminAttendanceDeps,
  type AdminAttendanceRecord,
  type AttendanceListFilters,
} from './handler.ts';

const EMP_ID = '11111111-1111-4111-8111-111111111111';
const ATT_ID = '22222222-2222-4222-8222-222222222222';

const EXISTING_RECORD: AdminAttendanceRecord = {
  id: ATT_ID,
  employee_id: EMP_ID,
  attendance_date: '2026-12-19',
  status: 'present',
  check_in: '2026-12-19T03:45:00.000Z', // 09:15 IST (late)
  check_out: null,
  is_late: true,
  is_admin_override: false,
  scheduled_check_in: '09:00:00',
  scheduled_check_out: '18:00:00',
  admin_note: null,
  edited_by: null,
  created_at: '2026-12-19T03:45:00.000Z',
  updated_at: '2026-12-19T03:45:00.000Z',
};

function buildDeps(overrides: Partial<AdminAttendanceDeps> = {}): {
  deps: AdminAttendanceDeps;
  auditLogs: AdminAttendanceAuditInput[];
} {
  const auditLogs: AdminAttendanceAuditInput[] = [];

  const deps: AdminAttendanceDeps = {
    allowedOrigins: 'http://localhost:5173',
    getAuthUserIdFromJwt: async () => 'admin-uuid',
    isAdminUser: async () => true,
    employeeExists: async () => true,
    getEmployeeShift: async () => ({
      shift_check_in: '09:00:00',
      shift_check_out: '18:00:00',
    }),
    listAttendance: async (_filters: AttendanceListFilters) => [EXISTING_RECORD],
    findAttendanceById: async () => EXISTING_RECORD,
    findAttendanceByEmployeeAndDate: async () => null,
    createAttendance: async (input) => ({
      id: ATT_ID,
      employee_id: input.employee_id,
      attendance_date: input.attendance_date,
      status: input.status,
      check_in: input.check_in,
      check_out: input.check_out,
      is_late: input.is_late,
      is_admin_override: input.is_admin_override,
      scheduled_check_in: input.scheduled_check_in ?? '09:00:00',
      scheduled_check_out: input.scheduled_check_out ?? '18:00:00',
      admin_note: input.admin_note,
      edited_by: input.edited_by,
      created_at: '2026-12-20T05:00:00.000Z',
      updated_at: '2026-12-20T05:00:00.000Z',
    }),
    updateAttendance: async (_id, input) => ({
      ...EXISTING_RECORD,
      status: input.status ?? EXISTING_RECORD.status,
      check_in: input.check_in !== undefined ? input.check_in : EXISTING_RECORD.check_in,
      check_out: input.check_out !== undefined ? input.check_out : EXISTING_RECORD.check_out,
      is_late: input.is_late !== undefined ? input.is_late : EXISTING_RECORD.is_late,
      is_admin_override: input.is_admin_override,
      admin_note: input.admin_note,
      edited_by: input.edited_by,
      updated_at: '2026-12-20T05:00:00.000Z',
    }),
    deleteAttendance: async () => undefined,
    writeAuditLog: async (entry) => {
      auditLogs.push(entry);
    },
    ...overrides,
  };

  return { deps, auditLogs };
}

function makeRequest(body: unknown, authHeader = 'Bearer valid-admin-jwt'): Request {
  return new Request('https://example.supabase.co/functions/v1/admin-attendance', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'http://localhost:5173',
      ...(authHeader ? { Authorization: authHeader } : {}),
    },
    body: JSON.stringify(body),
  });
}

Deno.test('Missing or non-admin JWT is rejected with 401/403', async () => {
  const { deps } = buildDeps({ isAdminUser: async () => false });
  const handler = createAdminAttendanceHandler(deps);

  assertEquals((await handler(makeRequest({ action: 'list' }, ''))).status, 401);
  assertEquals((await handler(makeRequest({ action: 'list' }))).status, 403);
});

Deno.test('Calendar date and shift-based IST late calculation helpers are accurate', () => {
  assertEquals(isValidCalendarDate('2026-02-28'), true);
  assertEquals(isValidCalendarDate('2026-02-29'), false);
  assertEquals(calculateIsLateIst('2026-12-21T08:30:00+05:30', '08:30:00'), false);
  assertEquals(calculateIsLateIst('2026-12-21T08:30:01+05:30', '08:30:00'), true);
  assertEquals(calculateIsLateIst('2026-12-21T09:00:00+05:30', '09:00:00'), false);
  assertEquals(calculateIsLateIst('2026-12-21T09:00:01+05:30', '09:00:00'), true);
});

Deno.test('Admin manual check-in after 1-hour grace period forces Late Comer and preserves actual check-in', async () => {
  const { deps, auditLogs } = buildDeps();
  const handler = createAdminAttendanceHandler(deps);

  const res = await handler(
    makeRequest({
      action: 'manual_check_in',
      employeeId: EMP_ID,
      attendanceDate: '2026-12-21',
      checkIn: '2026-12-21T10:45:00+05:30', // Past 10:00 AM cutoff for 9:00 AM shift
      overrideIsLate: false, // Must be ignored after grace period
      adminNote: 'Employee arrived late due to bike breakdown',
    })
  );
  const body = await res.json();

  assertEquals(res.status, 201);
  assertEquals(body.attendance.is_late, true);
  assertEquals(body.attendance.is_admin_override, true);
  assertEquals(body.attendance.check_in, '2026-12-21T05:15:00.000Z');
  assertEquals(auditLogs[0]?.action, 'ADMIN_MANUAL_CHECK_IN');
  assertEquals(auditLogs[0]?.new_data?.after_grace_period, true);
});

Deno.test('Admin can enter any time (including after 10:30 AM and overnight check-out) and override is_late', async () => {
  const { deps, auditLogs } = buildDeps();
  const handler = createAdminAttendanceHandler(deps);

  const res = await handler(
    makeRequest({
      action: 'create',
      employeeId: EMP_ID,
      attendanceDate: '2026-12-21',
      status: 'present',
      checkIn: '2026-12-21T21:30:00+05:30',
      checkOut: '2026-12-22T06:00:00+05:30',
      overrideIsLate: false,
      adminNote: 'Approved overnight inventory shift',
    })
  );
  const body = await res.json();

  assertEquals(res.status, 201);
  assertEquals(body.attendance.is_late, false);
  assertEquals(body.attendance.is_admin_override, true);
  assertEquals(auditLogs[0]?.action, 'ADMIN_ATTENDANCE_CREATED');
});

Deno.test('Admin can perform independent manual_check_in and manual_check_out', async () => {
  const { deps, auditLogs } = buildDeps({
    findAttendanceByEmployeeAndDate: async () => EXISTING_RECORD,
  });
  const handler = createAdminAttendanceHandler(deps);

  const resOut = await handler(
    makeRequest({
      action: 'manual_check_out',
      employeeId: EMP_ID,
      attendanceDate: '2026-12-19',
      checkOut: '2026-12-19T21:30:00+05:30',
      adminNote: 'Employee forgot to check out at 9:30 PM',
    })
  );
  assertEquals(resOut.status, 200);
  assertEquals(auditLogs[0]?.action, 'ADMIN_MANUAL_CHECK_OUT');
  assertEquals(auditLogs[0]?.old_data?.employee_id, EMP_ID);
  assertEquals(auditLogs[0]?.old_data?.attendance_date, '2026-12-19');
  assertEquals(auditLogs[0]?.new_data?.employee_id, EMP_ID);
  assertEquals(auditLogs[0]?.new_data?.is_admin_override, true);
});

Deno.test('Admin can delete incorrect attendance record with reason and audit log', async () => {
  let deletedId: string | null = null;
  const { deps, auditLogs } = buildDeps({
    deleteAttendance: async (id) => {
      deletedId = id;
    },
  });
  const handler = createAdminAttendanceHandler(deps);

  const res = await handler(
    makeRequest({
      action: 'delete',
      attendanceId: ATT_ID,
      adminNote: 'Duplicate test entry created in error',
    })
  );

  assertEquals(res.status, 200);
  assertEquals(deletedId, ATT_ID);
  assertEquals(auditLogs[0]?.action, 'ADMIN_ATTENDANCE_DELETED');
  assertEquals(auditLogs[0]?.old_data?.status, 'present');
});
