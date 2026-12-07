import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir, makeJiti } from "./__fixtures__/test-helpers.mjs";
import { createJiti } from "jiti";

const jiti = makeJiti(import.meta.url);

// routine-memory
const { progressFromReply, routineMemoryContext, PROGRESS_MAX_LENGTH } = await jiti.import("./routine-memory.ts");
const { parseRoutineMemory } = await jiti.import("./routines.ts");

test("progress is the last routine-progress block, joined to one line and capped", () => {
  assert.equal(progressFromReply("no block"), undefined);
  assert.equal(progressFromReply("```routine-progress\n\n```"), undefined);
  assert.equal(progressFromReply("```routine-progress\nold\n```\ntext\n```routine-progress  \n a\n b \n```"), "a b");
  // Another fence, or the tag mid-line, is not a progress block.
  assert.equal(progressFromReply("```js\nx\n```\nsay ```routine-progress\nno\n```"), undefined);
  const long = progressFromReply(`\`\`\`routine-progress\n${"x".repeat(400)}\n\`\`\``);
  assert.equal(long.length, PROGRESS_MAX_LENGTH);
  assert.ok(long.endsWith("…"));
});

test("memory context: memory, finished runs newest first without the current one, edit hint", () => {
  const at = (h) => new Date(2026, 10, 17, h).toISOString();
  const routine = {
    id: "r1", name: "Scan", memory: "- only VPS deals", target: { kind: "same_session" },
    runs: [
      { runId: "now", status: "running", startedAt: at(12), scheduledFor: at(12) },
      { runId: "a", status: "succeeded", startedAt: at(11), scheduledFor: at(11), progress: "covered to 11:00" },
      { runId: "b", status: "failed", startedAt: at(10), scheduledFor: at(10), error: "rate limited" },
      { runId: "c", status: "skipped", skipReason: "target_busy", startedAt: at(9), scheduledFor: at(9) },
      { runId: "d", status: "succeeded", startedAt: at(8), scheduledFor: at(8), progress: "too old for a continued chat" },
    ],
  };
  const text = routineMemoryContext(routine, "now", true);
  assert.match(text, /- only VPS deals/);
  assert.match(text, /2026-11-17 11:00 succeeded: covered to 11:00\n- 2026-11-17 10:00 failed: error: rate limited\n- 2026-11-17 09:00 skipped \(target_busy\)\n\n/);
  assert.doesNotMatch(text, /running|too old/);
  assert.match(text, /routines tool \(id r1, memory\)/);
  const fresh = routineMemoryContext({ ...routine, memory: undefined, target: { kind: "new_session" } }, "now", false);
  assert.match(fresh, /\(empty\)/);
  assert.match(fresh, /too old for a continued chat/);
  assert.match(fresh, /edits the memory on the Routines page/);
});

test("memory validation: normalized, line count and length capped, empty clears", () => {
  assert.equal(parseRoutineMemory("  - a  \r\n\r\n- b\n"), "- a\n\n- b");
  assert.equal(parseRoutineMemory(" \n "), "");
  assert.throws(() => parseRoutineMemory(Array.from({ length: 31 }, (_, i) => `- ${i}`).join("\n")), /31 lines/);
  assert.throws(() => parseRoutineMemory(`- ${"x".repeat(200)}`), /line 1 is over 200/);
  assert.throws(() => parseRoutineMemory(3), /must be a string/);
});

// routine-notify
const { routineNoticePayload, routineNoticeTtlSeconds } = await jiti.import("./routine-notify.ts");

const sameSessionRoutine = { id: "r1", name: "Digest", target: { kind: "same_session" } };
const newSessionRoutine = { id: "r1", name: "Digest", target: { kind: "new_session" } };

test("routine notices: wording per language, slot tags by target kind, TTLs, and click URLs", () => {
  assert.deepEqual(
    routineNoticePayload({ routine: sameSessionRoutine, run: { sessionId: "s1" }, kind: "succeeded" }, "zh-CN"),
    { title: "Digest", body: "任务已完成。", url: "/?session=s1", tag: "pi-session-complete:s1" },
  );
  assert.deepEqual(
    routineNoticePayload({ routine: newSessionRoutine, run: { sessionId: "s2" }, kind: "succeeded" }, "en"),
    { title: "Digest", body: "Task finished.", url: "/?session=s2", tag: "pi-routine:r1" },
  );
  assert.deepEqual(
    routineNoticePayload({ routine: sameSessionRoutine, run: { sessionId: "s1", error: "Model request failed" }, kind: "failed" }, "en"),
    { title: "Routine “Digest” failed", body: "Model request failed", url: "/?session=s1", tag: "pi-session-complete:s1" },
  );
  assert.deepEqual(
    routineNoticePayload({ routine: newSessionRoutine, run: { sessionId: "s2", error: "Model request failed" }, kind: "failed" }, "en"),
    { title: "Routine “Digest” failed", body: "Model request failed", url: "/?session=s2", tag: "pi-routine:r1" },
  );

  const skipped = routineNoticePayload({ routine: newSessionRoutine, run: { skipReason: "target_busy" }, kind: "skipped" }, "zh-CN");
  assert.equal(skipped.title, "定时任务「Digest」跳过了一次运行");
  assert.equal(skipped.body, "对话正忙");
  assert.equal(skipped.url, "/?routines=r1");

  assert.equal(routineNoticePayload({ routine: newSessionRoutine, run: {}, kind: "timed_out" }, "fr").body, "Timed out");
  assert.equal(routineNoticePayload({ routine: newSessionRoutine, run: {}, kind: "paused" }, "en").url, "/?routines=r1");
  assert.equal(routineNoticePayload({ routine: sameSessionRoutine, run: { sessionId: "s1" }, kind: "timed_out" }, "en").tag, "pi-routine:r1");

  assert.equal(routineNoticeTtlSeconds("succeeded"), 3600);
  assert.equal(routineNoticeTtlSeconds("skipped"), 3600);
  assert.equal(routineNoticeTtlSeconds("catch_up"), 3600);
  assert.equal(routineNoticeTtlSeconds("failed"), 86400);
  assert.equal(routineNoticeTtlSeconds("timed_out"), 86400);
  assert.equal(routineNoticeTtlSeconds("paused"), 86400);
});

