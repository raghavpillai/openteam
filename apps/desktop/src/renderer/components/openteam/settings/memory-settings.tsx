import { useCallback, useEffect, useState } from "react";
import { clientErrorMessage } from "@openteam/product-core/redaction";
import { api } from "../../../client/openteam-api";
import { Button } from "../../ui/button";
import { Select, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import { SettingsSelectContent } from "./select-content";
import { SkeletonControl, settingsSecondaryButton, settingsSelect } from "./ui";

type Memory = Awaited<ReturnType<typeof api.computerMemory>>;

const COMPUTER_CHOICES = [4, 8, 12, 16, 24, 32, 48, 64];
const DESKTOP_CHOICES = [2, 4, 6, 8, 12, 16, 24, 32];

function MemorySelect({ label, size, choices, onChange }: {
  label: string;
  size: number | null;
  choices: number[];
  onChange: (size: number | null) => void;
}) {
  // A size saved another way (the API) is still shown.
  const shown = size === null || choices.includes(size) ? choices : [...choices, size].sort((a, b) => a - b);
  return (
    <Select onValueChange={(value) => onChange(Number(value) || null)} value={String(size ?? 0)}>
      <SelectTrigger aria-label={label} className={`${settingsSelect} settings-reveal w-auto`}>
        <SelectValue />
      </SelectTrigger>
      <SettingsSelectContent>
        <SelectItem value="0">Automatic</SelectItem>
        {shown.map((value) => <SelectItem key={value} value={String(value)}>{value} GB</SelectItem>)}
      </SettingsSelectContent>
    </Select>
  );
}

/**
 * How much memory the bots' computer and each desktop may use. Saved on change. Loaded when
 * Advanced opens, so the Select stays out of the Server page's own code.
 */
export default function MemorySettings() {
  const [memory, setMemory] = useState<Memory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    setError(null);
    void api.computerMemory().then(setMemory)
      .catch((e) => setError(clientErrorMessage(e, "Could not load the memory settings")));
  }, []);
  useEffect(load, [load]);
  const save = async (next: Memory) => {
    const previous = memory;
    setMemory(next); setError(null);
    try { setMemory(await api.saveComputerMemory(next)); }
    catch (e) { setMemory(previous); setError(clientErrorMessage(e, "Could not save the memory settings")); }
  };
  const row = (label: string, key: keyof Memory, choices: number[]) => (
    <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
      <span className="mr-auto">{label}</span>
      {memory === null ? (
        // Without the saved value there is nothing true to show: not "Automatic", which it may not be.
        error ? <Button size="xs" variant="secondary" type="button" className={settingsSecondaryButton} onClick={load}>Try again</Button> : <SkeletonControl width={104} />
      ) : (
        <MemorySelect label={label} size={memory[key]} choices={choices} onChange={(size) => void save({ ...memory, [key]: size })} />
      )}
    </div>
  );
  return (
    <div className="border-t border-black/[0.065] py-3 dark:border-white/[0.07]">
      {row("Computer memory", "computerMemoryGb", COMPUTER_CHOICES)}
      <p className="mb-3 mt-1.5 text-[12px] leading-4 text-foreground-secondary">
        What all bots’ desktops and OpenTeam’s own process on the computer may use together. Automatic is three quarters of the server’s memory, which is also the most it can be.
      </p>
      {row("Memory per desktop", "desktopMemoryGb", DESKTOP_CHOICES)}
      {error && <p role="alert" className="mt-1.5 text-[12px] text-red-600 dark:text-red-400">{error}</p>}
      <p className="mt-1.5 text-[12px] leading-4 text-foreground-secondary">
        Automatic is 10 GB, or the desktops’ share of the computer’s memory if that is less. Both apply within a minute, without a restart. If a desktop is using more than a new, lower limit, Linux ends its largest browser tabs and apps until it fits.
      </p>
    </div>
  );
}
