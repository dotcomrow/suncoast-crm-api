import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { PoolClient } from "pg";
import { reserveEmailHistoryContact } from "./contact-emails.js";
import { config } from "./config.js";
import { runConsumerLoop, runKafkaJsConsumerUntilExit } from "./consumer-loop.js";
import { inTransaction } from "./db.js";
import { emailHistoryId, emailHistorySchema, type EmailHistoryEvent } from "./email-history.js";
import { confirmationTemplate, queueHistoryEmailVerification } from "./email-verifications.js";
import { kafka, publish } from "./kafka.js";
import { ProviderError, type CrmProvider } from "./providers/provider.js";
import { providerFor } from "./providers/registry.js";
import { getOperation, queueOperation } from "./repository.js";
import { externalContactProperties, externalContactSubjectId } from "./validation.js";
import { normalizeReleaseChannel } from "./release-channel.js";

async function resolveHistoryContact(
  client: PoolClient,
  provider: CrmProvider,
  event: EmailHistoryEvent,
  heartbeat: () => Promise<void>
): Promise<{ id: string | null; creationFailed?: boolean }> {
  if (!provider.findEmailContacts) throw new Error("CRM provider cannot look up email contacts");
  const matches = await provider.findEmailContacts(event.recipient);
  if (matches.length > 0) return { id: matches.length === 1 ? matches[0]! : null };

  const tenantId = config().CRM_TENANT_ID;
  const email = event.recipient;
  const releaseChannel = normalizeReleaseChannel(event.release_channel);
  const subjectId = externalContactSubjectId(undefined, email);
  const entityId = await reserveEmailHistoryContact(tenantId, subjectId, email);
  if (!entityId) return { id: null };
  const findProviderId = async (): Promise<string | null> => {
    const result = await client.query<{ provider_id: string }>(
      "SELECT provider_id FROM crm_entities WHERE tenant_id=$1 AND entity_type='contacts' AND id=$2 AND deleted_at IS NULL",
      [tenantId, entityId]
    );
    return result.rows[0]?.provider_id ?? null;
  };
  const existing = await findProviderId();
  if (existing) return { id: existing };

  const addressKey = createHash("sha256").update(email).digest("hex");
  const operation = await queueOperation({
    tenantId, provider: provider.name, action: "create", entityType: "contacts", entityId,
    payload: {
      properties: { ...externalContactProperties({ email }, subjectId), email },
      associations: {},
      only_if_missing: true,
      ...(releaseChannel ? { release_channel: releaseChannel } : {}),
    },
    idempotencyKey: `email-history-contact:${entityId}:${addressKey}${releaseChannel ? `:${releaseChannel}` : ""}`,
    correlationId: event.request_id,
  });

  // Give the regular CRM worker time to process its outbox command. A longer
  // delay retries the original Kafka offset using the same contact operation.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = await findProviderId();
    if (id) return { id };
    const current = await getOperation(tenantId, operation.id);
    if (current?.status === "failed") return { id: null, creationFailed: true };
    await delay(500);
    await heartbeat();
  }
  throw new Error("Email history contact creation is pending");
}

export function startEmailHistoryConsumer(): { stop(): Promise<void> } | undefined {
  const cfg = config();
  const topic = cfg.KAFKA_EMAIL_HISTORY_TOPIC;
  if (!topic) return undefined;

  const consumer = kafka().consumer({ groupId: cfg.KAFKA_EMAIL_HISTORY_CONSUMER_GROUP });
  let stopping = false;
  const running = runConsumerLoop({
    connect: () => consumer.connect(),
    subscribe: () => consumer.subscribe({ topics: [topic], fromBeginning: true }),
    run: () => runKafkaJsConsumerUntilExit(consumer, {
      eachMessage: async ({ message, partition, heartbeat }) => {
        const raw = (() => {
          try { return JSON.parse(message.value?.toString() ?? "") as unknown; }
          catch { return null; }
        })();
        const event = emailHistorySchema.safeParse(raw);
        const reject = (reason: string, httpStatus?: number) => publish(cfg.KAFKA_DLQ_TOPIC, "email-history", {
          type: "crm.email-history.rejected", topic, partition, offset: message.offset, reason, httpStatus,
        });
        if (!event.success) {
          await reject("invalid-event");
          return;
        }

        try {
          const creationFailed = await inTransaction(async (client) => {
            // Protect the read-before-create against replay during a consumer rebalance.
            await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [emailHistoryId(event.data)]);
            const provider = providerFor(cfg.CRM_PROVIDER);
            if (!provider.archiveEmail) throw new Error("CRM provider cannot archive email");
            let creationFailed = false;
            const contactId = await provider.archiveEmail(event.data, cfg.PLATFORM_EMAIL_FROM, async () => {
              const contact = await resolveHistoryContact(client, provider, event.data, heartbeat);
              creationFailed = contact.creationFailed ?? false;
              await heartbeat();
              return contact.id;
            });
            if (contactId && event.data.event_key !== confirmationTemplate && event.data.template_key !== confirmationTemplate) {
              await queueHistoryEmailVerification(client, event.data.recipient, contactId, normalizeReleaseChannel(event.data.release_channel));
            }
            return creationFailed;
          });
          if (creationFailed) await reject("contact-creation-failed");
        } catch (error) {
          if (error instanceof ProviderError && [400, 422].includes(error.status ?? 0)) {
            await reject("provider-rejected-record", error.status);
            return;
          }
          // Preserve the Kafka offset for a retry without logging private email content.
          throw new Error("Email history projection unavailable");
        }
      },
    }),
    disconnect: () => consumer.disconnect(),
    shouldStop: () => stopping,
    markUnavailable: () => {},
    onFailure: () => console.error("Email history consumer unavailable; retrying"),
    stoppedMessage: "Email history consumer stopped unexpectedly",
  });

  return {
    async stop() {
      stopping = true;
      await consumer.disconnect().catch(() => undefined);
      await running;
    },
  };
}
