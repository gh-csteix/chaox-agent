import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "toml";

export const localFile = "cloudflare.local.json";
export const legacyFile = "wrangler.local.toml";
export const migrationsDir = "../server/migrations";

function checkKeys(object, supported, section) {
  if (!object || Array.isArray(object) || typeof object !== "object") {
    throw new Error("Invalid configuration section: " + section);
  }
  const unknown = Object.keys(object).filter(key => !supported.includes(key));
  if (unknown.length) {
    throw new Error("Unsupported " + section + " fields: " + unknown.join(", ") + ". Review them before migrating.");
  }
}

function observability(input) {
  if (input === undefined) return undefined;
  const fields = ["enabled", "head_sampling_rate", "persist", "destinations"];
  checkKeys(input, ["enabled", "head_sampling_rate", "logs", "traces"], "observability");
  if (input.logs) checkKeys(input.logs, [...fields, "invocation_logs"], "observability.logs");
  if (input.traces) checkKeys(input.traces, fields, "observability.traces");
  function convert(section) {
    return Object.fromEntries(Object.entries(section).map(([key, value]) => [
      key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()),
      key === "logs" || key === "traces" ? convert(value) : value
    ]));
  }
  return convert(input);
}

// Support the adapter's original TOML only. Refuse additional infrastructure
// instead of silently dropping it from a user's deployment.
export function fromWrangler(text) {
  let source;
  try {
    source = parse(text);
  } catch (error) {
    throw new Error("Invalid " + legacyFile + " at line " + error.line + ". Review it before migrating.");
  }
  checkKeys(source, [
    "name", "main", "compatibility_date", "compatibility_flags", "account_id", "workers_dev",
    "preview_urls", "routes", "route", "observability", "vars", "d1_databases"
  ], legacyFile);
  if (source.main && !/^(?:\.\/)?src\/index\.ts$/.test(source.main)) {
    throw new Error("Unexpected Worker entrypoint in " + legacyFile);
  }
  const [db] = source.d1_databases ?? [];
  if (source.d1_databases?.length !== 1 || db?.binding !== "DB") {
    throw new Error("Expected exactly one D1 binding named DB in " + legacyFile);
  }
  checkKeys(db, ["binding", "database_id", "database_name", "migrations_dir"], "D1");
  if (db.migrations_dir && db.migrations_dir.replace(/\/$/, "") !== migrationsDir) {
    throw new Error("Expected the shared " + migrationsDir + " directory in " + legacyFile);
  }
  if (!db.database_id || !db.database_name || !source.name) {
    throw new Error("The existing Worker and D1 database must be identified before migration.");
  }
  if (source.route && source.routes) throw new Error("Specify either route or routes.");
  const domains = [];
  const routes = [];
  for (const item of source.routes ?? (source.route ? [source.route] : [])) {
    const route = typeof item === "string" ? { pattern: item } : item;
    checkKeys(route, ["pattern", "zone_name", "zone_id", "custom_domain"], "route");
    if (route.custom_domain) domains.push(route.pattern);
    else routes.push({ pattern: route.pattern, zone: route.zone_id ?? route.zone_name });
  }
  return {
    workerName: source.name,
    accountId: source.account_id,
    databaseName: db.database_name,
    databaseId: db.database_id,
    compatibilityDate: source.compatibility_date,
    compatibilityFlags: source.compatibility_flags,
    workersDev: source.workers_dev,
    previewUrls: source.preview_urls,
    domains, routes, vars: structuredClone(source.vars),
    observability: observability(source.observability)
  };
}

export function databaseId(value) {
  // cf d1 migrations validates IDs only on execution, even if --dry-run passed.
  if (typeof value !== "string" ||
      !/^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.test(value)) {
    throw new Error("Expected a D1 database UUIDv4 or 32-digit hex ID. Run npm run setup or set CHAOX_D1_DATABASE_ID.");
  }
  return value;
}

function selectId(saved, requested, label) {
  if (saved && requested && saved !== requested) {
    throw new Error(label + " conflicts with the saved target. Check your account and local configuration.");
  }
  return saved ?? requested;
}

