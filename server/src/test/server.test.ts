import assert from "node:assert/strict";
import test from "node:test";
import { handleRequest } from "../app.js";
import { createMemoryDatabase } from "../sqlite.js";
import { SCHEMA_VERSION, ServerEnv } from "../types.js";

function makeEnv(token = "secret-server-token"): ServerEnv {
  return {
    DB: createMemoryDatabase(),
    CHAOX_AUTH_TOKEN: token
  };
}

async function callJson(
  env: ServerEnv,
  pathname: string,
  options: {
    method?: string;
    token?: string | null;
    body?: unknown;
  } = {}
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  if (options.token !== null) {
    headers.Authorization = `Bearer ${options.token ?? env.CHAOX_AUTH_TOKEN}`;
  }
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const req = new Request(`https://chaox.example.com${pathname}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  });
  const res = await handleRequest(req, env);
  const text = await res.text();
  return {
    status: res.status,
    data: text ? (JSON.parse(text) as Record<string, unknown>) : {}
  };
}

test("serves /health without auth and enforces Bearer token on protected routes", async () => {
  const env = makeEnv();
  const health = await callJson(env, "/health", { token: null });
  assert.equal(health.status, 200);
  assert.equal(health.data.status, "ok");
  assert.equal(health.data.schemaVersion, SCHEMA_VERSION);

  const unauth = await callJson(env, "/mcp", {
    method: "POST",
    token: "wrong-token",
    body: { jsonrpc: "2.0", id: 1, method: "tools/list" }
  });
  assert.equal(unauth.status, 401);
});

test("supports full SX + BX snapshot upload, MCP tools/resources/prompts, optimistic overlay, and ack drain", async () => {
  const env = makeEnv();
  const today = new Date().toISOString().slice(0, 10);

  const sxSnap = await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "1.0",
      permission: "appendOnly",
      capabilities: ["catalog", "summary", "record_expense", "record_income"],
      catalog: {
        summaryCurrency: "CNY",
        projects: [{ name: "Daily Meals", supportsExpense: true, supportsIncome: false }],
        tags: ["Dining"]
      },
      summary: {
        generatedAt: "2026-11-21T10:00:00.000Z",
        summaryCurrency: "CNY",
        expense: {
          today: { period: "today", mode: "expense", currency: "CNY", netTotal: 60.1, recordCount: 2 }
        }
      }
    }
  });
  assert.equal(sxSnap.status, 200);

  const bxSnap = await callJson(env, "/sync/bx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.bx",
      appVersion: "1.0",
      permission: "appendOnly",
      capabilities: ["catalog", "summary", "record_food", "record_skin", "record_toilet"],
      catalog: {
        mealTypes: ["breakfast", "lunch", "dinner", "snack"],
        skinProducts: ["sunscreen", "moisturizer", "bodyLotion", "medicine", "other"]
      },
      summary: {
        today: {
          date: today,
          totalCalories: 400,
          unknownCaloriesCount: 0,
          mealCount: 1,
          skinCount: 0,
          bowelCount: 0,
          urinationCount: 0,
          toiletCount: 0
        },
        days: []
      }
    }
  });
  assert.equal(bxSnap.status, 200);

  const initRes = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }
  });
  const initResult = initRes.data.result as { instructions: string };
  assert.match(initResult.instructions, /CHAOX Agent Protocol/);

  const toolsRes = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 2, method: "tools/list" }
  });
  const tools = (toolsRes.data.result as { tools: Array<{ name: string }> }).tools;
  assert.equal(tools.length, 88);

  const skillRes = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 3,
      method: "resources/read",
      params: { uri: "chaox://guide/skill" }
    }
  });
  const contents = (skillRes.data.result as { contents: Array<{ text: string }> }).contents;
  assert.match(contents[0].text, /sx_record_expense/);

  const promptRes = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 4,
      method: "prompts/get",
      params: { name: "log_meal_photo", arguments: { amount: 39.9 } }
    }
  });
  const messages = (promptRes.data.result as { messages: Array<{ content: { text: string } }> }).messages;
  const mealPrompt = messages[0].content.text;
  assert.match(mealPrompt, /39\.9/);
  assert.match(mealPrompt, /payment time to sx_record_expense/);
  assert.match(mealPrompt, /eating time to bx_record_food/);
  assert.match(mealPrompt, /Ask for missing event times or defer the affected write/);
  assert.match(mealPrompt, /Beijing time \(Asia\/Shanghai\).*label it pending/);

  const sxWrite = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "sx_record_expense",
        arguments: {
          amount: 39.9,
          projectName: "daily meals",
          tags: [],
          note: "Meituan salad",
          requestId: "meal-worker-1"
        }
      }
    }
  });
  const sxWriteParsed = JSON.parse(
    ((sxWrite.data.result as { content: Array<{ text: string }> }).content[0]).text
  ) as { queued: boolean; normalizedPayload: { projectName: string; tags: string[] } };
  assert.equal(sxWriteParsed.queued, true);
  assert.equal(sxWriteParsed.normalizedPayload.projectName, "Daily Meals");
  assert.deepEqual(sxWriteParsed.normalizedPayload.tags, []);

  const bxWrite = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "bx_record_food",
        arguments: {
          name: "Chicken salad",
          calories: 420,
          requestId: "meal-worker-1-food"
        }
      }
    }
  });
  assert.equal((bxWrite.data.result as { isError?: boolean }).isError, undefined);

  const sxSummary = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "sx_get_summary", arguments: { period: "today" } }
    }
  });
  const sxSummaryParsed = JSON.parse(
    ((sxSummary.data.result as { content: Array<{ text: string }> }).content[0]).text
  ) as { optimisticOverlay: { pendingInboxCount: number; optimisticSameCurrencyTotal: number } };
  assert.equal(sxSummaryParsed.optimisticOverlay.pendingInboxCount, 1);
  assert.equal(sxSummaryParsed.optimisticOverlay.optimisticSameCurrencyTotal, 100);

  const inboxPull = await callJson(env, "/sync/sx/inbox");
  const envelopes = inboxPull.data.envelopes as Array<{ requestId: string; op: string }>;
  assert.equal(envelopes.length, 1);
  assert.equal(envelopes[0].requestId, "meal-worker-1");

  const ackRes = await callJson(env, "/sync/sx/ack", {
    method: "POST",
    body: {
      receipts: [
        {
          schemaVersion: SCHEMA_VERSION,
          requestId: "meal-worker-1",
          app: "sx",
          op: "record_expense",
          status: "applied",
          processedAt: "2026-11-21T12:10:00.000Z",
          recordId: "101",
          summary: "Daily Meals 39.9 CNY"
        }
      ]
    }
  });
  assert.equal(ackRes.status, 200);
  assert.equal(ackRes.data.ackedCount, 1);

  const inboxAfterAck = await callJson(env, "/sync/sx/inbox");
  assert.equal((inboxAfterAck.data.envelopes as unknown[]).length, 0);

  const syncStatus = await callJson(env, "/sync/sx/status");
  assert.equal(syncStatus.data.pendingInboxCount, 0);
  assert.equal((syncStatus.data.recentReceipts as Array<{ status: string }>)[0].status, "applied");
});

test("preserves snapshot when updating permission to readOnly and blocks writes", async () => {
  const env = makeEnv();
  await callJson(env, "/sync/bx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.bx",
      appVersion: "1.0",
      permission: "appendOnly",
      capabilities: ["summary", "record_food"],
      catalog: { skinProducts: ["sunscreen", "moisturizer", "bodyLotion", "medicine", "other"] },
      summary: { today: { date: "2026-11-21", totalCalories: 500 }, days: [] }
    }
  });

  // Update permission without re-sending catalog/summary.
  await callJson(env, "/sync/bx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.bx",
      appVersion: "1.0",
      permission: "readOnly",
      capabilities: ["summary"]
    }
  });

  const summary = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "bx_get_summary", arguments: { date: "2026-11-21" } }
    }
  });
  const parsedSummary = JSON.parse(
    ((summary.data.result as { content: Array<{ text: string }> }).content[0]).text
  ) as { committedDay: { totalCalories: number } };
  assert.equal(parsedSummary.committedDay.totalCalories, 500);

  const writeBlocked = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "bx_record_food", arguments: { name: "Apple" } }
    }
  });
  assert.equal((writeBlocked.data.result as { isError?: boolean }).isError, true);
});

test("supports full BX sleep/workouts/food/skin/toilet reads, CRUD, workout Health guard, and domain gating", async () => {
  const env = makeEnv();
  const workoutId = "11111111-1111-1111-1111-111111111111";
  const fixedWorkoutId = "22222222-2222-2222-2222-222222222222";
  const entryId = "33333333-3333-3333-3333-333333333333";
  const foodId = "44444444-4444-4444-4444-444444444444";

  await callJson(env, "/sync/bx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.bx",
      appVersion: "1.1",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: false,
        allowedDomains: ["sleep", "workouts", "food", "skin", "toilet"],
        consentAcknowledged: true
      },
      capabilities: ["sleep", "workouts", "food", "skin", "toilet"],
      catalog: {
        mealTypes: ["breakfast", "lunch", "dinner", "snack"],
        skinProducts: ["sunscreen", "moisturizer", "bodyLotion", "medicine", "other"]
      },
      summary: { today: { date: "2026-11-22", mealCount: 1 }, days: [] },
      datasets: {
        sleep: [
          {
            day: "2026-11-22",
            start: "2026-11-21T23:30:00Z",
            end: "2026-11-22T07:10:00Z",
            asleepMinutes: 430,
            inBedMinutes: 460,
            stagesMinutes: { core: 260, deep: 90, rem: 80 },
            source: "appleHealth",
            readOnly: true
          }
        ],
        exercises: [
          {
            id: "55555555-5555-5555-5555-555555555555",
            key: "latPulldown",
            nameZh: "高位下拉",
            nameEn: "Lat Pulldown",
            aliases: ["pulldown"],
            group: "back",
            equipment: ["cableMachine"]
          }
        ],
        workouts: [
          {
            id: workoutId,
            source: "healthKit",
            start: "2026-11-22T09:00:00Z",
            end: "2026-11-22T10:00:00Z",
            durationMinutes: 60,
            activeEnergyKcal: 340,
            averageHeartRate: 132,
            healthActivityName: "other",
            effectiveActivityName: "other",
            canChooseType: true,
            frameReadOnly: true,
            exercises: [
              {
                entryId,
                workoutId,
                exerciseId: "55555555-5555-5555-5555-555555555555",
                exerciseKey: "latPulldown",
                nameZh: "高位下拉",
                nameEn: "Lat Pulldown",
                muscleGroup: "back",
                equipment: ["cableMachine"],
                position: 0,
                setGroups: [{ reps: 12, sets: 3, weightKg: 45 }]
              }
            ]
          },
          {
            id: fixedWorkoutId,
            source: "healthKit",
            start: "2026-11-21T08:00:00Z",
            end: "2026-11-21T08:40:00Z",
            durationMinutes: 40,
            healthActivityName: "running",
            effectiveActivityName: "running",
            canChooseType: false,
            frameReadOnly: true,
            exercises: []
          }
        ],
        food: [
          { id: foodId, eatenAt: "2026-11-22T08:00:00Z", meal: "breakfast", name: "Oats", calories: 320 }
        ],
        skin: [],
        toilet: []
      }
    }
  });

  const sleepRes = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "bx_list_sleep", arguments: {} } }
  });
  const sleepData = JSON.parse(((sleepRes.data.result as { content: Array<{ text: string }> }).content[0]).text);
  assert.equal(sleepData.readOnly, true);
  assert.equal(sleepData.items.length, 1);
  assert.equal(sleepData.items[0].asleepMinutes, 430);

  // Adding workout exercise works; deleting food fails because allowDelete is false.
  const addEx = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "bx_add_workout_exercise",
        arguments: {
          workoutId,
          exercise: "latPulldown",
          setGroups: [{ reps: 10, sets: 4, weightKg: 50 }]
        }
      }
    }
  });
  assert.equal((addEx.data.result as { isError?: boolean }).isError, undefined);

  // Updating fixed Apple Health workout type must be rejected early.
  const badType = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: {
        name: "bx_update_workout_type",
        arguments: { workoutId: fixedWorkoutId, activityType: "traditionalStrengthTraining" }
      }
    }
  });
  assert.equal((badType.data.result as { isError?: boolean }).isError, true);

  // Deleting food when allowDelete === false is blocked.
  const blockedDelete = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 23, method: "tools/call", params: { name: "bx_delete_food", arguments: { id: foodId } } }
  });
  assert.equal((blockedDelete.data.result as { isError?: boolean }).isError, true);

  // Disable sleep domain on next snapshot -> server deletes sleep dataset row and rejects bx_list_sleep.
  await callJson(env, "/sync/bx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.bx",
      appVersion: "1.1",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
        allowedDomains: ["workouts", "food", "skin", "toilet"],
        consentAcknowledged: true
      },
      capabilities: ["workouts", "food", "skin", "toilet"]
    }
  });

  const sleepBlocked = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 24, method: "tools/call", params: { name: "bx_list_sleep", arguments: {} } }
  });
  assert.equal((sleepBlocked.data.result as { isError?: boolean }).isError, true);

  const allowedDelete = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 25, method: "tools/call", params: { name: "bx_delete_food", arguments: { id: foodId } } }
  });
  assert.equal((allowedDelete.data.result as { isError?: boolean }).isError, undefined);
});

test("enforces SX project child lock on delete, full CRUD, and wipes app data completely on DELETE /sync/:app/data", async () => {
  const env = makeEnv();
  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "1.1",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
        allowedDomains: ["projects", "expenses", "incomes", "tags", "slogans"],
        consentAcknowledged: true
      },
      capabilities: ["projects", "expenses", "incomes", "tags", "slogans"],
      catalog: {
        summaryCurrency: "CNY",
        supportedCurrencies: ["CNY", "USD"],
        projects: [{ id: "1", name: "Food", supportsExpense: true, supportsIncome: false }]
      },
      summary: { summaryCurrency: "CNY", expense: {}, income: {} },
      datasets: {
        projects: [
          {
            id: 1,
            name: "Food",
            price: 0,
            currency: "CNY",
            cycle: "irregular",
            priceType: "floating",
            projectType: "nonRenewal",
            cashFlowSides: "expenseOnly",
            supportsExpense: true,
            supportsIncome: false,
            startDate: "2026-01-01T00:00:00Z",
            isAutoRenew: false,
            notes: "",
            expenseCount: 2,
            incomeCount: 0,
            credentialLinkCount: 0,
            deletable: false
          }
        ],
        expenses: [
          {
            id: 10,
            projectId: 1,
            projectName: "Food",
            amount: 42,
            netAmount: 42,
            refundTotal: 0,
            currency: "CNY",
            tags: ["Dining"],
            notes: "Lunch",
            paidAt: "2026-11-22T04:00:00Z"
          }
        ],
        incomes: [],
        tags: [{ id: 5, name: "Dining", expenseCount: 1, incomeCount: 0 }],
        slogans: []
      }
    }
  });

  // Project with expenses cannot be deleted.
  const delProj = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 30, method: "tools/call", params: { name: "sx_delete_project", arguments: { id: 1 } } }
  });
  assert.equal((delProj.data.result as { isError?: boolean }).isError, true);

  // Updating expense queues cleanly and overlays list.
  const updExp = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "sx_update_expense", arguments: { id: 10, amount: 48 } } }
  });
  assert.equal((updExp.data.result as { isError?: boolean }).isError, undefined);

  const listExp = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 32, method: "tools/call", params: { name: "sx_list_expenses", arguments: {} } }
  });
  const listExpData = JSON.parse(((listExp.data.result as { content: Array<{ text: string }> }).content[0]).text);
  assert.equal(listExpData.items[0].amount, 48);
  assert.equal(listExpData.items[0].pendingStatus, "queued_update");

  // Complete cloud data wipe removes app_state, app_dataset, inbox, receipts for sx.
  const wipe = await callJson(env, "/sync/sx/data", { method: "DELETE" });
  assert.equal(wipe.status, 200);
  assert.equal(wipe.data.wiped, true);

  const statusAfter = await callJson(env, "/sync/sx/status");
  assert.equal(statusAfter.data.configured, false);
  assert.equal(statusAfter.data.pendingInboxCount, 0);

  const readAfterWipe = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 33, method: "tools/call", params: { name: "sx_list_expenses", arguments: {} } }
  });
  assert.equal((readAfterWipe.data.result as { isError?: boolean }).isError, true);
});

test("enforces SX opt-in credentials scope and supports non-secret credential/link CRUD", async () => {
  const env = makeEnv();
  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "1.2",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
        allowedDomains: ["projects", "expenses", "incomes", "tags", "slogans"],
        consentAcknowledged: true
      },
      capabilities: ["projects", "expenses", "incomes", "tags", "slogans", "credentials"],
      catalog: {
        summaryCurrency: "CNY",
        supportedCurrencies: ["CNY"],
        projects: [{ id: "1", name: "Cloud", supportsExpense: true, supportsIncome: false }]
      },
      summary: { summaryCurrency: "CNY", expense: {}, income: {} },
      datasets: { projects: [], expenses: [], incomes: [], tags: [], slogans: [] }
    }
  });

  // Disabled by default: reading or creating credentials, or attaching credentialId, must fail.
  const listBlocked = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 40, method: "tools/call", params: { name: "sx_list_credentials", arguments: {} } }
  });
  assert.equal((listBlocked.data.result as { isError?: boolean }).isError, true);

  const createBlocked = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 41,
      method: "tools/call",
      params: { name: "sx_create_credential", arguments: { username: "alice@example.com" } }
    }
  });
  assert.equal((createBlocked.data.result as { isError?: boolean }).isError, true);

  const attachBlocked = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 42,
      method: "tools/call",
      params: { name: "sx_record_expense", arguments: { amount: 25, projectName: "Cloud", credentialId: 7 } }
    }
  });
  assert.equal((attachBlocked.data.result as { isError?: boolean }).isError, true);

  // Enable 'credentials' domain -> reads, CRUD, links, and expense credentialId work.
  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "1.2",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
        allowedDomains: ["projects", "expenses", "incomes", "tags", "slogans", "credentials"],
        consentAcknowledged: true
      },
      capabilities: ["projects", "expenses", "incomes", "tags", "slogans", "credentials"],
      datasets: {
        credentials: [
          {
            id: 7,
            username: "alice@example.com",
            type: "Login",
            website: "cloud.example",
            issuer: "",
            linkCount: 1,
            links: [
              {
                projectId: 1,
                projectName: "Cloud",
                startDate: "2026-11-01T00:00:00Z",
                hasStartDate: true,
                isAutoRenew: true,
                renewalHour: 9,
                renewalWeekdays: 127
              }
            ]
          }
        ]
      }
    }
  });

  const listAllowed = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 43, method: "tools/call", params: { name: "sx_list_credentials", arguments: {} } }
  });
  const parsedCreds = JSON.parse(((listAllowed.data.result as { content: Array<{ text: string }> }).content[0]).text);
  assert.equal(parsedCreds.secretsRedacted, true);
  assert.equal(parsedCreds.items[0].username, "alice@example.com");

  const updLink = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 44,
      method: "tools/call",
      params: { name: "sx_update_credential_link", arguments: { credentialId: 7, projectId: 1, renewalHour: 10 } }
    }
  });
  assert.equal((updLink.data.result as { isError?: boolean }).isError, undefined);

  const recWithCred = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 45,
      method: "tools/call",
      params: { name: "sx_record_expense", arguments: { amount: 25, projectName: "Cloud", credentialId: 7 } }
    }
  });
  assert.equal((recWithCred.data.result as { isError?: boolean }).isError, undefined);
});

test("filters SX YYYY-MM-DD queries by device timeZoneIdentifier and localDate across UTC midnight boundaries", async () => {
  const env = makeEnv();
  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "0.1.1",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: false,
        allowedDomains: ["projects", "expenses", "incomes", "tags", "slogans"],
        consentAcknowledged: true
      },
      capabilities: ["projects", "expenses", "incomes", "tags", "slogans"],
      catalog: {
        timeZoneIdentifier: "Asia/Shanghai",
        summaryCurrency: "CNY",
        supportedCurrencies: ["CNY", "USD"],
        projects: [
          { name: "Spaceship", currency: "USD", type: "nonRenewal", cycle: "irregular", supportsExpense: true, supportsIncome: false },
          { name: "EatingDrinkingOut", currency: "CNY", type: "nonRenewal", cycle: "irregular", supportsExpense: true, supportsIncome: false }
        ],
        tags: ["Domains", "Lunch"]
      },
      summary: { timeZoneIdentifier: "Asia/Shanghai", summaryCurrency: "CNY", expense: {}, income: {} },
      datasets: {
        projects: [
          {
            id: 81,
            name: "Spaceship",
            price: 0,
            currency: "USD",
            cycle: "irregular",
            priceType: "floating",
            projectType: "nonRenewal",
            cashFlowSides: "expenseOnly",
            supportsExpense: true,
            supportsIncome: false,
            startDate: "2026-11-22T04:08:10Z",
            isAutoRenew: false,
            notes: "",
            expenseCount: 1,
            incomeCount: 0,
            credentialLinkCount: 0,
            deletable: false
          },
          {
            id: 47,
            name: "EatingDrinkingOut",
            price: 0,
            currency: "CNY",
            cycle: "irregular",
            priceType: "floating",
            projectType: "nonRenewal",
            cashFlowSides: "expenseOnly",
            supportsExpense: true,
            supportsIncome: false,
            startDate: "2026-08-25T00:23:12Z",
            isAutoRenew: false,
            notes: "",
            expenseCount: 2,
            incomeCount: 0,
            credentialLinkCount: 0,
            deletable: false
          }
        ],
        expenses: [
          {
            id: 698,
            projectId: 81,
            projectName: "Spaceship",
            amount: 10.98,
            netAmount: 10.98,
            refundTotal: 0,
            currency: "USD",
            tags: ["Domains"],
            notes: "New domain",
            paidAt: "2026-11-20T16:00:00Z",
            localDate: "2026-11-21"
          },
          {
            id: 6980,
            projectId: 81,
            projectName: "Spaceship",
            amount: 10.98,
            netAmount: 10.98,
            refundTotal: 0,
            currency: "USD",
            tags: ["Domains"],
            notes: "Fallback without localDate",
            paidAt: "2026-11-20T16:00:00Z"
          },
          {
            id: 695,
            projectId: 4,
            projectName: "iCloud+ 200GB",
            amount: 21,
            netAmount: 21,
            refundTotal: 0,
            currency: "CNY",
            tags: ["iCloud"],
            notes: "05:00 BJT is Nov 22",
            paidAt: "2026-11-21T21:00:00Z"
          },
          {
            id: 699,
            projectId: 47,
            projectName: "EatingDrinkingOut",
            amount: 14,
            netAmount: 14,
            refundTotal: 0,
            currency: "CNY",
            tags: ["Lunch"],
            notes: "Noodles",
            paidAt: "2026-11-22T04:25:00Z",
            localDate: "2026-11-22"
          },
          {
            id: 700,
            projectId: 47,
            projectName: "EatingDrinkingOut",
            amount: 18.5,
            netAmount: 18.5,
            refundTotal: 0,
            currency: "CNY",
            tags: ["Lunch"],
            notes: "Salad",
            paidAt: "2026-11-22T04:25:00Z",
            localDate: "2026-11-22"
          }
        ],
        incomes: [],
        tags: [],
        slogans: []
      }
    }
  });

  // Pending inbox item created with +08:00 offset at BJT midnight must also match 2026-11-21.
  await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 49,
      method: "tools/call",
      params: {
        name: "sx_record_expense",
        arguments: {
          amount: 1.99,
          currency: "USD",
          projectName: "Spaceship",
          date: "2026-11-21T00:00:00+08:00",
          requestId: "bjt-midnight-pending"
        }
      }
    }
  });

  const nov21Res = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 50,
      method: "tools/call",
      params: { name: "sx_list_expenses", arguments: { from: "2026-11-21", to: "2026-11-21" } }
    }
  });
  const nov21Data = JSON.parse(((nov21Res.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    items: Array<{ id: number; pendingStatus?: string; notes: string }>
  };
  assert.deepEqual(
    nov21Data.items.map((item) => item.id).sort((a, b) => a - b),
    [-1, 698, 6980]
  );

  const nov20Res = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 51,
      method: "tools/call",
      params: { name: "sx_list_expenses", arguments: { from: "2026-11-20", to: "2026-11-20" } }
    }
  });
  const nov20Data = JSON.parse(((nov20Res.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    items: Array<{ id: number }>
  };
  assert.equal(nov20Data.items.length, 0);

  const nov22Res = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 52,
      method: "tools/call",
      params: { name: "sx_list_expenses", arguments: { from: "2026-11-22", to: "2026-11-22" } }
    }
  });
  const nov22Data = JSON.parse(((nov22Res.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    items: Array<{ id: number }>
  };
  assert.deepEqual(
    nov22Data.items.map((item) => item.id).sort((a, b) => a - b),
    [695, 699, 700]
  );
});

test("queues same-batch SX create_project, create_tag, create_credential(projectName), and record_expense in insertion order", async () => {
  const env = makeEnv();
  const snapRes = await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "0.1.1",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
        allowedDomains: ["projects", "expenses", "incomes", "tags", "slogans", "credentials"],
        consentAcknowledged: true
      },
      capabilities: ["catalog", "summary", "projects", "expenses", "tags", "credentials", "crud"],
      catalog: {
        timeZoneIdentifier: "Asia/Shanghai",
        summaryCurrency: "CNY",
        supportedCurrencies: ["CNY", "USD"],
        projects: [{ id: "1", name: "Existing", currency: "CNY", supportsExpense: true, supportsIncome: true }],
        tags: ["ExistingTag"]
      },
      datasets: {
        projects: [],
        expenses: [],
        incomes: [],
        tags: [],
        slogans: [],
        credentials: []
      }
    }
  });
  assert.equal(snapRes.status, 200);

  const createProj = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 60,
      method: "tools/call",
      params: {
        name: "sx_create_project",
        arguments: {
          name: "NewDomain",
          currency: "USD",
          projectType: "nonRenewal",
          cycle: "irregular",
          cashFlowSides: "expenseOnly",
          requestId: "zzz-step-1-project"
        }
      }
    }
  });
  assert.notEqual((createProj.data.result as { isError?: boolean }).isError, true);

  const createTag = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 61,
      method: "tools/call",
      params: {
        name: "sx_create_tag",
        arguments: {
          name: "Registrar",
          requestId: "mmm-step-2-tag"
        }
      }
    }
  });
  assert.notEqual((createTag.data.result as { isError?: boolean }).isError, true);

  const createCred = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 62,
      method: "tools/call",
      params: {
        name: "sx_create_credential",
        arguments: {
          username: "dns@newdomain.test",
          website: "newdomain.example",
          type: "Login",
          issuer: "NewDomain",
          projectName: "newdomain",
          startDate: "2026-11-21T00:00:00Z",
          requestId: "kkk-step-3-cred"
        }
      }
    }
  });
  assert.notEqual((createCred.data.result as { isError?: boolean }).isError, true);

  const recordExp = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 63,
      method: "tools/call",
      params: {
        name: "sx_record_expense",
        arguments: {
          projectName: "newdomain",
          amount: 10.98,
          currency: "USD",
          tags: ["Registrar"],
          date: "2026-11-20T16:00:00Z",
          requestId: "aaa-step-4-expense"
        }
      }
    }
  });
  assert.notEqual((recordExp.data.result as { isError?: boolean }).isError, true);

  // Enforcing queued project's cashFlowSides must reject income against an expenseOnly queued project.
  const badIncome = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 64,
      method: "tools/call",
      params: {
        name: "sx_record_income",
        arguments: {
          projectName: "NewDomain",
          amount: 5,
          currency: "USD",
          requestId: "bbb-invalid-income"
        }
      }
    }
  });
  assert.equal((badIncome.data.result as { isError?: boolean }).isError, true);

  // Pin identical created_at across all 4 rows so ORDER BY created_at ASC, rowid ASC proves insertion order.
  env.DB.prepare("UPDATE inbox SET created_at = '2026-11-22T06:00:00.000Z' WHERE app = 'sx'").run();

  const inboxRes = await callJson(env, "/sync/sx/inbox");
  assert.equal(inboxRes.status, 200);
  const envelopes = inboxRes.data.envelopes as Array<{ op: string; requestId: string; payload: Record<string, unknown> }>;
  assert.deepEqual(
    envelopes.map((e) => e.op),
    ["create_project", "create_tag", "create_credential", "record_expense"]
  );
  assert.equal(envelopes[2].payload.projectName, "NewDomain");
  assert.equal(envelopes[3].payload.projectName, "NewDomain");

  const credsRes = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 65,
      method: "tools/call",
      params: { name: "sx_list_credentials", arguments: {} }
    }
  });
  const credsData = JSON.parse(((credsRes.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    items: Array<{
      username: string;
      linkCount: number;
      links: Array<{ projectName: string; hasStartDate: boolean }>;
    }>
  };
  assert.equal(credsData.items.length, 1);
  assert.equal(credsData.items[0].username, "dns@newdomain.test");
  assert.equal(credsData.items[0].linkCount, 1);
  assert.equal(credsData.items[0].links.length, 1);
  assert.equal(credsData.items[0].links[0].projectName, "NewDomain");
  assert.equal(credsData.items[0].links[0].hasStartDate, true);
});

test("exposes complete SX MCP tool & property descriptions and fieldGuide in sx_get_catalog", async () => {
  const env = makeEnv();
  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "0.1.1",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
        allowedDomains: ["projects", "expenses", "incomes", "tags", "slogans", "credentials"],
        consentAcknowledged: true
      },
      capabilities: ["catalog", "summary", "projects", "expenses", "incomes", "tags", "slogans", "credentials"],
      catalog: {
        timeZoneIdentifier: "Asia/Shanghai",
        summaryCurrency: "CNY",
        supportedCurrencies: ["CNY", "USD"],
        projects: [{ name: "EatingDrinkingOut", currency: "CNY", supportsExpense: true, supportsIncome: false }],
        tags: ["Lunch"],
        rules: [
          "Expenses use local calendar date + 24-hour clock precision, displayed as YYYY-MM-DD-HH where the trailing two digits are the 00-23 local hour (never minutes or an index; 00 means midnight or hour unknown).",
          "Omit currency to inherit the project's default currency."
        ]
      },
      summary: { timeZoneIdentifier: "Asia/Shanghai", summaryCurrency: "CNY", expense: {}, income: {} }
    }
  });

  const toolsRes = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 70, method: "tools/list" }
  });
  const tools = (
    toolsRes.data.result as {
      tools: Array<{
        name: string;
        description?: string;
        inputSchema?: { properties?: Record<string, { description?: string }> };
      }>;
    }
  ).tools;
  assert.equal(tools.length, 88);

  const sxTools = tools.filter((t) => t.name.startsWith("sx_"));
  assert.ok(sxTools.length >= 25);
  for (const tool of sxTools) {
    assert.ok(tool.description && tool.description.trim().length > 15, `Missing description on ${tool.name}`);
  }

  const toolsRequiringFullPropertyDocs = [
    "sx_list_expenses",
    "sx_record_expense",
    "sx_update_expense",
    "sx_record_refund",
    "sx_list_incomes",
    "sx_record_income",
    "sx_update_income",
    "sx_create_project",
    "sx_update_project",
    "sx_create_slogan",
    "sx_create_credential",
    "sx_link_credential",
    "sx_update_credential_link"
  ];
  for (const toolName of toolsRequiringFullPropertyDocs) {
    const tool = tools.find((t) => t.name === toolName);
    assert.ok(tool, `Missing tool ${toolName}`);
    const props = tool.inputSchema?.properties ?? {};
    for (const [propName, propSchema] of Object.entries(props)) {
      assert.ok(
        typeof propSchema.description === "string" && propSchema.description.trim().length > 0,
        `Missing property description on ${toolName}.${propName}`
      );
    }
  }

  const recordExpense = tools.find((t) => t.name === "sx_record_expense");
  assert.ok(recordExpense?.inputSchema?.properties?.hour);
  assert.ok(recordExpense?.inputSchema?.properties?.skipCredential);
  assert.match(recordExpense.description ?? "", /YYYY-MM-DD-HH/);
  assert.match(recordExpense.inputSchema?.properties?.hour?.description ?? "", /Use 0 for the midnight hour/);
  assert.match(recordExpense.description ?? "", /auto-binds.*1 linked credential/i);
  assert.match(recordExpense.description ?? "", /credentialSelectionRequired=true/);
  assert.match(recordExpense.description ?? "", /NEVER create a new credential/i);

  const recordIncome = tools.find((t) => t.name === "sx_record_income");
  assert.ok(recordIncome?.inputSchema?.properties?.skipCredential);
  assert.match(recordIncome?.description ?? "", /auto-binds.*1 linked credential/i);
  assert.match(recordIncome?.description ?? "", /NEVER create a new credential/i);

  const initRes = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 701, method: "initialize", params: {} }
  });
  const initInstructions = (initRes.data.result as { instructions: string }).instructions;
  assert.match(initInstructions, /auto-binds if the project has 1 linked credential/i);
  assert.match(initInstructions, /credentialSelectionRequired=true/);

  const skillRes = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 702, method: "resources/read", params: { uri: "chaox://guide/skill" } }
  });
  const skillText = (skillRes.data.result as { contents: Array<{ text: string }> }).contents[0].text;
  assert.match(skillText, /skipCredential/);
  assert.match(skillText, /Never auto-create credentials/);

  const catalogRes = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 71, method: "tools/call", params: { name: "sx_get_catalog", arguments: {} } }
  });
  const catalogData = JSON.parse(((catalogRes.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    rules?: string[];
    fieldGuide?: {
      expenseDisplayDateFormat?: string;
      expenseWriteFields?: { credentialId?: string; skipCredential?: string };
      commonPitfalls?: string[];
    };
  };
  assert.match(catalogData.fieldGuide?.expenseDisplayDateFormat ?? "", /YYYY-MM-DD-HH/);
  assert.equal(catalogData.rules?.length, 2);
  assert.match(catalogData.rules?.[0] ?? "", /use 00 only for a known payment in the midnight hour/);
  assert.equal(catalogData.rules?.[1], "Omit currency to inherit the project's default currency.");
  assert.match(catalogData.fieldGuide?.expenseWriteFields?.credentialId ?? "", /1 linked credential/i);
  assert.ok(catalogData.fieldGuide?.expenseWriteFields?.skipCredential);
  assert.ok((catalogData.fieldGuide?.commonPitfalls?.length ?? 0) >= 5);
  assert.ok(
    catalogData.fieldGuide?.commonPitfalls?.some((p) => /Credential binding rule/i.test(p))
  );
});

test("resolves SX expense hour formats in device timezone, accepts note/notes alias, and enriches sx_list_expenses", async () => {
  const env = makeEnv();
  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "0.1.2",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: false,
        allowedDomains: ["projects", "expenses", "incomes", "tags", "slogans"],
        consentAcknowledged: true
      },
      capabilities: ["catalog", "summary", "projects", "expenses", "tags"],
      catalog: {
        timeZoneIdentifier: "Asia/Shanghai",
        summaryCurrency: "CNY",
        supportedCurrencies: ["CNY", "USD"],
        projects: [{ name: "EatingDrinkingOut", currency: "CNY", supportsExpense: true, supportsIncome: false }],
        tags: ["Lunch"]
      },
      summary: { timeZoneIdentifier: "Asia/Shanghai", summaryCurrency: "CNY", expense: {}, income: {} },
      datasets: {
        expenses: [
          {
            id: 10,
            projectId: 1,
            projectName: "EatingDrinkingOut",
            amount: 21,
            netAmount: 21,
            refundTotal: 0,
            currency: "CNY",
            tags: ["Breakfast"],
            notes: "Panini",
            paidAt: "2026-11-21T01:00:00Z"
          }
        ]
      }
    }
  });

  // 1) Bare YYYY-MM-DD resolves to local 00:00 in Asia/Shanghai, NOT T12:00:00Z (20:00 BJT).
  const bareRes = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 80,
      method: "tools/call",
      params: {
        name: "sx_record_expense",
        arguments: {
          amount: 10.98,
          currency: "USD",
          projectName: "EatingDrinkingOut",
          date: "2026-11-21",
          requestId: "tz-bare-day"
        }
      }
    }
  });
  const bareData = JSON.parse(((bareRes.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    normalizedPayload: Record<string, unknown>;
    resolvedLocalTime: { localDate: string; localHour: number; displayDate: string };
  };
  assert.equal(bareData.normalizedPayload.date, "2026-11-20T16:00:00.000Z");
  assert.equal(bareData.resolvedLocalTime.localDate, "2026-11-21");
  assert.equal(bareData.resolvedLocalTime.localHour, 0);
  assert.equal(bareData.resolvedLocalTime.displayDate, "2026-11-21-00");

  // 2) YYYY-MM-DD + explicit hour + notes alias produces canonical ISO & note without leaking extra payload keys.
  const hourRes = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 81,
      method: "tools/call",
      params: {
        name: "sx_record_expense",
        arguments: {
          amount: 18.5,
          projectName: "EatingDrinkingOut",
          date: "2026-11-22",
          hour: 12,
          notes: "Salad via notes alias",
          requestId: "tz-date-hour"
        }
      }
    }
  });
  const hourData = JSON.parse(((hourRes.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    normalizedPayload: Record<string, unknown>;
    resolvedLocalTime: { localDate: string; localHour: number; displayDate: string };
  };
  assert.equal(hourData.normalizedPayload.date, "2026-11-22T04:00:00.000Z");
  assert.equal(hourData.normalizedPayload.note, "Salad via notes alias");
  assert.equal(hourData.normalizedPayload.hour, undefined);
  assert.equal(hourData.normalizedPayload.notes, undefined);
  assert.equal(hourData.resolvedLocalTime.displayDate, "2026-11-22-12");

  // 3) SX display format YYYY-MM-DD-HH parses cleanly.
  const displayRes = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 82,
      method: "tools/call",
      params: {
        name: "sx_record_expense",
        arguments: {
          amount: 21,
          projectName: "EatingDrinkingOut",
          date: "2026-11-22-09",
          requestId: "tz-display-fmt"
        }
      }
    }
  });
  const displayData = JSON.parse(((displayRes.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    normalizedPayload: Record<string, unknown>;
    resolvedLocalTime: { localHour: number; displayDate: string };
  };
  assert.equal(displayData.normalizedPayload.date, "2026-11-22T01:00:00.000Z");
  assert.equal(displayData.resolvedLocalTime.localHour, 9);
  assert.equal(displayData.resolvedLocalTime.displayDate, "2026-11-22-09");

  // 4) Naive local YYYY-MM-DD HH:mm interprets in Asia/Shanghai.
  const localRes = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 83,
      method: "tools/call",
      params: {
        name: "sx_record_expense",
        arguments: {
          amount: 14,
          projectName: "EatingDrinkingOut",
          date: "2026-11-22 14:30",
          requestId: "tz-naive-local"
        }
      }
    }
  });
  const localData = JSON.parse(((localRes.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    normalizedPayload: Record<string, unknown>;
    resolvedLocalTime: { localHour: number; displayDate: string };
  };
  assert.equal(localData.normalizedPayload.date, "2026-11-22T06:30:00.000Z");
  assert.equal(localData.resolvedLocalTime.localHour, 14);
  assert.equal(localData.resolvedLocalTime.displayDate, "2026-11-22-14");

  // 5) Out-of-range hour is rejected.
  const badHour = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 84,
      method: "tools/call",
      params: {
        name: "sx_record_expense",
        arguments: { amount: 10, projectName: "EatingDrinkingOut", date: "2026-11-22", hour: 24 }
      }
    }
  });
  assert.equal((badHour.data.result as { isError?: boolean }).isError, true);

  // 6) Updating hour alone preserves existing snapshot expense's localDate; unknown ID rejects clearly.
  const updHour = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 85,
      method: "tools/call",
      params: {
        name: "sx_update_expense",
        arguments: { id: 10, hour: 15, requestId: "tz-upd-hour" }
      }
    }
  });
  const updHourData = JSON.parse(((updHour.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    normalizedPayload: Record<string, unknown>;
    resolvedLocalTime: { localDate: string; localHour: number; displayDate: string };
  };
  assert.equal(updHourData.normalizedPayload.date, "2026-11-21T07:00:00.000Z");
  assert.equal(updHourData.resolvedLocalTime.displayDate, "2026-11-21-15");

  const updUnknownHour = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 86,
      method: "tools/call",
      params: { name: "sx_update_expense", arguments: { id: 9999, hour: 15 } }
    }
  });
  assert.equal((updUnknownHour.data.result as { isError?: boolean }).isError, true);

  // 7) sx_list_expenses returns timeZoneIdentifier, localDate, localHour, and displayDate on overlaid & committed items.
  const listRes = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 87, method: "tools/call", params: { name: "sx_list_expenses", arguments: {} } }
  });
  const listData = JSON.parse(((listRes.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    timeZoneIdentifier: string | null;
    items: Array<{ id: number; localDate?: string; localHour?: number; displayDate?: string; notes: string }>;
  };
  assert.equal(listData.timeZoneIdentifier, "Asia/Shanghai");
  const existingUpdated = listData.items.find((item) => item.id === 10);
  assert.equal(existingUpdated?.localDate, "2026-11-21");
  assert.equal(existingUpdated?.localHour, 15);
  assert.equal(existingUpdated?.displayDate, "2026-11-21-15");
  const displayDates = new Set(listData.items.map((item) => item.displayDate));
  assert.ok(displayDates.has("2026-11-21-00"));
  assert.ok(displayDates.has("2026-11-22-12"));
  assert.ok(displayDates.has("2026-11-22-09"));
  assert.ok(displayDates.has("2026-11-22-14"));

  // 8) 'YYYY-MM-DD HH' and 'YYYY-MM-DDTHH' formats, sequential FIFO updates on same id, stringified '09' hour, and loud invalid-hour error.
  const spaceHourRes = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 88,
      method: "tools/call",
      params: {
        name: "sx_record_expense",
        arguments: {
          amount: 9.5,
          projectName: "EatingDrinkingOut",
          date: "2026-11-22 09",
          requestId: "tz-space-hour"
        }
      }
    }
  });
  const spaceHourData = JSON.parse(((spaceHourRes.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    normalizedPayload: Record<string, unknown>;
  };
  assert.equal(spaceHourData.normalizedPayload.date, "2026-11-22T01:00:00.000Z");

  const tHourRes = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 89,
      method: "tools/call",
      params: {
        name: "sx_record_expense",
        arguments: {
          amount: 9.5,
          projectName: "EatingDrinkingOut",
          date: "2026-11-22T09",
          requestId: "tz-t-hour"
        }
      }
    }
  });
  const tHourData = JSON.parse(((tHourRes.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    normalizedPayload: Record<string, unknown>;
  };
  assert.equal(tHourData.normalizedPayload.date, "2026-11-22T01:00:00.000Z");

  const invalidHourStr = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 90,
      method: "tools/call",
      params: {
        name: "sx_record_expense",
        arguments: { amount: 10, projectName: "EatingDrinkingOut", date: "2026-11-22", hour: "morning" }
      }
    }
  });
  assert.equal((invalidHourStr.data.result as { isError?: boolean }).isError, true);

  // Follow-up queued updates on existing id #10 before sync: date-only then hour:'09' execute FIFO and keep amount/currency/notes intact.
  const followUp1 = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 91,
      method: "tools/call",
      params: {
        name: "sx_update_expense",
        arguments: { id: 10, date: "2026-11-22", requestId: "tz-fifo-upd-1" }
      }
    }
  });
  assert.notEqual((followUp1.data.result as { isError?: boolean }).isError, true);

  const followUp2 = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 92,
      method: "tools/call",
      params: {
        name: "sx_update_expense",
        arguments: { id: 10, hour: "09", requestId: "tz-fifo-upd-2" }
      }
    }
  });
  assert.notEqual((followUp2.data.result as { isError?: boolean }).isError, true);
  const followUp2Data = JSON.parse(((followUp2.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    normalizedPayload: Record<string, unknown>;
    resolvedLocalTime: { displayDate: string };
  };
  assert.equal(followUp2Data.normalizedPayload.date, "2026-11-22T01:00:00.000Z");
  assert.equal(followUp2Data.resolvedLocalTime.displayDate, "2026-11-22-09");

  const listAfterFifo = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 93, method: "tools/call", params: { name: "sx_list_expenses", arguments: {} } }
  });
  const afterFifoData = JSON.parse(((listAfterFifo.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    items: Array<{ id: number; amount: number; currency: string; notes: string; displayDate?: string }>;
  };
  const item10AfterFifo = afterFifoData.items.find((item) => item.id === 10);
  assert.equal(item10AfterFifo?.displayDate, "2026-11-22-09");
  assert.equal(item10AfterFifo?.amount, 21);
  assert.equal(item10AfterFifo?.currency, "CNY");
  assert.equal(item10AfterFifo?.notes, "Panini");

  // 9) Single-digit hour/month/day formats stay in SX's timezone (no UTC fallback), and duplicate retries return canonical resolvedLocalTime.
  for (const [dateInput, expectedIso] of [
    ["2026-11-22 9:30", "2026-11-22T01:30:00.000Z"],
    ["2026-11-22-9", "2026-11-22T01:00:00.000Z"],
    ["2026-11-5", "2026-11-04T16:00:00.000Z"]
  ] as const) {
    const singleDigitRes = await callJson(env, "/mcp", {
      method: "POST",
      body: {
        jsonrpc: "2.0",
        id: 94,
        method: "tools/call",
        params: {
          name: "sx_record_expense",
          arguments: {
            amount: 8,
            projectName: "EatingDrinkingOut",
            date: dateInput,
            requestId: `single-${dateInput.replace(/[^a-z0-9]/gi, "-")}`
          }
        }
      }
    });
    const singleData = JSON.parse(((singleDigitRes.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
      normalizedPayload: { date: string };
    };
    assert.equal(singleData.normalizedPayload.date, expectedIso);
  }

  // Idempotent retry on 'tz-date-hour' (2026-11-22 12:00 BJT) must preserve the original resolvedLocalTime even if retry omits date.
  const retryRes = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 95,
      method: "tools/call",
      params: {
        name: "sx_record_expense",
        arguments: {
          amount: 18.5,
          projectName: "EatingDrinkingOut",
          requestId: "tz-date-hour"
        }
      }
    }
  });
  const retryData = JSON.parse(((retryRes.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    duplicateInInbox: boolean;
    resolvedLocalTime?: { displayDate: string };
  };
  assert.equal(retryData.duplicateInInbox, true);
  assert.equal(retryData.resolvedLocalTime?.displayDate, "2026-11-22-12");

  // Non-date update on legacy snapshot without timeZoneIdentifier preserves existing localDate.
  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "0.1.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: false,
        allowedDomains: ["projects", "expenses", "incomes", "tags", "slogans"],
        consentAcknowledged: true
      },
      capabilities: ["catalog", "expenses"],
      catalog: {
        summaryCurrency: "CNY",
        supportedCurrencies: ["CNY"],
        projects: [{ name: "EatingDrinkingOut", currency: "CNY", supportsExpense: true, supportsIncome: false }]
      },
      datasets: {
        expenses: [
          {
            id: 501,
            projectId: 1,
            projectName: "EatingDrinkingOut",
            amount: 10,
            netAmount: 10,
            refundTotal: 0,
            currency: "CNY",
            tags: [],
            notes: "",
            paidAt: "2026-11-20T16:00:00Z",
            localDate: "2026-11-21"
          }
        ]
      }
    }
  });
  await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 96,
      method: "tools/call",
      params: { name: "sx_update_expense", arguments: { id: 501, amount: 12, requestId: "legacy-amt-only" } }
    }
  });
  const legacyList = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 97, method: "tools/call", params: { name: "sx_list_expenses", arguments: {} } }
  });
  const legacyData = JSON.parse(((legacyList.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    items: Array<{ id: number; amount: number; localDate?: string }>;
  };
  const legacyItem = legacyData.items.find((i) => i.id === 501);
  assert.equal(legacyItem?.amount, 12);
  assert.equal(legacyItem?.localDate, "2026-11-21");
});

test("enforces SX summary period scoping, BX timezone-aware boundaries & recordedAt, and calories=0 updates", async () => {
  const env = makeEnv();
  const shanghaiParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const todayBjt = `${shanghaiParts.find((p) => p.type === "year")!.value}-${shanghaiParts.find((p) => p.type === "month")!.value}-${shanghaiParts.find((p) => p.type === "day")!.value}`;
  const currentYear = Number(todayBjt.slice(0, 4));
  const pastYearDate = `${currentYear - 1}-05-01-10`;

  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "1.2.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
        allowedDomains: ["projects", "expenses", "incomes", "tags"],
        consentAcknowledged: true
      },
      capabilities: ["catalog", "summary", "expenses"],
      catalog: {
        timeZoneIdentifier: "Asia/Shanghai",
        summaryCurrency: "CNY",
        supportedCurrencies: ["CNY", "USD"],
        projects: [
          { name: "EatingDrinkingOut", currency: "CNY", supportsExpense: true, supportsIncome: false },
          { name: "CloudSub", currency: "USD", supportsExpense: true, supportsIncome: false }
        ]
      },
      summary: {
        timeZoneIdentifier: "Asia/Shanghai",
        summaryCurrency: "CNY",
        expense: {
          today: { period: "today", mode: "expense", currency: "CNY", netTotal: 100, recordCount: 1 },
          month: { period: "month", mode: "expense", currency: "CNY", netTotal: 500, recordCount: 5 },
          allTime: { period: "allTime", mode: "expense", currency: "CNY", netTotal: 2000, recordCount: 20 }
        }
      },
      datasets: {
        expenses: [
          {
            id: 201,
            projectId: 1,
            projectName: "EatingDrinkingOut",
            amount: 40,
            netAmount: 40,
            refundTotal: 0,
            currency: "CNY",
            tags: [],
            notes: "Breakfast",
            paidAt: `${todayBjt}T01:00:00.000Z`,
            localDate: todayBjt
          }
        ]
      }
    }
  });

  // 1) Queue backdated USD expense (inherits CloudSub currency USD) and today's CNY expense + a refund against today #201.
  await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 1001,
      method: "tools/call",
      params: {
        name: "sx_record_expense",
        arguments: { amount: 80, projectName: "CloudSub", date: pastYearDate, requestId: "sx-backdated" }
      }
    }
  });
  await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 1002,
      method: "tools/call",
      params: {
        name: "sx_record_expense",
        arguments: { amount: 25, projectName: "EatingDrinkingOut", date: `${todayBjt}-12`, requestId: "sx-today" }
      }
    }
  });
  await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 1003,
      method: "tools/call",
      params: {
        name: "sx_record_refund",
        arguments: { paymentId: 201, amount: 10, requestId: "sx-today-ref" }
      }
    }
  });

  const sxTodaySum = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1004, method: "tools/call", params: { name: "sx_get_summary", arguments: { period: "today" } } }
  });
  const sxTodayData = JSON.parse(((sxTodaySum.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    optimisticOverlay: {
      excludedOutOfPeriodCount: number;
      pendingTotalsByCurrency: Record<string, number>;
      optimisticSameCurrencyTotal: number;
    };
  };
  assert.equal(sxTodayData.optimisticOverlay.excludedOutOfPeriodCount, 1);
  assert.equal(sxTodayData.optimisticOverlay.pendingTotalsByCurrency.USD, undefined);
  assert.equal(sxTodayData.optimisticOverlay.pendingTotalsByCurrency.CNY, 15);
  assert.equal(sxTodayData.optimisticOverlay.optimisticSameCurrencyTotal, 115);

  const sxAllTimeSum = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1005, method: "tools/call", params: { name: "sx_get_summary", arguments: { period: "allTime" } } }
  });
  const sxAllData = JSON.parse(((sxAllTimeSum.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    optimisticOverlay: { pendingTotalsByCurrency: Record<string, number>; optimisticSameCurrencyTotal: number };
  };
  assert.equal(sxAllData.optimisticOverlay.pendingTotalsByCurrency.USD, 80);
  assert.equal(sxAllData.optimisticOverlay.pendingTotalsByCurrency.CNY, 15);
  assert.equal(sxAllData.optimisticOverlay.optimisticSameCurrencyTotal, 2015);

  // 2) BX timezone-aware summary & recordedAt (2026-11-22T07:30+08:00 = 2026-11-21T23:30Z must count on 2026-11-22).
  await callJson(env, "/sync/bx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.bx",
      appVersion: "1.2.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
        allowedDomains: ["food", "skin", "toilet"],
        consentAcknowledged: true
      },
      capabilities: ["summary", "food", "skin", "toilet"],
      catalog: {
        timeZoneIdentifier: "Asia/Shanghai",
        mealTypes: ["breakfast", "lunch", "dinner", "snack"],
        skinProducts: ["sunscreen", "moisturizer", "bodyLotion", "medicine", "other"]
      },
      summary: {
        timeZoneIdentifier: "Asia/Shanghai",
        today: { date: "2026-11-22", totalCalories: 300, unknownCaloriesCount: 0, mealCount: 1, skinCount: 0, bowelCount: 0, urinationCount: 0, toiletCount: 0 },
        days: [
          { date: "2026-11-22", totalCalories: 300, unknownCaloriesCount: 0, mealCount: 1, skinCount: 0, bowelCount: 0, urinationCount: 0, toiletCount: 0 },
          { date: "2026-11-21", totalCalories: 1500, unknownCaloriesCount: 0, mealCount: 3, skinCount: 0, bowelCount: 0, urinationCount: 0, toiletCount: 0 }
        ]
      }
    }
  });

  const bxFoodRes = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 1006,
      method: "tools/call",
      params: {
        name: "bx_record_food",
        arguments: {
          name: "Morning oats",
          mealType: "breakfast",
          calories: 250,
          recordedAt: "2026-11-22T07:30:00+08:00",
          requestId: "bx-early-bjt"
        }
      }
    }
  });
  const bxFoodParsed = JSON.parse(((bxFoodRes.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    resolvedLocalTime?: { localDate: string; localTime: string };
  };
  assert.equal(bxFoodParsed.resolvedLocalTime?.localDate, "2026-11-22");
  assert.equal(bxFoodParsed.resolvedLocalTime?.localTime, "07:30");

  // Bare YYYY-MM-DD in BX must resolve to 12:00 local in Asia/Shanghai (not UTC noon = 20:00).
  const bxSkinRes = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 1007,
      method: "tools/call",
      params: {
        name: "bx_record_skin",
        arguments: { product: "sunscreen", name: "Daily SPF", recordedAt: "2026-11-22", requestId: "bx-skin-noon" }
      }
    }
  });
  const bxSkinParsed = JSON.parse(((bxSkinRes.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    normalizedPayload: { recordedAt: string };
    resolvedLocalTime?: { localDate: string; localTime: string };
  };
  assert.equal(bxSkinParsed.resolvedLocalTime?.localDate, "2026-11-22");
  assert.equal(bxSkinParsed.resolvedLocalTime?.localTime, "12:00");
  assert.equal(bxSkinParsed.normalizedPayload.recordedAt, "2026-11-22T04:00:00.000Z");

  // Both must appear in 2026-11-22 BX summary, NOT 2026-11-21.
  const bxSum22 = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1008, method: "tools/call", params: { name: "bx_get_summary", arguments: { date: "2026-11-22" } } }
  });
  const sum22Data = JSON.parse(((bxSum22.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    optimisticOverlay: { optimisticTotals: { mealCount: number; totalCalories: number; skinCount: number } };
  };
  assert.equal(sum22Data.optimisticOverlay.optimisticTotals.mealCount, 2);
  assert.equal(sum22Data.optimisticOverlay.optimisticTotals.totalCalories, 550);
  assert.equal(sum22Data.optimisticOverlay.optimisticTotals.skinCount, 1);

  const bxSum21 = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1009, method: "tools/call", params: { name: "bx_get_summary", arguments: { date: "2026-11-21" } } }
  });
  const sum21Data = JSON.parse(((bxSum21.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    optimisticOverlay: { optimisticTotals: { mealCount: number; skinCount: number } };
  };
  assert.equal(sum21Data.optimisticOverlay.optimisticTotals.mealCount, 3);
  assert.equal(sum21Data.optimisticOverlay.optimisticTotals.skinCount, 0);

  // Zero-calorie update must be accepted on bx_update_food.
  const zeroCalRes = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 1010,
      method: "tools/call",
      params: { name: "bx_update_food", arguments: { id: "pending:bx-early-bjt", calories: 0 } }
    }
  });
  assert.equal((zeroCalRes.data.result as { isError?: boolean }).isError, undefined);
});

test("supports chaox_list_pending, chaox_cancel_pending, in-place pending edits, and transparent synced receipt fallback", async () => {
  const env = makeEnv();
  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "1.2.0",
      permission: "appendOnly",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: false,
        allowDelete: false,
        allowedDomains: ["projects", "expenses", "incomes", "tags"],
        consentAcknowledged: true
      },
      capabilities: ["catalog", "expenses"],
      catalog: {
        timeZoneIdentifier: "Asia/Shanghai",
        summaryCurrency: "CNY",
        supportedCurrencies: ["CNY"],
        projects: [{ name: "Dining", currency: "CNY", supportsExpense: true }]
      }
    }
  });
  await callJson(env, "/sync/bx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.bx",
      appVersion: "1.2.0",
      permission: "appendOnly",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: false,
        allowDelete: false,
        allowedDomains: ["food"],
        consentAcknowledged: true
      },
      capabilities: ["food"],
      catalog: { timeZoneIdentifier: "Asia/Shanghai", mealTypes: ["lunch"] }
    }
  });

  await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 1101,
      method: "tools/call",
      params: { name: "sx_record_expense", arguments: { amount: 30, projectName: "Dining", date: "2026-11-22-11", requestId: "edit-me-sx" } }
    }
  });
  await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 1102,
      method: "tools/call",
      params: { name: "bx_record_food", arguments: { name: "Noodles", calories: 400, requestId: "edit-me-bx" } }
    }
  });

  const pendingList = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1103, method: "tools/call", params: { name: "chaox_list_pending", arguments: {} } }
  });
  const pendingData = JSON.parse(((pendingList.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    totalCount: number;
    items: Array<{ requestId: string; resolvedLocalTime?: { displayDate?: string } }>;
  };
  assert.equal(pendingData.totalCount, 2);
  assert.equal(pendingData.items[0].resolvedLocalTime?.displayDate, "2026-11-22-11");

  // Patch queued SX create in-place under appendOnly (no duplicate inbox row!).
  const patchSx = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 1104,
      method: "tools/call",
      params: { name: "sx_update_expense", arguments: { pendingRequestId: "edit-me-sx", amount: 42.5, hour: 13 } }
    }
  });
  const patchSxData = JSON.parse(((patchSx.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    updatedPending: boolean;
    resolvedLocalTime?: { displayDate: string };
  };
  assert.equal(patchSxData.updatedPending, true);
  assert.equal(patchSxData.resolvedLocalTime?.displayDate, "2026-11-22-13");

  // Patch and then cancel queued BX create via pending:<requestId>.
  const patchBx = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 1105,
      method: "tools/call",
      params: { name: "bx_update_food", arguments: { id: "pending:edit-me-bx", calories: 550 } }
    }
  });
  assert.equal(JSON.parse(((patchBx.data.result as { content: Array<{ text: string }> }).content[0]).text).updatedPending, true);

  const cancelBx = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 1106,
      method: "tools/call",
      params: { name: "bx_delete_food", arguments: { id: "pending:edit-me-bx" } }
    }
  });
  assert.equal(JSON.parse(((cancelBx.data.result as { content: Array<{ text: string }> }).content[0]).text).cancelledPending, true);

  // Sync edit-me-sx -> receipt with recordId 888, then test chaox_cancel_pending error + transparent fallback.
  await callJson(env, "/sync/sx/ack", {
    method: "POST",
    body: {
      receipts: [
        {
          schemaVersion: SCHEMA_VERSION,
          requestId: "edit-me-sx",
          app: "sx",
          op: "record_expense",
          status: "applied",
          processedAt: "2026-11-22T06:00:00.000Z",
          recordId: "888"
        }
      ]
    }
  });

  const cancelSynced = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1107, method: "tools/call", params: { name: "chaox_cancel_pending", arguments: { requestId: "edit-me-sx" } } }
  });
  assert.equal((cancelSynced.data.result as { isError?: boolean }).isError, true);
  assert.match(((cancelSynced.data.result as { content: Array<{ text: string }> }).content[0]).text, /recordId: 888/);

  // Enable readWrite and confirm pendingRequestId falls back transparently to id 888.
  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "1.2.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
        allowedDomains: ["projects", "expenses"],
        consentAcknowledged: true
      },
      capabilities: ["expenses"]
    }
  });
  const fallbackUpd = await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 1108,
      method: "tools/call",
      params: { name: "sx_update_expense", arguments: { pendingRequestId: "edit-me-sx", note: "Resolved via receipt" } }
    }
  });
  const fallbackData = JSON.parse(((fallbackUpd.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    resolvedFromSyncedReceipt?: boolean;
    normalizedPayload: { id: number };
  };
  assert.equal(fallbackData.resolvedFromSyncedReceipt, true);
  assert.equal(fallbackData.normalizedPayload.id, 888);

  // Queue another item and test chaox_cancel_pending directly.
  await callJson(env, "/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 1109,
      method: "tools/call",
      params: { name: "sx_record_expense", arguments: { amount: 15, projectName: "Dining", requestId: "cancel-direct" } }
    }
  });
  const cancelledDirect = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1110, method: "tools/call", params: { name: "chaox_cancel_pending", arguments: { requestId: "cancel-direct" } } }
  });
  assert.equal(JSON.parse(((cancelledDirect.data.result as { content: Array<{ text: string }> }).content[0]).text).cancelled, true);
});

test("computes pre-pagination aggregates, validates projectName with fuzzy suggestions, and overlays refunds & workouts completely", async () => {
  const env = makeEnv();
  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "1.2.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
        allowedDomains: ["projects", "expenses", "incomes", "tags"],
        consentAcknowledged: true
      },
      capabilities: ["catalog", "expenses", "incomes"],
      catalog: {
        timeZoneIdentifier: "Asia/Shanghai",
        summaryCurrency: "CNY",
        supportedCurrencies: ["CNY", "USD"],
        projects: [
          { name: "EatingDrinkingOut", currency: "CNY", supportsExpense: true, supportsIncome: false },
          { name: "SaaSTools", currency: "USD", supportsExpense: true, supportsIncome: false },
          { name: "Consulting", currency: "CNY", supportsExpense: false, supportsIncome: true }
        ]
      },
      datasets: {
        expenses: [
          { id: 1, projectId: 1, projectName: "EatingDrinkingOut", amount: 100, netAmount: 100, refundTotal: 0, currency: "CNY", tags: ["Dinner"], notes: "", paidAt: "2026-11-22T10:00:00Z", refunds: [] },
          { id: 2, projectId: 1, projectName: "EatingDrinkingOut", amount: 50, netAmount: 50, refundTotal: 0, currency: "CNY", tags: ["Dinner"], notes: "", paidAt: "2026-11-21T10:00:00Z", refunds: [] },
          { id: 3, projectId: 2, projectName: "SaaSTools", amount: 20, netAmount: 20, refundTotal: 0, currency: "USD", tags: ["Tool"], notes: "", paidAt: "2026-11-20T10:00:00Z", refunds: [] }
        ],
        incomes: [
          { id: 10, projectId: 3, projectName: "Consulting", amount: 5000, netAmount: 5000, reversalTotal: 0, currency: "CNY", tags: ["Client"], notes: "", receivedAt: "2026-11-22T04:00:00Z", reversals: [] }
        ]
      }
    }
  });

  // Queue refund against expense #1 + reversal against income #10.
  await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1201, method: "tools/call", params: { name: "sx_record_refund", arguments: { paymentId: 1, amount: 25, requestId: "agg-ref-1" } } }
  });
  await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1202, method: "tools/call", params: { name: "sx_record_income_reversal", arguments: { incomeId: 10, amount: 500, requestId: "agg-rev-1" } } }
  });

  // Paginate with limit: 1 and verify aggregates reflect all 3 expenses + pending refund!
  const expList = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1203, method: "tools/call", params: { name: "sx_list_expenses", arguments: { limit: 1 } } }
  });
  const expData = JSON.parse(((expList.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    items: Array<{ id: number; refundTotal: number; netAmount: number }>;
    aggregates: { recordCount: number; totalsByCurrency: Record<string, { gross: number; refund: number; net: number; count: number }> };
  };
  assert.equal(expData.items.length, 1);
  assert.equal(expData.items[0].refundTotal, 25);
  assert.equal(expData.items[0].netAmount, 75);
  assert.equal(expData.aggregates.recordCount, 3);
  assert.equal(expData.aggregates.totalsByCurrency.CNY.net, 125);
  assert.equal(expData.aggregates.totalsByCurrency.USD.net, 20);

  const incList = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1204, method: "tools/call", params: { name: "sx_list_incomes", arguments: { limit: 1 } } }
  });
  const incData = JSON.parse(((incList.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    items: Array<{ netAmount: number; reversalTotal: number }>;
    aggregates: { totalsByCurrency: Record<string, { net: number; reversal: number }> };
  };
  assert.equal(incData.items[0].reversalTotal, 500);
  assert.equal(incData.items[0].netAmount, 4500);
  assert.equal(incData.aggregates.totalsByCurrency.CNY.net, 4500);

  // Updating expense projectName to invalid name suggests close matches and blocks invalid move.
  const badProjMove = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1205, method: "tools/call", params: { name: "sx_update_expense", arguments: { id: 1, projectName: "SaaS" } } }
  });
  assert.equal((badProjMove.data.result as { isError?: boolean }).isError, true);
  assert.match(((badProjMove.data.result as { content: Array<{ text: string }> }).content[0]).text, /SaaSTools/);

  // Test BX food/workout aggregates, reorder overlay, clearType, and unknown exercise warning.
  await callJson(env, "/sync/bx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.bx",
      appVersion: "1.2.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
        allowedDomains: ["food", "workouts"],
        consentAcknowledged: true
      },
      capabilities: ["food", "workouts"],
      datasets: {
        food: [
          { id: "f1", eatenAt: "2026-11-22T04:00:00Z", meal: "lunch", name: "Rice", calories: 500 },
          { id: "f2", eatenAt: "2026-11-22T10:00:00Z", meal: "dinner", name: "Soup", calories: 300 }
        ],
        exercises: [
          { id: "ex-bench", key: "barbellBenchPress", nameZh: "杠铃卧推", nameEn: "Barbell Bench Press", group: "chest", equipment: ["barbell"] }
        ],
        workouts: [
          {
            id: "w1",
            source: "apple_health",
            start: "2026-11-22T08:00:00Z",
            end: "2026-11-22T08:45:00Z",
            durationMinutes: 45,
            activeEnergyKcal: 320,
            healthActivityType: 3000,
            healthActivityName: "Other",
            chosenActivityName: "Strength",
            effectiveActivityName: "Strength",
            canChooseType: true,
            frameReadOnly: true,
            exercises: [
              { entryId: "e1", workoutId: "w1", exerciseId: "ex-bench", exerciseKey: "barbellBenchPress", position: 0, setGroups: [{ reps: 10, sets: 3, weightKg: 60 }] },
              { entryId: "e2", workoutId: "w1", exerciseId: "ex-bench", exerciseKey: "barbellBenchPress", position: 1, setGroups: [{ reps: 8, sets: 2, weightKg: 70 }] }
            ]
          }
        ]
      }
    }
  });

  await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1206, method: "tools/call", params: { name: "bx_reorder_workout_exercises", arguments: { workoutId: "w1", entryIds: ["e2", "e1"] } } }
  });
  await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1207, method: "tools/call", params: { name: "bx_update_workout_type", arguments: { workoutId: "w1", activityType: null } } }
  });

  const wkList = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1208, method: "tools/call", params: { name: "bx_list_workouts", arguments: {} } }
  });
  const wkData = JSON.parse(((wkList.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    items: Array<{ effectiveActivityName: string; exercises: Array<{ entryId: string }> }>;
    aggregates: { totalSets: number; totalVolumeKg: number };
  };
  assert.equal(wkData.items[0].effectiveActivityName, "Other");
  assert.deepEqual(wkData.items[0].exercises.map((e) => e.entryId), ["e2", "e1"]);
  assert.equal(wkData.aggregates.totalSets, 5);
  assert.equal(wkData.aggregates.totalVolumeKg, 2920); // 3*10*60 + 2*8*70 = 1800 + 1120 = 2920

  const foodList = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1209, method: "tools/call", params: { name: "bx_list_food", arguments: { limit: 1 } } }
  });
  const foodData = JSON.parse(((foodList.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    items: unknown[];
    aggregates: { recordCount: number; totalCalories: number };
  };
  assert.equal(foodData.items.length, 1);
  assert.equal(foodData.aggregates.recordCount, 2);
  assert.equal(foodData.aggregates.totalCalories, 800);

  // Unknown exercise gives warning + suggestedExercises without breaking enqueue.
  const warnEx = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1210, method: "tools/call", params: { name: "bx_add_workout_exercise", arguments: { workoutId: "w1", exercise: "Bench Pres Typo" } } }
  });
  const warnData = JSON.parse(((warnEx.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    exerciseWarning?: string;
    suggestedExercises?: Array<{ key: string }>;
  };
  assert.match(warnData.exerciseWarning ?? "", /library/);
  assert.equal(warnData.suggestedExercises?.[0]?.key, "barbellBenchPress");
});

test("exposes chaox_get_briefing, chaox_get_preferences/chaox_update_preferences, protocol negotiation, and scoped /mcp endpoints", async () => {
  const env = makeEnv();

  // Save preferences via append, then verify in chaox_get_preferences and chaox_get_status.
  const prefUpd = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1301, method: "tools/call", params: { name: "chaox_update_preferences", arguments: { append: "- Log coffee under EatingDrinkingOut" } } }
  });
  const prefData = JSON.parse(((prefUpd.data.result as { content: Array<{ text: string }> }).content[0]).text) as { content: string };
  assert.match(prefData.content, /Log coffee under EatingDrinkingOut/);

  // Connect SX readOnly and BX disabled -> chaox_get_briefing reports SX and skips disabled BX cleanly.
  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "1.2.0",
      permission: "readOnly",
      policy: { allowRead: true, allowCreate: false, allowUpdate: false, allowDelete: false, allowedDomains: ["projects", "expenses", "tags"], consentAcknowledged: true },
      capabilities: ["catalog", "summary"],
      catalog: { timeZoneIdentifier: "Asia/Shanghai", summaryCurrency: "CNY", projects: [{ name: "EatingDrinkingOut", currency: "CNY", supportsExpense: true }], tags: ["Coffee"] },
      summary: { summaryCurrency: "CNY", expense: { today: { period: "today", mode: "expense", currency: "CNY", netTotal: 28, recordCount: 1 } } }
    }
  });
  await callJson(env, "/sync/bx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.bx",
      appVersion: "1.2.0",
      permission: "disabled",
      policy: { allowRead: false, allowCreate: false, allowUpdate: false, allowDelete: false, allowedDomains: ["food"], consentAcknowledged: true },
      capabilities: []
    }
  });

  const briefing = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1302, method: "tools/call", params: { name: "chaox_get_briefing", arguments: {} } }
  });
  const briefData = JSON.parse(((briefing.data.result as { content: Array<{ text: string }> }).content[0]).text) as {
    hasCustomPreferences: boolean;
    sx: { enabled: boolean; expense: { today: { optimisticSameCurrencyTotal: number } }; expenseProjects: Array<{ name: string }> };
    bx: { enabled: boolean; reason: string };
  };
  assert.equal(briefData.hasCustomPreferences, true);
  assert.equal(briefData.sx.enabled, true);
  assert.equal(briefData.sx.expense.today.optimisticSameCurrencyTotal, 28);
  assert.equal(briefData.sx.expenseProjects[0].name, "EatingDrinkingOut");
  assert.equal(briefData.bx.enabled, false);

  // Protocol negotiation echoes supported newer version 2025-06-18.
  const initNew = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1303, method: "initialize", params: { protocolVersion: "2025-06-18" } }
  });
  assert.equal((initNew.data.result as { protocolVersion: string }).protocolVersion, "2025-06-18");

  // Scoped /mcp?apps=sx&readonly=1 filters tools/list and blocks write calls.
  const scopedList = await callJson(env, "/mcp?apps=sx&readonly=1", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1304, method: "tools/list" }
  });
  const scopedTools = (scopedList.data.result as { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> }).tools;
  assert.ok(scopedTools.every((t) => t.annotations?.readOnlyHint === true));
  assert.ok(scopedTools.some((t) => t.name === "sx_list_expenses"));
  assert.ok(!scopedTools.some((t) => t.name === "bx_list_sleep"));

  const blockedCall = await callJson(env, "/mcp?apps=sx&readonly=1", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1305, method: "tools/call", params: { name: "sx_record_expense", arguments: { amount: 10, projectName: "EatingDrinkingOut" } } }
  });
  assert.equal((blockedCall.data.result as { isError?: boolean }).isError, true);
});

test("enforces SX default credential binding (1 auto-bind, N prompt, 0 unbound), skipCredential, pending overlay, and scope boundaries", async () => {
  const env = makeEnv();
  const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
    const res = await callJson(env, "/mcp", {
      method: "POST",
      body: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }
    });
    const result = res.data.result as { isError?: boolean; content: Array<{ text: string }> };
    const text = result.content[0]?.text ?? "";
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { text };
    }
    return { isError: result.isError, parsed, text };
  };

  const baseProjects = [
    { id: "1", name: "SingleCred", currency: "USD", supportsExpense: true, supportsIncome: true },
    { id: "2", name: "MultiCred", currency: "USD", supportsExpense: true, supportsIncome: true },
    { id: "3", name: "NoCred", currency: "CNY", supportsExpense: true, supportsIncome: true }
  ];

  const baseCredentials = [
    {
      id: 7,
      username: "solo@example.com",
      type: "Login",
      website: "solo.example",
      issuer: "Solo",
      linkCount: 1,
      links: [{ projectId: 1, projectName: "SingleCred", startDate: "2026-11-01T00:00:00Z", hasStartDate: true, isAutoRenew: false, renewalHour: 0, renewalWeekdays: 127 }]
    },
    {
      id: 8,
      username: "alpha@example.com",
      type: "Login",
      website: "multi.example",
      issuer: "Alpha",
      linkCount: 1,
      links: [{ projectId: 2, projectName: "MultiCred", startDate: "2026-11-01T00:00:00Z", hasStartDate: true, isAutoRenew: false, renewalHour: 0, renewalWeekdays: 127 }]
    },
    {
      id: 9,
      username: "beta@example.com",
      type: "Card",
      website: "multi.example",
      issuer: "Beta",
      linkCount: 1,
      links: [{ projectId: 2, projectName: "MultiCred", startDate: "2026-11-01T00:00:00Z", hasStartDate: true, isAutoRenew: false, renewalHour: 0, renewalWeekdays: 127 }]
    }
  ];

  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "1.2.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
        allowedDomains: ["projects", "expenses", "incomes", "tags", "slogans", "credentials"],
        consentAcknowledged: true
      },
      capabilities: ["projects", "expenses", "incomes", "tags", "slogans", "credentials"],
      catalog: {
        timeZoneIdentifier: "Asia/Shanghai",
        summaryCurrency: "CNY",
        supportedCurrencies: ["CNY", "USD"],
        projects: baseProjects,
        tags: []
      },
      summary: { summaryCurrency: "CNY", expense: {}, income: {} },
      datasets: {
        projects: baseProjects.map((p) => ({
          id: Number(p.id),
          name: p.name,
          price: 0,
          currency: p.currency,
          cycle: "irregular",
          priceType: "floating",
          projectType: "nonRenewal",
          cashFlowSides: "both",
          supportsExpense: true,
          supportsIncome: true,
          startDate: "2026-11-01T00:00:00Z",
          isAutoRenew: false,
          notes: "",
          expenseCount: 0,
          incomeCount: 0,
          credentialLinkCount: p.id === "1" ? 1 : p.id === "2" ? 2 : 0,
          deletable: p.id === "3"
        })),
        expenses: [],
        incomes: [],
        tags: [],
        slogans: [],
        credentials: baseCredentials
      }
    }
  });

  // 1) Single linked credential -> auto-binds credentialId=7 and returns boundCredential metadata.
  const singleAuto = await callTool(1401, "sx_record_expense", {
    amount: 12,
    projectName: "SingleCred",
    requestId: "cred-auto-1"
  });
  assert.equal(singleAuto.isError, undefined);
  assert.equal(singleAuto.parsed.queued, true);
  assert.equal(singleAuto.parsed.credentialId, 7);
  assert.equal(singleAuto.parsed.credentialResolution, "auto_bound");
  assert.deepEqual(singleAuto.parsed.boundCredential, {
    id: 7,
    username: "solo@example.com",
    type: "Login",
    website: "solo.example",
    issuer: "Solo"
  });
  assert.equal((singleAuto.parsed.normalizedPayload as Record<string, unknown>).credentialId, 7);

  // Verify visible in sx_list_expenses and /sync/sx/inbox.
  const listedAfterAuto = await callTool(1402, "sx_list_expenses", { projectName: "SingleCred" });
  const listItems = listedAfterAuto.parsed.items as Array<{ credentialId?: number; pendingRequestId?: string }>;
  assert.equal(listItems[0].credentialId, 7);

  // 2) Explicit skipCredential=true and credentialId=null on single-credential project both leave unbound.
  const skipSingle = await callTool(1403, "sx_record_expense", {
    amount: 13,
    projectName: "SingleCred",
    skipCredential: true,
    requestId: "cred-skip-1"
  });
  assert.equal(skipSingle.isError, undefined);
  assert.equal(skipSingle.parsed.queued, true);
  assert.equal(skipSingle.parsed.credentialId, null);
  assert.equal(skipSingle.parsed.credentialResolution, "explicit_none");
  assert.equal((skipSingle.parsed.normalizedPayload as Record<string, unknown>).credentialId, undefined);

  const nullSingle = await callTool(1404, "sx_record_expense", {
    amount: 14,
    projectName: "SingleCred",
    credentialId: null,
    requestId: "cred-null-1"
  });
  assert.equal(nullSingle.isError, undefined);
  assert.equal(nullSingle.parsed.queued, true);
  assert.equal(nullSingle.parsed.credentialId, null);
  assert.equal(nullSingle.parsed.credentialResolution, "explicit_none");

  // 3) Multiple linked credentials -> pauses with queued=false, credentialSelectionRequired=true, candidates, and does NOT enqueue.
  const multiPrompt = await callTool(1405, "sx_record_expense", {
    amount: 20,
    projectName: "MultiCred",
    requestId: "cred-multi-retry"
  });
  assert.equal(multiPrompt.isError, undefined);
  assert.equal(multiPrompt.parsed.queued, false);
  assert.equal(multiPrompt.parsed.credentialSelectionRequired, true);
  assert.equal(multiPrompt.parsed.credentialResolution, "selection_required");
  assert.equal(multiPrompt.parsed.credentialId, null);
  assert.equal(multiPrompt.parsed.op, "record_expense");
  const candidates = multiPrompt.parsed.credentialCandidates as Array<{ id: number; username: string }>;
  assert.deepEqual(
    candidates.map((c) => c.id),
    [8, 9]
  );
  assert.match(String(multiPrompt.parsed.selectionPrompt), /alpha@example\.com/);
  assert.match(String(multiPrompt.parsed.selectionPrompt), /beta@example\.com/);
  assert.match(String(multiPrompt.parsed.selectionPrompt), /Do NOT create a new credential/i);

  const inboxCheck1 = await callJson(env, "/sync/sx/inbox");
  assert.equal(
    (inboxCheck1.data.envelopes as Array<{ requestId: string }>).some((e) => e.requestId === "cred-multi-retry"),
    false
  );

  // 4) Follow-up with chosen credentialId=9 and same requestId queues cleanly.
  const multiChosen = await callTool(1406, "sx_record_expense", {
    amount: 20,
    projectName: "MultiCred",
    credentialId: 9,
    requestId: "cred-multi-retry"
  });
  assert.equal(multiChosen.isError, undefined);
  assert.equal(multiChosen.parsed.queued, true);
  assert.equal(multiChosen.parsed.credentialId, 9);
  assert.equal(multiChosen.parsed.credentialResolution, "explicit");
  assert.equal((multiChosen.parsed.boundCredential as { id: number }).id, 9);

  // 4b) Idempotent retry with same requestId returns duplicateInInbox=true with stored credentialId instead of prompting again.
  const retryMulti = await callTool(1407, "sx_record_expense", {
    amount: 20,
    projectName: "MultiCred",
    requestId: "cred-multi-retry"
  });
  assert.equal(retryMulti.isError, undefined);
  assert.equal(retryMulti.parsed.queued, true);
  assert.equal(retryMulti.parsed.duplicateInInbox, true);
  assert.equal(retryMulti.parsed.credentialId, 9);

  // 4c) Follow-up with skipCredential=true on multi-credential project queues unbound.
  const multiSkipped = await callTool(1408, "sx_record_expense", {
    amount: 21,
    projectName: "MultiCred",
    skipCredential: true,
    requestId: "cred-multi-skip"
  });
  assert.equal(multiSkipped.isError, undefined);
  assert.equal(multiSkipped.parsed.queued, true);
  assert.equal(multiSkipped.parsed.credentialId, null);
  assert.equal(multiSkipped.parsed.credentialResolution, "explicit_none");

  // 5) Zero linked credentials -> queues unbound and does NOT create any credential.
  const noCred = await callTool(1409, "sx_record_expense", {
    amount: 30,
    projectName: "NoCred",
    requestId: "cred-none-1"
  });
  assert.equal(noCred.isError, undefined);
  assert.equal(noCred.parsed.queued, true);
  assert.equal(noCred.parsed.credentialId, null);
  assert.equal(noCred.parsed.credentialResolution, "none");
  const inboxCheck2 = await callJson(env, "/sync/sx/inbox");
  assert.equal(
    (inboxCheck2.data.envelopes as Array<{ op: string }>).some((e) => e.op === "create_credential"),
    false
  );

  // 6) Invalid explicit credentialId, conflict, and non-numeric credentialId return errors.
  const wrongProjCred = await callTool(1410, "sx_record_expense", {
    amount: 10,
    projectName: "MultiCred",
    credentialId: 7
  });
  assert.equal(wrongProjCred.isError, true);
  assert.match(wrongProjCred.text, /#8/);
  assert.match(wrongProjCred.text, /#9/);

  const noCredWrongExplicit = await callTool(1411, "sx_record_expense", {
    amount: 10,
    projectName: "NoCred",
    credentialId: 7
  });
  assert.equal(noCredWrongExplicit.isError, true);
  assert.match(noCredWrongExplicit.text, /no linked credentials/i);

  const conflictCred = await callTool(1412, "sx_record_expense", {
    amount: 10,
    projectName: "SingleCred",
    credentialId: 7,
    skipCredential: true
  });
  assert.equal(conflictCred.isError, true);
  assert.match(conflictCred.text, /Cannot provide both/);

  const badTypeCred = await callTool(1413, "sx_record_expense", {
    amount: 10,
    projectName: "SingleCred",
    credentialId: "not-a-number"
  });
  assert.equal(badTypeCred.isError, true);
  assert.match(badTypeCred.text, /positive integer/);

  // 9) sx_record_income parity: 1 auto-bind, N selection prompt, 0 unbound.
  const incAuto = await callTool(1414, "sx_record_income", {
    amount: 500,
    projectName: "SingleCred",
    requestId: "inc-auto-1"
  });
  assert.equal(incAuto.isError, undefined);
  assert.equal(incAuto.parsed.queued, true);
  assert.equal(incAuto.parsed.credentialId, 7);
  assert.equal(incAuto.parsed.credentialResolution, "auto_bound");

  const incMulti = await callTool(1415, "sx_record_income", {
    amount: 600,
    projectName: "MultiCred",
    requestId: "inc-multi-1"
  });
  assert.equal(incMulti.isError, undefined);
  assert.equal(incMulti.parsed.queued, false);
  assert.equal(incMulti.parsed.credentialSelectionRequired, true);
  assert.equal(incMulti.parsed.op, "record_income");

  const incNone = await callTool(1416, "sx_record_income", {
    amount: 700,
    projectName: "NoCred",
    requestId: "inc-none-1"
  });
  assert.equal(incNone.isError, undefined);
  assert.equal(incNone.parsed.queued, true);
  assert.equal(incNone.parsed.credentialId, null);
  assert.equal(incNone.parsed.credentialResolution, "none");

  // 8) Pending overlay: link_credential pushes SingleCred from 1 -> 2 (triggers selection prompt);
  //    unlink_credential drops MultiCred from 2 -> 1 (auto-binds remaining #9).
  await callTool(1417, "sx_link_credential", { credentialId: 8, projectId: 1 });
  const singleNowMulti = await callTool(1418, "sx_record_expense", {
    amount: 15,
    projectName: "SingleCred"
  });
  assert.equal(singleNowMulti.parsed.queued, false);
  assert.equal(singleNowMulti.parsed.credentialSelectionRequired, true);
  assert.deepEqual(
    (singleNowMulti.parsed.credentialCandidates as Array<{ id: number }>).map((c) => c.id),
    [8, 7]
  );

  await callTool(1419, "sx_unlink_credential", { credentialId: 8, projectId: 2 });
  const multiNowSingle = await callTool(1420, "sx_record_expense", {
    amount: 16,
    projectName: "MultiCred",
    requestId: "cred-after-unlink"
  });
  assert.equal(multiNowSingle.parsed.queued, true);
  assert.equal(multiNowSingle.parsed.credentialId, 9);
  assert.equal(multiNowSingle.parsed.credentialResolution, "auto_bound");

  // 11) Moving a queued pending expense across projects clears stale credentialId.
  const movedPending = await callTool(1421, "sx_update_expense", {
    pendingRequestId: "cred-auto-1",
    projectName: "NoCred"
  });
  assert.equal(movedPending.isError, undefined);
  assert.equal(
    (movedPending.parsed.normalizedPayload as Record<string, unknown>).credentialId,
    undefined
  );
  assert.equal(
    (movedPending.parsed.normalizedPayload as Record<string, unknown>).projectName,
    "NoCred"
  );

  // 7) Disabling 'credentials' domain stops auto-binding and reports credentials_scope_disabled.
  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "1.2.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
        allowedDomains: ["projects", "expenses", "incomes", "tags", "slogans"],
        consentAcknowledged: true
      },
      capabilities: ["projects", "expenses", "incomes", "tags", "slogans"],
      catalog: {
        timeZoneIdentifier: "Asia/Shanghai",
        summaryCurrency: "CNY",
        supportedCurrencies: ["CNY", "USD"],
        projects: baseProjects
      }
    }
  });
  const scopeDisabledRes = await callTool(1422, "sx_record_expense", {
    amount: 25,
    projectName: "SingleCred",
    requestId: "cred-scope-disabled"
  });
  assert.equal(scopeDisabledRes.isError, undefined);
  assert.equal(scopeDisabledRes.parsed.queued, true);
  assert.equal(scopeDisabledRes.parsed.credentialId, null);
  assert.equal(scopeDisabledRes.parsed.credentialResolution, "credentials_scope_disabled");
});

test("normalizes SX slogan language/rules/priorities and applies pair-aware pending overlay in sx_list_slogans", async () => {
  const env = makeEnv();
  const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
    const res = await callJson(env, "/mcp", {
      method: "POST",
      body: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }
    });
    const result = res.data.result as { isError?: boolean; content: Array<{ text: string }> };
    const text = result.content[0]?.text ?? "";
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { text };
    }
    return { isError: result.isError, parsed, text };
  };

  // Verify updated tool schemas & docs for all four slogan tools.
  const toolsRes = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1500, method: "tools/list" }
  });
  const tools = (
    toolsRes.data.result as {
      tools: Array<{
        name: string;
        description?: string;
        inputSchema?: { properties?: Record<string, { description?: string; enum?: string[] }> };
      }>;
    }
  ).tools;
  for (const name of ["sx_list_slogans", "sx_create_slogan", "sx_update_slogan", "sx_delete_slogan"]) {
    const tool = tools.find((t) => t.name === name);
    assert.ok(tool, `Missing tool ${name}`);
    for (const [propName, propSchema] of Object.entries(tool.inputSchema?.properties ?? {})) {
      assert.ok(
        typeof propSchema.description === "string" && propSchema.description.trim().length > 0,
        `Missing property description on ${name}.${propName}`
      );
    }
  }
  const createSloganTool = tools.find((t) => t.name === "sx_create_slogan");
  assert.deepEqual(createSloganTool?.inputSchema?.properties?.ruleType?.enum, [
    "default",
    "time_of_day",
    "solar_term",
    "date_specific",
    "holiday"
  ]);
  assert.ok(createSloganTool?.inputSchema?.properties?.textEn);
  assert.ok(createSloganTool?.inputSchema?.properties?.pairId);
  assert.match(createSloganTool?.inputSchema?.properties?.priority?.description ?? "", /lower integer takes precedence/i);
  assert.doesNotMatch(createSloganTool?.inputSchema?.properties?.ruleType?.description ?? "", /always/i);

  const updateSloganTool = tools.find((t) => t.name === "sx_update_slogan");
  assert.deepEqual(updateSloganTool?.inputSchema?.properties?.ruleType?.enum, [
    "default",
    "time_of_day",
    "solar_term",
    "date_specific",
    "holiday"
  ]);
  assert.ok(updateSloganTool?.inputSchema?.properties?.textZh);
  assert.ok(updateSloganTool?.inputSchema?.properties?.textEn);
  assert.match(updateSloganTool?.description ?? "", /pairId/i);

  // Upload SX snapshot with committed bilingual pair, solo zh slogan, and an unpaired slogan.
  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "1.3.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
        allowedDomains: ["projects", "expenses", "incomes", "tags", "slogans"],
        consentAcknowledged: true
      },
      capabilities: ["projects", "expenses", "incomes", "tags", "slogans"],
      catalog: { timeZoneIdentifier: "Asia/Shanghai", summaryCurrency: "CNY", projects: [] },
      summary: { summaryCurrency: "CNY", expense: {}, income: {} },
      datasets: {
        slogans: [
          {
            id: 101,
            language: "zh",
            text: "早安",
            emoji: "☀️",
            ruleType: "time_of_day",
            ruleValue: '{"start":6,"end":11}',
            priority: 5,
            isEnabled: true,
            pairId: "pair-morning"
          },
          {
            id: 102,
            language: "en",
            text: "Good morning",
            emoji: "☀️",
            ruleType: "time_of_day",
            ruleValue: '{"start":6,"end":11}',
            priority: 5,
            isEnabled: true,
            pairId: "pair-morning"
          },
          {
            id: 103,
            language: "zh",
            text: "元旦快乐",
            emoji: "🎉",
            ruleType: "date_specific",
            ruleValue: '{"month":1,"day":1}',
            priority: 1,
            isEnabled: true,
            pairId: "pair-newyear"
          },
          {
            id: 104,
            language: "zh",
            text: "除夕团圆",
            emoji: "🏮",
            ruleType: "holiday",
            ruleValue: '{"year":2026,"month":2,"day":16}',
            priority: 1,
            isEnabled: true,
            pairId: "pair-cny"
          },
          {
            id: 105,
            language: "en",
            text: "Reunion Eve",
            emoji: "🏮",
            ruleType: "holiday",
            ruleValue: '{"year":2026,"month":2,"day":16}',
            priority: 1,
            isEnabled: true,
            pairId: "pair-cny"
          },
          {
            id: 106,
            language: "zh",
            text: "保持清醒",
            emoji: null,
            ruleType: "default",
            ruleValue: "{}",
            priority: 10,
            isEnabled: true,
            pairId: null
          }
        ]
      }
    }
  });

  // 1) Normalization on create: zh-Hans -> zh, always -> default + "{}", ascending priority defaults.
  const createAlways = await callTool(1501, "sx_create_slogan", {
    text: "日常自律",
    language: "zh-Hans",
    ruleType: "always",
    ruleValue: "",
    requestId: "slo-norm-always"
  });
  assert.equal(createAlways.isError, undefined);
  assert.deepEqual(createAlways.parsed.normalizedPayload, {
    text: "日常自律",
    language: "zh",
    ruleType: "default",
    ruleValue: "{}",
    priority: 10,
    isEnabled: true
  });

  // 2) Shorthand MM-DD -> JSON and YYYY-MM-DD -> JSON + ascending priority defaults.
  const createDateShorthand = await callTool(1502, "sx_create_slogan", {
    text: "劳动节快乐",
    language: "zh-CN",
    ruleType: "date_specific",
    ruleValue: "05-01",
    requestId: "slo-date-shorthand"
  });
  assert.equal(createDateShorthand.isError, undefined);
  assert.equal((createDateShorthand.parsed.normalizedPayload as Record<string, unknown>).language, "zh");
  assert.equal((createDateShorthand.parsed.normalizedPayload as Record<string, unknown>).ruleType, "date_specific");
  assert.equal((createDateShorthand.parsed.normalizedPayload as Record<string, unknown>).ruleValue, '{"month":5,"day":1}');
  assert.equal((createDateShorthand.parsed.normalizedPayload as Record<string, unknown>).priority, 1);

  const createHolidayShorthand = await callTool(1503, "sx_create_slogan", {
    text: "Lunar New Year",
    language: "en-US",
    ruleType: "holiday",
    ruleValue: "2026-02-17",
    requestId: "slo-holiday-shorthand"
  });
  assert.equal(createHolidayShorthand.isError, undefined);
  assert.equal((createHolidayShorthand.parsed.normalizedPayload as Record<string, unknown>).language, "en");
  assert.equal(
    (createHolidayShorthand.parsed.normalizedPayload as Record<string, unknown>).ruleValue,
    '{"year":2026,"month":2,"day":17}'
  );
  assert.equal((createHolidayShorthand.parsed.normalizedPayload as Record<string, unknown>).priority, 1);

  // 3) JSON ruleValue normalization for solar_term, time_of_day (overnight), and ranged date_specific/holiday.
  const createSolar = await callTool(1504, "sx_create_slogan", {
    text: "立春万物生",
    ruleType: "solar_term",
    ruleValue: '{"term":" 立春 "}',
    requestId: "slo-solar"
  });
  assert.equal(createSolar.isError, undefined);
  assert.equal((createSolar.parsed.normalizedPayload as Record<string, unknown>).ruleValue, '{"term":"立春"}');
  assert.equal((createSolar.parsed.normalizedPayload as Record<string, unknown>).priority, 3);

  const createOvernight = await callTool(1505, "sx_create_slogan", {
    text: "夜深了，早点休息",
    textEn: "Late night, get some rest",
    emoji: "🌙",
    ruleType: "time_of_day",
    ruleValue: '{"start":22,"end":6}',
    requestId: "slo-bilingual-pair"
  });
  assert.equal(createOvernight.isError, undefined);
  const pairPayload = createOvernight.parsed.normalizedPayload as Record<string, unknown>;
  assert.equal(pairPayload.language, "zh");
  assert.equal(pairPayload.textEn, "Late night, get some rest");
  assert.equal(pairPayload.ruleValue, '{"start":22,"end":6}');
  assert.equal(pairPayload.priority, 5);
  assert.ok(typeof pairPayload.pairId === "string" && pairPayload.pairId.length > 0);

  const createCrossYearHoliday = await callTool(1506, "sx_create_slogan", {
    text: "跨年假期",
    ruleType: "holiday",
    ruleValue: '{"year":2026,"month":12,"day":30,"endMonth":1,"endDay":2}',
    priority: 2,
    pairId: "custom-pair-2026",
    requestId: "slo-cross-year"
  });
  assert.equal(createCrossYearHoliday.isError, undefined);
  assert.equal(
    (createCrossYearHoliday.parsed.normalizedPayload as Record<string, unknown>).ruleValue,
    '{"year":2026,"month":12,"day":30,"endMonth":1,"endDay":2}'
  );
  assert.equal((createCrossYearHoliday.parsed.normalizedPayload as Record<string, unknown>).priority, 2);
  assert.equal((createCrossYearHoliday.parsed.normalizedPayload as Record<string, unknown>).pairId, "custom-pair-2026");

  // 4) Invalid inputs are rejected cleanly with actionable errors.
  const invalidCases: Array<{ name: string; args: Record<string, unknown>; pattern: RegExp }> = [
    { name: "sx_create_slogan", args: { text: "Test", language: "fr" }, pattern: /Unsupported slogan language/i },
    { name: "sx_create_slogan", args: { text: "Test", language: "   " }, pattern: /cannot be empty/i },
    { name: "sx_create_slogan", args: { text: "Test", ruleType: "weekly" }, pattern: /Invalid slogan ruleType/i },
    { name: "sx_create_slogan", args: { text: "Test", ruleType: "default", ruleValue: '{"a":1}' }, pattern: /empty JSON/i },
    {
      name: "sx_create_slogan",
      args: { text: "Test", ruleType: "time_of_day", ruleValue: '{"start":8,"end":8}' },
      pattern: /start != end/i
    },
    {
      name: "sx_create_slogan",
      args: { text: "Test", ruleType: "time_of_day", ruleValue: '{"start":0,"end":24}' },
      pattern: /0 and 23/i
    },
    { name: "sx_create_slogan", args: { text: "Test", ruleType: "solar_term", ruleValue: "立春" }, pattern: /term/i },
    {
      name: "sx_create_slogan",
      args: { text: "Test", ruleType: "date_specific", ruleValue: "02-30" },
      pattern: /between 1 and 29/i
    },
    {
      name: "sx_create_slogan",
      args: { text: "Test", ruleType: "date_specific", ruleValue: '{"month":5,"day":1,"endMonth":5}' },
      pattern: /endMonth.*endDay/i
    },
    {
      name: "sx_create_slogan",
      args: { text: "Test", ruleType: "holiday", ruleValue: "2025-02-29" },
      pattern: /between 1 and 28/i
    },
    {
      name: "sx_create_slogan",
      args: { text: "English", language: "en", textEn: "Duplicate" },
      pattern: /only supported when 'language' is 'zh'/i
    },
    { name: "sx_create_slogan", args: { text: "Bad prio", priority: 1.5 }, pattern: /integer/i },
    { name: "sx_update_slogan", args: { id: 101 }, pattern: /at least one field/i },
    { name: "sx_update_slogan", args: { id: 101, ruleType: "solar_term" }, pattern: /term/i },
    { name: "sx_list_slogans", args: { language: "ja" }, pattern: /Unsupported slogan language/i }
  ];
  for (let i = 0; i < invalidCases.length; i += 1) {
    const tc = invalidCases[i];
    const res = await callTool(1510 + i, tc.name, tc.args);
    assert.equal(res.isError, true, `Expected error for case #${i} (${tc.name})`);
    assert.match(res.text, tc.pattern, `Unexpected error text for case #${i}: ${res.text}`);
  }

  // 5) Pair-aware pending updates:
  //    a) Updating shared metadata + both language copies on pair-morning (id 101) propagates to id 102.
  const updPair = await callTool(1540, "sx_update_slogan", {
    id: 101,
    textZh: "清晨好状态",
    textEn: "Fresh morning start",
    emoji: null,
    priority: 4,
    isEnabled: false,
    requestId: "slo-upd-pair"
  });
  assert.equal(updPair.isError, undefined);
  assert.deepEqual(updPair.parsed.normalizedPayload, {
    id: 101,
    textZh: "清晨好状态",
    textEn: "Fresh morning start",
    emoji: "",
    priority: 4,
    isEnabled: false
  });

  //    b) Adding English copy + shorthand ruleValue to solo zh slogan (id 103, date_specific).
  const updAddEn = await callTool(1541, "sx_update_slogan", {
    id: 103,
    textEn: "Happy New Year",
    ruleValue: "01-02",
    requestId: "slo-upd-add-en"
  });
  assert.equal(updAddEn.isError, undefined);
  assert.deepEqual(updAddEn.parsed.normalizedPayload, {
    id: 103,
    textEn: "Happy New Year",
    ruleValue: '{"month":1,"day":2}'
  });

  //    c) Deleting one side of pair-cny (id 104) removes BOTH 104 and sibling 105 in sx_list_slogans.
  const delPair = await callTool(1542, "sx_delete_slogan", {
    id: 104,
    requestId: "slo-del-pair"
  });
  assert.equal(delPair.isError, undefined);

  // 6) Verify sx_list_slogans pending overlay + normalized language filters.
  const listAll = await callTool(1550, "sx_list_slogans", {});
  assert.equal(listAll.isError, undefined);
  const allItems = listAll.parsed.items as Array<{
    id: number;
    language: string;
    text: string;
    emoji?: string | null;
    ruleType: string;
    ruleValue: string;
    priority: number;
    isEnabled: boolean;
    pairId?: string | null;
    pendingStatus?: string;
  }>;

  // Deleted pair-cny (104 & 105) must both be absent; unpaired 106 stays intact.
  assert.equal(allItems.some((s) => s.id === 104 || s.id === 105 || s.pairId === "pair-cny"), false);
  assert.equal(allItems.some((s) => s.id === 106 && s.text === "保持清醒"), true);

  // Pending bilingual create emitted both zh and en rows sharing pairId.
  const createdPairRows = allItems.filter((s) => s.pairId === pairPayload.pairId);
  assert.equal(createdPairRows.length, 2);
  assert.equal(createdPairRows.find((s) => s.language === "zh")?.text, "夜深了，早点休息");
  assert.equal(createdPairRows.find((s) => s.language === "en")?.text, "Late night, get some rest");
  assert.ok(createdPairRows.every((s) => s.pendingStatus === "queued_create" && s.priority === 5 && s.emoji === "🌙"));

  // Updated pair-morning propagated shared fields (emoji cleared, priority=4, isEnabled=false) & textZh/textEn.
  const morningZh = allItems.find((s) => s.id === 101);
  const morningEn = allItems.find((s) => s.id === 102);
  assert.ok(morningZh && morningEn);
  assert.equal(morningZh.text, "清晨好状态");
  assert.equal(morningEn.text, "Fresh morning start");
  assert.equal(morningZh.emoji, null);
  assert.equal(morningEn.emoji, null);
  assert.equal(morningZh.priority, 4);
  assert.equal(morningEn.priority, 4);
  assert.equal(morningZh.isEnabled, false);
  assert.equal(morningEn.isEnabled, false);
  assert.equal(morningZh.pendingStatus, "queued_update");
  assert.equal(morningEn.pendingStatus, "queued_update");

  // Solo zh slogan 103 got normalized ruleValue and appended pending en counterpart sharing pair-newyear.
  const newYearRows = allItems.filter((s) => s.pairId === "pair-newyear");
  assert.equal(newYearRows.length, 2);
  const newYearZh = newYearRows.find((s) => s.language === "zh");
  const newYearEn = newYearRows.find((s) => s.language === "en");
  assert.ok(newYearZh && newYearEn);
  assert.equal(newYearZh.id, 103);
  assert.equal(newYearZh.ruleValue, '{"month":1,"day":2}');
  assert.equal(newYearEn.id, -1);
  assert.equal(newYearEn.text, "Happy New Year");
  assert.equal(newYearEn.ruleType, "date_specific");
  assert.equal(newYearEn.ruleValue, '{"month":1,"day":2}');
  assert.equal(newYearEn.emoji, "🎉");
  assert.equal(newYearEn.pendingStatus, "queued_create");

  // Normalized language filter: 'zh-Hans' matches 'zh' rows only; 'en-GB' matches 'en' rows only.
  const listZh = await callTool(1551, "sx_list_slogans", { language: "zh-Hans" });
  const zhItems = listZh.parsed.items as Array<{ language: string; text: string }>;
  assert.ok(zhItems.length > 0);
  assert.ok(zhItems.every((s) => s.language === "zh"));
  assert.ok(zhItems.some((s) => s.text === "夜深了，早点休息"));

  const listEn = await callTool(1552, "sx_list_slogans", { language: "en-GB", enabledOnly: true });
  const enItems = listEn.parsed.items as Array<{ language: string; text: string; isEnabled: boolean }>;
  assert.ok(enItems.length > 0);
  assert.ok(enItems.every((s) => s.language === "en" && s.isEnabled));
  assert.ok(enItems.some((s) => s.text === "Late night, get some rest"));
  assert.ok(enItems.some((s) => s.text === "Happy New Year"));
  assert.equal(enItems.some((s) => s.text === "Fresh morning start"), false);
});

