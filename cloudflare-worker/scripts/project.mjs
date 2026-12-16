#!/usr/bin/env node
import { parseArgs } from "node:util";
import { buildWorker, createClient, deploy, develop, migrateDatabase, resolveDatabase, workerRoot } from "./cf.mjs";
import { release } from "./release.mjs";
import { legacyFile, localFile, readTarget, saveTarget } from "./target.mjs";

const [command, ...args] = process.argv.slice(2);
const json = args.includes("--json");

async function main() {
  if (command === "dev") return develop(createClient(), args);
  const flag = { type: "boolean" };
  const options = { "dry-run": flag, json: flag };
  if (command === "release") Object.assign(options, { check: flag, login: flag, url: { type: "string" } });
  let values;
  try {
    ({ values } = parseArgs({ args, options }));
  } catch {
    throw new Error("Invalid arguments. Supported flags are " + Object.keys(options).map(key => "--" + key).join(", ") + ".");
  }
  const dryRun = values["dry-run"] ?? false;
  if (values.login && (json || dryRun)) throw new Error("Use --login separately from --json and --dry-run.");
  if (values.check && dryRun) throw new Error("Choose --check for a live preflight or --dry-run for an offline preview.");
  const { target, source } = readTarget(workerRoot);
  const result = { ok: true, command, dryRun, configuration: source ?? "defaults" };
  if (command === "import") {
    if (source === localFile) {
      if (!json) console.log(localFile + " already exists. No changes made.");
      return { ...result, action: "preserved" };
    }
    if (source !== legacyFile) throw new Error("No legacy configuration found. Run npm run setup for a new Worker.");
    if (!dryRun) saveTarget(workerRoot, target);
    if (!json) console.log((dryRun ? "Would import " : "Imported ") + legacyFile + " into " + localFile + ". Original preserved.");
    return { ...result, action: dryRun ? "would-import" : "imported", destination: localFile };
  }
  if (!["local", "remote", "deploy", "release"].includes(command)) throw new Error("Unknown project command.");
  const cf = createClient();
  if (command === "release" && !dryRun) {
    const summary = await release(cf, target, values);
    if (!json) {
      console.log("Verified the D1 binding, " + summary.migrations + " migrations, Worker credentials and /health.");
      if (summary.action === "ready") console.log("Ready to release. No upload attempted.");
      else console.log("Active version: " + summary.activeVersion + "\nPrevious version record: " + summary.rollbackRecord);
    }
    return { ...result, ...summary };
  }
  if (!dryRun && command !== "local") {
    cf.authenticate(target);
    resolveDatabase(cf, target);
  }
  if (command === "deploy" || command === "release") {
    buildWorker(cf, target, !json);
    deploy(cf, { dryRun, display: !json });
    return { ...result, action: dryRun ? "upload-checked" : "deployed" };
  }
  migrateDatabase(cf, target, { local: command === "local", dryRun, display: !json });
  return { ...result, action: dryRun ? "arguments-checked" : "migrations-verified" };
}

try {
  const result = await main();
  if (json && result) console.log(JSON.stringify(result));
} catch (error) {
  if (json) console.log(JSON.stringify({ ok: false, command, error: error.message }));
  else console.error(error.message);
  process.exitCode = 1;
}
