import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildWorker, createClient, deploy, migrateDatabase, resolveDatabase, workerRoot } from "./cf.mjs";
import { applyKeys, baseUrl, clientFile, deploymentUrl, planKeys, requestedKeys, verifyDeployment } from "./credentials.mjs";
import { localFile, readTarget, saveTarget } from "./target.mjs";

function parseOptions(command, args) {
  const splitOnly = command === "split-tokens";
  const flag = { type: "boolean" };
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: splitOnly,
      options: {
        "dry-run": flag, login: flag, json: flag, "rotate-tokens": flag,
        help: { ...flag, short: "h" }, url: { type: "string" }, output: { type: "string" },
        ...(!splitOnly && { "overwrite-config": flag, "legacy-token": flag })
      }
    });
  } catch {
    throw new Error("Invalid arguments. Run npm run " + command + " -- --help.");
  }
  const { values, positionals } = parsed;
  if (positionals.length > 1 || (positionals.length && values.url)) throw new Error("Specify one Worker URL.");
  if (values.login && values.json) throw new Error("Run npx cf auth login separately before using --json.");
  const url = values.url ?? positionals[0];
  return {
    splitOnly, login: values.login, help: values.help, dryRun: values["dry-run"], rotate: values["rotate-tokens"],
    legacy: values["legacy-token"], overwrite: values["overwrite-config"], output: values.output,
    url: url === undefined ? undefined : baseUrl(url)
  };
}

export async function provision(command, args, {
  directory = workerRoot, env = process.env, client = createClient, request = fetch, log = () => {}
} = {}) {
  const options = parseOptions(command, args);
  if (options.help) {
    return { usage: "npm run " + command + " -- [--dry-run] [--json | --login] [--url https://host] " +
      "[--rotate-tokens] [--output path]" + (options.splitOnly ? "" : " [--overwrite-config] [--legacy-token]") };
  }
  const supplied = requestedKeys(env, options);
  const { target, source } = readTarget(directory, env);
  if (options.dryRun) {
    return {
      command, dryRun: true, configuration: source ?? "defaults",
      steps: [
        "Check cf authentication and account",
        ...(!options.splitOnly ? [
          target.databaseId ? "Verify D1 name and UUID" : "Find or create D1",
          "Build and check the DB binding", "Apply shared D1 migrations", "Deploy the prebuilt Worker"
        ] : []),
        "Check /health and existing secrets",
        Object.keys(supplied).length ? "Apply supplied keys" : options.rotate ? "Rotate keys" : "Preserve existing keys or create missing credentials",
        "Verify new credentials and MCP access"
      ]
    };
  }
  if (options.splitOnly && !target.databaseId) {
    throw new Error("Run npm run setup or import the existing target before splitting tokens.");
  }
  const configuredUrl = options.url ?? (options.splitOnly || target.domains.length ||
    target.routes.length || target.workersDev === false ? deploymentUrl(target) : undefined);
  const output = resolve(directory, options.output ?? clientFile);
  if ((options.output !== undefined || (options.rotate && !Object.keys(supplied).length)) && existsSync(output)) {
    throw new Error("Output already exists. Choose a new --output path.");
  }
  log("Checking Cloudflare authentication and account.");
  const cf = client(directory, env);
  cf.authenticate(target, options.login);
  let deployment;
  if (!options.splitOnly) {
    log("Resolving the D1 database and checking the Worker build.");
    resolveDatabase(cf, target, true);
    if (source !== localFile || options.overwrite) saveTarget(directory, target, options.overwrite && source === localFile);
    buildWorker(cf, target);
    log("Applying shared D1 migrations and deploying the checked build.");
    migrateDatabase(cf, target);
    deployment = deploy(cf);
  }
  const url = configuredUrl ?? deploymentUrl(target, deployment);
  log("Checking the server and existing Worker secrets.");
  const { verified } = await verifyDeployment(url, undefined, request);
  const plan = planKeys(cf, target, options, supplied);
  const result = { command, url, mode: plan.mode, action: plan.action, verified };
  if (plan.hasLegacy && plan.mode === "split") result.legacyRetained = true;
  if (plan.keys) {
    if (plan.action === "generated" || options.output) result.clientFile = output;
    log("Updating Worker secrets and verifying client access.");
    try {
      applyKeys(cf, target, url, plan, result.clientFile);
      const checks = await verifyDeployment(url, plan.keys, request);
      result.verified.push(...checks.verified);
      result.toolCount = checks.toolCount;
    } catch (error) {
      if (result.clientFile && existsSync(result.clientFile)) {
        throw new Error(error.message + " Check the private client file before retrying. Some secrets may have changed.",
          { cause: { clientFile: result.clientFile } });
      }
      throw error;
    }
  }
  return result;
}

export async function main(command) {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  try {
    const result = await provision(command, args, { log: json ? undefined : console.error });
    if (json) console.log(JSON.stringify({ ok: true, ...result }));
    else if (result.usage) console.log(result.usage);
    else if (result.dryRun) console.log("Dry run. No changes made.\n- " + result.steps.join("\n- "));
    else {
      console.log("Worker URL: " + result.url);
      console.log("MCP URL: " + result.url + "/mcp");
      console.log("Credentials: " + result.action + " (" + result.mode + ")");
      console.log("Verified: " + result.verified.join(", ") + (result.toolCount ? " (" + result.toolCount + " tools)" : ""));
      if (result.clientFile) console.log("Private app and MCP configuration: " + result.clientFile);
      if (result.legacyRetained) console.log("Legacy access retained until you remove CHAOX_AUTH_TOKEN.");
    }
  } catch (error) {
    const clientFile = error.cause?.clientFile;
    if (json) console.log(JSON.stringify({ ok: false, error: error.message, clientFile }));
    else {
      console.error(error.message);
      if (clientFile) console.error("Private client file: " + clientFile);
    }
    process.exitCode = 1;
  }
}
