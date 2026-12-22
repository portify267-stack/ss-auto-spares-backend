import { buildCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import { isValidCalendarDate } from '../_shared/dates.ts';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface CompanyHolidayRecord {
  id: string;
  holiday_date: string;
  holiday_name: string;
  created_by: string | null;
  created_at: string;
}

export interface AdminHolidaysAuditInput {
  actor_id: string;
  action: string;
  table_name: string;
  record_id: string;
  old_data?: Record<string, unknown> | null;
  new_data?: Record<string, unknown> | null;
}

export interface AdminHolidaysDeps {
  allowedOrigins?: string;
  getAuthUserIdFromJwt: (jwt: string) => Promise<string | null>;
  isAdminUser: (userId: string) => Promise<boolean>;
  listHolidays: (year?: number) => Promise<CompanyHolidayRecord[]>;
  findHolidayById: (holidayId: string) => Promise<CompanyHolidayRecord | null>;
  hasDuplicateHolidayDate: (holidayDate: string, excludeHolidayId?: string) => Promise<boolean>;
  createHoliday: (input: {
    holiday_date: string;
    holiday_name: string;
    created_by: string;
  }) => Promise<CompanyHolidayRecord>;
  updateHoliday: (
    holidayId: string,
    updates: { holiday_date?: string; holiday_name?: string }
  ) => Promise<CompanyHolidayRecord>;
  deleteHoliday: (holidayId: string) => Promise<void>;
  writeAuditLog: (entry: AdminHolidaysAuditInput) => Promise<void>;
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

export function createAdminHolidaysHandler(deps: AdminHolidaysDeps) {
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
    const action = typeof body.action === 'string' ? body.action.trim() : '';

    try {
      switch (action) {
        case 'list': {
          let year: number | undefined;
          if (body.year !== undefined && body.year !== null && body.year !== '') {
            const parsedYear =
              typeof body.year === 'number' ? body.year : Number(String(body.year).trim());
            if (!Number.isInteger(parsedYear) || parsedYear < 2000 || parsedYear > 2100) {
              return jsonResponse(
                { error: 'Year filter must be a valid 4-digit year (2000–2100).' },
                400,
                origin,
                deps.allowedOrigins
              );
            }
            year = parsedYear;
          }

          const holidays = await deps.listHolidays(year);
          return jsonResponse({ holidays }, 200, origin, deps.allowedOrigins);
        }

        case 'create': {
          if (!isValidCalendarDate(body.holidayDate)) {
            return jsonResponse(
              { error: 'Valid holidayDate (YYYY-MM-DD) is required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }
          const holidayDate = body.holidayDate.trim();
          const holidayName = typeof body.holidayName === 'string' ? body.holidayName.trim() : '';

          if (holidayName.length < 2 || holidayName.length > 120) {
            return jsonResponse(
              { error: 'Holiday name must be between 2 and 120 characters.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          if (await deps.hasDuplicateHolidayDate(holidayDate)) {
            return jsonResponse(
              { error: 'A company holiday already exists on this date.' },
              409,
              origin,
              deps.allowedOrigins
            );
          }

          let created: CompanyHolidayRecord;
          try {
            created = await deps.createHoliday({
              holiday_date: holidayDate,
              holiday_name: holidayName,
              created_by: adminUserId,
            });
          } catch (createError) {
            if (isUniqueViolationError(createError)) {
              return jsonResponse(
                { error: 'A company holiday already exists on this date.' },
                409,
                origin,
                deps.allowedOrigins
              );
            }
            throw createError;
          }

          await deps.writeAuditLog({
            actor_id: adminUserId,
            action: 'ADMIN_HOLIDAY_CREATED',
            table_name: 'public.company_holidays',
            record_id: created.id,
            old_data: null,
            new_data: {
              holiday_date: created.holiday_date,
              holiday_name: created.holiday_name,
            },
          });

          return jsonResponse({ holiday: created }, 201, origin, deps.allowedOrigins);
        }

        case 'update': {
          const holidayId = typeof body.holidayId === 'string' ? body.holidayId.trim() : '';
          if (!UUID_PATTERN.test(holidayId)) {
            return jsonResponse(
              { error: 'Valid holidayId is required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          const existing = await deps.findHolidayById(holidayId);
          if (!existing) {
            return jsonResponse({ error: 'Holiday not found.' }, 404, origin, deps.allowedOrigins);
          }

          const updates: { holiday_date?: string; holiday_name?: string } = {};

          if (body.holidayDate !== undefined) {
            if (!isValidCalendarDate(body.holidayDate)) {
              return jsonResponse(
                { error: 'Valid holidayDate (YYYY-MM-DD) is required.' },
                400,
                origin,
                deps.allowedOrigins
              );
            }
            const holidayDate = body.holidayDate.trim();
            if (await deps.hasDuplicateHolidayDate(holidayDate, holidayId)) {
              return jsonResponse(
                { error: 'Another company holiday already exists on this date.' },
                409,
                origin,
                deps.allowedOrigins
              );
            }
            updates.holiday_date = holidayDate;
          }

          if (body.holidayName !== undefined) {
            const holidayName =
              typeof body.holidayName === 'string' ? body.holidayName.trim() : '';
            if (holidayName.length < 2 || holidayName.length > 120) {
              return jsonResponse(
                { error: 'Holiday name must be between 2 and 120 characters.' },
                400,
                origin,
                deps.allowedOrigins
              );
            }
            updates.holiday_name = holidayName;
          }

          if (Object.keys(updates).length === 0) {
            return jsonResponse(
              { error: 'No valid fields provided for update.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          let updated: CompanyHolidayRecord;
          try {
            updated = await deps.updateHoliday(holidayId, updates);
          } catch (updateError) {
            if (isUniqueViolationError(updateError)) {
              return jsonResponse(
                { error: 'Another company holiday already exists on this date.' },
                409,
                origin,
                deps.allowedOrigins
              );
            }
            throw updateError;
          }

          await deps.writeAuditLog({
            actor_id: adminUserId,
            action: 'ADMIN_HOLIDAY_UPDATED',
            table_name: 'public.company_holidays',
            record_id: updated.id,
            old_data: {
              holiday_date: existing.holiday_date,
              holiday_name: existing.holiday_name,
            },
            new_data: {
              holiday_date: updated.holiday_date,
              holiday_name: updated.holiday_name,
            },
          });

          return jsonResponse({ holiday: updated }, 200, origin, deps.allowedOrigins);
        }

        case 'delete': {
          const holidayId = typeof body.holidayId === 'string' ? body.holidayId.trim() : '';
          if (!UUID_PATTERN.test(holidayId)) {
            return jsonResponse(
              { error: 'Valid holidayId is required.' },
              400,
              origin,
              deps.allowedOrigins
            );
          }

          const existing = await deps.findHolidayById(holidayId);
          if (!existing) {
            return jsonResponse({ error: 'Holiday not found.' }, 404, origin, deps.allowedOrigins);
          }

          await deps.deleteHoliday(holidayId);

          await deps.writeAuditLog({
            actor_id: adminUserId,
            action: 'ADMIN_HOLIDAY_DELETED',
            table_name: 'public.company_holidays',
            record_id: existing.id,
            old_data: {
              holiday_date: existing.holiday_date,
              holiday_name: existing.holiday_name,
            },
            new_data: null,
          });

          return jsonResponse({ success: true }, 200, origin, deps.allowedOrigins);
        }

        default:
          return jsonResponse({ error: 'Unsupported action.' }, 400, origin, deps.allowedOrigins);
      }
    } catch {
      return jsonResponse(
        { error: 'Unable to process holiday management request right now.' },
        500,
        origin,
        deps.allowedOrigins
      );
    }
  };
}
