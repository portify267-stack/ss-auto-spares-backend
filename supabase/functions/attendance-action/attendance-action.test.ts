import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  createAttendanceActionHandler,
  type AttendanceActionDeps,
  type AttendanceAuditLogInput,
  type AttendanceRecord,
} from './handler.ts';

function istDate(istIsoWithOffset: string): Date {
  return new Date(istIsoWithOffset);
}

function buildDeps(overrides: Partial<AttendanceActionDeps> = {}): {
  deps: AttendanceActionDeps;
  auditLogs: AttendanceAuditLogInput[];
} {
  const auditLogs: AttendanceAuditLogInput[] = [];

  const baseRecord: AttendanceRecord = {
    id: 'att-uuid-1',
    employee_id: 'emp-uuid-1',
    attendance_date: '2026-12-21', // Monday
    status: 'present',
    check_in: '2026-12-21T02:45:00.000Z', // 08:15 IST
    check_out: null,
    is_late: false,
    admin_note: null,
    created_at: '2026-12-21T02:45:00.000Z',
    updated_at: '2026-12-21T02:45:00.000Z',
  };

  const deps: AttendanceActionDeps = {
    allowedOrigins: 'http://localhost:5173',
    now: () => istDate('2026-12-21T08:15:00+05:30'), // Monday 08:15 IST
    getAuthUserIdFromJwt: async () => 'auth-uuid-1',
    getUserRole: async () => 'employee',
    getEmployeeByAuthUserId: async () => ({
      id: 'emp-uuid-1',
      employee_code: 'EMP001',
      full_name: 'Ravi Kumar',
      is_active: true,
      shift_check_in: '09:00:00',
      shift_check_out: '18:00:00',
    }),
    getCompanyHolidayName: async () => null,
    getAttendanceForDate: async () => null,
    insertCheckIn: async (input) => ({
      ...baseRecord,
      attendance_date: input.attendanceDate,
      check_in: input.checkInIso,
      is_late: input.isLate,
      scheduled_check_in: input.scheduledCheckIn,
      scheduled_check_out: input.scheduledCheckOut,
    }),
    updateCheckOutIfUnset: async (input) => ({
      ...baseRecord,
      check_out: input.checkOutIso,
    }),
    writeAuditLog: async (entry) => {
      auditLogs.push(entry);
    },
    ...overrides,
  };

  return { deps, auditLogs };
}

function makeRequest(body: unknown, authHeader = 'Bearer valid-employee-jwt'): Request {
  return new Request('https://example.supabase.co/functions/v1/attendance-action', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'http://localhost:5173',
      ...(authHeader ? { Authorization: authHeader } : {}),
    },
    body: JSON.stringify(body),
  });
}

Deno.test('Invalid session, non-employee role, or inactive employee is rejected', async () => {
  const noJwt = buildDeps();
  assertEquals((await createAttendanceActionHandler(noJwt.deps)(makeRequest({ action: 'check_in' }, ''))).status, 401);

  const adminRole = buildDeps({ getUserRole: async () => 'admin' });
  assertEquals((await createAttendanceActionHandler(adminRole.deps)(makeRequest({ action: 'check_in' }))).status, 403);

  const inactive = buildDeps({
    getEmployeeByAuthUserId: async () => ({
      id: 'emp-uuid-1',
      employee_code: 'EMP001',
      full_name: 'Ravi Kumar',
      is_active: false,
      shift_check_in: '09:00:00',
      shift_check_out: '18:00:00',
    }),
  });
  assertEquals((await createAttendanceActionHandler(inactive.deps)(makeRequest({ action: 'check_in' }))).status, 403);
});

Deno.test('9:00 AM shift: check-in at 8:55 AM is Present (not late) and snapshots shift', async () => {
  const { deps, auditLogs } = buildDeps({
    now: () => istDate('2026-12-21T08:55:00+05:30'),
  });

  const res = await createAttendanceActionHandler(deps)(
    makeRequest({ action: 'check_in', checkIn: '2020-01-01T00:00:00Z' })
  );
  const body = await res.json();

  assertEquals(res.status, 201);
  assertEquals(body.attendance.status, 'present');
  assertEquals(body.attendance.is_late, false);
  assertEquals(body.attendance.scheduled_check_in, '09:00:00');
  assertEquals(body.attendance.scheduled_check_out, '18:00:00');
  assertEquals(auditLogs[0]?.action, 'EMPLOYEE_CHECK_IN');
});

