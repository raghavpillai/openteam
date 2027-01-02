import { routineIMessageTriggers, routineEmailTriggers, type IMessageTrigger } from "@openteam/contracts/routine-types";
import type {
  RoutineExecutionView,
  RoutineView,
} from "@openteam/contracts";
import {
  formatRoutineExecutionCalendarTime,
  routineOrdinalLabel,
} from "@openteam/product-core/routines";
import { isTransientRoutineExecutionStatus } from "@openteam/product-core/statuses";

export type { RoutineExecutionView, RoutineView } from "@openteam/contracts";
export const routineSetupPrompt = "What's a routine and how do I set one up?";
export const routineEditPrompt = (routine: Pick<RoutineView, "name" | "folder">) =>
  `Change the routine ${JSON.stringify(routine.name)} (folder ${routine.folder}) so it `;

export const describeRoutineNextRun = (routine: RoutineView, locale?: string): string => {
  if (routine.validationError) return "Unavailable";
  if (!routine.enabled) return "Paused";
  if (!routine.nextRunAt) {
    if (routine.scheduleKind !== "event") return "No upcoming run";
    if (routineIMessageTriggers(routine.trigger).length && !routineOtherTriggerLabels(routine).length)
      return "Waiting for an iMessage";
    return "Waiting for an event";
  }
  const date = new Date(routine.nextRunAt);
  if (!Number.isFinite(date.getTime())) return "No upcoming run";
  const options: Intl.DateTimeFormatOptions = {
    weekday: "short", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", timeZoneName: "short",
  };
  try {
    return date.toLocaleString(locale, { ...options, timeZone: routine.timezone });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return date.toLocaleString(locale, options);
  }
};

/**
 * The routine summary refreshes while it is visible. Preserve the current
 * array when none of the fields that can change the visible rows changed, so
 * a poll does not rebuild a large list every three seconds.
 */
export const routineSummaryProjectionEqual = (
  current: RoutineView[] | null,
  next: RoutineView[]
): boolean =>
  current !== null &&
  current.length === next.length &&
  current.every((routine, index) => {
    const candidate = next[index];
    return (
      candidate !== undefined &&
      routine.id === candidate.id &&
      routine.revision === candidate.revision &&
      routine.name === candidate.name &&
      routine.enabled === candidate.enabled &&
      routine.validationError === candidate.validationError &&
      routine.schedule === candidate.schedule &&
      routine.latestExecution?.id === candidate.latestExecution?.id &&
      routine.latestExecution?.status === candidate.latestExecution?.status
    );
  });

export type RoutineSchedulePreset =
  | "hourly"
  | "daily"
  | "weekdays"
  | "weekly"
  | "monthly"
  | "interval"
  | "advanced"
  | "custom";

export const formatRoutineExecutionTime = (
  execution: RoutineExecutionView,
  now = new Date(),
  locale?: string
): string => {
  const when = new Date(execution.completedAt ?? execution.startedAt ?? execution.createdAt);
  const elapsed = now.getTime() - when.getTime();
  if (elapsed >= 0 && elapsed < 60_000) return "Just now";
  if (elapsed >= 60_000 && elapsed < 3_600_000) {
    return `${Math.floor(elapsed / 60_000)} min ago`;
  }

  return formatRoutineExecutionCalendarTime(execution, now, locale);
};

export interface RoutineScheduleDraft {
  preset: RoutineSchedulePreset;
  minute: number;
  time: string;
  weekDay: number;
  monthDay: number;
  intervalAmount: number;
  intervalUnit: "m" | "h" | "d";
  advancedMonths: number[];
  advancedDayMode: "every-day" | "weekdays" | "month-days";
  advancedWeekDays: number[];
  advancedMonthDays: number[];
  advancedTimeMode: "at-times" | "every";
  advancedTimes: string[];
  advancedEveryAmount: number;
  advancedEveryUnit: "m" | "h" | "d";
  advancedFromTime: string;
  advancedToTime: string;
  customSchedule: string;
  /** Explicit listener zone; absent listeners follow the installation setting. */
  timeZone?: string;
}

export const DEFAULT_ROUTINE_SCHEDULE: RoutineScheduleDraft = {
  preset: "weekdays",
  minute: 0,
  time: "08:00",
  weekDay: 1,
  monthDay: 1,
  intervalAmount: 30,
  intervalUnit: "m",
  advancedMonths: [],
  advancedDayMode: "every-day",
  advancedWeekDays: [1],
  advancedMonthDays: [1],
  advancedTimeMode: "every",
  advancedTimes: ["08:00"],
  advancedEveryAmount: 30,
  advancedEveryUnit: "m",
  advancedFromTime: "00:00",
  advancedToTime: "23:00",
  customSchedule: "@every 30m",
};

