import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { describe, it } from "node:test";
import { stripFrontmatter, loadSkillsFromDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { setDisableModelInvocation } from "./skill-frontmatter.ts";
import { makeTempDir, makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);

// skill-delete
const { getRemovableSkillEntry, removeSkillEntry } = await jiti.import("./skill-delete.ts");

test("only entries directly inside auto-discovered skill roots are removable", () => {
  const agentDir = "/home/u/.pi/agent";
  const cwd = "/work/repo";
  const is = (filePath) => getRemovableSkillEntry(filePath, cwd, agentDir);
  assert.equal(is(`${agentDir}/skills/foo/SKILL.md`), `${agentDir}/skills/foo`);
  assert.equal(is(`${agentDir}/skills/bar.md`), `${agentDir}/skills/bar.md`);
  assert.equal(is(`${cwd}/.pi/skills/foo/SKILL.md`), `${cwd}/.pi/skills/foo`);
  assert.equal(is(`/work/.agents/skills/foo/SKILL.md`), `/work/.agents/skills/foo`);
  assert.equal(is(`${agentDir}/skills/group/foo/SKILL.md`), null);
  assert.equal(is(`${agentDir}/git/github.com/o/pkg/skills/foo/SKILL.md`), null);
  assert.equal(is(`/opt/shared/foo/SKILL.md`), null);
});

test("symlinked skills are unlinked without touching the shared target", () => {
  const dir = mkdtempSync(join(tmpdir(), "skill-delete-"));
  const shared = join(dir, "shared");
  mkdirSync(shared);
  writeFileSync(join(shared, "SKILL.md"), "x");
  const link = join(dir, "link");
  symlinkSync(shared, link);
  removeSkillEntry(link);
  assert.equal(existsSync(link), false);
  assert.equal(existsSync(join(shared, "SKILL.md")), true);

  removeSkillEntry(shared);
  assert.equal(existsSync(shared), false);
});

// skill-expansion
const { expandMultiSkillCommand } = await import("./skill-expansion.ts");
const {
  buildSkillPrompt,
  parseSkillExpansion,
  skillExpansionToCommand,
  splitSkillPrefix,
} = await import("./slash-display.ts");

const SKILLS = [
  { name: "tushare", filePath: "/skills/tushare/SKILL.md", baseDir: "/skills/tushare" },
  { name: "officecli", filePath: "/skills/officecli/SKILL.md", baseDir: "/skills/officecli" },
];

const FILES = {
  "/skills/tushare/SKILL.md": "---\nname: tushare\ndescription: Finance data\n---\n\nUse tushare CLI.",
  "/skills/officecli/SKILL.md": "---\nname: officecli\n---\n\nBuild workbooks.",
};

const skillExpansionReadFile = (path) => {
  if (!(path in FILES)) throw new Error(`ENOENT: ${path}`);
  return FILES[path];
};

test("leaves plain prompts and single-skill prompts to pi SDK", () => {
  assert.equal(expandMultiSkillCommand("hello world", SKILLS, skillExpansionReadFile), "hello world");
  assert.equal(
    expandMultiSkillCommand("/skill:tushare fetch CSI300", SKILLS, skillExpansionReadFile),
    "/skill:tushare fetch CSI300",
  );
});

test("expands two or more leading skills into SDK-compatible blocks that round-trip cleanly", () => {
  const expanded = expandMultiSkillCommand( "/skill:tushare /skill:officecli 生成估值表", SKILLS, skillExpansionReadFile);

  assert.match(expanded, /<skill name="tushare" location="\/skills\/tushare\/SKILL\.md">/);
  assert.match(expanded, /References are relative to \/skills\/tushare\./);
  assert.match(expanded, /Use tushare CLI\./);
  assert.doesNotMatch(expanded, /description: Finance data/);
  assert.match(expanded, /<skill name="officecli" location="\/skills\/officecli\/SKILL\.md">/);
  assert.match(expanded, /Build workbooks\./);

  const parsed = parseSkillExpansion(expanded);
  assert.ok(parsed);
  assert.deepEqual(parsed.skills.map((s) => s.name), ["tushare", "officecli"]);
  assert.equal(parsed.args, "生成估值表");
  assert.equal(skillExpansionToCommand(expanded), "/skill:tushare /skill:officecli 生成估值表");
});

test("handles bare multi-skill prompts without trailing args and deduplicates repeats", () => {
  const expanded = expandMultiSkillCommand("/skill:tushare /skill:officecli /skill:tushare", SKILLS, skillExpansionReadFile);
  const parsed = parseSkillExpansion(expanded);
  assert.ok(parsed);
  assert.deepEqual(parsed.skills.map((s) => s.name), ["tushare", "officecli"]);
  assert.equal(parsed.args, "");
});

test("leaves text unchanged when fewer than two leading tokens are known skills, and throws if a matched skill file fails to read", () => {
  assert.equal(
    expandMultiSkillCommand("/skill:tushare /skill:missing task", SKILLS, skillExpansionReadFile),
    "/skill:tushare /skill:missing task",
  );
  const brokenSkills = [...SKILLS, { name: "broken", filePath: "/skills/broken/SKILL.md", baseDir: "/skills/broken" }];
  assert.throws(
    () => expandMultiSkillCommand("/skill:tushare /skill:broken task", brokenSkills, skillExpansionReadFile),
    /Failed to load skill "broken"/,
  );
});

test("strips UTF-8 BOM and CRLF frontmatter identically to pi SDK", () => {
  const bomCrlf = "\uFEFF---\r\nname: officecli\r\ndescription: Excel helper\r\n---\r\n\r\nLine 1.\r\nLine 2.";
  const customReadFile = (path) => (path === "/skills/officecli/SKILL.md" ? bomCrlf : skillExpansionReadFile(path));
  const expanded = expandMultiSkillCommand( "/skill:tushare /skill:officecli 生成图表", SKILLS, customReadFile);
  const parsed = parseSkillExpansion(expanded);
  assert.ok(parsed);
  assert.equal(
    parsed.skills[1].body,
    `References are relative to /skills/officecli.\n\n${stripFrontmatter(bomCrlf).trim()}`,
  );
  assert.doesNotMatch(parsed.skills[1].body, /\uFEFF|\r|description: Excel helper/);
});

test("round-trips expand -> restore -> edit chips -> rebuild -> single-skill resend", () => {
  const expanded = expandMultiSkillCommand( "/skill:tushare /skill:officecli 拉取沪深300", SKILLS, skillExpansionReadFile);
  const restored = skillExpansionToCommand(expanded);
  assert.equal(restored, "/skill:tushare /skill:officecli 拉取沪深300");

  const { skills, rest } = splitSkillPrefix(restored, { allowBareFinal: true });
  assert.deepEqual(skills, ["tushare", "officecli"]);
  assert.equal(rest, "拉取沪深300");

  // Remove the second chip and rebuild for resend: single skill is left for pi SDK.
  const resent = buildSkillPrompt(skills.slice(0, 1), rest);
  assert.equal(resent, "/skill:tushare 拉取沪深300");
  assert.equal(expandMultiSkillCommand(resent, SKILLS, skillExpansionReadFile), "/skill:tushare 拉取沪深300");
});

// skill-frontmatter
describe("setDisableModelInvocation", () => {
  const withFrontmatter = "---\nname: my-skill\ndescription: Does things\n---\n\nBody text.\n";

  it("only edits root keys and preserves nested keys and block text", () => {
    for (const indent of ["", "  "]) {
      const head = `${indent}# Keep this comment\n${indent}metadata:\n${indent}  disable-model-invocation: false\n${indent}description: |\n${indent}  disable-model-invocation: false\n`;
      const rootKey = `${indent}'disable-model-invocation': false\n`;
      const original = `---\n${head}${rootKey}---\nBody\n`;
      const updated = setDisableModelInvocation(original, true);
      assert.equal(updated, original.replace(rootKey, `${indent}'disable-model-invocation': true\n`));
      assert.equal(setDisableModelInvocation(updated, false), `---\n${head}---\nBody\n`);
      const inserted = setDisableModelInvocation(`---\n${head}---\nBody\n`, true);
      assert.equal(inserted, `---\n${indent}disable-model-invocation: true\n${head}---\nBody\n`);
      assert.equal(parseFrontmatter(inserted).frontmatter["disable-model-invocation"], true);
    }
  });

  it("adds the key after the opening fence when absent", () => {
    const updated = setDisableModelInvocation(withFrontmatter, true);
    assert.equal(
      updated,
      "---\ndisable-model-invocation: true\nname: my-skill\ndescription: Does things\n---\n\nBody text.\n",
    );
    assert.equal(parseFrontmatter(updated).frontmatter["disable-model-invocation"], true);
  });

  it("creates a frontmatter block when the file has none", () => {
    const updated = setDisableModelInvocation("Just a body.\n", true);
    const { frontmatter, body } = parseFrontmatter(updated);
    assert.equal(frontmatter["disable-model-invocation"], true);
    assert.equal(body, "Just a body.");
  });

  it("replaces an explicit false value instead of adding a duplicate key", () => {
    const content = "---\nname: my-skill\ndisable-model-invocation: false\ndescription: Does things\n---\n\nBody text.\n";
    const updated = setDisableModelInvocation(content, true);
    // A duplicate key would make the whole file unparseable and the loader
    // would drop the skill, so this must parse to a single true value.
    const { frontmatter } = parseFrontmatter(updated);
    assert.equal(frontmatter["disable-model-invocation"], true);
    assert.equal( updated.match(/^disable-model-invocation[^\n]*/gm)?.length, 1, "must not emit a duplicate key");
  });

  it("updates and removes indented quoted keys", () => {
    for (const quote of ['"', "'"]) {
      const content = `---\n  name: my-skill\n  ${quote}disable-model-invocation${quote}: false\n---\nBody text.\n`;
      const updated = setDisableModelInvocation(content, true);
      assert.equal(parseFrontmatter(updated).frontmatter["disable-model-invocation"], true);
      assert.equal(
        parseFrontmatter(setDisableModelInvocation(updated, false)).frontmatter["disable-model-invocation"],
        undefined,
      );
    }
  });

  it("rejects unsupported key formatting instead of silently succeeding", () => {
    const content = "---\n{ disable-model-invocation: false, name: my-skill }\n---\nBody text.\n";
    assert.throws(() => setDisableModelInvocation(content, true), /unsupported frontmatter formatting/);
  });

  it("preserves CRLF line endings when updating or adding the key", () => {
    const content = "---\r\nname: my-skill\r\ndisable-model-invocation: false\r\n---\r\nBody text.\r\n";
    assert.equal(
      setDisableModelInvocation(content, true),
      "---\r\nname: my-skill\r\ndisable-model-invocation: true\r\n---\r\nBody text.\r\n",
    );
    assert.equal(
      setDisableModelInvocation(content.replace("disable-model-invocation: false\r\n", ""), true),
      "---\r\ndisable-model-invocation: true\r\nname: my-skill\r\n---\r\nBody text.\r\n",
    );
  });

  it("preserves SDK-supported frontmatter fence variants", () => {
    const cases = [
      {
        name: "UTF-8 BOM",
        content: "\uFEFF---\nname: my-skill\ndescription: Does things\n---\nBody text.\n",
        enabled:
          "\uFEFF---\ndisable-model-invocation: true\nname: my-skill\ndescription: Does things\n---\nBody text.\n",
      },
      {
        name: "opening fence trailing whitespace",
        content: "---  \t\nname: my-skill\ndescription: Does things\n---\nBody text.\n",
        enabled:
          "---  \t\ndisable-model-invocation: true\nname: my-skill\ndescription: Does things\n---\nBody text.\n",
      },
      {
        name: "CR-only line endings",
        content: "---\rname: my-skill\rdescription: Does things\r---\rBody text.\r",
        enabled:
          "---\rdisable-model-invocation: true\rname: my-skill\rdescription: Does things\r---\rBody text.\r",
      },
    ];

    for (const fixture of cases) {
      const updated = setDisableModelInvocation(fixture.content, true);
      assert.equal(updated, fixture.enabled, fixture.name);
      assert.equal(parseFrontmatter(updated).frontmatter["disable-model-invocation"], true);
      assert.equal(setDisableModelInvocation(updated, false), fixture.content, `${fixture.name} round trip`);
    }
  });

  it("preserves closing fence suffixes accepted by the SDK when toggling", () => {
    for (const newline of ["\n", "\r\n", "\r"]) {
      for (const closing of ["--- # end frontmatter", "----"]) {
        const opening = `---${newline}`;
        const tail = [
          "name: my-skill",
          "description: Does things",
          closing,
          "Body text.",
          "disable-model-invocation: false",
          "",
        ].join(newline);
        const original = opening + tail;
        const disabled = `${opening}disable-model-invocation: true${newline}${tail}`;
        const explicitFalse = `${opening}disable-model-invocation: false${newline}${tail}`;

        assert.deepEqual(parseFrontmatter(original).frontmatter, { name: "my-skill", description: "Does things", });
        assert.equal(setDisableModelInvocation(original, true), disabled);
        assert.equal(setDisableModelInvocation(explicitFalse, true), disabled);
        assert.equal(parseFrontmatter(disabled).frontmatter["disable-model-invocation"], true);
        assert.equal(setDisableModelInvocation(disabled, false), original);
      }
    }
  });

  it("keeps a BOM-prefixed skill loadable after toggling", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pi-web-skill-frontmatter-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const skillDir = join(root, "demo");
    const skillPath = join(skillDir, "SKILL.md");
    const original = "\uFEFF---\nname: demo\ndescription: Demo skill\n---\nBody stays here.\n";
    await mkdir(skillDir);
    await writeFile(skillPath, original);

    const before = loadSkillsFromDir({ dir: root, source: "path" });
    assert.equal(before.diagnostics.length, 0);
    assert.deepEqual(before.skills.map((skill) => skill.name), ["demo"]);

    await writeFile(skillPath, setDisableModelInvocation(await readFile(skillPath, "utf8"), true));
    const enabled = loadSkillsFromDir({ dir: root, source: "path" });
    assert.equal(enabled.diagnostics.length, 0);
    assert.equal(enabled.skills[0]?.name, "demo");
    assert.equal(enabled.skills[0]?.description, "Demo skill");
    assert.equal(enabled.skills[0]?.disableModelInvocation, true);

    await writeFile(skillPath, setDisableModelInvocation(await readFile(skillPath, "utf8"), false));
    assert.equal(await readFile(skillPath, "utf8"), original);
    const restored = loadSkillsFromDir({ dir: root, source: "path" });
    assert.equal(restored.diagnostics.length, 0);
    assert.equal(restored.skills[0]?.disableModelInvocation, false);
  });

  it("keeps a single key when disabling an already-true skill", () => {
    const content = "---\nname: my-skill\ndisable-model-invocation: true\ndescription: Does things\n---\n\nBody text.\n";
    const updated = setDisableModelInvocation(content, true);
    assert.equal(parseFrontmatter(updated).frontmatter["disable-model-invocation"], true);
    assert.equal(updated.match(/^disable-model-invocation[^\n]*/gm)?.length, 1);
  });

  it("removes the key when disabling is turned off", () => {
    const content = "---\nname: my-skill\ndisable-model-invocation: true\ndescription: Does things\n---\n\nBody text.\n";
    const updated = setDisableModelInvocation(content, false);
    assert.deepEqual(parseFrontmatter(updated).frontmatter, { name: "my-skill", description: "Does things", });
  });

  it("removes the key when it is the last frontmatter line before the closing fence", () => {
    const content = "---\nname: my-skill\ndescription: Does things\ndisable-model-invocation: true\n---\n\nBody text.\n";
    const updated = setDisableModelInvocation(content, false);
    assert.equal(updated, withFrontmatter);
  });

  it("is a no-op when disabling is off and the key is absent", () => {
    assert.equal(setDisableModelInvocation(withFrontmatter, false), withFrontmatter);
  });

  it("preserves unrelated frontmatter formatting and body lines that mention the key", () => {
    const content = "---\nname: my-skill\n# comment\nallowed-tools: [ read, write ]\ndisable-model-invocation: false\n---\nUse `disable-model-invocation: true` to hide me.\n";
    const updated = setDisableModelInvocation(content, true);
    const { frontmatter, body } = parseFrontmatter(updated);
    assert.equal(frontmatter["disable-model-invocation"], true);
    assert.deepEqual(frontmatter["allowed-tools"], ["read", "write"]);
    assert.match(updated, /# comment/);
    assert.equal(body, "Use `disable-model-invocation: true` to hide me.");
  });
});

// skill-lock
const { annotateSkillsWithInstallInfo, getGlobalSkillsLockPath } =
  await jiti.import("./skill-lock.ts");

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function makeSkill(name, filePath, scope) {
  return {
    name,
    description: `${name} description`,
    filePath,
    baseDir: filePath.slice(0, -"/SKILL.md".length),
    disableModelInvocation: false,
    sourceInfo: { scope },
  };
}

test("uses the CLI global lock location", () => {
  assert.equal(
    // `undefined` would fall back to the real $XDG_STATE_HOME (destructuring default); "" is unset per XDG.
    getGlobalSkillsLockPath({ homeDir: "/home/test", xdgStateHome: "" }),
    join("/home/test", ".agents", ".skill-lock.json"),
  );
  assert.equal(
    getGlobalSkillsLockPath({ homeDir: "/home/test", xdgStateHome: "/state" }),
    join("/state", "skills", ".skill-lock.json"),
  );
});

test("annotates only lock entries that exist in the matching Pi scope", (t) => {
  const root = makeTempDir(t, "pi-web-skill-lock-");
  const cwd = join(root, "project");
  const agentDir = join(root, "home", ".pi", "agent");
  const globalLockPath = join(root, "global-lock.json");
  const projectLockPath = join(cwd, "skills-lock.json");
  const globalSkillPath = join(agentDir, "skills", "edge-tts", "SKILL.md");
  const projectSkillPath = join(cwd, ".pi", "skills", "find-skills", "SKILL.md");
  const manualSkillPath = join(agentDir, "skills", "manual", "SKILL.md");
  const otherAgentSkillPath = join(root, "other-agent", "tts", "SKILL.md");

  for (const path of [globalSkillPath, projectSkillPath, manualSkillPath, otherAgentSkillPath]) {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "---\nname: test\n---\n", "utf8");
  }

  writeJson(globalLockPath, {
    version: 3,
    skills: {
      "edge-tts": {
        source: "https://github.com/aahl/skills.git",
        sourceType: "github",
        skillPath: "skills/edge-tts/SKILL.md",
        skillFolderHash: "global-version",
      },
      tts: { source: "noizai/skills", sourceType: "github" },
    },
  });
  writeJson(projectLockPath, {
    version: 1,
    skills: {
      "find-skills": {
        source: "vercel-labs/skills",
        sourceType: "github",
        skillPath: "skills/find-skills/SKILL.md",
        computedHash: "project-version",
      },
    },
  });

  const annotated = annotateSkillsWithInstallInfo(
    [
      makeSkill("edge-tts", globalSkillPath, "user"),
      makeSkill("find-skills", projectSkillPath, "project"),
      makeSkill("manual", manualSkillPath, "user"),
      makeSkill("tts", otherAgentSkillPath, "user"),
    ],
    { cwd, agentDir, globalLockPath, projectLockPath },
  );

  assert.deepEqual(annotated[0].install, {
    package: "aahl/skills@edge-tts",
    scope: "global",
    source: "aahl/skills",
    sourceType: "github",
    skillsShUrl: "https://skills.sh/aahl/skills/edge-tts",
    skillPath: "skills/edge-tts/SKILL.md",
    versionHash: "global-version",
    canCheckForUpdates: true,
  });
  assert.deepEqual(annotated[1].install, {
    package: "vercel-labs/skills@find-skills",
    scope: "project",
    source: "vercel-labs/skills",
    sourceType: "github",
    skillsShUrl: "https://skills.sh/vercel-labs/skills/find-skills",
    skillPath: "skills/find-skills/SKILL.md",
    versionHash: "project-version",
    canCheckForUpdates: true,
  });
  assert.equal(annotated[2].install, undefined);
  assert.equal(annotated[3].install, undefined);
});