Deno.test('9:00 AM shift: check-in at 9:30 AM and exact 10:00 AM cutoff are Late Comer with pending approval', async () => {
  let capturedMinutes = 0;
  let capturedReason: string | null = null;
  const makeLateDeps = (iso: string) =>
    buildDeps({
      now: () => istDate(iso),
      checkInWithLateApproval: async (input) => {
        capturedMinutes = input.lateMinutes;
        capturedReason = input.employeeReason;
        const attendance: AttendanceRecord = {
          id: 'att-uuid-1',
          employee_id: input.employeeId,
          attendance_date: input.attendanceDate,
          status: 'present',
          check_in: input.checkInIso,
          check_out: null,
          is_late: true,
          scheduled_check_in: input.scheduledCheckIn,
          scheduled_check_out: input.scheduledCheckOut,
          admin_note: null,
          created_at: input.checkInIso,
          updated_at: input.checkInIso,
        };
        return {
          attendance,
          lateApproval: {
            id: 'late-app-1',
            attendance_id: attendance.id,
            employee_id: input.employeeId,
            attendance_date: input.attendanceDate,
            actual_check_in: input.checkInIso,
            expected_check_in: input.expectedCheckInIso,
            late_minutes: input.lateMinutes,
            employee_reason: input.employeeReason,
            approval_status: 'pending',
          },
        };
      },
    });

  const res930 = await createAttendanceActionHandler(
    makeLateDeps('2026-12-21T09:30:00+05:30').deps
  )(makeRequest({ action: 'check_in', lateReason: 'Traffic delay' }));
  const body930 = await res930.json();

  assertEquals(res930.status, 201);
  assertEquals(body930.attendance.is_late, true);
  assertEquals(capturedMinutes, 30);
  assertEquals(capturedReason, 'Traffic delay');
  assertEquals(body930.lateApproval.approval_status, 'pending');

  const res1000 = await createAttendanceActionHandler(
    makeLateDeps('2026-12-21T10:00:00+05:30').deps
  )(makeRequest({ action: 'check_in' }));
  const body1000 = await res1000.json();
  assertEquals(res1000.status, 201);
  assertEquals(body1000.attendance.is_late, true);
  assertEquals(capturedMinutes, 60);
});

Deno.test('9:00 AM shift: check-in after 10:00 AM IST is blocked', async () => {
  const { deps } = buildDeps({
    now: () => istDate('2026-12-21T10:00:01+05:30'),
  });

  const res = await createAttendanceActionHandler(deps)(makeRequest({ action: 'check_in' }));
  assertEquals(res.status, 400);
});

Deno.test('Employee A (8:00 AM) and Employee B (10:00 AM) receive independent shift calculations at 9:05 AM', async () => {
  const empA = buildDeps({
    now: () => istDate('2026-12-21T09:05:00+05:30'),
    getEmployeeByAuthUserId: async () => ({
      id: 'emp-a',
      employee_code: 'EMP-A',
      full_name: 'Employee A',
      is_active: true,
      shift_check_in: '08:00:00',
      shift_check_out: '17:00:00',
    }),
  });
  const resA = await createAttendanceActionHandler(empA.deps)(makeRequest({ action: 'check_in' }));
  assertEquals(resA.status, 400); // Past 9:00 AM cutoff

  const empB = buildDeps({
    now: () => istDate('2026-12-21T09:05:00+05:30'),
    getEmployeeByAuthUserId: async () => ({
      id: 'emp-b',
      employee_code: 'EMP-B',
      full_name: 'Employee B',
      is_active: true,
      shift_check_in: '10:00:00',
      shift_check_out: '19:00:00',
    }),
  });
  const resB = await createAttendanceActionHandler(empB.deps)(makeRequest({ action: 'check_in' }));
  const bodyB = await resB.json();
  assertEquals(resB.status, 201); // On time for 10:00 AM shift
  assertEquals(bodyB.attendance.is_late, false);
});

