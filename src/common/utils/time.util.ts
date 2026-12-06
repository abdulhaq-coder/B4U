import { Weekday } from '@prisma/client';

const TIME_24H_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

const WEEKDAY_BY_UTC_DAY: readonly Weekday[] = [
  Weekday.SUNDAY,
  Weekday.MONDAY,
  Weekday.TUESDAY,
  Weekday.WEDNESDAY,
  Weekday.THURSDAY,
  Weekday.FRIDAY,
  Weekday.SATURDAY,
] as const;

const WEEKDAY_MAP: Record<string, Weekday> = {
  monday: Weekday.MONDAY,
  tuesday: Weekday.TUESDAY,
  wednesday: Weekday.WEDNESDAY,
  thursday: Weekday.THURSDAY,
  friday: Weekday.FRIDAY,
  saturday: Weekday.SATURDAY,
  sunday: Weekday.SUNDAY,
};

/**
 * Parses a strict 24-hour "HH:mm" string into minutes from midnight (0..1440).
 * Accepts "24:00" (1440) only when `allowMidnightEnd` is true.
 * Returns null for invalid formats or out-of-range values.
 */
export function parseTimeToMinutes(value: string, allowMidnightEnd = false): number | null {
  if (typeof value !== 'string') return null;
  if (allowMidnightEnd && value === '24:00') {
    return 1440;
  }

  const match = TIME_24H_REGEX.exec(value);
  if (!match) return null;

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours * 60 + minutes;
}

/**
 * Converts minutes from midnight (0..1440) to 24-hour "HH:mm" format.
 * Example: 570 -> "09:30", 840 -> "14:00", 1440 -> "24:00".
 */
export function formatMinutesToTime(minutes: number): string {
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
    throw new RangeError(`Minutes must be an integer between 0 and 1440, received ${minutes}`);
  }
  if (minutes === 1440) return '24:00';

  const hh = Math.floor(minutes / 60)
    .toString()
    .padStart(2, '0');
  const mm = (minutes % 60).toString().padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Validates whether a string is a valid IANA timezone identifier
 * (e.g. "Asia/Karachi", "Asia/Dubai", "Europe/London", "America/New_York", "UTC").
 */
export function isValidIanaTimezone(tz: string): boolean {
  if (typeof tz !== 'string') return false;
  const trimmed = tz.trim();
  if (!trimmed || trimmed !== tz) return false;

  try {
    Intl.DateTimeFormat(undefined, { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

const DATE_YMD_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseYmd(dateStr: string): { year: number; month: number; day: number } | null {
  const match = DATE_YMD_REGEX.exec(dateStr);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return null;
  }

  return { year, month, day };
}

/**
 * Checks whether a string is a valid calendar date in strict "YYYY-MM-DD" format.
 */
export function isValidDateString(dateStr: string): boolean {
  return parseYmd(dateStr) !== null;
}

function resolveTimezone(timezone: string): string {
  return isValidIanaTimezone(timezone) ? timezone : 'UTC';
}

function getTimeZoneOffsetMs(utcDate: Date, timezone: string): number {
  const tz = resolveTimezone(timezone);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(utcDate);

  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = Number(part.value);
    }
  }

  const hour = map.hour === 24 ? 0 : map.hour;
  const asUtcMs = Date.UTC(map.year, map.month - 1, map.day, hour, map.minute, map.second);
  const flooredUtcMs = Math.floor(utcDate.getTime() / 1000) * 1000;
  return asUtcMs - flooredUtcMs;
}

function zonedMidnightToUtc(year: number, month: number, day: number, timezone: string): Date {
  const tz = resolveTimezone(timezone);
  const targetAsUtcMs = Date.UTC(year, month - 1, day, 0, 0, 0);
  const offset1 = getTimeZoneOffsetMs(new Date(targetAsUtcMs), tz);
  const candidate1 = targetAsUtcMs - offset1;
  const offset2 = getTimeZoneOffsetMs(new Date(candidate1), tz);
  return new Date(targetAsUtcMs - offset2);
}

/**
 * Formats a Date into local calendar "YYYY-MM-DD" in the given IANA timezone.
 */
export function getLocalDateString(date: Date, timezone: string): string {
  const tz = resolveTimezone(timezone);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  let year = '';
  let month = '';
  let day = '';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    if (part.type === 'month') month = part.value;
    if (part.type === 'day') day = part.value;
  }

  return `${year}-${month}-${day}`;
}

/**
 * Returns the exact UTC [startUtc, endUtc) window corresponding to [00:00:00, nextDay 00:00:00)
 * for `dateStr` ("YYYY-MM-DD") in the given IANA timezone (DST-safe).
 */
export function getDayRangeUtc(dateStr: string, timezone: string): { startUtc: Date; endUtc: Date } {
  const parsed = parseYmd(dateStr);
  if (!parsed) {
    throw new RangeError(`Invalid date string "${dateStr}". Expected YYYY-MM-DD.`);
  }

  const startUtc = zonedMidnightToUtc(parsed.year, parsed.month, parsed.day, timezone);
  const nextDay = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + 1));
  const endUtc = zonedMidnightToUtc(
    nextDay.getUTCFullYear(),
    nextDay.getUTCMonth() + 1,
    nextDay.getUTCDate(),
    timezone,
  );

  return { startUtc, endUtc };
}

export type EarningsPeriod = 'today' | 'this_week' | 'this_month' | 'all_time';

/**
 * Returns the exact UTC [startUtc, endUtc) window for a named period in the given IANA timezone.
 * Weeks start on Monday; months start on the 1st; 'all_time' returns { startUtc: null, endUtc: null }.
 */
