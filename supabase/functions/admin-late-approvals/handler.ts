import { buildCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import { isValidCalendarDate } from '../_shared/dates.ts';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VALID_APPROVAL_STATUSES = ['pending', 'approved', 'rejected'] as const;

export type LateApprovalStatus = (typeof VALID_APPROVAL_STATUSES)[number];

export interface LateApprovalItem {
  id: string;
  attendance_id: string | null;
  employee_id: string;
  attendance_date: string;
  actual_check_in: string;
  expected_check_in: string;
  late_minutes: number;
  employee_reason: string | null;
  approval_status: LateApprovalStatus;
  decided_by: string | null;
  admin_decision_note: string | null;
  decided_at: string | null;
  created_at: string;
  updated_at: string;
  employee?: {
    employee_code: string;
    full_name: string;
    is_active: boolean;
  } | null;
  attendance?: {
    status: string;
    is_late: boolean;
    check_out: string | null;
  } | null;
}

export interface LateApprovalFilters {
  approvalStatus?: LateApprovalStatus;
  employeeId?: string;
  date?: string;
  dateFrom?: string;
  dateTo?: string;
}

export interface LateApprovalAuditInput {
  actor_id: string;
  action: string;
  table_name: string;
  record_id: string;
  old_data: Record<string, unknown> | null;
  new_data: Record<string, unknown>;
}

export interface AdminLateApprovalsDeps {
  allowedOrigins?: string;
  now?: () => Date;
  getAuthUserIdFromJwt: (jwt: string) => Promise<string | null>;
  isAdminUser: (userId: string) => Promise<boolean>;
  listLateApprovals: (filters: LateApprovalFilters) => Promise<LateApprovalItem[]>;
  findLateApprovalById: (approvalId: string) => Promise<LateApprovalItem | null>;
  updateLateApprovalDecision: (
    approvalId: string,
    input: {
      approval_status: 'approved' | 'rejected';
      decided_by: string;
      admin_decision_note: string;
      decided_at: string;
    }
  ) => Promise<LateApprovalItem | null>;
  writeAuditLog: (entry: LateApprovalAuditInput) => Promise<void>;
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.get('authorization');
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? null;
}

export function createAdminLateApprovalsHandler(deps: AdminLateApprovalsDeps) {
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
          const filters: LateApprovalFilters = {};

          if (
            body.approvalStatus !== undefined &&
            body.approvalStatus !== null &&
            body.approvalStatus !== ''
          ) {
            if (
              typeof body.approvalStatus !== 'string' ||
              !(VALID_APPROVAL_STATUSES as readonly string[]).includes(body.approvalStatus)
            ) {
              return jsonResponse(
                { error: 'Invalid approvalStatus filter.' },
                400,
                origin,
                deps.allowedOrigins
              );
            }
            filters.approvalStatus = body.approvalStatus as LateApprovalStatus;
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

          const approvals = await deps.listLateApprovals(filters);
          return jsonResponse({ approvals }, 200, origin, deps.allowedOrigins);
        }

        case 'decide': {
          const approvalId = typeof body.approvalId === 'string' ? body.approvalId.trim() : '';
          if (!UUID_PATTERN.test(approvalId)) {
            return jsonResponse(
              { error: 'Valid approvalId is required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          const decision = body.decision;
          if (decision !== 'approved' && decision !== 'rejected') {
            return jsonResponse(
              { error: 'Decision must be "approved" or "rejected".' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          const decisionNote =
            typeof body.decisionNote === 'string' ? body.decisionNote.trim() : '';
          if (decisionNote.length < 3 || decisionNote.length > 500) {
            return jsonResponse(
              { error: 'A decision reason (3–500 characters) is required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          const existing = await deps.findLateApprovalById(approvalId);
          if (!existing) {
            return jsonResponse(
              { error: 'Late approval request not found.' },
              404,
              origin,
              deps.allowedOrigins
            );
          }

          if (existing.approval_status !== 'pending') {
            return jsonResponse(
              {
                error:
                  'This late approval request has already been decided and cannot be overwritten.',
              },
              409,
              origin,
              deps.allowedOrigins
            );
          }

          const decidedAt = getNow().toISOString();
          const updated = await deps.updateLateApprovalDecision(approvalId, {
            approval_status: decision,
            decided_by: adminUserId,
            admin_decision_note: decisionNote,
            decided_at: decidedAt,
          });

          if (!updated) {
            return jsonResponse(
              {
                error:
                  'This late approval request was already decided by another administrator.',
              },
              409,
              origin,
              deps.allowedOrigins
            );
          }

          await deps.writeAuditLog({
            actor_id: adminUserId,
            action:
              decision === 'approved'
                ? 'ADMIN_LATE_APPROVAL_APPROVED'
                : 'ADMIN_LATE_APPROVAL_REJECTED',
            table_name: 'public.late_check_in_approvals',
            record_id: updated.id,
            old_data: {
              employee_id: existing.employee_id,
              attendance_date: existing.attendance_date,
              approval_status: existing.approval_status,
              admin_decision_note: existing.admin_decision_note,
            },
            new_data: {
              employee_id: updated.employee_id,
              attendance_date: updated.attendance_date,
              approval_status: updated.approval_status,
              admin_decision_note: updated.admin_decision_note,
              decided_at: updated.decided_at,
            },
          });

          return jsonResponse({ approval: updated }, 200, origin, deps.allowedOrigins);
        }

        default:
          return jsonResponse({ error: 'Unsupported action.' }, 400, origin, deps.allowedOrigins);
      }
    } catch {
      return jsonResponse(
        { error: 'Unable to process late approval request right now.' },
        500,
        origin,
        deps.allowedOrigins
      );
    }
  };
}
