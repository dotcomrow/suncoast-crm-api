import assert from "node:assert/strict";
import test from "node:test";
import { EspoCrmProvider } from "../src/providers/espocrm.js";
import type { CrmEntity } from "../src/types.js";

const entity: CrmEntity = {
  id: "local-1", type: "contacts", provider: "espocrm", providerId: null,
  properties: { firstname: "Pat", lastname: "Lee", email: "pat@example.com" }, associations: {}, version: 1,
  createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString()
};

test("EspoCRM adapter searches by the replay key before creating a contact", async (t) => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url: String(url), init });
    if (!init?.method) return new Response(JSON.stringify({ list: [], total: 0 }), { status: 200 });
    return new Response(JSON.stringify({ id: "espo-1", firstName: "Pat", lastName: "Lee" }), { status: 201 });
  });
  const result = await new EspoCrmProvider("key", "https://crm.example.test", "cSuncoastCrmId").create("contacts", entity);
  const search = new URL(requests[0].url);
  assert.equal(search.pathname, "/api/v1/Contact");
  assert.equal(search.searchParams.has("where"), false);
  assert.equal(search.searchParams.get("where[0][type]"), "equals");
  assert.equal(search.searchParams.get("where[0][attribute]"), "cSuncoastCrmId");
  assert.equal(search.searchParams.get("where[0][value]"), "local-1");
  assert.equal(requests[1].init?.method, "POST");
  assert.deepEqual(JSON.parse(String(requests[1].init?.body)), { firstName: "Pat", lastName: "Lee", emailAddress: "pat@example.com", cSuncoastCrmId: "local-1" });
  assert.equal((requests[1].init?.headers as Record<string, string>)["X-Api-Key"], "key");
  assert.equal(result.providerId, "espo-1");
});

test("EspoCRM adapter updates the existing record on a replay", async (t) => {
  const methods: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    methods.push(init?.method ?? "GET");
    if (!init?.method) return new Response(JSON.stringify({ list: [{ id: "espo-existing" }], total: 1 }), { status: 200 });
    return new Response(JSON.stringify({ id: "espo-existing", firstName: "Pat" }), { status: 200 });
  });
  const result = await new EspoCrmProvider("key", "https://crm.example.test/", "cSuncoastCrmId").create("contacts", entity);
  assert.deepEqual(methods, ["GET", "PUT"]);
  assert.equal(result.providerId, "espo-existing");
});

test("EspoCRM assigns new Tasks to the integration user when no assignee was supplied", async (t) => {
  const requests: Array<{ path: string; init?: RequestInit }> = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(String(url)).pathname;
    requests.push({ path, init });
    if (path.endsWith("/App/user")) return Response.json({ user: { id: "crm-api-user" } });
    if (!init?.method) return Response.json({ list: [] });
    return Response.json({ id: "native-task" }, { status: 201 });
  });

  const result = await new EspoCrmProvider("key", "https://crm.example.test", "cSuncoastCrmId").create("activities", {
    ...entity, type: "activities", properties: { subject: "Participation feedback", release_channel: "preview" }
  });

  assert.equal(result.providerId, "native-task");
  assert.deepEqual(requests.map(({ path }) => path), ["/api/v1/Task", "/api/v1/App/user", "/api/v1/Task"]);
  assert.deepEqual(JSON.parse(String(requests[2].init?.body)), {
    name: "Participation feedback", cReleaseChannel: "preview", assignedUserId: "crm-api-user", cSuncoastCrmId: entity.id
  });
});

test("EspoCRM keeps explicit Task assignees and does not assign unowned replays", async (t) => {
  const responses = [Response.json({ list: [] }), Response.json({ id: "new-task" }),
    Response.json({ list: [{ id: "existing-task" }] }), Response.json({ id: "existing-task" })];
  const writes: Array<{ method: string; body: Record<string, unknown> }> = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.doesNotMatch(String(url), /App\/user/);
    if (init?.method && init.body) writes.push({ method: init.method, body: JSON.parse(String(init.body)) });
    return responses.shift()!;
  });

  const provider = new EspoCrmProvider("key", "https://crm.example.test", "cSuncoastCrmId");
  const task: CrmEntity = { ...entity, type: "activities", properties: { subject: "Assigned task" } };
  await provider.create("activities", { ...task, properties: { ...task.properties, assignedUserId: "operator" } });
  await provider.create("activities", task);

  assert.equal(writes[0].method, "POST");
  assert.equal(writes[0].body.assignedUserId, "operator");
  assert.equal(writes[1].method, "PUT");
  assert.equal(writes[1].body.assignedUserId, undefined);
});

