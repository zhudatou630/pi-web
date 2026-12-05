import { errorMessage } from "@/lib/errors";
import { jsonError, readJsonMutation, withApiError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { readToolSettings, writeBuiltinTools, writePowerShellToolEnabled } from "@/lib/powershell-settings";
import { SETTINGS_BUILTIN_TOOLS } from "@/lib/tool-presets";

export const dynamic = "force-dynamic";

export const GET = withApiError(async () => {
  return NextResponse.json(await readToolSettings());
});

export async function PUT(req: Request) {
  const body = await readJsonMutation(req, { notObject: "Send either enabled or builtinTools" });
  if (body instanceof Response) return body;
  if (("enabled" in body) === ("builtinTools" in body)) return jsonError("Send either enabled or builtinTools", 400);
  if ("builtinTools" in body) {
    if (!Array.isArray(body.builtinTools) || !body.builtinTools.every((name) => typeof name === "string" && SETTINGS_BUILTIN_TOOLS.includes(name))) return jsonError("builtinTools must contain only built-in tool names", 400);
  } else {
    if (!("enabled" in body) || typeof body.enabled !== "boolean") return jsonError("enabled must be a boolean", 400);
    if (process.platform !== "win32") return jsonError("PowerShell tool settings are only available on Windows", 404);
  }
  try {
    if ("builtinTools" in body) await writeBuiltinTools(body.builtinTools as string[]);
    else await writePowerShellToolEnabled((body as { enabled: boolean }).enabled);
    return NextResponse.json(await readToolSettings());
  } catch (error) {
    return jsonError(errorMessage(error), 500);
  }
}
