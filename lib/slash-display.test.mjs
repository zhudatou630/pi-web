import assert from "node:assert/strict";
import test from "node:test";

const {
  buildSkillPrompt,
  joinSkillDraft,
  parseSkillExpansion,
  skillExpansionBody,
  skillExpansionToCommand,
  splitSkillPrefix,
} = await import("./slash-display.ts");

test("expanded display keeps the inner body, not the envelope or arguments", () => {
  for (const args of [undefined, "src\nmore"]) {
    const body = "Example:\n</skill>\nContinue.";
    assert.equal(skillExpansionBody(skillExpansion({ body, args })), `References are relative to /path/to/review.\n\n${body}`);
  }
  assert.equal(skillExpansionBody("ordinary user text"), null);
  assert.equal(skillExpansionBody('<skill name="review" location="/a">\nincomplete'), null);
});

function skillExpansion({
  name = "review",
  location = "/path/to/review/SKILL.md",
  baseDir = "/path/to/review",
  body = "Review the supplied files.",
  args,
} = {}) {
  return `<skill name="${name}" location="${location}">\nReferences are relative to ${baseDir}.\n\n${body}\n</skill>${args === undefined ? "" : `\n\n${args}`}`;
}

test("restores a complete SDK skill expansion with arguments", () => {
  assert.equal( skillExpansionToCommand(skillExpansion({ args: "src/main.ts" })), "/skill:review src/main.ts");
});

test("restores a complete SDK skill expansion without arguments", () => {
  assert.equal(skillExpansionToCommand(skillExpansion()), "/skill:review");
});

test("restores multiline arguments", () => {
  assert.equal(
    skillExpansionToCommand(skillExpansion({ args: "first line\nsecond line" })),
    "/skill:review first line\nsecond line",
  );
});

test("uses the final closing tag when the skill body contains an example", () => {
  assert.equal(
    skillExpansionToCommand(skillExpansion({ body: "Example:\n</skill>\nContinue.", args: "src" })),
    "/skill:review src",
  );
});

test("does not collapse incomplete or lookalike user text", () => {
  assert.equal(
    skillExpansionToCommand('<skill name="review" location="/path/to/review/SKILL.md">\nordinary user text'),
    null,
  );
  assert.equal(
    skillExpansionToCommand('<skill name="review" location="/path/to/review/SKILL.md">\nReferences are elsewhere.\n\nbody\n</skill>'),
    null,
  );
  assert.equal(skillExpansionToCommand("ordinary user text"), null);
});

test("collapse keeps session auto-naming free of skill XML", () => {
  const firstMessage = skillExpansion({ name: "agent-md", args: "写计划" });
  const collapsed = skillExpansionToCommand(firstMessage) ?? firstMessage;
  assert.equal(collapsed, "/skill:agent-md 写计划");
  // The sidebar slices the display form to 50 chars for the fallback title.
  assert.ok(collapsed.length <= 50);
  assert.ok(!collapsed.includes("<skill"));
});

test("plain first messages pass through unchanged for naming", () => {
  assert.equal(skillExpansionToCommand("hello world") ?? "hello world", "hello world");
  assert.equal(skillExpansionToCommand("") ?? "", "");
});

test("parses and restores multiple expanded skill blocks, even with literal closing tags in bodies", () => {
  const first = skillExpansion({
    name: "tushare",
    location: "/skills/tushare/SKILL.md",
    baseDir: "/skills/tushare",
    body: "Fetch data.\nExample:\n</skill>\nKeep reading.",
  });
  const second = skillExpansion({
    name: "officecli",
    location: "/skills/officecli/SKILL.md",
    baseDir: "/skills/officecli",
    body: "Build Excel.\nExample:\n</skill>\nDone.",
    args: "拉取沪深300并导出表格",
  });
  const combined = `${first}\n\n${second}`;

  const parsed = parseSkillExpansion(combined);
  assert.ok(parsed);
  assert.deepEqual(parsed.skills.map((s) => s.name), ["tushare", "officecli"]);
  assert.equal(parsed.args, "拉取沪深300并导出表格");
  assert.match(parsed.skills[0].body, /Fetch data\./);
  assert.match(parsed.skills[1].body, /Build Excel\./);
  assert.equal(skillExpansionToCommand(combined), "/skill:tushare /skill:officecli 拉取沪深300并导出表格");
  assert.match(skillExpansionBody(combined) ?? "", /\/skill:tushare[\s\S]*\/skill:officecli/);
});

test("restores multiple expanded skill blocks without trailing arguments", () => {
  const combined = `${skillExpansion({ name: "alpha" })}\n\n${skillExpansion({ name: "beta" })}`;
  assert.equal(skillExpansionToCommand(combined), "/skill:alpha /skill:beta");
  assert.equal(parseSkillExpansion(combined)?.args, "");
});

test("preserves user arguments and quotes that contain a literal </skill> tag", () => {
  const questionWithTag = "Please explain this closing tag:\n</skill>";
  const single = skillExpansion({ name: "review", args: questionWithTag });
  assert.equal(parseSkillExpansion(single)?.args, questionWithTag);
  assert.equal(skillExpansionToCommand(single), `/skill:review ${questionWithTag}`);
  assert.equal( skillExpansionBody(single), "References are relative to /path/to/review.\n\nReview the supplied files.");

  const quotedWithTag = "<quote>\nLine 1\n</skill>\nLine 2\n</quote>\n\nWhy did this fail?";
  const multi = `${skillExpansion({ name: "tushare" })}\n\n${skillExpansion({ name: "officecli", args: quotedWithTag })}`;
  const parsed = parseSkillExpansion(multi);
  assert.ok(parsed);
  assert.deepEqual(parsed.skills.map((s) => s.name), ["tushare", "officecli"]);
  assert.equal(parsed.args, quotedWithTag);
  assert.equal(skillExpansionToCommand(multi), `/skill:tushare /skill:officecli ${quotedWithTag}`);
});

test("splitSkillPrefix and draft helpers round-trip chips without swallowing partial typing", () => {
  assert.deepEqual(splitSkillPrefix("/skill:rev"), { skills: [], rest: "/skill:rev" });
  assert.deepEqual(splitSkillPrefix("/skill:rev", { allowBareFinal: true }), { skills: ["rev"], rest: "" });

  const emptyDraft = joinSkillDraft(["tushare", "officecli"], "");
  assert.equal(emptyDraft, "/skill:tushare /skill:officecli ");
  assert.deepEqual(splitSkillPrefix(emptyDraft), { skills: ["tushare", "officecli"], rest: "" });

  const filledDraft = joinSkillDraft(["tushare", "officecli"], "做个表");
  assert.deepEqual(splitSkillPrefix(filledDraft), { skills: ["tushare", "officecli"], rest: "做个表" });

  assert.deepEqual(
    splitSkillPrefix("/skill:a /skill:b /skill:a hello", { allowBareFinal: true }),
    { skills: ["a", "b"], rest: "hello" },
  );
  assert.equal(buildSkillPrompt(["tushare", "officecli"], "  拉数据  "), "/skill:tushare /skill:officecli 拉数据");
  assert.equal(buildSkillPrompt(["tushare", "officecli"], "   "), "/skill:tushare /skill:officecli");
});
