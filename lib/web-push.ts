import { createHash } from "crypto";
import { getGlobalSingleton } from "./server-singleton";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import webpush from "web-push";
import { notificationIconUrl } from "./app-identity";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { enLocale } from "./i18n/messages/en";
import { zhCNLocale } from "./i18n/messages/zh-CN";
import { getAgentDir } from "./session-reader";

export interface PushSubscriptionRecord {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  locale: string;
}

interface PushStateFile {
  vapidKeys: { publicKey: string; privateKey: string };
  subscriptions: PushSubscriptionRecord[];
}

export interface PushSendOptions {
  ttlSeconds?: number;
}

interface PushTransportOptions {
  TTL: number;
  urgency: "high";
  topic?: string;
}

interface WebPushEnvironment {
  send: (
    subscription: PushSubscriptionRecord,
    payload: string,
    vapidKeys: PushStateFile["vapidKeys"],
    options: PushTransportOptions,
  ) => Promise<void>;
  loadState: () => PushStateFile | null;
  saveState: (state: PushStateFile) => void;
  generateVapidKeys: () => PushStateFile["vapidKeys"];
  getNotificationIcon?: () => string | null;
}

export interface WebPushNotifier {
  getVapidPublicKey: () => string;
  addSubscription: (subscription: PushSubscriptionRecord) => void;
  removeSubscription: (endpoint: string) => void;
  /** `sessionName` titles the notification; without one it reads "Session complete". */
  notifySessionComplete: (sessionId: string, sessionName?: string) => Promise<void>;
  /** Any notification: text per subscriber locale, the page a click opens, a tag that replaces earlier ones. */
  notify: (
    build: (locale: string) => { title: string; body: string },
    url: string,
    tag: string,
    options?: PushSendOptions,
  ) => Promise<void>;
}

function stateFilePath(): string {
  return join(getAgentDir(), "web-push.json");
}

/**
 * VAPID subject must be a valid `mailto:` or `https:` URL. Apple's push
 * service rejects requests whose subject is not a syntactically valid URL
 * (e.g. the previously used `mailto:pi-web@localhost`, which Apple answers
 * with 403 BadJwtToken), so default to the project homepage and let operators
 * override it via PI_WEB_PUSH_SUBJECT.
 */
export function vapidSubject(): string {
  const configured = process.env.PI_WEB_PUSH_SUBJECT?.trim();
  if (configured) return configured;
  return "https://github.com/zhudatou630/pi-web";
}

// Ask the push service to deliver immediately. Lower urgencies let idle
// devices (especially iOS) defer delivery to an arbitrary later window.
// Short TTLs keep offline devices from bursting days-old completion notices on reconnect.
export const PUSH_TTL_COMPLETION_SECONDS = 3600;
export const PUSH_TTL_ALERT_SECONDS = 86400;
export const PUSH_OPTIONS = { TTL: PUSH_TTL_COMPLETION_SECONDS, urgency: "high" as const };

/** RFC 8030 §5.4 Topic header: ≤32 URL-safe chars so push services collapse queued notices. */
export function pushTopicForTag(tag: string): string {
  return createHash("sha256").update(tag).digest("base64url").slice(0, 32);
}

function getDefaultEnvironment(): WebPushEnvironment {
  return {
    async send(subscription, payload, vapidKeys, options) {
      await webpush.sendNotification(
        { endpoint: subscription.endpoint, keys: subscription.keys },
        payload,
        {
          vapidDetails: {
            subject: vapidSubject(),
            publicKey: vapidKeys.publicKey,
            privateKey: vapidKeys.privateKey,
          },
          TTL: options.TTL,
          urgency: options.urgency,
          ...(options.topic ? { topic: options.topic } : {}),
        },
      );
    },
    loadState() {
      const path = stateFilePath();
      if (!existsSync(path)) return null;
      try {
        return JSON.parse(readFileSync(path, "utf8")) as PushStateFile;
      } catch {
        return null;
      }
    },
    saveState(state) {
      const path = stateFilePath();
      mkdirSync(dirname(path), { recursive: true });
      writePrivateFileAtomicSync(path, JSON.stringify(state));
    },
    generateVapidKeys: () => webpush.generateVAPIDKeys(),
    getNotificationIcon: () => notificationIconUrl(),
  };
}

function pushStatusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("statusCode" in error)) return undefined;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return typeof statusCode === "number" ? statusCode : undefined;
}

/**
 * Locale lookup for push payloads. The browser reports its UI locale when it
 * subscribes; unknown locales fall back to English.
 */
export function localeText(locale: string, key: "sessionComplete" | "taskFinished"): string {
  if (locale === "zh-CN") {
    const message = zhCNLocale.messages[key === "sessionComplete" ? "i18n.sessionComplete" : "i18n.taskFinished"];
    if (message) return message;
  }
  const message = enLocale.messages[key === "sessionComplete" ? "i18n.sessionComplete" : "i18n.taskFinished"];
  return message ?? (key === "sessionComplete" ? "Session complete" : "Task finished.");
}

export function createWebPushNotifier(environment: WebPushEnvironment): WebPushNotifier {
  const state: PushStateFile = (() => {
    const loaded = environment.loadState();
    if (loaded?.vapidKeys?.publicKey && loaded.vapidKeys.privateKey) return loaded;
    return { vapidKeys: environment.generateVapidKeys(), subscriptions: [] };
  })();
  const saveState = () => {
    environment.saveState(state);
  };

  return {
    getVapidPublicKey() {
      saveState();
      return state.vapidKeys.publicKey;
    },
    addSubscription(subscription) {
      state.subscriptions = [
        ...state.subscriptions.filter((s) => s.endpoint !== subscription.endpoint),
        subscription,
      ];
      saveState();
    },
    removeSubscription(endpoint) {
      const next = state.subscriptions.filter((s) => s.endpoint !== endpoint);
      if (next.length === state.subscriptions.length) return;
      state.subscriptions = next;
      saveState();
    },
    async notifySessionComplete(sessionId, sessionName) {
      await this.notify((locale) => ({
        title: sessionName ?? localeText(locale, "sessionComplete"),
        body: localeText(locale, "taskFinished"),
      }), `/?session=${encodeURIComponent(sessionId)}`, `pi-session-complete:${sessionId}`);
    },
    async notify(build, url, tag, options) {
      if (state.subscriptions.length === 0) return;
      const sentAt = Date.now();
      const icon = environment.getNotificationIcon?.() || undefined;
      const topic = tag ? pushTopicForTag(tag) : undefined;
      const transportOptions: PushTransportOptions = {
        TTL: options?.ttlSeconds ?? PUSH_OPTIONS.TTL,
        urgency: PUSH_OPTIONS.urgency,
        ...(topic ? { topic } : {}),
      };
      let pruned = false;
      for (const subscription of [...state.subscriptions]) {
        try {
          await environment.send(
            subscription,
            JSON.stringify({ ...build(subscription.locale), url, tag, sentAt, ...(icon ? { icon } : {}) }),
            state.vapidKeys,
            transportOptions,
          );
        } catch (error) {
          const statusCode = pushStatusCode(error);
          if (statusCode === 404 || statusCode === 410) {
            state.subscriptions = state.subscriptions.filter((s) => s.endpoint !== subscription.endpoint);
            pruned = true;
          } else {
            console.error("[pi-web] push send failed:", statusCode ?? (error instanceof Error ? error.message : error));
          }
        }
      }
      if (pruned) saveState();
    },
  };
}

function getNotifier(): Promise<WebPushNotifier> {
  return getGlobalSingleton<Promise<WebPushNotifier>>("__piWebPushNotifier", () => Promise.resolve().then(() => createWebPushNotifier(getDefaultEnvironment())));
}

export function getVapidPublicKey(): Promise<string> {
  return getNotifier().then((notifier) => notifier.getVapidPublicKey());
}

export function addSubscription(subscription: PushSubscriptionRecord): Promise<void> {
  return getNotifier().then((notifier) => notifier.addSubscription(subscription));
}

export function removeSubscription(endpoint: string): Promise<void> {
  return getNotifier().then((notifier) => notifier.removeSubscription(endpoint));
}

export async function notifySessionComplete(sessionId: string, sessionName?: string): Promise<void> {
  const notifier = await getNotifier();
  await notifier.notifySessionComplete(sessionId, sessionName);
}

export async function sendNotification(
  build: (locale: string) => { title: string; body: string },
  url: string,
  tag: string,
  options?: PushSendOptions,
): Promise<void> {
  const notifier = await getNotifier();
  await notifier.notify(build, url, tag, options);
}
