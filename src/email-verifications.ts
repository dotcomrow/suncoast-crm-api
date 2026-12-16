import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { config } from "./config.js";
import { inTransaction, pool } from "./db.js";
import { upsertContactEmail } from "./contact-emails.js";
import type { ReleaseChannel } from "./release-channel.js";

export const historyVerificationRequested = "crm.email-validation.requested";
const historyVerificationPurpose = "email-history";
export const confirmationTemplate = "crm.external-signup.email-confirmation";

export const emailVerificationBody = z.object({
  email: z.string().trim().email().max(320).transform((value) => value.toLowerCase()),
  purpose: z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/).default("external-signup")
});

function response(row: Record<string, unknown>) {
  return { id: row.id, validation_id: row.id, entity_id: row.entity_id ?? null, contact_email_id: row.contact_email_id ?? null, email: row.email, purpose: row.purpose, status: row.status, expires_at: row.expires_at, verified_at: row.verified_at, created_at: row.created_at };
}

async function queueConfirmationEmail(email: string, url: string, id: string, channel?: ReleaseChannel): Promise<void> {
  const cfg = config();
  if (!cfg.PLATFORM_NOTIFICATION_TOKEN) throw Object.assign(new Error("Platform notification credential is unavailable"), { status: 503 });
  const result = await fetch(`${cfg.PLATFORM_NOTIFICATION_SERVICE_URL.replace(/\/$/, "")}/internal/notifications`, {
    method: "POST", signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${cfg.PLATFORM_NOTIFICATION_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({
      event_key: confirmationTemplate, notification_key: confirmationTemplate,
      source: "suncoast-crm-api", severity: "info", priority: "normal", locale: "en", channels: ["email"],
      recipients: [{ type: "email", address: email, channels: ["email"] }],
      parameters: {
        confirmation_url: url,
        expires_hours: cfg.EMAIL_VERIFICATION_TTL_HOURS
      },
      subject: "Confirm your email address",
      body: `Confirm your email address by opening this link:\n\n${url}\n\nThis link expires in ${cfg.EMAIL_VERIFICATION_TTL_HOURS} hours.`,
      idempotency_key: `suncoast-crm:email-confirmation:${id}`, dedupe_key: `suncoast-crm:email-confirmation:${id}`,
      ...(channel ? { metadata: { release_channel: channel } } : {}),
      expires_at: new Date(Date.now() + cfg.EMAIL_VERIFICATION_TTL_HOURS * 3_600_000).toISOString()
    })
  });
  if (!result.ok) throw Object.assign(new Error(`Notification service rejected confirmation email with HTTP ${result.status}`), { status: 502 });
}

function insertVerification(client: PoolClient, input: {
  id: string;
  email: string;
  purpose: string;
  idempotencyKey: string;
  code: string;
  entityId?: string;
  contactEmailId?: string;
}) {
  const cfg = config();
  const tokenHash = createHash("sha256").update(input.code).digest("hex");
  return client.query(
    `INSERT INTO crm_email_verifications (
       id,tenant_id,email,purpose,idempotency_key,token_hash,expires_at,entity_id,contact_email_id
     )
     VALUES ($1,$2,$3,$4,$5,$6,now() + make_interval(hours => $7),$8,$9)
     ON CONFLICT (tenant_id,idempotency_key) DO NOTHING RETURNING *`,
    [input.id, cfg.CRM_TENANT_ID, input.email, input.purpose, input.idempotencyKey, tokenHash,
      cfg.EMAIL_VERIFICATION_TTL_HOURS, input.entityId ?? null, input.contactEmailId ?? null]
  );
}

export async function createEmailVerification(email: string, purpose: string, idempotencyKey: string, entityId?: string, primary = false, channel?: ReleaseChannel) {
  const cfg = config();
  if (!cfg.EXTERNAL_SIGNUP_EMAIL_VERIFICATION_ENABLED) throw Object.assign(new Error("External signup email verification is disabled"), { status: 503 });
  const code = randomBytes(32).toString("base64url");
  const id = randomUUID();
  return inTransaction(async (client) => {
    const inserted = await insertVerification(client, { id, email, purpose, idempotencyKey, code, entityId });
    if (!inserted.rowCount) {
      const existing = await client.query("SELECT * FROM crm_email_verifications WHERE tenant_id=$1 AND idempotency_key=$2", [cfg.CRM_TENANT_ID, idempotencyKey]);
      const row = existing.rows[0];
      if (!row || row.email !== email || row.purpose !== purpose) throw Object.assign(new Error("Idempotency-Key was already used for a different request"), { status: 409 });
      return { ...response(row), duplicate: true };
    }
    let verification = inserted.rows[0];
    if (entityId) {
      const contactEmail = await upsertContactEmail(client, {
        tenantId: cfg.CRM_TENANT_ID,
        entityId,
        email,
        purpose,
        verificationId: id,
        primary
      });
      const linked = await client.query(
        "UPDATE crm_email_verifications SET contact_email_id=$3 WHERE tenant_id=$1 AND id=$2 RETURNING *",
        [cfg.CRM_TENANT_ID, id, contactEmail.id]
      );
      verification = linked.rows[0];
    }
    const url = `${cfg.EMAIL_CONFIRMATION_PUBLIC_URL}?code=${encodeURIComponent(code)}`;
    await queueConfirmationEmail(email, url, id, channel);
    return { ...response(verification), duplicate: false };
  });
}

export async function queueHistoryEmailVerification(client: PoolClient, email: string, providerId: string, channel?: ReleaseChannel): Promise<void> {
  const cfg = config();
  if (!cfg.EXTERNAL_SIGNUP_EMAIL_VERIFICATION_ENABLED) return;

  const selected = await client.query<{ id: string; entity_id: string }>(
    `SELECT address.id, address.entity_id
     FROM crm_contact_emails address
     JOIN crm_entities contact
       ON contact.tenant_id=address.tenant_id AND contact.id=address.entity_id
     WHERE address.tenant_id=$1 AND address.normalized_email=$2
       AND address.purpose=$3 AND address.status='pending' AND address.current_verification_id IS NULL
       AND contact.entity_type='contacts' AND contact.deleted_at IS NULL AND contact.provider_id=$4`,
    [cfg.CRM_TENANT_ID, email, historyVerificationPurpose, providerId]
  );
  if (selected.rowCount !== 1) return;
  const { id: addressId, entity_id: entityId } = selected.rows[0]!;

  // Use the same address lock as explicit signup, then check again before
  // issuing a link so a concurrent signup can keep its own pending or verified state.
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [cfg.CRM_TENANT_ID, entityId]);
  const id = randomUUID();
  const code = randomBytes(32).toString("base64url");
  const linked = await client.query(
    `UPDATE crm_contact_emails SET current_verification_id=$3, updated_at=now()
     WHERE tenant_id=$1 AND id=$2 AND purpose=$4 AND status='pending' AND current_verification_id IS NULL`,
    [cfg.CRM_TENANT_ID, addressId, id, historyVerificationPurpose]
  );
  if (!linked.rowCount) return;

  const inserted = await insertVerification(client, {
    id, email, purpose: historyVerificationPurpose, idempotencyKey: `email-history:${addressId}`,
    code, entityId, contactEmailId: addressId
  });
  const verification = inserted.rows[0];
  if (!verification) throw new Error("History verification did not receive a new link");
  await client.query(
    "INSERT INTO crm_outbox (id,aggregate_id,topic,message_key,payload) VALUES ($1,$2,$3,$4,$5)",
    [randomUUID(), id, cfg.KAFKA_EMAIL_VALIDATION_EVENT_TOPIC, id, {
      schemaVersion: 1, type: historyVerificationRequested, validationId: id,
      email, confirmationCode: code, expiresAt: verification.expires_at.toISOString(),
      expiresHours: cfg.EMAIL_VERIFICATION_TTL_HOURS,
      ...(channel ? { releaseChannel: channel } : {})
    }]
  );
}

