import type { BlockingExtensionUiRequest, ExtensionUiRequest } from "./types";

interface WindowNotificationLike {
  onclick: Notification["onclick"];
  close: () => void;
}

interface ServiceWorkerRegistrationLike {
  getNotifications?: (filter: GetNotificationOptions) => Promise<Pick<Notification, "data">[]>;
  showNotification: (title: string, options?: NotificationOptions) => Promise<void>;
}

export interface BrowserNotificationEnvironment {
  createWindowNotification: (title: string, options?: NotificationOptions) => WindowNotificationLike;
  getServiceWorkerRegistration: (() => Promise<ServiceWorkerRegistrationLike | undefined>) | null;
  getIconUrl?: () => string;
}

export interface BrowserNotificationOptions {
  title: string;
  body: string;
  sessionUrl: string;
  onClick: () => void;
  tag?: string;
}

export type NotificationDelivery = "service-worker" | "window" | null;

const NOTIFICATION_ICON = "/icons/icon-192.png";

/**
 * Matches the server's custom app icon when set (from <link rel="apple-touch-icon">, which stays
 * a real icon URL rather than a badged favicon canvas), promoting 180 -> 192 so page notifications
 * share the same URL as Web Push and the manifest.
 */
export function resolveBrowserNotificationIcon(
  doc: Pick<Document, "querySelector"> | undefined = typeof document === "undefined" ? undefined : document,
  origin: string = typeof location === "undefined" ? "https://pi.local" : location.origin,
): string {
  const link = doc?.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]');
  const href = link?.getAttribute?.("href") ?? link?.href;
  if (!href) return NOTIFICATION_ICON;
  try {
    const parsed = new URL(href, origin);
    if (parsed.origin === origin && /^\/app-icons\/\d+\.png$/.test(parsed.pathname)) {
      return `/app-icons/192.png${parsed.search}`;
    }
  } catch {
    // Fall back to the stock icon if the link href is malformed.
  }
  return NOTIFICATION_ICON;
}

type DocumentAttentionState = Pick<Document, "visibilityState" | "hasFocus">;

export function shouldShowBrowserNotification(
  attentionState: DocumentAttentionState = document,
): boolean {
  return attentionState.visibilityState !== "visible" || !attentionState.hasFocus();
}

export function subscribeNotificationPermission(
  onChange: (permission: NotificationPermission) => void,
): () => void {
  if (typeof Notification === "undefined") return () => {};
  onChange(Notification.permission);

  const permissions = typeof navigator === "undefined" ? undefined : navigator.permissions;
  if (!permissions?.query) return () => {};

  let status: PermissionStatus | undefined;
  let cancelled = false;
  void permissions.query({ name: "notifications" }).then((permissionStatus) => {
    if (cancelled) return;
    status = permissionStatus;
    permissionStatus.onchange = () => onChange(Notification.permission);
  }).catch(() => {});

  return () => {
    cancelled = true;
    if (status) status.onchange = null;
  };
}

export function isBlockingExtensionUiRequest(
  request: ExtensionUiRequest,
): request is BlockingExtensionUiRequest {
  switch (request.method) {
    case "select":
    case "confirm":
    case "input":
    case "editor":
      return true;
    case "custom":
      return request.closed !== true;
    default:
      return false;
  }
}

export function claimExtensionAttentionNotification(
  request: ExtensionUiRequest,
  notifiedRequestIds: Set<string>,
): request is BlockingExtensionUiRequest {
  if (!isBlockingExtensionUiRequest(request) || notifiedRequestIds.has(request.id)) return false;
  notifiedRequestIds.add(request.id);
  return true;
}

function getBrowserEnvironment(): BrowserNotificationEnvironment {
  return {
    createWindowNotification: (title, options) => new Notification(title, options),
    getServiceWorkerRegistration: "serviceWorker" in navigator
      ? () => navigator.serviceWorker.getRegistration()
      : null,
    getIconUrl: () => resolveBrowserNotificationIcon(),
  };
}

export async function showBrowserNotification(
  options: BrowserNotificationOptions,
  environment: BrowserNotificationEnvironment = getBrowserEnvironment(),
): Promise<NotificationDelivery> {
  const icon = environment.getIconUrl?.() || NOTIFICATION_ICON;
  const notificationOptions: NotificationOptions = {
    body: options.body,
    icon,
    badge: icon,
    ...(options.tag ? { tag: options.tag, renotify: true } : {}),
  };

  if (environment.getServiceWorkerRegistration) {
    try {
      const registration = await environment.getServiceWorkerRegistration();
      if (registration) {
        const shownAt = Date.now();
        let renotify = true;
        if (options.tag) {
          try {
            const existing = await registration.getNotifications?.({ tag: options.tag });
            renotify = !existing?.some((notification) => {
              const previous = notification.data?.shownAt;
              return typeof previous === "number" && shownAt >= previous && shownAt - previous < 10000;
            });
          } catch {
            // A failed lookup must not prevent service-worker delivery.
          }
        }
        await registration.showNotification(options.title, {
          ...notificationOptions,
          ...(options.tag ? { renotify } : {}),
          data: { url: options.sessionUrl, shownAt },
        });
        return "service-worker";
      }
    } catch {
      // Fall back to a page notification where the constructor is supported.
    }
  }

  try {
    const notification = environment.createWindowNotification(options.title, notificationOptions);
    notification.onclick = () => {
      notification.close();
      options.onClick();
    };
    return "window";
  } catch {
    // Most mobile browsers expose Notification but require service-worker delivery.
    return null;
  }
}
