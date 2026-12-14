import assert from "node:assert/strict";
import test from "node:test";
import { handleRequest } from "../app.js";
import { createMemoryDatabase } from "../sqlite.js";
import { localDateKey } from "../store-helpers.js";
import { ServerEnv } from "../types.js";

function makeEnv(token = "secret-briefing-token"): ServerEnv {
  return {
    DB: createMemoryDatabase(),
    CHAOX_AUTH_TOKEN: token
  };
}

async function callJson(
  env: ServerEnv,
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {}
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  const token = options.token ?? env.CHAOX_AUTH_TOKEN;
  if (token) {
    headers.Authorization = `Bearer ${token}`;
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

async function callTool(
  env: ServerEnv,
  name: string,
  args: Record<string, unknown> = {},
  query = ""
): Promise<{ isError: boolean; text: string; json: Record<string, unknown> | null }> {
  const res = await callJson(env, `/mcp${query}`, {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args }
    }
  });
  assert.equal(res.status, 200);
  const result = res.data.result as { isError?: boolean; content: Array<{ text: string }> };
  const text = result.content[0]?.text ?? "";
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = null;
  }
  return { isError: Boolean(result.isError), text, json: parsed };
}

test("chaox_get_briefing aligns Body (BX), Inner Core (CSTEIX), and Cash Flow (SX) for single-day and multi-day ranges", async () => {
  const env = makeEnv();

  // Seed SX with multi-day expenses/incomes and a cached summary from a different day.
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
        allowDelete: false,
        allowedDomains: ["projects", "expenses", "incomes", "tags"],
        consentAcknowledged: true
      },
      capabilities: ["catalog", "summary", "expenses", "incomes"],
      catalog: {
        timeZoneIdentifier: "Asia/Shanghai",
        summaryCurrency: "CNY",
        supportedCurrencies: ["CNY", "USD"],
        projects: [
          { id: 1, name: "Food", currency: "CNY", supportsExpense: true, recentExpenseTags: ["Lunch"] },
          { id: 2, name: "Salary", currency: "CNY", supportsExpense: false, supportsIncome: true }
        ],
        tags: ["Lunch", "Coffee"]
      },
      summary: {
        generatedAt: "2026-11-22T08:00:00Z",
        timeZoneIdentifier: "Asia/Shanghai",
        summaryCurrency: "CNY",
        expense: {
          today: { period: "today", mode: "expense", currency: "CNY", netTotal: 999, recordCount: 9 },
          month: { period: "month", mode: "expense", currency: "CNY", netTotal: 2500, recordCount: 25 }
        },
        income: {
          today: { period: "today", mode: "income", currency: "CNY", netTotal: 0, recordCount: 0 },
          month: { period: "month", mode: "income", currency: "CNY", netTotal: 10000, recordCount: 1 }
        }
      },
      datasets: {
        expenses: [
          {
            id: 101,
            projectId: 1,
            projectName: "Food",
            amount: 45,
            refundTotal: 0,
            netAmount: 45,
            currency: "CNY",
            paidAt: "2026-11-19T04:00:00Z",
            tags: ["Lunch"],
            notes: "Noodles"
          },
          {
            id: 102,
            projectId: 1,
            projectName: "Food",
            amount: 60,
            refundTotal: 0,
            netAmount: 60,
            currency: "CNY",
            paidAt: "2026-11-20T05:00:00Z",
            tags: ["Lunch"],
            notes: "Bento"
          },
          {
            id: 103,
            projectId: 1,
            projectName: "Food",
            amount: 35,
            refundTotal: 0,
            netAmount: 35,
            currency: "CNY",
            paidAt: "2026-11-21T06:00:00Z",
            tags: ["Coffee"],
            notes: "Latte"
          }
        ],
        incomes: [
          {
            id: 201,
            projectId: 2,
            projectName: "Salary",
            amount: 500,
            reversalTotal: 0,
            netAmount: 500,
            currency: "CNY",
            receivedAt: "2026-11-20T02:00:00Z",
            tags: [],
            notes: "Bonus"
          }
        ]
      }
    }
  });

  // Seed BX with daily energy balance, muscleRecovery, sleep vitals, and multi-day datasets.
  await callJson(env, "/sync/bx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.bx",
      appVersion: "1.4.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: false,
        allowedDomains: ["sleep", "workouts", "food", "skin", "toilet"],
        consentAcknowledged: true
      },
      capabilities: ["catalog", "summary", "sleep", "workouts", "food"],
      catalog: { timeZoneIdentifier: "Asia/Shanghai", recentSkinNames: { sunscreen: ["UV"] } },
      summary: {
        generatedAt: "2026-11-22T08:00:00Z",
        timeZoneIdentifier: "Asia/Shanghai",
        today: {
          date: "2026-11-22",
          totalCalories: 1800,
          unknownCaloriesCount: 0,
          mealCount: 3,
          meals: []
        },
        days: [
          {
            date: "2026-11-20",
            totalCalories: 1950,
            unknownCaloriesCount: 0,
            mealCount: 3,
            meals: [],
            skinCount: 1,
            bowelCount: 1,
            urinationCount: 4,
            toiletCount: 5,
            activeEnergyKcal: 520,
            restingEnergyKcal: 1680,
            totalBurnedKcal: 2200,
            netEnergyKcal: -250
          }
        ],
        muscleRecovery: {
          windowDays: 7,
          topTrainedGroups: [{ muscleGroup: "chest", load: 1200, lastTrainedAt: "2026-11-20T10:00:00Z" }],
          restingMuscles: [{ muscle: "pectoralis", muscleGroup: "chest", area: "upper", hoursRemaining: 30 }],
          suggestedAreas: ["legs", "back"],
          readyMuscles: ["quadriceps", "lats"]
        },
        sleep: {
          latestNight: {
            day: "2026-11-22",
            start: "2026-11-21T15:30:00Z",
            end: "2026-11-21T23:30:00Z",
            asleepMinutes: 480,
            inBedMinutes: 500,
            stagesMinutes: { deep: 90, rem: 110, core: 280 }
          },
          averageAsleepMinutes7d: 452.5,
          nightsCount7d: 7,
          latestRestingHeartRateBpm: 54,
          latestRestingHeartRateAt: "2026-11-22T00:00:00Z",
          latestHeartRateVariabilityMs: 68.4,
          latestHeartRateVariabilityAt: "2026-11-22T00:00:00Z"
        }
      },
      datasets: {
        sleep: [
          {
            day: "2026-11-22",
            start: "2026-11-21T15:30:00Z",
            end: "2026-11-21T23:30:00Z",
            asleepMinutes: 480,
            inBedMinutes: 500,
            stagesMinutes: { deep: 90 },
            source: "apple_health",
            readOnly: true
          },
          {
            day: "2026-11-20",
            start: "2026-11-19T16:00:00Z",
            end: "2026-11-19T23:00:00Z",
            asleepMinutes: 420,
            inBedMinutes: 440,
            stagesMinutes: { deep: 75 },
            source: "apple_health",
            readOnly: true
          },
          {
            day: "2026-11-19",
            start: "2026-11-18T16:00:00Z",
            end: "2026-11-18T23:20:00Z",
            asleepMinutes: 440,
            inBedMinutes: 460,
            stagesMinutes: { deep: 80 },
            source: "apple_health",
            readOnly: true
          }
        ],
        workouts: [
          {
            id: "w-20",
            source: "apple_health",
            start: "2026-11-20T09:00:00Z",
            end: "2026-11-20T10:00:00Z",
            durationMinutes: 60,
            activeEnergyKcal: 380,
            effectiveActivityName: "Strength",
            exercises: [{ entryId: "e-1", workoutId: "w-20", exerciseId: "bench", position: 0, setGroups: [{ reps: 10, sets: 3, weightKg: 60 }] }]
          },
          {
            id: "w-21",
            source: "apple_health",
            start: "2026-11-21T09:00:00Z",
            end: "2026-11-21T09:30:00Z",
            durationMinutes: 30,
            activeEnergyKcal: 260,
            effectiveActivityName: "Running",
            exercises: []
          }
        ],
        food: [
          { id: "f-19", eatenAt: "2026-11-19T04:00:00Z", meal: "lunch", name: "Ramen", calories: 700 },
          { id: "f-20", eatenAt: "2026-11-20T04:00:00Z", meal: "lunch", name: "Chicken Bowl", calories: 650 },
          { id: "f-21", eatenAt: "2026-11-21T04:00:00Z", meal: "lunch", name: "Salmon", calories: 600 }
        ]
      }
    }
  });

  // Seed CSTEIX with dwell/meditation/marks across dates + 1 Wuxu article on 2026-11-19.
  await callJson(env, "/sync/csteix/snapshot", {
    method: "PUT",
    body: {
      bundleId: "com.lizhichao.csteix",
      appVersion: "1.2.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: true,
        allowDelete: false,
        allowedDomains: ["wuxu", "dwell", "meditation", "marks"],
        consentAcknowledged: true
      },
      capabilities: ["wuxu", "dwell", "meditation", "marks"],
      catalog: { timeZoneIdentifier: "Asia/Shanghai" },
      datasets: {
        dwell: [
          { id: "d-19", dayKey: "2026-11-19", pillar: "chaos", durationSeconds: 300 },
          { id: "d-20", dayKey: "2026-11-20", pillar: "existence", durationSeconds: 600 },
          { id: "d-22", dayKey: "2026-11-22", pillar: "ix", durationSeconds: 900 }
        ],
        meditation: [
          { id: "m-20", dayKey: "2026-11-20", pillar: "existence", durationSeconds: 900 },
          { id: "m-22", dayKey: "2026-11-22", pillar: "ix", durationSeconds: 1200 }
        ],
        marks: [
          { id: "k-20", dayKey: "2026-11-20", kind: "ripple", pillar: "existence", count: 2 },
          { id: "k-22", dayKey: "2026-11-22", kind: "meteor", pillar: "ix", count: 4 }
        ]
      }
    }
  });

  const wuxuCreate = await callTool(env, "csteix_create_wuxu", {
    slug: "nov-19-note",
    title: "Quiet Ground",
    dimensions: ["existence"],
    writtenAt: "2026-11-19T12:00:00+08:00",
    timezone: "Asia/Shanghai",
    bodyZh: "Steady breath."
  });
  assert.equal(wuxuCreate.isError, false);

  // 1) Historical single-day briefing on 2026-11-20.
  const dayRes = await callTool(env, "chaox_get_briefing", { date: "2026-11-20", apps: ["sx", "bx", "csteix"] });
  assert.equal(dayRes.isError, false);
  const day = dayRes.json as Record<string, unknown>;
  assert.equal(day.effectiveDate, "2026-11-20");
  assert.equal(day.timeZoneIdentifier, "Asia/Shanghai");
  assert.deepEqual(day.range, { from: "2026-11-20", to: "2026-11-20", days: 1, mode: "day" });

  // SX inRange reflects ONLY 2026-11-20 (60 CNY expense, 500 CNY income), not summary.today (999 CNY).
  const sxDay = day.sx as {
    expense: { inRange: { recordCount: number; totalsByCurrency: Record<string, { net: number }> } };
    income: { inRange: { recordCount: number; totalsByCurrency: Record<string, { net: number }> } };
  };
  assert.equal(sxDay.expense.inRange.recordCount, 1);
  assert.equal(sxDay.expense.inRange.totalsByCurrency.CNY.net, 60);
  assert.equal(sxDay.income.inRange.recordCount, 1);
  assert.equal(sxDay.income.inRange.totalsByCurrency.CNY.net, 500);

  // BX latestSleep is bounded to <= 2026-11-20 (must NOT return 2026-11-22 night!), and energy + recovery vitals surface.
  const bxDay = day.bx as {
    targetDate: string;
    latestSleep: { day: string; asleepMinutes: number };
    sleepVitals: { averageAsleepMinutes7d: number; latestRestingHeartRateBpm: number; latestHeartRateVariabilityMs: number };
    muscleRecovery: { suggestedAreas: string[]; restingMuscles: unknown[] };
    summary: { committedDay: { activeEnergyKcal: number; netEnergyKcal: number }; optimisticOverlay: { optimisticTotals: { netEnergyKcal: number } } };
    workoutsOnDate: Array<{ id: string }>;
  };
  assert.equal(bxDay.targetDate, "2026-11-20");
  assert.equal(bxDay.latestSleep.day, "2026-11-20");
  assert.equal(bxDay.latestSleep.asleepMinutes, 420);
  assert.equal(bxDay.sleepVitals.averageAsleepMinutes7d, 452.5);
  assert.equal(bxDay.sleepVitals.latestRestingHeartRateBpm, 54);
  assert.equal(bxDay.sleepVitals.latestHeartRateVariabilityMs, 68.4);
  assert.deepEqual(bxDay.muscleRecovery.suggestedAreas, ["legs", "back"]);
  assert.equal(bxDay.summary.committedDay.activeEnergyKcal, 520);
  assert.equal(bxDay.summary.committedDay.netEnergyKcal, -250);
  assert.equal(bxDay.summary.optimisticOverlay.optimisticTotals.netEnergyKcal, -250);
  assert.equal(bxDay.workoutsOnDate.length, 1);
  assert.equal(bxDay.workoutsOnDate[0].id, "w-20");

  // CSTEIX is strictly scoped to 2026-11-20 while still surfacing latestOverallArticle from 2026-11-19.
  const csteixDay = day.csteix as {
    dwell: { totalSeconds: number };
    meditation: { totalSeconds: number };
    marks: { totalCount: number };
    wuxu: { totalCount: number; allTimeCount: number; latestArticle: unknown; latestOverallArticle: { slug: string } };
  };
  assert.equal(csteixDay.dwell.totalSeconds, 600);
  assert.equal(csteixDay.meditation.totalSeconds, 900);
  assert.equal(csteixDay.marks.totalCount, 2);
  assert.equal(csteixDay.wuxu.totalCount, 0);
  assert.equal(csteixDay.wuxu.allTimeCount, 1);
  assert.equal(csteixDay.wuxu.latestArticle, null);
  assert.equal(csteixDay.wuxu.latestOverallArticle.slug, "nov-19-note");

  // Synthesized 3-pillar summary aligns cleanly.
  const pillars = day.pillars as {
    body: { status: string; calories: number; netEnergyKcal: number; latestSleepDay: string; workoutCount: number; restingMuscleCount: number };
    innerCore: { status: string; dwellSeconds: number; meditationSeconds: number; marksCount: number; latestWuxu: { slug: string } };
    cashFlow: { status: string; expenseCountInRange: number; expenseNetByCurrency: Record<string, number>; incomeNetByCurrency: Record<string, number> };
  };
  assert.equal(pillars.body.status, "connected");
  assert.equal(pillars.body.calories, 1950);
  assert.equal(pillars.body.netEnergyKcal, -250);
  assert.equal(pillars.body.latestSleepDay, "2026-11-20");
  assert.equal(pillars.body.workoutCount, 1);
  assert.equal(pillars.body.restingMuscleCount, 1);
  assert.equal(pillars.innerCore.status, "connected");
  assert.equal(pillars.innerCore.dwellSeconds, 600);
  assert.equal(pillars.innerCore.meditationSeconds, 900);
  assert.equal(pillars.innerCore.marksCount, 2);
  assert.equal(pillars.innerCore.latestWuxu.slug, "nov-19-note");
  assert.equal(pillars.cashFlow.status, "connected");
  assert.equal(pillars.cashFlow.expenseCountInRange, 1);
  assert.equal(pillars.cashFlow.expenseNetByCurrency.CNY, 60);
  assert.equal(pillars.cashFlow.incomeNetByCurrency.CNY, 500);

  // 2) Multi-day periodic briefing across 2026-11-19..2026-11-21.
  const rangeRes = await callTool(env, "chaox_get_briefing", {
    from: "2026-11-19",
    to: "2026-11-21",
    apps: ["sx", "bx", "csteix"]
  });
  assert.equal(rangeRes.isError, false);
  const rangeData = rangeRes.json as Record<string, unknown>;
  assert.deepEqual(rangeData.range, { from: "2026-11-19", to: "2026-11-21", days: 3, mode: "range" });
  assert.equal(rangeData.effectiveDate, "2026-11-21");

  const sxRange = rangeData.sx as { expense: { inRange: { recordCount: number; totalsByCurrency: Record<string, { net: number }> } } };
  assert.equal(sxRange.expense.inRange.recordCount, 3);
  assert.equal(sxRange.expense.inRange.totalsByCurrency.CNY.net, 140);

  const bxRange = rangeData.bx as {
    foodInRange: { recordCount: number; totalCalories: number };
    sleepInRange: { nightsCount: number; averageAsleepMinutes: number };
    workoutAggregates: { workoutCount: number; totalDurationMinutes: number; totalVolumeKg: number };
  };
  assert.equal(bxRange.foodInRange.recordCount, 3);
  assert.equal(bxRange.foodInRange.totalCalories, 1950);
  assert.equal(bxRange.sleepInRange.nightsCount, 2);
  assert.equal(bxRange.sleepInRange.averageAsleepMinutes, 430);
  assert.equal(bxRange.workoutAggregates.workoutCount, 2);
  assert.equal(bxRange.workoutAggregates.totalDurationMinutes, 90);
  assert.equal(bxRange.workoutAggregates.totalVolumeKg, 1800);

  const csteixRange = rangeData.csteix as { dwell: { totalSeconds: number }; wuxu: { totalCount: number } };
  assert.equal(csteixRange.dwell.totalSeconds, 900); // 300 + 600 (excludes 2026-11-22)
  assert.equal(csteixRange.wuxu.totalCount, 1);

  // 3) Date validation guards.
  const bothErr = await callTool(env, "chaox_get_briefing", { date: "2026-11-20", from: "2026-11-19" });
  assert.equal(bothErr.isError, true);
  const reversedErr = await callTool(env, "chaox_get_briefing", { from: "2026-11-22", to: "2026-11-20" });
  assert.equal(reversedErr.isError, true);
  const badDateErr = await callTool(env, "chaox_get_briefing", { date: "2026-02-30" });
  assert.equal(badDateErr.isError, true);
});

