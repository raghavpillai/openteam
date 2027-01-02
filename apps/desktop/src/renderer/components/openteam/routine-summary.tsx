import { ButtonPrimitive } from "../ui/button-primitive";
import { isRoutineEmailTrigger, routineIMessageTriggers } from "@openteam/contracts/routine-types";
import { Switch } from "../ui/switch";
import { useWindowVisible } from "../../hooks/use-window-active";
import { CalendarClock, ChevronRight, LoaderCircle, Mail, MessageCircle, Plus, Webhook } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../client/openteam-api";
import { cn } from "../../lib/cn";
import {
  describeRoutineTriggers,
  type RoutineView,
  routineIsRunning,
  routineSummaryProjectionEqual,
} from "../../lib/routines";
import { LoadingOrb } from "../ui/loading-orb";

export function RoutinesSummary({
  active,
  ownerId,
  ownerKind,
  onOpen,
  onAdd,
  embedded = false,
  suggestWhenEmpty = false,
  focusRequest,
  onFocused,
}: {
  active: boolean;
  ownerId: string;
  ownerKind: "bot" | "group";
  onOpen: (routineId: string, trigger: HTMLElement) => void;
  onAdd?: () => void;
  /** Inside the bot's scrolling settings page. */
  embedded?: boolean;
  suggestWhenEmpty?: boolean;
  focusRequest?: number;
  onFocused?: (nonce: number) => void;
}) {
  const suggestionKey = `openteam:hide-routine-suggestion:${ownerId}`;
  const [suggestionHidden, setSuggestionHidden] = useState(
    () => suggestWhenEmpty && localStorage.getItem(suggestionKey) === "1"
  );
  const [routines, setRoutines] = useState<RoutineView[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const section = useRef<HTMLElement>(null);
  const visible = useWindowVisible();
  useEffect(() => {
    const element = section.current;
    if (!active || !element || focusRequest === undefined) return;
    element.focus({ preventScroll: true });
    element.scrollIntoView({ block: "nearest" });
    onFocused?.(focusRequest);
  }, [active, focusRequest, onFocused, routines]);
  useEffect(() => {
    setRoutines(null);
    setLoadError(false);
  }, [active, ownerId, ownerKind]);
  useEffect(() => {
    if (!active || !visible) return;
    let stopped = false;
    let inFlight = false;
    let rerun = false;
    const refresh = async () => {
      if (stopped) return;
      if (inFlight) {
        rerun = true;
        return;
      }
      inFlight = true;
      try {
        const next = await api.routines(ownerId, ownerKind);
        if (!stopped) {
          setLoadError(false);
          setRoutines((current) => {
            const latestById = new Map(current?.map((routine) => [routine.id, routine]));
            const rows = next.map((routine) => {
              const latest = latestById.get(routine.id);
              return latest && latest.revision > routine.revision ? latest : routine;
            });
            return routineSummaryProjectionEqual(current, rows) ? current : rows;
          });
        }
      } catch {
        if (!stopped) setLoadError(true);
      } finally {
        inFlight = false;
        if (!stopped && rerun) {
          rerun = false;
          void refresh();
        }
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 3_000);
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [active, ownerId, ownerKind, visible]);

  const sorted = useMemo(
    () => [
      ...(routines?.filter((routine) => routine.enabled) ?? []),
      ...(routines?.filter((routine) => !routine.enabled) ?? []),
    ],
    [routines]
  );

  if (suggestWhenEmpty && routines?.length === 0 && !loadError) {
    if (suggestionHidden || !onAdd) return null;
    return (
      <section aria-label="Suggested" data-routine-suggestion="" ref={section} tabIndex={-1}>
        <div className="mb-1.5 flex items-center justify-between">
          <h2 className="text-[13px] font-semibold">Suggested</h2>
          <ButtonPrimitive
            aria-label="Hide routine suggestion"
            className="rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-hover hover:text-foreground"
            onClick={() => {
              localStorage.setItem(suggestionKey, "1");
              setSuggestionHidden(true);
            }}
            type="button"
          >
            Hide
          </ButtonPrimitive>
        </div>
        <ButtonPrimitive
          className="flex min-h-11 w-full items-center gap-2 rounded-lg border border-border bg-background px-2.5 text-left text-[13px] hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/25"
          onClick={onAdd}
          type="button"
        >
          <CalendarClock aria-hidden="true" className="size-4 text-muted-foreground" />
          <span className="min-w-0 flex-1">Create a routine</span>
          <ChevronRight aria-hidden="true" className="size-3.5 text-muted-foreground" />
        </ButtonPrimitive>
      </section>
    );
  }

  return (
    <section aria-label="Routines" className={cn("min-w-0", embedded && "mt-6")} data-routines-list="" ref={section} tabIndex={-1}>
      <div className="mb-1.5 flex min-h-8 flex-wrap items-center justify-between gap-x-2">
        <h2 className="text-[13px] font-semibold">Routines</h2>
        {onAdd && !suggestWhenEmpty && (
          <ButtonPrimitive
            className="inline-flex min-h-8 items-center gap-1 rounded-md px-1.5 text-xs text-foreground-secondary hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/25"
            onClick={onAdd}
            type="button"
          >
            <Plus aria-hidden="true" className="size-3.5" />
            Create a routine
          </ButtonPrimitive>
        )}
      </div>
      {loadError && (
        <p role="status" className="mb-2 text-xs text-destructive">Could not refresh routines.</p>
      )}
      {sorted.length > 0 ? (
        <ul aria-label="Saved routines" className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-background">
          {sorted.map((routine) => (
            <RoutineRow
              key={routine.id}
              onChanged={(saved) => setRoutines((current) => current?.map((row) =>
                row.id === saved.id && row.revision <= saved.revision ? saved : row
              ) ?? null)}
              onOpen={(trigger) => onOpen(routine.id, trigger)}
              routine={routine}
            />
          ))}
        </ul>
      ) : routines === null && !loadError ? (
        <div className="grid h-10 place-items-center"><LoadingOrb label="Loading routines" size={16} /></div>
      ) : routines !== null && !loadError ? (
        <p className="py-2 text-xs text-muted-foreground">No routines yet.</p>
      ) : null}
    </section>
  );
}

function RoutineRow({ routine, onOpen, onChanged }: {
  routine: RoutineView;
  onOpen: (trigger: HTMLElement) => void;
  onChanged: (routine: RoutineView) => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = routineIsRunning(routine);
  const summary = describeRoutineTriggers(routine);
  const status = routine.validationError ? "Needs attention" : running ? "Running" : !routine.enabled ? "Paused" : null;
  const type = (routine.trigger as { type?: string } | undefined)?.type;
  const Icon = running ? LoaderCircle
    : routineIMessageTriggers(routine.trigger).length ? MessageCircle
    : isRoutineEmailTrigger(routine.trigger) ? Mail
    : type === "webhook" ? Webhook : CalendarClock;

  const toggle = async (enabled: boolean) => {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      onChanged(await api.setRoutineEnabled(routine, enabled));
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not change this routine.");
    } finally {
      setPending(false);
    }
  };

  return (
    <li className="px-1 py-0.5">
      <div className="flex min-w-0 items-center gap-2 pr-1.5">
        <ButtonPrimitive
          className="flex min-h-[52px] min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1.5 text-left hover:bg-hover focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-ring/25"
          onClick={(event) => onOpen(event.currentTarget)}
          type="button"
        >
          <span className={cn("grid size-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground",
            (routine.enabled || running) && "bg-[var(--control-accent)]/10 text-[var(--control-accent)]")}>
            <Icon aria-hidden="true" className={cn("size-4", running && "animate-spin")} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="line-clamp-2 break-words text-[13px] font-medium" title={routine.name}>{routine.name}</span>
            <span className="line-clamp-2 break-words text-[11px] text-muted-foreground" title={summary}>
              {status && <><span className={routine.validationError ? "text-destructive" : undefined}>{status}</span> · </>}
              {summary}
            </span>
          </span>
          <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
        </ButtonPrimitive>
        <Switch
          aria-label={`${routine.enabled ? "Pause" : "Resume"} ${routine.name}`}
          checked={routine.enabled}
          disabled={pending || Boolean(routine.validationError && !routine.enabled)}
          onCheckedChange={(enabled) => void toggle(enabled)}
        />
      </div>
      {error && <p role="alert" className="mx-2 my-1 text-xs text-destructive">{error}</p>}
    </li>
  );
}
