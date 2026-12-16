import { randomUUID } from "node:crypto";
import { releaseChannelSchema } from "./release-channel.js";
import express, { type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import { z, ZodError } from "zod";
import { config } from "./config.js";
import { pool } from "./db.js";
import { openApiSpec } from "./openapi.js";
import { runOutbox, stopOutbox } from "./outbox.js";
import { getEntity, getOperation, listEntities, queueOperation, requeueMissingProviderContact } from "./repository.js";
import { assertContact, assertCustomRecordCardinality, customRecordBody, customRecordUpdateBody, getCustomObjectDefinition, getCustomRecord, listCustomObjectDefinitions, listCustomRecords, validateCustomProperties } from "./custom-objects.js";
import { aiBody, contactCommunicationPreferenceBody, entityBody, externalContactOperationIdempotencyKey, externalContactProperties, externalContactSignupBody, externalContactSubjectId, updateBody } from "./validation.js";
import { entityTypes, type EntityType } from "./types.js";
import { createEmailVerification, emailVerificationBody, expireDueEmailVerifications, getEmailVerification } from "./email-verifications.js";
import { resolveCommunicationAudience, resolveContactSubject, setContactEmailCommunicationsPreference } from "./contact-emails.js";
import { purgeContactByProviderId } from "./contact-purge.js";
import { internalBearerAuthorized } from "./internal-auth.js";
import { disconnectProducer } from "./kafka.js";
import { providerFor } from "./providers/registry.js";

const app = express();
app.disable("x-powered-by"); app.use(helmet()); app.use(express.json({ limit: "1mb" }));
const typeOf = (value: string): EntityType => { if (!(entityTypes as readonly string[]).includes(value)) throw Object.assign(new Error("Unsupported entity type"), { status: 404 }); return value as EntityType; };
const headers = (req: Request) => {
  const tenantId = config().CRM_TENANT_ID; const idempotencyKey = req.header("Idempotency-Key")?.trim();
  if (!idempotencyKey || idempotencyKey.length < 8) throw Object.assign(new Error("Idempotency-Key of at least 8 characters is required"), { status: 400 });
  return { tenantId, idempotencyKey, correlationId: req.header("X-Correlation-ID")?.trim() || randomUUID() };
};
const tenant = () => config().CRM_TENANT_ID;
const queuedResponse = (result: { id: string; status: string; duplicate: boolean }) => ({ operation_id: result.id, status: result.status, duplicate: result.duplicate, status_url: `${config().OPENAPI_SERVER_URL.replace(/\/$/, "")}/v1/operations/${result.id}` });
const communicationAudienceBody = z.object({
  audience_key: z.string().trim().min(1).max(128).default("all_verified"),
  message_class: z.enum(["marketing", "operational", "transactional"]).default("marketing"),
  filters: z.object({
    purposes: z.array(z.string().trim().min(1).max(64)).max(25).default([]),
    primary_only: z.boolean().default(true)
  }).default({ purposes: [], primary_only: true }),
  cursor: z.string().trim().max(320).optional(),
  limit: z.number().int().min(1).max(500).default(100)
}).strict();
const communicationAudienceRateLimit = rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many audience resolution requests; retry later." }
});
const contactPurgeRateLimit = rateLimit({
  windowMs: 60_000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many contact purge attempts; retry later." }
});

