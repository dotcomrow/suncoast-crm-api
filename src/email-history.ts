import { createHash } from "node:crypto";
import { z } from "zod";

export const emailHistorySchema = z.strictObject({
  schema_version: z.literal(1),
  type: z.literal("platform.notification.email.result"),
  request_id: z.uuid(),
  recipient: z.email().max(254).transform((value) => value.toLowerCase()),
  subject: z.string().max(4000).transform((value) => value.slice(0, 255)),
  status: z.enum(["sent", "failed"]),
  provider_message_id: z.string().max(500),
  event_key: z.string().max(128),
  template_key: z.string().max(128),
  source: z.string().max(128),
  release_channel: z.string().max(40),
  occurred_at: z.iso.datetime({ offset: true }),
});

export type EmailHistoryEvent = z.infer<typeof emailHistorySchema>;

export function emailHistoryId(event: EmailHistoryEvent): string {
  return createHash("sha256").update(event.request_id).update("\0").update(event.recipient).digest("hex");
}
