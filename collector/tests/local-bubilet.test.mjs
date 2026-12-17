import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_GCP_PROJECT,
  DEFAULT_STAGING_URL,
  DEFAULT_SYNC_TOKEN_SECRET,
  parseLocalBubiletArgs,
} from "../collect-local-bubilet.mjs";

void test("parseLocalBubiletArgs uses safe staging defaults and accepts overrides", () => {
  const defaults = parseLocalBubiletArgs([], {});
  assert.equal(defaults.origin, DEFAULT_STAGING_URL);
  assert.equal(defaults.project, DEFAULT_GCP_PROJECT);
  assert.equal(defaults.syncSecret, DEFAULT_SYNC_TOKEN_SECRET);
  assert.equal(defaults.maxDetails, "2000");
  assert.equal(defaults.importOnly, false);
  assert.equal(defaults.noPublish, false);

  const custom = parseLocalBubiletArgs(
    ["--url", "https://example-abc.a.run.app", "--max-details", "500", "--import-only"],
    { GCLOUD_ACCOUNT: "user@example.com" },
  );
  assert.equal(custom.origin, "https://example-abc.a.run.app");
  assert.equal(custom.account, "user@example.com");
  assert.equal(custom.maxDetails, "500");
  assert.equal(custom.importOnly, true);
});

void test("parseLocalBubiletArgs rejects non-HTTPS origins, paths, and invalid bounds", () => {
  assert.throws(() => parseLocalBubiletArgs(["--url", "http://example.run.app"], {}), /exact HTTPS origin/);
  assert.throws(
    () => parseLocalBubiletArgs(["--url", "https://example.run.app/api"], {}),
    /exact HTTPS origin/,
  );
  assert.throws(() => parseLocalBubiletArgs(["--max-details", "0"], {}), /Invalid --max-details/);
  assert.throws(() => parseLocalBubiletArgs(["--max-minutes", "200"], {}), /Invalid --max-minutes/);
});
