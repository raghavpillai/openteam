import { ButtonPrimitive } from "../../ui/button-primitive";
import { useRef, useState, type ReactNode } from "react";
import { api } from "../../../client/openteam-api";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import { clientErrorMessage } from "@openteam/product-core/redaction";
import { cn } from "../../../lib/cn";
import { Skeleton } from "../../ui/skeleton";
import { Check, CircleAlert } from "lucide-react";

export const inputClass =
  "w-full min-w-0 min-h-9 rounded-[8px] border border-black/10 bg-[#7777770a] px-3 py-2 text-[13px] outline-none focus:ring-2 focus:ring-blue-500/40 dark:border-white/15";
/** Inputs that sit on a grey settings card: a solid field reads as editable there. */
export const cardFieldClass =
  "w-full min-w-0 min-h-8 rounded-[8px] border border-black/[0.08] bg-background px-2.5 py-1.5 text-[13px] text-foreground shadow-none outline-none placeholder:text-foreground-tertiary focus-visible:ring-2 focus-visible:ring-blue-500/40 dark:border-white/10 dark:bg-white/[0.06]";

/** A titled group of rows inside a settings card. Groups after the first get a rule above. */
export function SettingsGroup({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="border-t border-foreground/10 px-3.5 pb-1 pt-3 first:border-t-0">
      <div className="flex min-h-6 items-center justify-between gap-3">
        <h4 className="text-[12px] font-normal text-foreground-tertiary">{title}</h4>
        {action}
      </div>
      <div>{children}</div>
    </section>
  );
}

/** Label (and optional explanation) on the left, value or control on the right. */
export function SettingRow({
  label,
  description,
  children,
  stack = false,
  wide = false,
}: {
  label: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  /** Put the control under the label, for multi-line inputs and results. */
  stack?: boolean;
  /** Give the control a fixed, wider column for selects and text inputs. */
  wide?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex min-h-[44px] gap-x-4 gap-y-2 border-t border-foreground/[0.07] py-2.5 first:border-t-0",
        stack ? "flex-col" : "items-center max-sm:flex-col max-sm:items-stretch"
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="text-[13px] leading-[18px]">{label}</div>
        {description ? (
          <div className="mt-0.5 text-[12px] leading-4 text-foreground-secondary">{description}</div>
        ) : null}
      </div>
      {children ? (
        <div
          className={cn(
            "flex min-w-0 items-center gap-2",
            stack ? "w-full flex-col items-stretch" : wide ? "w-[min(340px,55%)] shrink-0 max-sm:w-full" : "shrink-0 justify-end"
          )}
        >
          {children}
        </div>
      ) : null}
    </div>
  );
}

