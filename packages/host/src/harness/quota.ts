import type { Event, Quota } from "./types.ts";
import { asRecord } from "./types.ts";

export const QUOTA_WAIT_SECONDS = 3600;
export const QUOTA_MIN_WAIT_SECONDS = 300;
export const QUOTA_MAX_WAIT_SECONDS = 8 * 86400;

const QUOTA_TEXT = /usage limit|rate limit|quota|too many requests|\b429\b/i;
const AGAIN = /try again at (\w+ \d+)(?:st|nd|rd|th)?, (\d{4}),? (\d{1,2}:\d{2} ?[AP]M)/i;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function messageOf(value: unknown): string {
  if (typeof value === "string") return value;
  const record = asRecord(value);
  if (Object.keys(record).length === 0 && typeof value !== "object") return "";
  for (const key of ["message", "errorMessage", "error", "data"]) {
    const text = messageOf(record[key]);
    if (text) return text;
  }
  return "";
}

export function clamp(until: number, now: number): number {
  return Math.min(Math.max(until, now + QUOTA_MIN_WAIT_SECONDS), now + QUOTA_MAX_WAIT_SECONDS);
}

const RESETS = /resets in\s+(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/i;

export function quotaFromText(text: string | null, now: number): Quota | null {
  if (!text || !QUOTA_TEXT.test(text)) return null;
  let until = now + QUOTA_WAIT_SECONDS;
  const named = namedUntil(text) ?? resetsIn(text, now);
  if (named != null) until = named;
  return { until: clamp(until, now), reason: text.slice(0, 300) };
}

/** Antigravity: "Resets in 110h59m18s". Hours, minutes and seconds are each optional. */
function resetsIn(text: string, now: number): number | null {
  const match = RESETS.exec(text);
  if (!match || (match[1] == null && match[2] == null && match[3] == null)) return null;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0);
  return now + hours * 3600 + minutes * 60 + seconds;
}

function namedUntil(text: string): number | null {
  const match = AGAIN.exec(text);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const [monthName, dayText] = match[1].split(" ");
  const month = MONTHS.indexOf(monthName ?? "");
  const day = Number(dayText);
  if (month < 0 || !Number.isFinite(day)) return null;
  const time = /^(\d{1,2}):(\d{2})(AM|PM)$/i.exec(match[3].replace(" ", ""));
  if (!time?.[1] || !time[2] || !time[3]) return null;
  let hour = Number(time[1]);
  const minute = Number(time[2]);
  const meridiem = time[3].toUpperCase();
  if (meridiem === "PM" && hour < 12) hour += 12;
  if (meridiem === "AM" && hour === 12) hour = 0;
  return Math.floor(new Date(Number(match[2]), month, day, hour, minute).getTime() / 1000);
}

export function lastOf(events: readonly Event[], type: string): Event | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === type) return events[i];
  }
  return undefined;
}
