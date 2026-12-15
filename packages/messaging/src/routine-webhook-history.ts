import { ROUTINE_WEBHOOK_HISTORY_LIMIT, type RoutineWebhookDelivery } from "@openteam/contracts";
import type { Prisma } from "@openteam/db";

export type StoredWebhookReceipt = Omit<RoutineWebhookDelivery, "runStatus"> & {
  id: string;
  version: string;
  executionId?: string;
};

/** The row update serializes receipt appends and fences in-flight requests after key rotation. */
export async function appendWebhookReceipt(
  db: Pick<Prisma.TransactionClient, "$executeRaw">,
  routineId: string,
  receipt: StoredWebhookReceipt,
): Promise<void> {
  await db.$executeRaw`
    UPDATE "Routine"
    SET "webhookDeliveries" = (
      SELECT jsonb_agg(entry ORDER BY entry->>'at' DESC, entry->>'id' DESC)
      FROM (
        SELECT entry
        FROM jsonb_array_elements("webhookDeliveries" || jsonb_build_array(${JSON.stringify(receipt)}::jsonb)) AS entries(entry)
        ORDER BY entry->>'at' DESC, entry->>'id' DESC
        LIMIT ${ROUTINE_WEBHOOK_HISTORY_LIMIT}
      ) recent
    )
    WHERE "id" = ${routineId}::uuid
      AND "deletedAt" IS NULL
      AND "webhookKeyVersion" = ${receipt.version}::uuid
      AND NOT "webhookDeliveries" @> jsonb_build_array(jsonb_build_object('id', ${receipt.id}::text))
  `;
}
