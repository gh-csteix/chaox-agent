import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import worker from "../../dist/cloudflare-worker/src/index.js";
import { createMemoryDatabase } from "../../dist/server/src/sqlite.js";
import { createClient, develop, migrateDatabase, workerRoot } from "../cf.mjs";
import { clientFile, deploymentUrl, verifyDeployment } from "../credentials.mjs";
import { provision } from "../provision.mjs";
import { localFile, readTarget, saveTarget } from "../target.mjs";

const account = "a".repeat(32);
const uuid = "12345678-abcd-4234-a678-123456789abc";
const db = { name: "chaox-agent", uuid };
const workerName = "chaox-agent-worker";
const url = "https://" + workerName + ".demo.workers.dev";
const target = { workerName, databaseId: uuid, databaseName: db.name, accountId: account };
const keys = { CHAOX_SYNC_TOKEN: "sync-value-example", CHAOX_MCP_TOKEN: "mcp-value-example" };

// Only Cloudflare's outer CLI and the network are simulated. Requests reach
// the actual adapter and shared protocol core backed by the real migrations.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "chaox-cf-test-"));
  const directory = join(root, "cloudflare-worker");
  const bin = join(directory, "node_modules/cf/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "cf"), "");
  symlinkSync(join(workerRoot, "../server"), join(root, "server"), "dir");
  const runtime = { DB: createMemoryDatabase() };
  t.after(() => {
    runtime.DB.close();
    rmSync(root, { recursive: true, force: true });
  });
  const state = {
    directory, runtime, calls: [], requests: [], databases: [],
    whoami: { authenticated: true, tokenValid: true, accounts: [{ id: account }] },
    binding: { name: db.name, id: uuid }, pending: []
  };
  function spawn(command, [cli, ...args], options) {
    assert.equal(command, process.execPath);
    assert.equal(cli, join(bin, "cf"));
    assert.equal(options.shell, false);
    assert.equal(options.cwd, directory);
    assert.ok(!Object.keys(options.env).some(key => /^CHAOX_.*TOKEN$/.test(key)));
    assert.ok(!Object.values(keys).some(value => args.join(" ").includes(value)));
    const call = args.join(" ");
    state.calls.push(call);
    if (state.fail && call.startsWith(state.fail)) {
      return { status: 1, stderr: "sensitive error " + options.input };
    }
    const json = result => ({ status: 0, stdout: JSON.stringify(result) });
    if (call === "auth whoami --json") return json(state.whoami);
    if (call === "auth login") {
      assert.equal(options.stdio, "inherit");
      state.whoami.authenticated = true;
      return json({});
    }
    assert.equal(options.env.CLOUDFLARE_ACCOUNT_ID, account);
    if (call === "d1 list --name chaox-agent --per-page 100") return json(state.databases);
    if (call === "d1 create --name chaox-agent") return json(db);
    if (call === "d1 get " + uuid) return json(state.db ?? db);
    if (call === "build") {
      const output = join(directory, ".cloudflare/output/v1/workers/default");
      mkdirSync(output, { recursive: true });
      writeFileSync(join(output, "worker.config.json"), JSON.stringify({ name: workerName, env: { DB: state.binding } }));
      return json({});
    }
    if (call.startsWith("d1 migrations apply " + uuid + " --dir ../server/migrations")) return json([]);
    if (call.startsWith("d1 migrations list " + uuid + " --dir ../server/migrations")) return json(state.pending);
    if (call === "deploy --prebuilt --no-provision") return { status: 0, stdout: "Deployed\n  " + url + "\n" };
    if (call === "workers secrets list --worker " + workerName) {
      return json(Object.keys(runtime).filter(key => key !== "DB").map(name => ({ name, type: "secret_text" })));
    }
    if (call.startsWith("workers secrets update ")) {
      const name = args[3];
      assert.equal(call, "workers secrets update " + name + " --worker " + workerName + " --type secret_text");
      assert.match(options.input, /^[^\n]+\n$/);
      runtime[name] = options.input.trim();
      return json({ name });
    }
    assert.fail("Unexpected command " + call);
  }
  state.client = (dir, env) => createClient(dir, env, spawn);
  state.request = async (input, init) => {
    assert.equal(init.redirect, "error");
    assert.equal(new URL(input).origin, url);
    const response = await worker.fetch(new Request(input, init), runtime);
    state.requests.push([new URL(input).pathname, response.status]);
    return response;
  };
  state.run = (args = [], env = {}, command = "setup") =>
    provision(command, args, { directory, env, client: state.client, request: state.request });
  return state;
}

