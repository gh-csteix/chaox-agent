import assert from "node:assert/strict";
import test from "node:test";
import { handleRequest } from "../app.js";
import { createMemoryDatabase } from "../sqlite.js";
import { ServerEnv } from "../types.js";

function makeSegmentedEnv(): ServerEnv {
  return {
    DB: createMemoryDatabase(),
    CHAOX_SYNC_TOKEN: "sync-token-receipts-test-0123456789",
    CHAOX_MCP_TOKEN: "mcp-token-receipts-test-0123456789",
    CHAOX_MCP_READONLY_TOKEN: "mcp-ro-token-receipts-test-0123456789"
  };
}

async function sendReq(
  env: ServerEnv,
  path: string,
  options: { method?: string; token?: string | null; body?: unknown } = {}
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const response = await handleRequest(
    new Request(`https://chaox.local${path}`, {
      method: options.method ?? "GET",
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined
    }),
    env
  );
  const text = await response.text();
  return {
    status: response.status,
    data: text ? (JSON.parse(text) as Record<string, unknown>) : {}
  };
}

async function callMcp(
  env: ServerEnv,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  path = "/mcp"
): Promise<{ status: number; isError: boolean; rawText: string; json: Record<string, unknown> | null }> {
  const res = await sendReq(env, path, {
    method: "POST",
    token,
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args }
    }
  });
  const result = res.data.result as { isError?: boolean; content: Array<{ text: string }> } | undefined;
  const rawText = result?.content?.[0]?.text ?? "";
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return {
    status: res.status,
    isError: Boolean(result?.isError),
    rawText,
    json
  };
}

async function seedAppsAndReceipts(env: ServerEnv) {
  const syncToken = env.CHAOX_SYNC_TOKEN!;
  const mcpToken = env.CHAOX_MCP_TOKEN!;

  await sendReq(env, "/sync/bx/snapshot", {
    method: "PUT",
    token: syncToken,
    body: {
      bundleId: "com.lizhichao.bx",
      appVersion: "1.4.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: false,
        allowedDomains: ["food", "workouts", "sleep", "skin", "toilet"],
        consentAcknowledged: true
      },
      capabilities: ["catalog", "summary", "food", "workouts"],
      catalog: { timeZoneIdentifier: "Asia/Shanghai" },
      summary: { timeZoneIdentifier: "Asia/Shanghai", days: [] }
    }
  });

  await sendReq(env, "/sync/sx/snapshot", {
    method: "PUT",
    token: syncToken,
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "1.3.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: false,
        allowedDomains: ["projects", "expenses", "incomes", "tags"],
        consentAcknowledged: true
      },
      capabilities: ["catalog", "summary", "expenses"],
      catalog: {
        timeZoneIdentifier: "Asia/Shanghai",
        summaryCurrency: "CNY",
        projects: [{ id: 1, name: "Food", currency: "CNY", supportsExpense: true }]
      },
      summary: { timeZoneIdentifier: "Asia/Shanghai", summaryCurrency: "CNY" }
    }
  });

  // Queue one pending inbox item in BX to ensure receipt dismissal never touches inbox.
  const queued = await callMcp(env, mcpToken, "bx_record_food", {
    name: "Oatmeal",
    calories: 320,
    mealType: "breakfast",
    recordedAt: "2026-12-14 08:00",
    requestId: "bx-pending-keep"
  });
  assert.equal(queued.isError, false);

  // Ack a mix of applied, duplicate, rejected, and failed receipts across BX and SX.
  const bxAck = await sendReq(env, "/sync/bx/ack", {
    method: "POST",
    token: syncToken,
    body: {
      receipts: [
        {
          requestId: "bx-applied-1",
          op: "record_food",
          status: "applied",
          processedAt: "2026-12-10T01:00:00Z",
          recordId: "food-1",
          summary: "Applied meal"
        },
        {
          requestId: "bx-duplicate-1",
          op: "record_food",
          status: "duplicate",
          processedAt: "2026-12-10T01:05:00Z",
          recordId: "food-1",
          summary: "Duplicate meal"
        },
        {
          requestId: "bx-rejected-1",
          op: "reorder_workout_exercises",
          status: "rejected",
          processedAt: "2026-12-11T02:00:00Z",
          errorCode: "not_found",
          errorMessage: "Workout not found"
        },
        {
          requestId: "bx-failed-1",
          op: "record_food",
          status: "failed",
          processedAt: "2026-12-12T03:00:00Z",
          errorCode: "db_locked",
          errorMessage: "Temporary lock"
        }
      ]
    }
  });
  assert.equal(bxAck.status, 200);

  const sxAck = await sendReq(env, "/sync/sx/ack", {
    method: "POST",
    token: syncToken,
    body: {
      receipts: [
        {
          requestId: "sx-applied-1",
          op: "record_expense",
          status: "applied",
          processedAt: "2026-12-10T04:00:00Z",
          recordId: "101",
          summary: "Dinner"
        },
        {
          requestId: "sx-rejected-1",
          op: "record_expense",
          status: "rejected",
          processedAt: "2026-12-11T05:00:00Z",
          errorCode: "invalid_project",
          errorMessage: "Unknown project"
        }
      ]
    }
  });
  assert.equal(sxAck.status, 200);
}