export function readTarget(directory, env = process.env) {
  const local = join(directory, localFile);
  const legacy = join(directory, legacyFile);
  const source = existsSync(local) ? localFile : existsSync(legacy) ? legacyFile : null;
  let stored = {};
  if (source === localFile) {
    try {
      stored = JSON.parse(readFileSync(local, "utf8"));
    } catch {
      throw new Error("Unable to read " + localFile + " as JSON.");
    }
    if (!stored?.workerName || !stored.databaseName || !stored.databaseId) {
      throw new Error("Incomplete " + localFile + ". Check workerName, databaseName and databaseId.");
    }
  } else if (source === legacyFile) {
    stored = fromWrangler(readFileSync(legacy, "utf8"));
  }
  checkKeys(stored, [
    "workerName", "databaseName", "databaseId", "accountId", "compatibilityDate", "compatibilityFlags",
    "workersDev", "previewUrls", "domains", "routes", "vars", "observability"
  ], localFile);
  const target = {
    workerName: stored.workerName ?? "chaox-agent-worker",
    databaseName: stored.databaseName ?? "chaox-agent",
    accountId: selectId(stored.accountId, env.CLOUDFLARE_ACCOUNT_ID, "CLOUDFLARE_ACCOUNT_ID"),
    databaseId: selectId(stored.databaseId, env.CHAOX_D1_DATABASE_ID, "CHAOX_D1_DATABASE_ID"),
    compatibilityDate: stored.compatibilityDate ?? "2026-09-01",
    compatibilityFlags: stored.compatibilityFlags,
    workersDev: stored.workersDev,
    previewUrls: stored.previewUrls,
    domains: stored.domains ?? [],
    routes: stored.routes ?? [],
    vars: stored.vars ?? {},
    observability: stored.observability
  };
  if (target.databaseId !== undefined) databaseId(target.databaseId);
  if (target.accountId !== undefined && (typeof target.accountId !== "string" || !/^[a-f0-9]{32}$/i.test(target.accountId))) {
    throw new Error("Expected a Cloudflare account ID.");
  }
  if (![target.workerName, target.databaseName].every(name => typeof name === "string" && /^[a-z0-9][a-z0-9_-]*$/i.test(name))) {
    throw new Error("Invalid Worker or database name.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(target.compatibilityDate) ||
      [target.workersDev, target.previewUrls].some(value => value !== undefined && typeof value !== "boolean") ||
      (target.compatibilityFlags !== undefined && (!Array.isArray(target.compatibilityFlags) ||
        !target.compatibilityFlags.every(flag => typeof flag === "string")))) {
    throw new Error("Invalid compatibility date, flags, or access settings.");
  }
  if (!Array.isArray(target.domains) || !target.domains.every(domain =>
    typeof domain === "string" && /^[a-z0-9.-]+\.[a-z0-9-]+$/i.test(domain))) {
    throw new Error("Use plain hostnames for Worker domains.");
  }
  if (!Array.isArray(target.routes)) throw new Error("Expected an array of Worker routes.");
  for (const route of target.routes) {
    checkKeys(route, ["pattern", "zone"], "route");
    if (!route.pattern || typeof route.pattern !== "string") throw new Error("Expected a Worker route pattern.");
  }
  if (typeof target.vars !== "object" || Array.isArray(target.vars) ||
      Object.keys(target.vars).some(key => key === "DB" || /(?:token|password|secret|api_key|private_key)$/i.test(key))) {
    throw new Error("Only non-secret variables belong in vars. Use cf workers secrets for credentials.");
  }
  return { target, source };
}

export function saveTarget(directory, target, overwrite = false) {
  databaseId(target.databaseId);
  const destination = join(directory, localFile);
  const data = JSON.stringify(target, null, 2) + "\n";
  if (!overwrite) {
    writeFileSync(destination, data, { flag: "wx", mode: 0o600 });
    return;
  }
  const temporary = destination + "." + process.pid + ".local";
  writeFileSync(temporary, data, { flag: "wx", mode: 0o600 });
  try {
    renameSync(temporary, destination);
  } finally {
    rmSync(temporary, { force: true });
  }
}