// routine-schedule
const { draftFromSchedule, scheduleFromDraft, previewRuns, defaultScheduleDraft, nextRuns, latestRun, firesTooOften, LAST_DAY } =
  await jiti.import("./routine-schedule.ts");

const TZ = "Asia/Shanghai";
const local = (text) => new Date(`${text}+08:00`); // wall time in TZ
const iso = (dates) => dates.map((date) => date.toISOString());
const base = defaultScheduleDraft();
const nine = [{ hour: 9, minute: 0 }];

test("form presets round-trip through the stored schedule", () => {
  for (const [draft, exprs] of [
    [{ ...base, preset: "hourly", minute: 15, unit: "hour" }, ["15 * * * *"]],
    [{ ...base, preset: "daily", times: [{ hour: 7, minute: 5 }], unit: "day" }, ["5 7 * * *"]],
    [{ ...base, preset: "weekdays", unit: "week" }, ["0 9 * * 1-5"]],
    [{ ...base, preset: "weekly", weekdays: [1, 3, 0], times: [{ hour: 18, minute: 30 }], unit: "week" }, ["30 18 * * 1,3,0"]],
    [{ ...base, preset: "monthly", monthDays: [1, 15, LAST_DAY], unit: "month" }, ["0 9 1,15,L * *"]],
    // 9:00 and 18:00 share a minute; 12:30 needs its own expression.
    [{ ...base, preset: "daily", times: [{ hour: 9, minute: 0 }, { hour: 12, minute: 30 }, { hour: 18, minute: 0 }], unit: "day" }, ["0 9,18 * * *", "30 12 * * *"]],
  ]) {
    const stored = scheduleFromDraft(draft);
    assert.deepEqual(stored, { kind: "cron", exprs }, draft.preset);
    assert.deepEqual(draftFromSchedule(stored), { ...draft, cron: exprs.join("\n") }, draft.preset);
  }
  assert.deepEqual(draftFromSchedule({ kind: "manual" }), { ...base, preset: "manual" });

  const custom = { ...base, preset: "custom", unit: "week", every: 2, weekdays: [1], endsAt: "2026-12-31", anchor: "2026-11-02T01:00:00.000Z" };
  const stored = scheduleFromDraft(custom);
  assert.deepEqual(stored, { kind: "cron", exprs: ["0 9 * * 1"], repeat: { every: 2, unit: "week", anchor: custom.anchor }, endsAt: "2026-12-31" });
  assert.deepEqual(draftFromSchedule(stored), { ...custom, cron: "0 9 * * 1" });
});

test("steps that divide the hour or day are plain cron and read back as custom", () => {
  assert.deepEqual(scheduleFromDraft({ ...base, preset: "custom", unit: "minute", every: 30 }), { kind: "cron", exprs: ["*/30 * * * *"] });
  assert.deepEqual(scheduleFromDraft({ ...base, preset: "custom", unit: "hour", every: 6, minute: 30 }), { kind: "cron", exprs: ["30 */6 * * *"] });
  assert.deepEqual(draftFromSchedule({ kind: "cron", exprs: ["*/30 * * * *"] }), { ...base, preset: "custom", unit: "minute", every: 30, cron: "*/30 * * * *" });
  assert.deepEqual(draftFromSchedule({ kind: "cron", exprs: ["30 */6 * * *"] }), { ...base, preset: "custom", unit: "hour", every: 6, minute: 30, cron: "30 */6 * * *" });
});

test("a stored minute or hour rhythm keeps its anchor through the form even when the step divides", () => {
  for (const schedule of [
    { kind: "cron", exprs: ["* * * * *"], repeat: { every: 30, unit: "minute", anchor: "2026-11-01T00:10:00.000Z" } },
    { kind: "cron", exprs: ["0 * * * *"], repeat: { every: 6, unit: "hour", anchor: "2026-11-01T01:00:00.000Z" } },
  ]) assert.deepEqual(scheduleFromDraft(draftFromSchedule(schedule)), schedule);
});

test("expressions the form cannot show stay raw cron, keeping a stored rhythm", () => {
  for (const exprs of [["*/7 9-17 * * *"], ["0 9 1 1 *"], ["0 9 1-7 * 1"], ["0 25 * * *"], ["0 9 * * *", "0 9 * * 1"]]) {
    assert.equal(draftFromSchedule({ kind: "cron", exprs }).preset, "cron", exprs.join(" | "));
  }
  const repeat = { every: 2, unit: "day", anchor: "2026-11-01T01:00:00.000Z" };
  const raw = draftFromSchedule({ kind: "cron", exprs: ["0 9-17/2 * * *"], repeat });
  assert.deepEqual(scheduleFromDraft(raw), { kind: "cron", exprs: ["0 9-17/2 * * *"], repeat });
  assert.deepEqual(scheduleFromDraft({ ...base, preset: "cron", cron: " 0  9 * * 1 \n\n30 18 * * 1" }), { kind: "cron", exprs: ["0 9 * * 1", "30 18 * * 1"] });
});