test("Agent Skills roots use their scope's lock, including the default and XDG global locations", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-web-skill-lock-agents-"));
  const previousStateHome = process.env.XDG_STATE_HOME;
  t.after(() => {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousStateHome;
    rmSync(root, { recursive: true, force: true });
  });
  const homeDir = join(root, "home");
  const agentDir = join(root, "custom-agent");
  const cwd = join(root, "project");
  const paths = [
    join(homeDir, ".agents", "skills", "shared", "SKILL.md"),
    join(cwd, ".agents", "skills", "shared", "SKILL.md"),
    join(cwd, ".agents", "skills-other", "shared", "SKILL.md"),
    join(homeDir, ".agents", "skills", "manual", "SKILL.md"),
  ];
  for (const path of paths) {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "---\nname: shared\n---\n");
  }
  writeJson(join(cwd, "skills-lock.json"), { skills: { shared: { source: "project/repo", sourceType: "github" } }, });
  for (const stateHome of ["", join(root, "state")]) {
    process.env.XDG_STATE_HOME = stateHome;
    const lock = getGlobalSkillsLockPath({ homeDir });
    mkdirSync(join(lock, ".."), { recursive: true });
    writeJson(lock, { skills: { shared: { source: "global/repo", sourceType: "github" } } });
    const annotated = annotateSkillsWithInstallInfo(paths.map((path, i) => (
      makeSkill(i === 3 ? "manual" : "shared", path, i === 1 ? "project" : "user")
    )), { cwd, agentDir, homeDir });
    assert.equal(annotated[0].install.scope, "global");
    assert.equal(annotated[0].install.source, "global/repo");
    assert.equal(annotated[0].install.skillsShUrl, "https://skills.sh/global/repo/shared");
    assert.equal(annotated[1].install.scope, "project");
    assert.equal(annotated[1].install.skillsShUrl, "https://skills.sh/project/repo/shared");
    assert.equal(annotated[2].install, undefined);
    assert.equal(annotated[3].install, undefined);
  }
});