test("enforces BX text limits (name<=2000, note<=4000), exposes headline+note across summary/lists, and supports clearNote", async () => {
  const env = makeEnv();
  const foodId = "aaaaaaaa-1111-1111-1111-111111111111";
  const foodLegacyId = "bbbbbbbb-2222-2222-2222-222222222222";
  const skinId = "cccccccc-3333-3333-3333-333333333333";

  await callJson(env, "/sync/bx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.bx",
      appVersion: "1.2",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
        allowedDomains: ["food", "skin", "toilet", "workouts"],
        consentAcknowledged: true
      },
      catalog: {
        timeZoneIdentifier: "Asia/Shanghai",
        mealTypes: ["breakfast", "lunch", "dinner", "snack"],
        skinProducts: ["sunscreen", "moisturizer", "bodyLotion", "medicine", "other"]
      },
      summary: {
        timeZoneIdentifier: "Asia/Shanghai",
        today: {
          date: "2026-11-22",
          totalCalories: 780,
          unknownCaloriesCount: 0,
          mealCount: 1,
          meals: [
            {
              id: foodId,
              mealType: "lunch",
              name: "桌垫上；轻食鸡胸肉沙拉（视觉估算）\n\n鸡胸 180g，区间 520-680 kcal",
              calories: 600,
              eatenAt: "2026-11-22T04:10:00Z"
            }
          ]
        },
        days: []
      },
      datasets: {
        food: [
          {
            id: foodId,
            eatenAt: "2026-11-22T04:10:00Z",
            meal: "lunch",
            name: "轻食鸡胸肉沙拉",
            note: "桌垫拍摄；鸡胸肉 180g，区间 520-680 kcal，下单 11:50",
            calories: 600
          },
          {
            id: foodLegacyId,
            eatenAt: "2026-11-22T00:20:00Z",
            meal: "breakfast",
            name: "早餐：牛油果鸡蛋吐司（视觉估算）\n\nOrder #09，区间 380-450 kcal",
            calories: 410
          }
        ],
        skin: [
          {
            id: skinId,
            appliedAt: "2026-11-22T14:00:00Z",
            product: "medicine",
            name: "Adapalene 0.1%",
            note: "Thin layer on T-zone"
          }
        ],
        toilet: [],
        workouts: []
      }
    }
  });

  const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
    const res = await callJson(env, "/mcp", {
      method: "POST",
      body: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }
    });
    const result = res.data.result as { isError?: boolean; content: Array<{ text: string }> };
    const text = result.content[0].text;
    return {
      isError: result.isError === true,
      parsed: result.isError === true ? ({ error: text } as Record<string, unknown>) : (JSON.parse(text) as Record<string, unknown>)
    };
  };

  // Text limit boundaries.
  assert.equal((await callTool(2001, "bx_record_food", { name: "a".repeat(2000), note: "b".repeat(4000) })).isError, false);
  assert.equal((await callTool(2002, "bx_record_food", { name: "a".repeat(2001) })).isError, true);
  assert.equal((await callTool(2003, "bx_record_food", { name: "Ok", note: "b".repeat(4001) })).isError, true);
  assert.equal((await callTool(2004, "bx_update_food", { id: foodId, name: "a".repeat(2001) })).isError, true);
  assert.equal((await callTool(2005, "bx_update_food", { id: foodId, note: "b".repeat(4001) })).isError, true);

  assert.equal(
    (await callTool(2006, "bx_record_skin", { product: "moisturizer", name: "c".repeat(2000), note: "d".repeat(4000) })).isError,
    false
  );
  assert.equal((await callTool(2007, "bx_record_skin", { product: "moisturizer", name: "c".repeat(2001) })).isError, true);
  assert.equal((await callTool(2008, "bx_record_skin", { product: "moisturizer", brand: "c".repeat(2001) })).isError, true);
  assert.equal((await callTool(2009, "bx_record_skin", { product: "moisturizer", note: "d".repeat(4001) })).isError, true);
  assert.equal((await callTool(2010, "bx_update_skin", { id: skinId, note: "d".repeat(4001) })).isError, true);

  assert.equal((await callTool(2011, "bx_record_toilet", { kind: "urination", note: "e".repeat(4000) })).isError, false);
  assert.equal((await callTool(2012, "bx_record_toilet", { kind: "urination", note: "e".repeat(4001) })).isError, true);

  // Food note creation, in-place pending update, and clearNote.
  const recMeal = await callTool(2020, "bx_record_food", {
    name: "三文鱼poke碗",
    note: "三文鱼 120g + 糙米 140g，外卖 Order #902，区间 520-680 kcal，实际 18:40 进食",
    mealType: "dinner",
    calories: 600,
    recordedAt: "2026-11-22 18:40",
    requestId: "bx-food-poke"
  });
  assert.equal(recMeal.isError, false);
  assert.equal(
    (recMeal.parsed.normalizedPayload as Record<string, unknown>).note,
    "三文鱼 120g + 糙米 140g，外卖 Order #902，区间 520-680 kcal，实际 18:40 进食"
  );

  const updPendingFood = await callTool(2021, "bx_update_food", {
    id: "pending:bx-food-poke",
    note: "三文鱼 150g，区间 550-700 kcal"
  });
  assert.equal(updPendingFood.isError, false);
  assert.equal(updPendingFood.parsed.updatedPending, true);
  assert.equal((updPendingFood.parsed.normalizedPayload as Record<string, unknown>).note, "三文鱼 150g，区间 550-700 kcal");

  const clearPendingSkin = await callTool(2022, "bx_record_skin", {
    product: "sunscreen",
    name: "Biore UV",
    note: "出门前涂抹面部",
    requestId: "bx-skin-biore"
  });
  assert.equal(clearPendingSkin.isError, false);
  const clrSkin = await callTool(2023, "bx_update_skin", {
    id: "pending:bx-skin-biore",
    clearNote: true
  });
  assert.equal(clrSkin.isError, false);
  assert.equal((clrSkin.parsed.normalizedPayload as Record<string, unknown>).note, undefined);

  const clrCommittedSkin = await callTool(2024, "bx_update_skin", {
    id: skinId,
    clearNote: true,
    requestId: "bx-skin-clr"
  });
  assert.equal(clrCommittedSkin.isError, false);
  assert.equal((clrCommittedSkin.parsed.normalizedPayload as Record<string, unknown>).clearNote, true);

  // Verify bx_get_summary, bx_list_food, and bx_list_skin surface headline & note and search note text.
  const summaryRes = await callTool(2025, "bx_get_summary", { date: "2026-11-22" });
  const summaryMeals = (summaryRes.parsed.committedDay as { meals: Array<{ headline?: string; note?: string | null }> }).meals;
  assert.equal(summaryMeals[0].headline, "轻食鸡胸肉沙拉");
  assert.equal(summaryMeals[0].note, "鸡胸 180g，区间 520-680 kcal");

  const foodListAll = await callTool(2026, "bx_list_food", {});
  const foodItems = foodListAll.parsed.items as Array<{ id: string; headline?: string; note?: string | null }>;
  const legacyFood = foodItems.find((i) => i.id === foodLegacyId);
  assert.equal(legacyFood?.headline, "牛油果鸡蛋吐司");
  assert.equal(legacyFood?.note, "Order #09，区间 380-450 kcal");

  const pokeSearch = await callTool(2027, "bx_list_food", { query: "550-700" });
  const pokeItems = pokeSearch.parsed.items as Array<{ id: string; headline?: string; note?: string | null }>;
  assert.equal(pokeItems.length, 1);
  assert.equal(pokeItems[0].headline, "三文鱼poke碗");

  const skinList = await callTool(2028, "bx_list_skin", {});
  const skinItems = skinList.parsed.items as Array<{ id: string; headline?: string; note?: string | null }>;
  assert.equal(skinItems.find((s) => s.id === skinId)?.note, null);
  assert.equal(skinItems.find((s) => s.id === "pending:bx-skin-biore")?.headline, "Biore UV");
});

