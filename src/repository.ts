import { randomUUID } from "node:crypto";
import { normalizeReleaseChannel, type ReleaseChannel } from "./release-channel.js";
import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import { config } from "./config.js";
import { inTransaction, pool } from "./db.js";
import type { CommandAction, CrmCommand, EntityType } from "./types.js";
import { cacheGet, cacheSet, entityCacheKey } from "./cache.js";

export interface QueueInput {
  tenantId: string; provider: string; action: CommandAction; entityType?: string; entityId?: string;
  payload: Record<string, unknown>; idempotencyKey: string; correlationId: string;
  retryFailed?: boolean;
}

interface OperationIdentity { id: string; status: string; entity_id: string | null; action: CommandAction; entity_type: string | null; request: Record<string, unknown> }

interface PendingOperation {
  id: string;
  tenant_id: string;
  provider: string;
  action: CommandAction;
  entity_type: string | null;
  entity_id: string | null;
  request: Record<string, unknown>;
  correlation_id: string;
}

export async function queueOperation(input: QueueInput): Promise<{ id: string; status: string; entityId?: string; duplicate: boolean }> {
  return inTransaction(async (client) => {
    const operationId = randomUUID();
    const commandId = randomUUID();
    const inserted = await client.query<OperationIdentity>(
      `INSERT INTO crm_operations (id, tenant_id, provider, action, entity_type, entity_id, status, idempotency_key, correlation_id, request)
       VALUES ($1,$2,$3,$4,$5,$6,'queued',$7,$8,$9)
       ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
       RETURNING id,status,entity_id,action,entity_type,request`,
      [operationId, input.tenantId, input.provider, input.action, input.entityType ?? null, input.entityId ?? null, input.idempotencyKey, input.correlationId, input.payload]
    );
    if (!inserted.rowCount) {
      const existing = await client.query<OperationIdentity>(
        "SELECT id,status,entity_id,action,entity_type,request FROM crm_operations WHERE tenant_id=$1 AND idempotency_key=$2 FOR UPDATE",
        [input.tenantId, input.idempotencyKey]
      );
      const row = existing.rows[0];
      if (!row) throw new Error("Idempotency conflict could not be resolved");
      const sameTarget = input.action === "create" || row.entity_id === (input.entityId ?? null);
      const originCompatible = row.request.release_channel === undefined || row.request.release_channel === input.payload.release_channel;
      if (input.retryFailed && row.status === "failed" && row.action === input.action && row.entity_type === (input.entityType ?? null) && sameTarget && originCompatible) {
        const entityId = row.entity_id ?? input.entityId;
        const command: CrmCommand = {
          schemaVersion: 1, id: commandId, operationId: row.id, tenantId: input.tenantId, provider: input.provider,
          action: input.action, entityType: input.entityType, entityId, payload: input.payload,
          correlationId: input.correlationId, requestedAt: new Date().toISOString()
        };
        await client.query(
          `UPDATE crm_operations
           SET status='queued',request=$2,correlation_id=$3,attempts=0,started_at=NULL,finished_at=NULL,error=NULL,result=NULL
           WHERE id=$1`,
          [row.id, input.payload, input.correlationId]
        );
        await client.query(
          "INSERT INTO crm_outbox (id, aggregate_id, topic, message_key, payload) VALUES ($1,$2,$3,$4,$5)",
          [commandId, row.id, config().KAFKA_COMMAND_TOPIC, input.tenantId, command]
        );
        return { id: row.id, status: "queued", entityId, duplicate: true };
      }
      const { release_channel, ...unscopedPayload } = input.payload;
      const legacyReplay = input.action === "create" && release_channel !== undefined
        && row.request.release_channel === undefined && isDeepStrictEqual(row.request, unscopedPayload);
      if (row.action !== input.action || row.entity_type !== (input.entityType ?? null) || !sameTarget ||
          (!legacyReplay && !isDeepStrictEqual(row.request, input.payload))) {
        throw Object.assign(new Error("Idempotency-Key was already used for a different request"), { status: 409 });
      }
      return { id: row.id, status: row.status, entityId: row.entity_id ?? undefined, duplicate: true };
    }
    const command: CrmCommand = { schemaVersion: 1, id: commandId, operationId, tenantId: input.tenantId, provider: input.provider,
      action: input.action, entityType: input.entityType, entityId: input.entityId, payload: input.payload,
      correlationId: input.correlationId, requestedAt: new Date().toISOString() };
    await client.query("INSERT INTO crm_outbox (id, aggregate_id, topic, message_key, payload) VALUES ($1,$2,$3,$4,$5)",
      [commandId, operationId, config().KAFKA_COMMAND_TOPIC, input.tenantId, command]);
    return { id: operationId, status: "queued", entityId: input.entityId, duplicate: false };
  });
}

export async function requeuePendingOperations(replayAgeSeconds = 300): Promise<number> {
  return inTransaction(async (client) => {
    const pending = await client.query<PendingOperation>(
      `SELECT operation.id,operation.tenant_id,operation.provider,operation.action,
              operation.entity_type,operation.entity_id,operation.request,operation.correlation_id
       FROM crm_operations operation
       WHERE operation.status IN ('queued','retrying')
         AND NOT EXISTS (
           SELECT 1 FROM crm_outbox pending_outbox
           WHERE pending_outbox.aggregate_id=operation.id
             AND pending_outbox.published_at IS NULL
         )
         AND NOT EXISTS (
           SELECT 1 FROM crm_outbox recent_outbox
           WHERE recent_outbox.aggregate_id=operation.id
             AND recent_outbox.created_at > now() - make_interval(secs => $1)
         )
       ORDER BY operation.created_at
       FOR UPDATE OF operation SKIP LOCKED`,
      [replayAgeSeconds]
    );
    for (const operation of pending.rows) {
      const commandId = randomUUID();
      const command: CrmCommand = {
        schemaVersion: 1,
        id: commandId,
        operationId: operation.id,
        tenantId: operation.tenant_id,
        provider: operation.provider,
        action: operation.action,
        entityType: operation.entity_type ?? undefined,
        entityId: operation.entity_id ?? undefined,
        payload: operation.request,
        correlationId: operation.correlation_id,
        requestedAt: new Date().toISOString()
      };
      await client.query(
        "INSERT INTO crm_outbox (id,aggregate_id,topic,message_key,payload) VALUES ($1,$2,$3,$4,$5)",
        [commandId, operation.id, config().KAFKA_COMMAND_TOPIC, operation.tenant_id, command]
      );
    }
    return pending.rowCount ?? 0;
  });
}

