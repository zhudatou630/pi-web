import { errorMessage } from "@/lib/errors";
import { jsonError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { existsSync } from "fs";
import { addWorktree, findCurrentWorktreePath, isWorktreeRoot, listWorktrees, removeWorktree, resolveProject } from "@/lib/worktree";
import { allowFileRoot, getAllowedFileRoots, isMissingFilePathAllowed, requireAllowedCwd } from "@/lib/file-access";
import { projectIdentityKey } from "@/lib/project-identity";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { seedWorktreeOverrides } from "@/lib/project-override-sync";

// A subdirectory workspace must not create (and auto-allow) or delete worktrees of its enclosing repository.
// Require an affirmative root check so a transient git failure cannot skip verification.
async function requireWorktreeRoot(cwd: string) {
  const root = await isWorktreeRoot(cwd);
  if (root === true) return null;
  if (root === false) return jsonError("Worktrees can only be managed from a repository or worktree root", 403);
  return jsonError("Not a git repository or repository root could not be verified", 400);
}

async function isRemovedFrom(repoRoot: string, cwd: string): Promise<boolean> {
  try {
    return findCurrentWorktreePath(await listWorktrees(repoRoot), cwd) === null;
  } catch {
    return false;
  }
}

// GET /api/worktrees?cwd=  →  { projectRoot, projectKey, isGit, isTopLevel, currentWorktreePath, worktrees }
export async function GET(req: Request) {
  try {
    const cwd = new URL(req.url).searchParams.get("cwd");
    if (!cwd) return jsonError("cwd is required", 400);
    if (!existsSync(cwd) && isMissingFilePathAllowed(cwd, await getAllowedFileRoots())) return NextResponse.json({ error: `Directory does not exist: ${cwd}`, reason: "cwd-missing", cwd }, { status: 400 });
    const denied = await requireAllowedCwd(cwd, true);
    if (denied) return denied;

    const [project, worktreeOutcome] = await Promise.all([
      resolveProject(cwd),
      listWorktrees(cwd).then(
        (items) => ({ ok: true as const, items }),
        () => ({ ok: false as const }),
      ),
    ]);
    let worktrees: Awaited<ReturnType<typeof listWorktrees>> = [];
    let currentWorktreePath: string | null = null;
    const isGit = worktreeOutcome.ok;
    let removedWorktree = false;
    if (worktreeOutcome.ok) {
      worktrees = worktreeOutcome.items;
      currentWorktreePath = findCurrentWorktreePath(worktrees, cwd);
    } else {
      removedWorktree = project.isWorktree && await isRemovedFrom(project.projectRoot, cwd);
    }
    // Share the affirmative root check with POST/DELETE so standalone bare clones and
    // `.bare` project roots list and allow their worktrees while subdirectories stay isolated.
    const canListWorktrees = worktreeOutcome.ok && (
      (project.isTopLevel && currentWorktreePath !== null)
      || await isWorktreeRoot(cwd, worktrees) === true
    );
    if (canListWorktrees) {
      // Every listed path is a git-verified worktree of this project; allow the
      // file explorer to browse them even before they have any session (the
      // in-memory allowlist from addWorktree does not survive server restarts).
      for (const w of worktrees) allowFileRoot(w.path);
    } else {
      // A subdirectory keeps its own boundary: keep `isGit` for the disabled
      // guide, but neither expose nor allow the enclosing repo's worktrees.
      worktrees = [];
      currentWorktreePath = null;
    }
    return NextResponse.json({
      projectRoot: project.projectRoot,
      projectKey: projectIdentityKey(project.projectRoot),
      isGit,
      ...(removedWorktree ? { removedWorktree: true } : {}),
      isTopLevel: project.isTopLevel,
      currentWorktreePath,
      worktrees,
    });
  } catch (error) {
    return jsonError(String(error), 500);
  }
}

// POST /api/worktrees  body: { cwd, branch }  →  { path, branch }
export async function POST(req: Request) {
  try {
    const body = await req.json() as { cwd?: string; branch?: string };
    if (!body.cwd || typeof body.cwd !== "string") return jsonError("cwd is required", 400);
    if (!body.branch || typeof body.branch !== "string") return jsonError("branch is required", 400);
    const denied = await requireAllowedCwd(body.cwd, true);
    if (denied) return denied;
    if (!existsSync(body.cwd)) return jsonError(`Directory does not exist: ${body.cwd}`, 400);
    const notRoot = await requireWorktreeRoot(body.cwd);
    if (notRoot) return notRoot;

    const result = await addWorktree(body.cwd, body.branch);
    // Worktrees are one project to the user: carry this checkout's project overrides over.
    // The worktree exists either way, so a failed replay is logged, not a failed request.
    await seedWorktreeOverrides(body.cwd, result.path, getAgentDir())
      .catch((error) => console.warn(`[worktrees] project overrides not copied to ${result.path}:`, error));
    return NextResponse.json(result);
  } catch (error) {
    const message = errorMessage(error);
    return jsonError(message, 400);
  }
}

// DELETE /api/worktrees  body: { cwd, path, force? }
export async function DELETE(req: Request) {
  try {
    const body = await req.json() as { cwd?: string; path?: string; force?: boolean };
    if (!body.cwd || typeof body.cwd !== "string") return jsonError("cwd is required", 400);
    if (!body.path || typeof body.path !== "string") return jsonError("path is required", 400);
    const denied = await requireAllowedCwd(body.cwd, true);
    if (denied) return denied;
    const notRoot = await requireWorktreeRoot(body.cwd);
    if (notRoot) return notRoot;

    await removeWorktree(body.cwd, body.path, body.force === true);
    return NextResponse.json({ success: true });
  } catch (error) {
    const message = errorMessage(error);
    // git refuses to remove dirty worktrees without --force; surface that so
    // the UI can offer a force-remove confirmation.
    const dirty = /contains modified or untracked files|is dirty/i.test(message);
    return NextResponse.json({ error: message, dirty }, { status: dirty ? 409 : 400 });
  }
}
