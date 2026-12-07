import { jsonError } from "@/lib/api-route";
import { addSubscription, removeSubscription, type PushSubscriptionRecord } from "@/lib/web-push";

export const dynamic = "force-dynamic";

interface SubscribeRequestBody {
  subscription?: Partial<PushSubscriptionRecord>;
  locale?: string;
}

interface UnsubscribeRequestBody {
  endpoint?: unknown;
}

function isValidEndpoint(endpoint: unknown): endpoint is string {
  return typeof endpoint === "string" && /^https:\/\//.test(endpoint);
}

function isValidSubscription(subscription: Partial<PushSubscriptionRecord> | undefined): subscription is PushSubscriptionRecord {
  if (typeof subscription !== "object" || subscription === null) return false;
  if (!isValidEndpoint(subscription.endpoint)) return false;
  const keys = subscription.keys;
  if (typeof keys !== "object" || keys === null) return false;
  return typeof keys.p256dh === "string" && keys.p256dh.length > 0
    && typeof keys.auth === "string" && keys.auth.length > 0;
}

// POST /api/push/subscribe - register a browser push subscription. Upserts by
// endpoint, so the client can safely re-send its subscription on every load.
export async function POST(req: Request): Promise<Response> {
  let body: SubscribeRequestBody;
  try {
    body = await req.json();
  } catch {
    return jsonError("Invalid JSON body", 400);
  }

  if (!isValidSubscription(body.subscription)) return jsonError("Invalid push subscription", 400);

  const locale = body.locale === "zh-CN" ? "zh-CN" : "en";
  await addSubscription({
    endpoint: body.subscription.endpoint,
    keys: body.subscription.keys,
    locale,
  });
  return Response.json({ ok: true });
}

// DELETE /api/push/subscribe - unregister a single browser push endpoint.
export async function DELETE(req: Request): Promise<Response> {
  let body: UnsubscribeRequestBody;
  try {
    body = await req.json();
  } catch {
    return jsonError("Invalid JSON body", 400);
  }

  if (!isValidEndpoint(body.endpoint)) return jsonError("Invalid push endpoint", 400);

  await removeSubscription(body.endpoint);
  return Response.json({ ok: true });
}