test("every N periods: days, weeks and months count from the first slot after creation", () => {
  // Created Wednesday 2026-11-04 10:00 for "every 2 weeks on Monday 09:00": the first Monday runs.
  const weekly = scheduleFromDraft({ ...base, preset: "custom", unit: "week", every: 2, weekdays: [1] }, TZ, local("2026-11-04T10:00:00"));
  assert.equal(weekly.repeat.anchor, local("2026-11-09T09:00:00").toISOString());
  assert.deepEqual(iso(nextRuns(weekly, TZ, 3, local("2026-11-04T10:00:00"))),
    iso([local("2026-11-09T09:00:00"), local("2026-11-23T09:00:00"), local("2026-12-07T09:00:00")]));

  const days = scheduleFromDraft({ ...base, preset: "custom", unit: "day", every: 3, times: [{ hour: 8, minute: 0 }] }, TZ, local("2026-11-30T09:00:00"));
  assert.deepEqual(iso(nextRuns(days, TZ, 3, local("2026-11-30T09:00:00"))),
    iso([local("2026-12-01T08:00:00"), local("2026-12-04T08:00:00"), local("2026-12-07T08:00:00")]));

  const months = scheduleFromDraft({ ...base, preset: "custom", unit: "month", every: 2, monthDays: [15], times: nine }, TZ, local("2026-11-20T00:00:00"));
  assert.deepEqual(iso(nextRuns(months, TZ, 2, local("2026-11-20T00:00:00"))),
    iso([local("2026-12-15T09:00:00"), local("2027-02-15T09:00:00")]));
});

test("every N minutes or hours that do not divide evenly count from midnight", () => {
  const now = local("2026-11-02T10:07:00");
  const minutes = scheduleFromDraft({ ...base, preset: "custom", unit: "minute", every: 45 }, TZ, now);
  assert.deepEqual(minutes, { kind: "cron", exprs: ["* * * * *"], repeat: { every: 45, unit: "minute", anchor: local("2026-11-02T00:00:00").toISOString() } });
  // 00:00, 00:45, ... 09:45, 10:30
  assert.deepEqual(iso(nextRuns(minutes, TZ, 3, now)), iso([local("2026-11-02T10:30:00"), local("2026-11-02T11:15:00"), local("2026-11-02T12:00:00")]));
  assert.equal(latestRun(minutes, TZ, now, local("2026-11-01T00:00:00")).toISOString(), local("2026-11-02T09:45:00").toISOString());
  assert.equal(latestRun(minutes, TZ, now, local("2026-11-02T09:45:00")), null);
  assert.equal(firesTooOften(minutes, 15 * 60_000, TZ, now), false);
  const tenMinutes = scheduleFromDraft({ ...base, preset: "custom", unit: "minute", every: 10 }, TZ, now);
  assert.equal(firesTooOften(tenMinutes, 15 * 60_000, TZ, now), true);
  assert.equal(firesTooOften(tenMinutes, 5 * 60_000, TZ, now), false);

  // Created at 00:10, before today's 00:30: the phase still starts today, not yesterday.
  const early = scheduleFromDraft({ ...base, preset: "custom", unit: "hour", every: 5, minute: 30 }, TZ, local("2026-11-02T00:10:00"));
  assert.equal(early.repeat.anchor, local("2026-11-02T00:30:00").toISOString());
  assert.deepEqual(iso(nextRuns(early, TZ, 2, local("2026-11-02T00:10:00"))), iso([local("2026-11-02T00:30:00"), local("2026-11-02T05:30:00")]));
  assert.equal(scheduleFromDraft({ ...base, preset: "custom", unit: "minute", every: 45 }, TZ, local("2026-11-02T00:00:00")).repeat.anchor,
    local("2026-11-02T00:00:00").toISOString());

  const hours = scheduleFromDraft({ ...base, preset: "custom", unit: "hour", every: 5, minute: 30 }, TZ, local("2026-11-01T22:40:00"));
  assert.equal(hours.repeat.anchor, local("2026-11-01T00:30:00").toISOString());
  // 00:30, 05:30, ..., 20:30, then 01:30 the next day: the count does not restart at midnight.
  assert.deepEqual(iso(nextRuns(hours, TZ, 3, local("2026-11-01T22:40:00"))),
    iso([local("2026-11-02T01:30:00"), local("2026-11-02T06:30:00"), local("2026-11-02T11:30:00")]));
});

test("an end date is inclusive and latestRun honours rhythm and end", () => {
  const schedule = { kind: "cron", exprs: ["0 9 * * *"], repeat: { every: 2, unit: "day", anchor: local("2026-11-01T09:00:00").toISOString() }, endsAt: "2026-11-05" };
  assert.deepEqual(iso(nextRuns(schedule, TZ, 10, local("2026-10-31T00:00:00"))),
    iso([local("2026-11-01T09:00:00"), local("2026-11-03T09:00:00"), local("2026-11-05T09:00:00")]));
  assert.equal(latestRun(schedule, TZ, local("2026-11-04T12:00:00"), local("2026-10-01T00:00:00")).toISOString(), local("2026-11-03T09:00:00").toISOString());
  assert.equal(latestRun(schedule, TZ, local("2026-11-04T12:00:00"), local("2026-11-03T09:00:00")), null);
  assert.equal(latestRun(schedule, TZ, local("2026-11-09T12:00:00"), local("2026-10-01T00:00:00")).toISOString(), local("2026-11-05T09:00:00").toISOString());

  const minutes = { kind: "cron", exprs: ["* * * * *"], repeat: { every: 30 * 24, unit: "minute", anchor: local("2026-11-01T00:00:00").toISOString() }, endsAt: "2026-11-01" };
  assert.deepEqual(iso(nextRuns(minutes, TZ, 5, local("2026-10-31T00:00:00"))), iso([local("2026-11-01T00:00:00"), local("2026-11-01T12:00:00")]));
  assert.equal(latestRun(minutes, TZ, local("2026-11-03T00:00:00"), local("2026-10-01T00:00:00")).toISOString(), local("2026-11-01T12:00:00").toISOString());
});

test("several expressions fire at the union of their slots", () => {
  const schedule = { kind: "cron", exprs: ["0 9,18 * * *", "30 12 * * *"] };
  assert.deepEqual(iso(nextRuns(schedule, TZ, 4, local("2026-11-02T08:00:00"))),
    iso([local("2026-11-02T09:00:00"), local("2026-11-02T12:30:00"), local("2026-11-02T18:00:00"), local("2026-11-03T09:00:00")]));
  assert.equal(latestRun(schedule, TZ, local("2026-11-02T13:00:00"), local("2026-11-01T00:00:00")).toISOString(), local("2026-11-02T12:30:00").toISOString());
  assert.deepEqual(iso(nextRuns({ kind: "cron", exprs: ["0 9 L * *"] }, TZ, 2, local("2026-11-02T00:00:00"))),
    iso([local("2026-11-30T09:00:00"), local("2026-12-31T09:00:00")]));
});

