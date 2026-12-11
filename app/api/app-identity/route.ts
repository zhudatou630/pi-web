import { errorMessage } from "@/lib/errors";
import { jsonError, readJsonMutation, withApiError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { appIconVersion, DEFAULT_APP_NAME, parseAppIdentity, readAppIdentity, writeAppIdentity, type AppIdentity } from "@/lib/app-identity";

export const dynamic = "force-dynamic";

function view(identity: AppIdentity) {
  // defaultName: what an empty name falls back to.
  return {
    ...identity,
    defaultName: process.env.PI_WEB_APP_NAME?.trim() || DEFAULT_APP_NAME,
    iconVersion: appIconVersion(identity),
  };
}

// GET /api/app-identity — this server's installed-app name and icon (Settings › General).
export const GET = withApiError(() => {
  return NextResponse.json(view(readAppIdentity()));
});

// PUT /api/app-identity  body: { name?, color? } — merged into the saved identity, so tabs editing different fields never undo each other.
export async function PUT(req: Request) {
  const body = await readJsonMutation(req, { invalidJson: "body must be an object", notObject: "body must be an object" });
  if (body instanceof Response) return body;
  try {
    const identity = parseAppIdentity({ ...readAppIdentity(), ...body });
    if (typeof identity === "string") return jsonError(identity, 400);
    writeAppIdentity(identity);
    return NextResponse.json(view(identity));
  } catch (error) {
    return jsonError(errorMessage(error), 500);
  }
}
