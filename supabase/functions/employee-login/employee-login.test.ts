import { assertEquals, assertMatch } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { hashPin, isValidPinFormat, verifyPin } from '../_shared/pinHash.ts';
import {
  createEmployeeLoginHandler,
  GENERIC_LOGIN_ERROR,
  LOCKED_ERROR,
  RATE_LIMIT_ERROR,
  type AuditLogInput,
  type EmployeeLoginContext,
  type EmployeeLoginDeps,
} from './handler.ts';

function buildBaseDeps(overrides: Partial<EmployeeLoginDeps> = {}): {
  deps: EmployeeLoginDeps;
  auditLogs: AuditLogInput[];
} {
  const auditLogs: AuditLogInput[] = [];

  const defaultCtx: EmployeeLoginContext = {
    employee_id: 'emp-uuid-1',
    auth_user_id: 'auth-uuid-1',
    is_active: true,
    pin_hash: '$argon2id$v=19$m=16384,t=3,p=1$mockSalt$mockHash',
    failed_attempts: 0,
    locked_until: null,
  };

  const deps: EmployeeLoginDeps = {
    allowedOrigins: 'http://localhost:5173',
    ipPepper: 'test-pepper',
    now: () => new Date('2026-12-20T12:00:00.000Z'),
    verifyPin: async () => true,
    checkIpRateLimit: async () => ({ is_blocked: false, blocked_until: null }),
    getEmployeeLoginContext: async () => defaultCtx,
    recordFailedPinAttempt: async () => ({
      failed_attempts: 1,
      locked_until: null,
      is_locked: false,
    }),
    resetPinAttempts: async () => undefined,
    getAuthUser: async () => ({
      email: 'emp.emp-uuid-1@internal.ssautospares.local',
      bannedUntil: null,
    }),
    generateMagicLink: async () => ({
      hashedToken: 'one-time-hashed-token',
      verificationType: 'magiclink',
    }),
    verifyOtp: async () => ({
      access_token: 'jwt-access-token',
      refresh_token: 'jwt-refresh-token',
    }),
    writeAuditLog: async (entry) => {
      auditLogs.push(entry);
    },
    ...overrides,
  };

  return { deps, auditLogs };
}

function makeRequest(body: unknown, method = 'POST'): Request {
  return new Request('https://example.supabase.co/functions/v1/employee-login', {
    method,
    headers: {
      'Content-Type': 'application/json',
      Origin: 'http://localhost:5173',
      'x-forwarded-for': '203.0.113.10',
    },
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  });
}

Deno.test('Argon2id hashPin and verifyPin round-trip works for 4-digit PIN', async () => {
  const hash = await hashPin('4829');
  assertMatch(hash, /^\$argon2id\$/);
  assertEquals(await verifyPin('4829', hash), true);
  assertEquals(await verifyPin('0000', hash), false);
  assertEquals(isValidPinFormat('4829'), true);
  assertEquals(isValidPinFormat('12ab'), false);
  assertEquals(isValidPinFormat('123'), false);
});

Deno.test('OPTIONS preflight returns 204 with CORS and no-store headers', async () => {
  const { deps } = buildBaseDeps();
  const handler = createEmployeeLoginHandler(deps);

  const res = await handler(makeRequest(null, 'OPTIONS'));
  assertEquals(res.status, 204);
  assertEquals(res.headers.get('Access-Control-Allow-Origin'), 'http://localhost:5173');
  assertEquals(res.headers.get('Cache-Control'), 'no-store');
});

Deno.test('Non-POST requests return 405', async () => {
  const { deps } = buildBaseDeps();
  const handler = createEmployeeLoginHandler(deps);

  const res = await handler(makeRequest(null, 'GET'));
  assertEquals(res.status, 405);
});

