"use client";

import { errorMessage } from "@/lib/errors";
import { useCallback, useEffect, useRef, useState } from "react";
import { isImeComposing } from "@/lib/ime";
import { useI18n } from "@/hooks/useI18n";
import { useAsyncAction } from "@/hooks/useAsyncAction";
import { readJsonOrThrow, requestJson } from "@/lib/fetch-json";
import { useConfirm } from "@/hooks/useConfirm";
import { DEFAULT_LLAMA_ROUTER_URL, LLAMA_CPP_PROVIDER_ID } from "@/lib/provider-listing";
import { localizeOAuthText, oauthInfoLink } from "@/lib/oauth-login-text";
import { ConfigButton, ConfigField } from "../SettingsUi";
import { Notice, SecretTextInput, TextInput } from "./fields";
import type { ApiKeyProvider, OAuthProvider } from "./types";

type OAuthLoginState =
  | { phase: "idle" }
  | { phase: "connecting" }
  // `message`/`placeholder`: the provider's paste prompt (`manual_code`) reusing the link's token.
  | { phase: "auth"; url: string; instructions: string | null; token: string; message: string | null; placeholder: string | null }
  | { phase: "device_code"; userCode: string; verificationUri: string; intervalSeconds: number | null; expiresInSeconds: number | null }
  | { phase: "prompt"; message: string; placeholder: string | null; token: string; allowEmpty: boolean }
  | { phase: "select"; message: string; options: { id: string; label: string }[]; token: string }
  | { phase: "progress"; message: string }
  | { phase: "success" }
  | { phase: "error"; message: string };

/** A provider notice (`info`); stays above later steps until the login ends, as in pi's login dialog. */
interface OAuthLoginNote {
  message: string;
  links: { url: string; label: string | null }[];
}

/** Auth routes describe providers from the same composed runtime as chat, which needs the cwd. */
function authCwdQuery(cwd: string | null): string {
  return cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
}

export function StatusPill({ tone, children }: { tone: "success" | "muted" | "danger"; children: React.ReactNode }) {
  return (
    <span className={`models-status is-${tone}`}>
      <span className="models-status-dot" aria-hidden="true" />
      {children}
    </span>
  );
}

// ── OAuth ─────────────────────────────────────────────────────────────────────

