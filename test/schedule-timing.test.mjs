import assert from "node:assert/strict";
import test from "node:test";
import { interpretPrompt, interpretSchedule } from "../extensions/schedule/interpret.ts";
import { describeSchedule, lastDue, nextRun, parseDuration, parseTiming, UnknownTimingError, upcoming } from "../extensions/schedule/parse.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = new Date(2026, 1, 2, 10).getTime(); // Monday, 10:00 local

test("recurrence durations start at creation, not the first run, and leave the task intact", () => {
  for (const [timing, ms, duration] of [
    ["every 5m for the next hour", 5 * MIN, HOUR],
    ["every hour for the next 3 days", HOUR, 3 * DAY],
    ["every 30m for 2 hours", 30 * MIN, 2 * HOUR],
    ["each 15 minutes for an hour and a half,", 15 * MIN, 90 * MIN],
    ["every 1h30m for 1 day and 2 hours", 90 * MIN, 26 * HOUR],
  ]) {
    const task = "check CI\n  report failures";
    assert.deepEqual(parseTiming(`${timing} ${task}`, NOW), {
      schedule: { kind: "every", ms, anchor: NOW, until: NOW + duration }, rest: task,
    });
  }
  const { schedule, rest } = parseTiming("every 5m for 1h", NOW);
  assert.equal(rest, "", "a canonical timing alone has no prompt");
  assert.equal(describeSchedule(schedule, NOW), "every 5m until 2026-02-02 11:00");
  assert.match(interpretPrompt(NOW), /every 5m for 1h/);
});

test("interval slots keep their exact phase and include the cutoff only when on the grid", () => {
  const anchor = NOW + 42_123;
  const { schedule } = parseTiming("every 5m for the next hour check CI", anchor);
  const end = anchor + HOUR;
  assert.equal(nextRun(schedule, anchor + 7 * MIN), anchor + 10 * MIN);
  assert.equal(nextRun(schedule, end - 1), end);
  assert.equal(nextRun(schedule, end), undefined);
  assert.equal(lastDue(schedule, end + DAY, anchor), end);
  assert.equal(lastDue(schedule, end + DAY, end), undefined);
  const partial = { ...schedule, until: end - 1 };
  assert.equal(nextRun(partial, end - 5 * MIN), undefined);
  assert.equal(lastDue(partial, end + DAY, anchor), end - 5 * MIN);
  assert.equal(lastDue(partial, end + DAY, end - 5 * MIN), undefined);
});

test("calendar limits apply to named patterns, reversed clock syntax, hourly and raw cron", () => {
  for (const [timing, expr, duration, last] of [
    ["weekdays at 9am for the next 2 days", "0 9 * * 1-5", 2 * DAY, 47 * HOUR],
    ["10am every day for 1 day", "0 10 * * *", DAY, DAY],
    ["hourly for the next hour", "0 * * * *", HOUR, HOUR],
    ['cron "*/15 * * * *" for 35m', "*/15 * * * *", 35 * MIN, 30 * MIN],
  ]) {
    const { schedule, rest } = parseTiming(`${timing} check CI`, NOW);
    assert.deepEqual(schedule, { kind: "cron", expr, until: NOW + duration });
    assert.equal(rest, "check CI");
    assert.match(describeSchedule(schedule, NOW), / until 2026-02-/);
    assert.equal(nextRun(schedule, NOW + last - 1), NOW + last);
    assert.equal(nextRun(schedule, NOW + last), undefined);
    assert.equal(lastDue(schedule, NOW + 30 * DAY, NOW), NOW + last);
    assert.equal(lastDue(schedule, NOW + 30 * DAY, NOW + last), undefined);
  }
  const { schedule } = parseTiming("weekdays 9am for 2 days check CI", NOW);
  assert.deepEqual(upcoming(schedule, NOW, 3), ["Tue 2026-02-03 09:00", "Wed 2026-02-04 09:00"]);
});

test("invalid, out-of-range and empty windows cannot produce schedules", () => {
  for (const input of [
    "every 5m for 0s", "every 5m for the next 0 hours", "every 5m for -1h", "every 5m for 1.5 hours",
    "every 5m for the next hours", "every 5m for the next", "every 5m for 100000000 days",
    "every 5m for 999999999999999999h", "every 100000000 days", "in 100000000d",
  ]) assert.throws(() => parseTiming(`${input} check CI`, NOW), /duration|range/i, input);
  assert.equal(parseDuration("999999999999999999h"), undefined);
  assert.throws(() => parseTiming("every 5m for 4m check CI", NOW), /no run/i);
  assert.throws(() => parseTiming("daily 9am for 2h check CI", NOW), /no run/i);
});

test("unconsumed timing is not silently treated as a task", () => {
  for (const input of [
    "at 5pm every 2h", "at 5pm each 1h30m", "at 7pm CET", "at 7pm CEST", "daily 9am Europe/Bucharest",
    "at 5pm the next day", "at 5pm the following week", "at 5pm the coming Friday",
    "every 2h at 9", "every hour only on Mondays", "hourly during business hours", "daily 9am for the next month",
    "every 5m only between 9 and 5", "every 5m on business days", "every 30m for 3 runs",
    "every 5m for the next hour except weekends", "every 5m until 5pm", "every 5m check CI for the next hour",
    "every 30m check CI for 2h", "every 5m check CI until noon", "in 5m for the next hour", "every 5m over the next hour",
  ]) assert.throws(() => parseTiming(`${input} check`, NOW), UnknownTimingError, input);
  assert.equal(parseTiming("every 5m check CI for failures", NOW).rest, "check CI for failures");
  assert.equal(parseTiming("every 5m for each PR check CI", NOW).rest, "for each PR check CI");
  assert.equal(parseTiming("every 5m for 1h only report failures", NOW).rest, "only report failures");
  assert.equal(parseTiming("every 5m for 1h every open PR needs a review", NOW).rest, "every open PR needs a review");
});

