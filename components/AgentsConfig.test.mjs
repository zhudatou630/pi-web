import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The editor state machine and the detail form are shared with the Project page.
const editorSource = await readFile(new URL("./AgentEditor.tsx", import.meta.url), "utf8");

test("PowerShell profiles expose the same removable tool toggle without changing new-profile defaults", () => {
  const defaults = JSON.parse(editorSource.match(/const TOOL_OPTIONS = (\[[^;]+\]);/)[1]);
  const expression = editorSource.match(/const toolOptions = ([\s\S]*?);\n/)[1];
  const options = new Function("draft", "shown", "TOOL_OPTIONS", `return ${expression};`);
  assert.deepEqual(options({ tools: ["read", "powershell"] }, null, defaults), [...defaults, "powershell"]);
  assert.deepEqual(options({ tools: ["read"] }, { tools: ["read", "powershell"] }, defaults), [...defaults, "powershell"], "unchecking must leave the existing profile's toggle available");
  assert.deepEqual(options({ tools: defaults }, null, defaults), defaults);
  const emptyProfileTools = JSON.parse(editorSource.match(/const EMPTY_PROFILE:[\s\S]*?tools: (\[[^\n]+\])/)[1]);
  assert.ok(!emptyProfileTools.includes("powershell"));
  assert.match(editorSource, /toolOptions\.map\(\(tool\) => \(\s*<Toggle key=\{tool\} label=\{tool\}[\s\S]*?draft\.tools\.filter\(\(item\) => item !== tool\)/);
});
