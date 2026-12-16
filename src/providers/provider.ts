import type { EmailHistoryEvent } from "../email-history.js";
import type { CrmEntity, EntityType, ProviderWriteResult } from "../types.js";
import type { CustomFieldDefinition, CustomObjectDefinition, CustomObjectDefinitionInput } from "../custom-objects.js";
import type { ContactEmailState } from "../contact-emails.js";

export interface ListOptions { cursor?: string; limit: number; }

export interface CrmProvider {
  findEmailContacts?(email: string): Promise<string[]>;
  archiveEmail?(event: EmailHistoryEvent, sender: string, resolveContact: () => Promise<string | null>): Promise<string | null>;
  readonly name: string;
  create(type: EntityType, entity: CrmEntity): Promise<ProviderWriteResult>;
  update(type: EntityType, providerId: string, entity: CrmEntity): Promise<ProviderWriteResult>;
  delete(type: EntityType, providerId: string): Promise<void>;
  get(type: EntityType, providerId: string): Promise<ProviderWriteResult | null>;
  list(type: EntityType, options: ListOptions): Promise<{ items: ProviderWriteResult[]; nextCursor?: string }>;
  syncContactEmail?(contactProviderId: string, email: ContactEmailState): Promise<ProviderWriteResult>;
  defineCustomObject?(definition: CustomObjectDefinitionInput): Promise<{ objectType: string; raw: Record<string, unknown> }>;
  addCustomObjectFields?(definition: CustomObjectDefinition, fields: CustomFieldDefinition[]): Promise<void>;
  defineContactPropertyProjection?(definition: CustomObjectDefinitionInput): Promise<Record<string, unknown>>;
  addContactPropertyProjectionFields?(definition: CustomObjectDefinition, fields: CustomFieldDefinition[]): Promise<void>;
  writeContactPropertyProjection?(definition: CustomObjectDefinition, contactProviderId: string, properties: Record<string, unknown>): Promise<ProviderWriteResult>;
  clearContactPropertyProjection?(definition: CustomObjectDefinition, contactProviderId: string): Promise<void>;
  createCustomRecord?(definition: CustomObjectDefinition, recordId: string, contactId: string, contactProviderId: string, properties: Record<string, unknown>): Promise<ProviderWriteResult>;
  updateCustomRecord?(definition: CustomObjectDefinition, providerId: string, properties: Record<string, unknown>): Promise<ProviderWriteResult>;
  deleteCustomRecord?(definition: CustomObjectDefinition, providerId: string): Promise<void>;
}

export class ProviderError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly status?: number) { super(message); }
}