test("fresh setup saves private credentials, verifies real MCP isolation and safely reruns", async t => {
  const f = fixture(t);
  const result = await f.run(["--json"]);
  assert.equal(result.action, "generated");
  assert.equal(result.url, url);
  assert.equal(result.toolCount, 89);
  assert.deepEqual(result.verified, ["health", "sync", "mcp", "scope-isolation"]);
  assert.deepEqual(f.requests, [
    ["/health", 200], ["/sync/sx/status", 200], ["/mcp", 200], ["/sync/sx/status", 403], ["/mcp", 403]
  ]);
  assert.deepEqual(f.calls.slice(0, 7), [
    "auth whoami --json", "d1 list --name chaox-agent --per-page 100", "d1 create --name chaox-agent",
    "build", "d1 migrations apply " + uuid + " --dir ../server/migrations",
    "d1 migrations list " + uuid + " --dir ../server/migrations", "deploy --prebuilt --no-provision"
  ]);
  const config = join(f.directory, localFile);
  assert.equal(statSync(config).mode & 0o777, 0o600);
  assert.equal(readTarget(f.directory, {}).target.databaseId, uuid);
  assert.equal(statSync(result.clientFile).mode & 0o777, 0o600);
  const file = readFileSync(result.clientFile, "utf8");
  const [app, ai] = file.split("\n\n");
  for (const key of Object.keys(keys)) {
    assert.match(f.runtime[key], /^[a-f0-9]{64}$/);
    assert.ok(app.includes(f.runtime[key]));
    assert.ok(!JSON.stringify([result, f.calls, readFileSync(config, "utf8")]).includes(f.runtime[key]));
  }
  assert.ok(!ai.includes(f.runtime.CHAOX_SYNC_TOKEN));
  assert.equal(JSON.parse(ai).mcpServers["chaox-agent"].headers.Authorization, "Bearer " + f.runtime.CHAOX_MCP_TOKEN);
  f.calls.length = 0;
  const rerun = await f.run();
  assert.deepEqual(rerun.verified, ["health"]);
  assert.equal(rerun.action, "preserved");
  assert.ok(f.calls.includes("d1 get " + uuid));
  assert.ok(!f.calls.some(call => /create|update|delete/.test(call)));
  assert.equal(readFileSync(result.clientFile, "utf8"), file);
  await assert.rejects(f.run(["--rotate-tokens"]), /already exists/);
  const rotated = await f.run(["--rotate-tokens", "--output", "rotation.local"]);
  assert.equal(rotated.action, "generated");
  assert.ok(!file.includes(f.runtime.CHAOX_SYNC_TOKEN));
});

test("explicit credentials use stdin only and avoid an extra local secret copy", async t => {
  const f = fixture(t);
  f.databases.push({ name: "chaox-agent-other" }, db);
  const result = await f.run(["--json"], keys);
  assert.equal(result.action, "supplied");
  assert.ok(!f.calls.includes("d1 create --name chaox-agent"));
  assert.ok(!existsSync(join(f.directory, clientFile)));
  for (const name in keys) {
    assert.equal(f.runtime[name], keys[name]);
    assert.ok(!JSON.stringify(result).includes(keys[name]));
  }
});

