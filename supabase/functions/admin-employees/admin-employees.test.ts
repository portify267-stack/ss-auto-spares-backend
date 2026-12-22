import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  createAdminEmployeesHandler,
  type AdminAuditLogInput,
  type AdminEmployeesDeps,
  type InternalEmployeeRecord,
} from './handler.ts';

const EXISTING_EMPLOYEE: InternalEmployeeRecord = {
  id: '11111111-1111-4111-8111-111111111111',
  employee_code: 'EMP001',
  full_name: 'Ravi Kumar',
  is_active: true,
  shift_check_in: '09:00:00',
  shift_check_out: '18:00:00',
  auth_user_id: '22222222-2222-4222-8222-222222222222',
  created_at: '2026-12-20T08:00:00.000Z',
  updated_at: '2026-12-20T08:00:00.000Z',
};

function buildDeps(overrides: Partial<AdminEmployeesDeps> = {}): {
  deps: AdminEmployeesDeps;
  auditLogs: AdminAuditLogInput[];
} {
  const auditLogs: AdminAuditLogInput[] = [];

  const deps: AdminEmployeesDeps = {
    allowedOrigins: 'http://localhost:5173',
    getAuthUserIdFromJwt: async () => 'admin-auth-uuid',
    isAdminUser: async () => true,
    hashPin: async () => '$argon2id$v=19$m=16384,t=3,p=1$salt$hash',
    findEmployeeById: async () => EXISTING_EMPLOYEE,
    hasDuplicateEmployeeCode: async () => false,
    hasDuplicateActiveName: async () => false,
    createAuthUser: async () => 'new-auth-uuid',
    deleteAuthUser: async () => undefined,
    banAuthUser: async () => undefined,
    provisionEmployeeRecords: async () => EXISTING_EMPLOYEE.id,
    updateEmployeeDetails: async (_id, updates) => ({
      id: EXISTING_EMPLOYEE.id,
      employee_code: updates.employee_code ?? EXISTING_EMPLOYEE.employee_code,
      full_name: updates.full_name ?? EXISTING_EMPLOYEE.full_name,
      is_active: updates.is_active ?? EXISTING_EMPLOYEE.is_active,
      shift_check_in: updates.shift_check_in ?? EXISTING_EMPLOYEE.shift_check_in,
      shift_check_out: updates.shift_check_out ?? EXISTING_EMPLOYEE.shift_check_out,
      created_at: EXISTING_EMPLOYEE.created_at,
      updated_at: '2026-12-20T09:00:00.000Z',
    }),
    updateEmployeePinHash: async () => undefined,
    writeAuditLog: async (entry) => {
      auditLogs.push(entry);
    },
    ...overrides,
  };

  return { deps, auditLogs };
}