test("overlapping home skill roots prefer the source scope and fall back to the other lock", (t) => {
  const homeDir = makeTempDir(t);
  const globalLockPath = join(homeDir, "global.json");
  const projectLockPath = join(homeDir, "skills-lock.json");
  const file = join(homeDir, ".agents", "skills", "shared", "SKILL.md");
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, "");
  const lookup = (scope) => annotateSkillsWithInstallInfo([makeSkill("shared", file, scope)], {
    cwd: homeDir, homeDir, agentDir: join(homeDir, ".pi", "agent"), globalLockPath,
  })[0].install;
  writeJson(projectLockPath, { skills: { shared: { source: "project/repo", computedHash: "hash" } } });
  assert.equal(lookup("user").scope, "project");
  writeJson(globalLockPath, { skills: { shared: { source: "global/repo" } } });
  assert.equal(lookup("project").versionHash, "hash");
  assert.equal(lookup("user").scope, "global");
  rmSync(projectLockPath);
  assert.equal(lookup("project").scope, "global");
});

test("ignores stale lock entries and malformed lock files", (t) => {
  const root = makeTempDir(t, "pi-web-skill-lock-");
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  const missingPath = join(agentDir, "skills", "missing", "SKILL.md");
  const projectSkillPath = join(cwd, ".pi", "skills", "broken", "SKILL.md");
  const globalLockPath = join(root, "global-lock.json");
  const projectLockPath = join(root, "project-lock.json");
  mkdirSync(join(projectSkillPath, ".."), { recursive: true });
  writeFileSync(projectSkillPath, "---\nname: broken\n---\n", "utf8");
  writeJson(globalLockPath, { version: 3, skills: { missing: { source: "owner/repo", sourceType: "github" }, }, });
  writeFileSync(projectLockPath, "not json", "utf8");

  const skills = annotateSkillsWithInstallInfo(
    [makeSkill("missing", missingPath, "user"), makeSkill("broken", projectSkillPath, "project")],
    { cwd, agentDir, globalLockPath, projectLockPath },
  );

  assert.equal(skills[0].install, undefined);
  assert.equal(skills[1].install, undefined);
});

