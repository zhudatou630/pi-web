import { encodeFilePathForApi } from "./file-paths";

export async function saveTextFile(filePath: string, text: string, base: string): Promise<
  | { kind: "saved"; sha256: string }
  | { kind: "conflict" }
  | { kind: "error"; error: string }
> {
  try {
    const response = await fetch(`/api/files/${encodeFilePathForApi(filePath)}?type=write`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, base }),
    });
    if (response.status === 409) return { kind: "conflict" };
    const data = await response.json().catch(() => null);
    if (response.ok && typeof data?.sha256 === "string") return { kind: "saved", sha256: data.sha256 };
    return { kind: "error", error: typeof data?.error === "string" ? data.error : `HTTP ${response.status}` };
  } catch (error) {
    return { kind: "error", error: error instanceof Error ? error.message : String(error) };
  }
}