Deno.test('Saturday is a normal working day', async () => {
  // 2026-12-26 is Saturday
  const { deps } = buildDeps({
    now: () => istDate('2026-12-26T08:20:00+05:30'),
  });

  const res = await createAttendanceActionHandler(deps)(makeRequest({ action: 'check_in' }));
  const body = await res.json();

  assertEquals(res.status, 201);
  assertEquals(body.attendance.attendance_date, '2026-12-26');
  assertEquals(body.attendance.is_late, false);
});

Deno.test('Sunday and company holidays reject self check-in/check-out', async () => {
  // 2026-12-20 is Sunday
  const sunday = buildDeps({
    now: () => istDate('2026-12-20T08:15:00+05:30'),
  });
  assertEquals((await createAttendanceActionHandler(sunday.deps)(makeRequest({ action: 'check_in' }))).status, 400);

  const holiday = buildDeps({
    now: () => istDate('2026-12-25T08:15:00+05:30'),
    getCompanyHolidayName: async () => 'Christmas',
  });
  assertEquals((await createAttendanceActionHandler(holiday.deps)(makeRequest({ action: 'check_in' }))).status, 400);
});

Deno.test('Duplicate check-in and concurrent check-in race return 409', async () => {
  const alreadyCheckedIn = buildDeps({
    getAttendanceForDate: async () => ({
      id: 'att-1',
      employee_id: 'emp-uuid-1',
      attendance_date: '2026-12-21',
      status: 'present',
      check_in: '2026-12-21T02:45:00.000Z',
      check_out: null,
      is_late: false,
      admin_note: null,
      created_at: '2026-12-21T02:45:00.000Z',
      updated_at: '2026-12-21T02:45:00.000Z',
    }),
  });
  assertEquals((await createAttendanceActionHandler(alreadyCheckedIn.deps)(makeRequest({ action: 'check_in' }))).status, 409);

  const concurrentInsert = buildDeps({
    insertCheckIn: async () => {
      throw { code: '23505', message: 'duplicate key value violates unique constraint' };
    },
  });
  assertEquals((await createAttendanceActionHandler(concurrentInsert.deps)(makeRequest({ action: 'check_in' }))).status, 409);
});

Deno.test('Check-out succeeds once, rejects without check-in, and handles concurrent check-out race', async () => {
  const noCheckIn = buildDeps({ getAttendanceForDate: async () => null });
  assertEquals((await createAttendanceActionHandler(noCheckIn.deps)(makeRequest({ action: 'check_out' }))).status, 400);

  const existingCheckIn: AttendanceRecord = {
    id: 'att-1',
    employee_id: 'emp-uuid-1',
    attendance_date: '2026-12-21',
    status: 'present',
    check_in: '2026-12-21T02:45:00.000Z',
    check_out: null,
    is_late: false,
    admin_note: null,
    created_at: '2026-12-21T02:45:00.000Z',
    updated_at: '2026-12-21T02:45:00.000Z',
  };

  const validOut = buildDeps({
    now: () => istDate('2026-12-21T18:00:00+05:30'),
    getAttendanceForDate: async () => existingCheckIn,
  });
  const resOut = await createAttendanceActionHandler(validOut.deps)(makeRequest({ action: 'check_out' }));
  assertEquals(resOut.status, 200);
  assertEquals(validOut.auditLogs[0]?.action, 'EMPLOYEE_CHECK_OUT');

  const concurrentOut = buildDeps({
    now: () => istDate('2026-12-21T18:00:00+05:30'),
    getAttendanceForDate: async () => existingCheckIn,
    updateCheckOutIfUnset: async () => null, // Lost atomic race
  });
  assertEquals((await createAttendanceActionHandler(concurrentOut.deps)(makeRequest({ action: 'check_out' }))).status, 409);
});
