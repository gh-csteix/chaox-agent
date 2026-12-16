import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { databaseId, migrationsDir } from "./target.mjs";

export const workerRoot = fileURLToPath(new URL("../", import.meta.url));

function hint(text) {
  if (/ENOTFOUND|EAI_AGAIN|fetch failed|could not resolve host|ECONNREFUSED|ETIMEDOUT/i.test(text)) {
    return " Check DNS and network access to the Cloudflare API from this shell.";
  }
  if (/workers\.dev.*subdomain|subdomain.*workers\.dev/i.test(text)) {
    return " Register a workers.dev subdomain in the Cloudflare dashboard or configure a custom domain.";
  }
  if (/multiple accounts|select an account|CLOUDFLARE_ACCOUNT_ID/i.test(text)) {
    return " Set CLOUDFLARE_ACCOUNT_ID to the intended account.";
  }
  if (/not logged in|unauthorized|authentication error/i.test(text)) {
    return " Check your API token or run npx cf auth login.";
  }
  return "";
}

// Never put client tokens in argv, forward them to unrelated cf commands, or
// include raw subprocess output in an exception. cf API stdout is JSON.
export function createClient(directory = workerRoot, env = process.env, spawn = spawnSync) {
  const cli = join(directory, "node_modules", "cf", "bin", "cf");
  if (!existsSync(cli)) throw new Error("Missing project-local cf. Run npm ci in cloudflare-worker.");
  const childEnv = { ...env, CI: "true" };
  for (const key of Object.keys(childEnv)) {
    if (/^CHAOX_.*TOKEN$/.test(key)) delete childEnv[key];
  }

  function run(args, { input, interactive = false, display = false } = {}) {
    const command = "cf " + args.filter(arg => !arg.startsWith("-")).slice(0, args[0] === "workers" ? 3 : 2).join(" ");
    const options = { ...childEnv };
    if (interactive) delete options.CI;
    const result = spawn(process.execPath, [cli, ...args], {
      cwd: directory, env: options, encoding: "utf8", shell: false,
      stdio: interactive ? "inherit" : ["pipe", "pipe", "pipe"], input
    });
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
    if (result.error || result.status !== 0) {
      const reason = result.error?.code ?? result.signal ?? "exit " + result.status;
      throw new Error(command + " failed (" + reason + ")." + hint(output));
    }
    if (display && output) console.error(output.trimEnd());
    return { stdout: result.stdout ?? "", output };
  }

  function json(args) {
    const { stdout } = run(args);
    try {
      return JSON.parse(stdout);
    } catch {
      throw new Error("Expected JSON from cf " + args.slice(0, 2).join(" ") + ".");
    }
  }

  function authenticate(target, login = false) {
    let status = json(["auth", "whoami", "--json"]);
    if (login && (!status?.authenticated || status.tokenValid === false)) {
      run(["auth", "login"], { interactive: true });
      status = json(["auth", "whoami", "--json"]);
    }
    if (status?.authenticated !== true || status.tokenValid === false) {
      throw new Error("Not authenticated in this shell. If already signed in, check the profile, keychain and network access. Otherwise run npx cf auth login or supply CLOUDFLARE_API_TOKEN.");
    }
    const accounts = status.accounts ?? [];
    if (!Array.isArray(accounts)) throw new Error("Invalid cf account list.");
    if (!target.accountId && accounts.length > 1) {
      throw new Error("Multiple Cloudflare accounts. Set CLOUDFLARE_ACCOUNT_ID before continuing.");
    }
    const id = target.accountId ?? accounts[0]?.id;
    if (!id || !/^[a-f0-9]{32}$/i.test(id)) {
      throw new Error("Set CLOUDFLARE_ACCOUNT_ID to the intended Cloudflare account.");
    }
    if (accounts.length && !accounts.some(account => account.id === id)) {
      throw new Error("The selected Cloudflare account is not available in this profile.");
    }
    target.accountId = childEnv.CLOUDFLARE_ACCOUNT_ID = id;
  }

  return { directory, run, json, authenticate };
}

export function resolveDatabase(cf, target, allowCreate = false) {
  const name = target.databaseName;
  let db;
  if (target.databaseId) {
    db = cf.json(["d1", "get", databaseId(target.databaseId)]);
  } else if (allowCreate) {
    const list = cf.json(["d1", "list", "--name", name, "--per-page", "100"]);
    if (!Array.isArray(list) || list.some(item => typeof item?.name !== "string")) {
      throw new Error("Unexpected cf d1 list response. No database was created.");
    }
    const matches = list.filter(item => item.name === name);
    if (matches.length > 1 || (!matches.length && list.length === 100)) {
      throw new Error("Ambiguous D1 lookup. Specify CHAOX_D1_DATABASE_ID.");
    }
    db = matches[0] ?? cf.json(["d1", "create", "--name", name]);
  } else {
    throw new Error("No D1 database configured. Run npm run setup first.");
  }
  if (db?.name !== name || (target.databaseId && db.uuid !== target.databaseId)) {
    throw new Error("The D1 name or UUID does not match the selected target. No migrations applied.");
  }
  target.databaseId = databaseId(db.uuid);
}

// Both development and local migrations must see the same Miniflare data.
// Prefer native cf state when present. Never copy an open SQLite database.
export function localStateFlags(directory) {
  const hasD1 = root => existsSync(join(directory, root, "state/v3/d1"));
  return hasD1(".wrangler") && !hasD1(".cloudflare") ? ["--persist-to", ".wrangler/state"] : [];
}

export function develop(cf, args) {
  const explicit = args.some(arg => arg === "--persist-to" || arg.startsWith("--persist-to="));
  const flags = explicit ? [] : localStateFlags(cf.directory);
  const separator = flags.length && !args.includes("--") ? ["--"] : [];
  cf.run(["dev", ...args, ...separator, ...flags], { interactive: true });
}

export function migrateDatabase(cf, target, { local = false, dryRun = false, display = false } = {}) {
  const flags = [databaseId(target.databaseId), "--dir", migrationsDir];
  if (!readdirSync(join(cf.directory, migrationsDir)).some(name => name.endsWith(".sql"))) {
    throw new Error("No shared SQL migrations found.");
  }
  if (local) flags.push("--local", ...localStateFlags(cf.directory));
  if (dryRun) flags.push("--dry-run");
  cf.run(["d1", "migrations", "apply", ...flags], { display });
  if (dryRun) return;
  const pending = cf.json(["d1", "migrations", "list", ...flags]);
  if (!Array.isArray(pending) || pending.length) {
    throw new Error("D1 migrations are still pending or could not be verified. Deployment stopped.");
  }
}

export function buildWorker(cf, target, display = false) {
  cf.run(["build"], { display });
  // Check the actual Build Output before migrating D1 or uploading a Worker.
  const path = join(cf.directory, ".cloudflare/output/v1/workers/default/worker.config.json");
  let worker;
  try {
    worker = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("Missing or invalid cf Worker build output.");
  }
  const db = worker.env?.DB;
  if (worker.name !== target.workerName || db?.name !== target.databaseName || db.id !== target.databaseId) {
    throw new Error("The built Worker or D1 binding differs from the selected target. Deployment stopped.");
  }
}

export function deploy(cf, { dryRun = false, display = false, tag } = {}) {
  const args = ["deploy", "--prebuilt", "--no-provision"];
  if (tag) args.push("--tag", tag);
  if (dryRun) args.push("--dry-run");
  return cf.run(args, { display }).output;
}