test("supports BX setsText shorthand, latest/workoutDate targeting, and bx_set_workout_exercises batch writes & permissions", async () => {
  const env = makeEnv();
  const workoutNov22 = "11111111-aaaa-1111-1111-111111111111";
  const workoutNov21 = "22222222-bbbb-2222-2222-222222222222";
  const committedPulldownEntry = "33333333-cccc-3333-3333-333333333333";

  const snapshotBase = (permission: "appendOnly" | "readWrite") => ({
    bundleId: "ai.chaox.bx",
    appVersion: "1.2",
    permission,
    capabilities: ["workouts", "food", "skin", "toilet"],
    catalog: { timeZoneIdentifier: "Asia/Shanghai" },
    summary: { today: { date: "2026-11-22" }, days: [] },
    datasets: {
      exercises: [
        {
          id: "aaaaaaaa-0000-0000-0000-000000000001",
          key: "barbellBenchPress",
          nameZh: "杠铃卧推",
          nameEn: "Barbell Bench Press",
          aliases: ["Bench Press", "卧推"],
          group: "chest",
          equipment: ["barbell"]
        },
        {
          id: "bbbbbbbb-0000-0000-0000-000000000002",
          key: "latPulldown",
          nameZh: "高位下拉",
          nameEn: "Lat Pulldown",
          aliases: ["Pulldown"],
          group: "back",
          equipment: ["cableMachine"]
        },
        {
          id: "cccccccc-0000-0000-0000-000000000003",
          key: "barbellRow",
          nameZh: "杠铃划船",
          nameEn: "Barbell Row",
          aliases: ["Bent Over Row"],
          group: "back",
          equipment: ["barbell"]
        }
      ],
      workouts: [
        {
          id: workoutNov22,
          source: "healthKit",
          start: "2026-11-22T18:00:00+08:00",
          end: "2026-11-22T19:00:00+08:00",
          durationMinutes: 60,
          healthActivityName: "traditionalStrengthTraining",
          effectiveActivityName: "traditionalStrengthTraining",
          canChooseType: false,
          frameReadOnly: true,
          exercises: [
            {
              entryId: committedPulldownEntry,
              workoutId: workoutNov22,
              exerciseId: "bbbbbbbb-0000-0000-0000-000000000002",
              exerciseKey: "latPulldown",
              nameZh: "高位下拉",
              nameEn: "Lat Pulldown",
              muscleGroup: "back",
              equipment: ["cableMachine"],
              position: 0,
              setGroups: [{ reps: 12, sets: 3, weightKg: 45 }]
            }
          ]
        },
        {
          id: workoutNov21,
          source: "healthKit",
          start: "2026-11-21T17:00:00+08:00",
          end: "2026-11-21T17:45:00+08:00",
          durationMinutes: 45,
          healthActivityName: "other",
          effectiveActivityName: "other",
          canChooseType: true,
          frameReadOnly: true,
          exercises: []
        }
      ]
    }
  });

  const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
    const res = await callJson(env, "/mcp", {
      method: "POST",
      body: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }
    });
    const result = res.data.result as { isError?: boolean; content: Array<{ text: string }> };
    const text = result.content[0].text;
    return {
      isError: result.isError === true,
      parsed: result.isError === true ? ({ error: text } as Record<string, unknown>) : (JSON.parse(text) as Record<string, unknown>)
    };
  };

  // appendOnly rejects batch set_workout_exercises (requires update permission).
  await callJson(env, "/sync/bx/snapshot", { method: "PUT", body: snapshotBase("appendOnly") });
  const deniedBatch = await callTool(2100, "bx_set_workout_exercises", {
    workoutId: "latest",
    text: "Bench Press 60kg 8x3"
  });
  assert.equal(deniedBatch.isError, true);

  // Switch to readWrite and test full suite.
  await callJson(env, "/sync/bx/snapshot", { method: "PUT", body: snapshotBase("readWrite") });

  // Invalid setsText shorthand & missing target rejected.
  assert.equal((await callTool(2101, "bx_add_workout_exercise", { workoutId: "latest", exercise: "Bench Press", setsText: "invalid" })).isError, true);
  assert.equal((await callTool(2102, "bx_add_workout_exercise", { workoutId: "latest", exercise: "Bench Press", setsText: "60kg 8x25" })).isError, true);
  assert.equal((await callTool(2103, "bx_add_workout_exercise", { exercise: "Bench Press", setsText: "60kg 8x3" })).isError, true);

  // Multi-weight & Chinese shorthand on latest + workoutDate.
  const addMulti = await callTool(2104, "bx_add_workout_exercise", {
    workoutId: "latest",
    exercise: "Bench Press",
    setsText: "40kg 15x2 45kg 10x1",
    requestId: "ex-add-bench"
  });
  assert.equal(addMulti.isError, false);
  const addMultiPayload = addMulti.parsed.normalizedPayload as Record<string, unknown>;
  assert.equal(addMultiPayload.workoutId, "latest");
  assert.deepEqual(addMultiPayload.setGroups, [
    { reps: 15, sets: 2, weightKg: 40 },
    { reps: 10, sets: 1, weightKg: 45 }
  ]);

  const addChinese = await callTool(2105, "bx_add_workout_exercise", {
    workoutDate: "2026-11-21",
    exercise: "杠铃划船",
    setsText: "50kg 12次3组",
    requestId: "ex-add-row"
  });
  assert.equal(addChinese.isError, false);
  assert.deepEqual((addChinese.parsed.normalizedPayload as Record<string, unknown>).setGroups, [
    { reps: 12, sets: 3, weightKg: 50 }
  ]);

  // bx_update_workout_exercise targeting committed entry via workoutId:'latest' + targetExercise & rename + setsText.
  const updCommitted = await callTool(2106, "bx_update_workout_exercise", {
    workoutId: "latest",
    targetExercise: "Lat Pulldown",
    exercise: "barbellRow",
    setsText: "60kg 8x3",
    requestId: "ex-upd-pulldown"
  });
  assert.equal(updCommitted.isError, false);
  assert.equal(updCommitted.parsed.resolvedWorkoutId, workoutNov22);
  assert.equal(updCommitted.parsed.resolvedEntryId, committedPulldownEntry);
  assert.deepEqual(updCommitted.parsed.normalizedPayload, {
    entryId: committedPulldownEntry,
    exercise: "barbellRow",
    setGroups: [{ reps: 8, sets: 3, weightKg: 60 }],
    setsText: "60kg 8x3"
  });

  // bx_update_workout_exercise targeting pending create via workoutDate edits pending in-place!
  const updPending = await callTool(2107, "bx_update_workout_exercise", {
    workoutDate: "2026-11-21",
    exercise: "barbellRow",
    setsText: "55kg 10x4"
  });
  assert.equal(updPending.isError, false);
  assert.equal(updPending.parsed.updatedPending, true);
  assert.equal(updPending.parsed.requestId, "ex-add-row");
  assert.deepEqual((updPending.parsed.normalizedPayload as Record<string, unknown>).setGroups, [
    { reps: 10, sets: 4, weightKg: 55 }
  ]);

  // Batch bx_set_workout_exercises: both validation errors and success with text+replace & exercises array.
  assert.equal(
    (
      await callTool(2108, "bx_set_workout_exercises", {
        workoutId: "latest",
        text: "Bench Press 60kg 8x3",
        exercises: [{ exercise: "Bench Press", setsText: "60kg 8x3" }]
      })
    ).isError,
    true
  );

  const batchExercises = await callTool(2109, "bx_set_workout_exercises", {
    workoutDate: "2026-11-21",
    replace: true,
    exercises: [
      { exercise: "Bench Press", setsText: "60kg 8x3" },
      { exercise: "Lat Pulldown", setGroups: [{ reps: 12, sets: 3, weightKg: 45 }] }
    ],
    requestId: "ex-batch-arr"
  });
  assert.equal(batchExercises.isError, false);
  assert.deepEqual(batchExercises.parsed.normalizedPayload, {
    workoutDate: "2026-11-21",
    replace: true,
    exercises: [
      { exercise: "barbellBenchPress", setGroups: [{ reps: 8, sets: 3, weightKg: 60 }], setsText: "60kg 8x3" },
      { exercise: "latPulldown", setGroups: [{ reps: 12, sets: 3, weightKg: 45 }] }
    ],
    stableID: "bx:remote:ex-batch-arr"
  });

  const batchMultiline = await callTool(2110, "bx_set_workout_exercises", {
    workoutId: "latest",
    replace: false,
    text: "BX-WORKOUT\nBarbell Row | 70kg 8x3",
    requestId: "ex-batch-text"
  });
  assert.equal(batchMultiline.isError, false);

  // Verify workout overlay computes overlaid entries and sets/volume.
  const listW = await callTool(2111, "bx_list_workouts", {});
  const workouts = listW.parsed.items as Array<{
    id: string;
    exercises: Array<{ exerciseKey: string; setGroups: Array<{ reps: number; sets: number; weightKg?: number }> }>;
  }>;
  const nov21 = workouts.find((w) => w.id === workoutNov21);
  assert.equal(nov21?.exercises.length, 2);
  assert.equal(nov21?.exercises[0].exerciseKey, "barbellBenchPress");
  assert.equal(nov21?.exercises[1].exerciseKey, "latPulldown");

  const nov22 = workouts.find((w) => w.id === workoutNov22);
  assert.ok(nov22 && nov22.exercises.some((e) => e.exerciseKey === "barbellRow"));

  // Check prompts/get reflect new BX conventions.
  const mealPrompt = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 2112, method: "prompts/get", params: { name: "log_meal_photo", arguments: {} } }
  });
  const mealPromptText = (mealPrompt.data.result as { messages: Array<{ content: { text: string } }> }).messages[0].content.text;
  assert.match(mealPromptText, /区间 520-680 kcal/);

  const workoutPrompt = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 2113, method: "prompts/get", params: { name: "log_workout_session", arguments: {} } }
  });
  const workoutPromptText = (workoutPrompt.data.result as { messages: Array<{ content: { text: string } }> }).messages[0].content.text;
  assert.match(workoutPromptText, /bx_set_workout_exercises/);
  assert.match(workoutPromptText, /setsText/);
});