test("preview uses the server's zone and reports a bad expression", () => {
  const shanghai = previewRuns({ kind: "cron", exprs: ["0 9 * * *"] }, TZ, 1, new Date("2026-11-02T00:00:00Z"));
  assert.equal(shanghai.runs[0].toISOString(), "2026-11-02T01:00:00.000Z");
  const newYork = previewRuns({ kind: "cron", exprs: ["0 9 * * *"] }, "America/New_York", 2, new Date("2026-10-31T00:00:00Z"));
  assert.deepEqual(iso(newYork.runs), ["2026-10-31T13:00:00.000Z", "2026-11-01T14:00:00.000Z"]);
  assert.match(previewRuns({ kind: "cron", exprs: ["nope"] }).error, /./);
  assert.equal(previewRuns({ kind: "cron", exprs: ["0 9 * * *", "10 9 * * *"] }).tooOften, true);
  assert.deepEqual(previewRuns({ kind: "manual" }), { runs: [], tooOften: false });
});

test("a one-time run fires once at its wall time in the server's zone", () => {
  const draft = { ...base, preset: "once", onceDate: "2026-11-03", times: [{ hour: 15, minute: 5 }] };
  const once = scheduleFromDraft(draft);
  assert.deepEqual(once, { kind: "once", at: "2026-11-03T15:05" });
  assert.deepEqual(draftFromSchedule(once), draft);
  assert.deepEqual(iso(nextRuns(once, TZ, 3, local("2026-11-02T00:00:00"))), iso([local("2026-11-03T15:05:00")]));
  assert.deepEqual(nextRuns(once, TZ, 3, local("2026-11-03T15:05:00")), []);
  assert.equal(latestRun(once, TZ, local("2026-11-04T00:00:00"), local("2026-11-01T00:00:00")).toISOString(), local("2026-11-03T15:05:00").toISOString());
  assert.equal(latestRun(once, TZ, local("2026-11-04T00:00:00"), local("2026-11-03T15:05:00")), null);
  // A wall time skipped by DST runs right after the gap (03:30 EDT), as croner does for cron.
  assert.deepEqual(iso(nextRuns({ kind: "once", at: "2027-03-14T02:30" }, "America/New_York", 1, new Date("2027-01-01T00:00:00Z"))), ["2027-03-14T07:30:00.000Z"]);
});

// routine-scheduler-flag
const { isRoutineSchedulerEnabled } = await jiti.import("./routine-scheduler-flag.ts");

test("the scheduler runs in production builds and not under next dev, unless overridden", () => {
  assert.equal(isRoutineSchedulerEnabled({ NODE_ENV: "production" }), true);
  assert.equal(isRoutineSchedulerEnabled({ NODE_ENV: "development" }), false);
  assert.equal(isRoutineSchedulerEnabled({ NODE_ENV: "production", PI_WEB_SCHEDULER: "0" }), false);
  assert.equal(isRoutineSchedulerEnabled({ NODE_ENV: "development", PI_WEB_SCHEDULER: "1" }), true);
});

// routine-tool-extension
const { routineInputFromToolParams, routineConfirmMessage, createRoutineToolExtension, ROUTINE_TOOL_NAME, ROUTINES_TOOL_NAME } = await jiti.import("./routine-tool-extension.ts");
const { RoutineStore } = await jiti.import("./routines.ts");

const chat = {
  sessionId: "chat-1",
  cwd: "/tmp",
  model: { provider: "claude", modelId: "opus" },
  thinkingLevel: "high",
  toolNames: ["read", "grep"],
};
const now = new Date("2026-11-02T10:00:00");

test("a new chat each run copies this chat's model and tools; this chat keeps its own", () => {
  const daily = routineInputFromToolParams({ name: "Digest", instructions: "Summarize", run_in: "new_chat", cron: "0 9 * * 1-5" }, chat);
  assert.deepEqual(daily.target, { kind: "new_session", cwd: "/tmp", toolNames: ["read", "grep"], model: chat.model, thinkingLevel: "high" });
  assert.deepEqual(daily.schedule, { kind: "cron", exprs: ["0 9 * * 1-5"] });

  const here = routineInputFromToolParams({ name: "Watch PR", instructions: "Check", run_in: "this_chat", cron: "*/10 * * * *" }, chat);
  assert.deepEqual(here.target, { kind: "same_session", cwd: "/tmp", sessionId: "chat-1" });
});

test("schedules: one cron or one time, with the form's validation", () => {
  const make = (schedule, run_in = "new_chat") => routineInputFromToolParams({ name: "n", instructions: "p", run_in, ...schedule }, chat);
  assert.deepEqual(make({ at: "2099-01-01T15:00" }).schedule, { kind: "once", at: "2099-01-01T15:00" });
  assert.throws(() => make({}), /exactly one/);
  assert.throws(() => make({ at: "2099-01-01T15:00", cron: "0 9 * * *" }), /exactly one/);
  assert.throws(() => make({ cron: "*/10 * * * *" }), /15 minutes/);
  assert.throws(() => make({ at: "2000-01-01T09:00" }), /never runs/);
});

test("the confirmation card: the schedule in words, the next run, where it runs, the instructions", () => {
  const input = routineInputFromToolParams({ name: "Digest", instructions: "Summarize yesterday", run_in: "new_chat", cron: "0 9 * * 1-5" }, chat);
  assert.equal(routineConfirmMessage(input, now), [
    "**Every weekday at 09:00 AM** · next Tue, Nov 3, 9:00 AM (in 23 h)",
    "",
    "Each run starts a new chat.",
    "",
    "> Summarize yesterday",
  ].join("\n"));
  const here = routineInputFromToolParams({ name: "Watch", instructions: "Check", run_in: "this_chat", cron: "*/30 * * * *" }, chat);
  assert.match(routineConfirmMessage(here, now, false), /^\*\*Every 30 minutes\*\* · next Mon, Nov 2, 10:30 AM \(in 30 min\)\n\nEach run continues this chat\.\n\n_Scheduling is off/);
});