test("DELETE /sync/:app/receipts dismisses abnormal receipts safely and inbox/snapshot return reconciled recentReceipts", async () => {
  const env = makeSegmentedEnv();
  const syncToken = env.CHAOX_SYNC_TOKEN!;
  const mcpToken = env.CHAOX_MCP_TOKEN!;
  const roToken = env.CHAOX_MCP_READONLY_TOKEN!;
  await seedAppsAndReceipts(env);

  // MCP and readonly tokens are forbidden on /sync/:app/receipts; non-DELETE returns 405.
  const forbiddenMcp = await sendReq(env, "/sync/bx/receipts", { method: "DELETE", token: mcpToken });
  assert.equal(forbiddenMcp.status, 403);
  const forbiddenRo = await sendReq(env, "/sync/bx/receipts", { method: "DELETE", token: roToken });
  assert.equal(forbiddenRo.status, 403);
  const wrongMethod = await sendReq(env, "/sync/bx/receipts", { method: "GET", token: syncToken });
  assert.equal(wrongMethod.status, 405);

  // GET /sync/bx/inbox includes server recentReceipts for cache reconciliation.
  const inboxBefore = await sendReq(env, "/sync/bx/inbox", { method: "GET", token: syncToken });
  assert.equal(inboxBefore.status, 200);
  const inboxReceiptsBefore = inboxBefore.data.recentReceipts as Array<{ requestId: string }>;
  assert.equal(inboxReceiptsBefore.length, 4);
  assert.equal((inboxBefore.data.envelopes as unknown[]).length, 1);

  // Dismiss a single abnormal BX receipt by requestId.
  const delOne = await sendReq(env, "/sync/bx/receipts?requestId=bx-rejected-1", {
    method: "DELETE",
    token: syncToken
  });
  assert.equal(delOne.status, 200);
  assert.equal(delOne.data.deletedCount, 1);
  assert.deepEqual(delOne.data.deletedRequestIds, ["bx-rejected-1"]);

  // Passing an applied requestId with default onlyIssues=true deletes nothing.
  const delAppliedBlocked = await sendReq(env, "/sync/bx/receipts?requestId=bx-applied-1", {
    method: "DELETE",
    token: syncToken
  });
  assert.equal(delAppliedBlocked.status, 200);
  assert.equal(delAppliedBlocked.data.deletedCount, 0);
  assert.deepEqual(delAppliedBlocked.data.deletedRequestIds, []);

  // Dismiss all remaining abnormal BX receipts (only bx-failed-1); applied, duplicate, SX receipts, and BX inbox stay intact.
  const delRemainingIssues = await sendReq(env, "/sync/bx/receipts", {
    method: "DELETE",
    token: syncToken
  });
  assert.equal(delRemainingIssues.status, 200);
  assert.equal(delRemainingIssues.data.deletedCount, 1);
  assert.deepEqual(delRemainingIssues.data.deletedRequestIds, ["bx-failed-1"]);

  // GET /sync/bx/inbox and PUT /sync/bx/snapshot both return the reconciled recentReceipts without dismissed issues.
  const inboxAfter = await sendReq(env, "/sync/bx/inbox", { method: "GET", token: syncToken });
  assert.equal(inboxAfter.status, 200);
  const inboxReceiptIds = (inboxAfter.data.recentReceipts as Array<{ requestId: string }>).map((r) => r.requestId);
  assert.deepEqual(inboxReceiptIds.sort(), ["bx-applied-1", "bx-duplicate-1"]);
  assert.equal((inboxAfter.data.envelopes as Array<{ requestId: string }>)[0].requestId, "bx-pending-keep");

  const snapAfter = await sendReq(env, "/sync/bx/snapshot", {
    method: "PUT",
    token: syncToken,
    body: {
      bundleId: "com.lizhichao.bx",
      appVersion: "1.4.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: false,
        allowedDomains: ["food", "workouts", "sleep", "skin", "toilet"],
        consentAcknowledged: true
      },
      capabilities: ["catalog", "summary"]
    }
  });
  assert.equal(snapAfter.status, 200);
  const snapReceiptIds = (snapAfter.data.recentReceipts as Array<{ requestId: string }>).map((r) => r.requestId);
  assert.deepEqual(snapReceiptIds.sort(), ["bx-applied-1", "bx-duplicate-1"]);

  // Explicit onlyIssues=0 allows removing a specific receipt by requestId on device sync endpoint.
  const delForceOne = await sendReq(env, "/sync/bx/receipts?requestId=bx-duplicate-1&onlyIssues=0", {
    method: "DELETE",
    token: syncToken
  });
  assert.equal(delForceOne.status, 200);
  assert.equal(delForceOne.data.deletedCount, 1);
  assert.deepEqual(delForceOne.data.deletedRequestIds, ["bx-duplicate-1"]);

  // SX receipts were never touched by BX dismissal.
  const sxStatus = await sendReq(env, "/sync/sx/status?limit=50", { method: "GET", token: syncToken });
  assert.equal((sxStatus.data.recentReceipts as unknown[]).length, 2);
});

