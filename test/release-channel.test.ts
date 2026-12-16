import assert from "node:assert/strict";
import test from "node:test";
import { entityPropertiesWithOrigin, normalizeReleaseChannel } from "../src/release-channel.js";

test("canonicalizes known release channels and leaves unknown origins unset", () => {
  assert.equal(normalizeReleaseChannel("prod"), "production");
  assert.equal(normalizeReleaseChannel(" Preview "), "preview");
  assert.equal(normalizeReleaseChannel("development"), "preview");
  assert.equal(normalizeReleaseChannel(""), undefined);
  assert.equal(normalizeReleaseChannel("internal"), undefined);
});

test("keeps the first record origin and strips environment changes from editable properties", () => {
  assert.deepEqual(entityPropertiesWithOrigin(undefined, { cReleaseChannel: "production" }, "preview"), { release_channel: "preview" });
  assert.deepEqual(entityPropertiesWithOrigin({ release_channel: "preview" }, { release_channel: "production", name: "edited" }, "production"),
    { name: "edited", release_channel: "preview" });
  assert.deepEqual(entityPropertiesWithOrigin({ name: "legacy" }, undefined, "production"), { name: "legacy" });
});