test("bx_get_summary and chaox_get_briefing enforce domain gating on energy, muscleRecovery, sleep vitals and avoid stale summary.today.date", async () => {
  const env = makeEnv();
  const todayShanghai = localDateKey(new Date().toISOString(), "Asia/Shanghai");

  const putBx = async (allowedDomains: string[]) => {
    await callJson(env, "/sync/bx/snapshot", {
      method: "PUT",
      body: {
        bundleId: "ai.chaox.bx",
        appVersion: "1.4.0",
        permission: "readWrite",
        policy: {
          allowRead: true,
          allowCreate: true,
          allowUpdate: true,
          allowDelete: false,
          allowedDomains,
          consentAcknowledged: true
        },
        capabilities: ["catalog", "summary", "sleep", "workouts", "food"],
        catalog: { timeZoneIdentifier: "Asia/Shanghai" },
        summary: {
          generatedAt: "2025-01-01T08:00:00Z",
          timeZoneIdentifier: "Asia/Shanghai",
          today: {
            date: "2025-01-01",
            totalCalories: 1500,
            unknownCaloriesCount: 0,
            mealCount: 2,
            meals: [],
            activeEnergyKcal: 400,
            restingEnergyKcal: 1600,
            totalBurnedKcal: 2000,
            netEnergyKcal: -500
          },
          days: [
            {
              date: "2025-01-01",
              totalCalories: 1500,
              unknownCaloriesCount: 0,
              mealCount: 2,
              meals: [],
              activeEnergyKcal: 400,
              restingEnergyKcal: 1600,
              totalBurnedKcal: 2000,
              netEnergyKcal: -500
            }
          ],
          muscleRecovery: {
            windowDays: 7,
            topTrainedGroups: [],
            restingMuscles: [{ muscle: "quads", hoursRemaining: 24 }],
            suggestedAreas: ["upper"],
            readyMuscles: ["chest"]
          },
          sleep: {
            averageAsleepMinutes7d: 445,
            nightsCount7d: 6,
            latestRestingHeartRateBpm: 56,
            latestHeartRateVariabilityMs: 62
          }
        }
      }
    });
  };

  // Full domains: omitting date resolves to real today (NOT stale 2025-01-01) and marks summaryStale=true.
  await putBx(["sleep", "workouts", "food", "skin", "toilet"]);
  const todayRes = await callTool(env, "bx_get_summary", {});
  assert.equal(todayRes.isError, false);
  assert.equal(todayRes.json?.targetDate, todayShanghai);
  assert.equal(todayRes.json?.summaryStale, true);
  assert.ok(todayRes.json?.muscleRecovery);
  assert.ok(todayRes.json?.sleep);

  // Pending food write updates optimisticTotals.netEnergyKcal on matching day.
  await callTool(env, "bx_record_food", {
    name: "Evening yogurt",
    calories: 200,
    mealType: "snack",
    recordedAt: "2025-01-01 20:00"
  });
  const historicalRes = await callTool(env, "bx_get_summary", { date: "2025-01-01" });
  const optTotals = (historicalRes.json?.optimisticOverlay as { optimisticTotals: Record<string, unknown> }).optimisticTotals;
  assert.equal(optTotals.totalCalories, 1700);
  assert.equal(optTotals.totalBurnedKcal, 2000);
  assert.equal(optTotals.netEnergyKcal, -300);

  // Restrict to ["skin"] only -> hides muscleRecovery, sleep vitals, calories, and energy balance.
  await putBx(["skin"]);
  const restrictedSummary = await callTool(env, "bx_get_summary", { date: "2025-01-01" });
  assert.equal(restrictedSummary.isError, false);
  assert.equal(restrictedSummary.json?.muscleRecovery, undefined);
  assert.equal(restrictedSummary.json?.sleep, undefined);
  const committed = restrictedSummary.json?.committedDay as Record<string, unknown>;
  assert.equal(committed.totalCalories, 0);
  assert.equal(committed.activeEnergyKcal, null);
  assert.equal(committed.totalBurnedKcal, null);
  assert.equal(committed.netEnergyKcal, null);
  const restrictedOpt = (restrictedSummary.json?.optimisticOverlay as { optimisticTotals: Record<string, unknown> }).optimisticTotals;
  assert.equal(restrictedOpt.netEnergyKcal, undefined);

  const restrictedBrief = await callTool(env, "chaox_get_briefing", { date: "2025-01-01", apps: ["bx"] });
  const bxBrief = restrictedBrief.json?.bx as Record<string, unknown>;
  assert.equal(bxBrief.muscleRecovery, undefined);
  assert.equal(bxBrief.sleepVitals, undefined);
  assert.equal(bxBrief.latestSleep, undefined);
});