test("does not compare a project ref with the default skills.sh snapshot", (t) => {
  const root = makeTempDir(t, "pi-web-skill-lock-");
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  const projectLockPath = join(cwd, "skills-lock.json");
  const projectSkillPath = join(cwd, ".pi", "skills", "preview", "SKILL.md");
  mkdirSync(join(projectSkillPath, ".."), { recursive: true });
  writeFileSync(projectSkillPath, "---\nname: preview\n---\n", "utf8");
  writeJson(projectLockPath, {
    version: 1,
    skills: {
      preview: {
        source: "owner/repo",
        sourceType: "github",
        skillPath: "skills/preview/SKILL.md",
        ref: "preview",
        computedHash: "project-version",
      },
    },
  });

  const [skill] = annotateSkillsWithInstallInfo(
    [makeSkill("preview", projectSkillPath, "project")],
    { cwd, agentDir, projectLockPath, globalLockPath: join(root, "missing.json") },
  );

  assert.equal(skill.install.ref, "preview");
  assert.equal(skill.install.canCheckForUpdates, false);
});

// skill-updates
const { buildSkillUpdateArgs, checkSkillUpdate, checkSkillUpdates } = await jiti.import("./skill-updates.ts");

function install(overrides = {}) {
  return {
    package: "owner/repo@example-skill",
    scope: "global",
    source: "owner/repo",
    sourceType: "github",
    skillsShUrl: "https://skills.sh/owner/repo/example-skill",
    skillPath: "skills/example-skill/SKILL.md",
    versionHash: "current-hash",
    canCheckForUpdates: true,
    ...overrides,
  };
}

