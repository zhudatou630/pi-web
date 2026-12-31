import type { Locale, Translate, TranslationParams } from "./types";

type MessagesByLocale = Record<string, Record<string, string>>;

export function interpolateMessage(message: string, params: TranslationParams = {}): string {
  return message.replace(/\{([\w.-]+)\}/g, (token, name: string) => {
    const value = params[name];
    return value === undefined ? token : String(value);
  });
}

export function translateMessage(
  locale: Locale,
  key: string,
  messages: MessagesByLocale,
  params: TranslationParams = {},
): string {
  const message = messages[locale]?.[key] ?? messages.en?.[key];
  if (message === undefined) {
    if (process.env.NODE_ENV !== "production") console.warn(`[i18n] Missing translation: ${key}`);
    return key;
  }
  return interpolateMessage(message, params);
}

export function formatCompactRelativeTime(date: Date | string, locale: Locale, now = new Date()): string {
  const target = date instanceof Date ? date : new Date(date);
  const minutes = Math.max(0, Math.floor((now.getTime() - target.getTime()) / 60_000));
  // Short units in every language: list rows keep one narrow time column ("38分钟" beside "1h" did not).
  if (minutes < 1) return locale.startsWith("zh") ? "刚刚" : "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return days < 7 ? `${days}d` : `${Math.floor(days / 7)}w`;
}

/** Each unit, its length in ms, and the rounded count that moves on to the next unit. */
const RELATIVE_TIME_UNITS: ReadonlyArray<readonly [Intl.RelativeTimeFormatUnit, number, number]> = [
  ["second", 1_000, 60],
  ["minute", 60_000, 60],
  ["hour", 3_600_000, 24],
  ["day", 86_400_000, Number.POSITIVE_INFINITY],
];

export function formatRelativeTime(date: Date | string, locale: Locale, now = new Date()): string {
  const target = date instanceof Date ? date : new Date(date);
  const diffMs = target.getTime() - now.getTime();
  // Round the magnitude so 23.5 h becomes one day in either direction.
  const distanceMs = Math.abs(diffMs);
  const [unit, divisor] = RELATIVE_TIME_UNITS.find(([, unitMs, limit]) => Math.round(distanceMs / unitMs) < limit)
    ?? RELATIVE_TIME_UNITS[RELATIVE_TIME_UNITS.length - 1];
  const value = Math.sign(diffMs) * Math.round(distanceMs / divisor);
  return new Intl.RelativeTimeFormat(locale, { numeric: "always" }).format(value, unit);
}

export function formatDuration(seconds: number, t: Translate): string {
  if (seconds < 60) return t("chat.decodeSeconds", { seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t("chat.decodeMinutes", { minutes, seconds: seconds % 60 });
  return t("chat.decodeHours", { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}