function interpret(request, timing, words) {
  const result = async () => ({ stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ timing, words }) }] });
  return interpretSchedule({ streamSimple: () => ({ result }) }, {}, request, NOW, new AbortController().signal);
}

test("unconsumed counts and durations cannot be silently omitted by the grammar or the model", async () => {
  for (const tail of [
    "once", "once x", "3 times x", "twice x", "the next hour x", "x 3 runs", "x three times", "x twice", "x for the next 3 runs",
    "x for half an hour", "x for 1 and a half hours", "x for twenty-five minutes", "x for twenty five minutes",
    "x through 5pm", "x thru Friday", "x for the next hour", "x for the next 30m",
  ]) {
    const request = `every 5m ${tail}`;
    assert.throws(() => parseTiming(request, NOW), UnknownTimingError, request);
    await assert.rejects(interpret(request, "every 5m", "every 5m"), /omitted.*time limit/, request);
  }
  const request = "check CI every five minutes for an hour";
  await assert.rejects(interpret(request, "every 5m", "every five minutes"), /omitted.*time limit/);
  assert.deepEqual(await interpret(request, "every 5m for 1h", "every five minutes for an hour"), { timing: "every 5m for 1h", prompt: "check CI" });
});

test("finite tasks and non-temporal uses of 'next' retain their own wording", async () => {
  for (const timing of ["in 5m", "every 5m for 1h", "hourly for 2h"]) {
    for (const prompt of ["once", "once CI is green, report", "twice", "3 runs", "wait until green", "run tests twice"]) {
      assert.equal(parseTiming(`${timing} ${prompt}`, NOW).rest, prompt);
    }
  }
  const request = "daily 9am notes for the next sprint";
  assert.equal(parseTiming(request, NOW).rest, "notes for the next sprint");
  assert.equal((await interpret(request, 'cron "0 9 * * *"', "daily 9am")).prompt, "notes for the next sprint");
});

test("a frequency is not a run limit, but a separate limit still applies", async () => {
  for (const words of ["twice a day", "twice daily", "2 times per day", "two times each day"]) {
    const timing = 'cron "0 9,17 * * *"';
    assert.throws(() => parseTiming(`at 5pm ${words} check CI`, NOW), UnknownTimingError);
    assert.deepEqual(await interpret(`check CI ${words}`, timing, words), { timing, prompt: "check CI" });
    await assert.rejects(interpret(`check CI ${words} for 3 days`, timing, words), /omitted.*time limit/);
  }
});

test("cron catch-up after multi-day sleep returns only the latest forward slot across DST", (t) => {
  const original = process.env.TZ;
  t.after(() => { if (original === undefined) delete process.env.TZ; else process.env.TZ = original; });
  process.env.TZ = "Europe/Bucharest";
  const daily = { kind: "cron", expr: "30 3 * * *" };
  const since = new Date(2026, 2, 27, 3, 30).getTime();
  const wake = new Date(2026, 2, 29, 6).getTime();
  const shifted = new Date(2026, 2, 29, 4, 30).getTime();
  const previous = nextRun(daily, since);
  assert.equal(nextRun(daily, previous), shifted);
  for (const schedule of [daily, { ...daily, until: shifted }]) {
    const slot = lastDue(schedule, wake, since);
    assert.equal(slot, shifted);
    assert.equal(lastDue(schedule, wake + MIN, slot), undefined);
  }
  assert.equal(lastDue({ ...daily, until: shifted - 1 }, wake, since), previous);
  // A fresh nextRun after the shifted 04:00 skips 04:30: it is not an ordinary 03:30 slot.
  const mixed = { kind: "cron", expr: "0,30 3 * * *" };
  const first = new Date(2026, 2, 29, 4).getTime();
  assert.deepEqual(upcoming(mixed, previous, 2), ["Sun 2026-03-29 04:00", "Mon 2026-03-30 03:00"]);
  assert.equal(nextRun(mixed, previous), first);
  for (const schedule of [mixed, { ...mixed, until: shifted }]) {
    assert.equal(lastDue(schedule, wake, since), first);
    assert.equal(lastDue(schedule, wake + MIN, first), undefined);
  }
  const fall = new Date(2026, 9, 25, 6).getTime();
  const earlier = Date.UTC(2026, 9, 25, 0, 30);
  assert.equal(lastDue(daily, fall, fall - 3 * DAY), earlier);
  assert.equal(lastDue(daily, fall + MIN, earlier), undefined);
});

test("dense cron catch-up seeks near the latest slot even with a distant creation date", () => {
  const schedule = { kind: "cron", expr: "* * * * *" };
  assert.equal(lastDue(schedule, NOW + MIN - 1, 0), NOW);
  assert.equal(lastDue(schedule, NOW + MIN, NOW), NOW + MIN);
});