const clock = (hour: string, minute: string) =>
  `${String(Number(hour)).padStart(2, "0")}:${String(Number(minute)).padStart(2, "0")}`;

export const parseRoutineSchedule = (schedule: string): RoutineScheduleDraft => {
  const timeZone = schedule.trim().match(/^(?:CRON_TZ|TZ)=([^\s]+)\s+/)?.[1];
  return { ...parseUnzonedRoutineSchedule(schedule), ...(timeZone ? { timeZone } : {}) };
};

const parseUnzonedRoutineSchedule = (schedule: string): RoutineScheduleDraft => {
  const raw = schedule.trim().replace(/^(?:CRON_TZ|TZ)=[^\s]+\s+/, "");
  const interval = raw.match(/^@every\s+(\d+)(m|h|d)$/i);
  if (interval?.[1] && interval[2]) {
    return {
      ...DEFAULT_ROUTINE_SCHEDULE,
      preset: "interval",
      intervalAmount: Number(interval[1]),
      intervalUnit: interval[2].toLowerCase() as RoutineScheduleDraft["intervalUnit"],
      customSchedule: raw,
    };
  }
  const fields = raw.split(/\s+/);
  if (fields.length !== 5) {
    return { ...DEFAULT_ROUTINE_SCHEDULE, preset: "custom", customSchedule: raw };
  }
  const [minute, hour, day, month, weekday] = fields;
  if (
    /^\d+$/.test(minute ?? "") &&
    hour === "*" &&
    day === "*" &&
    month === "*" &&
    weekday === "*"
  ) {
    return {
      ...DEFAULT_ROUTINE_SCHEDULE,
      preset: "hourly",
      minute: Number(minute),
      customSchedule: raw,
    };
  }
  if (/^\d+$/.test(minute ?? "") && /^\d+$/.test(hour ?? "") && month === "*") {
    const base = {
      ...DEFAULT_ROUTINE_SCHEDULE,
      time: clock(hour ?? "9", minute ?? "0"),
      customSchedule: raw,
    };
    if (day === "*" && weekday === "1-5") return { ...base, preset: "weekdays" };
    if (day === "*" && weekday !== "*" && /^\d$/.test(weekday ?? "")) {
      return { ...base, preset: "weekly", weekDay: Number(weekday) % 7 };
    }
    if (day !== "*" && weekday === "*" && /^\d+$/.test(day ?? "")) {
      return { ...base, preset: "monthly", monthDay: Number(day) };
    }
    if (day === "*" && weekday === "*") return { ...base, preset: "daily" };
  }
  const steppedMinutes = raw.match(/^\*\/(\d+) (\*|\d+-\d+) (\*|[\d,]+) (\*|[\d,]+) (\*|[\d,]+)$/);
  if (
    steppedMinutes?.[1] &&
    Number(steppedMinutes[1]) < 60 &&
    60 % Number(steppedMinutes[1]) === 0 &&
    (steppedMinutes[3] === "*" || steppedMinutes[5] === "*")
  ) {
    const hourRange = steppedMinutes[2]?.match(/^(\d+)-(\d+)$/);
    const parseList = (value: string | undefined) =>
      value && value !== "*" ? value.split(",").map(Number).filter(Number.isFinite) : [];
    const dayValues = parseList(steppedMinutes[3]);
    const weekValues = parseList(steppedMinutes[5]);
    return {
      ...DEFAULT_ROUTINE_SCHEDULE,
      preset: "advanced",
      advancedMonths: parseList(steppedMinutes[4]),
      advancedDayMode:
        weekValues.length > 0 ? "weekdays" : dayValues.length > 0 ? "month-days" : "every-day",
      advancedWeekDays: weekValues.length > 0 ? weekValues : [1],
      advancedMonthDays: dayValues.length > 0 ? dayValues : [1],
      advancedEveryAmount: Number(steppedMinutes[1]),
      advancedFromTime: `${String(Number(hourRange?.[1] ?? 0)).padStart(2, "0")}:00`,
      advancedToTime: `${String(Number(hourRange?.[2] ?? 23)).padStart(2, "0")}:00`,
      customSchedule: raw,
    };
  }
  return { ...DEFAULT_ROUTINE_SCHEDULE, preset: "custom", customSchedule: raw };
};

