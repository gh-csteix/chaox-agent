import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryDatabase } from "../../../server/src/sqlite.js";
import { SCHEMA_VERSION } from "../../../server/src/types.js";
import worker, { WorkerEnv } from "../index.js";

function makeEnv(token = "secret-worker-token"): WorkerEnv {
  return {
    DB: createMemoryDatabase(),
    CHAOX_AUTH_TOKEN: token
  };
}

test("Cloudflare Worker thin adapter preserves cloudflare-d1 mode, serverInfo, auth, and 89 MCP tools", async () => {
  const env = makeEnv();

  const healthRes = await worker.fetch(new Request("https://chaox-test.workers.dev/health"), env);
  assert.equal(healthRes.status, 200);
  const health = (await healthRes.json()) as Record<string, unknown>;
  assert.equal(health.status, "ok");
  assert.equal(health.schemaVersion, SCHEMA_VERSION);
  assert.equal(health.mode, "cloudflare-d1");

  const unauthRes = await worker.fetch(
    new Request("https://chaox-test.workers.dev/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    }),
    env
  );
  assert.equal(unauthRes.status, 401);

  const authHeaders = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${env.CHAOX_AUTH_TOKEN}`
  };

  const initRes = await worker.fetch(
    new Request("https://chaox-test.workers.dev/mcp", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    }),
    env
  );
  const initJson = (await initRes.json()) as { result: { serverInfo: { name: string } } };
  assert.equal(initJson.result.serverInfo.name, "chaox-agent-worker");

  const toolsRes = await worker.fetch(
    new Request("https://chaox-test.workers.dev/mcp", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
    }),
    env
  );
  const toolsJson = (await toolsRes.json()) as {
    result: { tools: Array<{ name: string; description?: string; inputSchema?: { properties?: Record<string, unknown> } }> };
  };
  assert.equal(toolsJson.result.tools.length, 89);

  const dismissTool = toolsJson.result.tools.find((t) => t.name === "chaox_dismiss_receipts");
  assert.ok(dismissTool, "Expected chaox_dismiss_receipts in worker tools/list");

  const setWorkoutTool = toolsJson.result.tools.find((t) => t.name === "bx_set_workout_exercises");
  assert.ok(setWorkoutTool, "Expected bx_set_workout_exercises in worker tools/list");
  assert.ok(setWorkoutTool?.inputSchema?.properties?.replace);
  assert.ok(setWorkoutTool?.inputSchema?.properties?.text);
  assert.ok(setWorkoutTool?.inputSchema?.properties?.exercises);

  const scopedRes = await worker.fetch(
    new Request("https://chaox-test.workers.dev/mcp?apps=bx&readonly=1", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 20, method: "tools/list", params: {} })
    }),
    env
  );
  const scopedJson = (await scopedRes.json()) as { result: { tools: Array<{ name: string }> } };
  assert.ok(scopedJson.result.tools.some((t) => t.name === "bx_list_sleep"));
  assert.ok(!scopedJson.result.tools.some((t) => t.name === "sx_list_expenses"));
  assert.ok(!scopedJson.result.tools.some((t) => t.name === "bx_record_food"));
  assert.ok(!scopedJson.result.tools.some((t) => t.name === "bx_set_workout_exercises"));
  assert.ok(!scopedJson.result.tools.some((t) => t.name === "chaox_dismiss_receipts"));

  const statusRes = await worker.fetch(
    new Request("https://chaox-test.workers.dev/mcp", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "chaox_get_status", arguments: {} }
      })
    }),
    env
  );
  const statusJson = (await statusRes.json()) as { result: { content: Array<{ text: string }> } };
  const statusData = JSON.parse(statusJson.result.content[0].text) as { backend: string };
  assert.equal(statusData.backend, "cloudflare-d1");
});

test("Cloudflare Worker adapter supports BX text limits, food/skin notes + headlines, setsText shorthand, latest/workoutDate targeting, and bx_set_workout_exercises", async () => {
  const env = makeEnv();
  const authHeaders = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${env.CHAOX_AUTH_TOKEN}`
  };
  const callWorkerMcp = async (id: number, method: string, params: Record<string, unknown>) => {
    const res = await worker.fetch(
      new Request("https://chaox-test.workers.dev/mcp", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
      }),
      env
    );
    return (await res.json()) as { result: Record<string, unknown> };
  };
  const callBxTool = async (id: number, name: string, args: Record<string, unknown>) => {
    const rpc = await callWorkerMcp(id, "tools/call", { name, arguments: args });
    const content = (rpc.result.content as Array<{ text: string }>)[0].text;
    return {
      isError: rpc.result.isError === true,
      rawText: content,
      parsed: rpc.result.isError === true ? ({ error: content } as Record<string, unknown>) : (JSON.parse(content) as Record<string, unknown>)
    };
  };

  const workoutNov22Id = "11111111-1111-1111-1111-111111111111";
  const workoutNov21Id = "22222222-2222-2222-2222-222222222222";
  const committedEntryId = "33333333-3333-3333-3333-333333333333";
  const committedFoodId = "44444444-4444-4444-4444-444444444444";
  const committedSkinId = "55555555-5555-5555-5555-555555555555";

  const snapRes = await worker.fetch(
    new Request("https://chaox-test.workers.dev/sync/bx/snapshot", {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        bundleId: "ai.chaox.bx",
        appVersion: "1.2",
        permission: "readWrite",
        policy: {
          allowRead: true,
          allowCreate: true,
          allowUpdate: true,
          allowDelete: true,
          allowedDomains: ["sleep", "workouts", "food", "skin", "toilet"],
          consentAcknowledged: true
        },
        capabilities: ["sleep", "workouts", "food", "skin", "toilet"],
        catalog: {
          timeZoneIdentifier: "Asia/Shanghai",
          mealTypes: ["breakfast", "lunch", "dinner", "snack"],
          skinProducts: ["sunscreen", "moisturizer", "bodyLotion", "medicine", "other"]
        },
        summary: {
          timeZoneIdentifier: "Asia/Shanghai",
          today: {
            date: "2026-11-22",
            totalCalories: 600,
            unknownCaloriesCount: 0,
            mealCount: 1,
            meals: [
              {
                id: committedFoodId,
                mealType: "lunch",
                name: "桌垫上；鸡胸肉藜麦碗（视觉估算）",
                calories: 600,
                eatenAt: "2026-11-22T04:15:00Z"
              }
            ]
          },
          days: []
        },
        datasets: {
          exercises: [
            {
              id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
              key: "barbellBenchPress",
              nameZh: "杠铃卧推",
              nameEn: "Barbell Bench Press",
              aliases: ["Bench Press", "卧推"],
              group: "chest",
              equipment: ["barbell"]
            },
            {
              id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
              key: "latPulldown",
              nameZh: "高位下拉",
              nameEn: "Lat Pulldown",
              aliases: ["Pulldown"],
              group: "back",
              equipment: ["cableMachine"]
            }
          ],
          workouts: [
            {
              id: workoutNov22Id,
              source: "healthKit",
              start: "2026-11-22T10:00:00+08:00",
              end: "2026-11-22T11:00:00+08:00",
              durationMinutes: 60,
              healthActivityName: "traditionalStrengthTraining",
              effectiveActivityName: "traditionalStrengthTraining",
              canChooseType: false,
              frameReadOnly: true,
              exercises: [
                {
                  entryId: committedEntryId,
                  workoutId: workoutNov22Id,
                  exerciseId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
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
              id: workoutNov21Id,
              source: "healthKit",
              start: "2026-11-21T18:00:00+08:00",
              end: "2026-11-21T18:50:00+08:00",
              durationMinutes: 50,
              healthActivityName: "traditionalStrengthTraining",
              effectiveActivityName: "traditionalStrengthTraining",
              canChooseType: false,
              frameReadOnly: true,
              exercises: []
            }
          ],
          food: [
            {
              id: committedFoodId,
              eatenAt: "2026-11-22T04:15:00Z",
              meal: "lunch",
              name: "鸡胸肉藜麦碗",
              note: "鸡胸肉 180g + 藜麦 150g，区间 520-680 kcal",
              calories: 600
            }
          ],
          skin: [
            {
              id: committedSkinId,
              appliedAt: "2026-11-22T00:30:00Z",
              product: "sunscreen",
              name: "Anessa SPF50+"
            }
          ],
          toilet: []
        }
      })
    }),
    env
  );
  assert.equal(snapRes.status, 200);

  // Verify guide explains BX conventions.
  const guideRpc = await callWorkerMcp(101, "resources/read", { uri: "chaox://guide/skill" });
  const guideText = (guideRpc.result.contents as Array<{ text: string }>)[0].text;
  assert.match(guideText, /name <= 2000/);
  assert.match(guideText, /note <= 4000/);
  assert.match(guideText, /区间 520-680 kcal/);
  assert.match(guideText, /setsText/);
  assert.match(guideText, /bx_set_workout_exercises/);

  // 1) Text bounds: 2000-char name succeeds; 2001 fails; 4000-char note succeeds; 4001 fails.
  const okFood = await callBxTool(102, "bx_record_food", {
    name: "a".repeat(2000),
    note: "b".repeat(4000),
    mealType: "dinner",
    calories: 650,
    recordedAt: "2026-11-22 19:00",
    requestId: "w-food-max"
  });
  assert.equal(okFood.isError, false);

  const tooLongFoodName = await callBxTool(103, "bx_record_food", { name: "x".repeat(2001) });
  assert.equal(tooLongFoodName.isError, true);
  const tooLongFoodNote = await callBxTool(104, "bx_record_food", { name: "Salad", note: "n".repeat(4001) });
  assert.equal(tooLongFoodNote.isError, true);

  // 2) Record + update food/skin note & clearNote; read back headline & note across summary and lists.
  const okSkin = await callBxTool(105, "bx_record_skin", {
    product: "medicine",
    name: "Adapalene Gel 0.1%",
    note: "夜间局部点涂；避开眼周，Order #12",
    recordedAt: "2026-11-22 22:30",
    requestId: "w-skin-1"
  });
  assert.equal(okSkin.isError, false);

  const clearFoodNote = await callBxTool(106, "bx_update_food", {
    id: committedFoodId,
    clearNote: true,
    requestId: "w-food-clear"
  });
  assert.equal(clearFoodNote.isError, false);

  const listFood = await callBxTool(107, "bx_list_food", {});
  const foodItems = listFood.parsed.items as Array<{ id: string; headline?: string; note?: string | null }>;
  assert.equal(foodItems.find((i) => i.id === committedFoodId)?.note, null);
  assert.equal(foodItems.find((i) => i.id === committedFoodId)?.headline, "鸡胸肉藜麦碗");

  const summary = await callBxTool(108, "bx_get_summary", { date: "2026-11-22" });
  const committedMeals = (summary.parsed.committedDay as { meals: Array<{ headline?: string; note?: string | null }> }).meals;
  assert.equal(committedMeals[0].headline, "鸡胸肉藜麦碗");
  assert.equal(committedMeals[0].note, null);

  const listSkin = await callBxTool(109, "bx_list_skin", { query: "局部点涂" });
  const skinItems = listSkin.parsed.items as Array<{ id: string; headline?: string; note?: string | null }>;
  assert.equal(skinItems.length, 1);
  assert.equal(skinItems[0].headline, "Adapalene Gel 0.1%");
  assert.equal(skinItems[0].note, "夜间局部点涂；避开眼周，Order #12");

  // 3) setsText shorthand + workoutId:'latest' + workoutDate + bx_update_workout_exercise resolving entryId + bx_set_workout_exercises.
  const addLatest = await callBxTool(110, "bx_add_workout_exercise", {
    workoutId: "latest",
    exercise: "Bench Press",
    setsText: "60kg 8x3",
    requestId: "w-ex-add"
  });
  assert.equal(addLatest.isError, false);
  const addPayload = addLatest.parsed.normalizedPayload as Record<string, unknown>;
  assert.equal(addPayload.workoutId, "latest");
  assert.equal(addPayload.setsText, "60kg 8x3");
  assert.deepEqual(addPayload.setGroups, [{ reps: 8, sets: 3, weightKg: 60 }]);

  const updByWorkout = await callBxTool(111, "bx_update_workout_exercise", {
    workoutId: "latest",
    exercise: "Lat Pulldown",
    setsText: "50kg 10x4",
    requestId: "w-ex-upd"
  });
  assert.equal(updByWorkout.isError, false);
  assert.equal((updByWorkout.parsed.normalizedPayload as Record<string, unknown>).entryId, committedEntryId);
  assert.deepEqual(
    (updByWorkout.parsed.normalizedPayload as Record<string, unknown>).setGroups,
    [{ reps: 10, sets: 4, weightKg: 50 }]
  );

  const batchText = await callBxTool(112, "bx_set_workout_exercises", {
    workoutDate: "2026-11-21",
    replace: true,
    text: "Barbell Bench Press 65kg 5x5\nLat Pulldown 55kg 10x3",
    requestId: "w-ex-batch"
  });
  assert.equal(batchText.isError, false);

  const workoutsList = await callBxTool(113, "bx_list_workouts", {});
  const workouts = workoutsList.parsed.items as Array<{
    id: string;
    exercises: Array<{ exerciseKey: string; setGroups: Array<{ reps: number; sets: number; weightKg?: number }> }>;
  }>;
  const nov21Workout = workouts.find((w) => w.id === workoutNov21Id);
  assert.ok(nov21Workout);
  assert.equal(nov21Workout.exercises.length, 2);
  assert.deepEqual(nov21Workout.exercises[0].setGroups, [{ reps: 5, sets: 5, weightKg: 65 }]);

  const inboxRes = await worker.fetch(new Request("https://chaox-test.workers.dev/sync/bx/inbox", { headers: authHeaders }), env);
  const inboxData = (await inboxRes.json()) as { envelopes: Array<{ op: string; requestId: string; payload: Record<string, unknown> }> };
  const batchEnv = inboxData.envelopes.find((e) => e.requestId === "w-ex-batch");
  assert.equal(batchEnv?.op, "set_workout_exercises");
  assert.equal(batchEnv?.payload.workoutDate, "2026-11-21");
  assert.equal(batchEnv?.payload.replace, true);
});
