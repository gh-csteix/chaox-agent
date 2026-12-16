import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fromWrangler, legacyFile, localFile, readTarget, saveTarget } from "../target.mjs";

const id = "12345678-abcd-4234-a678-123456789abc";
const account = "a".repeat(32);
const existing = [
  'name = "private-app"', 'main = "src/index.ts"', 'account_id = "' + account + '"',
  'compatibility_date = "2026-09-01"', 'compatibility_flags = ["nodejs_compat"]',
  'workers_dev = false', 'preview_urls = false',
  'routes = [{pattern = "agent.example.org", custom_domain = true}, {pattern = "extra.example.org/*", zone_name = "example.org"}]',
  '[observability]', 'enabled = true', 'head_sampling_rate = 0.75',
  '[observability.logs]', 'enabled = true', 'invocation_logs = true',
  '[observability.traces]', 'enabled = false',
  '[vars]', 'CHAOX_ALLOW_MCP_PREFERENCES_WRITE = "false"',
  '[[d1_databases]]', 'binding = "DB"', 'database_name = "customer-db"',
  'database_id = "' + id + '"', 'migrations_dir = "../server/migrations"'
].join("\n");

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), "chaox-target-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("legacy import preserves the target, routes, logging and access controls without rewriting TOML", t => {
  const dir = directory(t);
  writeFileSync(join(dir, legacyFile), existing);
  const { target, source } = readTarget(dir, {});
  assert.equal(source, legacyFile);
  assert.deepEqual(target, {
    workerName: "private-app", accountId: account, databaseName: "customer-db", databaseId: id,
    compatibilityDate: "2026-09-01", compatibilityFlags: ["nodejs_compat"], workersDev: false, previewUrls: false,
    domains: ["agent.example.org"], routes: [{ pattern: "extra.example.org/*", zone: "example.org" }],
    vars: { CHAOX_ALLOW_MCP_PREFERENCES_WRITE: "false" },
    observability: {
      enabled: true, headSamplingRate: 0.75,
      logs: { enabled: true, invocationLogs: true }, traces: { enabled: false }
    }
  });
  saveTarget(dir, target);
  assert.equal(statSync(join(dir, localFile)).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(dir, legacyFile), "utf8"), existing);
  assert.deepEqual(readTarget(dir, {}), { source: localFile, target });
  assert.throws(() => saveTarget(dir, target), /EEXIST/);
  assert.throws(() => readTarget(dir, { CLOUDFLARE_ACCOUNT_ID: "b".repeat(32) }), /conflicts/);
  assert.throws(() => readTarget(dir, { CHAOX_D1_DATABASE_ID: "87654321" + id.slice(8) }), /conflicts/);
});

test("unsupported infrastructure, incorrect bindings and embedded secrets block automatic import", t => {
  for (const bad of [
    existing + "\n[[kv_namespaces]]\nbinding = \"KV\"",
    existing.replace("src/index.ts", "elsewhere.ts"),
    existing.replace("../server/migrations", "./other"),
    existing.replace('binding = "DB"', 'binding = "ANOTHER"'),
    existing + "\n[[d1_databases]]\nbinding = \"SECOND\"",
    existing.replace("invocation_logs", "unsupported_setting")
  ]) assert.throws(() => fromWrangler(bad));
  const dir = directory(t);
  writeFileSync(join(dir, legacyFile), existing.replace("CHAOX_ALLOW_MCP_PREFERENCES_WRITE", "CHAOX_AUTH_TOKEN"));
  assert.throws(() => readTarget(dir, {}), /non-secret/);
  writeFileSync(join(dir, legacyFile), existing.replace(id, "REPLACE_WITH_YOUR_D1_DATABASE_ID"));
  assert.throws(() => readTarget(dir, {}), /UUID/);
});

test("malformed native targets never fall back to a different account or database", t => {
  const dir = directory(t);
  assert.equal(readTarget(dir, { CHAOX_D1_DATABASE_ID: id }).target.databaseId, id);
  assert.throws(() => readTarget(dir, { CHAOX_D1_DATABASE_ID: "12345678-abcd-1234-5678-123456789abc" }), /UUIDv4/);
  writeFileSync(join(dir, legacyFile), existing);
  for (const content of ["{", "{}", "null", '{"workersDev":false}']) {
    writeFileSync(join(dir, localFile), content);
    assert.throws(() => readTarget(dir, {}), /cloudflare.local.json/);
  }
});