const timeFields = (time: string): [number, number] => {
  const [hour, minute] = time.split(":").map(Number);
  return [
    typeof hour === "number" && Number.isFinite(hour) ? hour : 9,
    typeof minute === "number" && Number.isFinite(minute) ? minute : 0,
  ];
};

export const routineScheduleValue = (draft: RoutineScheduleDraft): string => {
  const [hour, minute] = timeFields(draft.time);
  switch (draft.preset) {
    case "hourly":
      return `${Math.max(0, Math.min(59, draft.minute))} * * * *`;
    case "daily":
      return `${minute} ${hour} * * *`;
    case "weekdays":
      return `${minute} ${hour} * * 1-5`;
    case "weekly":
      return `${minute} ${hour} * * ${((draft.weekDay % 7) + 7) % 7}`;
    case "monthly":
      return `${minute} ${hour} ${Math.max(1, Math.min(31, draft.monthDay))} * *`;
    case "interval":
      return `@every ${Math.max(1, draft.intervalAmount)}${draft.intervalUnit}`;
    case "advanced": {
      const monthField = listField(draft.advancedMonths);
      const dayField =
        draft.advancedDayMode === "month-days" ? listField(draft.advancedMonthDays) : "*";
      const weekField =
        draft.advancedDayMode === "weekdays" ? listField(draft.advancedWeekDays) : "*";
      if (draft.advancedTimeMode === "at-times") {
        const times = draft.advancedTimes.length > 0 ? draft.advancedTimes : ["08:00"];
        const [itemHour, itemMinute] = timeFields(times[0] ?? "08:00");
        return `${itemMinute} ${itemHour} ${dayField} ${monthField} ${weekField}`;
      }
      const amount = Math.max(1, draft.advancedEveryAmount);
      const [fromHour] = timeFields(draft.advancedFromTime);
      const [toHour] = timeFields(draft.advancedToTime);
      const hourRange = fromHour === 0 && toHour === 23 ? "*" : `${fromHour}-${toHour}`;
      if (draft.advancedEveryUnit === "h") {
        return `0 ${hourRange === "*" ? `*/${Math.min(23, amount)}` : `${hourRange}/${Math.min(23, amount)}`} ${dayField} ${monthField} ${weekField}`;
      }
      if (draft.advancedEveryUnit === "d") {
        return `0 ${fromHour} ${amount === 1 ? dayField : `*/${Math.min(31, amount)}`} ${monthField} ${weekField}`;
      }
      return `*/${Math.min(59, amount)} ${hourRange} ${dayField} ${monthField} ${weekField}`;
    }
    case "custom":
      return draft.customSchedule.trim();
  }
};

export const routineScheduleValues = (draft: RoutineScheduleDraft): string[] => {
  if (draft.preset !== "advanced") return [routineScheduleValue(draft)];
  if (draft.advancedTimeMode === "every") {
    if (draft.advancedEveryUnit !== "m" || 60 % draft.advancedEveryAmount === 0) {
      return [routineScheduleValue(draft)];
    }
    const [fromHour] = timeFields(draft.advancedFromTime);
    const [toHour] = timeFields(draft.advancedToTime);
    const step = Math.max(1, draft.advancedEveryAmount);
    const hoursByMinute = new Map<number, number[]>();
    for (let time = fromHour * 60; time < (toHour + 1) * 60; time += step) {
      const minute = time % 60;
      const hours = hoursByMinute.get(minute) ?? [];
      hours.push(Math.floor(time / 60));
      hoursByMinute.set(minute, hours);
    }
    return [...hoursByMinute].map(
      ([minute, hours]) =>
        `${minute} ${hours.length === 24 ? "*" : listField(hours)} ${draft.advancedDayMode === "month-days" ? listField(draft.advancedMonthDays) : "*"} ${listField(draft.advancedMonths)} ${draft.advancedDayMode === "weekdays" ? listField(draft.advancedWeekDays) : "*"}`
    );
  }
  const monthField = listField(draft.advancedMonths);
  const dayField =
    draft.advancedDayMode === "month-days" ? listField(draft.advancedMonthDays) : "*";
  const weekField = draft.advancedDayMode === "weekdays" ? listField(draft.advancedWeekDays) : "*";
  const times = draft.advancedTimes.length > 0 ? draft.advancedTimes : ["08:00"];
  return [...new Set(times)].map((time) => {
    const [hour, minute] = timeFields(time);
    return `${minute} ${hour} ${dayField} ${monthField} ${weekField}`;
  });
};