export async function getEmailVerification(id: string) {
  await expireDueEmailVerifications(id);
  const found = await pool.query("SELECT * FROM crm_email_verifications WHERE tenant_id=$1 AND id=$2", [config().CRM_TENANT_ID, id]);
  return found.rows[0] ? response(found.rows[0]) : null;
}

export async function expireDueEmailVerifications(verificationId?: string): Promise<number> {
  return inTransaction(async (client) => {
    const expired = await client.query(
      `UPDATE crm_email_verifications
       SET status='expired',updated_at=now()
       WHERE tenant_id=$1 AND status='pending' AND expires_at <= now()
         AND ($2::uuid IS NULL OR id=$2::uuid)
       RETURNING id,email,entity_id,contact_email_id,updated_at,purpose`,
      [config().CRM_TENANT_ID, verificationId ?? null]
    );
    for (const row of expired.rows) {
      if (row.contact_email_id) {
        await client.query(
          `UPDATE crm_contact_emails SET status='expired',updated_at=$4
           WHERE tenant_id=$1 AND id=$2 AND current_verification_id=$3 AND status='pending'`,
          [config().CRM_TENANT_ID, row.contact_email_id, row.id, row.updated_at]
        );
      }
      if (row.purpose === historyVerificationPurpose) {
        await client.query(
          "UPDATE crm_outbox SET payload=payload-'confirmationCode' WHERE aggregate_id=$1 AND payload ? 'confirmationCode'",
          [row.id]
        );
      }
      await client.query(
        "INSERT INTO crm_outbox (id,aggregate_id,topic,message_key,payload) VALUES ($1,$2,$3,$4,$5)",
        [randomUUID(), row.id, config().KAFKA_EMAIL_VALIDATION_EVENT_TOPIC, row.id, {
          schemaVersion: 1,
          type: "crm.email-validation.expired",
          validationId: row.id,
          entityId: row.entity_id,
          email: row.email,
          outcome: "EXPIRED",
          occurredAt: new Date(row.updated_at).toISOString()
        }]
      );
    }
    return expired.rowCount ?? 0;
  });
}
