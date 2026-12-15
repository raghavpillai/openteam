import type { DurableSendRecord } from "@openteam/product-core/durable-delivery";

// The controller publishes for every channel. Keep the same snapshot reference
// for React when only a different chat changed, including while we have a send pending.
export function channelSendSnapshot(
  read: () => readonly DurableSendRecord[],
  channelId: string
) {
  let previous: readonly DurableSendRecord[] | undefined;
  let selected: DurableSendRecord[] = [];
  return () => {
    const records = read();
    if (records !== previous) {
      previous = records;
      const next = records.filter((record) => record.target.channelId === channelId);
      if (next.length !== selected.length || next.some((record, i) => record !== selected[i])) {
        selected = next;
      }
    }
    return selected;
  };
}