test("chaox_dismiss_receipts enforces readonly block, ?apps scope isolation, readable policy, and applied-audit protection", async () => {
  const env = makeSegmentedEnv();
  const syncToken = env.CHAOX_SYNC_TOKEN!;
  const mcpToken = env.CHAOX_MCP_TOKEN!;
  const roToken = env.CHAOX_MCP_READONLY_TOKEN!;
  await seedAppsAndReceipts(env);

  // 1) Read-only MCP token & ?readonly=1 query exclude and block chaox_dismiss_receipts.
  const roList = await sendReq(env, "/mcp", {
    method: "POST",
    token: roToken,
    body: { jsonrpc: "2.0", id: 1, method: "tools/list" }
  });
  const roTools = (roList.data.result as { tools: Array<{ name: string }> }).tools;
  assert.ok(!roTools.some((t) => t.name === "chaox_dismiss_receipts"));

  const roCall = await callMcp(env, roToken, "chaox_dismiss_receipts", {});
  assert.equal(roCall.isError, true);

  const queryRoCall = await callMcp(env, mcpToken, "chaox_dismiss_receipts", {}, "/mcp?readonly=1");
  assert.equal(queryRoCall.isError, true);

  // 2) ?apps=sx scope blocks explicit app='bx' and never reveals/deletes BX receipts when requestId/no-app is passed.
  const crossAppExplicit = await callMcp(env, mcpToken, "chaox_dismiss_receipts", { app: "bx" }, "/mcp?apps=sx");
  assert.equal(crossAppExplicit.isError, true);
  assert.match(crossAppExplicit.rawText, /excluded by this endpoint's 'apps' scope/i);

  const crossAppProbe = await callMcp(
    env,
    mcpToken,
    "chaox_dismiss_receipts",
    { requestId: "bx-rejected-1" },
    "/mcp?apps=sx"
  );
  assert.equal(crossAppProbe.isError, false);
  assert.deepEqual(crossAppProbe.json, { deletedCount: 0, deletedRequestIds: [] });

  // Scoped ?apps=sx dismissal clears ONLY SX rejected receipt, leaving SX applied and all BX receipts intact.
  const scopedSxDismiss = await callMcp(env, mcpToken, "chaox_dismiss_receipts", {}, "/mcp?apps=sx");
  assert.equal(scopedSxDismiss.isError, false);
  assert.deepEqual(scopedSxDismiss.json, { deletedCount: 1, deletedRequestIds: ["sx-rejected-1"] });

  // 3) MCP never deletes 'applied' receipts even when targeted by requestId.
  const appliedTarget = await callMcp(env, mcpToken, "chaox_dismiss_receipts", {
    app: "sx",
    requestId: "sx-applied-1"
  });
  assert.equal(appliedTarget.isError, false);
  assert.deepEqual(appliedTarget.json, { deletedCount: 0, deletedRequestIds: [] });

  // 4) Disabled / non-readable app receipts cannot be probed or dismissed via MCP.
  await sendReq(env, "/sync/bx/snapshot", {
    method: "PUT",
    token: syncToken,
    body: {
      bundleId: "com.lizhichao.bx",
      appVersion: "1.4.0",
      permission: "disabled",
      policy: {
        allowRead: false,
        allowCreate: false,
        allowUpdate: false,
        allowDelete: false,
        allowedDomains: ["food"],
        consentAcknowledged: true
      },
      capabilities: []
    }
  });

  const disabledDismiss = await callMcp(env, mcpToken, "chaox_dismiss_receipts", { app: "bx" });
  assert.equal(disabledDismiss.isError, false);
  assert.deepEqual(disabledDismiss.json, { deletedCount: 0, deletedRequestIds: [] });

  const disabledProbe = await callMcp(env, mcpToken, "chaox_dismiss_receipts", { requestId: "bx-failed-1" });
  assert.equal(disabledProbe.isError, false);
  assert.deepEqual(disabledProbe.json, { deletedCount: 0, deletedRequestIds: [] });

  // Re-enable BX with only 'food' domain (workouts revoked): only 'food' abnormal receipt is dismissible; workouts receipt stays hidden.
  await sendReq(env, "/sync/bx/snapshot", {
    method: "PUT",
    token: syncToken,
    body: {
      bundleId: "com.lizhichao.bx",
      appVersion: "1.4.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: false,
        allowedDomains: ["food"],
        consentAcknowledged: true
      },
      capabilities: ["catalog", "summary", "food"]
    }
  });

  const domainScopedDismiss = await callMcp(env, mcpToken, "chaox_dismiss_receipts", { app: "bx" });
  assert.equal(domainScopedDismiss.isError, false);
  assert.deepEqual(domainScopedDismiss.json, { deletedCount: 1, deletedRequestIds: ["bx-failed-1"] });

  // Re-enable workouts domain and dismiss the remaining workouts rejected receipt.
  await sendReq(env, "/sync/bx/snapshot", {
    method: "PUT",
    token: syncToken,
    body: {
      bundleId: "com.lizhichao.bx",
      appVersion: "1.4.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: false,
        allowedDomains: ["food", "workouts"],
        consentAcknowledged: true
      },
      capabilities: ["catalog", "summary", "food", "workouts"]
    }
  });

  const finalDismiss = await callMcp(env, mcpToken, "chaox_dismiss_receipts", {
    app: "bx",
    requestId: "bx-rejected-1"
  });
  assert.equal(finalDismiss.isError, false);
  assert.deepEqual(finalDismiss.json, { deletedCount: 1, deletedRequestIds: ["bx-rejected-1"] });

  // Verify applied & duplicate receipts + pending inbox survived intact.
  const statusFinal = await callMcp(env, mcpToken, "chaox_get_status", {});
  const remainingIds = (statusFinal.json?.recentReceipts as Array<{ requestId: string }>).map((r) => r.requestId);
  assert.deepEqual(remainingIds.sort(), ["bx-applied-1", "bx-duplicate-1", "sx-applied-1"]);
  assert.equal((statusFinal.json?.pendingInbox as Record<string, number>).bx, 1);
});