Deno.test('Unknown employee and inactive employee return identical generic 401', async () => {
  const unknown = buildBaseDeps({ getEmployeeLoginContext: async () => null });
  const inactive = buildBaseDeps({
    getEmployeeLoginContext: async () => ({
      employee_id: 'emp-2',
      auth_user_id: 'auth-2',
      is_active: false,
      pin_hash: '$argon2id$v=19$m=16384,t=3,p=1$s$h',
      failed_attempts: 0,
      locked_until: null,
    }),
  });

  const res1 = await createEmployeeLoginHandler(unknown.deps)(
    makeRequest({ fullName: 'Unknown Person', pin: '1234' })
  );
  const res2 = await createEmployeeLoginHandler(inactive.deps)(
    makeRequest({ fullName: 'Inactive Person', pin: '1234' })
  );

  assertEquals(res1.status, 401);
  assertEquals(res2.status, 401);
  assertEquals(await res1.json(), { error: GENERIC_LOGIN_ERROR });
  assertEquals(await res2.json(), { error: GENERIC_LOGIN_ERROR });
});

Deno.test('Failed PIN triggers lockout on 5th attempt and returns 429', async () => {
  const { deps, auditLogs } = buildBaseDeps({
    verifyPin: async () => false,
    recordFailedPinAttempt: async () => ({
      failed_attempts: 5,
      locked_until: '2026-12-20T12:15:00.000Z',
      is_locked: true,
    }),
  });

  const res = await createEmployeeLoginHandler(deps)(
    makeRequest({ fullName: 'Ravi Kumar', pin: '9999' })
  );

  assertEquals(res.status, 429);
  assertEquals(await res.json(), { error: LOCKED_ERROR });
  assertEquals(auditLogs[0]?.action, 'EMPLOYEE_LOGIN_FAILED');
  assertEquals(auditLogs[0]?.new_data?.is_locked, true);
});

Deno.test('Already-locked employee is rejected before PIN verification', async () => {
  let verifyCalled = false;
  const { deps } = buildBaseDeps({
    getEmployeeLoginContext: async () => ({
      employee_id: 'emp-1',
      auth_user_id: 'auth-1',
      is_active: true,
      pin_hash: '$argon2id$v=19$m=16384,t=3,p=1$s$h',
      failed_attempts: 5,
      locked_until: '2026-12-20T12:10:00.000Z',
    }),
    verifyPin: async () => {
      verifyCalled = true;
      return true;
    },
  });

  const res = await createEmployeeLoginHandler(deps)(
    makeRequest({ fullName: 'Ravi Kumar', pin: '1234' })
  );

  assertEquals(res.status, 429);
  assertEquals(verifyCalled, false);
});

Deno.test('IP rate limit blocks request with 429 before employee lookup', async () => {
  let lookupCalled = false;
  const { deps } = buildBaseDeps({
    checkIpRateLimit: async () => ({
      is_blocked: true,
      blocked_until: '2026-12-20T12:15:00.000Z',
    }),
    getEmployeeLoginContext: async () => {
      lookupCalled = true;
      return null;
    },
  });

  const res = await createEmployeeLoginHandler(deps)(
    makeRequest({ fullName: 'Ravi Kumar', pin: '1234' })
  );

  assertEquals(res.status, 429);
  assertEquals(await res.json(), { error: RATE_LIMIT_ERROR });
  assertEquals(lookupCalled, false);
});

Deno.test('Valid login mints session via generateLink + verifyOtp and returns only session tokens', async () => {
  let resetCalled = false;
  let verifiedType = '';
  const { deps, auditLogs } = buildBaseDeps({
    resetPinAttempts: async () => {
      resetCalled = true;
    },
    verifyOtp: async (_token, type) => {
      verifiedType = type;
      return { access_token: 'real-access', refresh_token: 'real-refresh' };
    },
  });

  const res = await createEmployeeLoginHandler(deps)(
    makeRequest({ fullName: '  Ravi Kumar  ', pin: '1234' })
  );

  const body = await res.json();
  assertEquals(res.status, 200);
  assertEquals(body, { access_token: 'real-access', refresh_token: 'real-refresh' });
  assertEquals(resetCalled, true);
  assertEquals(verifiedType, 'magiclink');
  assertEquals(auditLogs[0]?.action, 'EMPLOYEE_LOGIN_SUCCESS');
});
