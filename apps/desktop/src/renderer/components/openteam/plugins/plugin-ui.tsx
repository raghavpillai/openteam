import { ButtonPrimitive } from "../../ui/button-primitive";
import { useRef, useState, type ReactNode } from "react";
import { api } from "../../../client/openteam-api";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import { clientErrorMessage } from "@openteam/product-core/redaction";
import { cn } from "../../../lib/cn";

export const inputClass =
  "w-full min-w-0 min-h-9 rounded-[8px] border border-black/10 bg-[#7777770a] px-3 py-2 text-[13px] outline-none focus:ring-2 focus:ring-blue-500/40 dark:border-white/15";
export function PluginButton({
  children,
  onClick,
  disabled = false,
  primary = false,
  loading = false,
  loadingLabel,
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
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
      className={`inline-flex min-h-[26px] shrink-0 whitespace-nowrap cursor-pointer items-center justify-center gap-1.5 rounded-full px-3 py-1 text-[13px] outline-none transition-colors duration-120 ease-out focus-visible:ring-2 focus-visible:ring-blue-500 disabled:cursor-default disabled:opacity-40 ${primary ? "bg-foreground text-background disabled:bg-[#77777717] disabled:text-foreground" : "bg-[#77777717] enabled:hover:bg-[#7777772b]"}`}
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
  const active = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const run = async (
    action: () => Promise<unknown>,
    success?: string,
    options: { refreshAfter?: boolean } = {}
  ) => {
    if (active.current) return false;
    active.current = true;
    setBusy(true);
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
    }
  };
  return {
    busy,
    error,
    message,
    run,
    feedback: (
      <>
        {error && (
          <p
            role="alert"
            className="rounded-lg bg-red-500/10 p-3 text-sm text-red-600 dark:text-red-300"
          >
            {error}
          </p>
        )}
        {message && (
          <p role="status" className="text-sm text-green-700 dark:text-green-300">
            {message}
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
