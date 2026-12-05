const TIME_24H_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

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
