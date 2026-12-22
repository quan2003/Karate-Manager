import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { validateScheduleLocally } from "../src/services/smartScheduleService.js";

function runSolver(payload) {
  const proc = spawnSync("python", ["license-server/smart_schedule_solver.py"], {
    input: JSON.stringify(payload), encoding: "utf8", timeout: 30000,
    env: { ...process.env, PYTHONUTF8: "1" },
  });
  assert.equal(proc.status, 0, proc.stderr);
  return JSON.parse(proc.stdout);
}

test("local validator rejects a level-order breach across split pools", () => {
  const categories = [
    { id: "advanced-a", name: "Kata advanced pool A", type: "kata", competitionLevel: "advanced", athletes: [{ id: "A" }] },
    { id: "advanced-b", name: "Kata advanced pool B", type: "kata", competitionLevel: "advanced", athletes: [{ id: "B" }] },
    { id: "grassroots-a", name: "Kata grassroots pool A", type: "kata", competitionLevel: "grassroots", athletes: [{ id: "C" }] },
  ];
  const result = validateScheduleLocally({
    schedule: {
      "grassroots-a": { date: "2026-12-04", mat: 2, time: "10:00", duration: 30 },
      "advanced-a": { date: "2026-12-04", mat: 2, time: "10:30", duration: 30 },
      "advanced-b": { date: "2026-12-04", mat: 1, time: "10:00", duration: 30 },
    },
    categories,
    competitionLevelOrder: "advanced_before_grassroots",
    kataMode: "flexible",
  });
  assert.equal(result.valid, false);
  assert.ok(result.issues.some((issue) => issue.includes("hệ nâng cao")));
});

test("server rejects contradictory pinned Kata/Kumite mandatory order", () => {
  const result = runSolver({
    categories: [
      { id: "kumite", name: "Kumite", discipline: "kumite", duration: 30, athletes: ["K"], allowedMats: [1], pinned: { date: "2026-12-04", mat: 1, startTime: "08:00" } },
      { id: "kata", name: "Kata", discipline: "kata", duration: 30, athletes: ["T"], allowedMats: [1], pinned: { date: "2026-12-04", mat: 1, startTime: "08:30" } },
    ],
    tournamentDays: ["2026-12-04"], matCount: 1,
    sessionConfig: { morningStart: "08:00", morningEnd: "11:30", afternoonStart: "13:30", afternoonEnd: "16:00", targetEndTime: "16:00" },
    kataMode: "per_mat_kata_first", requireCpSat: true, multiPlan: false, maxTimeSeconds: 5,
  });
  assert.equal(result.success, false);
  assert.equal(result.greedyBaseline.validation.kataOrderViolations, 1);
  assert.ok(result.diagnosis.suspectedReasons[0].includes("Kata/Kumite"));
  assert.ok(result.diagnosis.suggestions.length > 0);
});
