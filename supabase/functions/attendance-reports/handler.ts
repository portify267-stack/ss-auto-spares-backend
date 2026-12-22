import { buildCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import { getIstDateTimeParts } from '../_shared/dates.ts';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface ReportEmployee {
  id: string;
  employee_code: string;
  full_name: string;
  is_active: boolean;
}

export interface ReportAttendanceRow {
  employee_id: string;
  attendance_date: string;
  status: 'present' | 'absent' | 'leave' | 'holiday';
  is_late: boolean;
  is_admin_override?: boolean;
  check_in?: string | null;
}

export interface EmployeeAttendanceSummary {
  employee_id: string;
  employee_code: string;
  full_name: string;
  is_active: boolean;
  present_days: number;
  late_days: number;
  admin_manual_check_in_days: number;
  absent_days: number;
  leave_days: number;
  sundays: number;
  company_holidays: number;
  total_working_days: number;
  attendance_percentage: number;
}

export interface AttendanceReportsDeps {
  allowedOrigins?: string;
  now?: () => Date;
  getAuthUserIdFromJwt: (jwt: string) => Promise<string | null>;
  isAdminUser: (userId: string) => Promise<boolean>;
  listEmployees: (employeeId?: string) => Promise<ReportEmployee[]>;
  listCompanyHolidayDates: (startDate: string, endDate: string) => Promise<string[]>;
  listAttendanceInRange: (
    startDate: string,
    endDate: string,
    employeeId?: string
  ) => Promise<ReportAttendanceRow[]>;
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.get('authorization');
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? null;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function getLastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function enumerateCalendarDates(startDate: string, endDate: string): string[] {
  if (startDate > endDate) return [];

  const [sy, sm, sd] = startDate.split('-').map(Number);
  const [ey, em, ed] = endDate.split('-').map(Number);

  const cursor = new Date(Date.UTC(sy, sm - 1, sd));
  const end = new Date(Date.UTC(ey, em - 1, ed));
  const dates: string[] = [];

  while (cursor.getTime() <= end.getTime()) {
    dates.push(
      `${cursor.getUTCFullYear()}-${pad2(cursor.getUTCMonth() + 1)}-${pad2(cursor.getUTCDate())}`
    );
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  return dates;
}

function isSundayUtcDate(isoDate: string): boolean {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 0;
}

export function computeEmployeeSummary(
  employee: ReportEmployee,
  elapsedDates: string[],
  holidayDates: Set<string>,
  attendanceByDate: Map<string, ReportAttendanceRow>
): EmployeeAttendanceSummary {
  let presentDays = 0;
  let lateDays = 0;
  let adminManualCheckInDays = 0;
  let absentDays = 0;
  let leaveDays = 0;
  let sundays = 0;
  let companyHolidays = 0;
  let totalWorkingDays = 0;

  for (const dateStr of elapsedDates) {
    if (isSundayUtcDate(dateStr)) {
      sundays++;
      continue;
    }

    if (holidayDates.has(dateStr)) {
      companyHolidays++;
      continue;
    }

    totalWorkingDays++;
    const record = attendanceByDate.get(dateStr);

    if (!record || record.status === 'absent') {
      absentDays++;
    } else if (record.status === 'present') {
      if (record.is_admin_override && record.check_in !== null && record.check_in !== undefined) {
        adminManualCheckInDays++;
      }
      if (record.is_late) {
        lateDays++;
      } else {
        presentDays++;
      }
    } else if (record.status === 'leave') {
      leaveDays++;
    } else {
      // Unexpected 'holiday' status on a non-holiday working day counts as non-present absent
      absentDays++;
    }
  }

  const attendedDays = presentDays + lateDays;
  const attendancePercentage =
    totalWorkingDays === 0 ? 0 : Math.round((attendedDays / totalWorkingDays) * 10000) / 100;

  return {
    employee_id: employee.id,
    employee_code: employee.employee_code,
    full_name: employee.full_name,
    is_active: employee.is_active,
    present_days: presentDays,
    late_days: lateDays,
    admin_manual_check_in_days: adminManualCheckInDays,
    absent_days: absentDays,
    leave_days: leaveDays,
    sundays,
    company_holidays: companyHolidays,
    total_working_days: totalWorkingDays,
    attendance_percentage: attendancePercentage,
  };
}

export function createAttendanceReportsHandler(deps: AttendanceReportsDeps) {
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

    // 1. Verify admin JWT and profiles.role on every request.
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
    const reportType = body.reportType;
    if (reportType !== 'monthly' && reportType !== 'yearly') {
      return jsonResponse(
        { error: 'reportType must be "monthly" or "yearly".' },
        400,
        origin,
        deps.allowedOrigins
      );
    }

    const year = typeof body.year === 'number' ? body.year : Number(body.year);
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return jsonResponse(
        { error: 'year must be a valid integer between 2000 and 2100.' },
        400,
        origin,
        deps.allowedOrigins
      );
    }

    let month: number | undefined;
    if (reportType === 'monthly') {
      month = typeof body.month === 'number' ? body.month : Number(body.month);
      if (!Number.isInteger(month) || month < 1 || month > 12) {
        return jsonResponse(
          { error: 'month must be an integer between 1 and 12 for monthly reports.' },
          400,
          origin,
          deps.allowedOrigins
        );
      }
    }

    let employeeId: string | undefined;
    if (body.employeeId !== undefined && body.employeeId !== null && body.employeeId !== '') {
      if (typeof body.employeeId !== 'string' || !UUID_PATTERN.test(body.employeeId.trim())) {
        return jsonResponse({ error: 'Invalid employeeId.' }, 400, origin, deps.allowedOrigins);
      }
      employeeId = body.employeeId.trim();
    }

    try {
      const todayIst = getIstDateTimeParts(getNow()).date;
      const rangeStart =
        reportType === 'monthly' ? `${year}-${pad2(month!)}-01` : `${year}-01-01`;
      const rangeEndCandidate =
        reportType === 'monthly'
          ? `${year}-${pad2(month!)}-${pad2(getLastDayOfMonth(year, month!))}`
          : `${year}-12-31`;

      // Exclude future dates beyond today (Asia/Kolkata).
      const effectiveEnd = rangeEndCandidate <= todayIst ? rangeEndCandidate : todayIst;
      const elapsedDates = enumerateCalendarDates(rangeStart, effectiveEnd);

      const employees = await deps.listEmployees(employeeId);
      if (employeeId && employees.length === 0) {
        return jsonResponse({ error: 'Employee not found.' }, 404, origin, deps.allowedOrigins);
      }

      const [holidayList, attendanceRows] =
        elapsedDates.length === 0
          ? [[], []]
          : await Promise.all([
              deps.listCompanyHolidayDates(rangeStart, effectiveEnd),
              deps.listAttendanceInRange(rangeStart, effectiveEnd, employeeId),
            ]);

      const holidaySet = new Set(holidayList);
      const attendanceByEmployee = new Map<string, Map<string, ReportAttendanceRow>>();

      for (const row of attendanceRows) {
        let empMap = attendanceByEmployee.get(row.employee_id);
        if (!empMap) {
          empMap = new Map<string, ReportAttendanceRow>();
          attendanceByEmployee.set(row.employee_id, empMap);
        }
        empMap.set(row.attendance_date, row);
      }

      const summaries = employees.map((emp) =>
        computeEmployeeSummary(
          emp,
          elapsedDates,
          holidaySet,
          attendanceByEmployee.get(emp.id) ?? new Map<string, ReportAttendanceRow>()
        )
      );

      return jsonResponse(
        {
          report_type: reportType,
          year,
          ...(month !== undefined ? { month } : {}),
          period_start: rangeStart,
          period_end: elapsedDates.length > 0 ? effectiveEnd : null,
          as_of_date_ist: todayIst,
          summaries,
        },
        200,
        origin,
        deps.allowedOrigins
      );
    } catch {
      return jsonResponse(
        { error: 'Unable to generate attendance report right now.' },
        500,
        origin,
        deps.allowedOrigins
      );
    }
  };
}