export function OAuthDetail({ provider, onRefresh, cwd }: {
  provider: OAuthProvider;
  onRefresh: () => void;
  cwd: string | null;
}) {
  const [loginState, setLoginState] = useState<OAuthLoginState>({ phase: "idle" });
  const [loginNotes, setLoginNotes] = useState<OAuthLoginNote[]>([]);
  const { t } = useI18n();
  const confirm = useConfirm();
  const [inputValue, setInputValue] = useState("");
  const eventSourceRef = useRef<EventSource | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // A sign-in link alone has no paste box: only flows that ask with a prompt take a pasted value.
  const pasting = loginState.phase === "prompt" || (loginState.phase === "auth" && loginState.message !== null);
  useEffect(() => {
    if (pasting) setTimeout(() => inputRef.current?.focus(), 50);
  }, [pasting]);

  // Reset state when provider changes
  useEffect(() => {
    setLoginState({ phase: "idle" });
    setLoginNotes([]);
    setInputValue("");
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
  }, [provider.id]);

  useEffect(() => {
    return () => { eventSourceRef.current?.close(); };
  }, []);

  const handleLogin = useCallback(() => {
    eventSourceRef.current?.close();
    setLoginState({ phase: "connecting" });
    setLoginNotes([]);
    setInputValue("");

    const es = new EventSource(`/api/auth/login/${encodeURIComponent(provider.id)}${authCwdQuery(cwd)}`);
    eventSourceRef.current = es;

    es.onmessage = (e) => {
      const data = JSON.parse(e.data) as {
        type: string; url?: string; instructions?: string | null;
        token?: string; message?: string; placeholder?: string | null; allowEmpty?: boolean;
        userCode?: string; verificationUri?: string; intervalSeconds?: number | null; expiresInSeconds?: number | null;
        options?: { id: string; label: string }[];
        links?: { url: string; label: string | null }[];
      };
      if (data.type === "auth") {
        setLoginState({ phase: "auth", url: data.url!, instructions: data.instructions ?? null, token: data.token!, message: null, placeholder: null });
        window.open(data.url!, "_blank", "noopener,noreferrer");
      } else if (data.type === "device_code") {
        setLoginState({
          phase: "device_code",
          userCode: data.userCode!,
          verificationUri: data.verificationUri!,
          intervalSeconds: data.intervalSeconds ?? null,
          expiresInSeconds: data.expiresInSeconds ?? null,
        });
        window.open(data.verificationUri!, "_blank", "noopener,noreferrer");
      } else if (data.type === "prompt_request") {
        const prompt = {
          message: data.message!,
          placeholder: data.placeholder ?? null,
          token: data.token!,
          allowEmpty: data.allowEmpty === true,
        };
        // The paste box for the sign-in link: keep the link (popups opened from SSE are often blocked).
        setLoginState((prev) => prev.phase === "auth" && prev.token === prompt.token
          ? { ...prev, message: prompt.message, placeholder: prompt.placeholder }
          : { phase: "prompt", ...prompt });
      } else if (data.type === "select_request") {
        setLoginState({ phase: "select", message: data.message!, options: data.options ?? [], token: data.token! });
      } else if (data.type === "info") {
        const note = { message: data.message!, links: data.links ?? [] };
        setLoginNotes((notes) => [...notes, note]);
      } else if (data.type === "progress") {
        setLoginState({ phase: "progress", message: data.message! });
      } else if (data.type === "success") {
        es.close();
        setLoginState({ phase: "success" });
        setLoginNotes([]);
        onRefresh();
      } else if (data.type === "error") {
        es.close();
        setLoginState({ phase: "error", message: data.message! });
      } else if (data.type === "cancelled") {
        es.close();
        setLoginState({ phase: "idle" });
        setLoginNotes([]);
      }
    };
    es.onerror = () => {
      es.close();
      setLoginState((prev) => prev.phase === "success" ? prev : { phase: "error", message: t("models.loginConnectionLost") });
    };
  }, [provider.id, onRefresh, cwd, t]);

  const handleLogout = useCallback(async () => {
    if (!(await confirm(t("models.disconnectConfirm", { name: provider.name }), { danger: true, confirmLabel: t("i18n.disconnect") }))) return;
    try {
      const res = await fetch(`/api/auth/logout/${encodeURIComponent(provider.id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd }),
      });
      await readJsonOrThrow(res);
      setLoginState({ phase: "idle" });
      setLoginNotes([]);
      onRefresh();
    } catch (e) {
      setLoginState({ phase: "error", message: errorMessage(e) });
    }
  }, [confirm, provider.id, provider.name, onRefresh, t, cwd]);

  const postLoginInput = useCallback(async (token: string, code: string, progress: string) => {
    setLoginState({ phase: "progress", message: progress });
    try {
      const res = await fetch(`/api/auth/login/${encodeURIComponent(provider.id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, code }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({})) as { error?: string };
        setLoginState({ phase: "error", message: d.error ?? `HTTP ${res.status}` });
        return;
      }
      setInputValue("");
      // Success path: SSE stream will emit "success" and update state
    } catch (e) {
      setLoginState({ phase: "error", message: errorMessage(e) });
    }
  }, [provider.id]);

  const allowEmptySubmit = loginState.phase === "prompt" && loginState.allowEmpty;
  const submitCode = (token: string, code: string) => {
    const trimmed = code.trim();
    if (!allowEmptySubmit && !trimmed) return;
    void postLoginInput(token, trimmed, t("models.loginVerifying"));
  };

  // pi's sign-ins speak English; lines Pi Web knows render in the user's locale.
  const piText = (text: string) => localizeOAuthText(text, t);
  const loginPageLink = (url: string) => (
    <p className="models-hint">
      {t("models.oauthBrowserNotOpened")}{" "}
      <a href={url} target="_blank" rel="noopener noreferrer" className="models-link">
        {t("models.oauthOpenLoginPage")}
      </a>
    </p>
  );

  const isWorking = loginState.phase === "connecting" || loginState.phase === "progress" ||
    loginState.phase === "auth" || loginState.phase === "device_code" ||
    loginState.phase === "prompt" || loginState.phase === "select";

  return (
    <div className="models-auth">
      <div className="models-auth-row">
        <div className="models-auth-copy">
          <strong>{t("models.oauthTitle")}</strong>
          <StatusPill tone={provider.loggedIn ? "success" : "muted"}>
            {provider.loggedIn ? t("i18n.connected") : t("i18n.notConnected")}
          </StatusPill>
        </div>
        <div className="models-auth-actions">
          {isWorking ? (
            <ConfigButton size="small" onClick={() => { eventSourceRef.current?.close(); setLoginState({ phase: "idle" }); setLoginNotes([]); }}>
              {t("i18n.cancel")}
            </ConfigButton>
          ) : (
            <>
              {provider.loggedIn && (
                <ConfigButton size="small" variant="ghost" className="models-danger-ghost" onClick={handleLogout}>{t("i18n.disconnect")}</ConfigButton>
              )}
              <ConfigButton size="small" variant={provider.loggedIn ? "secondary" : "primary"} onClick={handleLogin}>
                {provider.loggedIn ? t("i18n.relogin") : t("i18n.login")}
              </ConfigButton>
            </>
          )}
        </div>
      </div>

      {loginNotes.length > 0 && isWorking && (
        <div className="models-auth-flow">
          {loginNotes.map((note, index) => (
            <p key={index} className="models-muted">
              {piText(note.message)}
              {note.links.map((link, linkIndex) => {
                const href = oauthInfoLink(link.url);
                const label = link.label === null ? link.url : piText(link.label);
                return (
                  <span key={linkIndex}>
                    {" "}
                    {href ? <a href={href} target="_blank" rel="noopener noreferrer" className="models-link">{label}</a> : label}
                  </span>
                );
              })}
            </p>
          ))}
        </div>
      )}
      {loginState.phase === "connecting" && <p className="models-muted">{t("i18n.openingBrowser")}</p>}
      {loginState.phase === "select" && (
        <div className="models-auth-flow">
          <p className="models-muted">{piText(loginState.message)}</p>
          <div className="models-auth-options">
            {loginState.options.map((option) => (
              <ConfigButton
                key={option.id}
                className="models-auth-option"
                onClick={() => void postLoginInput(loginState.token, option.id, t("models.loginContinuing"))}
              >
                {piText(option.label)}
              </ConfigButton>
            ))}
          </div>
        </div>
      )}
      {loginState.phase === "auth" && !pasting && (
        <div className="models-auth-flow">
          <p className="models-muted">{t("models.oauthWaitBrowser")}</p>
          {loginPageLink(loginState.url)}
        </div>
      )}
      {pasting && (
        <div className="models-auth-flow">
          {loginState.phase === "auth" && loginPageLink(loginState.url)}
          <p className="models-muted">{piText(loginState.message ?? "")}</p>
          <div className="models-inline-form">
            <input
              ref={inputRef}
              className="models-input"
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !isImeComposing(e)) submitCode(loginState.token, inputValue); }}
              placeholder={loginState.placeholder ?? t("models.enterValue")}
            />
            <ConfigButton variant="primary" size="small" onClick={() => submitCode(loginState.token, inputValue)} disabled={!allowEmptySubmit && !inputValue.trim()}>
              {t("i18n.submit")}
            </ConfigButton>
          </div>
        </div>
      )}
      {loginState.phase === "device_code" && (
        <div className="models-auth-flow">
          <p className="models-muted">{t("models.deviceCodeHint")}</p>
          <div className="models-device-code">{loginState.userCode}</div>
          <p className="models-hint">
            <a href={loginState.verificationUri} target="_blank" rel="noopener noreferrer" className="models-link">
              {loginState.verificationUri}
            </a>
            {loginState.expiresInSeconds ? ` · ${t("models.deviceCodeExpires", { minutes: Math.ceil(loginState.expiresInSeconds / 60) })}` : ""}
          </p>
        </div>
      )}
      {loginState.phase === "progress" && <p className="models-muted">{piText(loginState.message)}</p>}
      {loginState.phase === "success" && <Notice tone="success">{t("i18n.connectedSuccessfully")}</Notice>}
      {loginState.phase === "error" && <Notice tone="danger">{loginState.message}</Notice>}
    </div>
  );
}

