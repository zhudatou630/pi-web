"use client";

import { errorMessage } from "@/lib/errors";
import { useCallback, useEffect, useRef, useState } from "react";
import { isImeComposing } from "@/lib/ime";
import { useI18n } from "@/hooks/useI18n";
import { useConfirm } from "@/hooks/useConfirm";
import { readJsonBody, requestJson } from "@/lib/fetch-json";
import { copyText } from "@/lib/clipboard";
import { ConfigButton } from "../SettingsUi";
import { ModelsDialog, Notice } from "./fields";
import { StatusPill } from "./AuthDetail";

interface AgyAuthStatus { signedIn: boolean; email?: string; version?: string }
interface AgyLoginStart { id: string; url: string }
/** 409 LOGIN_PENDING: another tab or device is waiting; `takeover` cancels only that flow. */
interface AgyLoginPending { code: "LOGIN_PENDING"; takeover: string }

const AUTH_URL = "/api/agy/auth";
/** The backend drops a pending sign-in after 10 minutes. */
const AGY_LOGIN_TIMEOUT_MS = 10 * 60_000;

async function postStart(body: Record<string, string>): Promise<AgyLoginStart | AgyLoginPending> {
  const response = await fetch(AUTH_URL, {
    method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await readJsonBody<Partial<AgyLoginStart & AgyLoginPending> & { error?: string }>(response);
  if (response.status === 409 && data.code === "LOGIN_PENDING" && data.takeover) return { code: data.code, takeover: data.takeover };
  if (!response.ok || data.error) throw new Error(data.error || `HTTP ${response.status}`);
  return data as AgyLoginStart;
}

/** `busy`: the code is being verified; the CLI cannot be cancelled mid-exchange. */
type Flow = { id: string; url: string; switching: boolean; expired: boolean; busy: boolean; error: string | null };

/** agy CLI sign-in: one global Google account shared by every agy session. */
export function AgyAuthDetail({ onRefresh }: { onRefresh: () => void }) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const [status, setStatus] = useState<AgyAuthStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"starting" | "signingOut" | "checking" | null>(null);
  const [flow, setFlow] = useState<Flow | null>(null);
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState(false);
  const flowIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  /** A submitted code is being exchanged: nothing may cancel that flow (unmount, timeout, Cancel). */
  const verifyingRef = useRef(false);
  const statusSeq = useRef(0);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  /** Status reads run the CLI and can be slow: only the newest reply lands. Keeps `error` if the read fails. */
  const loadStatus = useCallback(async (error: string | null = null) => {
    const seq = ++statusSeq.current;
    try {
      const next = await requestJson<AgyAuthStatus>(AUTH_URL);
      if (!mountedRef.current || seq !== statusSeq.current) return;
      setStatus(next);
      setStatusError(error);
    } catch (readError) {
      if (mountedRef.current && seq === statusSeq.current) setStatusError(error ?? errorMessage(readError));
    }
  }, []);

  /** After any login outcome: switch has already signed out, so re-read the real state and the model lists. */
  const settle = useCallback(async (error: string | null = null) => {
    setStatus(null);
    if (error) setStatusError(error);
    setBusy("checking");
    await loadStatus(error);
    if (!mountedRef.current) return;
    setBusy(null);
    onRefreshRef.current();
  }, [loadStatus]);

  useEffect(() => {
    mountedRef.current = true;
    void loadStatus();
    // A tab reload need not unmount React. Do not rely on this best-effort cleanup for recovery.
    const abandon = () => {
      if (!flowIdRef.current || verifyingRef.current) return;
      void fetch(AUTH_URL, {
        method: "POST", keepalive: true, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "cancel", id: flowIdRef.current }),
      }).catch(() => {});
    };
    window.addEventListener("pagehide", abandon);
    return () => {
      window.removeEventListener("pagehide", abandon);
      mountedRef.current = false;
      abandon();
    };
  }, [loadStatus]);

  const flowId = flow?.id;
  useEffect(() => {
    if (!flowId) return;
    // The server drops the flow itself; a code being verified gets its own reply.
    const timer = setTimeout(() => {
      if (flowIdRef.current !== flowId || verifyingRef.current) return;
      flowIdRef.current = null;
      setFlow((prev) => prev?.id === flowId ? { ...prev, expired: true } : prev);
      void settle();
    }, AGY_LOGIN_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [flowId, settle]);

  const closeFlow = () => {
    flowIdRef.current = null;
    setFlow(null);
    setCode("");
    setCopied(false);
  };

  const start = async (action: "login" | "switch") => {
    if (action === "switch" && !(await confirm(`${t("models.agySwitchConfirm")}\n${t("models.agyGlobalImpact")}`, { confirmLabel: t("models.agySwitch") }))) return;
    setBusy("starting");
    setStatusError(null);
    try {
      let data = await postStart({ action });
      if ("takeover" in data) {
        const takeOver = mountedRef.current && await confirm(t("models.agyLoginPendingConfirm"), { danger: true, confirmLabel: t("models.agyTakeOver") });
        if (!takeOver) {
          if (mountedRef.current) setBusy(null);
          return;
        }
        data = await postStart({ action, takeover: data.takeover });
        // The confirmed flow ended and a newer one started meanwhile: never replace it unasked.
        if ("takeover" in data) throw new Error(t("models.agyLoginPendingChanged"));
      }
      if (!mountedRef.current) {
        void requestJson(AUTH_URL, "POST", { action: "cancel", id: data.id }).catch(() => {});
        return;
      }
      flowIdRef.current = data.id;
      setCode("");
      setCopied(false);
      setFlow({ id: data.id, url: data.url, switching: action === "switch", expired: false, busy: false, error: null });
      setBusy(null);
    } catch (error) {
      if (mountedRef.current) void settle(errorMessage(error));
    }
  };

  const logout = async () => {
    if (!(await confirm(`${t("models.agyLogoutConfirm")}\n${t("models.agyGlobalImpact")}`, { danger: true, confirmLabel: t("models.agyLogout") }))) return;
    setBusy("signingOut");
    setStatusError(null);
    let error: string | null = null;
    try {
      await requestJson(AUTH_URL, "POST", { action: "logout" });
    } catch (logoutError) {
      error = errorMessage(logoutError);
    }
    if (mountedRef.current) await settle(error);
  };

  const cancel = async () => {
    if (!flow || flow.busy) return;
    const id = flowIdRef.current;
    closeFlow();
    setBusy("checking");
    let error: string | null = null;
    if (id) {
      try {
        await requestJson(AUTH_URL, "POST", { action: "cancel", id });
      } catch (cancelError) {
        error = errorMessage(cancelError);
      }
    }
    if (mountedRef.current) await settle(error);
  };

  const finish = async () => {
    const value = code.trim();
    if (!flow || !value || flow.busy || flow.expired) return;
    setFlow({ ...flow, busy: true, error: null });
    verifyingRef.current = true;
    let error: string | null = null;
    try {
      await requestJson(AUTH_URL, "POST", { action: "finish", id: flow.id, code: value });
    } catch (finishError) {
      error = errorMessage(finishError);
    } finally {
      verifyingRef.current = false;
    }
    if (!mountedRef.current) return;
    // Success or not, the CLI flow is over: a failed code cannot be retried on it.
    closeFlow();
    await settle(error);
  };

  const copyLink = () => {
    if (!flow) return;
    copyText(flow.url).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }, (error) => setFlow((prev) => prev ? { ...prev, error: errorMessage(error) } : prev));
  };

  return (
    <div className="models-auth">
      <div className="models-auth-row">
        <div className="models-auth-copy">
          <strong>{t("models.agyAccount")}</strong>
          {status ? (
            <StatusPill tone={status.signedIn ? "success" : "muted"}>
              {status.signedIn ? (status.email || t("i18n.connected")) : t("i18n.notConnected")}
            </StatusPill>
          ) : !statusError && busy !== "checking" && <span className="models-muted">{t("i18n.checking")}</span>}
          {busy === "checking" && <span className="models-muted">{t("i18n.checking")}</span>}
          {status?.version && <span className="models-hint">agy {status.version}</span>}
        </div>
        {(status || (statusError && busy !== "checking")) && (
          <div className="models-auth-actions">
            {status?.signedIn ? (
              <>
                <ConfigButton size="small" variant="ghost" className="models-danger-ghost" disabled={busy !== null} onClick={() => void logout()}>
                  {busy === "signingOut" ? t("models.agySigningOut") : t("models.agyLogout")}
                </ConfigButton>
                <ConfigButton size="small" disabled={busy !== null} onClick={() => void start("switch")}>
                  {busy === "starting" ? t("models.agyStarting") : t("models.agySwitch")}
                </ConfigButton>
              </>
            ) : (
              <ConfigButton size="small" variant="primary" disabled={busy !== null} onClick={() => void start("login")}>
                {busy === "starting" ? t("models.agyStarting") : t("i18n.login")}
              </ConfigButton>
            )}
          </div>
        )}
      </div>
      {statusError && (
        <Notice tone="danger" action={!status && <ConfigButton size="small" disabled={busy !== null} onClick={() => void settle()}>{t("i18n.retry")}</ConfigButton>}>
          {statusError}
        </Notice>
      )}

      {flow && (
        <ModelsDialog
          title={flow.switching ? t("models.agySwitchTitle") : t("models.agyLoginTitle")}
          description={t("models.agyLoginHint")}
          width={480}
          onClose={() => void cancel()}
          footer={(
            <div className="models-auth-actions agy-login-footer">
              <ConfigButton size="small" disabled={flow.busy} onClick={() => void cancel()}>{t("i18n.cancel")}</ConfigButton>
              <ConfigButton size="small" variant="primary" disabled={flow.busy || flow.expired || !code.trim()} onClick={() => void finish()}>
                {flow.busy ? t("models.loginVerifying") : t("i18n.submit")}
              </ConfigButton>
            </div>
          )}
        >
          <div className="models-auth-flow agy-login-flow">
            <div className="models-auth-actions">
              <ConfigButton size="small" variant="primary" disabled={flow.expired} onClick={() => window.open(flow.url, "_blank", "noopener,noreferrer")}>
                {t("models.agyOpenGoogle")}
              </ConfigButton>
              <ConfigButton size="small" disabled={flow.expired} onClick={copyLink}>
                {copied ? t("i18n.copied") : t("models.agyCopyLink")}
              </ConfigButton>
            </div>
            <p className="models-muted">{t("models.agyPasteHint")}</p>
            <input
              className="models-input"
              value={code}
              disabled={flow.busy || flow.expired}
              onChange={(e) => setCode(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !isImeComposing(e)) void finish(); }}
              placeholder={t("models.agyPastePlaceholder")}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              aria-label={t("models.agyPastePlaceholder")}
            />
            {flow.expired
              ? <Notice tone="warning">{t("models.agyLoginExpired")}</Notice>
              : <p className="models-hint">{t("models.agyLoginTimeout", { minutes: AGY_LOGIN_TIMEOUT_MS / 60_000 })}</p>}
            {flow.error && <Notice tone="danger">{flow.error}</Notice>}
          </div>
        </ModelsDialog>
      )}
    </div>
  );
}
