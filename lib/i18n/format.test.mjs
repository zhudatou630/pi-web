import assert from "node:assert/strict";
import test from "node:test";

import { formatCompactRelativeTime, formatRelativeTime, interpolateMessage, translateMessage } from "./format.ts";

test("interpolates string and numeric parameters", () => {
  assert.equal(interpolateMessage("Hello, {name} ({count})", { name: "Pi", count: 2 }), "Hello, Pi (2)");
});

test("falls back to English and returns the key when both are missing", () => {
  assert.equal(translateMessage("zh-CN", "common.ok", { en: { "common.ok": "OK" }, "zh-CN": {} }), "OK");
  assert.equal(translateMessage("zh-CN", "missing.key", { en: {}, "zh-CN": {} }), "missing.key");
});

test("formats compact session ages as short units in every language", () => {
  const now = new Date("2026-01-01T00:00:00Z");
  for (const [minutes, en, cn] of [
    [0, "now", "刚刚"],
    [1, "1m", "1m"],
    [59, "59m", "59m"],
    [60, "1h", "1h"],
    [120, "2h", "2h"],
    [1440, "1d", "1d"],
    [6 * 1440, "6d", "6d"],
    [7 * 1440, "1w", "1w"],
    [43200, "4w", "4w"],
  ]) {
    const date = new Date(now.getTime() - minutes * 60_000).toISOString();
    assert.equal(formatCompactRelativeTime(date, "en", now), en);
    assert.equal(formatCompactRelativeTime(date, "zh-CN", now), cn);
  }
});

test("formats relative time using the selected locale", () => {
  const now = new Date("2026-01-01T00:00:00.000Z");
  assert.equal(formatRelativeTime(new Date("2026-01-01T00:05:00.000Z"), "en", now), "in 5 minutes");
  assert.equal(formatRelativeTime(new Date("2025-12-31T23:00:00.000Z"), "zh-CN", now), "1小时前");
});

test("half units round away from zero before choosing and displaying the unit", () => {
  const relative = (ms) => formatRelativeTime(new Date(ms), "en", new Date(0));
  for (const [ms, label] of [[1500, "2 seconds"], [59_500, "1 minute"], [59.5 * 60_000, "1 hour"], [23.5 * 3_600_000, "1 day"]]) {
    assert.equal(relative(-ms), label + " ago");
    assert.equal(relative(ms), "in " + label);
  }
  assert.equal(relative(-1), "0 seconds ago");
});

test("formats durations up to hours", async () => {
  const { formatDuration } = await import("./format.ts");
  const t = (key, params) => interpolateMessage({
    "chat.decodeSeconds": "{seconds}s",
    "chat.decodeMinutes": "{minutes}m{seconds}s",
    "chat.decodeHours": "{hours}h{minutes}m",
  }[key], params);
  assert.equal(formatDuration(59, t), "59s");
  assert.equal(formatDuration(60, t), "1m0s");
  assert.equal(formatDuration(3599, t), "59m59s");
  assert.equal(formatDuration(3312 + 3600, t), "1h55m");
});

test("relative time moves to the next unit once the rounded count reaches it (#1984)", () => {
  const now = new Date("2026-01-01T00:00:00.000Z");
  const ago = (ms) => formatRelativeTime(new Date(now.getTime() - ms), "en", now);
  assert.equal(ago(59_400), "59 seconds ago");
  assert.equal(ago(59_600), "1 minute ago");
  assert.equal(ago(59 * 60_000 + 40_000), "1 hour ago");
  assert.equal(ago(23 * 3_600_000 + 40 * 60_000), "1 day ago");
  assert.equal(ago(23 * 3_600_000 + 20 * 60_000), "23 hours ago");
  assert.equal(formatRelativeTime(new Date(now.getTime() + 59_600), "en", now), "in 1 minute");
});
