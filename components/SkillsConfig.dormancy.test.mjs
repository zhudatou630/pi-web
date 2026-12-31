import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { orderSkillsByDormancy, skillErrorFor } = await jiti.import("./SkillsConfig.tsx");

test("skill failures match the file or scoped package, except for check-all", () => {
  const toggle = { key: "/one/SKILL.md", message: "read-only" };
  const update = { key: "global\0repo@one", message: "failed" };
  assert.equal(skillErrorFor(toggle, toggle.key), "read-only");
  assert.equal(skillErrorFor(toggle, "/two/SKILL.md"), null);
  assert.equal(skillErrorFor(update, update.key), "failed");
  assert.equal(skillErrorFor(update, "project\0repo@one"), null);
  assert.equal(skillErrorFor(update, null), null);
  assert.equal(skillErrorFor({ key: null, message: "offline" }, update.key), "offline");
});

test("lists active skills before dormant skills while preserving their order", () => {
  const skills = [
    { name: "dormant-a", disableModelInvocation: true },
    { name: "active-a", disableModelInvocation: false },
    { name: "dormant-b", disableModelInvocation: true },
    { name: "active-b", disableModelInvocation: false },
  ];

  assert.deepEqual(
    orderSkillsByDormancy(skills).map((skill) => skill.name),
    ["active-a", "active-b", "dormant-a", "dormant-b"],
  );
});