test("CSTEIX getSummary and listDwell honor CSTEIX timeZoneIdentifier across UTC midnight boundaries", async () => {
  const env = makeEnv();

  await callJson(env, "/sync/csteix/snapshot", {
    method: "PUT",
    body: {
      bundleId: "com.lizhichao.csteix",
      appVersion: "1.2.0",
      permission: "readOnly",
      policy: {
        allowRead: true,
        allowCreate: false,
        allowUpdate: false,
        allowDelete: false,
        allowedDomains: ["wuxu", "dwell", "meditation", "marks"],
        consentAcknowledged: true
      },
      capabilities: ["dwell", "meditation", "marks"],
      catalog: { timeZoneIdentifier: "Asia/Shanghai" },
      datasets: {
        dwell: [
          // 2026-11-20T17:30:00Z == 2026-11-21 01:30 in Asia/Shanghai (no explicit dayKey).
          { id: "d-late", startedAt: "2026-11-20T17:30:00.000Z", pillar: "spacetime", durationSeconds: 420 }
        ]
      }
    }
  });

  const nov20 = await callTool(env, "csteix_get_summary", { from: "2026-11-20", to: "2026-11-20" });
  assert.equal(nov20.isError, false);
  assert.equal(nov20.json?.timeZoneIdentifier, "Asia/Shanghai");
  assert.equal((nov20.json?.dwell as { totalSeconds: number }).totalSeconds, 0);

  const nov21 = await callTool(env, "csteix_get_summary", { from: "2026-11-21", to: "2026-11-21" });
  assert.equal(nov21.isError, false);
  assert.equal((nov21.json?.dwell as { totalSeconds: number }).totalSeconds, 420);

  const dwellList = await callTool(env, "csteix_list_dwell", { from: "2026-11-21", to: "2026-11-21" });
  assert.equal(dwellList.isError, false);
  assert.equal(dwellList.json?.timeZoneIdentifier, "Asia/Shanghai");
  assert.equal((dwellList.json?.items as unknown[]).length, 1);
});

