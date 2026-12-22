import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  createAdminHolidaysHandler,
  type AdminHolidaysAuditInput,
  type AdminHolidaysDeps,
  type CompanyHolidayRecord,
} from './handler.ts';

const HOLIDAY_ID = '33333333-3333-4333-8333-333333333333';

const EXISTING_HOLIDAY: CompanyHolidayRecord = {
  id: HOLIDAY_ID,
  holiday_date: '2026-12-25',
  holiday_name: 'Christmas',
  created_by: 'admin-uuid',
  created_at: '2026-12-01T08:00:00.000Z',
};

function buildDeps(overrides: Partial<AdminHolidaysDeps> = {}): {
  deps: AdminHolidaysDeps;
  auditLogs: AdminHolidaysAuditInput[];
} {
  const auditLogs: AdminHolidaysAuditInput[] = [];

  const deps: AdminHolidaysDeps = {
    allowedOrigins: 'http://localhost:5173',
    getAuthUserIdFromJwt: async () => 'admin-uuid',
    isAdminUser: async () => true,
    listHolidays: async () => [EXISTING_HOLIDAY],
    findHolidayById: async () => EXISTING_HOLIDAY,
    hasDuplicateHolidayDate: async () => false,
    createHoliday: async (input) => ({
      id: HOLIDAY_ID,
      holiday_date: input.holiday_date,
      holiday_name: input.holiday_name,
      created_by: input.created_by,
      created_at: '2026-12-20T05:00:00.000Z',
    }),
    updateHoliday: async (_id, updates) => ({
      ...EXISTING_HOLIDAY,
      holiday_date: updates.holiday_date ?? EXISTING_HOLIDAY.holiday_date,
      holiday_name: updates.holiday_name ?? EXISTING_HOLIDAY.holiday_name,
    }),
    deleteHoliday: async () => undefined,
    writeAuditLog: async (entry) => {
      auditLogs.push(entry);
    },
    ...overrides,
  };

  return { deps, auditLogs };
}

function makeRequest(body: unknown, authHeader = 'Bearer valid-admin-jwt'): Request {
  return new Request('https://example.supabase.co/functions/v1/admin-holidays', {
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
  const handler = createAdminHolidaysHandler(deps);

  assertEquals((await handler(makeRequest({ action: 'list' }, ''))).status, 401);
  assertEquals((await handler(makeRequest({ action: 'list' }))).status, 403);
});

Deno.test('List holidays supports year filtering and rejects invalid year', async () => {
  let capturedYear: number | undefined;
  const { deps } = buildDeps({
    listHolidays: async (year) => {
      capturedYear = year;
      return [EXISTING_HOLIDAY];
    },
  });

  const handler = createAdminHolidaysHandler(deps);
  const res = await handler(makeRequest({ action: 'list', year: 2026 }));
  assertEquals(res.status, 200);
  assertEquals(capturedYear, 2026);

  const badYear = await handler(makeRequest({ action: 'list', year: 1899 }));
  assertEquals(badYear.status, 400);
});

Deno.test('Create holiday validates date, blocks duplicates, and logs audit event', async () => {
  const { deps, auditLogs } = buildDeps();
  const handler = createAdminHolidaysHandler(deps);

  const badDate = await handler(
    makeRequest({ action: 'create', holidayDate: '2026-02-30', holidayName: 'Invalid' })
  );
  assertEquals(badDate.status, 400);

  const valid = await handler(
    makeRequest({ action: 'create', holidayDate: '2026-01-26', holidayName: 'Republic Day' })
  );
  assertEquals(valid.status, 201);
  assertEquals(auditLogs[0]?.action, 'ADMIN_HOLIDAY_CREATED');

  const dup = buildDeps({ hasDuplicateHolidayDate: async () => true });
  const dupRes = await createAdminHolidaysHandler(dup.deps)(
    makeRequest({ action: 'create', holidayDate: '2026-12-25', holidayName: 'Christmas' })
  );
  assertEquals(dupRes.status, 409);
});

Deno.test('Update and delete holiday record audit_logs with before/after data', async () => {
  const { deps, auditLogs } = buildDeps();
  const handler = createAdminHolidaysHandler(deps);

  const updated = await handler(
    makeRequest({
      action: 'update',
      holidayId: HOLIDAY_ID,
      holidayName: 'Christmas Day',
    })
  );
  assertEquals(updated.status, 200);
  assertEquals(auditLogs[0]?.action, 'ADMIN_HOLIDAY_UPDATED');
  assertEquals(auditLogs[0]?.old_data?.holiday_name, 'Christmas');
  assertEquals(auditLogs[0]?.new_data?.holiday_name, 'Christmas Day');

  const deleted = await handler(
    makeRequest({
      action: 'delete',
      holidayId: HOLIDAY_ID,
    })
  );
  assertEquals(deleted.status, 200);
  assertEquals(auditLogs[1]?.action, 'ADMIN_HOLIDAY_DELETED');
  assertEquals(auditLogs[1]?.old_data?.holiday_date, '2026-12-25');
});
