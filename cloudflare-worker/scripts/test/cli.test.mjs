import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import worker from "../../dist/cloudflare-worker/src/index.js";
import { createMemoryDatabase } from "../../dist/server/src/sqlite.js";
import { createClient, migrateDatabase, resolveDatabase, workerRoot } from "../cf.mjs";
import { provision } from "../provision.mjs";
import { release } from "../release.mjs";
import { readTarget } from "../target.mjs";

test("pinned cf runs setup and release checks against an offline API, SQLite and dry-run deployments", async t => {
  const root = mkdtempSync(join(tmpdir(), "chaox-cf-offline-"));
  const directory = join(root, "cloudflare-worker");
  const api = new URL("./fixtures/cloudflare-api.mjs", import.meta.url);
  const keys = { CHAOX_SYNC_TOKEN: "fixture-CHAOX_SYNC_TOKEN", CHAOX_MCP_TOKEN: "fixture-CHAOX_MCP_TOKEN" };
  const runtime = { DB: createMemoryDatabase(), ...keys };
  t.after(() => {
    runtime.DB.close();
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(directory);
  for (const path of ["src", "scripts/target.mjs", "package.json", "cloudflare.config.ts", "wrangler.config.ts", "tsconfig.json"]) {
    cpSync(join(workerRoot, path), join(directory, path), { recursive: true });
  }
  symlinkSync(join(workerRoot, "node_modules"), join(directory, "node_modules"), "dir");
  symlinkSync(join(workerRoot, "../server"), join(root, "server"), "dir");
  const env = {
    HOME: root, CFFIXED_USER_HOME: root, PATH: process.env.PATH, TMPDIR: root,
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "offline-only",
    CLOUDFLARE_SEND_METRICS: "false", WRANGLER_SEND_METRICS: "false", NODE_OPTIONS: "--import=" + api.href,
    ...keys
  };
  let previewed = false;
  const client = (dir, options) => createClient(dir, options, (command, args, config) => {
    if (args[1] === "deploy" && !args.includes("--dry-run")) {
      args.push("--dry-run");
      previewed = true;
    }
    return spawnSync(command, args, config);
  });
  const result = await provision("setup", ["--json", "--url", "https://fixture.example.org"], {
    directory, env, client, request: (url, init) => worker.fetch(new Request(url, init), runtime)
  });
  assert.ok(previewed);
  assert.equal(result.action, "supplied");
  assert.deepEqual(result.verified, ["health", "sync", "mcp", "scope-isolation"]);

  const { target } = readTarget(directory, env);
  const cf = client(directory, env);
  resolveDatabase(cf, target);
  migrateDatabase(cf, target);
  const report = await release(cf, target, {
    check: true, url: "https://fixture.example.org",
    request: (url, init) => worker.fetch(new Request(url, init), runtime)
  });
  assert.equal(report.action, "ready");
  assert.equal(report.secretCount, 2);
  assert.equal(report.previousVersion, "11111111-1111-4111-9111-111111111111");
  assert.equal(report.migrations, readdirSync(join(root, "server/migrations")).filter(n => n.endsWith(".sql")).length);
  const sqlite = new DatabaseSync(join(root, "fixture.sqlite"), { readOnly: true });
  try {
    const names = table => sqlite.prepare("SELECT name FROM " + table + " ORDER BY name").all().map(row => row.name);
    assert.deepEqual(names("d1_migrations"), readdirSync(join(root, "server/migrations")).filter(n => n.endsWith(".sql")).sort());
    assert.deepEqual(names("fixture_secrets"), Object.keys(keys).sort());
  } finally {
    sqlite.close();
  }
});