test("EspoCRM adapter maps provider-neutral email confirmation fields", async (t) => {
  let body: Record<string, unknown> = {};
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    body = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ id: "espo-1", ...body }), { status: 200 });
  });
  await new EspoCrmProvider("key", "https://crm.example.test", "cSuncoastCrmId").update("contacts", "espo-1", {
    ...entity,
    providerId: "espo-1",
    properties: { ...entity.properties, email_verified: true, email_verified_at: "2026-10-18T15:31:26.758Z" }
  });
  assert.equal(body.cEmailVerified, true);
  assert.equal(body.cEmailVerifiedAt, "2026-10-18 15:31:26");
  assert.equal(body.email_verified, undefined);
});

test("EspoCRM adapter preserves multiple native emails and projects per-address verification", async (t) => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url: String(url), init });
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/Contact/contact-1") && !init?.method) {
      return new Response(JSON.stringify({
        id: "contact-1",
        emailAddressData: [{ emailAddress: "primary@example.com", primary: true, optOut: false, invalid: false }]
      }), { status: 200 });
    }
    if (path.endsWith("/Contact/contact-1")) return new Response(JSON.stringify({ id: "contact-1" }), { status: 200 });
    if (path.endsWith("/CContactEmail") && !init?.method) return new Response(JSON.stringify({ list: [], total: 0 }), { status: 200 });
    return new Response(JSON.stringify({ id: "email-record-1" }), { status: 201 });
  });
  const result = await new EspoCrmProvider("key", "https://crm.example.test", "cSuncoastCrmId").syncContactEmail("contact-1", {
    id: "email-1",
    tenantId: "suncoast",
    entityId: "entity-1",
    email: "secondary@example.com",
    purpose: "notifications",
    status: "verified",
    isPrimary: false,
    verifiedAt: "2026-10-26T17:30:00.000Z",
    providerId: null,
    communicationsOptOut: true,
    communicationsOptOutAt: "2026-10-26T18:00:00.000Z"
  });
  const contactUpdate = JSON.parse(String(requests[1].init?.body));
  assert.deepEqual(contactUpdate.emailAddressData, [
    { emailAddress: "primary@example.com", primary: true, optOut: false, invalid: false },
    { emailAddress: "secondary@example.com", primary: false, optOut: true, invalid: false }
  ]);
  assert.equal(contactUpdate.cEmailVerified, undefined);
  assert.equal(contactUpdate.cEmailVerifiedAt, undefined);
  const projectionSearch = new URL(requests[2].url);
  assert.equal(projectionSearch.searchParams.get("where[0][attribute]"), "suncoastEmailId");
  assert.equal(projectionSearch.searchParams.get("select"), "id,suncoastEmailId");
  const projectionCreate = JSON.parse(String(requests[3].init?.body));
  assert.equal(projectionCreate.emailAddress, "secondary@example.com");
  assert.equal(projectionCreate.verificationStatus, "Verified");
  assert.equal(projectionCreate.verifiedAt, "2026-10-26 17:30:00");
  assert.equal(projectionCreate.suncoastEmailId, "email-1");
  assert.equal(projectionCreate.contactId, "contact-1");
  assert.equal(result.providerId, "email-record-1");
});

test("EspoCRM adapter projects primary email verification onto the Contact", async (t) => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url: String(url), init });
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/Contact/contact-1") && !init?.method) {
      return new Response(JSON.stringify({ id: "contact-1", emailAddressData: [] }), { status: 200 });
    }
    if (path.endsWith("/Contact/contact-1")) return new Response(JSON.stringify({ id: "contact-1" }), { status: 200 });
    if (path.endsWith("/CContactEmail") && !init?.method) return new Response(JSON.stringify({ list: [], total: 0 }), { status: 200 });
    return new Response(JSON.stringify({ id: "email-record-1" }), { status: 201 });
  });
  await new EspoCrmProvider("key", "https://crm.example.test", "cSuncoastCrmId").syncContactEmail("contact-1", {
    id: "email-1",
    tenantId: "suncoast",
    entityId: "entity-1",
    email: "primary@example.com",
    purpose: "notifications",
    status: "verified",
    isPrimary: true,
    verifiedAt: "2026-11-07T21:51:43.471Z",
    providerId: null,
    communicationsOptOut: false,
    communicationsOptOutAt: null
  });
  const contactUpdate = JSON.parse(String(requests[1].init?.body));
  assert.equal(contactUpdate.cEmailVerified, true);
  assert.equal(contactUpdate.cEmailVerifiedAt, "2026-11-07 21:51:43");
});

