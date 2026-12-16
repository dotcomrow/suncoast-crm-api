import type { CrmEntity, EntityType, ProviderWriteResult } from "../types.js";
import type { CrmProvider, ListOptions } from "./provider.js";
import { ProviderError } from "./provider.js";
import type { ContactEmailState } from "../contact-emails.js";
import { emailHistoryId, type EmailHistoryEvent } from "../email-history.js";
import { normalizeReleaseChannel } from "../release-channel.js";

interface EspoRecord { id: string; [key: string]: unknown; }
interface EspoEmailAddress { emailAddress: string; primary?: boolean; optOut?: boolean; invalid?: boolean; }

const entityNames: Record<EntityType, string> = {
  contacts: "Contact",
  companies: "Account",
  deals: "Opportunity",
  activities: "Task"
};

const propertyAliases: Partial<Record<EntityType, Record<string, string>>> = {
  contacts: {
    firstname: "firstName",
    lastname: "lastName",
    email: "emailAddress",
    email_verified: "cEmailVerified",
    email_verified_at: "cEmailVerifiedAt"
  },
  companies: { domain: "website" },
  deals: { dealname: "name", dealstage: "stage", closedate: "closeDate" },
  activities: { subject: "name", hs_note_body: "description" }
};

export class EspoCrmProvider implements CrmProvider {
  readonly name = "espocrm";

  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string,
    private readonly idempotencyField: string
  ) {}

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(`${this.baseUrl.replace(/\/$/, "")}/api/v1/${path}`, {
      ...init,
      headers: { "X-Api-Key": this.apiKey, "content-type": "application/json", ...init.headers }
    });
    if (response.status === 404) throw new ProviderError("EspoCRM record not found", false, 404);
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 1000);
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      throw new ProviderError(`EspoCRM ${response.status}: ${detail}`, retryable, response.status);
    }
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  private ensureSupported(entity: CrmEntity): void {
    if (Object.keys(entity.associations).length) {
      throw new ProviderError("EspoCRM associations require an explicit stable-link mapping and are not supported by the v1 adapter", false, 400);
    }
  }

  private properties(type: EntityType, properties: Record<string, unknown>): Record<string, unknown> {
    const aliases = propertyAliases[type] ?? {};
    const mapped = Object.fromEntries(Object.entries(properties).map(([name, value]) => {
      if (type === "contacts" && name === "email_verified_at" && typeof value === "string") {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) throw new ProviderError("Invalid email verification timestamp", false, 400);
        return [aliases[name] ?? name, date.toISOString().slice(0, 19).replace("T", " ")];
      }
      return [name === "release_channel" ? "cReleaseChannel" : aliases[name] ?? name, value];
    }));
    if (type === "activities" && !mapped.name) mapped.name = "CRM activity";
    return mapped;
  }

  private result(record: EspoRecord): ProviderWriteResult {
    const { id, ...properties } = record;
    return { providerId: id, properties, raw: record };
  }

  private async findByIdempotencyKey(type: EntityType, value: string): Promise<EspoRecord | null> {
    const query = new URLSearchParams({
      maxSize: "1",
      "where[0][type]": "equals",
      "where[0][attribute]": this.idempotencyField,
      "where[0][value]": value,
      select: `id,${this.idempotencyField}`
    });
    const page = await this.request<{ list?: EspoRecord[] }>(`${entityNames[type]}?${query}`);
    return page.list?.[0] ?? null;
  }

  private async findByField(entityType: string, field: string, value: string, select: string): Promise<EspoRecord | null> {
    const query = new URLSearchParams({
      maxSize: "1",
      "where[0][type]": "equals",
      "where[0][attribute]": field,
      "where[0][value]": value,
      select
    });
    const page = await this.request<{ list?: EspoRecord[] }>(`${entityType}?${query}`, {
      signal: AbortSignal.timeout(8000),
    });
    return page.list?.[0] ?? null;
  }

  async syncContactEmail(contactProviderId: string, email: ContactEmailState): Promise<ProviderWriteResult> {
    const contact = await this.request<EspoRecord>(`Contact/${encodeURIComponent(contactProviderId)}`);
    const current = Array.isArray(contact.emailAddressData)
      ? contact.emailAddressData.filter((item): item is EspoEmailAddress => Boolean(item) && typeof item === "object" && typeof (item as EspoEmailAddress).emailAddress === "string")
      : [];
    const normalized = email.email.trim().toLowerCase();
    const existing = current.find((item) => item.emailAddress.trim().toLowerCase() === normalized);
    const emailAddressData = current
      .filter((item) => item.emailAddress.trim().toLowerCase() !== normalized)
      .map((item) => ({ ...item, primary: email.isPrimary ? false : item.primary === true }));
    emailAddressData.push({
      emailAddress: email.email,
      primary: email.isPrimary,
      optOut: email.communicationsOptOut,
      invalid: existing?.invalid === true
    });
    if (!emailAddressData.some((item) => item.primary)) emailAddressData[0]!.primary = true;
    const verifiedAt = email.verifiedAt
      ? new Date(email.verifiedAt).toISOString().slice(0, 19).replace("T", " ")
      : null;
    const contactProjection: Record<string, unknown> = { emailAddressData };
    if (email.isPrimary) {
      contactProjection.cEmailVerified = email.status === "verified";
      contactProjection.cEmailVerifiedAt = email.status === "verified" ? verifiedAt : null;
    }
    await this.request<EspoRecord>(`Contact/${encodeURIComponent(contactProviderId)}`, {
      method: "PUT",
      body: JSON.stringify(contactProjection)
    });

    const existingProjection = await this.findByField("CContactEmail", "suncoastEmailId", email.id, "id,suncoastEmailId");
    const projection = {
      name: email.email,
      emailAddress: email.email,
      verificationStatus: email.status[0]!.toUpperCase() + email.status.slice(1),
      verifiedAt,
      isPrimary: email.isPrimary,
      purpose: email.purpose,
      suncoastEmailId: email.id,
      contactId: contactProviderId
    };
    const record = existingProjection
      ? await this.request<EspoRecord>(`CContactEmail/${encodeURIComponent(existingProjection.id)}`, { method: "PUT", body: JSON.stringify(projection) })
      : await this.request<EspoRecord>("CContactEmail", { method: "POST", body: JSON.stringify(projection) });
    return this.result(record);
  }

  async findEmailContacts(email: string): Promise<string[]> {
    const match = new URLSearchParams({
      maxSize: "2",
      "where[0][type]": "equals",
      "where[0][attribute]": "emailAddress",
      "where[0][value]": email,
      select: "id",
    });
    const contacts = await this.request<{ list?: EspoRecord[] }>(`Contact?${match}`, {
      signal: AbortSignal.timeout(8000),
    });
    return (contacts.list ?? []).map(({ id }) => id);
  }

  async archiveEmail(event: EmailHistoryEvent, sender: string, resolveContact: () => Promise<string | null>): Promise<string | null> {
    const key = emailHistoryId(event);
    const existing = await this.findByField("Email", this.idempotencyField, key, "id,status,parentId,parentType,cReleaseChannel");
    const status = event.status === "sent" ? "Sent" : "Failed";
    const channel = normalizeReleaseChannel(event.release_channel);
    const markChannel = channel && !existing?.cReleaseChannel ? { cReleaseChannel: channel } : {};
    const contactId = existing?.parentId ? null : await resolveContact();
    const parent = contactId ? { parentType: "Contact", parentId: contactId } : {};
    const linkedContact = existing?.parentType === "Contact" && typeof existing.parentId === "string"
      ? existing.parentId
      : contactId;
    if ((existing?.status === status || existing?.status === "Sent") && !parent.parentId && !markChannel.cReleaseChannel) return linkedContact;

    const record = {
      [this.idempotencyField]: key,
      name: event.subject.trim() || "Platform notification",
      from: sender,
      to: event.recipient,
      status,
      dateSent: new Date(event.occurred_at).toISOString().slice(0, 19).replace("T", " "),
      isHtml: false,
      body: [
        event.status === "sent" ? "Accepted by the email provider." : "Email send failed.",
        event.release_channel && `Environment: ${event.release_channel}`,
        event.event_key && `Event: ${event.event_key}`,
        event.template_key && `Template: ${event.template_key}`,
        event.source && `Source: ${event.source}`,
        `Notification request: ${event.request_id}`,
        event.provider_message_id && `Provider message ID: ${event.provider_message_id}`,
      ].filter(Boolean).join("\n"),
      ...parent,
      ...markChannel,
    };
    await this.request("PlatformEmailHistory", {
      method: "POST",
      body: JSON.stringify(record),
      signal: AbortSignal.timeout(8000),
    });
    return linkedContact;
  }

  async create(type: EntityType, entity: CrmEntity): Promise<ProviderWriteResult> {
    this.ensureSupported(entity);
    const existing = await this.findByIdempotencyKey(type, entity.id);
    if (existing) return await this.update(type, existing.id, entity);

    const properties = this.properties(type, entity.properties);
    if (type === "activities" && properties.assignedUserId == null) {
      // EspoCRM requires an assignee on Tasks created by the integration.
      const account = await this.request<{ id?: string; user?: { id?: string } }>("App/user", {
        signal: AbortSignal.timeout(8000)
      });
      const assigneeId = account.user?.id ?? account.id;
      if (typeof assigneeId !== "string" || !assigneeId) {
        throw new ProviderError("EspoCRM integration user ID is unavailable for Task assignment", true, 502);
      }
      properties.assignedUserId = assigneeId;
    }

    const record = await this.request<EspoRecord>(entityNames[type], {
      method: "POST",
      body: JSON.stringify({ ...properties, [this.idempotencyField]: entity.id })
    });
    return this.result(record);
  }

  async update(type: EntityType, providerId: string, entity: CrmEntity): Promise<ProviderWriteResult> {
    this.ensureSupported(entity);
    return this.result(await this.request<EspoRecord>(`${entityNames[type]}/${encodeURIComponent(providerId)}`, {
      method: "PUT", body: JSON.stringify(this.properties(type, entity.properties))
    }));
  }

  async delete(type: EntityType, providerId: string): Promise<void> {
    try {
      await this.request<unknown>(`${entityNames[type]}/${encodeURIComponent(providerId)}`, { method: "DELETE" });
    } catch (error) {
      if (!(error instanceof ProviderError && error.status === 404)) throw error;
    }
  }

  async get(type: EntityType, providerId: string): Promise<ProviderWriteResult | null> {
    try {
      return this.result(await this.request<EspoRecord>(`${entityNames[type]}/${encodeURIComponent(providerId)}`));
    } catch (error) {
      if (error instanceof ProviderError && error.status === 404) return null;
      throw error;
    }
  }

  async list(type: EntityType, options: ListOptions): Promise<{ items: ProviderWriteResult[]; nextCursor?: string }> {
    const offset = options.cursor ? Number(options.cursor) : 0;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new ProviderError("Invalid EspoCRM list cursor", false, 400);
    const query = new URLSearchParams({ maxSize: String(options.limit), offset: String(offset) });
    const page = await this.request<{ list?: EspoRecord[]; total?: number }>(`${entityNames[type]}?${query}`);
    const records = page.list ?? [];
    const nextOffset = offset + records.length;
    const hasNext = records.length === options.limit && (typeof page.total !== "number" || page.total < 0 || nextOffset < page.total);
    return { items: records.map((record) => this.result(record)), nextCursor: hasNext ? String(nextOffset) : undefined };
  }
}