/** The slice of ExtensionAPI the extension uses. */
function fakePi() {
  const handlers = {};
  const tools = [];
  let active = ["read"];
  return {
    tools, handlers,
    get active() { return active; },
    on: (event, handler) => { handlers[event] = handler; },
    registerTool: (tool) => tools.push(tool),
    getAllTools: () => tools,
    getActiveTools: () => active,
    setActiveTools: (names) => { active = names; },
    getThinkingLevel: () => "medium",
  };
}

/** A store in a temp dir, so the user's own routines file (and its on/off switch) never leaks in. */
function tempStore(t) {
  const dir = makeTempDir(t, "routine-tool-");
  // The tools are off by default (lib/routines.test.mjs); these tests start from switched on.
  writeFileSync(join(dir, "routines.json"), JSON.stringify({ version: 1, toolsEnabled: true, routines: [] }));
  return { dir, store: new RoutineStore({ path: join(dir, "routines.json") }) };
}

test("plain host tools: declared, never callable from scripts, no tool_search and no prompt hooks", (t) => {
  const { store } = tempStore(t);
  const pi = fakePi();
  createRoutineToolExtension(() => store).factory(pi);
  assert.deepEqual(pi.tools.map((tool) => [tool.name, tool.exposure]), [
    [ROUTINE_TOOL_NAME, "model-only"], ["ask_user", "model-only"], [ROUTINES_TOOL_NAME, "model-only"],
  ]);
  assert.deepEqual(Object.keys(pi.handlers), []);
  assert.deepEqual(pi.active, ["read"]);
});

test("the global switch is the default; a project overrides it either way", async (t) => {
  const { dir, store } = tempStore(t);
  const project = join(dir, "project");
  const tools = (root) => { const pi = fakePi(); createRoutineToolExtension(() => store, root).factory(pi); return pi.tools.length; };
  assert.equal(tools(project), 3);
  assert.deepEqual(store.projectState(project), { root: project, enabled: true, overridden: false });

  const loaded = fakePi();
  createRoutineToolExtension(() => store, project).factory(loaded);
  await store.setProjectEnabled(project, false);
  assert.equal(tools(project), 0);
  assert.equal(tools(join(dir, "other")), 3);
  assert.deepEqual(store.projectState(project), { root: project, enabled: false, overridden: true });
  // A chat started before the switch keeps its tools until reloaded; they refuse.
  const list = loaded.tools.find((tool) => tool.name === ROUTINES_TOOL_NAME);
  assert.match((await list.execute("l1", {}, undefined, undefined, { cwd: dir, sessionManager: { getSessionId: () => "c" } })).content[0].text, /turned off/);

  await store.setProjectEnabled(project, true);
  assert.equal(store.list().length, 0);
  assert.equal(tools(project), 3);

  await store.setToolsEnabled(false);
  assert.equal(tools(join(dir, "other")), 0);
  assert.deepEqual(store.projectState(project), { root: project, enabled: false, overridden: false });
  await store.setProjectEnabled(project, true);
  assert.equal(tools(project), 3);
  assert.equal(tools(join(dir, "other")), 0);
  assert.deepEqual(store.projectState(project), { root: project, enabled: true, overridden: true });
});

test("nothing is saved unless the user confirms", async (t) => {
  const { dir, store } = tempStore(t);
  const pi = fakePi();
  createRoutineToolExtension(() => store).factory(pi);
  const tool = pi.tools.find((item) => item.name === ROUTINE_TOOL_NAME);
  let answer = false;
  const ctx = {
    cwd: dir,
    model: { provider: "claude", id: "opus" },
    sessionManager: { getSessionId: () => "chat-1", getEntries: () => [] },
    ui: { confirm: async () => answer },
  };
  const params = { name: "Digest", instructions: "Summarize", run_in: "new_chat", cron: "0 9 * * *" };
  const declined = await tool.execute("call-1", params, undefined, undefined, ctx);
  assert.equal(declined.details.created, false);
  assert.deepEqual(store.list(), []);

  answer = true;
  const created = await tool.execute("call-2", params, undefined, undefined, ctx);
  assert.equal(created.details.created, true);
  assert.deepEqual(store.list().map((routine) => [routine.name, routine.target.kind, routine.target.model]), [["Digest", "new_session", { provider: "claude", modelId: "opus" }]]);
  assert.match(created.content[0].text, /^Created routine "Digest"\. Next run: /);
  assert.match(declined.content[0].text, /Server time now:/);
});

test("switched off in Settings: no tool, and an already loaded tool refuses", async (t) => {
  const { dir, store } = tempStore(t);
  const loaded = fakePi();
  createRoutineToolExtension(() => store).factory(loaded);
  await store.setToolsEnabled(false);

  const pi = fakePi();
  createRoutineToolExtension(() => store).factory(pi);
  assert.equal(pi.tools.some((item) => item.name === ROUTINE_TOOL_NAME), false);

  const tool = loaded.tools.find((item) => item.name === ROUTINE_TOOL_NAME);
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => "chat-1", getEntries: () => [] }, ui: { confirm: async () => true } };
  const result = await tool.execute("call-1", { name: "Digest", instructions: "Summarize", run_in: "new_chat", cron: "0 9 * * *" }, undefined, undefined, ctx);
  assert.equal(result.details.created, false);
  assert.match(result.content[0].text, /turned off/);
  const ask = loaded.tools.find((item) => item.name === "ask_user");
  const asked = await ask.execute("q1", { question: "Which?", options: ["A", "B"] });
  assert.equal(asked.isError, true);
  assert.equal(asked.terminate, undefined);
  assert.deepEqual(store.list(), []);
});