test("compares a global lock version with the remote Git tree", async () => {
  const seen = [];
  const upToDate = await checkSkillUpdate(install(), {
    fetcher: async (url) => {
      seen.push(url);
      return Response.json({ sha: "root-hash", tree: [{ type: "tree", path: "skills/example-skill", sha: "current-hash" }]});
    },
  });

  assert.equal(upToDate.state, "up-to-date");
  assert.equal(upToDate.latestVersion, "current-hash");
  assert.match(seen[0], /repos\/owner\/repo\/git\/trees\/HEAD/);

  const available = await checkSkillUpdate(install(), {
    fetcher: async () => Response.json({
      sha: "root-hash",
      tree: [{ type: "tree", path: "skills/example-skill", sha: "next-hash" }],
    }),
  });
  assert.equal(available.state, "update-available");
  assert.equal(available.currentVersion, "current-hash");
  assert.equal(available.latestVersion, "next-hash");
});

test("only a missing folder in a truncated GitHub tree needs Git", async () => {
  let calls = 0;
  const resolveGitTreeHash = async () => { calls++; return "next-hash"; };
  const check = (truncated, tree) => checkSkillUpdate(install(), {
    fetcher: async () => Response.json({ truncated, tree }), resolveGitTreeHash,
  });
  assert.equal((await check(false, [])).message, "Remote skill path was not found.");
  assert.equal((await check(true, [{ path: "skills/example-skill", type: "tree", sha: "current-hash" }])).state, "up-to-date");
  assert.equal(calls, 0);
  assert.equal((await check(true, [])).latestVersion, "next-hash");
  assert.equal(calls, 1);
});