test("SX v71 credential metadata parity, filters, link date rules, FX fields, and vault secret rejection", async () => {
  const env = makeEnv();

  const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
    const res = await callJson(env, "/mcp", {
      method: "POST",
      body: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }
    });
    assert.equal(res.status, 200);
    const result = res.data.result as { isError?: boolean; content: Array<{ text: string }> };
    const text = result.content[0]?.text ?? "";
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // Plain error text.
    }
    return { isError: Boolean(result.isError), text, parsed };
  };

  const now = new Date();
  const inThreeDays = new Date(now.getTime() + 3 * 86_400_000).toISOString();
  const threeDaysAgo = new Date(now.getTime() - 3 * 86_400_000).toISOString();
  const inFortyDays = new Date(now.getTime() + 40 * 86_400_000).toISOString();

  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "1.4.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
        allowedDomains: ["projects", "expenses", "incomes", "tags", "slogans", "credentials"],
        consentAcknowledged: true
      },
      capabilities: ["projects", "expenses", "incomes", "tags", "slogans", "credentials"],
      catalog: {
        timeZoneIdentifier: "Asia/Shanghai",
        summaryCurrency: "CNY",
        supportedCurrencies: ["CNY", "USD"],
        projects: [
          {
            id: "1",
            name: "OpenAI API",
            currency: "USD",
            type: "autoRenew",
            cycle: "monthly",
            supportsExpense: true,
            supportsIncome: false
          }
        ]
      },
      summary: {
        summaryCurrency: "CNY",
        expense: {
          month: {
            period: "month",
            mode: "expense",
            currency: "CNY",
            netTotal: 144,
            recordCount: 1,
            fxEstimatedCount: 1,
            fxPendingCount: 2
          }
        },
        income: {}
      },
      datasets: {
        projects: [
          {
            id: 1,
            name: "OpenAI API",
            price: 20,
            currency: "USD",
            cycle: "monthly",
            priceType: "fixed",
            projectType: "autoRenew",
            cashFlowSides: "expenseOnly",
            supportsExpense: true,
            supportsIncome: false,
            startDate: "2026-01-01T00:00:00Z",
            isAutoRenew: true,
            notes: "",
            expenseCount: 1,
            incomeCount: 0,
            credentialLinkCount: 1,
            deletable: false
          }
        ],
        expenses: [
          {
            id: 10,
            projectId: 1,
            projectName: "OpenAI API",
            amount: 20,
            netAmount: 20,
            refundTotal: 0,
            currency: "USD",
            tags: ["AI"],
            notes: "API credit",
            paidAt: "2026-11-20T04:00:00Z",
            localDate: "2026-11-20",
            localHour: 12,
            displayDate: "2026-11-20-12",
            fxState: "auto",
            fxRate: 7.2
          }
        ],
        credentials: [
          {
            id: 11,
            username: "org-prod-key",
            type: "API Key",
            website: "https://platform.openai.com",
            issuer: "OpenAI",
            category: "apiKey",
            email: "ops@example.com",
            phone: "+86-13800000001",
            additionalWebsites: ["https://api.openai.com", "https://status.openai.com"],
            isPinned: true,
            expiresAt: inThreeDays,
            updatedAt: "2026-11-20T04:00:00Z",
            hasPassword: true,
            hasTotp: false,
            hasCustomFields: true,
            createdAt: "2026-01-01T00:00:00Z",
            linkCount: 1,
            links: [
              {
                projectId: 1,
                projectName: "OpenAI API",
                projectType: "autoRenew",
                startDate: "2026-01-01T00:00:00Z",
                hasStartDate: true,
                endDate: null,
                isAutoRenew: true,
                nextRenewalDate: inFortyDays,
                effectiveNextRenewalDate: inFortyDays,
                renewalHour: 9,
                renewalWeekdays: 127,
                status: "autoRenew",
                isExpiringSoon: false
              }
            ]
          },
          {
            id: 12,
            username: "expired-cert",
            type: "Cert",
            website: "https://old.example.com",
            issuer: "OldCert",
            category: "license",
            email: "",
            phone: "",
            additionalWebsites: [],
            isPinned: false,
            expiresAt: threeDaysAgo,
            updatedAt: "2026-10-01T00:00:00Z",
            hasPassword: false,
            hasTotp: false,
            hasCustomFields: false,
            createdAt: "2025-01-01T00:00:00Z",
            linkCount: 0,
            links: []
          }
        ]
      }
    }
  });

  // 1) Read parity: v71 fields, computed link fields, FX fields, and filters.
  const allCreds = await callTool(2201, "sx_list_credentials", {});
  assert.equal(allCreds.isError, false);
  const items = allCreds.parsed.items as Array<Record<string, unknown>>;
  assert.equal(items.length, 2);
  const prodCred = items.find((c) => c.id === 11)!;
  assert.equal(prodCred.category, "apiKey");
  assert.equal(prodCred.email, "ops@example.com");
  assert.equal(prodCred.phone, "+86-13800000001");
  assert.deepEqual(prodCred.additionalWebsites, ["https://api.openai.com", "https://status.openai.com"]);
  assert.equal(prodCred.isPinned, true);
  assert.equal(prodCred.hasPassword, true);
  assert.equal(prodCred.hasTotp, false);
  assert.equal(prodCred.hasCustomFields, true);
  const prodLinks = prodCred.links as Array<Record<string, unknown>>;
  assert.equal(prodLinks[0].status, "autoRenew");
  assert.equal(prodLinks[0].projectType, "autoRenew");
  assert.equal(prodLinks[0].effectiveNextRenewalDate, inFortyDays);

  // Filters: category, pinned, expiringOnly (must exclude already-expired #12), unlinkedOnly, expanded query.
  const byCategory = await callTool(2202, "sx_list_credentials", { category: "apiKey" });
  assert.deepEqual((byCategory.parsed.items as Array<{ id: number }>).map((c) => c.id), [11]);

  const pinnedOnly = await callTool(2203, "sx_list_credentials", { pinned: true });
  assert.deepEqual((pinnedOnly.parsed.items as Array<{ id: number }>).map((c) => c.id), [11]);

  const expiringOnly = await callTool(2204, "sx_list_credentials", { expiringOnly: true });
  assert.deepEqual((expiringOnly.parsed.items as Array<{ id: number }>).map((c) => c.id), [11]);

  const unlinkedOnly = await callTool(2205, "sx_list_credentials", { unlinkedOnly: true });
  assert.deepEqual((unlinkedOnly.parsed.items as Array<{ id: number }>).map((c) => c.id), [12]);

  const byEmailQuery = await callTool(2206, "sx_list_credentials", { query: "ops@example.com" });
  assert.deepEqual((byEmailQuery.parsed.items as Array<{ id: number }>).map((c) => c.id), [11]);

  const byExtraSiteQuery = await callTool(2207, "sx_list_credentials", { query: "status.openai.com" });
  assert.deepEqual((byExtraSiteQuery.parsed.items as Array<{ id: number }>).map((c) => c.id), [11]);

  // FX metadata preserved in summary and expenses.
  const summaryRes = await callTool(2208, "sx_get_summary", { period: "month", mode: "expense" });
  assert.equal(summaryRes.isError, false);
  const bucket = summaryRes.parsed.committedBucket as { fxEstimatedCount?: number; fxPendingCount?: number };
  assert.equal(bucket.fxEstimatedCount, 1);
  assert.equal(bucket.fxPendingCount, 2);

  const expList = await callTool(2209, "sx_list_expenses", {});
  const firstExp = (expList.parsed.items as Array<Record<string, unknown>>)[0];
  assert.equal(firstExp.fxState, "auto");
  assert.equal(firstExp.fxRate, 7.2);

  // 2) Reject Vault secret fields (including customFields) and invalid category.
  for (const forbidden of ["password", "authenticator", "recoveryCodes", "notes", "customFields"]) {
    const blockedCreate = await callTool(2210, "sx_create_credential", {
      username: "bad-user",
      [forbidden]: "secret-value"
    });
    assert.equal(blockedCreate.isError, true, `Expected rejection for create ${forbidden}`);
    assert.match(blockedCreate.text, /Credential Vault/i);

    const blockedUpdate = await callTool(2211, "sx_update_credential", {
      id: 11,
      [forbidden]: "secret-value"
    });
    assert.equal(blockedUpdate.isError, true, `Expected rejection for update ${forbidden}`);
    assert.match(blockedUpdate.text, /Credential Vault/i);
  }

  const badCategory = await callTool(2212, "sx_create_credential", {
    username: "bad-cat",
    category: "bankAccount"
  });
  assert.equal(badCategory.isError, true);
  assert.match(badCategory.text, /Invalid credential category/i);

  // 3) Create & update with v71 fields + pending overlay verification.
  const created = await callTool(2213, "sx_create_credential", {
    username: "root@vps",
    category: "SERVER",
    email: "admin@vps.example",
    phone: "+1-555-0100",
    additionalWebsites: ["https://panel.vps.example", "https://panel.vps.example", "  "],
    isPinned: true,
    expiresAt: "2027-01-15",
    requestId: "cred-v71-create"
  });
  assert.equal(created.isError, false);
  assert.deepEqual(created.parsed.normalizedPayload, {
    username: "root@vps",
    category: "server",
    email: "admin@vps.example",
    phone: "+1-555-0100",
    additionalWebsites: ["https://panel.vps.example"],
    isPinned: true,
    expiresAt: "2027-01-14T16:00:00.000Z"
  });

  const conflictClear = await callTool(2214, "sx_update_credential", {
    id: 11,
    expiresAt: "2027-02-01",
    clearExpiresAt: true
  });
  assert.equal(conflictClear.isError, true);

  const updated = await callTool(2215, "sx_update_credential", {
    id: 11,
    category: "license",
    isPinned: false,
    clearExpiresAt: true,
    additionalWebsites: ["https://console.openai.com"],
    requestId: "cred-v71-update"
  });
  assert.equal(updated.isError, false);

  // 4) Turning off isAutoRenew on link preserves effectiveNextRenewalDate as endDate in pending overlay.
  const turnOffRenew = await callTool(2216, "sx_update_credential_link", {
    credentialId: 11,
    projectId: 1,
    isAutoRenew: false,
    requestId: "cred-v71-turnoff-renew"
  });
  assert.equal(turnOffRenew.isError, false);

  const listedAfterMutations = await callTool(2217, "sx_list_credentials", {});
  const updatedItems = listedAfterMutations.parsed.items as Array<Record<string, unknown>>;
  const cred11After = updatedItems.find((c) => c.id === 11)!;
  assert.equal(cred11After.category, "license");
  assert.equal(cred11After.isPinned, false);
  assert.equal(cred11After.expiresAt, null);
  assert.deepEqual(cred11After.additionalWebsites, ["https://console.openai.com"]);
  const link11After = (cred11After.links as Array<Record<string, unknown>>)[0];
  assert.equal(link11After.isAutoRenew, false);
  assert.equal(link11After.endDate, inFortyDays);
  assert.equal(link11After.nextRenewalDate, null);

  const pendingCreated = updatedItems.find((c) => c.id === -1)!;
  assert.equal(pendingCreated.category, "server");
  assert.equal(pendingCreated.isPinned, true);
  assert.deepEqual(pendingCreated.additionalWebsites, ["https://panel.vps.example"]);
});

