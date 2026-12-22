import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  createAdminLateApprovalsHandler,
  type AdminLateApprovalsDeps,
  type LateApprovalAuditInput,
  type LateApprovalItem,
} from './handler.ts';

const APPROVAL_ID = '44444444-4444-4444-8444-444444444444';

const PENDING_APPROVAL: LateApprovalItem = {
  id: APPROVAL_ID,
  attendance_id: '22222222-2222-4222-8222-222222222222',
  employee_id: '11111111-1111-4111-8111-111111111111',
  attendance_date: '2026-12-22',
  actual_check_in: '2026-12-22T03:45:00.000Z',
  expected_check_in: '2026-12-22T03:00:00.000Z',
  late_minutes: 45,
  employee_reason: 'Heavy traffic near junction',
  approval_status: 'pending',
  decided_by: null,
  admin_decision_note: null,
  decided_at: null,
  created_at: '2026-12-22T03:45:00.000Z',
  updated_at: '2026-12-22T03:45:00.000Z',
};

function buildDeps(overrides: Partial<AdminLateApprovalsDeps> = {}): {
  deps: AdminLateApprovalsDeps;
  auditLogs: LateApprovalAuditInput[];
} {
  const auditLogs: LateApprovalAuditInput[] = [];
  const deps: AdminLateApprovalsDeps = {
    allowedOrigins: 'http://localhost:5173',
    now: () => new Date('2026-12-22T04:00:00.000Z'),
    getAuthUserIdFromJwt: async () => 'admin-uuid',
    isAdminUser: async () => true,
    listLateApprovals: async () => [PENDING_APPROVAL],
    findLateApprovalById: async () => PENDING_APPROVAL,
    updateLateApprovalDecision: async (_id, input) => ({
      ...PENDING_APPROVAL,
      ...input,
    }),
    writeAuditLog: async (entry) => {
      auditLogs.push(entry);
    },
    ...overrides,
  };
  return { deps, auditLogs };
}

function makeRequest(body: unknown, authHeader = 'Bearer valid-admin-jwt'): Request {
  return new Request('https://example.supabase.co/functions/v1/admin-late-approvals', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'http://localhost:5173',
      ...(authHeader ? { Authorization: authHeader } : {}),
    },
    body: JSON.stringify(body),
  });
}

Deno.test('Unauthorized or non-admin requests are rejected with 401/403', async () => {
  const { deps } = buildDeps({ isAdminUser: async () => false });
  const handler = createAdminLateApprovalsHandler(deps);

  assertEquals((await handler(makeRequest({ action: 'list' }, ''))).status, 401);
  assertEquals((await handler(makeRequest({ action: 'list' }))).status, 403);
});

Deno.test('Admin can approve and reject late requests with mandatory reason and audit logs', async () => {
  const { deps, auditLogs } = buildDeps();
  const handler = createAdminLateApprovalsHandler(deps);

  const missingNote = await handler(
    makeRequest({ action: 'decide', approvalId: APPROVAL_ID, decision: 'approved', decisionNote: '' })
  );
  assertEquals(missingNote.status, 400);

  const approved = await handler(
    makeRequest({
      action: 'decide',
      approvalId: APPROVAL_ID,
      decision: 'approved',
      decisionNote: 'Valid reason acknowledged',
    })
  );
  assertEquals(approved.status, 200);
  assertEquals(auditLogs[0]?.action, 'ADMIN_LATE_APPROVAL_APPROVED');

  const rejected = await handler(
    makeRequest({
      action: 'decide',
      approvalId: APPROVAL_ID,
      decision: 'rejected',
      decisionNote: 'Unapproved late arrival',
    })
  );
  assertEquals(rejected.status, 200);
  assertEquals(auditLogs[1]?.action, 'ADMIN_LATE_APPROVAL_REJECTED');

  // Already decided returns 409 Conflict
  const alreadyDecided = buildDeps({
    findLateApprovalById: async () => ({
      ...PENDING_APPROVAL,
      approval_status: 'approved',
    }),
  });
  assertEquals(
    (
      await createAdminLateApprovalsHandler(alreadyDecided.deps)(
        makeRequest({
          action: 'decide',
          approvalId: APPROVAL_ID,
          decision: 'rejected',
          decisionNote: 'Trying to overwrite',
        })
      )
    ).status,
    409
  );

  // Concurrent race lost (conditional UPDATE returned null) returns 409 Conflict
  const raceLost = buildDeps({
    updateLateApprovalDecision: async () => null,
  });
  assertEquals(
    (
      await createAdminLateApprovalsHandler(raceLost.deps)(
        makeRequest({
          action: 'decide',
          approvalId: APPROVAL_ID,
          decision: 'approved',
          decisionNote: 'Concurrent click',
        })
      )
    ).status,
    409
  );
  assertEquals(raceLost.auditLogs.length, 0);
});
