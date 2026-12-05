import assert from "node:assert/strict";
import test from "node:test";
import { makeJiti, withAgentDir, withEnv } from "../lib/__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);
const withManifestSettings = (run) => withAgentDir(() => withEnv({ PI_WEB_APP_NAME: undefined }, run));

test("manifest reads the app name at runtime without changing other metadata", async () => {
  const { default: manifest, dynamic } = await jiti.import("./manifest.ts");
  await withManifestSettings(() => {
    assert.equal(dynamic, "force-dynamic");
    delete process.env.PI_WEB_APP_NAME;
    const defaults = manifest();
    assert.equal(defaults.name, "Pi Web");
    assert.equal(defaults.short_name, "Pi Web");

    // Reuse the same imported function: the environment must not be captured at load time.
    for (const [value, expected] of [
      ["", "Pi Web"],
      [" \t\n ", "Pi Web"],
      ["Work Pi", "Work Pi"],
      ["  工作 Pi 🚀 \n", "工作 Pi 🚀"],
    ]) {
      process.env.PI_WEB_APP_NAME = value;
      assert.deepEqual(manifest(), { ...defaults, name: expected, short_name: expected });
    }
  });
});

test("manifest follows the saved app identity over PI_WEB_APP_NAME", async () => {
  const { default: manifest } = await jiti.import("./manifest.ts");
  const { writeAppIdentity } = await jiti.import("../lib/app-identity.ts");
  await withManifestSettings(() => {
    process.env.PI_WEB_APP_NAME = "From env";
    assert.match(manifest().icons[0].src, /^\/icons\/icon-192\.png/);

    writeAppIdentity({ name: "", color: "default" });
    assert.equal(manifest().name, "From env");

    writeAppIdentity({ name: "Home", color: "blue" });
    const custom = manifest();
    assert.equal(custom.name, "Home");
    assert.deepEqual(custom.icons.map((icon) => icon.src.replace(/\?v=\w+$/, "")), ["/app-icons/192.png", "/app-icons/512.png"]);
  });
});
