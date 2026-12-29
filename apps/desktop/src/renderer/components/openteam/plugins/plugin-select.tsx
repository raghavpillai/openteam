import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import { cn } from "../../../lib/cn";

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
