const IDLE_GAP_MS = 30 * 60 * 1_000;

const rosterTimeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});

/** Recent conversations use calendar-day labels in every roster. */
export const formatRosterTimestamp = (
  value: string | undefined,
  _variant: "compact" | "expanded" = "compact",
  now = new Date()
): string => {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  // Compare local calendar dates, so Yesterday also works across DST changes.
  const calendarDay = (value: Date) =>
    Date.UTC(value.getFullYear(), value.getMonth(), value.getDate()) / 86_400_000;
  const dayDifference = calendarDay(now) - calendarDay(date);
  if (dayDifference === 0) return rosterTimeFormatter.format(date);
  if (dayDifference === 1) return "Yesterday";
  if (dayDifference > 1 && dayDifference < 7)
    return date.toLocaleDateString([], { weekday: "long" });
  return date.toLocaleDateString([], { month: "numeric", day: "numeric" });
};

// Building a formatter costs over 100 µs and each offline row formats on every render.
const offlineLabelFormats = new Map<string, Intl.DateTimeFormat>();
const offlineLabelFormat = (locale?: Intl.LocalesArgument): Intl.DateTimeFormat => {
  const key = locale === undefined ? "" : String(locale);
  let format = offlineLabelFormats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    if (offlineLabelFormats.size >= 8) offlineLabelFormats.clear();
    offlineLabelFormats.set(key, format);
  }
  return format;
};

/** "Sent while offline · Dec 21, 3:42 PM" under a message written without a connection. */
export const formatOfflineDeliveryLabel = (
  timestampMs: number,
  locale?: Intl.LocalesArgument
): string => {
  let time: string;
  try {
    time = offlineLabelFormat(locale).format(new Date(timestampMs));
  } catch {
    time = new Date(timestampMs).toISOString();
  }
  return `Sent while offline · ${time}`;
};

export const shouldShowIdleGapTimestamp = (
  previousCreatedAt: string | undefined,
  createdAt: string,
  idleGapMs = IDLE_GAP_MS
): boolean => {
  if (!previousCreatedAt) return true;
  const previous = Date.parse(previousCreatedAt);
  const current = Date.parse(createdAt);
  if (!Number.isFinite(previous) || !Number.isFinite(current)) return false;
  return current - previous >= idleGapMs;
};