test("chaox_get_briefing and chaox_get_status surface unconnected apps, stale sync/summary, pending inbox, and respect /mcp?apps scope", async () => {
  const env = makeEnv();

  // Connect SX (readWrite) and BX (paused/disabled); leave CSTEIX and XYZ unconnected.
  await callJson(env, "/sync/sx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.sx",
      appVersion: "1.3.0",
      permission: "readWrite",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: false,
        allowDelete: false,
        allowedDomains: ["projects", "expenses"],
        consentAcknowledged: true
      },
      capabilities: ["catalog", "summary", "expenses"],
      catalog: {
        timeZoneIdentifier: "Asia/Shanghai",
        summaryCurrency: "CNY",
        projects: [{ id: 1, name: "Coffee", currency: "CNY", supportsExpense: true }]
      },
      summary: {
        generatedAt: "2025-05-01T08:00:00Z",
        timeZoneIdentifier: "Asia/Shanghai",
        summaryCurrency: "CNY",
        expense: { today: { period: "today", mode: "expense", currency: "CNY", netTotal: 30, recordCount: 1 } }
      }
    }
  });

  await callJson(env, "/sync/bx/snapshot", {
    method: "PUT",
    body: {
      bundleId: "ai.chaox.bx",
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

  // Enqueue 1 SX expense and age SX last_sync_at to 36 hours ago.
  const rec = await callTool(env, "sx_record_expense", {
    amount: 25,
    projectName: "Coffee",
    date: "2026-11-22",
    hour: 9
  });
  assert.equal(rec.isError, false);

  const thirtySixHoursAgo = new Date(Date.now() - 36 * 3_600_000).toISOString();
  await env.DB.prepare("UPDATE app_state SET last_sync_at = ? WHERE app = 'sx'").bind(thirtySixHoursAgo).run();

  // Unscoped chaox_get_status: reports unconnectedApps, SX staleness, and actionable guidance.
  const statusRes = await callTool(env, "chaox_get_status", {});
  assert.equal(statusRes.isError, false);
  assert.deepEqual(statusRes.json?.unconnectedApps, ["csteix", "xyz"]);
  const sxStatus = (statusRes.json?.apps as Record<string, { isStale: boolean; staleHours: number; pillar: string }>).sx;
  assert.equal(sxStatus.isStale, true);
  assert.ok(sxStatus.staleHours >= 35.5);
  assert.equal(sxStatus.pillar, "cashFlow");

  const guidance = statusRes.json?.guidance as Array<{ app: string; reason: string; action: string }>;
  assert.ok(guidance.some((g) => g.app === "sx" && g.reason === "stale_sync"));
  assert.ok(guidance.some((g) => g.app === "bx" && g.reason === "paused"));
  assert.ok(guidance.some((g) => g.app === "csteix" && g.reason === "not_connected" && /Copy App Client Config/.test(g.action)));

  // Unscoped chaox_get_briefing: reports missingApps + attention (stale_sync, summary_stale, pending_inbox, paused, not_connected).
  const briefRes = await callTool(env, "chaox_get_briefing", {});
  assert.equal(briefRes.isError, false);
  const missingApps = briefRes.json?.missingApps as Array<{ app: string; status: string; action: string }>;
  assert.ok(missingApps.some((m) => m.app === "bx" && m.status === "paused"));
  assert.ok(missingApps.some((m) => m.app === "csteix" && m.status === "not_connected" && /Paste Config/.test(m.action)));
  const attention = briefRes.json?.attention as Array<{ app: string; kind: string }>;
  assert.ok(attention.some((a) => a.app === "sx" && a.kind === "stale_sync"));
  assert.ok(attention.some((a) => a.app === "sx" && a.kind === "summary_stale"));
  assert.ok(attention.some((a) => a.app === "sx" && a.kind === "pending_inbox"));

  // Scoped /mcp?apps=sx: must NOT leak bx/csteix/xyz into unconnectedApps, guidance, pillars, missingApps, or attention.
  const scopedStatus = await callTool(env, "chaox_get_status", {}, "?apps=sx");
  assert.equal(scopedStatus.isError, false);
  assert.deepEqual(scopedStatus.json?.unconnectedApps, []);
  const scopedGuidance = scopedStatus.json?.guidance as Array<{ app: string }>;
  assert.ok(scopedGuidance.every((g) => g.app === "sx"));

  const scopedBrief = await callTool(env, "chaox_get_briefing", {}, "?apps=sx");
  assert.equal(scopedBrief.isError, false);
  const scopedPillars = scopedBrief.json?.pillars as Record<string, unknown>;
  assert.deepEqual(Object.keys(scopedPillars), ["cashFlow"]);
  assert.deepEqual(scopedBrief.json?.missingApps, []);
  const scopedAttention = scopedBrief.json?.attention as Array<{ app: string }>;
  assert.ok(scopedAttention.every((a) => a.app === "sx"));
});