export function getPeriodRangeUtc(
  period: EarningsPeriod,
  timezone: string,
  now: Date = new Date(),
): { startUtc: Date | null; endUtc: Date | null } {
  if (period === 'all_time') {
    return { startUtc: null, endUtc: null };
  }

  const todayStr = getLocalDateString(now, timezone);
  if (period === 'today') {
    return getDayRangeUtc(todayStr, timezone);
  }

  const parsed = parseYmd(todayStr)!;

  if (period === 'this_week') {
    const dow = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day)).getUTCDay();
    const daysSinceMonday = (dow + 6) % 7;
    const monday = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day - daysSinceMonday));
    const nextMonday = new Date(
      Date.UTC(parsed.year, parsed.month - 1, parsed.day - daysSinceMonday + 7),
    );
    return {
      startUtc: zonedMidnightToUtc(
        monday.getUTCFullYear(),
        monday.getUTCMonth() + 1,
        monday.getUTCDate(),
        timezone,
      ),
      endUtc: zonedMidnightToUtc(
        nextMonday.getUTCFullYear(),
        nextMonday.getUTCMonth() + 1,
        nextMonday.getUTCDate(),
        timezone,
      ),
    };
  }

  // this_month
  const nextMonth = new Date(Date.UTC(parsed.year, parsed.month, 1));
  return {
    startUtc: zonedMidnightToUtc(parsed.year, parsed.month, 1, timezone),
    endUtc: zonedMidnightToUtc(
      nextMonth.getUTCFullYear(),
      nextMonth.getUTCMonth() + 1,
      1,
      timezone,
    ),
  };
}

/**
 * Converts a local calendar date ("YYYY-MM-DD") and minutes from midnight (0..1440)
 * in the given IANA timezone to an exact UTC Date (DST-safe).
 */
export function localDateTimeToUtc(
  dateStr: string,
  minutesFromMidnight: number,
  timezone: string,
): Date {
  const parsed = parseYmd(dateStr);
  if (!parsed) {
    throw new RangeError(`Invalid date string "${dateStr}". Expected YYYY-MM-DD.`);
  }
  if (!Number.isInteger(minutesFromMidnight) || minutesFromMidnight < 0 || minutesFromMidnight > 1440) {
    throw new RangeError(
      `minutesFromMidnight must be an integer between 0 and 1440, received ${minutesFromMidnight}`,
    );
  }

  const tz = resolveTimezone(timezone);
  const targetAsUtcMs = Date.UTC(
    parsed.year,
    parsed.month - 1,
    parsed.day,
    0,
    minutesFromMidnight,
    0,
  );
  const offset1 = getTimeZoneOffsetMs(new Date(targetAsUtcMs), tz);
  const candidate1 = targetAsUtcMs - offset1;
  const offset2 = getTimeZoneOffsetMs(new Date(candidate1), tz);
  return new Date(targetAsUtcMs - offset2);
}

/**
 * Extracts local calendar date, Prisma Weekday enum, minutes from midnight,
 * and "HH:mm" time string for a UTC Date in the given IANA timezone (DST-safe).
 */
export function getLocalPartsInTimezone(
  date: Date,
  timezone: string,
): {
  dateStr: string;
  weekday: Weekday;
  minutesFromMidnight: number;
  timeHHmm: string;
} {
  const tz = resolveTimezone(timezone);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    weekday: 'long',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(date);

  let year = '';
  let month = '';
  let day = '';
  let hourNum = 0;
  let minuteNum = 0;
  let weekdayRaw = '';

  for (const part of parts) {
    switch (part.type) {
      case 'year':
        year = part.value;
        break;
      case 'month':
        month = part.value;
        break;
      case 'day':
        day = part.value;
        break;
      case 'hour': {
        const parsedHour = Number(part.value);
        hourNum = parsedHour === 24 ? 0 : parsedHour;
        break;
      }
      case 'minute':
        minuteNum = Number(part.value);
        break;
      case 'weekday':
        weekdayRaw = part.value.toLowerCase();
        break;
    }
  }

  const dateStr = `${year}-${month}-${day}`;
  const weekday = WEEKDAY_MAP[weekdayRaw] ?? getWeekdayForDateString(dateStr);
  const minutesFromMidnight = hourNum * 60 + minuteNum;

  return {
    dateStr,
    weekday,
    minutesFromMidnight,
    timeHHmm: formatMinutesToTime(minutesFromMidnight),
  };
}

/**
 * Pure UTC calendar arithmetic: adds (or subtracts) whole days to a "YYYY-MM-DD" string.
 */
export function addDaysToDateString(dateStr: string, days: number): string {
  const parsed = parseYmd(dateStr);
  if (!parsed) {
    throw new RangeError(`Invalid date string "${dateStr}". Expected YYYY-MM-DD.`);
  }

  const shifted = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + days));
  const y = shifted.getUTCFullYear().toString().padStart(4, '0');
  const m = (shifted.getUTCMonth() + 1).toString().padStart(2, '0');
  const d = shifted.getUTCDate().toString().padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Returns the Prisma Weekday enum for a strict "YYYY-MM-DD" calendar date.
 */
export function getWeekdayForDateString(dateStr: string): Weekday {
  const parsed = parseYmd(dateStr);
  if (!parsed) {
    throw new RangeError(`Invalid date string "${dateStr}". Expected YYYY-MM-DD.`);
  }
  const dow = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day)).getUTCDay();
  return WEEKDAY_BY_UTC_DAY[dow];
}
