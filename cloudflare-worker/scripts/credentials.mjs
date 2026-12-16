import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const sync = "CHAOX_SYNC_TOKEN";
const mcp = "CHAOX_MCP_TOKEN";
const legacy = "CHAOX_AUTH_TOKEN";
export const clientFile = "cloudflare.client.local";

export function requestedKeys(env, options) {
  const supplied = {};
  for (const name of [sync, mcp, legacy]) {
    if (env[name] === undefined) continue;
    if (!/^[\x21-\x7e]+$/.test(env[name])) {
      throw new Error(name + " must be non-empty and contain no whitespace or control characters.");
    }
    supplied[name] = env[name];
  }
  if (Boolean(supplied[sync]) !== Boolean(supplied[mcp])) {
    throw new Error("Supply both CHAOX_SYNC_TOKEN and CHAOX_MCP_TOKEN or neither.");
  }
  if (supplied[sync] && supplied[sync] === supplied[mcp]) {
    throw new Error("Sync and MCP tokens must be distinct.");
  }
  if ((supplied[legacy] || options.legacy) && (supplied[sync] || options.splitOnly)) {
    throw new Error("Legacy and split tokens cannot be requested together.");
  }
  return supplied;
}

export function planKeys(cf, target, options, supplied) {
  const list = cf.json(["workers", "secrets", "list", "--worker", target.workerName]);
  if (!Array.isArray(list) || list.some(item => typeof item?.name !== "string")) {
    throw new Error("Invalid cf workers secrets list response. No secrets changed.");
  }
  const names = new Set(list.map(item => item.name));
  const hasLegacy = names.has(legacy);
  const explicit = Object.keys(supplied).length > 0;
  const wantLegacy = Boolean(options.legacy || supplied[legacy]);
  if (names.has(sync) !== names.has(mcp) && !(supplied[sync] || (options.rotate && !wantLegacy))) {
    throw new Error("Incomplete split pair. Supply both keys or use --rotate-tokens to replace the pair.");
  }
  if (!options.rotate && !explicit) {
    if (!wantLegacy && names.has(sync)) return { mode: "split", action: "preserved", hasLegacy };
    if (!options.splitOnly && hasLegacy) return { mode: "legacy", action: "preserved", hasLegacy };
  }
  const generate = () => randomBytes(32).toString("hex");
  const keys = explicit ? supplied : wantLegacy ? { [legacy]: generate() } : { [sync]: generate(), [mcp]: generate() };
  return { mode: wantLegacy ? "legacy" : "split", action: explicit ? "supplied" : "generated", hasLegacy, keys };
}

function clientConfig(url, keys) {
  const app = ["URL: " + url];
  if (keys[legacy]) app.push("Token: " + keys[legacy]);
  else app.push("Sync Token: " + keys[sync], "MCP Token: " + keys[mcp]);
  const config = {
    mcpServers: {
      "chaox-agent": { url: url + "/mcp", headers: { Authorization: "Bearer " + (keys[mcp] ?? keys[legacy]) } }
    }
  };
  return app.join("\n") + "\n\n" + JSON.stringify(config, null, 2) + "\n";
}

export function applyKeys(cf, target, url, plan, path) {
  if (!plan.keys) return;
  // Save generated credentials before the first write so an interrupted update
  // can be resumed with both original values. Never print or overwrite them.
  if (path) {
    try {
      writeFileSync(path, clientConfig(url, plan.keys), { flag: "wx", mode: 0o600 });
    } catch {
      throw new Error("Cannot create the private client file. Choose a new --output path. No secrets changed.");
    }
  }
  for (const [name, value] of Object.entries(plan.keys)) {
    cf.run(["workers", "secrets", "update", name, "--worker", target.workerName, "--type", "secret_text"],
      { input: value + "\n" });
  }
}

export function baseUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Expected an HTTPS Worker URL.");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password ||
      parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error("Use an HTTPS origin without credentials, path, query, or fragment.");
  }
  return parsed.origin;
}

export function deploymentUrl(target, output = "") {
  if (target.domains.length === 1) return baseUrl("https://" + target.domains[0]);
  if (!target.domains.length && target.routes.length === 1) {
    const match = /^(?:https:\/\/)?([a-z0-9.-]+)\/\*$/i.exec(target.routes[0].pattern);
    if (match) return baseUrl("https://" + match[1]);
  }
  if (!target.domains.length && !target.routes.length && target.workersDev !== false) {
    const origins = new Set();
    for (const match of output.matchAll(/https:\/\/([a-z0-9_-]+)\.[a-z0-9-]+\.workers\.dev(?=$|[\s/])/gi)) {
      if (match[1] === target.workerName) origins.add(baseUrl(match[0]));
    }
    if (origins.size === 1) return [...origins][0];
  }
  throw new Error("Cannot determine a unique Worker origin. Pass --url https://your-worker-host.");
}

export async function verifyDeployment(url, keys, request = fetch) {
  async function check(path, token, expected = 200) {
    const headers = token ? { Authorization: "Bearer " + token } : {};
    const init = { headers, redirect: "error" };
    if (path === "/mcp") {
      init.method = "POST";
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    }
    for (let attempt = 0; ; attempt++) {
      let response;
      try {
        response = await request(url + path, { ...init, signal: AbortSignal.timeout(15000) });
      } catch {
        throw new Error("Request to " + path + " failed. Check HTTPS, DNS, and redirects.");
      }
      if (response.status === 401 && token && attempt < 6) {
        await response.body?.cancel();
        await delay(1500);
        continue;
      }
      if (response.status !== expected) {
        throw new Error(path + " returned HTTP " + response.status + ", expected " + expected + ".");
      }
      if (expected === 403) return;
      try {
        return await response.json();
      } catch {
        throw new Error("Invalid JSON from " + path + ".");
      }
    }
  }

  if (!keys) {
    const health = await check("/health");
    if (health?.status !== "ok" || health.schemaVersion !== "chaox-agent/v1") {
      throw new Error("The endpoint did not report a healthy chaox-agent/v1 server.");
    }
    return { verified: ["health"] };
  }
  const status = "/sync/sx/status?limit=1";
  const result = await check(status, keys[sync] ?? keys[legacy]);
  if (keys[sync] && result?.tokenMode !== "split") throw new Error("Split token verification failed.");
  const tools = (await check("/mcp", keys[mcp] ?? keys[legacy]))?.result?.tools;
  if (!Array.isArray(tools) || tools.length < 70 || !tools.some(tool => tool?.name === "chaox_get_status")) {
    throw new Error("Unexpected MCP tools/list response.");
  }
  const verified = ["sync", "mcp"];
  if (keys[sync]) {
    await check(status, keys[mcp], 403);
    await check("/mcp", keys[sync], 403);
    verified.push("scope-isolation");
  }
  return { verified, toolCount: tools.length };
}
