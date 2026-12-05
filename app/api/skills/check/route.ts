import { jsonError, withApiError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import type { SkillInstallScope } from "@/lib/api-types";
import { checkSkillUpdates } from "@/lib/skill-updates";
import { loadSkillsWithInstallInfo } from "@/lib/skills-service";
import { requireAllowedCwd } from "@/lib/file-access";

export const dynamic = "force-dynamic";

export const POST = withApiError(async (req: Request) => {
  const body = await req.json() as {
    cwd?: unknown;
    package?: unknown;
    scope?: unknown;
  };
  const cwd = typeof body.cwd === "string" ? body.cwd : "";
  if (!cwd) return jsonError("cwd required", 400);
  const cwdDenied = await requireAllowedCwd(cwd);
  if (cwdDenied) return cwdDenied;

  const pkg = typeof body.package === "string" ? body.package : undefined;
  const scope = body.scope === "global" || body.scope === "project"
    ? body.scope as SkillInstallScope
    : undefined;
  if ((pkg && !scope) || (!pkg && scope)) return jsonError("package and scope must be provided together", 400);

  const { skills } = await loadSkillsWithInstallInfo(cwd);
  const installs = skills
    .map((skill) => skill.install)
    .filter((install): install is NonNullable<typeof install> => Boolean(install))
    .filter((install) => !pkg || (install.package === pkg && install.scope === scope));

  if (pkg && installs.length === 0) return jsonError("Installed skill not found", 404);

  const updates = await checkSkillUpdates(installs, {
    githubToken: process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
  });
  return NextResponse.json({ updates });
});