test("single-token clients remain connected during an explicit split, including on rerun", async t => {
  const f = fixture(t);
  f.runtime.CHAOX_AUTH_TOKEN = "legacy-example";
  const result = await f.run();
  assert.equal(result.action, "preserved");
  assert.equal(result.mode, "legacy");
  f.calls.length = 0;
  const split = await f.run(["--url", url], {}, "split-tokens");
  assert.equal(split.legacyRetained, true);
  assert.equal(split.mode, "split");
  assert.equal(f.runtime.CHAOX_AUTH_TOKEN, "legacy-example");
  assert.ok(!f.calls.some(call => /deploy|migrations|delete|build/.test(call)));
  const again = await f.run([url], {}, "split-tokens");
  assert.equal(again.action, "preserved");
  assert.equal(f.calls.filter(call => call.startsWith("workers secrets update")).length, 2);
});

test("explicit legacy setup verifies both endpoints without claiming split isolation", async t => {
  const f = fixture(t);
  const result = await f.run(["--legacy-token", "--output", "shared.local"]);
  assert.equal(result.mode, "legacy");
  assert.equal(result.action, "generated");
  assert.deepEqual(result.verified, ["health", "sync", "mcp"]);
  assert.match(f.runtime.CHAOX_AUTH_TOKEN, /^[a-f0-9]{64}$/);
  assert.equal(f.runtime.CHAOX_SYNC_TOKEN, undefined);
  assert.ok(!JSON.stringify(result).includes(f.runtime.CHAOX_AUTH_TOKEN));
  const rerun = await f.run(["--legacy-token", "--overwrite-config"]);
  assert.equal(rerun.action, "preserved");
  assert.equal(readTarget(f.directory, {}).target.databaseId, uuid);
  assert.equal(f.calls.filter(call => call.startsWith("workers secrets update")).length, 1);
});

test("invalid credential inputs, unknown flags and dry runs have no side effects", async t => {
  const f = fixture(t);
  await assert.rejects(f.run([], { CHAOX_SYNC_TOKEN: "one" }), /both/);
  await assert.rejects(f.run([], { ...keys, CHAOX_AUTH_TOKEN: "legacy" }), /together/);
  await assert.rejects(f.run([], { ...keys, CHAOX_SYNC_TOKEN: keys.CHAOX_MCP_TOKEN }), /distinct/);
  await assert.rejects(f.run([], { ...keys, CHAOX_SYNC_TOKEN: "first\nsecond" }), /whitespace/);
  await assert.rejects(f.run(["--rotate-token"]), /Invalid arguments/);
  await assert.rejects(f.run(["--url", "http://example.com"]), /HTTPS/);
  await assert.rejects(f.run(["--url", "https://x:y@example.com/"]), /credentials/);
  for (const command of ["setup", "split-tokens"]) {
    const result = await f.run(["--dry-run", "--json"], keys, command);
    assert.ok(result.dryRun);
    assert.ok(!JSON.stringify(result).includes(keys.CHAOX_SYNC_TOKEN));
  }
  assert.deepEqual(f.calls, []);
  assert.ok(!existsSync(join(f.directory, localFile)));
  assert.ok(!existsSync(join(f.directory, clientFile)));
});

test("whoami exit zero alone cannot authorize a deployment", async t => {
  const f = fixture(t);
  f.whoami.authenticated = false;
  await assert.rejects(f.run(), /Not authenticated/);
  f.whoami.authenticated = true;
  f.whoami.tokenValid = false;
  await assert.rejects(f.run(), /Not authenticated/);
  f.whoami.tokenValid = true;
  f.whoami.accounts.push({ id: "b".repeat(32) });
  await assert.rejects(f.run(), /Multiple Cloudflare accounts/);
  await assert.rejects(f.run([], { CLOUDFLARE_ACCOUNT_ID: "c".repeat(32) }), /not available/);
  assert.ok(f.calls.every(call => call === "auth whoami --json"));
  f.whoami.authenticated = false;
  await f.run(["--login"], { CLOUDFLARE_ACCOUNT_ID: account });
  assert.ok(f.calls.includes("auth login"));
});

