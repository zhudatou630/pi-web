export function newSessionCwdOf(cwd: string | null, removedCwd: string | null, projectRoot: string | null | undefined): string | null {
  return cwd !== null && cwd === removedCwd && projectRoot ? projectRoot : cwd;
}

export function newSessionCwdIsGone(cwd: string | null, removedCwd: string | null, projectRoot: string | null | undefined): boolean {
  return cwd !== null && newSessionCwdOf(cwd, removedCwd, projectRoot) === removedCwd;
}