app.get("/healthz", (_req, res) => res.json({ ok: true }));
app.get("/readyz", async (_req, res) => { try { const result = await pool.query("SELECT to_regclass('crm_operations') AS operations, to_regclass('crm_outbox') AS outbox, to_regclass('crm_custom_object_definitions') AS custom_definitions, to_regclass('crm_custom_object_records') AS custom_records, to_regclass('crm_email_verifications') AS email_verifications, to_regclass('crm_contact_subjects') AS contact_subjects, to_regclass('crm_contact_emails') AS contact_emails, to_regclass('crm_contact_communication_preferences') AS communication_preferences"); const row = result.rows[0]; if (!row?.operations || !row?.outbox || !row?.custom_definitions || !row?.custom_records || !row?.email_verifications || !row?.contact_subjects || !row?.contact_emails || !row?.communication_preferences) throw new Error("CRM schema is not migrated"); res.json({ ok: true }); } catch { res.status(503).json({ ok: false }); } });
app.get("/openapi.json", (_req, res) => res.json(openApiSpec()));
app.post("/internal/admin/contacts/provider/:providerId/purge", contactPurgeRateLimit, async (req, res) => {
  if (!internalBearerAuthorized(config().CONTACT_PURGE_TOKEN, req.header("authorization"))) return res.status(401).json({ error: "Unauthorized" });
  if (req.body?.confirmation !== "PURGE") return res.status(400).json({ error: "confirmation must be PURGE" });
  const providerIdValue = req.params.providerId;
  const providerId = Array.isArray(providerIdValue) ? providerIdValue[0] ?? "" : providerIdValue ?? "";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(providerId)) return res.status(400).json({ error: "Invalid provider contact ID" });
  return res.json(await purgeContactByProviderId(providerId));
});
app.post("/internal/communication-audiences/resolve", communicationAudienceRateLimit, async (req, res) => {
  if (!internalBearerAuthorized(config().PLATFORM_NOTIFICATION_TOKEN, req.header("authorization"))) return res.status(401).json({ error: "Unauthorized" });
  const input = communicationAudienceBody.parse(req.body);
  const resolved = await resolveCommunicationAudience({
    tenantId: tenant(),
    messageClass: input.message_class,
    purposes: input.filters.purposes,
    primaryOnly: input.filters.primary_only,
    cursor: input.cursor,
    limit: input.limit
  });
  return res.json({
    ok: true,
    audience_key: input.audience_key,
    message_class: input.message_class,
    count: resolved.recipients.length,
    recipients: resolved.recipients,
    next_cursor: resolved.next_cursor
  });
});
app.get("/v1/operations/:operationId", async (req, res) => { const value = await getOperation(tenant(), req.params.operationId!); value ? res.json(value) : res.status(404).json({ error: "Operation not found" }); });
app.post("/v1/email-verifications", async (req, res) => { const h = headers(req); const body = emailVerificationBody.parse(req.body); const value = await createEmailVerification(body.email, body.purpose, h.idempotencyKey); res.status(value.duplicate ? 200 : 202).json(value); });
app.get("/v1/email-verifications/:verificationId", async (req, res) => { const value = await getEmailVerification(req.params.verificationId!); value ? res.json(value) : res.status(404).json({ error: "Email verification not found" }); });
app.post("/v1/external-signups/contacts", async (req, res) => {
  const h = headers(req);
  const body = externalContactSignupBody.parse(req.body);
  const rawEmail = body.properties.email ?? body.properties.emailAddress;
  const email = emailVerificationBody.shape.email.parse(rawEmail);
  const subjectId = externalContactSubjectId(body.subject_id, email);
  const properties = externalContactProperties(body.properties, subjectId);
  const contact = await resolveContactSubject(h.tenantId, subjectId, email);
  const entityId = contact.entityId;
  const contactIdempotencyKey = externalContactOperationIdempotencyKey(subjectId, body.purpose, h.idempotencyKey);
  let result = await queueOperation({ ...h, idempotencyKey: contactIdempotencyKey, provider: config().CRM_PROVIDER, action: "create", entityType: "contacts", entityId, payload: { properties, associations: body.associations, ...(body.release_channel ? { release_channel: body.release_channel } : {}) }, retryFailed: true });
  if (result.duplicate && result.status === "succeeded" && result.entityId) {
    const local = await pool.query(
      "SELECT provider_id FROM crm_entities WHERE tenant_id=$1 AND entity_type='contacts' AND id=$2 AND deleted_at IS NULL",
      [h.tenantId, result.entityId]
    );
    const providerId = local.rows[0]?.provider_id ? String(local.rows[0].provider_id) : null;
    if (providerId && !(await providerFor(config().CRM_PROVIDER).get("contacts", providerId))) {
      const recovery = await requeueMissingProviderContact(h.tenantId, result.entityId);
      if (recovery.requeued) {
        console.warn(`Requeued missing provider contact ${result.entityId} from operation ${recovery.operationId}`);
        result = { ...result, status: "queued" };
      }
    }
  }
  const verification = await createEmailVerification(email, body.purpose, `${h.idempotencyKey}:email`, String(result.entityId ?? entityId), body.primary_email, body.release_channel);
  res.status(202).json({ ...queuedResponse(result), entity_id: result.entityId, email_verification: verification });
});
app.put("/v1/contact-communications/preference", async (req, res) => {
  headers(req);
  const body = contactCommunicationPreferenceBody.parse(req.body);
  const records = await setContactEmailCommunicationsPreference(tenant(), body.email, body.communications_opt_out);
  res.status(202).json({
    ok: true,
    email: body.email,
    communications_opt_out: body.communications_opt_out,
    affected_contacts: new Set(records.map((record) => record.entityId)).size,
    projection_status: "pending"
  });
});
app.get("/v1/custom-objects", async (_req, res) => res.json(await listCustomObjectDefinitions(tenant())));
app.get("/v1/custom-objects/:objectName", async (req, res) => { const value = await getCustomObjectDefinition(tenant(), req.params.objectName!); value ? res.json(value) : res.status(404).json({ error: "Custom object not found" }); });
app.get("/v1/custom-objects/:objectName/records", async (req, res) => { const definition = await getCustomObjectDefinition(tenant(), req.params.objectName!); if (!definition) return res.status(404).json({ error: "Custom object not found" }); const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25)); return res.json(await listCustomRecords(tenant(), definition.name, limit, typeof req.query.cursor === "string" ? req.query.cursor : undefined, typeof req.query.contact_id === "string" ? req.query.contact_id : undefined)); });
app.get("/v1/custom-objects/:objectName/records/:recordId", async (req, res) => { const value = await getCustomRecord(tenant(), req.params.objectName!, req.params.recordId!); value ? res.json(value) : res.status(404).json({ error: "Custom object record not found" }); });
app.post("/v1/custom-objects/:objectName/records", async (req, res) => { const h = headers(req); const definition = await getCustomObjectDefinition(h.tenantId, req.params.objectName!); if (!definition) return res.status(404).json({ error: "Custom object not found" }); const body = customRecordBody.parse(req.body); validateCustomProperties(definition, body.properties); await assertContact(h.tenantId, body.contact_id); await assertCustomRecordCardinality(h.tenantId, definition, body.contact_id); const recordId = randomUUID(); const result = await queueOperation({ ...h, provider: config().CRM_PROVIDER, action: "custom.create", entityType: definition.name, entityId: recordId, payload: { ...body, definition_id: definition.id } }); return res.status(202).json({ ...queuedResponse(result), record_id: result.entityId }); });
app.patch("/v1/custom-objects/:objectName/records/:recordId", async (req, res) => { const h = headers(req); const definition = await getCustomObjectDefinition(h.tenantId, req.params.objectName!); if (!definition) return res.status(404).json({ error: "Custom object not found" }); const existing = await getCustomRecord(h.tenantId, definition.name, req.params.recordId!); if (!existing) return res.status(404).json({ error: "Custom object record not found" }); const body = customRecordUpdateBody.parse(req.body); validateCustomProperties(definition, body.properties, true); const result = await queueOperation({ ...h, provider: config().CRM_PROVIDER, action: "custom.update", entityType: definition.name, entityId: req.params.recordId!, payload: body }); return res.status(202).json(queuedResponse(result)); });
app.delete("/v1/custom-objects/:objectName/records/:recordId", async (req, res) => { const h = headers(req); const definition = await getCustomObjectDefinition(h.tenantId, req.params.objectName!); if (!definition) return res.status(404).json({ error: "Custom object not found" }); const existing = await getCustomRecord(h.tenantId, definition.name, req.params.recordId!); if (!existing) return res.status(404).json({ error: "Custom object record not found" }); const result = await queueOperation({ ...h, provider: config().CRM_PROVIDER, action: "custom.delete", entityType: definition.name, entityId: req.params.recordId!, payload: {} }); return res.status(202).json(queuedResponse(result)); });
app.get("/v1/:entityType/:entityId", async (req, res) => {
  const channel = releaseChannelSchema.optional().parse(req.query.release_channel);
  const value = await getEntity(tenant(), typeOf(req.params.entityType!), req.params.entityId!);
  if (!value || (channel && value.release_channel !== channel)) return res.status(404).json({ error: "Entity not found" });
  return res.json(value);
});
app.get("/v1/:entityType", async (req, res) => { const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25)); res.json(await listEntities(tenant(), typeOf(req.params.entityType!), limit, typeof req.query.cursor === "string" ? req.query.cursor : undefined, releaseChannelSchema.optional().parse(req.query.release_channel))); });
app.post("/v1/:entityType", async (req, res) => { const h = headers(req); const body = entityBody.parse(req.body); const entityId = randomUUID(); const result = await queueOperation({ ...h, provider: config().CRM_PROVIDER, action: "create", entityType: typeOf(req.params.entityType!), entityId, payload: body }); res.status(202).json({ ...queuedResponse(result), entity_id: result.entityId }); });
app.patch("/v1/:entityType/:entityId", async (req, res) => { const h = headers(req); const result = await queueOperation({ ...h, provider: config().CRM_PROVIDER, action: "update", entityType: typeOf(req.params.entityType!), entityId: req.params.entityId!, payload: updateBody.parse(req.body) }); res.status(202).json(queuedResponse(result)); });
app.delete("/v1/:entityType/:entityId", async (req, res) => { const h = headers(req); const result = await queueOperation({ ...h, provider: config().CRM_PROVIDER, action: "delete", entityType: typeOf(req.params.entityType!), entityId: req.params.entityId!, payload: {} }); res.status(202).json(queuedResponse(result)); });
app.post("/v1/ai/summaries", async (req, res) => { const h = headers(req); const body = aiBody.parse(req.body); const result = await queueOperation({ ...h, provider: config().CRM_PROVIDER, action: "ai.summarize", entityType: body.entity_type, entityId: body.entity_id, payload: body }); res.status(202).json(queuedResponse(result)); });
app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => { if (error instanceof ZodError) return res.status(400).json({ error: "Invalid request", details: error.issues }); const value = error as { message?: string; status?: number }; console.error(error); return res.status(value.status ?? 500).json({ error: value.status ? value.message : "Internal server error" }); });

const server = app.listen(config().PORT, () => console.log(`CRM API listening on ${config().PORT}`));
void runOutbox();
const expirySweep = async (): Promise<void> => {
  try {
    const expired = await expireDueEmailVerifications();
    if (expired > 0) console.log(`Expired ${expired} pending email verification(s)`);
  } catch (error) {
    console.error("Email verification expiry sweep failed", error);
  }
};
void expirySweep();
const expiryTimer = setInterval(() => void expirySweep(), config().EMAIL_VERIFICATION_EXPIRY_SWEEP_MS);
expiryTimer.unref();
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => {
  clearInterval(expiryTimer);
  stopOutbox();
  server.close(() => void Promise.allSettled([pool.end(), disconnectProducer()]).finally(() => process.exit(0)));
});
