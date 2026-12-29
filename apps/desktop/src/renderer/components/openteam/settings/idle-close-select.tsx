import { Select, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import { SettingsSelectContent } from "./select-content";
import { settingsSelect } from "./ui";

/** When unused browsers close. Loaded when Advanced opens, so the Select stays out of the Server page's own code. */
export default function IdleCloseSelect({ minutes, choices, onChange }: {
  minutes: number;
  choices: ReadonlyArray<readonly [minutes: number, label: string]>;
  onChange: (minutes: number) => void;
}) {
  return (
    <Select onValueChange={(value) => onChange(Number(value))} value={String(minutes)}>
      <SelectTrigger aria-label="Close unused browsers" className={`${settingsSelect} settings-reveal w-auto`}>
        <SelectValue />
      </SelectTrigger>
      <SettingsSelectContent>
        {choices.map(([value, label]) => <SelectItem key={value} value={String(value)}>{label}</SelectItem>)}
      </SettingsSelectContent>
    </Select>
  );
}
