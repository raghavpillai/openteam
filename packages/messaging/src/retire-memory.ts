import type { Prisma } from "@openteam/db";
import { privateInputScope } from "./answered-messages";

// Called in the archive transaction after the bots can no longer take work.
// A retry of archive is harmless. Hiding a bot never calls this function.
export async function retireMemory(tx: Prisma.TransactionClient, ids: string[]) {
  const botId = { in: ids };
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('memory:shared-profile'))`;
  await tx.memoryRevision.deleteMany({ where: { scope: { in: ids.map(privateInputScope) } } });
  await tx.memoryReviewLease.deleteMany({ where: { botId } });
  await tx.memoryDream.deleteMany({ where: { botId } });
  await tx.run.updateMany({
    where: { botId, OR: [{ memoryReviewPending: true }, { memoryDreamPending: true }] },
    data: { memoryReviewPending: false, memoryDreamPending: false, memoryLearningSuppressed: true },
  });
  await tx.bot.updateMany({ where: { id: botId }, data: { pendingMemoryExchanges: [] } });
  const owned = {
    OR: [
      { writtenByBotId: botId },
      { namespace: { in: ids.flatMap((id) => [`agent:${id}`, `user:agent:${id}`]) } },
    ],
  };
  const shared = await tx.memoryFact.deleteMany({ where: { ...owned, scope: "user" } });
  await tx.memoryFact.deleteMany({ where: owned });
  if (shared.count) {
    await tx.memoryRevision.upsert({
      where: { scope: "user" },
      create: { scope: "user", revision: 1 },
      update: { revision: { increment: 1 } },
    });
    await tx.$executeRaw`UPDATE "ContextPromptSnapshot" SET "promptSections" = "promptSections" - 'memory' WHERE "promptSections" ? 'memory'`;
  }
}