test("unexpected D1 and build targets stop before migrations, pending migrations stop before deploy", async t => {
  const f = fixture(t);
  saveTarget(f.directory, target);
  f.db = { ...db, name: "unrelated" };
  await assert.rejects(f.run(), /does not match/);
  f.db = db;
  f.binding.id = "different";
  await assert.rejects(f.run(), /binding differs/);
  assert.ok(!f.calls.some(call => /migrations|create/.test(call)));
  f.binding.id = uuid;
  f.pending.push({ Name: "0006_dataset_chunks.sql" });
  await assert.rejects(f.run(), /still pending/);
  assert.ok(!f.calls.some(call => /deploy|secrets/.test(call)));
});

test("local and remote D1 commands share UUID and directory, with explicit local selection", t => {
  const f = fixture(t);
  const cf = f.client(f.directory, { CLOUDFLARE_ACCOUNT_ID: account });
  migrateDatabase(cf, target, { local: true });
  migrateDatabase(cf, target, { dryRun: true });
  assert.deepEqual(f.calls, [
    "d1 migrations apply " + uuid + " --dir ../server/migrations --local",
    "d1 migrations list " + uuid + " --dir ../server/migrations --local",
    "d1 migrations apply " + uuid + " --dir ../server/migrations --dry-run"
  ]);
});

test("dev and local migrations share legacy state until native cf D1 state exists", t => {
  const f = fixture(t);
  const calls = [];
  const cf = { directory: f.directory, run: args => calls.push(args.join(" ")) };
  mkdirSync(join(f.directory, ".wrangler/state/v3/d1"), { recursive: true });
  develop(cf, []);
  migrateDatabase(cf, target, { local: true, dryRun: true });
  migrateDatabase(cf, target, { dryRun: true });
  assert.equal(calls[0], "dev -- --persist-to .wrangler/state");
  assert.match(calls[1], /--local --persist-to .wrangler\/state --dry-run$/);
  assert.doesNotMatch(calls[2], /persist-to/);
  develop(cf, ["--", "--persist-to", "example"]);
  assert.equal(calls[3], "dev -- --persist-to example");
  mkdirSync(join(f.directory, ".cloudflare/state/v3/d1"), { recursive: true });
  develop(cf, []);
  assert.equal(calls[4], "dev");
  assert.ok(existsSync(join(f.directory, ".wrangler/state/v3/d1")));
});

test("interrupted updates retain a private recovery file and never echo errors containing secrets", async t => {
  const f = fixture(t);
  f.fail = "workers secrets update CHAOX_MCP_TOKEN";
  await assert.rejects(f.run(), error => {
    assert.ok(!error.message.includes("sensitive error"));
    assert.ok(!error.message.includes(f.runtime.CHAOX_SYNC_TOKEN));
    assert.ok(readFileSync(error.cause.clientFile, "utf8").includes(f.runtime.CHAOX_SYNC_TOKEN));
    return true;
  });
  f.fail = undefined;
  f.calls.length = 0;
  await assert.rejects(f.run(), /Incomplete split pair/);
  assert.ok(!f.calls.some(call => call.startsWith("workers secrets update")));
});

test("only exact trusted Worker origins are inferred and HTTP responses are never echoed", async () => {
  const cfg = { ...target, domains: [], routes: [] };
  assert.equal(deploymentUrl(cfg, "Deployed\n" + url + "\n"), url);
  assert.equal(deploymentUrl({ ...cfg, domains: ["agent.example.org"] }), "https://agent.example.org");
  assert.throws(() => deploymentUrl(cfg, url + ".invalid"), /unique/);
  assert.throws(() => deploymentUrl(cfg, url + " https://" + workerName + ".another.workers.dev"), /unique/);
  assert.throws(() => deploymentUrl({ ...cfg, workersDev: false }, url), /unique/);
  await assert.rejects(verifyDeployment(url, undefined, () => new Response("SENSITIVE", { status: 500 })),
    error => error.message.includes("500") && !error.message.includes("SENSITIVE"));
});