test("switched off while the approval card waits: not created", async (t) => {
  const { dir, store } = tempStore(t);
  const pi = fakePi();
  createRoutineToolExtension(() => store).factory(pi);
  const tool = pi.tools.find((item) => item.name === ROUTINE_TOOL_NAME);
  const ctx = {
    cwd: dir,
    sessionManager: { getSessionId: () => "chat-1", getEntries: () => [] },
    ui: { confirm: async () => { await store.setToolsEnabled(false); return true; } },
  };
  const result = await tool.execute("call-1", { name: "Digest", instructions: "Summarize", run_in: "new_chat", cron: "0 9 * * *" }, undefined, undefined, ctx);
  assert.equal(result.details.created, false);
  assert.deepEqual(store.list(), []);
});

test("routines with fields: changes name, instructions, schedule or on/off at once; never where it runs", async (t) => {
  const { dir, store } = tempStore(t);
  const pi = fakePi();
  pi.setActiveTools(["read", "bash"]);
  createRoutineToolExtension(() => store).factory(pi);
  const update = pi.tools.find((item) => item.name === ROUTINES_TOOL_NAME);
  const list = update;
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => "chat-1", getEntries: () => [] } };
  const routine = await store.create(routineInputFromToolParams({ name: "Scan", instructions: "Scan Asia", run_in: "this_chat", cron: "0 * * * *" }, { ...chat, cwd: dir }));

  const changed = await update.execute("u1", { id: routine.id, instructions: "Scan Europe", cron: "0 9 * * *", target: { kind: "new_session" } }, undefined, undefined, ctx);
  assert.deepEqual(changed.details, { updated: true, routineId: routine.id, name: "Scan" });
  assert.match(changed.content[0].text, /instructions replaced; schedule: Every hour at :00 → Every day at 09:00 AM/);
  const [saved] = store.list();
  assert.equal(saved.prompt, "Scan Europe");
  assert.deepEqual(saved.target, routine.target);

  const paused = await update.execute("u2", { id: routine.id, enabled: false }, undefined, undefined, ctx);
  assert.match(paused.content[0].text, /paused\. Next run: none \(paused\)/);
  const same = await update.execute("u3", { id: routine.id, enabled: false }, undefined, undefined, ctx);
  assert.equal(same.details.updated, false);

  // Blank optional fields (some models send every field) mean unchanged.
  const blanks = await update.execute("u3b", { id: routine.id, name: "", instructions: "", cron: "0 8-23 * * *", at: "", enabled: false }, undefined, undefined, ctx);
  assert.match(blanks.content[0].text, /^Updated routine "Scan": schedule: /);
  assert.equal(store.list()[0].prompt, "Scan Europe");

  const invalid = await update.execute("u4", { id: routine.id, cron: "* * * * *" }, undefined, undefined, ctx);
  assert.match(invalid.content[0].text, /^Not updated: .*5 minutes/);
  assert.match((await update.execute("u5", { id: "nope", name: "x" }, undefined, undefined, ctx)).content[0].text, /no routine nope/);
  assert.match((await update.execute("u5b", { name: "x" }, undefined, undefined, ctx)).content[0].text, /^Not updated: give the id/);

  // Another project's routines are neither listed nor changed.
  const other = tempStore(t).dir;
  const elsewhere = { ...ctx, cwd: other };
  assert.match((await update.execute("u6", { id: routine.id, name: "x" }, undefined, undefined, elsewhere)).content[0].text, /no routine/);
  assert.match((await list.execute("l0", {}, undefined, undefined, elsewhere)).content[0].text, /^No routines in this project/);

  // Memory is stored apart: setting it alone leaves the definition (and updatedAt) as is.
  const { updatedAt } = store.list()[0];
  const remembered = await update.execute("m1", { id: routine.id, memory: "- skip raffles\r\n" }, undefined, undefined, ctx);
  assert.match(remembered.content[0].text, /^Updated routine "Scan": memory replaced\./);
  assert.deepEqual([store.list()[0].memory, store.list()[0].updatedAt], ["- skip raffles", updatedAt]);
  assert.equal((await update.execute("m2", { id: routine.id, memory: "- skip raffles" }, undefined, undefined, ctx)).details.updated, false);
  const tooLong = await update.execute("m3", { id: routine.id, name: "Renamed", memory: Array(31).fill("- x").join("\n") }, undefined, undefined, ctx);
  assert.match(tooLong.content[0].text, /^Not updated: memory has 31 lines/);
  assert.equal(store.list()[0].name, "Scan");
  // A definition save keeps the memory.
  await update.execute("m4", { id: routine.id, name: "Scan EU" }, undefined, undefined, ctx);
  assert.equal(store.list()[0].memory, "- skip raffles");

  // The read-only preset cannot rewrite unattended work without approval.
  pi.setActiveTools(["read"]);
  assert.match((await update.execute("u7", { id: routine.id, name: "x" }, undefined, undefined, ctx)).content[0].text, /read-only/);
  assert.match((await update.execute("u8", { id: routine.id, memory: "- y" }, undefined, undefined, ctx)).content[0].text, /read-only/);
});

test("routines without fields lists: one line each; with id the instructions and recent runs", async (t) => {
  const { dir, store } = tempStore(t);
  const pi = fakePi();
  createRoutineToolExtension(() => store).factory(pi);
  const list = pi.tools.find((item) => item.name === ROUTINES_TOOL_NAME);
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => "chat-1", getEntries: () => [] } };
  const routine = await store.create(routineInputFromToolParams({ name: "Scan", instructions: "Scan Europe", run_in: "this_chat", cron: "0 * * * *" }, { ...chat, cwd: dir }));
  const { run } = await store.claimManualRun(routine.id);
  await store.updateRun(routine.id, run.runId, { status: "failed", error: "boom", finishedAt: new Date().toISOString() });

  const short = (await list.execute("l1", {}, undefined, undefined, ctx)).content[0].text;
  assert.match(short, new RegExp(`^- ${routine.id} "Scan" · on · Every hour at :00 · next .* · runs in this chat · last run: manual run, started .*, failed: boom`));
  assert.doesNotMatch(short, /Scan Europe/);
  // Blank fields some models send do not turn a listing into an update.
  const full = (await list.execute("l2", { id: routine.id, name: "", at: "" }, undefined, undefined, ctx)).content[0].text;
  assert.match(full, /Instructions:\nScan Europe\nMemory:\n\(empty\)\nRecent runs, newest first:\n- manual run/);
});

