import { config } from "./config.js";
import { runConsumerLoop, runKafkaJsConsumerUntilExit } from "./consumer-loop.js";
import { inTransaction } from "./db.js";
import { emailHistoryId, emailHistorySchema } from "./email-history.js";
import { kafka, publish } from "./kafka.js";
import { ProviderError } from "./providers/provider.js";
import { providerFor } from "./providers/registry.js";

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
      eachMessage: async ({ message, partition }) => {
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
          await inTransaction(async (client) => {
            // Protect the read-before-create against replay during a consumer rebalance.
            await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [emailHistoryId(event.data)]);
            const provider = providerFor(cfg.CRM_PROVIDER);
            if (!provider.archiveEmail) throw new Error("CRM provider cannot archive email");
            await provider.archiveEmail(event.data, cfg.PLATFORM_EMAIL_FROM);
          });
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
