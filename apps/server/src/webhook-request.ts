import { createHmac, timingSafeEqual } from "node:crypto";
import { ApiError } from "@openteam/contracts";

export async function boundedWebhookBody(request: Request, limit: number): Promise<Buffer> {
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new ApiError(413, "webhook_payload_too_large", "Webhook payload is too large");
      }
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

export function webhookSignatureMatches(request: Request, raw: Buffer, secret: string): boolean {
  const signature = Buffer.from(request.headers.get("x-openteam-signature-256") ?? "");
  const expected = Buffer.from("sha256=" + createHmac("sha256", secret).update(raw).digest("hex"));
  return signature.length === expected.length && timingSafeEqual(signature, expected);
}