export type StatusTone = "good" | "attention" | "bad" | "neutral";
/** A colored dot and short label, matching the account rows' status colors. */
export function StatusLabel({ tone, children }: { tone: StatusTone; children: ReactNode }) {
  return (
    <span
      role="status"
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap text-[12px]",
        tone === "good" && "text-emerald-600 dark:text-emerald-400",
        tone === "attention" && "text-amber-600 dark:text-amber-400",
        tone === "bad" && "text-red-600 dark:text-red-400",
        tone === "neutral" && "text-foreground-secondary"
      )}
    >
      <span aria-hidden className="size-1.5 rounded-full bg-current" />
      {children}
    </span>
  );
}
export function PluginButton({
  children,
  onClick,
  disabled = false,
  primary = false,
  danger = false,
  loading = false,
  loadingLabel,
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
  danger?: boolean;
  loading?: boolean;
  loadingLabel?: ReactNode;
}) {
  return (
    <ButtonPrimitive
      type="button"
      disabled={disabled}
      loading={loading}
      loadingLabel={loadingLabel}
      onClick={onClick}
      className={`inline-flex min-h-[26px] shrink-0 whitespace-nowrap cursor-pointer items-center justify-center gap-1.5 rounded-full px-3 py-1 text-[13px] outline-none transition-colors duration-120 ease-out focus-visible:ring-2 focus-visible:ring-blue-500 disabled:cursor-default disabled:opacity-40 ${primary ? "bg-foreground text-background enabled:hover:opacity-85 disabled:bg-[#77777717] disabled:text-foreground" : danger ? "bg-[#77777717] text-red-600 enabled:hover:bg-red-500/10 dark:text-red-400" : "bg-[#77777717] enabled:hover:bg-[#7777772b]"}`}
    >
      {children}
    </ButtonPrimitive>
  );
}
/** The app's Select, sized like the other plugin fields, instead of a native dropdown. */
export function PluginSelect<Value extends string>({
  label,
  value,
  onChange,
  options,
  className,
  disabled,
}: {
  label: string;
  value: Value;
  onChange: (value: Value) => void;
  options: ReadonlyArray<{ value: Value; label: string; disabled?: boolean }>;
  className?: string;
  disabled?: boolean;
}) {
  // Radix reserves an empty value for placeholders; settings may select it explicitly.
  const encode = (value: string) => `value:${value}`;
  return (
    <Select onValueChange={(next) => onChange(next.slice(6) as Value)} value={encode(value)} disabled={disabled}>
      <SelectTrigger
        aria-label={label}
        className={cn("h-auto min-h-9 w-full rounded-[8px] border-black/10 bg-[#7777770a] px-3 py-2 text-[13px] text-foreground shadow-none focus-visible:ring-2 focus-visible:ring-blue-500/40 dark:border-white/15 [&>span]:truncate", className)}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent className="max-w-[calc(100vw-16px)] rounded-[10px]">
        {options.map((option) => (
          <SelectItem key={option.value} value={encode(option.value)} disabled={option.disabled}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
export function PluginField({
  label,
  children,
  help,
}: {
  label: string;
  children: ReactNode;
  help?: string | null;
}) {
  return (
    <label className="grid gap-1.5 text-[12px] text-foreground-secondary">
      <span>{label}</span>
      {children}
      {help && <span className="text-xs text-foreground-secondary">{help}</span>}
    </label>
  );
}
export function usePluginOperation(refresh: () => Promise<unknown>) {
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  // The control behind the current message, so a section can show it beside that control.
  const [source, setSource] = useState<string | null>(null);
  const active = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const run = async (
    action: () => Promise<unknown>,
    success?: string,
    /** `key` names the control that started the work, so only it shows progress. */
    options: { refreshAfter?: boolean; key?: string } = {}
  ) => {
    if (active.current) return false;
    active.current = true;
    setBusy(true);
    setPending(options.key ?? null);
    setSource(options.key ?? null);
    setError(null);
    setMessage(null);
    try {
      await action();
      if (options.refreshAfter !== false) await refresh();
      if (success) setMessage(success);
      return true;
    } catch (cause) {
      if (options.refreshAfter !== false) await refresh().catch(() => undefined);
      setError(clientErrorMessage(cause, "Plugin operation failed"));
      return false;
    } finally {
      if (options.refreshAfter !== false) window.dispatchEvent(new Event("openteam:plugins-changed"));
      active.current = false;
      setBusy(false);
      setPending(null);
    }
  };
  return {
    busy,
    pending,
    source,
    error,
    message,
    run,
    feedback: (
      <>
        {error && (
          <p
            role="alert"
            className="flex items-start gap-2 rounded-[10px] bg-red-500/10 px-3 py-2 text-[12.5px] leading-[18px] text-red-700 dark:text-red-300"
          >
            <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 break-words">{error}</span>
          </p>
        )}
        {message && (
          <p
            role="status"
            className="flex items-start gap-1.5 text-[12.5px] leading-[18px] text-emerald-700 dark:text-emerald-400"
          >
            <Check aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0">{message}</span>
          </p>
        )}
      </>
    ),
  };
}
export async function downloadPlugin(id: string, draft = false) {
  const bundle = await api.exportPlugin(id, draft);
  const bytes = Uint8Array.from(atob(bundle.base64), (value) => value.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/zip" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = bundle.filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Placeholder rows shaped like a settings group, while its code or data loads. */
export function SettingsRowsSkeleton({ title, rows }: { title: string; rows: number }) {
  return (
    <SettingsGroup title={title}>
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={index}
          aria-hidden
          className="flex min-h-[44px] items-center gap-4 border-t border-foreground/[0.07] py-2.5 first:border-t-0"
        >
          <div className="flex-1 space-y-1.5">
            <Skeleton className="h-3 w-28 rounded-full bg-foreground/[0.08]" />
            <Skeleton className="h-2.5 w-48 rounded-full bg-foreground/[0.06]" />
          </div>
          <Skeleton className="h-6 w-16 rounded-full bg-foreground/[0.08]" />
        </div>
      ))}
    </SettingsGroup>
  );
}
