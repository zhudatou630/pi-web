import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { findAgyCli, isAgyEnabled, isAgyPackageInstalled } from "@/lib/agy";
import { agyAccount, AgyLoginPendingError, beginAgyAuth, completeAgyAuth } from "@/lib/agy-auth";
import { jsonError, readJsonMutation, withApiError } from "@/lib/api-route";

export const dynamic = "force-dynamic";

function enabledCli() {
  const dir = getAgentDir();
  if (!isAgyEnabled(dir) || isAgyPackageInstalled(SettingsManager.create(dir, dir, { projectTrusted: false }))) return null;
  return findAgyCli(dir);
}

const unavailable = () => jsonError("The built-in Antigravity CLI provider is unavailable.", 409);
const reply = (data: unknown) => Response.json(data, { headers: { "Cache-Control": "no-store" } });

export const GET = withApiError(async () => {
  const command = enabledCli();
  return command ? reply(await agyAccount(command)) : unavailable();
}, 502);

export const POST = withApiError(async (req: Request) => {
  const body = await readJsonMutation(req);
  if (body instanceof Response) return body;
  const { action, id, code, takeover } = body;
  if (action === "cancel" || action === "finish") {
    if (typeof id !== "string" || !id) return jsonError("Missing sign-in ID", 400);
    if (action === "cancel") return reply(await completeAgyAuth(id));
    if (typeof code !== "string" || !code.trim()) return jsonError("Missing authorization code", 400);
    return reply(await completeAgyAuth(id, code));
  }
  if (action !== "login" && action !== "switch" && action !== "logout") return jsonError("Unknown action", 400);
  const command = enabledCli();
  if (!command) return unavailable();
  try {
    return reply(await beginAgyAuth(command, action, req.signal, typeof takeover === "string" ? takeover : undefined));
  } catch (error) {
    if (!(error instanceof AgyLoginPendingError)) throw error;
    return jsonError(error.message, 409, { code: error.code, takeover: error.takeover });
  }
}, 409);
