// Loaded only in isolated cf test subprocesses. No request is forwarded.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

const account = "a".repeat(32);
const db = { name: "chaox-agent", uuid: "12345678-abcd-4234-a678-123456789abc" };
const version = "11111111-1111-4111-9111-111111111111";
const result = value => Response.json({ success: true, errors: [], messages: [], result: value });
const sqlite = new DatabaseSync(join(process.env.HOME, "fixture.sqlite"));
sqlite.exec("CREATE TABLE IF NOT EXISTS fixture_secrets (name TEXT PRIMARY KEY)");

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.hostname !== "api.cloudflare.com") throw new Error("Unknown test origin.");
  const path = url.pathname.replace("/client/v4", "").replace("/accounts/" + account, "");
  const method = request.method;
  if (path === "/user") return result({ id: account, email: "test@example.org" });
  if (path === "/user/tokens/verify") return result({ id: account, status: "active" });
  if (path === "/accounts") return result([{ id: account, name: "Test account" }]);
  if (path === "/d1/database" && method === "GET" && url.searchParams.get("name") === db.name) return result([]);
  if (path === "/d1/database" && method === "POST" && (await request.json()).name === db.name) return result(db);
  if (path === "/d1/database/" + db.uuid && method === "GET") return result(db);
  if (path === "/d1/database/" + db.uuid + "/query" && method === "POST") {
    const { sql } = await request.json();
    let rows = [];
    if (/^SELECT/i.test(sql.trim())) rows = sqlite.prepare(sql).all();
    else sqlite.exec(sql);
    return result([{ success: true, results: rows, meta: {} }]);
  }
  if (path === "/workers/scripts/chaox-agent-worker/deployments" && method === "GET" &&
      url.searchParams.get("per_page") === "1") {
    return result({ deployments: [{
      id: "22222222-2222-4222-9222-222222222222", versions: [{ version_id: version, percentage: 100 }]
    }] });
  }
  if (path === "/workers/workers/chaox-agent-worker/versions/" + version && method === "GET") {
    return result({ id: version, bindings: [{ type: "d1", name: "DB", id: db.uuid }] });
  }
  if (path === "/workers/scripts/chaox-agent-worker/secrets") {
    if (method === "GET") return result(sqlite.prepare("SELECT name FROM fixture_secrets").all());
    if (method === "PUT") {
      const { name, text, type } = await request.json();
      if (type !== "secret_text" || text !== "fixture-" + name) throw new Error("Unexpected secret input.");
      sqlite.prepare("INSERT INTO fixture_secrets (name) VALUES (?)").run(name);
      return result({ name, type });
    }
  }
  throw new Error("Unexpected offline test request.");
};
