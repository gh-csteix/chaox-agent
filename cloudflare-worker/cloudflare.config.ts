import { bindings, defineConfig, triggers, type Json } from "cf/config";
import { readTarget } from "./scripts/target.mjs";

const { target } = readTarget(process.cwd());
const variables = Object.fromEntries(
  Object.entries(target.vars as Record<string, Json>).map(([key, value]) => [
    key,
    typeof value === "string" ? bindings.text(value) : bindings.json(value)
  ])
);

export default defineConfig({
  accountId: target.accountId,
  worker: {
    name: target.workerName,
    entrypoint: "src/index.ts",
    compatibilityDate: target.compatibilityDate,
    compatibilityFlags: target.compatibilityFlags,
    workersDev: target.workersDev,
    previewUrls: target.previewUrls,
    domains: target.domains,
    triggers: target.routes.map((route: { pattern: string; zone?: string }) => triggers.fetch(route)),
    observability: target.observability,
    env: {
      ...variables,
      DB: bindings.d1({ name: target.databaseName, id: target.databaseId })
    }
  }
});