const listField = (values: readonly number[]): string =>
  values.length > 0 ? [...new Set(values)].sort((left, right) => left - right).join(",") : "*";

export const routineScheduleDrafts = (routine: RoutineView): RoutineScheduleDraft[] => {
  if (routine.scheduleKind === "event" && routine.schedules.length === 0) return [];
  const presented = routinePresentationDrafts(routine.triggerPresentation);
  if (presented && presentationMatchesRoutine(presented, routine)) {
    // Zones are authored by the trigger, not presentation metadata.
    const zones = (routine.schedules.length ? routine.schedules : [routine.schedule]).map(
      (schedule) => schedule.match(/^(?:CRON_TZ|TZ)=([^\s]+)\s+/)?.[1]
    );
    let index = 0;
    return presented.map((draft) => {
      const timeZone = zones[index];
      index += routineScheduleValues(draft).length;
      const { timeZone: _presentedZone, ...fields } = draft;
      return { ...fields, ...(timeZone ? { timeZone } : {}) };
    });
  }
  const schedules = routine.schedules.length > 0 ? routine.schedules : [routine.schedule];
  return schedules.map(parseRoutineSchedule);
};

const stripZone = (schedule: string) => schedule.trim().replace(/^(?:CRON_TZ|TZ)=[^\s]+\s+/, "");

const presentationMatchesRoutine = (
  drafts: RoutineScheduleDraft[],
  routine: RoutineView
): boolean => {
  const generated = drafts.flatMap(routineScheduleValues).map(stripZone);
  const actual = (routine.schedules.length ? routine.schedules : [routine.schedule]).map(stripZone);
  if (JSON.stringify(generated) !== JSON.stringify(actual)) return false;
  let offset = 0;
  for (const draft of drafts) {
    const count = routineScheduleValues(draft).length;
    const zones = routine.schedules
      .slice(offset, offset + count)
      .map((schedule) => schedule.match(/^(?:CRON_TZ|TZ)=([^\s]+)\s+/)?.[1]);
    if (new Set(zones).size > 1) return false;
    offset += count;
  }
  return true;
};

export const iMessageTriggerFields = ({ from, contains }: IMessageTrigger) =>
  [
    ...(from?.length ? [{ label: "From", value: from.join(", ") }] : []),
    ...(contains ? [{ label: "Contains", value: contains }] : []),
  ];

export const routineOtherTriggerLabels = (routine: RoutineView): string[] => {
  const schedules = routineScheduleDrafts(routine);
  const trigger = routine.trigger as { type?: string; listeners?: Array<{ type?: string }> } | undefined;
  const listeners = trigger?.type === "group" ? trigger.listeners ?? [] : [trigger];
  return [
    schedules.length ? describeRoutineSchedules(schedules) : null,
    ...routineEmailTriggers(trigger).map(({ type, inbox }) =>
      type === "gmail" ? `Gmail · ${inbox}` : type === "agent-email" ? `Agent inbox · ${inbox}` : `Email to ${inbox}`
    ),
    listeners.some((listener) => listener?.type === "webhook") ? "On a webhook" : null,
  ].filter((label): label is string => label !== null);
};

export const describeRoutineTriggers = (routine: RoutineView): string => {
  const messages = routineIMessageTriggers(routine.trigger);
  const labels = routineOtherTriggerLabels(routine);
  if (messages.length) labels.unshift("Incoming iMessage");
  return labels.join(" · ") || "On an event";
};

const schedulePresets = new Set<RoutineSchedulePreset>([
  "hourly",
  "daily",
  "weekdays",
  "weekly",
  "monthly",
  "interval",
  "advanced",
  "custom",
]);

const finiteNumbers = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every((item) => typeof item === "number" && Number.isFinite(item));

const stringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const boundedNumbers = (value: unknown, minimum: number, maximum: number): value is number[] =>
  finiteNumbers(value) && value.every((item) => item >= minimum && item <= maximum);

const validClock = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^\d{2}:\d{2}$/.test(value)) return false;
  const [hour, minute] = value.split(":").map(Number);
  return (
    Number.isInteger(hour) &&
    Number.isInteger(minute) &&
    hour! >= 0 &&
    hour! <= 23 &&
    minute! >= 0 &&
    minute! <= 59
  );
};