test("SX strictly rejects invalid/non-positive IDs (never clamps -1 to 1), exposes pendingRequestId on all overlays, and supports pendingRequestId on projects & credentials", async () => {
  const env = makeEnv();

  const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
    const res = await callJson(env, "/mcp", {
      method: "POST",
      body: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }
    });
    const result = res.data.result as { isError?: boolean; content: Array<{ text: string }> };
    const text = result.content[0].text;
    return {
      isError: Boolean(result.isError),
      text,
      parsed: result.isError ? null : (JSON.parse(text) as Record<string, unknown>)
    };
  };

  // 1) Verify MCP tool schemas never declare minimum: 1 on SX entity/reference IDs
  // (preventing client/proxy clamping of -1 to 1) and advertise pendingRequestId for projects & credentials.
  const toolsListRes = await callJson(env, "/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 2300, method: "tools/list", params: {} }
  });
  const tools = (
    toolsListRes.data.result as {
      tools: Array<{
        name: string;
        inputSchema?: { required?: string[]; properties?: Record<string, Record<string, unknown>> };
      }>;
    }
  ).tools;
  const sxIdProps = new Set(["id", "projectId", "credentialId", "paymentId", "incomeId"]);
  for (const tool of tools) {
    if (!tool.name.startsWith("sx_")) continue;
    const props = tool.inputSchema?.properties ?? {};
    for (const [propName, schema] of Object.entries(props)) {
      if (sxIdProps.has(propName)) {
        assert.equal(
          schema.minimum,
          undefined,
          `Tool ${tool.name}.${propName} must not set schema minimum (could clamp -1 to 1)`
        );
      }
    }
  }
  for (const name of ["sx_update_project", "sx_delete_project", "sx_update_credential", "sx_delete_credential"]) {
    const tool = tools.find((entry) => entry.name === name);
    assert.ok(tool, `Missing tool ${name}`);
    assert.ok(tool.inputSchema?.properties?.pendingRequestId, `${name} must declare pendingRequestId`);
    assert.ok(!(tool.inputSchema?.required ?? []).includes("id"), `${name} must not require id when pendingRequestId is supported`);
  }

  // Seed synced SX snapshot & datasets (including Project #1 Apple Developer, Credential #11, Expense #101, Income #201, Tag #301, Slogan #401).
  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "1.4.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
        allowedDomains: ["projects", "expenses", "incomes", "tags", "slogans", "credentials"],
        consentAcknowledged: true
      },
      capabilities: ["projects", "expenses", "incomes", "tags", "slogans", "credentials"],
      catalog: {
        summaryCurrency: "USD",
        supportedCurrencies: ["CNY", "USD"],
        timeZoneIdentifier: "Asia/Shanghai",
        projects: [
          {
            id: 1,
            name: "Apple Developer",
            currency: "USD",
            supportsExpense: true,
            supportsIncome: true
          }
        ],
        tags: ["Work"]
      },
      datasets: {
        projects: [
          {
            id: 1,
            name: "Apple Developer",
            price: 99,
            currency: "USD",
            cycle: "yearly",
            priceType: "fixed",
            projectType: "autoRenew",
            cashFlowSides: "both",
            supportsExpense: true,
            supportsIncome: true,
            startDate: "2025-01-01T00:00:00Z",
            endDate: null,
            isAutoRenew: true,
            notes: "Original synced notes",
            expenseCount: 1,
            incomeCount: 1,
            credentialLinkCount: 1,
            deletable: false
          }
        ],
        expenses: [
          {
            id: 101,
            projectId: 1,
            projectName: "Apple Developer",
            amount: 99,
            netAmount: 99,
            refundTotal: 0,
            currency: "USD",
            tags: ["Work"],
            notes: "Annual renewal",
            paidAt: "2026-12-01T04:00:00Z",
            refunds: []
          }
        ],
        incomes: [
          {
            id: 201,
            projectId: 1,
            projectName: "Apple Developer",
            amount: 500,
            netAmount: 500,
            reversalTotal: 0,
            currency: "USD",
            tags: ["Work"],
            notes: "App Store payout",
            receivedAt: "2026-12-01T04:00:00Z",
            reversals: []
          }
        ],
        tags: [{ id: 301, name: "Work", expenseCount: 1, incomeCount: 1 }],
        slogans: [
          {
            id: 401,
            language: "zh",
            text: "稳步前行",
            emoji: null,
            ruleType: "default",
            ruleValue: "{}",
            priority: 10,
            isEnabled: true,
            pairId: null
          }
        ],
        credentials: [
          {
            id: 11,
            username: "ops@apple.dev",
            type: "Login",
            website: "developer.apple.com",
            issuer: "Apple",
            category: "login",
            email: "ops@apple.dev",
            phone: "",
            additionalWebsites: [],
            isPinned: false,
            expiresAt: null,
            updatedAt: "2026-12-01T00:00:00Z",
            createdAt: "2025-01-01T00:00:00Z",
            linkCount: 1,
            links: [
              {
                projectId: 1,
                projectName: "Apple Developer",
                projectType: "autoRenew",
                startDate: "2025-01-01T00:00:00Z",
                hasStartDate: true,
                endDate: null,
                isAutoRenew: true,
                nextRenewalDate: "2027-01-01T00:00:00Z",
                effectiveNextRenewalDate: "2027-01-01T00:00:00Z",
                renewalHour: 9,
                renewalWeekdays: 127
              }
            ]
          }
        ]
      }
    }
  });

  // 2) Exact live repro: create queued project -> list returns pendingRequestId ->
  // sx_update_project(id: -1) is rejected without touching Project #1 -> pendingRequestId updates & cancels cleanly.
  const tempProjReqId = "chaox-sx-maint-test-project-20261208";
  const createdProj = await callTool(2301, "sx_create_project", {
    name: "CHAOX-TEST-20261208",
    price: 10,
    currency: "USD",
    requestId: tempProjReqId
  });
  assert.equal(createdProj.isError, false);

  const listedProjects = await callTool(2302, "sx_list_projects", {});
  assert.equal(listedProjects.isError, false);
  const projectItems = listedProjects.parsed!.items as Array<Record<string, unknown>>;
  const queuedProj = projectItems.find((p) => p.name === "CHAOX-TEST-20261208");
  assert.ok(queuedProj);
  assert.equal(queuedProj.id, -1);
  assert.equal(queuedProj.pendingStatus, "queued_create");
  assert.equal(queuedProj.pendingRequestId, tempProjReqId);

  const badNegProjUpdate = await callTool(2303, "sx_update_project", {
    id: -1,
    notes: "Must not mutate Project #1"
  });
  assert.equal(badNegProjUpdate.isError, true);
  assert.match(badNegProjUpdate.text, /Invalid 'id' \(-1\)/);
  assert.match(badNegProjUpdate.text, /pendingRequestId/);

  const ambiguousProjUpdate = await callTool(2304, "sx_update_project", {
    id: 1,
    pendingRequestId: tempProjReqId,
    notes: "Ambiguous"
  });
  assert.equal(ambiguousProjUpdate.isError, true);
  assert.match(ambiguousProjUpdate.text, /not both/i);

  // Confirm Project #1 was NOT mutated and no update_project was queued.
  const pendingAfterBad = await callTool(2305, "chaox_list_pending", { app: "sx" });
  assert.equal(pendingAfterBad.parsed!.totalCount, 1);
  const projectsAfterBad = await callTool(2306, "sx_list_projects", {});
  const proj1 = (projectsAfterBad.parsed!.items as Array<Record<string, unknown>>).find((p) => p.id === 1)!;
  assert.equal(proj1.name, "Apple Developer");
  assert.equal(proj1.notes, "Original synced notes");
  assert.equal(proj1.pendingStatus, undefined);

  // In-place patch via pendingRequestId.
  const patchedProj = await callTool(2307, "sx_update_project", {
    pendingRequestId: tempProjReqId,
    name: "CHAOX-TEST-UPDATED",
    price: 25.5,
    projectType: "autoRenew",
    notes: "Updated while pending"
  });
  assert.equal(patchedProj.isError, false);
  assert.equal(patchedProj.parsed!.updatedPending, true);
  assert.equal((patchedProj.parsed!.normalizedPayload as Record<string, unknown>).isAutoRenew, true);

  const projectsAfterPatch = await callTool(2308, "sx_list_projects", {});
  const patchedQueuedProj = (projectsAfterPatch.parsed!.items as Array<Record<string, unknown>>).find(
    (p) => p.pendingRequestId === tempProjReqId
  )!;
  assert.equal(patchedQueuedProj.name, "CHAOX-TEST-UPDATED");
  assert.equal(patchedQueuedProj.price, 25.5);
  assert.equal(patchedQueuedProj.projectType, "autoRenew");
  assert.equal(patchedQueuedProj.isAutoRenew, true);
  assert.equal(patchedQueuedProj.notes, "Updated while pending");

  // Cancel queued project create via sx_delete_project(pendingRequestId).
  const cancelledProj = await callTool(2309, "sx_delete_project", {
    pendingRequestId: tempProjReqId
  });
  assert.equal(cancelledProj.isError, false);
  assert.equal(cancelledProj.parsed!.cancelledPending, true);
  assert.equal(cancelledProj.parsed!.op, "create_project");
  const pendingAfterCancel = await callTool(2310, "chaox_list_pending", { app: "sx" });
  assert.equal(pendingAfterCancel.parsed!.totalCount, 0);

  // Concurrent sync receipt fallback for projects + cross-entity receipt op guard.
  await callTool(2311, "sx_create_project", {
    name: "Synced-Fallback-Proj",
    requestId: "proj-sync-fallback"
  });
  await callJson(env, "/sync/sx/ack", {
    method: "POST",
    body: {
      receipts: [
        {
          schemaVersion: SCHEMA_VERSION,
          requestId: "proj-sync-fallback",
          app: "sx",
          op: "create_project",
          status: "applied",
          processedAt: "2026-12-08T08:00:00.000Z",
          recordId: "42"
        }
      ]
    }
  });
  const wrongEntityFallback = await callTool(2312, "sx_update_credential", {
    pendingRequestId: "proj-sync-fallback",
    username: "wrong-entity"
  });
  assert.equal(wrongEntityFallback.isError, true);
  assert.match(wrongEntityFallback.text, /expected 'create_credential'/);

  const fallbackProjUpd = await callTool(2313, "sx_update_project", {
    pendingRequestId: "proj-sync-fallback",
    notes: "Resolved after sync",
    requestId: "proj-fallback-upd"
  });
  assert.equal(fallbackProjUpd.isError, false);
  assert.equal(fallbackProjUpd.parsed!.resolvedFromSyncedReceipt, true);
  assert.equal((fallbackProjUpd.parsed!.normalizedPayload as Record<string, unknown>).id, 42);

  const fallbackProjDel = await callTool(2314, "sx_delete_project", {
    pendingRequestId: "proj-sync-fallback",
    requestId: "proj-fallback-del"
  });
  assert.equal(fallbackProjDel.isError, false);
  assert.equal(fallbackProjDel.parsed!.resolvedFromSyncedReceipt, true);
  assert.equal((fallbackProjDel.parsed!.normalizedPayload as Record<string, unknown>).id, 42);

  await callTool(2315, "chaox_cancel_pending", { requestId: "proj-fallback-upd" });
  await callTool(2316, "chaox_cancel_pending", { requestId: "proj-fallback-del" });

  // 3) Full pendingRequestId parity for credentials (create -> list -> reject id:-1 -> patch incl clearExpiresAt -> cancel -> sync fallback).
  const tempCredReqId = "cred-pending-parity-1";
  const createdCred = await callTool(2320, "sx_create_credential", {
    username: "temp-api@example.com",
    category: "apiKey",
    expiresAt: "2027-06-01",
    projectName: "Apple Developer",
    requestId: tempCredReqId
  });
  assert.equal(createdCred.isError, false);

  const listedCreds = await callTool(2321, "sx_list_credentials", {});
  const queuedCred = (listedCreds.parsed!.items as Array<Record<string, unknown>>).find(
    (c) => c.pendingRequestId === tempCredReqId
  )!;
  assert.ok(queuedCred);
  assert.equal(queuedCred.id, -1);
  assert.equal(queuedCred.pendingStatus, "queued_create");
  const queuedCredLinks = queuedCred.links as Array<Record<string, unknown>>;
  assert.equal(queuedCredLinks.length, 1);
  assert.equal(queuedCredLinks[0].pendingStatus, "queued_create");
  assert.equal(queuedCredLinks[0].pendingRequestId, tempCredReqId);
  assert.equal(queuedCredLinks[0].projectType, "autoRenew");

  const badNegCredUpdate = await callTool(2322, "sx_update_credential", {
    id: -1,
    username: "must-not-touch-11"
  });
  assert.equal(badNegCredUpdate.isError, true);
  assert.match(badNegCredUpdate.text, /Invalid 'id' \(-1\)/);

  const patchedCred = await callTool(2323, "sx_update_credential", {
    pendingRequestId: tempCredReqId,
    username: "temp-api-updated@example.com",
    isPinned: true,
    clearExpiresAt: true
  });
  assert.equal(patchedCred.isError, false);
  assert.equal(patchedCred.parsed!.updatedPending, true);
  const patchedCredPayload = patchedCred.parsed!.normalizedPayload as Record<string, unknown>;
  assert.equal(patchedCredPayload.username, "temp-api-updated@example.com");
  assert.equal(patchedCredPayload.isPinned, true);
  assert.equal(patchedCredPayload.expiresAt, undefined);
  assert.equal(patchedCredPayload.clearExpiresAt, undefined);

  const cancelledCred = await callTool(2324, "sx_delete_credential", {
    pendingRequestId: tempCredReqId
  });
  assert.equal(cancelledCred.isError, false);
  assert.equal(cancelledCred.parsed!.cancelledPending, true);
  assert.equal(cancelledCred.parsed!.op, "create_credential");

  // Synced receipt fallback for credentials.
  await callTool(2325, "sx_create_credential", {
    username: "sync-cred@example.com",
    requestId: "cred-sync-fallback"
  });
  await callJson(env, "/sync/sx/ack", {
    method: "POST",
    body: {
      receipts: [
        {
          schemaVersion: SCHEMA_VERSION,
          requestId: "cred-sync-fallback",
          app: "sx",
          op: "create_credential",
          status: "applied",
          processedAt: "2026-12-08T08:05:00.000Z",
          recordId: "77"
        }
      ]
    }
  });
  const fallbackCredUpd = await callTool(2326, "sx_update_credential", {
    pendingRequestId: "cred-sync-fallback",
    isPinned: true,
    requestId: "cred-fallback-upd"
  });
  assert.equal(fallbackCredUpd.isError, false);
  assert.equal(fallbackCredUpd.parsed!.resolvedFromSyncedReceipt, true);
  assert.equal((fallbackCredUpd.parsed!.normalizedPayload as Record<string, unknown>).id, 77);

  const fallbackCredDel = await callTool(2327, "sx_delete_credential", {
    pendingRequestId: "cred-sync-fallback",
    requestId: "cred-fallback-del"
  });
  assert.equal(fallbackCredDel.isError, false);
  assert.equal(fallbackCredDel.parsed!.resolvedFromSyncedReceipt, true);
  assert.equal((fallbackCredDel.parsed!.normalizedPayload as Record<string, unknown>).id, 77);

  await callTool(2328, "chaox_cancel_pending", { requestId: "cred-fallback-upd" });
  await callTool(2329, "chaox_cancel_pending", { requestId: "cred-fallback-del" });
  assert.equal((await callTool(2330, "chaox_list_pending", { app: "sx" })).parsed!.totalCount, 0);

  // 4) Strict ID validation matrix: -1, 0, 1.5, true, "1" MUST fail with zero inbox writes across EVERY SX mutation & link tool.
  const badIds: unknown[] = [-1, 0, 1.5, true, "1"];
  const invalidCalls: Array<{ name: string; buildArgs: (badId: unknown) => Record<string, unknown> }> = [
    { name: "sx_update_project", buildArgs: (badId) => ({ id: badId, notes: "x" }) },
    { name: "sx_delete_project", buildArgs: (badId) => ({ id: badId }) },
    { name: "sx_update_credential", buildArgs: (badId) => ({ id: badId, username: "x" }) },
    { name: "sx_delete_credential", buildArgs: (badId) => ({ id: badId }) },
    { name: "sx_create_credential", buildArgs: (badId) => ({ username: "u", projectId: badId }) },
    { name: "sx_link_credential", buildArgs: (badId) => ({ credentialId: badId, projectId: 1 }) },
    { name: "sx_link_credential", buildArgs: (badId) => ({ credentialId: 11, projectId: badId }) },
    { name: "sx_update_credential_link", buildArgs: (badId) => ({ credentialId: badId, projectId: 1, renewalHour: 8 }) },
    { name: "sx_update_credential_link", buildArgs: (badId) => ({ credentialId: 11, projectId: badId, renewalHour: 8 }) },
    { name: "sx_unlink_credential", buildArgs: (badId) => ({ credentialId: badId, projectId: 1 }) },
    { name: "sx_unlink_credential", buildArgs: (badId) => ({ credentialId: 11, projectId: badId }) },
    { name: "sx_record_expense", buildArgs: (badId) => ({ amount: 10, projectName: "Apple Developer", credentialId: badId }) },
    { name: "sx_update_expense", buildArgs: (badId) => ({ id: badId, note: "x" }) },
    { name: "sx_update_expense", buildArgs: (badId) => ({ id: 101, credentialId: badId }) },
    { name: "sx_delete_expense", buildArgs: (badId) => ({ id: badId }) },
    { name: "sx_record_refund", buildArgs: (badId) => ({ paymentId: badId, amount: 5 }) },
    { name: "sx_update_refund", buildArgs: (badId) => ({ id: badId, amount: 5 }) },
    { name: "sx_delete_refund", buildArgs: (badId) => ({ id: badId }) },
    { name: "sx_record_income", buildArgs: (badId) => ({ amount: 10, projectName: "Apple Developer", credentialId: badId }) },
    { name: "sx_update_income", buildArgs: (badId) => ({ id: badId, note: "x" }) },
    { name: "sx_update_income", buildArgs: (badId) => ({ id: 201, credentialId: badId }) },
    { name: "sx_delete_income", buildArgs: (badId) => ({ id: badId }) },
    { name: "sx_record_income_reversal", buildArgs: (badId) => ({ incomeId: badId, amount: 5 }) },
    { name: "sx_update_income_reversal", buildArgs: (badId) => ({ id: badId, amount: 5 }) },
    { name: "sx_delete_income_reversal", buildArgs: (badId) => ({ id: badId }) },
    { name: "sx_rename_tag", buildArgs: (badId) => ({ id: badId, name: "NewTag" }) },
    { name: "sx_delete_tag", buildArgs: (badId) => ({ id: badId }) },
    { name: "sx_update_slogan", buildArgs: (badId) => ({ id: badId, text: "NewSlogan" }) },
    { name: "sx_delete_slogan", buildArgs: (badId) => ({ id: badId }) }
  ];

  let rpcId = 2400;
  for (const spec of invalidCalls) {
    for (const badId of badIds) {
      const res = await callTool(rpcId++, spec.name, spec.buildArgs(badId));
      assert.equal(
        res.isError,
        true,
        `Expected ${spec.name} to reject invalid ID ${JSON.stringify(badId)} (${JSON.stringify(spec.buildArgs(badId))})`
      );
    }
  }
  assert.equal(
    (await callTool(2900, "chaox_list_pending", { app: "sx" })).parsed!.totalCount,
    0,
    "Invalid ID calls must never enqueue anything into inbox"
  );

  // 5) Verify pendingRequestId is returned across ALL queued SX list overlays (projects, expenses+refunds, incomes+reversals, tags, slogans, credentials+links).
  await callTool(2901, "sx_create_project", { name: "Overlay-Proj", requestId: "ov-proj" });
  await callTool(2902, "sx_record_expense", { amount: 12, projectName: "Apple Developer", skipCredential: true, requestId: "ov-exp" });
  await callTool(2903, "sx_record_refund", { paymentId: 101, amount: 10, requestId: "ov-ref" });
  await callTool(2904, "sx_record_income", { amount: 50, projectName: "Apple Developer", skipCredential: true, requestId: "ov-inc" });
  await callTool(2905, "sx_record_income_reversal", { incomeId: 201, amount: 20, requestId: "ov-rev" });
  await callTool(2906, "sx_create_tag", { name: "OverlayTag", requestId: "ov-tag" });
  await callTool(2907, "sx_create_slogan", { text: "新口号", textEn: "New Slogan", requestId: "ov-slo" });
  await callTool(2908, "sx_update_credential_link", { credentialId: 11, projectId: 1, renewalHour: 11, requestId: "ov-link" });

  const ovProjects = (await callTool(2910, "sx_list_projects", {})).parsed!.items as Array<Record<string, unknown>>;
  assert.equal(ovProjects.find((p) => p.name === "Overlay-Proj")?.pendingRequestId, "ov-proj");

  const ovExpenses = (await callTool(2911, "sx_list_expenses", {})).parsed!.items as Array<Record<string, unknown>>;
  assert.equal(ovExpenses.find((e) => e.id === -1)?.pendingRequestId, "ov-exp");
  const ovExp101 = ovExpenses.find((e) => e.id === 101)!;
  assert.equal(((ovExp101.refunds as Array<Record<string, unknown>>)[0]).pendingRequestId, "ov-ref");

  const ovIncomes = (await callTool(2912, "sx_list_incomes", {})).parsed!.items as Array<Record<string, unknown>>;
  assert.equal(ovIncomes.find((i) => i.id === -1)?.pendingRequestId, "ov-inc");
  const ovInc201 = ovIncomes.find((i) => i.id === 201)!;
  assert.equal(((ovInc201.reversals as Array<Record<string, unknown>>)[0]).pendingRequestId, "ov-rev");

  const ovTags = (await callTool(2913, "sx_list_tags", {})).parsed!.items as Array<Record<string, unknown>>;
  assert.equal(ovTags.find((tag) => tag.name === "OverlayTag")?.pendingRequestId, "ov-tag");

  const ovSlogans = (await callTool(2914, "sx_list_slogans", {})).parsed!.items as Array<Record<string, unknown>>;
  assert.equal(ovSlogans.find((s) => s.text === "新口号")?.pendingRequestId, "ov-slo");
  assert.equal(ovSlogans.find((s) => s.text === "New Slogan")?.pendingRequestId, "ov-slo");

  const ovCreds = (await callTool(2915, "sx_list_credentials", {})).parsed!.items as Array<Record<string, unknown>>;
  const ovCred11 = ovCreds.find((c) => c.id === 11)!;
  assert.equal(ovCred11.pendingRequestId, "ov-link");
  assert.equal(((ovCred11.links as Array<Record<string, unknown>>)[0]).pendingRequestId, "ov-link");
});

