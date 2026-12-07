import { interpolateMessage } from "./i18n/format";
import type { MessageKey, Translate } from "./i18n/types";
import { enLocale } from "./i18n/messages/en";
import { zhCNLocale } from "./i18n/messages/zh-CN";
import type { Routine, RoutineRun } from "./routines";
import { ROUTINE_SKIP_KEYS, ROUTINE_STATUS_KEYS } from "./routine-summary";
import { PUSH_TTL_ALERT_SECONDS, PUSH_TTL_COMPLETION_SECONDS, sendNotification } from "./web-push";

// Design: docs/routines.md ("Notifications"). Every routine run notifies from here;
// rpc-manager skips its generic completion push while a routine run marker is active.

export type RoutineNoticeKind = "succeeded" | "failed" | "timed_out" | "skipped" | "paused" | "catch_up";

export interface RoutineNotice {
  routine: Pick<Routine, "id" | "name"> & { target?: Pick<Routine["target"], "kind"> };
  run: Pick<RoutineRun, "sessionId" | "skipReason" | "error" | "scheduledFor">;
  kind: RoutineNoticeKind;
}

const TITLE_KEY: Record<Exclude<RoutineNoticeKind, "succeeded">, MessageKey> = {
  failed: "push.routineFailed",
  timed_out: "push.routineTimedOut",
  skipped: "push.routineSkipped",
  paused: "push.routinePaused",
  catch_up: "push.routineCatchUp",
};

const ALERT_KINDS = new Set<RoutineNoticeKind>(["failed", "timed_out", "paused"]);

export function routineNoticeTtlSeconds(kind: RoutineNoticeKind): number {
  return ALERT_KINDS.has(kind) ? PUSH_TTL_ALERT_SECONDS : PUSH_TTL_COMPLETION_SECONDS;
}

/** The push for one routine event, in a subscriber's language (English unless zh-CN). */
export function routineNoticePayload(notice: RoutineNotice, locale: string): { title: string; body: string; url: string; tag: string } {
  const messages = locale === "zh-CN" ? zhCNLocale.messages : enLocale.messages;
  const t: Translate = (key, params) => interpolateMessage(messages[key] ?? enLocale.messages[key] ?? key, params);
  const { routine, run, kind } = notice;
  const title = kind === "succeeded" ? routine.name : t(TITLE_KEY[kind], { name: routine.name });
  const body = kind === "succeeded" ? t("i18n.taskFinished")
    : kind === "skipped" && run.skipReason ? t(ROUTINE_SKIP_KEYS[run.skipReason])
      : kind === "paused" ? t("push.routinePausedBody")
        : kind === "catch_up" ? t("push.routineCatchUpBody")
          : run.error || t(ROUTINE_STATUS_KEYS[kind]);
  // Continued chats share the session tag with in-page completion alerts so open desktop tabs
  // deduplicate cleanly; new-session runs and routine-level notices collapse onto one slot per routine.
  const useSessionTag = routine.target?.kind === "same_session"
    && Boolean(run.sessionId)
    && (kind === "succeeded" || kind === "failed");
  return {
    title,
    body,
    // A run with a chat opens it; otherwise the routine's page (docs/routines.md, URL state).
    url: run.sessionId && kind !== "skipped" ? `/?session=${encodeURIComponent(run.sessionId)}` : `/?routines=${encodeURIComponent(routine.id)}`,
    tag: useSessionTag ? `pi-session-complete:${run.sessionId}` : `pi-routine:${routine.id}`,
  };
}

/** Fire and forget: a failed push must never affect the run. */
export function notifyRoutine(notice: RoutineNotice): void {
  const { url, tag } = routineNoticePayload(notice, "en");
  void sendNotification((locale) => {
    const { title, body } = routineNoticePayload(notice, locale);
    return { title, body };
  }, url, tag, { ttlSeconds: routineNoticeTtlSeconds(notice.kind) }).catch((error) => {
    console.error("[pi-web] routine notification failed:", error instanceof Error ? error.message : error);
  });
}