test("EspoCRM adapter maps offset pagination to the stable cursor", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ list: [{ id: "1" }, { id: "2" }], total: 5 }), { status: 200 }));
  const page = await new EspoCrmProvider("key", "https://crm.example.test", "cSuncoastCrmId").list("companies", { cursor: "2", limit: 2 });
  assert.deepEqual(page.items.map((item) => item.providerId), ["1", "2"]);
  assert.equal(page.nextCursor, "4");
});

test("EspoCRM adapter classifies throttling as retryable", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("slow down", { status: 429 }));
  await assert.rejects(
    () => new EspoCrmProvider("key", "https://crm.example.test", "cSuncoastCrmId").get("contacts", "1"),
    (error: unknown) => error instanceof Error && "retryable" in error && error.retryable === true
  );
});

test("platform email results create native Email history without sending or duplicating the message", async (t) => {
  const provider = new EspoCrmProvider("key", "https://crm.example.test", "cSuncoastCrmId");
  const event = {
    schema_version: 1 as const, type: "platform.notification.email.result" as const,
    request_id: "52765346-1a3f-4c7e-a53b-564f74ac41be",
    recipient: "pat@example.com", subject: "Your Signal preview subscription has ended",
    status: "sent" as const, provider_message_id: "<id@example.com>",
    event_key: "billing.signal.preview.subscription_canceled", template_key: "signal.preview.cancellation",
    source: "platform-billing-preview", release_channel: "preview", occurred_at: "2026-12-16T18:39:54.000Z",
  };
  const writes: Array<{ method?: string; record: Record<string, unknown> }> = [];
  let status: string | undefined;
  let parentId: string | undefined;
  let releaseChannel: string | undefined;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const request = new URL(String(url));
    if (request.pathname.endsWith("/Contact")) {
      assert.equal(request.searchParams.get("where[0][value]"), event.recipient);
      return Response.json({ list: [{ id: "contact-1" }] });
    }
    if (!options?.method) {
      assert.equal(request.searchParams.get("where[0][attribute]"), "cSuncoastCrmId");
      return Response.json({ list: status ? [{ id: "email-1", status, parentId, parentType: parentId ? "Contact" : undefined, cReleaseChannel: releaseChannel }] : [] });
    }
    assert.equal(request.pathname, "/api/v1/PlatformEmailHistory");
    const record = JSON.parse(String(options.body));
    if (status !== "Sent") status = record.status;
    parentId ??= record.parentId;
    releaseChannel ??= record.cReleaseChannel;
    writes.push({ method: options.method, record });
    return Response.json({ id: "email-1", status });
  });

  await provider.archiveEmail({ ...event, release_channel: "", status: "failed", provider_message_id: "" }, "sender@example.com", async () => null);
  await provider.archiveEmail(event, "sender@example.com", async () => null);
  const [contactId] = await provider.findEmailContacts(event.recipient);
  assert.equal(contactId, "contact-1");
  await provider.archiveEmail({ ...event, status: "failed" }, "sender@example.com", async () => contactId!);
  await provider.archiveEmail(event, "sender@example.com", async () => contactId!);
  assert.equal(await provider.archiveEmail(event, "sender@example.com", async () => assert.fail("An existing contact link must be kept")), "contact-1");

  assert.deepEqual(writes.map(({ method, record }) => [method, record.status]), [
    ["POST", "Failed"], ["POST", "Sent"], ["POST", "Failed"],
  ]);
  assert.equal(status, "Sent");
  assert.equal(parentId, "contact-1");
  assert.equal(writes[0]!.record.cReleaseChannel, undefined);
  assert.equal(writes[1]!.record.cReleaseChannel, "preview");
  assert.equal(writes[2]!.record.cReleaseChannel, undefined);
  assert.equal(releaseChannel, "preview");
  assert.equal(writes[2]!.record.cSuncoastCrmId, writes[1]!.record.cSuncoastCrmId);
  assert.equal(writes[2]!.record.parentId, "contact-1");
  const sent = writes[1]!.record;
  assert.equal(sent.name, event.subject);
  assert.equal(sent.from, "sender@example.com");
  assert.equal(sent.to, event.recipient);
  assert.equal(sent.parentId, undefined);
  assert.equal(writes[2]!.record.parentType, "Contact");
  assert.equal(sent.dateSent, "2026-12-16 18:39:54");
  assert.match(String(sent.body), /Environment: preview/);
  assert.match(String(sent.body), /Provider message ID: <id@example.com>/);
  assert.equal(sent.cSuncoastCrmId, writes[0]!.record.cSuncoastCrmId);
});
