import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { buildWorker, deploy, resolveDatabase } from "./cf.mjs";
import { baseUrl, deploymentUrl, verifyDeployment } from "./credentials.mjs";
import { migrationsDir } from "./target.mjs";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function activeDeployment(cf, target) {
  const response = cf.json(["workers", "deployments", "list", "--worker", target.workerName, "--per-page", "1"]);
  const latest = (response?.deployments ?? response)?.[0];
  const versions = latest?.versions;
  if (!uuid.test(latest?.id) || !Array.isArray(versions) || versions.length !== 1 ||
      versions[0]?.percentage !== 100 || !uuid.test(versions[0].version_id)) {
    throw new Error("Expected one existing Worker version receiving 100% of traffic. Review the current deployment.");
  }
  return { deployment: latest.id, version: versions[0].version_id };
}

function inspectBindings(cf, target, active, tag) {
  const version = cf.json(["workers", "versions", "get", active.version, "--worker", target.workerName]);
  if (tag && version?.annotations?.["workers/tag"] !== tag) {
    throw new Error("The active version does not carry this release's tag.");
  }
  const db = version?.bindings?.filter(binding => binding.type === "d1");
  if (version?.id !== active.version || db?.length !== 1 || db[0].name !== "DB" ||
      (db[0].database_id ?? db[0].id) !== target.databaseId) {
    throw new Error("Live Worker version or DB binding differs from the saved target.");
  }
  const secrets = cf.json(["workers", "secrets", "list", "--worker", target.workerName]);
  if (!Array.isArray(secrets) || secrets.some(item => typeof item?.name !== "string")) {
    throw new Error("Could not verify Worker secret names.");
  }
  const names = secrets.map(item => item.name).sort();
  const sync = names.includes("CHAOX_SYNC_TOKEN");
  const mcp = names.includes("CHAOX_MCP_TOKEN");
  if (sync !== mcp || (!sync && !names.includes("CHAOX_AUTH_TOKEN"))) {
    throw new Error("Missing or incomplete Worker credentials. Release never creates or rotates keys.");
  }
  return names;
}

// The cf migrations list command may create its bookkeeping table. Use only
// SELECT here so an existing deployment can be checked without a schema write.
function checkSchema(cf, target) {
  const expected = readdirSync(join(cf.directory, migrationsDir)).filter(file => file.endsWith(".sql")).sort();
  const response = cf.json(["d1", "query", target.databaseId, "--sql", "SELECT name FROM d1_migrations ORDER BY id"]);
  const query = Array.isArray(response) && response.length === 1 ? response[0] : null;
  const applied = Array.isArray(query?.results) ? query.results.map(row => row?.name).sort() : [];
  if (!expected.length || query?.success !== true || JSON.stringify(applied) !== JSON.stringify(expected)) {
    throw new Error("D1 migration history differs from the shared migrations. Review the schema separately.");
  }
  return expected.length;
}

// Release an existing Worker only. Never provision D1, apply SQL migrations,
// update keys, replace split traffic, or automatically roll back other changes.
export async function release(cf, target, { check = false, login = false, url: origin, request = fetch, wait = delay } = {}) {
  const url = origin === undefined ? deploymentUrl(target) : baseUrl(origin);
  cf.authenticate(target, login);
  resolveDatabase(cf, target);
  const before = activeDeployment(cf, target);
  const secrets = inspectBindings(cf, target, before);
  const migrations = checkSchema(cf, target);
  await verifyDeployment(url, undefined, request);
  buildWorker(cf, target);
  const tag = "chaox-" + randomBytes(8).toString("hex");
  deploy(cf, { dryRun: true, tag });
  if (activeDeployment(cf, target).deployment !== before.deployment) {
    throw new Error("The live deployment changed during the checks. No upload attempted.");
  }
  const report = { migrations, secretCount: secrets.length, previousVersion: before.version };
  if (check) return { ...report, action: "ready" };

  const folder = join(cf.directory, ".cloudflare/releases");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const record = join(folder, before.deployment + ".json");
  const snapshot = JSON.stringify({ worker: target.workerName, ...before }, null, 2) + "\n";
  try {
    writeFileSync(record, snapshot, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST" || readFileSync(record, "utf8") !== snapshot) throw error;
  }

  try {
    const output = deploy(cf, { tag });
    const uploaded = output.match(/Current Version ID:\s*([0-9a-f-]{36})/i)?.[1];
    for (let attempt = 0; attempt < 6; attempt++) {
      if (attempt) await wait(2000);
      const after = activeDeployment(cf, target);
      if (after.deployment === before.deployment || after.version === before.version) continue;
      if (uploaded && after.version !== uploaded) throw new Error("Another version is receiving traffic.");
      const currentSecrets = inspectBindings(cf, target, after, tag);
      if (JSON.stringify(currentSecrets) !== JSON.stringify(secrets)) throw new Error("Worker secret names changed.");
      await verifyDeployment(url, undefined, request);
      if (activeDeployment(cf, target).deployment !== after.deployment) {
        throw new Error("The live deployment changed during verification.");
      }
      const receipt = join(folder, after.deployment + ".verified.json");
      const verified = {
        ...report, action: "deployed", worker: target.workerName, tag,
        activeVersion: after.version, deployment: after.deployment, verifiedAt: new Date().toISOString()
      };
      writeFileSync(receipt, JSON.stringify(verified, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      return { ...verified, rollbackRecord: record, receipt };
    }
    throw new Error("The new deployment could not be confirmed.");
  } catch (error) {
    throw new Error(error.message + " Check the live deployment before retrying. Previous version recorded in " + record);
  }
}
