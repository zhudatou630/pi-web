import assert from "node:assert/strict";
import test from "node:test";
import { jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";

const { agentToolOptions, EMPTY_PROFILE } = await jitiJsx.import("@/components/AgentEditor.tsx");

test("PowerShell remains available for an existing profile without entering new-profile defaults", () => {
  const defaults = agentToolOptions([]);
  assert.ok(!defaults.includes("powershell") && !EMPTY_PROFILE.tools.includes("powershell"));
  assert.deepEqual(agentToolOptions(["powershell"]), [...defaults, "powershell"]);
  assert.deepEqual(agentToolOptions([], ["powershell"]), [...defaults, "powershell"]);
});
