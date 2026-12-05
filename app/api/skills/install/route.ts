import { guardJsonMutation, jsonError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { stripAnsi } from "@/lib/ansi";
import { npxErrorMessage } from "../npx-error";
import { runNpx } from "@/lib/npx";
import { requireAllowedCwd } from "@/lib/file-access";
import { getProjectTrustStatus } from "@/lib/project-trust";

export const dynamic = "force-dynamic";

// POST /api/skills/install  body: { package: string; scope: "global" | "project"; cwd?: string }
export async function POST(req: Request) {
  const denied = guardJsonMutation(req);
  if (denied) return denied;

  try {
    const { package: pkg, scope, cwd } = await req.json() as { package?: string; scope?: string; cwd?: string };
    if (!pkg?.trim()) return jsonError("package required", 400);

    const isGlobal = scope !== "project";
    if (!isGlobal) {
      if (!cwd) return jsonError("cwd required for project install", 400);
      const cwdDenied = await requireAllowedCwd(cwd);
      if (cwdDenied) return cwdDenied;
      if (!getProjectTrustStatus(cwd, getAgentDir()).trusted) return jsonError("Project resources must be trusted before installing project skills", 403);
    }
    const args = ["skills", "add", pkg.trim(), "-y", "--agent", "pi"];
    if (isGlobal) args.push("-g");

    console.log(`[skills/install] running: npx ${args.join(" ")}`);
    const { stdout, stderr } = await runNpx(args, {
      timeout: 60000,
      cwd: !isGlobal && cwd ? cwd : undefined,
    });

    const output = stripAnsi(stdout + stderr);
    const success = /Installation complete|Installed \d+ skill/.test(output);
    if (!success) return jsonError(output.slice(-300) || "Install failed", 500);
    return NextResponse.json({ success: true, output });
  } catch (e: unknown) {
    return jsonError(npxErrorMessage(e, stripAnsi), 500);
  }
}
