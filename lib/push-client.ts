/**
 * Client-side Web Push subscription. Called once when the Notification
 * permission is granted (unless opted out on this device); silently no-ops on
 * unsupported browsers (e.g. iOS Safari < 16.4 or non-PWA contexts) so the
 * existing in-page notification path keeps working as a fallback.
 */

import { readStorage, writeStorage } from "./client-storage";

const PUSH_OPT_OUT_KEY = "pi-web:push-off";
let activeSubscriptionPromise: Promise<boolean> | null = null;

export function isPushOptedOut(): boolean {
  return readStorage(PUSH_OPT_OUT_KEY) === "1";
}

// Standard base64url → Uint8Array conversion for applicationServerKey.
function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export function isPushSupported(): boolean {
  return typeof window !== "undefined"
    && "serviceWorker" in navigator
    && "PushManager" in window
    && "Notification" in window;
}

export async function setupPushSubscription(locale: string): Promise<boolean> {
  if (!isPushSupported() || Notification.permission !== "granted" || isPushOptedOut()) return false;
  if (activeSubscriptionPromise) return activeSubscriptionPromise;

  const attempt = (async () => {
    try {
      const configResponse = await fetch("/api/push/config");
      if (!configResponse.ok) return false;
      const { publicKey } = await configResponse.json() as { publicKey?: string };
      if (!publicKey || isPushOptedOut()) return false;

      const registration = await navigator.serviceWorker.ready;
      if (isPushOptedOut()) return false;
      let subscription = await registration.pushManager.getSubscription();
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        });
      }
      if (isPushOptedOut()) return false;

      const response = await fetch("/api/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subscription: subscription.toJSON(), locale }),
      });
      return response.ok;
    } catch {
      // Retry on the next trigger (e.g. the next permission grant) rather
      // than caching a transient failure forever.
      return false;
    }
  })();

  activeSubscriptionPromise = attempt;
  void attempt.then((ok) => {
    if (!ok && activeSubscriptionPromise === attempt) activeSubscriptionPromise = null;
  });
  return attempt;
}

export async function enablePushSubscription(locale: string): Promise<boolean> {
  writeStorage(PUSH_OPT_OUT_KEY, null);
  activeSubscriptionPromise = null;
  return setupPushSubscription(locale);
}

export async function disablePushSubscription(): Promise<void> {
  writeStorage(PUSH_OPT_OUT_KEY, "1");
  activeSubscriptionPromise = null;
  if (!isPushSupported()) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    if (!subscription) return;
    await fetch("/api/push/subscribe", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: subscription.endpoint }),
    }).catch(() => {});
    await subscription.unsubscribe().catch(() => {});
  } catch {
    // Opt-out is already persisted; any stale endpoint is pruned on 404/410.
  }
}