// ── API key ───────────────────────────────────────────────────────────────────

export function ApiKeyDetail({ provider, onRefresh, cwd }: {
  provider: ApiKeyProvider;
  onRefresh: () => void;
  cwd: string | null;
}) {
  const llama = provider.id === LLAMA_CPP_PROVIDER_ID;
  const [serverUrl, setServerUrl] = useState(provider.configured ? "" : DEFAULT_LLAMA_ROUTER_URL);
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const { busy: saveKey, run: save } = useAsyncAction(setError);
  const { busy: removeKey, run: remove } = useAsyncAction(setError);
  const saving = saveKey !== null;
  const removing = removeKey !== null;
  const url = `/api/auth/api-key/${encodeURIComponent(provider.id)}`;
  const [savedOk, setSavedOk] = useState(false);
  const { t } = useI18n();
  const confirm = useConfirm();
  const canSave = llama ? Boolean(serverUrl.trim()) : Boolean(apiKey.trim());

  // Reset state when provider changes
  useEffect(() => {
    setApiKey("");
    setError(null);
    setSavedOk(false);
  }, [provider.id]);

  useEffect(() => {
    setServerUrl(provider.configured ? "" : DEFAULT_LLAMA_ROUTER_URL);
  }, [provider.id, provider.configured]);

  const handleSave = async () => {
    if (!canSave || saving) return;
    setSavedOk(false);
    await save(true, async () => {
      const data = await requestJson<{ success?: boolean; catalog?: { completed: boolean } }>(url, "POST", {
        apiKey: apiKey.trim(), cwd, ...(llama ? { serverUrl: serverUrl.trim() } : {}),
      });
      setApiKey("");
      if (llama) setServerUrl("");
      if (llama && !data.catalog?.completed) setError(t("models.llamaCatalogUnavailable"));
      setSavedOk(true);
      setTimeout(() => setSavedOk(false), 2000);
      onRefresh();
    });
  };

  const handleRemove = async () => {
    if (!(await confirm(t("models.disconnectConfirm", { name: provider.displayName }), { danger: true, confirmLabel: t("i18n.disconnect") }))) return;
    await remove(true, async () => {
      await requestJson(url, "DELETE", { cwd });
      onRefresh();
    });
  };

  return (
    <div className="models-auth">
      <div className="models-auth-row">
        <div className="models-auth-copy">
          <strong>{llama ? provider.displayName : t("models.apiKeyTitle")}</strong>
          <StatusPill tone={provider.unresolved ? "danger" : provider.configured ? "success" : "muted"}>
            {provider.unresolved ? t("models.keyUnresolved") : provider.configured ? t("i18n.configured") : t("i18n.notConfigured")}
          </StatusPill>
        </div>
        {(provider.configured || provider.unresolved) && (
          <div className="models-auth-actions">
            <ConfigButton size="small" variant="ghost" className="models-danger-ghost" onClick={handleRemove} disabled={removing}>
              {removing ? t("i18n.removing") : t("i18n.disconnect")}
            </ConfigButton>
          </div>
        )}
      </div>

      {llama && (
        <ConfigField label={t("models.llamaRouterUrl")}>
          <TextInput value={serverUrl} onChange={setServerUrl} placeholder={DEFAULT_LLAMA_ROUTER_URL} />
        </ConfigField>
      )}
      <div className="models-inline-form">
        <SecretTextInput
          value={apiKey}
          onChange={setApiKey}
          onKeyDown={(e) => { if (e.key === "Enter" && !isImeComposing(e)) void handleSave(); }}
          placeholder={llama ? t("models.optionalApiKey") : provider.configured ? t("models.replaceKeyPlaceholder") : "sk-…"}
        />
        <ConfigButton
          variant="primary"
          size="small"
          onClick={handleSave}
          disabled={saving || !canSave || savedOk}
          className={savedOk ? "is-success" : undefined}
        >
          {savedOk ? t("i18n.saved") : saving ? t("i18n.saving") : llama ? t("models.llamaConnect") : provider.configured ? t("models.updateKey") : t("models.saveKey")}
        </ConfigButton>
      </div>

      {error && <Notice tone="danger">{error}</Notice>}
    </div>
  );
}
