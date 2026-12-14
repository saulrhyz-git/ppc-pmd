import { test } from "node:test";
import assert from "node:assert/strict";
import { describeSchedule, fromWallClock, isDue, nextRun, previousRun, scheduleProblem } from "./backups.ts";

const TZ = "Asia/Manila"; // UTC+8, no daylight saving
const at = (s: string) => new Date(s);

test("wall clock conversion in Manila", () => {
  assert.equal(fromWallClock(2026, 12, 14, 2, 0, TZ).toISOString(), "2026-12-13T18:00:00.000Z");
});

test("daily schedule: next and previous run", () => {
  const r = { frequency: "daily" as const, time: "02:00" };
  // 13:51 Manila on 14 Dec
  const now = at("2026-12-14T05:51:00Z");
  assert.equal(nextRun(r, now, TZ)!.toISOString(), "2026-12-14T18:00:00.000Z");
  assert.equal(previousRun(r, now, TZ)!.toISOString(), "2026-12-13T18:00:00.000Z");
});

test("weekly and monthly schedules", () => {
  const now = at("2026-12-14T05:51:00Z"); // Monday 14 Dec in Manila
  assert.equal(nextRun({ frequency: "weekly", time: "03:30", weekday: 0 }, now, TZ)!.toISOString(), "2026-12-19T19:30:00.000Z"); // Sunday 20 Dec 03:30
  assert.equal(nextRun({ frequency: "monthly", time: "01:00", monthDay: 1 }, now, TZ)!.toISOString(), "2026-12-31T17:00:00.000Z"); // 1 Jan 01:00
  assert.equal(previousRun({ frequency: "monthly", time: "01:00", monthDay: 1 }, now, TZ)!.toISOString(), "2026-11-30T17:00:00.000Z");
});

test("every 6 hours", () => {
  const r = { frequency: "hourly" as const, time: "00:15", everyHours: 6 };
  const now = at("2026-12-14T05:51:00Z"); // 13:51 Manila
  assert.equal(previousRun(r, now, TZ)!.toISOString(), "2026-12-14T04:15:00.000Z"); // 12:15
  assert.equal(nextRun(r, now, TZ)!.toISOString(), "2026-12-14T10:15:00.000Z"); // 18:15
});

test("due once after a run time passes, including one catch-up after downtime", () => {
  const s = { frequency: "daily" as const, time: "02:00", enabled: true, createdAt: "2026-12-01T00:00:00Z", lastRunAt: "2026-12-12T18:00:05Z" };
  assert.equal(isDue(s, at("2026-12-13T17:59:00Z"), TZ), false);
  assert.equal(isDue(s, at("2026-12-13T18:00:00Z"), TZ), true);
  assert.equal(isDue({ ...s, lastRunAt: "2026-12-13T18:00:03Z" }, at("2026-12-14T05:00:00Z"), TZ), false);
  assert.equal(isDue({ ...s, lastRunAt: "2026-12-01T18:00:03Z" }, at("2026-12-14T05:00:00Z"), TZ), true);
  assert.equal(isDue({ ...s, enabled: false }, at("2026-12-13T18:00:00Z"), TZ), false);
  // A schedule made after today's run time waits for tomorrow's.
  assert.equal(isDue({ ...s, createdAt: "2026-12-14T01:00:00Z", lastRunAt: null }, at("2026-12-14T05:00:00Z"), TZ), false);
});

test("rules are checked", () => {
  assert.equal(scheduleProblem({ frequency: "daily", time: "2:00" }), "Time must look like 02:00");
  assert.ok(scheduleProblem({ frequency: "hourly", time: "00:00", everyHours: 5 }));
  assert.ok(scheduleProblem({ frequency: "monthly", time: "00:00", monthDay: 31 }));
  assert.equal(scheduleProblem({ frequency: "weekly", time: "23:59", weekday: 6 }), null);
  assert.equal(describeSchedule({ frequency: "weekly", time: "02:00", weekday: 1 }), "Every Monday at 02:00");
});