test("SX pending-project dependency overlay, deleteProject guards, queued rename cascade, and chaox_cancel_pending warnings", async () => {
  const env = makeEnv();

  const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
    const res = await callJson(env, "/mcp", {
      method: "POST",
      body: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }
    });
    assert.equal(res.status, 200);
    const result = res.data.result as { isError?: boolean; content: Array<{ text: string }> };
    const text = result.content[0].text;
    return {
      isError: Boolean(result.isError),
      text,
      parsed: result.isError ? null : (JSON.parse(text) as Record<string, unknown>)
    };
  };

  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "1.4.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
        allowedDomains: ["projects", "expenses", "incomes", "tags", "slogans", "credentials"],
        consentAcknowledged: true
      },
      capabilities: ["projects", "expenses", "incomes", "tags", "slogans", "credentials"],
      catalog: {
        summaryCurrency: "USD",
        supportedCurrencies: ["CNY", "USD"],
        timeZoneIdentifier: "Asia/Shanghai",
        projects: [
          { id: 1, name: "Occupied", currency: "USD", supportsExpense: true, supportsIncome: true },
          { id: 2, name: "EmptyBucket", currency: "USD", supportsExpense: true, supportsIncome: true }
        ],
        tags: []
      },
      datasets: {
        projects: [
          {
            id: 1,
            name: "Occupied",
            price: 99,
            currency: "USD",
            cycle: "yearly",
            priceType: "fixed",
            projectType: "autoRenew",
            cashFlowSides: "both",
            supportsExpense: true,
            supportsIncome: true,
            startDate: "2025-01-01T00:00:00Z",
            endDate: null,
            isAutoRenew: true,
            notes: "",
            expenseCount: 1,
            incomeCount: 1,
            credentialLinkCount: 1,
            deletable: false
          },
          {
            id: 2,
            name: "EmptyBucket",
            price: 0,
            currency: "USD",
            cycle: "irregular",
            priceType: "floating",
            projectType: "nonRenewal",
            cashFlowSides: "both",
            supportsExpense: true,
            supportsIncome: true,
            startDate: "2025-01-01T00:00:00Z",
            endDate: null,
            isAutoRenew: false,
            notes: "",
            expenseCount: 0,
            incomeCount: 0,
            credentialLinkCount: 0,
            deletable: true
          }
        ],
        expenses: [
          {
            id: 101,
            projectId: 1,
            projectName: "Occupied",
            amount: 99,
            netAmount: 99,
            refundTotal: 0,
            currency: "USD",
            tags: [],
            notes: "Initial",
            paidAt: "2026-12-01T04:00:00Z",
            refunds: []
          }
        ],
        incomes: [
          {
            id: 201,
            projectId: 1,
            projectName: "Occupied",
            amount: 500,
            netAmount: 500,
            reversalTotal: 0,
            currency: "USD",
            tags: [],
            notes: "Payout",
            receivedAt: "2026-12-01T04:00:00Z",
            reversals: []
          }
        ],
        credentials: [
          {
            id: 11,
            username: "ops@occupied.dev",
            type: "Login",
            website: "occupied.dev",
            issuer: "Occupied",
            category: "login",
            email: "",
            phone: "",
            additionalWebsites: [],
            isPinned: false,
            expiresAt: null,
            updatedAt: "2026-12-01T00:00:00Z",
            createdAt: "2025-01-01T00:00:00Z",
            linkCount: 1,
            links: [
              {
                projectId: 1,
                projectName: "Occupied",
                projectType: "autoRenew",
                startDate: "2025-01-01T00:00:00Z",
                hasStartDate: true,
                endDate: null,
                isAutoRenew: true,
                nextRenewalDate: "2027-01-01T00:00:00Z",
                effectiveNextRenewalDate: "2027-01-01T00:00:00Z",
                renewalHour: 9,
                renewalWeekdays: 127
              }
            ]
          }
        ]
      }
    }
  });

  // 1) Exact repro: queued create_project + queued create_credential(projectName)
  // -> listProjects shows credentialLinkCount=1, deletable=false; deleteProject(pendingRequestId) blocked until credential cancelled.
  assert.equal(
    (await callTool(3001, "sx_create_project", { name: "TempSaaS", requestId: "req-proj-temp" })).isError,
    false
  );
  assert.equal(
    (
      await callTool(3002, "sx_create_credential", {
        username: "u@tempsaas.io",
        projectName: "TempSaaS",
        requestId: "req-cred-temp"
      })
    ).isError,
    false
  );

  const projList1 = (await callTool(3003, "sx_list_projects", {})).parsed!.items as Array<Record<string, unknown>>;
  const tempSaaS1 = projList1.find((p) => p.pendingRequestId === "req-proj-temp")!;
  assert.equal(tempSaaS1.credentialLinkCount, 1);
  assert.equal(tempSaaS1.deletable, false);

  const blockedQueuedDelete = await callTool(3004, "sx_delete_project", { pendingRequestId: "req-proj-temp" });
  assert.equal(blockedQueuedDelete.isError, true);
  assert.match(blockedQueuedDelete.text, /TempSaaS/);
  assert.match(blockedQueuedDelete.text, /req-cred-temp \(create_credential\)/);
  assert.match(blockedQueuedDelete.text, /chaox_cancel_pending/);

  // After cancelling the dependent credential, counts drop to 0, deletable becomes true, and deleteProject succeeds.
  assert.equal(
    (await callTool(3005, "sx_delete_credential", { pendingRequestId: "req-cred-temp" })).isError,
    false
  );
  const projList2 = (await callTool(3006, "sx_list_projects", {})).parsed!.items as Array<Record<string, unknown>>;
  const tempSaaS2 = projList2.find((p) => p.pendingRequestId === "req-proj-temp")!;
  assert.equal(tempSaaS2.credentialLinkCount, 0);
  assert.equal(tempSaaS2.deletable, true);

  const allowedQueuedDelete = await callTool(3007, "sx_delete_project", { pendingRequestId: "req-proj-temp" });
  assert.equal(allowedQueuedDelete.isError, false);
  assert.equal(allowedQueuedDelete.parsed!.cancelledPending, true);

  // 2) Committed empty project + pending link_credential (with duplicate idempotency), unlink_credential,
  // create_credential, record_expense, record_income, update_expense move, delete_income, delete_credential, delete_expense.
  await callTool(3010, "sx_link_credential", { credentialId: 11, projectId: 2, requestId: "req-link-1" });
  await callTool(3011, "sx_link_credential", { credentialId: 11, projectId: 2, requestId: "req-link-2" });
  await callTool(3012, "sx_link_credential", { credentialId: 11, projectId: 1, requestId: "req-link-existing" });

  const projList3 = (await callTool(3013, "sx_list_projects", {})).parsed!.items as Array<Record<string, unknown>>;
  const occupied3 = projList3.find((p) => p.id === 1)!;
  const empty3 = projList3.find((p) => p.id === 2)!;
  assert.equal(occupied3.credentialLinkCount, 1, "Re-linking existing committed pair must not double-count");
  assert.equal(empty3.credentialLinkCount, 1, "Duplicate pending link_credential must not double-count");
  assert.equal(empty3.deletable, false);

  const blockedEmptyDel1 = await callTool(3014, "sx_delete_project", { id: 2 });
  assert.equal(blockedEmptyDel1.isError, true);
  assert.match(blockedEmptyDel1.text, /1 credential link\(s\)/);
  assert.match(blockedEmptyDel1.text, /req-link-1 \(link_credential\)/);
  assert.match(blockedEmptyDel1.text, /req-link-2 \(link_credential\)/);

  // Unlinking brings EmptyBucket back to 0 links and deletable=true.
  await callTool(3015, "sx_unlink_credential", { credentialId: 11, projectId: 2, requestId: "req-unlink-2" });
  const projList4 = (await callTool(3016, "sx_list_projects", {})).parsed!.items as Array<Record<string, unknown>>;
  const empty4 = projList4.find((p) => p.id === 2)!;
  assert.equal(empty4.credentialLinkCount, 0);
  assert.equal(empty4.deletable, true);

  // Add pending create_credential, record_expense, record_income onto EmptyBucket.
  await callTool(3017, "sx_create_credential", { username: "c2@empty.dev", projectId: 2, requestId: "req-cc-2" });
  await callTool(3018, "sx_record_expense", {
    amount: 15,
    projectName: "EmptyBucket",
    skipCredential: true,
    requestId: "req-exp-2"
  });
  await callTool(3019, "sx_record_income", {
    amount: 40,
    projectName: "EmptyBucket",
    skipCredential: true,
    requestId: "req-inc-2"
  });

  const projList5 = (await callTool(3020, "sx_list_projects", {})).parsed!.items as Array<Record<string, unknown>>;
  const empty5 = projList5.find((p) => p.id === 2)!;
  assert.equal(empty5.expenseCount, 1);
  assert.equal(empty5.incomeCount, 1);
  assert.equal(empty5.credentialLinkCount, 1);
  assert.equal(empty5.deletable, false);

  const blockedEmptyDel2 = await callTool(3021, "sx_delete_project", { id: 2 });
  assert.equal(blockedEmptyDel2.isError, true);
  assert.match(blockedEmptyDel2.text, /req-cc-2 \(create_credential\)/);
  assert.match(blockedEmptyDel2.text, /req-exp-2 \(record_expense\)/);
  assert.match(blockedEmptyDel2.text, /req-inc-2 \(record_income\)/);

  await callTool(3022, "chaox_cancel_pending", { requestId: "req-cc-2" });
  await callTool(3023, "chaox_cancel_pending", { requestId: "req-exp-2" });
  await callTool(3024, "chaox_cancel_pending", { requestId: "req-inc-2" });

  // Move expense #101 from Occupied -> EmptyBucket, delete income #201, delete credential #11
  // -> Occupied becomes 0/0/0 deletable=true; EmptyBucket becomes 1/0/0 deletable=false.
  await callTool(3025, "sx_update_expense", { id: 101, projectName: "EmptyBucket", requestId: "req-move-exp" });
  await callTool(3026, "sx_delete_income", { id: 201, requestId: "req-del-inc" });
  await callTool(3027, "sx_delete_credential", { id: 11, requestId: "req-del-cred" });

  const projList6 = (await callTool(3028, "sx_list_projects", {})).parsed!.items as Array<Record<string, unknown>>;
  const occupied6 = projList6.find((p) => p.id === 1)!;
  const empty6 = projList6.find((p) => p.id === 2)!;
  assert.equal(occupied6.expenseCount, 0);
  assert.equal(occupied6.incomeCount, 0);
  assert.equal(occupied6.credentialLinkCount, 0);
  assert.equal(occupied6.deletable, true);
  assert.equal(empty6.expenseCount, 1);
  assert.equal(empty6.deletable, false);

  const blockedMovedDel = await callTool(3029, "sx_delete_project", { id: 2 });
  assert.equal(blockedMovedDel.isError, true);
  assert.match(blockedMovedDel.text, /req-move-exp \(update_expense\)/);

  // Deleting expense #101 frees EmptyBucket so deleteProject(id: 2) succeeds.
  await callTool(3030, "sx_delete_expense", { id: 101, requestId: "req-del-moved-exp" });
  const allowedEmptyDel = await callTool(3031, "sx_delete_project", { id: 2, requestId: "req-del-proj-2" });
  assert.equal(allowedEmptyDel.isError, false);
  assert.equal(allowedEmptyDel.parsed!.queued, true);

  // Clear pending queue before next section.
  for (const rid of [
    "req-link-1",
    "req-link-2",
    "req-link-existing",
    "req-unlink-2",
    "req-move-exp",
    "req-del-inc",
    "req-del-cred",
    "req-del-moved-exp",
    "req-del-proj-2"
  ]) {
    await callTool(3040, "chaox_cancel_pending", { requestId: rid });
  }

  // 3) Rename queued create_project via sx_update_project(pendingRequestId) cascades projectName onto dependents.
  await callTool(3050, "sx_create_project", {
    name: "OldQueuedProj",
    cashFlowSides: "both",
    requestId: "req-rename-proj"
  });
  await callTool(3051, "sx_create_credential", {
    username: "u@old.dev",
    projectName: "oldqueuedproj",
    requestId: "req-rename-cred"
  });
  await callTool(3052, "sx_record_expense", {
    amount: 33,
    projectName: "OldQueuedProj",
    requestId: "req-rename-exp"
  });
  await callTool(3053, "sx_record_income", {
    amount: 44,
    projectName: "OldQueuedProj",
    requestId: "req-rename-inc"
  });

  const renamed = await callTool(3054, "sx_update_project", {
    pendingRequestId: "req-rename-proj",
    name: "NewQueuedProj"
  });
  assert.equal(renamed.isError, false);
  assert.equal(renamed.parsed!.updatedPending, true);
  assert.deepEqual(renamed.parsed!.cascadedPendingRequestIds, [
    "req-rename-cred",
    "req-rename-exp",
    "req-rename-inc"
  ]);

  const credsAfterRename = (await callTool(3055, "sx_list_credentials", {})).parsed!.items as Array<
    Record<string, unknown>
  >;
  const renamedCred = credsAfterRename.find((c) => c.pendingRequestId === "req-rename-cred")!;
  assert.equal(((renamedCred.links as Array<Record<string, unknown>>)[0]).projectName, "NewQueuedProj");

  const expsAfterRename = (await callTool(3056, "sx_list_expenses", {})).parsed!.items as Array<
    Record<string, unknown>
  >;
  assert.equal(
    expsAfterRename.find((e) => e.pendingRequestId === "req-rename-exp")?.projectName,
    "NewQueuedProj"
  );

  const incsAfterRename = (await callTool(3057, "sx_list_incomes", {})).parsed!.items as Array<
    Record<string, unknown>
  >;
  assert.equal(
    incsAfterRename.find((i) => i.pendingRequestId === "req-rename-inc")?.projectName,
    "NewQueuedProj"
  );

  const projectsAfterRename = (await callTool(3058, "sx_list_projects", {})).parsed!.items as Array<
    Record<string, unknown>
  >;
  const renamedProjRow = projectsAfterRename.find((p) => p.pendingRequestId === "req-rename-proj")!;
  assert.equal(renamedProjRow.name, "NewQueuedProj");
  assert.equal(renamedProjRow.expenseCount, 1);
  assert.equal(renamedProjRow.incomeCount, 1);
  assert.equal(renamedProjRow.credentialLinkCount, 1);
  assert.equal(renamedProjRow.deletable, false);

  // 4) chaox_cancel_pending escape hatch cancels queued create_project and returns warnings + dependentPendingRequestIds.
  const cancelledWithDeps = await callTool(3059, "chaox_cancel_pending", { requestId: "req-rename-proj" });
  assert.equal(cancelledWithDeps.isError, false);
  assert.equal(cancelledWithDeps.parsed!.cancelled, true);
  assert.deepEqual(cancelledWithDeps.parsed!.dependentPendingRequestIds, [
    "req-rename-cred",
    "req-rename-exp",
    "req-rename-inc"
  ]);
  const warnings = cancelledWithDeps.parsed!.warnings as string[];
  assert.ok(Array.isArray(warnings) && warnings.length === 1);
  assert.match(warnings[0], /NewQueuedProj/);
  assert.match(warnings[0], /fail on iOS sync/i);

  // Cancelling a standalone queued create_project emits no warnings.
  await callTool(3060, "sx_create_project", { name: "StandaloneTemp", requestId: "req-standalone-proj" });
  const cancelledNoDeps = await callTool(3061, "chaox_cancel_pending", { requestId: "req-standalone-proj" });
  assert.equal(cancelledNoDeps.isError, false);
  assert.equal(cancelledNoDeps.parsed!.warnings, undefined);
  assert.equal(cancelledNoDeps.parsed!.dependentPendingRequestIds, undefined);

  // 5) listProjects only requires "projects" read domain (does not assert credentials/expenses/incomes read domain).
  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "1.4.0",
      permission: "readOnly",
      policy: {
        allowRead: true,
        allowCreate: false,
        allowUpdate: false,
        allowDelete: false,
        allowedDomains: ["projects"],
        consentAcknowledged: true
      },
      capabilities: ["projects"]
    }
  });
  const projectsOnlyRead = await callTool(3062, "sx_list_projects", {});
  assert.equal(projectsOnlyRead.isError, false);
});
