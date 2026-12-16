import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { workerRoot } from "../cf.mjs";
import { release } from "../release.mjs";
import { migrationsDir } from "../target.mjs";

const databaseId = "12345678-abcd-4234-a678-123456789abc";
const target = {
  workerName: "chaox-agent-worker", databaseName: "chaox-agent", databaseId,
  domains: ["agent.example.org"], routes: [], workersDev: false
};
const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const names = ["CHAOX_MCP_TOKEN", "CHAOX_SYNC_TOKEN"];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "chaox-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "cloudflare-worker");
  mkdirSync(directory);
  symlinkSync(join(workerRoot, "../server"), join(root, "server"), "dir");
  const expected = readdirSync(join(directory, migrationsDir)).filter(file => file.endsWith(".sql"));
  const state = {
    snapshots: join(directory, ".cloudflare/releases"), authenticated: false,
    binding: databaseId, names, migrations: expected, percentage: 100,
    deployments: [1, 1, 2, 2], reads: 0, health: [], previews: 0, uploads: 0, waits: 0
  };
  const cf = {
    directory,
    authenticate(input) {
      assert.equal(input, target);
      state.authenticated = true;
    },
    json(args) {
      assert.ok(state.authenticated);
      const call = args.join(" ");
      if (call === "d1 get " + databaseId) return { name: target.databaseName, uuid: databaseId };
      if (call === "workers deployments list --worker chaox-agent-worker --per-page 1") {
        const current = state.deployments[state.reads++] ?? state.deployments.at(-1);
        const versions = [{ version_id: id(current), percentage: state.percentage }];
        if (state.percentage !== 100) versions.push({ version_id: id(3), percentage: 100 - state.percentage });
        return { deployments: [{ id: id(current + 10), versions }] };
      }
      if (args.slice(0, 3).join(" ") === "workers versions get") {
        assert.deepEqual(args.slice(4), ["--worker", target.workerName]);
        const key = args[3] === id(1) ? "id" : "database_id";
        return {
          id: args[3], annotations: { "workers/tag": state.otherTag ?? state.tag },
          bindings: [{ type: "d1", name: "DB", [key]: state.binding }]
        };
      }
      if (call === "workers secrets list --worker chaox-agent-worker") {
        const active = state.uploads ? state.afterNames ?? state.names : state.names;
        return active.map(name => ({ name, type: "secret_text" }));
      }
      if (call === "d1 query " + databaseId + " --sql SELECT name FROM d1_migrations ORDER BY id") {
        return [{ success: true, results: state.migrations.map(name => ({ name })) }];
      }
      assert.fail("Unexpected Cloudflare operation " + call);
    },
    run(args) {
      if (args.join(" ") === "build") {
        const out = join(directory, ".cloudflare/output/v1/workers/default");
        mkdirSync(out, { recursive: true });
        const DB = { id: databaseId, name: target.databaseName };
        writeFileSync(join(out, "worker.config.json"), JSON.stringify({ name: target.workerName, env: { DB } }));
        return {};
      }
      assert.deepEqual(args.slice(0, 4), ["deploy", "--prebuilt", "--no-provision", "--tag"]);
      assert.match(args[4], /^chaox-[a-f0-9]{16}$/);
      if (args.includes("--dry-run")) {
        state.previews++;
        state.tag = args[4];
        return { output: "preview" };
      }
      assert.equal(state.tag, args[4]);
      assert.ok(existsSync(join(state.snapshots, id(11) + ".json")));
      state.uploads++;
      return { output: "Current Version ID: " + (state.uploaded ?? id(2)) };
    }
  };
  const request = async (url, init) => {
    assert.equal(url, "https://agent.example.org/health");
    assert.deepEqual(init.headers, {});
    assert.equal(init.redirect, "error");
    state.health.push(url);
    if (state.health.length === state.failHealthAt) return new Response(null, { status: 503 });
    return Response.json({ status: "ok", schemaVersion: "chaox-agent/v1" });
  };
  state.run = (check = false) => release(cf, target, {
    check, request, wait: async ms => { assert.equal(ms, 2000); state.waits++; }
  });
  return state;
}

test("existing Worker checks only read remote state and preview a build", async t => {
  const s = fixture(t);
  s.names = ["CHAOX_AUTH_TOKEN"];
  const result = await s.run(true);
  assert.deepEqual(result, { action: "ready", secretCount: 1, migrations: s.migrations.length, previousVersion: id(1) });
  assert.equal(s.uploads, 0);
  assert.equal(s.previews, 1);
  assert.equal(s.health.length, 1);
  assert.ok(!existsSync(s.snapshots));
});

test("release identifies its own upload, waits for propagation and records verification privately", async t => {
  const s = fixture(t);
  s.deployments = [1, 1, 1, 2, 2];
  const result = await s.run();
  assert.equal(s.uploads, 1);
  assert.equal(s.previews, 1);
  assert.equal(s.waits, 1);
  assert.equal(s.health.length, 2);
  assert.equal(result.action, "deployed");
  assert.equal(result.activeVersion, id(2));
  assert.equal(result.previousVersion, id(1));
  assert.equal(result.secretCount, 2);
  const before = JSON.parse(readFileSync(result.rollbackRecord, "utf8"));
  assert.deepEqual(before, { worker: target.workerName, deployment: id(11), version: id(1) });
  const receipt = JSON.parse(readFileSync(result.receipt, "utf8"));
  assert.equal(receipt.tag, s.tag);
  assert.equal(receipt.deployment, id(12));
  assert.equal(receipt.activeVersion, result.activeVersion);
  assert.equal(receipt.previousVersion, before.version);
  assert.ok(Number.isFinite(Date.parse(receipt.verifiedAt)));
  for (const file of [result.receipt, result.rollbackRecord]) {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.doesNotMatch(readFileSync(file, "utf8"), /TOKEN|example\.org/);
  }
});

test("release stops before uploading when any precondition fails", async t => {
  const cases = [
    [{ percentage: 50 }, /100%/],
    [{ binding: id(99) }, /DB binding/],
    [{ names: ["CHAOX_SYNC_TOKEN", "CHAOX_AUTH_TOKEN"] }, /credentials/],
    [{ names: [] }, /credentials/],
    [{ migrations: ["untracked.sql"] }, /migration history/],
    [{ failHealthAt: 1 }, /503/],
    [{ deployments: [1, 2] }, /changed during the checks/]
  ];
  for (const [change, error] of cases) {
    const s = Object.assign(fixture(t), change);
    await assert.rejects(s.run(), error);
    assert.equal(s.uploads, 0);
    assert.ok(!existsSync(s.snapshots));
  }
});

test("unverified uploads keep the previous version without retrying or rolling back", async t => {
  const cases = [
    [{ deployments: [1] }, /could not be confirmed/],
    [{ deployments: [1, 1, 2, 3] }, /changed during verification/],
    [{ otherTag: "not-our-release" }, /release's tag/],
    [{ uploaded: id(4) }, /Another version/],
    [{ afterNames: [...names, "UNEXPECTED"] }, /secret names changed/],
    [{ failHealthAt: 2 }, /503/]
  ];
  for (const [change, error] of cases) {
    const s = Object.assign(fixture(t), change);
    await assert.rejects(s.run(), error);
    assert.equal(s.uploads, 1);
    assert.deepEqual(readdirSync(s.snapshots), [id(11) + ".json"]);
  }
});