export async function requeueMissingProviderContact(tenantId: string, entityId: string): Promise<{ requeued: boolean; operationId?: string }> {
  return inTransaction(async (client) => {
    const selected = await client.query<PendingOperation & { status: string }>(
      `SELECT id,tenant_id,provider,action,entity_type,entity_id,request,correlation_id,status
       FROM crm_operations
       WHERE tenant_id=$1 AND entity_id=$2 AND action='create' AND entity_type='contacts'
       ORDER BY created_at
       LIMIT 1
       FOR UPDATE`,
      [tenantId, entityId]
    );
    const operation = selected.rows[0];
    if (!operation || operation.status !== "succeeded") return { requeued: false };

    const commandId = randomUUID();
    const command: CrmCommand = {
      schemaVersion: 1,
      id: commandId,
      operationId: operation.id,
      tenantId: operation.tenant_id,
      provider: operation.provider,
      action: operation.action,
      entityType: operation.entity_type ?? undefined,
      entityId: operation.entity_id ?? undefined,
      payload: operation.request,
      correlationId: `missing-provider-contact:${operation.correlation_id}`,
      requestedAt: new Date().toISOString()
    };
    await client.query(
      `UPDATE crm_operations
       SET status='queued',attempts=0,started_at=NULL,finished_at=NULL,error=NULL,result=NULL,
           correlation_id=$2
       WHERE id=$1`,
      [operation.id, command.correlationId]
    );
    await client.query(
      `UPDATE crm_contact_emails
       SET provider_id=NULL,projected_at=NULL,updated_at=now()
       WHERE tenant_id=$1 AND entity_id=$2`,
      [tenantId, entityId]
    );
    await client.query(
      "INSERT INTO crm_outbox (id,aggregate_id,topic,message_key,payload) VALUES ($1,$2,$3,$4,$5)",
      [commandId, operation.id, config().KAFKA_COMMAND_TOPIC, operation.tenant_id, command]
    );
    return { requeued: true, operationId: operation.id };
  });
}

function entityResponse(row: Record<string, unknown>) {
  return {
    id: row.id, type: row.entity_type, provider: row.provider, provider_id: row.provider_id,
    properties: row.properties, associations: row.associations, version: Number(row.version),
    release_channel: normalizeReleaseChannel((row.properties as Record<string, unknown> | undefined)?.release_channel) ?? null,
    created_at: row.created_at, updated_at: row.updated_at
  };
}

function operationResponse(row: Record<string, unknown>) {
  return {
    id: row.id, provider: row.provider, action: row.action, entity_type: row.entity_type, entity_id: row.entity_id,
    status: row.status, result: row.result, error: row.error, attempts: row.attempts,
    correlation_id: row.correlation_id, created_at: row.created_at, started_at: row.started_at, finished_at: row.finished_at
  };
}

export async function getOperation(tenantId: string, id: string) {
  const result = await pool.query("SELECT * FROM crm_operations WHERE tenant_id=$1 AND id=$2", [tenantId, id]);
  return result.rows[0] ? operationResponse(result.rows[0]) : null;
}
export async function getEntity(tenantId: string, type: EntityType, id: string) {
  const key = entityCacheKey(tenantId, type, id);
  const cached = await cacheGet<ReturnType<typeof entityResponse>>(key);
  if (cached) return cached;
  const result = await pool.query("SELECT * FROM crm_entities WHERE tenant_id=$1 AND entity_type=$2 AND id=$3 AND deleted_at IS NULL", [tenantId, type, id]);
  const value = result.rows[0] ? entityResponse(result.rows[0]) : null;
  if (value) await cacheSet(key, value);
  return value;
}
export async function listEntities(tenantId: string, type: EntityType, limit: number, cursor?: string, channel?: ReleaseChannel) {
  const params: unknown[] = [tenantId, type, limit + 1];
  const cursorClause = cursor ? `AND id > $${params.push(cursor)}` : "";
  const channelClause = channel ? `AND properties->>'release_channel' = $${params.push(channel)}` : "";
  const result = await pool.query(
    `SELECT * FROM crm_entities WHERE tenant_id=$1 AND entity_type=$2 AND deleted_at IS NULL
     ${cursorClause} ${channelClause} ORDER BY id LIMIT $3`, params
  );
  const hasMore = result.rows.length > limit;
  const rows = result.rows.slice(0, limit);
  const items = rows.map(entityResponse);
  return { items, nextCursor: hasMore ? rows.at(-1)?.id as string : undefined };
}
export async function claimOutbox(client: pg.PoolClient, limit = 100) {
  const result = await client.query(
    `SELECT id, topic, message_key, payload FROM crm_outbox WHERE published_at IS NULL AND available_at <= now()
     ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT $1`, [limit]);
  return result.rows as Array<{ id: string; topic: string; message_key: string; payload: Record<string, unknown> }>;
}
