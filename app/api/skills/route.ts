import { guardJsonMutation, jsonError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { lstatSync, readFileSync, statSync, writeFileSync } from "fs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { npxErrorMessage } from "./npx-error";
import { runNpx } from "@/lib/npx";
import { getRemovableSkillEntry, removeSkillEntry } from "@/lib/skill-delete";
import { loadSkillsWithInstallInfo } from "@/lib/skills-service";
import { setGlobalResourceEnabled } from "@/lib/project-resource-overrides";
import { setDisableModelInvocation } from "@/lib/skill-frontmatter";
import { requireAllowedCwd } from "@/lib/file-access";
import { errorCode } from "@/lib/errors";

export const dynamic = "force-dynamic";

// EPERM: Windows refuses a write to a file with the read-only attribute this way.
const READ_ONLY_CODES = new Set(["EACCES", "EPERM", "EROFS"]);

/** Skill instructions are small; a larger file is not something to render in settings. */
const SKILL_CONTENT_MAX_BYTES = 1024 * 1024;

// GET /api/skills?cwd=<path>
// Uses DefaultResourceLoader (same logic as AgentSession startup) so settings.json
// skill paths, package skills, and .agents/skills directories are all included.
// With &filePath=<loaded skill file>, returns that skill's SKILL.md text instead.
// The loaded list is the allow-list: any other path would make this a file reader.
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const cwd = searchParams.get("cwd");
  const filePath = searchParams.get("filePath");
  if (!cwd) return jsonError("cwd required", 400);

  try {
    const cwdDenied = await requireAllowedCwd(cwd);
    if (cwdDenied) return cwdDenied;
    const skills = await loadSkillsWithInstallInfo(cwd);
    if (filePath === null) return NextResponse.json(skills);

    const skill = skills.skills.find((item) => item.filePath === filePath);
    if (!skill) return jsonError("Skill not found", 404);
    let stat;
    try {
      stat = statSync(skill.filePath);
    } catch {
      return jsonError("Skill file not found", 404);
    }
    if (!stat.isFile()) return jsonError("Skill file not found", 404);
    if (stat.size > SKILL_CONTENT_MAX_BYTES) return jsonError("Skill file is too large to show", 413);
    return NextResponse.json({ content: readFileSync(skill.filePath, "utf8") });
  } catch (e) {
    return jsonError(String(e), 500);
  }
}

function entryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

// DELETE /api/skills — remove a skill that lives directly in an auto-discovered
// skills directory. skills.sh installs go through `skills remove` so its lock
// file and canonical copy are cleaned too; other entries are deleted in place
// (symlinks are unlinked, never followed). Package and settings-path skills are
// refused: they belong to their package or to the user's settings.
export async function DELETE(req: Request) {
  const denied = guardJsonMutation(req);
  if (denied) return denied;
  try {
    const { cwd, filePath } = await req.json() as { cwd?: string; filePath?: string };
    if (!cwd || !filePath) return jsonError("cwd and filePath required", 400);

    const cwdDenied = await requireAllowedCwd(cwd);
    if (cwdDenied) return cwdDenied;
    const { skills } = await loadSkillsWithInstallInfo(cwd);
    const skill = skills.find((item) => item.filePath === filePath);
    if (!skill) return jsonError("Access denied", 403);

    const entry = getRemovableSkillEntry(filePath, cwd, getAgentDir());
    if (!entry) return jsonError("This skill is managed by a package or settings path", 409);

    let output = "";
    if (skill.install) {
      const args = ["skills", "remove", skill.name, "-y"];
      if (skill.install.scope === "global") args.push("-g");
      const { stdout, stderr } = await runNpx(args, {
        timeout: 60_000,
        cwd: skill.install.scope === "project" ? cwd : undefined,
      });
      output = `${stdout}${stderr}`;
      if (entryExists(entry)) return jsonError(output.slice(-300) || "skills remove left the skill in place", 500);
    } else {
      removeSkillEntry(entry);
    }
    return NextResponse.json({ success: true, output: output.slice(-500) });
  } catch (e: unknown) {
    return jsonError(npxErrorMessage(e), 500);
  }
}

// PATCH /api/skills — { enabled } switches a skill globally (a user-settings filter, as
// `pi config` writes); { disableModelInvocation } toggles that frontmatter key on a
// SKILL.md the user owns. Authorize by cwd (same as GET) plus exact filePath membership
// in the skills that cwd lists. Do not add install-cache directories to the file
// allow-list: a listed skill may be a symlink whose realpath lives anywhere.
export async function PATCH(req: Request) {
  try {
    const body = await req.json() as { cwd: string; filePath: string; disableModelInvocation?: unknown; enabled?: unknown };
    const { cwd, filePath, disableModelInvocation, enabled } = body;
    if (!cwd) return jsonError("cwd required", 400);
    if (!filePath) return jsonError("filePath required", 400);
    if (typeof enabled !== "boolean" && typeof disableModelInvocation !== "boolean") return jsonError("enabled or disableModelInvocation must be a boolean", 400);

    const cwdDenied = await requireAllowedCwd(cwd);
    if (cwdDenied) return cwdDenied;

    const { skills } = await loadSkillsWithInstallInfo(cwd);
    const skill = skills.find((item) => item.filePath === filePath);
    if (!skill) return jsonError("Access denied", 403);

    if (typeof enabled === "boolean") {
      if (skill.globalEnabled === null) return jsonError("This skill has no global switch; use the This project page", 409);
      await setGlobalResourceEnabled(cwd, getAgentDir(), { type: "skills", path: filePath }, enabled);
      return NextResponse.json({ success: true });
    }

    // Package files belong to the package: an edit dirties a git checkout or is lost on update.
    if (skill.sourceInfo?.origin === "package") return jsonError("This skill is managed by a package", 409);
    const content = readFileSync(filePath, "utf8");
    const updated = setDisableModelInvocation(content, disableModelInvocation as boolean);
    try {
      writeFileSync(filePath, updated, "utf8");
    } catch (e) {
      // A structured code, so the panel can say why instead of showing a raw EACCES.
      if (READ_ONLY_CODES.has(errorCode(e) ?? "")) {
        return NextResponse.json({ error: "Skill file is read-only", code: "read_only" }, { status: 409 });
      }
      throw e;
    }
    return NextResponse.json({ success: true });
  } catch (e) {
    return jsonError(String(e), 500);
  }
}