const presentedSchedule = (value: unknown): RoutineScheduleDraft | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Partial<RoutineScheduleDraft>;
  if (!item.preset || !schedulePresets.has(item.preset)) return null;
  if (
    typeof item.minute !== "number" ||
    !validClock(item.time) ||
    typeof item.weekDay !== "number" ||
    item.weekDay < 0 ||
    item.weekDay > 6 ||
    typeof item.monthDay !== "number" ||
    item.monthDay < 1 ||
    item.monthDay > 31 ||
    typeof item.intervalAmount !== "number" ||
    item.intervalAmount < 1 ||
    !["m", "h", "d"].includes(item.intervalUnit ?? "") ||
    !boundedNumbers(item.advancedMonths, 1, 12) ||
    !["every-day", "weekdays", "month-days"].includes(item.advancedDayMode ?? "") ||
    !boundedNumbers(item.advancedWeekDays, 0, 6) ||
    !boundedNumbers(item.advancedMonthDays, 1, 31) ||
    !["at-times", "every"].includes(item.advancedTimeMode ?? "") ||
    !stringList(item.advancedTimes) ||
    !item.advancedTimes.every(validClock) ||
    typeof item.advancedEveryAmount !== "number" ||
    item.advancedEveryAmount < 1 ||
    !["m", "h", "d"].includes(item.advancedEveryUnit ?? "") ||
    !validClock(item.advancedFromTime) ||
    !validClock(item.advancedToTime) ||
    typeof item.customSchedule !== "string" ||
    item.customSchedule.length > 500
  ) {
    return null;
  }
  return item as RoutineScheduleDraft;
};

const routinePresentationDrafts = (presentation: unknown): RoutineScheduleDraft[] | null => {
  if (!presentation || typeof presentation !== "object" || Array.isArray(presentation)) return null;
  const value = presentation as { version?: unknown; kind?: unknown; schedules?: unknown };
  if (
    value.version !== 2 ||
    value.kind !== "bot-time-routines" ||
    !Array.isArray(value.schedules)
  ) {
    return null;
  }
  const schedules = value.schedules.map(presentedSchedule);
  return schedules.length > 0 && schedules.every(Boolean)
    ? (schedules as RoutineScheduleDraft[])
    : null;
};

const formatTime = (time: string) => {
  const [hour, minute] = timeFields(time);
  return new Date(2026, 0, 1, hour, minute).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
};

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const advancedDayDescription = (draft: RoutineScheduleDraft): string => {
  if (draft.advancedDayMode === "weekdays") {
    return ` on ${draft.advancedWeekDays.map((day) => WEEKDAYS[day] ?? "Monday").join(", ")}`;
  }
  if (draft.advancedDayMode === "month-days") {
    return ` on the ${draft.advancedMonthDays.map(routineOrdinalLabel).join(", ")}`;
  }
  return "";
};

const describeAdvancedTimes = (draft: RoutineScheduleDraft): string => {
  const times = draft.advancedTimes.length > 0 ? draft.advancedTimes : ["08:00"];
  const minutes = times.map((time) => {
    const [hour, minute] = timeFields(time);
    return hour * 60 + minute;
  });
  const spacing = (minutes[1] ?? 0) - (minutes[0] ?? 0);
  const evenlySpaced =
    times.length > 1 &&
    spacing > 0 &&
    minutes.slice(2).every((value, index) => value - (minutes[index + 1] ?? value) === spacing);
  const day = advancedDayDescription(draft);
  if (evenlySpaced) {
    const cadence =
      spacing === 60
        ? "Every hour"
        : spacing % 60 === 0
          ? `Every ${spacing / 60} hours`
          : `Every ${spacing} minutes`;
    return `${cadence}${day}, ${formatTime(times[0] ?? "08:00")} – ${formatTime(times.at(-1) ?? "08:00")}`;
  }
  return `At ${times.map(formatTime).join(", ")}${day}`;
};

/** These numeric cron expressions cover several fixed hours on each day or weekday. */
const describeCronHours = (schedule: string): string | undefined => {
  const [minute, hours, day, month, weekday, extra] = schedule.split(/\s+/);
  if (
    extra !== undefined || !minute || !/^\d{1,2}$/.test(minute) || Number(minute) >= 60 ||
    day !== "*" || month !== "*" || (weekday !== "*" && weekday !== "1-5")
  ) return;
  const range = hours?.match(/^(\d{1,2})-(\d{1,2})$/);
  const dayLabel = weekday === "1-5" ? " on weekdays" : "";
  if (range) {
    const [, start = "", end = ""] = range;
    if (Number(start) >= Number(end) || Number(end) >= 24) return;
    return `Every hour${dayLabel}, ${formatTime(clock(start, minute))}–${formatTime(clock(end, minute))}`;
  }
  if (!hours || !/^\d{1,2}(,\d{1,2})+$/.test(hours)) return;
  const times = [...new Set(hours.split(",").map(Number))].sort((a, b) => a - b);
  if (times.some((hour) => hour >= 24)) return;
  const labels = times.map((hour) => formatTime(clock(String(hour), minute)));
  return `At ${labels.join(", ")}${dayLabel}`;
};