test("a missing Git folder and a failed Git command report different errors", async () => {
  const fetcher = async () => Response.json({ truncated: true, tree: [] });
  const missing = await checkSkillUpdate(install(), { fetcher, resolveGitTreeHash: async () => undefined });
  assert.equal(missing.message, "Remote skill path was not found.");
  const failed = await checkSkillUpdate(install(), { fetcher, resolveGitTreeHash: async () => { throw new Error("fetch failed"); } });
  assert.equal(failed.message, "fetch failed");
});

test("uses the repository hash for a root global skill", async () => {
  const result = await checkSkillUpdate(install({ skillPath: "SKILL.md" }), {
    fetcher: async () => Response.json({ sha: "next-root", tree: [] }),
  });

  assert.equal(result.state, "update-available");
  assert.equal(result.latestVersion, "next-root");
});

test("compares a project lock version with the skills.sh snapshot", async () => {
  let requestedUrl = "";
  const result = await checkSkillUpdate(install({ scope: "project" }), {
    skillsApiBase: "https://skills.test",
    fetcher: async (url) => {
      requestedUrl = url;
      return Response.json({ hash: "current-hash" });
    },
  });

  assert.equal(result.state, "up-to-date");
  assert.equal( requestedUrl, "https://skills.test/api/download/owner/repo/example-skill");
});