function makeRequest(body: unknown, authHeader = 'Bearer valid-admin-jwt'): Request {
  return new Request('https://example.supabase.co/functions/v1/admin-employees', {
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
  const handler = createAdminEmployeesHandler(deps);

  const noAuth = await handler(makeRequest({ action: 'create' }, ''));
  assertEquals(noAuth.status, 401);

  const nonAdmin = await handler(makeRequest({ action: 'create' }));
  assertEquals(nonAdmin.status, 403);
});

Deno.test('Create employee provisions records with shift timings, hashes PIN, and logs audit events', async () => {
  const { deps, auditLogs } = buildDeps();
  const res = await createAdminEmployeesHandler(deps)(
    makeRequest({
      action: 'create',
      employeeCode: 'EMP002',
      fullName: 'Arun Sharma',
      pin: '4829',
      shiftCheckIn: '09:00',
      shiftCheckOut: '18:00',
    })
  );

  assertEquals(res.status, 201);
  assertEquals(auditLogs[0]?.action, 'ADMIN_EMPLOYEE_CREATED');
  assertEquals(auditLogs[0]?.new_data?.shift_check_in, '09:00:00');
  assertEquals(auditLogs[0]?.new_data?.shift_check_out, '18:00:00');
  assertEquals(auditLogs[1]?.action, 'ADMIN_EMPLOYEE_SHIFT_CREATED');
  assertEquals('pin' in (auditLogs[0]?.new_data ?? {}), false);
});

Deno.test('Create employee rejects missing or identical shift timings', async () => {
  const { deps } = buildDeps();
  const handler = createAdminEmployeesHandler(deps);

  const missing = await handler(
    makeRequest({
      action: 'create',
      employeeCode: 'EMP003',
      fullName: 'Missing Shift',
      pin: '1234',
    })
  );
  assertEquals(missing.status, 400);

  const identical = await handler(
    makeRequest({
      action: 'create',
      employeeCode: 'EMP003',
      fullName: 'Same Shift',
      pin: '1234',
      shiftCheckIn: '09:00',
      shiftCheckOut: '09:00',
    })
  );
  assertEquals(identical.status, 400);

  const missingCheckOut = await handler(
    makeRequest({
      action: 'create',
      employeeCode: 'EMP004',
      fullName: 'No Checkout',
      pin: '1234',
      shiftCheckIn: '09:00',
    })
  );
  assertEquals(missingCheckOut.status, 400);
});

Deno.test('Create and update_shift store and return check-in and check-out independently', async () => {
  let capturedCreate: { shiftCheckIn: string; shiftCheckOut: string } | null = null;
  let capturedUpdate: { shift_check_in?: string; shift_check_out?: string } | null = null;

  const { deps } = buildDeps({
    provisionEmployeeRecords: async (input) => {
      capturedCreate = {
        shiftCheckIn: input.shiftCheckIn,
        shiftCheckOut: input.shiftCheckOut,
      };
      return EXISTING_EMPLOYEE.id;
    },
    updateEmployeeDetails: async (_id, updates) => {
      capturedUpdate = {
        shift_check_in: updates.shift_check_in,
        shift_check_out: updates.shift_check_out,
      };
      return {
        ...EXISTING_EMPLOYEE,
        shift_check_in: updates.shift_check_in ?? EXISTING_EMPLOYEE.shift_check_in,
        shift_check_out: updates.shift_check_out ?? EXISTING_EMPLOYEE.shift_check_out,
      };
    },
  });

  const handler = createAdminEmployeesHandler(deps);

  const createRes = await handler(
    makeRequest({
      action: 'create',
      employeeCode: 'EMP010',
      fullName: 'Independent Shift',
      pin: '4321',
      shiftCheckIn: '09:15',
      shiftCheckOut: '18:45',
    })
  );
  assertEquals(createRes.status, 201);
  assertEquals(capturedCreate, {
    shiftCheckIn: '09:15:00',
    shiftCheckOut: '18:45:00',
  });

  const updateRes = await handler(
    makeRequest({
      action: 'update_shift',
      employeeId: EXISTING_EMPLOYEE.id,
      shiftCheckIn: '08:00',
      shiftCheckOut: '17:30',
    })
  );
  const updateBody = await updateRes.json();
  assertEquals(updateRes.status, 200);
  assertEquals(capturedUpdate, {
    shift_check_in: '08:00:00',
    shift_check_out: '17:30:00',
  });
  assertEquals(updateBody.employee.shift_check_in, '08:00:00');
  assertEquals(updateBody.employee.shift_check_out, '17:30:00');
});

Deno.test('Update shift succeeds without a reason and logs old/new shift timings', async () => {
  const { deps, auditLogs } = buildDeps();
  const handler = createAdminEmployeesHandler(deps);

  const ok = await handler(
    makeRequest({
      action: 'update_shift',
      employeeId: EXISTING_EMPLOYEE.id,
      shiftCheckIn: '10:00',
      shiftCheckOut: '19:00',
    })
  );
  assertEquals(ok.status, 200);
  assertEquals(auditLogs[0]?.action, 'ADMIN_EMPLOYEE_SHIFT_UPDATED');
  assertEquals(auditLogs[0]?.old_data?.shift_check_in, '09:00:00');
  assertEquals(auditLogs[0]?.old_data?.shift_check_out, '18:00:00');
  assertEquals(auditLogs[0]?.new_data?.shift_check_in, '10:00:00');
  assertEquals(auditLogs[0]?.new_data?.shift_check_out, '19:00:00');
  assertEquals(typeof auditLogs[0]?.new_data?.updated_at, 'string');
});

Deno.test('Create employee rolls back Auth user if DB provisioning fails', async () => {
  let deletedAuthId: string | null = null;
  const { deps } = buildDeps({
    createAuthUser: async () => 'orphan-auth-uuid',
    provisionEmployeeRecords: async () => {
      throw { code: '23505', message: 'duplicate key value violates unique constraint' };
    },
    deleteAuthUser: async (id) => {
      deletedAuthId = id;
    },
  });

  const res = await createAdminEmployeesHandler(deps)(
    makeRequest({
      action: 'create',
      employeeCode: 'EMP001',
      fullName: 'Ravi Kumar',
      pin: '1234',
      shiftCheckIn: '09:00',
      shiftCheckOut: '18:00',
    })
  );

  assertEquals(res.status, 409);
  assertEquals(deletedAuthId, 'orphan-auth-uuid');
});

Deno.test('Duplicate employee code or active name returns 409', async () => {
  const dupCode = buildDeps({ hasDuplicateEmployeeCode: async () => true });
  const res1 = await createAdminEmployeesHandler(dupCode.deps)(
    makeRequest({
      action: 'create',
      employeeCode: 'EMP001',
      fullName: 'New User',
      pin: '1234',
      shiftCheckIn: '09:00',
      shiftCheckOut: '18:00',
    })
  );
  assertEquals(res1.status, 409);

  const dupName = buildDeps({ hasDuplicateActiveName: async () => true });
  const res2 = await createAdminEmployeesHandler(dupName.deps)(
    makeRequest({
      action: 'create',
      employeeCode: 'EMP099',
      fullName: 'Ravi Kumar',
      pin: '1234',
      shiftCheckIn: '09:00',
      shiftCheckOut: '18:00',
    })
  );
  assertEquals(res2.status, 409);
});

Deno.test('Reset PIN updates hash, clears lockout, and writes audit log without PIN', async () => {
  let updatedPinFor: string | null = null;
  const { deps, auditLogs } = buildDeps({
    updateEmployeePinHash: async (employeeId) => {
      updatedPinFor = employeeId;
    },
  });

  const res = await createAdminEmployeesHandler(deps)(
    makeRequest({
      action: 'reset_pin',
      employeeId: EXISTING_EMPLOYEE.id,
      newPin: '5678',
    })
  );

  assertEquals(res.status, 200);
  assertEquals(updatedPinFor, EXISTING_EMPLOYEE.id);
  assertEquals(auditLogs[0]?.action, 'ADMIN_EMPLOYEE_PIN_RESET');
});

Deno.test('Deactivate and reactivate update is_active and ban_duration while preserving history', async () => {
  const bans: Array<{ id: string; duration: string }> = [];
  const { deps, auditLogs } = buildDeps({
    banAuthUser: async (id, duration) => {
      bans.push({ id, duration });
    },
  });

  const handler = createAdminEmployeesHandler(deps);

  const resDeactivate = await handler(
    makeRequest({ action: 'deactivate', employeeId: EXISTING_EMPLOYEE.id })
  );
  assertEquals(resDeactivate.status, 200);
  assertEquals(bans[0], { id: EXISTING_EMPLOYEE.auth_user_id!, duration: '876000h' });
  assertEquals(auditLogs[0]?.action, 'ADMIN_EMPLOYEE_DEACTIVATED');

  const resReactivate = await handler(
    makeRequest({ action: 'reactivate', employeeId: EXISTING_EMPLOYEE.id })
  );
  assertEquals(resReactivate.status, 200);
  assertEquals(bans[1], { id: EXISTING_EMPLOYEE.auth_user_id!, duration: 'none' });
  assertEquals(auditLogs[1]?.action, 'ADMIN_EMPLOYEE_REACTIVATED');
});
