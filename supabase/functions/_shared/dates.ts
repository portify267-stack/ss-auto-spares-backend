const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_OF_DAY_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;

export interface IstDateTimeParts {
  date: string; // YYYY-MM-DD in Asia/Kolkata
  isSunday: boolean;
  hour: number;
  minute: number;
  second: number;
}

const IST_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export function getIstDateTimeParts(date: Date): IstDateTimeParts {
  const parts = IST_FORMATTER.formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? '';

  const year = get('year');
  const month = get('month');
  const day = get('day');
  const weekday = get('weekday');
  const rawHour = Number(get('hour'));
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(get('minute'));
  const second = Number(get('second'));

  return {
    date: `${year}-${month}-${day}`,
    isSunday: weekday === 'Sun',
    hour,
    minute,
    second,
  };
}

export function isValidCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = ISO_DATE_PATTERN.exec(value.trim());
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));

  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

export function normalizeTimeOfDay(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = TIME_OF_DAY_PATTERN.exec(value.trim());
  if (!match) return null;
  const hh = match[1];
  const mm = match[2];
  const ss = match[3] ?? '00';
  return `${hh}:${mm}:${ss}`;
}

export function parseTimeToSeconds(timeStr: string): number {
  const normalized = normalizeTimeOfDay(timeStr);
  if (!normalized) {
    throw new Error(`Invalid time of day: ${timeStr}`);
  }
  const [h, m, s] = normalized.split(':').map(Number);
  return h * 3600 + m * 60 + s;
}

export function formatTimeOfDay12Hour(timeStr: string): string {
  const normalized = normalizeTimeOfDay(timeStr);
  if (!normalized) return timeStr;
  const [h, m] = normalized.split(':').map(Number);
  const period = h >= 12 ? 'PM' : 'AM';
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${hour12}:${String(m).padStart(2, '0')} ${period}`;
}

export function getGraceEndTimeOfDay(shiftCheckIn: string): string {
  const totalSeconds = (parseTimeToSeconds(shiftCheckIn) + 3600) % 86400;
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function evaluateShiftCheckInWindow(
  ist: IstDateTimeParts,
  shiftCheckIn: string
): { allowed: true; isLate: boolean } | { allowed: false; reason: string } {
  const actualSeconds = ist.hour * 3600 + ist.minute * 60 + ist.second;
  const scheduledSeconds = parseTimeToSeconds(shiftCheckIn);
  const graceEndSeconds = scheduledSeconds + 3600; // Exact 1-hour grace window

  if (actualSeconds <= scheduledSeconds) {
    return { allowed: true, isLate: false };
  }

  if (actualSeconds <= graceEndSeconds) {
    return { allowed: true, isLate: true };
  }

  const graceEndLabel = formatTimeOfDay12Hour(getGraceEndTimeOfDay(shiftCheckIn));
  return {
    allowed: false,
    reason: `Self check-in closed at ${graceEndLabel} IST (1 hour after your scheduled shift). Please contact an administrator for a manual check-in.`,
  };
}