export const describeRoutineSchedule = (draft: RoutineScheduleDraft): string => {
  const description = describeSchedule(draft);
  if (draft.preset !== "advanced" || draft.advancedMonths.length === 0) return description;
  const months = draft.advancedMonths.map((month) =>
    new Date(2026, month - 1, 1).toLocaleDateString([], { month: "long" })
  );
  return `${description} in ${months.join(", ")}`;
};

const describeSchedule = (draft: RoutineScheduleDraft): string => {
  switch (draft.preset) {
    case "hourly":
      return draft.minute === 0
        ? "Every hour"
        : `Every hour at :${String(draft.minute).padStart(2, "0")}`;
    case "daily":
      return `Every day at ${formatTime(draft.time)}`;
    case "weekdays":
      return `On weekdays at ${formatTime(draft.time)}`;
    case "weekly":
      return `Every ${WEEKDAYS[draft.weekDay] ?? "Monday"} at ${formatTime(draft.time)}`;
    case "monthly":
      return `Monthly on the ${routineOrdinalLabel(draft.monthDay)} at ${formatTime(draft.time)}`;
    case "interval":
      return `Every ${draft.intervalAmount} ${unitLabel(draft.intervalUnit, draft.intervalAmount)}`;
    case "advanced": {
      if (draft.advancedTimeMode === "at-times" && draft.advancedTimes.length === 1) {
        const time = formatTime(draft.advancedTimes[0] ?? "08:00");
        if (draft.advancedDayMode === "weekdays" && draft.advancedWeekDays.length === 1) {
          return `Every ${WEEKDAYS[draft.advancedWeekDays[0] ?? 1] ?? "Monday"} at ${time}`;
        }
        if (draft.advancedDayMode === "month-days" && draft.advancedMonthDays.length === 1) {
          return `Monthly on the ${routineOrdinalLabel(draft.advancedMonthDays[0] ?? 1)} at ${time}`;
        }
        if (draft.advancedDayMode === "every-day") return `Every day at ${time}`;
      }
      if (draft.advancedTimeMode === "at-times") return describeAdvancedTimes(draft);
      const cadence = `Every ${draft.advancedEveryAmount} ${unitLabel(
        draft.advancedEveryUnit,
        draft.advancedEveryAmount
      )}`;
      if (draft.advancedDayMode === "weekdays") {
        const days = draft.advancedWeekDays.map((day) => WEEKDAYS[day] ?? "Monday");
        return `${cadence} on ${days.join(", ")}`;
      }
      if (draft.advancedDayMode === "month-days") {
        return `${cadence} on the ${draft.advancedMonthDays.map(routineOrdinalLabel).join(", ")}`;
      }
      return cadence;
    }
    case "custom": {
      const interval = draft.customSchedule.trim().match(/^@every\s+(\d+)(m|h|d)$/i);
      if (interval?.[1] && interval[2]) {
        const amount = Number(interval[1]);
        return `Every ${amount} ${unitLabel(
          interval[2].toLowerCase() as RoutineScheduleDraft["intervalUnit"],
          amount
        )}`;
      }
      const schedule = draft.customSchedule.trim();
      return describeCronHours(schedule) ?? `Cron ${schedule}`;
    }
  }
};

export const describeRoutineSchedules = (drafts: readonly RoutineScheduleDraft[]): string =>
  drafts
    .map(describeRoutineSchedule)
    .map((description, index) => {
      if (index === 0) return description;
      const continuation = description.replace(/^On /, "");
      return `${continuation.charAt(0).toLowerCase()}${continuation.slice(1)}`;
    })
    .join(" or ");

const unitLabel = (unit: RoutineScheduleDraft["intervalUnit"], amount: number) => {
  const label = unit === "m" ? "minute" : unit === "h" ? "hour" : "day";
  return amount === 1 ? label : `${label}s`;
};

export const routineIsRunning = (routine: RoutineView): boolean =>
  Boolean(
    routine.latestExecution && isTransientRoutineExecutionStatus(routine.latestExecution.status)
  );