// Routine runner
const runnerJiti = createJiti(import.meta.url);
const rpc = runnerJiti("./rpc-manager.ts");
const notifications = runnerJiti("./routine-notify.ts");
const { executeRoutineRun, runPromptToCompletion, waitUntilIdle, routineRunBranch } = await runnerJiti.import("./routine-runner.ts");
// Mocked once for the file: a second t.mock.method on this (accessor) export does not take.
let startSession;
let onRoutineNotify = () => {};
const start = mock.method(rpc, "startRpcSession", async (...args) => startSession(...args));
mock.method(notifications, "notifyRoutine", (notice) => onRoutineNotify(notice));

/** Fake wrapper: `script(fake)` runs after the prompt is accepted and drives events. */
function fakeSession(script) {
  const listeners = new Set();
  const fake = {
    running: false,
    sent: [],
    inner: { messages: [] },
    emit: (event) => { for (const listener of listeners) listener(event); },
    isRunning: () => fake.running,
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async send(command) {
      fake.sent.push(command.type);
      if (command.type === "prompt") { fake.running = true; queueMicrotask(() => script(fake)); }
      if (command.type === "abort") { fake.running = false; fake.emit({ type: "prompt_done", aborted: true }); }
      return null;
    },
  };
  return fake;
}

const reply = (text, extra = {}) => ({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", ...extra } });

test("waits past an intermediate terminal event until the session is idle", async () => {
  const session = fakeSession((fake) => {
    fake.emit({ type: "prompt_done", aborted: false }); // still running: queued follow-up
    setTimeout(() => {
      fake.running = false;
      fake.emit(reply("done"));
      fake.emit({ type: "agent_settled", aborted: false });
    }, 5);
  });
  assert.deepEqual(await runPromptToCompletion(session, "go", 1000), { status: "succeeded" });
});

test("reports model errors, prompt errors and aborts", async () => {
  const modelError = fakeSession((fake) => {
    fake.running = false;
    fake.emit(reply("", { stopReason: "error", errorMessage: "502" }));
    fake.emit({ type: "prompt_done", aborted: false });
  });
  assert.deepEqual(await runPromptToCompletion(modelError, "go", 1000), { status: "failed", error: "502" });

  const promptError = fakeSession((fake) => {
    fake.running = false;
    fake.emit({ type: "prompt_error", errorMessage: "boom" });
    fake.emit({ type: "prompt_done", aborted: false });
  });
  assert.deepEqual(await runPromptToCompletion(promptError, "go", 1000), { status: "failed", error: "boom" });

  const aborted = fakeSession((fake) => { fake.running = false; fake.emit({ type: "prompt_done", aborted: true }); });
  assert.deepEqual(await runPromptToCompletion(aborted, "go", 1000), { status: "aborted" });
});

test("aborts the session at the deadline", async () => {
  const session = fakeSession(() => {});
  const outcome = await runPromptToCompletion(session, "go", 20);
  assert.equal(outcome.status, "timed_out");
  assert.deepEqual(session.sent, ["prompt", "abort"]);
});

test("the deadline covers a prompt stuck in admission and an abort that never returns", async () => {
  const sent = [];
  const session = {
    inner: { messages: [] },
    isRunning: () => true,
    onEvent: () => () => {},
    // An extension command waiting on a dialog: neither the prompt nor the abort resolves.
    send(command) { sent.push(command.type); return new Promise(() => {}); },
  };
  const started = Date.now();
  const outcome = await runPromptToCompletion(session, "/ask", 20, { abortGraceMs: 20 });
  assert.equal(outcome.status, "timed_out");
  assert.deepEqual(sent, ["prompt", "abort"]);
  assert.ok(Date.now() - started < 1000);
});

test("progress is this prompt's last routine-progress block; an earlier run's reply never counts", async () => {
  const session = fakeSession((fake) => {
    fake.emit(reply("Scanning\n```routine-progress\ncovered to 09:00\n```"));
    fake.emit(reply("Report.\n\n```routine-progress\ncovered to 10:00;\n  night gap still open\n```\n"));
    fake.emit(reply("No block in the last one."));
    fake.running = false;
    fake.emit({ type: "prompt_done", aborted: false });
  });
  // Settles from `before` (a compaction) and a stale error from an earlier run are not this prompt.
  const before = async () => {
    session.emit(reply("", { stopReason: "error", errorMessage: "old" }));
    session.emit({ type: "agent_settled", aborted: false });
  };
  assert.deepEqual(await runPromptToCompletion(session, "go", 1000, { before }), { status: "succeeded", progress: "covered to 10:00; night gap still open" });

  const silent = fakeSession((fake) => { fake.running = false; fake.emit({ type: "prompt_done", aborted: false }); });
  assert.deepEqual(await runPromptToCompletion(silent, "/cmd", 1000), { status: "succeeded" });
});

test("the deadline covers a before step that never finishes", async () => {
  const session = fakeSession(() => {});
  const outcome = await runPromptToCompletion(session, "go", 20, { abortGraceMs: 20, before: () => new Promise(() => {}) });
  assert.equal(outcome.status, "timed_out");
  assert.deepEqual(session.sent, ["abort"]);
});

test("a compaction cancelled by the timeout or by Stop never leads to a prompt", async () => {
  // The timeout's abort cancels the compaction; the before step then must not go on.
  const late = fakeSession(() => {});
  let cancel;
  const send = late.send.bind(late);
  late.send = (command) => { if (command.type === "abort") cancel(); return send(command); };
  const steps = [];
  const outcome = await runPromptToCompletion(late, "go", 20, {
    abortGraceMs: 20,
    before: async (stopped) => {
      await new Promise((resolve) => { cancel = resolve; });
      if (!stopped()) steps.push("memory");
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(outcome.status, "timed_out");
  assert.deepEqual([late.sent, steps], [["abort"], []]);

  // Stop pressed during the compaction: the run ends as aborted.
  const stoppedByUser = fakeSession(() => {});
  const aborted = await runPromptToCompletion(stoppedByUser, "go", 1000, {
    before: async () => { stoppedByUser.emit({ type: "compaction_end", aborted: true }); },
  });
  assert.deepEqual([aborted, stoppedByUser.sent], [{ status: "aborted" }, []]);
});

test("startup naming preserves both session names without blocking the prompt deadline", { timeout: 2000 }, async (t) => {
  let session;
  startSession = async () => ({ session, realSessionId: "run-chat" });
  onRoutineNotify = () => {};
  for (const kind of ["new_session", "same_session"]) {
    session = fakeSession(() => {});
    session.inner.setSessionName = t.mock.fn((name) => { session.name = name; });
    session.markRoutineRun = t.mock.fn(() => session.sent.push("mark"));
    session.endRoutineRun = t.mock.fn();
    session.inner.getContextUsage = () => ({ tokens: 10 });
    session.inner.getActiveToolNames = () => ["read", "bash", "routines"];
    session.inner.sendCustomMessage = t.mock.fn(async () => { session.sent.push("memory"); });
    const send = session.send.bind(session);
    session.send = (command) => {
      // Startup is parked on a dialog: naming via send() and prompting would both wait.
      if (command.type === "abort") return send(command);
      session.sent.push(command.type);
      return new Promise(() => {});
    };
    const store = { updateRun: t.mock.fn(async () => {}), bindSession: t.mock.fn(async () => {}), list: () => [] };
    const at = new Date(2026, 10, 2, 9, 5).toISOString();
    const routine = {
      id: "routine", name: "Daily check", prompt: "go", timeoutMinutes: 20 / 60_000,
      target: { kind, cwd: process.cwd() }, runs: [],
    };
    const run = { runId: "run", startedAt: at, scheduledFor: at };

    await executeRoutineRun(store, routine, run);

    assert.equal(session.name, kind === "same_session" ? "Daily check" : "Daily check · 2026-11-02 09:05");
    assert.equal(session.inner.setSessionName.mock.callCount(), 1);
    // Memory, then the marker, then the prompt (nothing between marker and prompt).
    assert.deepEqual(session.sent, ["memory", "mark", "prompt", "abort"]);
    const [memory, options] = session.inner.sendCustomMessage.mock.calls[0].arguments;
    assert.equal(memory.display, false);
    assert.match(memory.content, /routines tool \(id routine, memory\)/);
    assert.deepEqual(options, { triggerTurn: false });
    assert.equal(start.mock.calls.at(-1).arguments[3].persistStartupPreferences, false);
    assert.deepEqual(store.updateRun.mock.calls[0].arguments, ["routine", "run", { sessionId: "run-chat" }]);
    assert.equal(store.updateRun.mock.calls.at(-1).arguments[2].status, "timed_out");
    assert.deepEqual(store.bindSession.mock.calls.map((call) => call.arguments), kind === "same_session" ? [["routine", "run-chat"]] : []);
    assert.equal(session.endRoutineRun.mock.callCount(), 1);
  }
});

test("a continued chat past the threshold is compacted before the memory and marker", { timeout: 2000 }, async (t) => {
  const notified = [];
  onRoutineNotify = (notice) => { notified.push(notice); };
  const session = fakeSession((fake) => { fake.running = false; fake.emit({ type: "prompt_done", aborted: false }); });
  startSession = async () => ({ session, realSessionId: "chat" });
  Object.assign(session, { markRoutineRun: () => session.sent.push("mark"), endRoutineRun: () => {} });
  Object.assign(session.inner, {
    setSessionName: () => {},
    getContextUsage: () => ({ tokens: 200_000 }),
    // Read-only tools: the run is told the memory is the user's to edit.
    getActiveToolNames: () => ["read", "routines"],
    sendCustomMessage: async (message) => { session.sent.push("memory"); session.memory = message.content; },
  });
  const store = { updateRun: t.mock.fn(async () => {}), bindSession: async () => {}, list: () => [] };
  const at = new Date().toISOString();
  const routine = { id: "r", name: "Watch", prompt: "go", timeoutMinutes: 1, target: { kind: "same_session", cwd: process.cwd() }, runs: [] };
  await executeRoutineRun(store, routine, { runId: "run", startedAt: at, scheduledFor: at });
  assert.deepEqual(session.sent, ["compact", "memory", "mark", "prompt"]);
  assert.equal(notified.length, 1);
  assert.equal(notified[0].kind, "succeeded");
  assert.equal(notified[0].routine.target.kind, "same_session");
  assert.equal(notified[0].run.sessionId, "chat");
  assert.match(session.memory, /edits the memory on the Routines page/);
  assert.equal(store.updateRun.mock.calls.at(-1).arguments[2].status, "succeeded");
});

test("a prompt rejected at admission fails the run", async () => {
  const session = fakeSession(() => {});
  session.send = async () => { throw new Error("Cannot send a prompt"); };
  await assert.rejects(runPromptToCompletion(session, "go", 1000), /Cannot send/);
});

test("a busy chat is waited for until idle, or given up at the deadline", async () => {
  let checks = 0;
  assert.equal(await waitUntilIdle(() => ++checks < 3, Date.now() + 1000, 5), true);
  assert.equal(checks, 3);
  assert.equal(await waitUntilIdle(() => true, Date.now() + 20, 5), false);
  assert.equal(await waitUntilIdle(() => false, Date.now() - 1, 5), true);
});

test("an isolated run's branch names the routine and when the run was due", () => {
  const due = new Date(2026, 10, 2, 9, 5).toISOString();
  assert.equal(routineRunBranch({ id: "2fd662d1-aaaa" }, { scheduledFor: due, startedAt: due }), "routine/2fd662d1-20261102-0905");
});
