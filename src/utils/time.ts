/** Durations and moments as the user reads them. */
import { TIME_UNITS } from '@config/constants.js';
import { plural } from './format.js';

/** One record without a date is no reason to show none of them. */
const UNKNOWN_DATE = 'unknown date';

/**
 * Format a duration in milliseconds to a human-readable string
 *
 * @param ms - Duration in milliseconds
 * @returns Formatted duration string (e.g., "1m 23s", "456ms")
 */
export function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  const seconds = Math.round(ms / 1000);
  return formatElapsed(seconds);
}

/**
 * Format elapsed time in seconds to a human-readable string
 *
 * @param seconds - Elapsed time in seconds
 * @returns Formatted time string (e.g., "1h 23m 45s", "1m 23s", "5s")
 */
export function formatElapsed(seconds: number): string {
  if (seconds < TIME_UNITS.SECONDS_PER_MINUTE) {
    return `${seconds}s`;
  }

  const hours = Math.floor(seconds / (TIME_UNITS.SECONDS_PER_MINUTE * TIME_UNITS.MINUTES_PER_HOUR));
  const mins = Math.floor(
    (seconds % (TIME_UNITS.SECONDS_PER_MINUTE * TIME_UNITS.MINUTES_PER_HOUR)) / TIME_UNITS.SECONDS_PER_MINUTE
  );
  const secs = seconds % TIME_UNITS.SECONDS_PER_MINUTE;

  if (hours > 0) {
    return `${hours}h ${mins}m ${secs}s`;
  }
  return `${mins}m ${secs}s`;
}

/**
 * Format minutes (as decimal) to human-readable full words
 *
 * @param minutes - Duration in minutes (can be fractional)
 * @returns Formatted string (e.g., "2 minutes 30 seconds", "45 seconds")
 */
export function formatMinutesSeconds(minutes: number): string {
  const mins = Math.floor(Math.abs(minutes));
  const secs = Math.round((Math.abs(minutes) - mins) * 60);

  const seconds = plural(secs, 'second');
  if (mins === 0) return seconds;
  return secs > 0 ? `${plural(mins, 'minute')} ${seconds}` : plural(mins, 'minute');
}

/**
 * Format a timestamp to a relative time string
 *
 * @param timestamp - Date object, ISO string timestamp, or Unix timestamp in milliseconds
 * @returns Relative time string (e.g., "5d ago", "12m ago", "just now")
 */
export function formatRelativeTime(timestamp: Date | string | number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return UNKNOWN_DATE;
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffSeconds = Math.floor(diffMs / TIME_UNITS.MS_PER_SECOND);

  if (diffSeconds < TIME_UNITS.SECONDS_PER_MINUTE) {
    return 'just now';
  }

  const diffMinutes = Math.floor(diffSeconds / TIME_UNITS.SECONDS_PER_MINUTE);
  if (diffMinutes < TIME_UNITS.MINUTES_PER_HOUR) {
    return `${diffMinutes}m ago`;
  }

  const diffHours = Math.floor(diffMinutes / TIME_UNITS.MINUTES_PER_HOUR);
  if (diffHours < TIME_UNITS.HOURS_PER_DAY) {
    return `${diffHours}h ago`;
  }

  const diffDays = Math.floor(diffHours / TIME_UNITS.HOURS_PER_DAY);
  if (diffDays < TIME_UNITS.DAYS_PER_MONTH) {
    return `${diffDays}d ago`;
  }

  const diffMonths = Math.floor(diffDays / TIME_UNITS.DAYS_PER_MONTH);
  if (diffMonths < TIME_UNITS.MONTHS_PER_YEAR) {
    return `${diffMonths}mo ago`;
  }

  const diffYears = Math.floor(diffMonths / TIME_UNITS.MONTHS_PER_YEAR);
  return `${diffYears}y ago`;
}

/** Show a message's local time without turning a missing timestamp into a date. */
export function formatMessageTime(timestamp?: number): string {
  if (timestamp === undefined || !Number.isFinite(timestamp)) return '--:--';
  const date = new Date(timestamp);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** A date and time, wherever one is written out. With a time zone it is the time there, and says so. */
export function formatDateTime(at: Date | string | number, timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      ...(timeZone && { timeZone, timeZoneName: 'short' }),
    }).format(new Date(at));
  } catch {
    // Neither every text is a date nor every name a time zone.
    return UNKNOWN_DATE;
  }
}
