import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  createAttendanceReportsHandler,
  type AttendanceReportsDeps,
  type ReportAttendanceRow,
  type ReportEmployee,
} from './handler.ts';

const EMP_1: ReportEmployee = {
  id: '11111111-1111-4111-8111-111111111111',
  employee_code: 'EMP001',
  full_name: 'Ravi Kumar',
  is_active: true,
};

function buildDeps(overrides: Partial<AttendanceReportsDeps> = {}): AttendanceReportsDeps {
  return {
    allowedOrigins: 'http://localhost:5173',
    // Wednesday 2026-12-09 18:00 IST
    now: () => new Date('2026-12-09T18:00:00+05:30'),
    getAuthUserIdFromJwt: async () => 'admin-uuid',
    isAdminUser: async () => true,
    listEmployees: async () => [EMP_1],
    listCompanyHolidayDates: async () => [],
    listAttendanceInRange: async () => [],
    ...overrides,
  };
}

function makeRequest(body: unknown, authHeader = 'Bearer valid-admin-jwt'): Request {
  return new Request('https://example.supabase.co/functions/v1/attendance-reports', {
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
  const handler = createAttendanceReportsHandler(buildDeps({ isAdminUser: async () => false }));

  assertEquals((await handler(makeRequest({ reportType: 'monthly', year: 2026, month: 12 }, ''))).status, 401);
  assertEquals((await handler(makeRequest({ reportType: 'monthly', year: 2026, month: 12 }))).status, 403);
});

Deno.test('Monthly report excludes future dates, Sundays, and holidays; does not double-count Late in Present; tracks manual check-ins', async () => {
  // Dec 1–9, 2026:
  // Dec 1 (Tue) - Present (on time)
  // Dec 2 (Wed) - Present + Late (counts as Late Comer only, NOT double-counted in Present)
  // Dec 3 (Thu) - Company Holiday (excluded from working days)
  // Dec 4 (Fri) - Leave (non-present working day)
  // Dec 5 (Sat) - Present (working day)
  // Dec 6 (Sun) - Sunday (excluded from working days)
  // Dec 7 (Mon) - Missing record -> Absent
  // Dec 8 (Tue) - Explicit Absent -> Absent
  // Dec 9 (Wed) - Present (Admin manual check-in after cutoff -> Late Comer + manual)
  // Dec 10–31   - Future dates -> excluded!
  // Total elapsed working days = 7 (1,2,4,5,7,8,9). On-time Present = 2 (1,5). Late = 2 (2,9). Manual = 1 (9). Leave = 1. Absent = 2.
  const rows: ReportAttendanceRow[] = [
    { employee_id: EMP_1.id, attendance_date: '2026-12-01', status: 'present', is_late: false },
    { employee_id: EMP_1.id, attendance_date: '2026-12-02', status: 'present', is_late: true },
    { employee_id: EMP_1.id, attendance_date: '2026-12-04', status: 'leave', is_late: false },
    { employee_id: EMP_1.id, attendance_date: '2026-12-05', status: 'present', is_late: false },
    { employee_id: EMP_1.id, attendance_date: '2026-12-08', status: 'absent', is_late: false },
    {
      employee_id: EMP_1.id,
      attendance_date: '2026-12-09',
      status: 'present',
      is_late: true,
      is_admin_override: true,
      check_in: '2026-12-09T05:30:00.000Z',
    },
  ];

  const handler = createAttendanceReportsHandler(
    buildDeps({
      listCompanyHolidayDates: async () => ['2026-12-03'],
      listAttendanceInRange: async () => rows,
    })
  );

  const res = await handler(makeRequest({ reportType: 'monthly', year: 2026, month: 12 }));
  const body = await res.json();

  assertEquals(res.status, 200);
  assertEquals(body.period_end, '2026-12-09');
  assertEquals(body.summaries[0], {
    employee_id: EMP_1.id,
    employee_code: 'EMP001',
    full_name: 'Ravi Kumar',
    is_active: true,
    present_days: 2,
    late_days: 2,
    admin_manual_check_in_days: 1,
    absent_days: 2,
    leave_days: 1,
    sundays: 1,
    company_holidays: 1,
    total_working_days: 7,
    attendance_percentage: 57.14,
  });
});

Deno.test('Future month returns zero counts without querying future dates', async () => {
  const handler = createAttendanceReportsHandler(
    buildDeps({
      now: () => new Date('2026-12-09T18:00:00+05:30'),
    })
  );

  const res = await handler(makeRequest({ reportType: 'monthly', year: 2027, month: 1 }));
  const body = await res.json();

  assertEquals(res.status, 200);
  assertEquals(body.period_end, null);
  assertEquals(body.summaries[0].total_working_days, 0);
  assertEquals(body.summaries[0].attendance_percentage, 0);
});

Deno.test('Yearly report with employeeId filter returns 404 when employee does not exist', async () => {
  const handler = createAttendanceReportsHandler(
    buildDeps({
      listEmployees: async () => [],
    })
  );

  const res = await handler(
    makeRequest({
      reportType: 'yearly',
      year: 2026,
      employeeId: EMP_1.id,
    })
  );
  assertEquals(res.status, 404);
});
