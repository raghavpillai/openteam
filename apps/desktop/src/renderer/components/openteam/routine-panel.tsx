import { routineExecutionStatusPresentation } from "@openteam/product-core/routines";
import { isTransientRoutineExecutionStatus } from "@openteam/product-core/statuses";
import { Check, ChevronDown, LoaderCircle, MessageCircle, Pause, Pencil, Play, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../../client/openteam-api";
import { cn } from "../../lib/cn";
import {
  describeRoutineNextRun,
  iMessageTriggerFields,
  routineOtherTriggerLabels,
  formatRoutineExecutionTime,
  routineEditPrompt,
  routineIsRunning,
  type RoutineExecutionView,
  type RoutineView,
} from "../../lib/routines";
import { isWindowVisible } from "../../lib/window-visibility";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "../ui/dialog";
import { LoadingOrb } from "../ui/loading-orb";
import { RoutineDefinitionError } from "./routine-definition-error";
import { RoutineWebhook } from "./routine-webhook";
import { routineIMessageTriggers, routineWebhookTriggers } from "@openteam/contracts/routine-types";

const executionStatus = (execution: RoutineExecutionView): string =>
  routineExecutionStatusPresentation(execution.status, "activity").label;

function RunHistory({
  executions,
}: {
  executions: RoutineExecutionView[];
}) {
  if (executions.length === 0) {
    return <div className="px-2 py-2 text-[12px] text-muted-foreground">No runs yet</div>;
  }
  return (
    <ul aria-label="Run history">
      {executions.map((execution) => {
        const running = isTransientRoutineExecutionStatus(execution.status);
        return (
          <li
            aria-label={execution.kind === "test" ? "Manual run" : "Automatic run"}
            className="flex min-h-8 items-center gap-2 py-1 text-[12px]"
            data-routine-execution-status={execution.status}
            key={execution.id}
          >
            <span className="min-w-0 flex-1 truncate">{formatRoutineExecutionTime(execution)}</span>
            <span
              aria-label={executionStatus(execution)}
              className={cn(
                "grid size-5 shrink-0 place-items-center",
                execution.status === "completed" && "text-[#2f8a62]",
                execution.status === "failed" && "text-destructive",
                !running &&
                  execution.status !== "completed" &&
                  execution.status !== "failed" &&
                  "text-muted-foreground"
              )}
              role="img"
            >
              {running ? (
                <LoaderCircle className="size-3.5 animate-spin text-[#2c8ed6]" />
              ) : execution.status === "completed" ? (
                <Check className="size-3.5" />
              ) : (
                <Pause className="size-3.5" />
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

export function RoutineDialog({
  routineId,
  trigger,
  onEdit,
  onClose,
  onConnectWebhook,
}: {
  routineId: string;
  trigger: HTMLElement;
  onEdit: (prompt: string) => void;
  onClose: () => void;
  onConnectWebhook?: (trigger: HTMLElement) => void;
}) {
  const [routine, setRoutine] = useState<RoutineView | null>(null);
  const [executions, setExecutions] = useState<RoutineExecutionView[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pending, setPending] = useState<"test" | "toggle" | "delete" | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const editOpened = useRef(false);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      if (isWindowVisible()) {
        const definition = api.routine(routineId).then((next) => {
          if (!cancelled) setRoutine((current) => current && current.revision > next.revision ? current : next);
        }, () => {}).finally(() => {
          if (!cancelled) setLoading(false);
        });
        const history = api.routineExecutions(routineId).then((runs) => {
          if (cancelled) return;
          setExecutions(runs);
          setLoadError(false);
        }, () => {
          if (!cancelled) setLoadError(true);
        });
        await Promise.all([definition, history]);
      }
      if (!cancelled) timer = setTimeout(() => void load(), 1_500);
    };
    void load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [routineId]);

  const perform = async (action: NonNullable<typeof pending>, work: () => Promise<void>) => {
    if (pending) return;
    setActionError(null);
    setPending(action);
    try {
      await work();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not update this routine.");
    } finally {
      setPending(null);
    }
  };

  const running = pending === "test" || Boolean(
    routine && routineIsRunning({ ...routine, latestExecution: executions[0] ?? routine.latestExecution })
  );
  const status = routine?.validationError ? "Needs attention" : running ? "Running" : routine?.enabled ? "Active" : "Paused";
  const messageTriggers = routineIMessageTriggers(routine?.trigger);
  const otherTriggers = routine ? routineOtherTriggerLabels(routine) : [];
  const body = !routine ? (
    <div className="grid min-h-32 place-items-center">
      <DialogTitle className="sr-only">Routine</DialogTitle>
      {loading
        ? <LoadingOrb label="Loading routine" size={16} />
        : <p role="alert" className="px-3 text-sm text-destructive">Could not load this routine.</p>}
    </div>
  ) : (
    <div className="min-h-0 overflow-y-auto px-5 pb-5 pt-4">
      <header className="flex flex-wrap items-start justify-between gap-2 pr-9">
        <div className="min-w-0 flex-1">
          <DialogTitle className="break-words text-base leading-snug">{routine.name}</DialogTitle>
          <p className={cn("mt-1 text-xs text-muted-foreground", routine.validationError && "text-destructive")}>
            {status}
          </p>
        </div>
        <Button className="h-8 gap-1.5 px-2 text-xs" disabled={pending !== null} onClick={() => {
          editOpened.current = true;
          onClose();
          onEdit(routineEditPrompt(routine));
        }} variant="secondary">
          <Pencil aria-hidden="true" className="size-3.5" />
          Edit
        </Button>
      </header>
      <dl className="mt-4 divide-y divide-border rounded-lg border border-border bg-muted/30 text-[13px]">
        <div className="grid gap-1 px-3 py-2.5">
          <dt className="text-xs text-muted-foreground">{messageTriggers.length + otherTriggers.length > 1 ? "Triggers" : "Trigger"}</dt>
          <dd className="min-w-0 space-y-2.5 [overflow-wrap:anywhere]">
            {messageTriggers.map((trigger, index) => {
              const machine = routine.iMessageMachines?.find(source => source.machineId === trigger.machineId);
              const filters = iMessageTriggerFields(trigger);
              const fields = [{ label: "Mac", value: machine?.label ?? trigger.machineId }, ...filters];
              return (
                <div className="space-y-1.5" key={index}>
                  <div className="flex items-center gap-1.5 font-medium">
                    <MessageCircle aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                    {filters.length || trigger.chatGuid ? "Incoming iMessage" : "Any incoming iMessage"}
                  </div>
                  <div className="space-y-2 border-l border-border pl-2.5">
                    <dl className="space-y-1.5">
                      {fields.map(({ label, value }) => (
                        <div key={label} className="grid gap-0.5">
                          <dt className="text-xs text-muted-foreground">{label}</dt>
                          <dd className="whitespace-pre-wrap">{value}</dd>
                        </div>
                      ))}
                    </dl>
                    {machine && !machine.supportsIncomingIMessages && (
                      <p className="text-xs text-muted-foreground">Update OpenTeam on this Mac to receive iMessages.</p>
                    )}
                    {routine.iMessageMachines && !machine && (
                      <p className="text-xs text-muted-foreground">This Mac isn’t registered on this server.</p>
                    )}
                    {trigger.chatGuid && (
                      <details className="group/chat">
                        <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                          <ChevronDown aria-hidden="true" className="size-3 -rotate-90 group-open/chat:rotate-0" />
                          Chat identifier
                        </summary>
                        <p className="mt-1 select-text font-mono text-xs text-muted-foreground">{trigger.chatGuid}</p>
                      </details>
                    )}
                  </div>
                </div>
              );
            })}
            {otherTriggers.length > 0 && <div>{otherTriggers.join(" · ")}</div>}
            {!messageTriggers.length && !otherTriggers.length && "On an event"}
          </dd>
        </div>
        <div className="grid gap-1 px-3 py-2.5">
          <dt className="text-xs text-muted-foreground">Next run</dt>
          <dd>{describeRoutineNextRun(routine)}</dd>
        </div>
      </dl>
      <RoutineDefinitionError error={routine.validationError} />
      {routineWebhookTriggers(routine.trigger).length > 0 && (
        <RoutineWebhook id={routine.id} onConnect={onConnectWebhook} />
      )}
      <details className="group mt-3 rounded-lg border border-border">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded-lg px-3 py-2.5 text-[13px] font-medium focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
          <span className="min-w-0">
            Instructions
            <span aria-hidden="true" className="mt-1 block truncate text-xs font-normal text-muted-foreground group-open:hidden">
              {routine.prompt}
            </span>
          </span>
          <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground group-open:rotate-180" />
        </summary>
        <p className="whitespace-pre-wrap break-words border-t border-border px-3 py-2.5 text-[13px]">
          {routine.prompt}
        </p>
      </details>
      <div className="mt-4 flex flex-wrap items-center gap-2" data-routine-actions="">
        <Button
          className="h-8 gap-1.5 px-2 text-xs"
          disabled={pending !== null || Boolean(routine.validationError && !routine.enabled)}
          onClick={() => void perform("toggle", async () => {
            const saved = await api.setRoutineEnabled(routine, !routine.enabled);
            setRoutine((current) => current && current.revision > saved.revision ? current : saved);
          })}
          variant="secondary"
        >
          {routine.enabled ? <Pause aria-hidden="true" className="size-3.5" /> : <Play aria-hidden="true" className="size-3.5" />}
          {routine.enabled ? "Pause" : "Resume"}
        </Button>
        <Button
          className="h-8 px-2 text-[12px]"
          disabled={pending !== null || running || Boolean(routine.validationError)}
          onClick={() => void perform("test", async () => {
            const execution = await api.runRoutineNow(routine.id);
            setExecutions((current) => [execution, ...current.filter((item) => item.id !== execution.id)]);
          })}
          loading={running}
          loadingLabel="Running…"
          variant="secondary"
        >
          Test run
        </Button>
      </div>
      {actionError && <p role="alert" className="mt-2 text-[12px] text-destructive">{actionError}</p>}
      <section className="mt-5 border-t border-border pt-3" aria-label="Run history">
        <h3 className="text-xs font-medium">Run history</h3>
        {loadError && <p className="mt-1 text-[12px] text-muted-foreground">Could not refresh run history.</p>}
        <RunHistory executions={executions} />
      </section>
      <AlertDialog>
        <AlertDialogTrigger asChild>
          <Button
            className="mt-4 h-8 gap-1.5 px-2 text-xs text-destructive hover:text-destructive"
            disabled={pending !== null}
            variant="ghost"
          >
            <Trash2 aria-hidden="true" className="size-3.5" />
            Delete
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this routine?</AlertDialogTitle>
            <AlertDialogDescription>{routine.name} will stop running and be removed from this conversation.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void perform("delete", async () => {
              await api.deleteRoutine(routine);
              onClose();
            })}>
              Delete routine
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        aria-describedby={undefined}
        className="max-h-[90dvh] max-w-[560px] grid-rows-[minmax(0,1fr)] gap-0 overflow-hidden p-0"
        data-routine-detail=""
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!editOpened.current && trigger.isConnected) trigger.focus();
        }}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          closeButton.current?.focus();
        }}
        showCloseButton={false}
      >
        {body}
        <DialogClose asChild>
          <Button aria-label="Close routine" className="absolute right-3 top-3" ref={closeButton} size="icon-sm" variant="ghost">
            <X aria-hidden="true" className="size-4" />
          </Button>
        </DialogClose>
      </DialogContent>
    </Dialog>
  );
}
