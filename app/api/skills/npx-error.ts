export function npxErrorMessage(error: unknown, clean?: (text: string) => string): string {
  const detail = error as { stdout?: string; stderr?: string; message?: string };
  const output = `${detail.stdout ?? ""}${detail.stderr ?? ""}`;
  return clean ? clean(output) || clean(detail.message ?? String(error)) : output || detail.message || String(error);
}