test("returns unsupported without making a remote request", async () => {
  let called = false;
  const result = await checkSkillUpdate(
    install({ canCheckForUpdates: false, versionHash: undefined }),
    { fetcher: async () => { called = true; return Response.json({}); } },
  );

  assert.equal(result.state, "unsupported");
  assert.equal(called, false);
});

test("returns a scoped error when the remote check fails", async () => {
  const result = await checkSkillUpdate(install(), { fetcher: async () => Response.json({}, { status: 503 }), });

  assert.equal(result.state, "error");
  assert.equal(result.message, "HTTP 503");
});

test("falls back to Git when the GitHub API is rate limited", async () => {
  let resolved = false;
  const result = await checkSkillUpdate(install(), {
    fetcher: async () => Response.json({}, { status: 403 }),
    resolveGitTreeHash: async () => {
      resolved = true;
      return "next-hash";
    },
  });

  assert.equal(resolved, true);
  assert.equal(result.state, "update-available");
  assert.equal(result.latestVersion, "next-hash");
});

test("builds Pi-only update commands for each scope", () => {
  assert.deepEqual(buildSkillUpdateArgs(install()), [
    "skills",
    "add",
    "owner/repo/skills/example-skill",
    "--skill",
    "example-skill",
    "-y",
    "--agent",
    "pi",
    "-g",
  ]);
  assert.deepEqual(buildSkillUpdateArgs(install({ scope: "project" })), [
    "skills",
    "add",
    "owner/repo/skills/example-skill",
    "--skill",
    "example-skill",
    "-y",
    "--agent",
    "pi",
  ]);
  assert.deepEqual(buildSkillUpdateArgs(install({ ref: "release/v2" })), [
    "skills",
    "add",
    "owner/repo/skills/example-skill#release%2Fv2",
    "--skill",
    "example-skill",
    "-y",
    "--agent",
    "pi",
    "-g",
  ]);
});

test("reuses one remote request for skills from the same GitHub source", async () => {
  let requests = 0;
  const results = await checkSkillUpdates([
    install(),
    install({ package: "owner/repo@another-skill", skillPath: "skills/another-skill/SKILL.md", versionHash: "another-hash"}),
  ], {
    fetcher: async () => {
      requests++;
      return Response.json({
        sha: "root-hash",
        tree: [
          { type: "tree", path: "skills/example-skill", sha: "current-hash" },
          { type: "tree", path: "skills/another-skill", sha: "another-hash" },
        ],
      });
    },
  });

  assert.equal(requests, 1);
  assert.deepEqual(results.map((item) => item.state), ["up-to-date", "up-to-date"]);
});
