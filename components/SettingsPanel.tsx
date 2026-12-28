"use client";

import { useCachedResource } from "@/hooks/useCachedResource";
import { useAsyncAction } from "@/hooks/useAsyncAction";
import { requestJson } from "@/lib/fetch-json";
import { errorMessage } from "@/lib/errors";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useConfirm } from "@/hooks/useConfirm";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useTheme, type ThemePreference } from "@/hooks/useTheme";
import { useFontScheme, type FontScheme } from "@/hooks/useFontScheme";
import {
  CHAT_CONTENT_WIDTH_DEFAULT,
  CHAT_CONTENT_WIDTH_MAX,
  CHAT_CONTENT_WIDTH_MIN,
  CHAT_CONTENT_FONT_SIZE_DEFAULT,
  CHAT_CONTENT_FONT_SIZE_MAX,
  CHAT_CONTENT_FONT_SIZE_MIN,
  useChatAppearance,
} from "@/hooks/useChatAppearance";
import { sendAgentCommand } from "@/lib/agent-client";
import { clearAllDrafts } from "@/lib/draft-store";
import { SETTINGS_BUILTIN_TOOLS } from "@/lib/tool-presets";
import type { ShellToolSettingsResponse } from "@/lib/api-types";
import { prefetchSettings, revalidateSettings, settingsUrls } from "@/lib/settings-cache";
import {
  setLastSettingsSection,
  type SettingsSection,
} from "@/lib/settings-navigation";
import {
  isAutoSessionTitleEnabled,
  setAutoSessionTitleEnabled,
} from "@/lib/auto-session-title-preference";
import { effectiveSendKey, getStoredSendKey, setSendKey, type SendKey } from "@/lib/send-key-preference";
import {
  isThinkingExpandedByDefault,
  setThinkingExpandedByDefault,
} from "@/lib/thinking-expansion-preference";
import { isExportImageFooterEnabled, setExportImageFooterEnabled } from "@/lib/message-image";
import {
  isSidebarSingleProject,
  setSidebarSingleProject,
} from "@/lib/sidebar-single-project-preference";
import { SettingsResetButton } from "./SettingsScope";
import { ModelsConfig } from "./ModelsConfig";
import { SkillsConfig } from "./SkillsConfig";
import { AgentsConfig } from "./AgentsConfig";
import { PluginsConfig } from "./PluginsConfig";
import { ProjectConfig } from "./ProjectConfig";
import { McpConfig } from "./McpConfig";
import { ModalDialog } from "./ModalDialog";
import { ImagesConfig } from "./ImagesConfig";
import { UsageStats } from "./UsageStats";
import { subscribeNotificationPermission } from "@/lib/browser-notifications";
import {
  disablePushSubscription,
  enablePushSubscription,
  isPushOptedOut,
  isPushSupported,
  setupPushSubscription,
} from "@/lib/push-client";
import { AppUpdateNotice } from "./AppUpdateNotice";
import { AppIdentityRows } from "./AppIdentityRows";
import { SettingsMessage, ConfigButton, SettingsSegmented, SwitchRow, SettingsGroup, SettingsRow } from "./SettingsUi";
import { SubagentIcon } from "./SubagentIcon";

interface Props {
  cwd: string | null;
  sessionId: string | null;
  initialSection: SettingsSection;
  onClose: () => void;
  onSessionReloaded: () => void;
  onModelsChanged: () => void;
  quoteSelectionEnabled: boolean;
  onQuoteSelectionChange: (enabled: boolean) => void;
  soundEnabled: boolean;
  onSoundToggle: () => void;
}

const SECTION_ICON_PATHS: Record<Exclude<SettingsSection, "agents">, ReactNode> = {
  general: <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6" />,
  models: <><rect x="4" y="4" width="16" height="16" /><rect x="9" y="9" width="6" height="6" /><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3" /></>,
  images: <><rect x="3" y="3" width="18" height="18" /><circle cx="9" cy="9" r="2" /><path d="m21 15-4.5-4.5L6 21" /></>,
  skills: <path d="M12 6v14M12 6l-2-2H2v14h8l2 2 2-2h8V4h-8Z" />,
  plugins: <path d="M12 22v-5M9 8V2M15 8V2M6 8h12v9H6Z" />,
  mcp: <><rect x="2" y="2" width="20" height="8" /><rect x="2" y="14" width="20" height="8" /><path d="M6 6h.01M6 18h.01" /></>,
  project: <path d="M2 3h7l2 3h11v14H2Z" />,
  usage: <path d="M3 3v18h18M18 17V9M13 17V5M8 17v-3" />,
};

function SectionIcon({ section }: { section: SettingsSection }) {
  if (section === "agents") return <SubagentIcon size={15} />;
  return <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true" className="settings-nav-icon">{SECTION_ICON_PATHS[section]}</svg>;
}

function ThemeIcon({ preference }: { preference: ThemePreference }) {
  if (preference === "light") {
    return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="square" aria-hidden="true" className="settings-theme-icon"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.42-1.41M17.66 6.34l1.41-1.41" /></svg>;
  }
  if (preference === "dark") {
    return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true" className="settings-theme-icon"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z" /></svg>;
  }
  return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true" className="settings-theme-icon"><rect x="3" y="4" width="18" height="13" /><path d="M8 21h8M12 17v4" /></svg>;
}

const SEND_KEY_OPTIONS: { value: SendKey; label: string }[] = [
  { value: "enter", label: "Enter" },
  { value: "shiftEnter", label: "Shift+Enter" },
  { value: "ctrlEnter", label: "Ctrl/Cmd+Enter" },
];

function GeneralSettings({ sessionId, onSessionReloaded, quoteSelectionEnabled, onQuoteSelectionChange, soundEnabled, onSoundToggle }: Pick<Props, "sessionId" | "onSessionReloaded" | "quoteSelectionEnabled" | "onQuoteSelectionChange" | "soundEnabled" | "onSoundToggle">) {
  const { locale, setLocale, supportedLocales, t } = useI18n();
  const { preference, setThemePreference } = useTheme();
  const { scheme: fontScheme, setFontScheme } = useFontScheme();
  const { width: chatContentWidth, setWidth: setChatContentWidth, fontSize, setFontSize } = useChatAppearance();
  const { data: shellSettings, setData: setShellSettings, error: shellError, setError: setShellError } = useCachedResource<ShellToolSettingsResponse>(settingsUrls.toolSettings);
  const { busy: shellSavingKey, run: saveShell } = useAsyncAction(setShellError);
  const shellSaving = shellSavingKey !== null;
  // Projects may override the global routines tools default.
  const [routinesEnabled, setRoutinesEnabled] = useState<boolean | null>(null);
  const [routinesError, setRoutinesError] = useState<string | null>(null);
  const { busy: routinesSavingKey, run: saveRoutines } = useAsyncAction(setRoutinesError);
  const routinesSaving = routinesSavingKey !== null;
  const [thinkingExpanded, setThinkingExpanded] = useState(false);
  const [exportImageFooter, setExportImageFooter] = useState(false);
  const [autoSessionTitle, setAutoSessionTitle] = useState(true);
  const [singleProject, setSingleProject] = useState(false);
  const isMobile = useIsMobile();
  // Shows the mode in effect, never a default the keys ignore (a phone without a choice uses Ctrl/Cmd+Enter).
  const [storedSendKey, setStoredSendKey] = useState<SendKey | null>(null);
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermission | null>(null);
  const [pushSupported, setPushSupported] = useState(false);
  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushError, setPushError] = useState<string | null>(null);
  const { data: webAuth } = useCachedResource<{ enabled?: boolean }>(settingsUrls.webAuth);
  const webAuthEnabled = webAuth?.enabled === true;
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState("");

  useEffect(() => {
    setThinkingExpanded(isThinkingExpandedByDefault());
    setExportImageFooter(isExportImageFooterEnabled());
    setAutoSessionTitle(isAutoSessionTitleEnabled());
    setSingleProject(isSidebarSingleProject());
    setStoredSendKey(getStoredSendKey());
  }, []);
  useEffect(() => subscribeNotificationPermission(setNotificationPermission), []);
  useEffect(() => {
    const supported = isPushSupported();
    setPushSupported(supported);
    if (!supported || notificationPermission !== "granted" || isPushOptedOut()) {
      setPushEnabled(false);
      return;
    }
    let cancelled = false;
    // Reflect server-synced registration rather than local PushManager state alone;
    // reuses AppShell's cached promise when already subscribed.
    void setupPushSubscription(locale).then((ok) => {
      if (!cancelled) setPushEnabled(ok);
    });
    return () => { cancelled = true; };
  }, [notificationPermission, locale]);
  const themeOptions: { id: ThemePreference; label: string }[] = [
    { id: "light", label: t("settings.themeLight") },
    { id: "dark", label: t("settings.themeDark") },
    { id: "auto", label: t("settings.themeSystem") },
  ];
  const fontSchemeOptions: { id: FontScheme; label: string }[] = [
    { id: "system", label: t("settings.fontSchemeSystem") },
    { id: "sarasa", label: t("settings.fontSchemeSarasa") },
    { id: "wenkai", label: t("settings.fontSchemeWenkai") },
  ];

  useEffect(() => {
    void fetch("/api/routines/settings", { cache: "no-store" })
      .then((response) => response.json() as Promise<{ enabled?: unknown }>)
      .then((data) => { if (typeof data.enabled === "boolean") setRoutinesEnabled(data.enabled); })
      .catch(() => {});
  }, []);

  const toggleRoutines = (enabled: boolean) => saveRoutines(true, async () => {
    const data = await requestJson<{ enabled: boolean }>("/api/routines/settings", "PUT", { enabled }, data => typeof data?.enabled === "boolean");
    setRoutinesEnabled(data.enabled);
  });

  const togglePowerShell = (enabled: boolean) => saveShell(true, async () => {
    setShellSettings(await requestJson<ShellToolSettingsResponse>(settingsUrls.toolSettings, "PUT", { enabled }));
    if (sessionId) {
      await sendAgentCommand(sessionId, { type: "reload" });
      onSessionReloaded();
    }
  });

  const toggleBuiltinTool = async (name: string, enabled: boolean) => {
    if (!shellSettings || shellSaving) return;
    await saveShell(true, async () => {
      const builtinTools = enabled ? [...shellSettings.builtinTools, name] : shellSettings.builtinTools.filter((tool) => tool !== name);
      setShellSettings(await requestJson<ShellToolSettingsResponse>(settingsUrls.toolSettings, "PUT", { builtinTools }));
    });
  };

  const togglePush = async (enabled: boolean) => {
    if (pushBusy) return;
    setPushBusy(true);
    setPushError(null);
    try {
      if (!enabled) {
        await disablePushSubscription();
        setPushEnabled(false);
        return;
      }
      if (typeof window === "undefined" || !("Notification" in window) || !isPushSupported()) {
        throw new Error("unsupported or not permitted");
      }
      const permission = Notification.permission === "default"
        ? await Notification.requestPermission()
        : Notification.permission;
      if (permission !== "granted") {
        setNotificationPermission(permission);
        throw new Error("unsupported or not permitted");
      }
      // Start the attempt before updating permission so the sync effect joins this same promise.
      const pending = enablePushSubscription(locale);
      setNotificationPermission(permission);
      const ok = await pending;
      if (!ok) throw new Error("unsupported or not permitted");
      setPushEnabled(true);
    } catch (cause) {
      setPushError(`${t("settings.pushRegisterFailed")} ${errorMessage(cause)}`);
    } finally {
      setPushBusy(false);
    }
  };

  const logOut = async () => {
    setLoggingOut(true);
    setLogoutError("");
    try {
      const response = await fetch("/api/web-auth", { method: "DELETE" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      clearAllDrafts();
      // Draft tab titles are cut from drafts too: leave none of this tab's chat state behind.
      try { window.sessionStorage.clear(); } catch { /* Browser storage is optional. */ }
      window.location.replace("/login");
    } catch {
      setLogoutError(t("auth.logoutFailed"));
    } finally {
      setLoggingOut(false);
    }
  };

  const rangeControl = (id: string, value: number, min: number, max: number, step: number, fallback: number, resetLabel: string, onChange: (value: number) => void) => (
    <div className="settings-range">
      <input id={id} type="range" min={min} max={max} step={step} value={value} onChange={(event) => onChange(Number(event.target.value))} />
      <output htmlFor={id}>{value}px</output>
      <SettingsResetButton label={resetLabel} disabled={value === fallback} onClick={() => onChange(fallback)} />
    </div>
  );

  return (
    <div className="settings-page">
      <SettingsGroup title={t("settings.appearance")}>
        <SettingsRow label={t("settings.theme")} stacked>
          <SettingsSegmented label={t("settings.theme")} value={preference} onChange={setThemePreference}
            options={themeOptions.map(({ id, label }) => ({ value: id, label: <><ThemeIcon preference={id} /><span className="settings-segmented-label">{label}</span></> }))} />
        </SettingsRow>
        <SettingsRow label={t("settings.fontScheme")} stacked>
          <SettingsSegmented label={t("settings.fontScheme")} value={fontScheme} onChange={setFontScheme}
            options={fontSchemeOptions.map(({ id, label }) => ({ value: id, label: <span className="settings-segmented-label">{label}</span> }))} />
        </SettingsRow>
        <SettingsRow label={t("common.language")} stacked>
          <SettingsSegmented label={t("common.language")} value={locale} onChange={(id) => setLocale(id as typeof locale)}
            options={supportedLocales.map(({ id, label }) => ({ value: id, label: <span className="settings-segmented-label">{label}</span> }))} />
        </SettingsRow>
        <SettingsRow label={t("settings.chatContentWidth")} htmlFor="settings-chat-content-width" stacked>
          {rangeControl("settings-chat-content-width", chatContentWidth, CHAT_CONTENT_WIDTH_MIN, CHAT_CONTENT_WIDTH_MAX, 10, CHAT_CONTENT_WIDTH_DEFAULT, t("settings.resetChatContentWidth"), setChatContentWidth)}
        </SettingsRow>
        <SettingsRow label={t("settings.chatContentFontSize")} htmlFor="settings-chat-content-font-size" stacked>
          {rangeControl("settings-chat-content-font-size", fontSize, CHAT_CONTENT_FONT_SIZE_MIN, CHAT_CONTENT_FONT_SIZE_MAX, 1, CHAT_CONTENT_FONT_SIZE_DEFAULT, t("settings.resetChatContentFontSize"), setFontSize)}
        </SettingsRow>
        <SwitchRow label={t("settings.thinkingExpandedDefault")} checked={thinkingExpanded} onChange={(enabled) => {
          setThinkingExpandedByDefault(enabled);
          setThinkingExpanded(enabled);
        }} />
        <SwitchRow label={t("settings.exportImageFooter")} checked={exportImageFooter} onChange={(enabled) => {
          setExportImageFooterEnabled(enabled);
          setExportImageFooter(enabled);
        }} />
        <AppIdentityRows />
      </SettingsGroup>

      <SettingsGroup title={t("settings.chat")}>
        <SettingsRow label={t("settings.sendKey")} stacked>
          <SettingsSegmented label={t("settings.sendKey")} value={effectiveSendKey(storedSendKey, isMobile)} onChange={(key) => {
            setSendKey(key);
            setStoredSendKey(key);
          }} options={SEND_KEY_OPTIONS} />
        </SettingsRow>
        <SwitchRow label={t("settings.autoSessionTitle")} checked={autoSessionTitle} onChange={(enabled) => {
          setAutoSessionTitleEnabled(enabled);
          setAutoSessionTitle(enabled);
        }} />
        <SwitchRow label={t("settings.quoteSelection")} checked={quoteSelectionEnabled} onChange={onQuoteSelectionChange} />
        <SwitchRow label={t("settings.sidebarSingleProject")} checked={singleProject} onChange={(enabled) => {
          setSidebarSingleProject(enabled);
          setSingleProject(enabled);
        }} />
        {routinesEnabled !== null && (
          <SwitchRow checked={routinesEnabled} loading={routinesSaving} label={t("settings.routines")} onChange={(enabled) => void toggleRoutines(enabled)} />
        )}
        {routinesError && <SettingsMessage>{routinesError}</SettingsMessage>}
        {shellSettings?.builtinTools && (
          <SettingsRow label={t("settings.builtinTools")} stacked>
            <div className="settings-checkbox-grid" role="group" aria-label={t("settings.builtinTools")}>
              {SETTINGS_BUILTIN_TOOLS.map((name) => (
                <label className="settings-checkbox" key={name}>
                  <input type="checkbox" checked={shellSettings.builtinTools.includes(name)} disabled={shellSaving}
                    onChange={(event) => void toggleBuiltinTool(name, event.target.checked)} />
                  {name === "bash" && shellSettings.powerShellEnabled ? "powershell" : name}
                </label>
              ))}
            </div>
          </SettingsRow>
        )}
        {shellSettings?.isWindows && (
          <SwitchRow checked={shellSettings.powerShellEnabled} loading={shellSaving} label={t("settings.usePowerShell")}
            onChange={(enabled) => void togglePowerShell(enabled)} />
        )}
        {shellError && <SettingsMessage>{shellError}</SettingsMessage>}
      </SettingsGroup>

      <SettingsGroup title={t("settings.notifications")}>
        <SwitchRow label={t("settings.completionSound")} checked={soundEnabled} onChange={onSoundToggle} />
        {notificationPermission && (
          <SettingsRow label={t("settings.browserNotifications")}>
            {notificationPermission === "granted" ? (
              <span className="settings-row-status">{t("settings.browserNotificationsOn")}</span>
            ) : notificationPermission === "denied" ? (
              <span className="settings-row-status">{t("settings.browserNotificationsBlocked")}</span>
            ) : (
              <ConfigButton size="small" onClick={() => void Notification.requestPermission().then(setNotificationPermission)}>
                {t("settings.browserNotificationsEnable")}
              </ConfigButton>
            )}
          </SettingsRow>
        )}
        <SwitchRow
          label={t("settings.pushPermission")}
          checked={pushEnabled}
          disabled={!pushSupported || notificationPermission === "denied"}
          loading={pushBusy}
          onChange={(enabled) => void togglePush(enabled)}
        />
        {pushError && <SettingsMessage>{pushError}</SettingsMessage>}
      </SettingsGroup>

      <SettingsGroup title={t("settings.about")}>
        <AppUpdateNotice showCurrentVersion />
        {webAuthEnabled && (
          <SettingsRow label={t("auth.logOut")}>
            <ConfigButton size="small" variant="danger" disabled={loggingOut} onClick={() => void logOut()}>
              {loggingOut ? t("auth.loggingOut") : t("auth.logOut")}
            </ConfigButton>
          </SettingsRow>
        )}
        {logoutError && <SettingsMessage>{logoutError}</SettingsMessage>}
      </SettingsGroup>
    </div>
  );
}

export function SettingsPanel({ cwd, sessionId, initialSection, onClose, onSessionReloaded, onModelsChanged, quoteSelectionEnabled, onQuoteSelectionChange, soundEnabled, onSoundToggle }: Props) {
  const { t } = useI18n();
  const [section, setSection] = useState<SettingsSection>(initialSection);
  // Agents, Images, Skills, Plugins, MCP, and Project show each other's state (global switches, project
  // overrides, the sub-agent project switch). A page bumps its own version on a change and is
  // keyed by the others', so the mounted pages refetch without losing the one being edited.
  const [versions, setVersions] = useState({ agents: 0, images: 0, skills: 0, plugins: 0, mcp: 0, project: 0 });
  const bump = useCallback((page: keyof typeof versions) => setVersions((v) => ({ ...v, [page]: v[page] + 1 })), []);
  const handleAgentsChanged = useCallback(() => bump("agents"), [bump]);
  const handleImagesChanged = useCallback(() => bump("images"), [bump]);
  const handleSkillsChanged = useCallback(() => bump("skills"), [bump]);
  const handlePluginsChanged = useCallback(() => bump("plugins"), [bump]);
  const handleMcpChanged = useCallback(() => bump("mcp"), [bump]);
  const handleProjectResourcesChanged = useCallback(() => bump("project"), [bump]);
  // The Project page links a manual-only skill to its Skills detail page.
  const [skillToOpen, setSkillToOpen] = useState<string | null>(null);
  const clearSkillToOpen = useCallback(() => setSkillToOpen(null), []);
  const keyWithout = (page: keyof typeof versions) =>
    `${cwd}:${Object.entries(versions).filter(([name]) => name !== page).map(([, v]) => v).join(":")}`;
  // Narrow screens show one page at a time: the section list, then the section.
  const [pane, setPane] = useState<"nav" | "section">("nav");
  // Panes only animate after a switch; on first open the dialog itself animates.
  const [paneSwitched, setPaneSwitched] = useState(false);
  const isMobile = useIsMobile();
  const [mountedSections, setMountedSections] = useState<ReadonlySet<SettingsSection>>(
    () => new Set([section]),
  );
  const navGroups: { label: string; sections: { id: SettingsSection; label: string; requiresProject: boolean }[] }[] = [
    { label: t("settings.title"), sections: [
      { id: "general", label: t("settings.general"), requiresProject: false },
      { id: "usage", label: t("settings.usage"), requiresProject: false },
    ] },
    { label: t("settings.navAgent"), sections: [
      { id: "models", label: t("common.models"), requiresProject: false },
      { id: "agents", label: t("common.agents"), requiresProject: true },
      { id: "images", label: t("settings.images"), requiresProject: false },
      { id: "skills", label: t("common.skills"), requiresProject: true },
      { id: "plugins", label: t("common.plugins"), requiresProject: true },
      { id: "mcp", label: t("settings.mcp"), requiresProject: false },
      { id: "project", label: t("project.title"), requiresProject: true },
    ] },
  ];
  const sections = navGroups.flatMap((group) => group.sections);

  // Unsaved models.json edits live only in the Models section; closing drops them.
  const modelsDirtyRef = useRef(false);
  const handleModelsDirty = useCallback((dirty: boolean) => { modelsDirtyRef.current = dirty; }, []);
  const confirm = useConfirm();
  const requestClose = useCallback(() => {
    if (!modelsDirtyRef.current) {
      onClose();
      return;
    }
    void confirm(t("models.discardConfirm"), { danger: true, confirmLabel: t("common.discard"), cancelLabel: t("common.keepEditing") }).then((ok) => { if (ok) onClose(); });
  }, [confirm, onClose, t]);

  useEffect(() => setLastSettingsSection(initialSection), [initialSection]);
  // Sections not visited yet load in the background, so switching to them paints at once.
  useEffect(() => prefetchSettings(cwd), [cwd]);
  useEffect(() => revalidateSettings, []);

  useEffect(() => {
    if (cwd || (section !== "skills" && section !== "agents" && section !== "plugins" && section !== "project")) return;
    setSection("general");
    setMountedSections((current) => new Set(current).add("general"));
    setLastSettingsSection("general");
  }, [cwd, section]);

  const activateSection = (nextSection: SettingsSection) => {
    setMountedSections((current) => new Set(current).add(nextSection));
    setSection(nextSection);
    setLastSettingsSection(nextSection);
    setPane("section");
    setPaneSwitched(true);
  };
  const sectionLabel = sections.find((item) => item.id === section)?.label;
  const mainRef = useRef<HTMLElement>(null);
  // One back button on phones: it leaves a section's detail page before the section itself.
  // ponytail: reaches into the section's DOM for its own back link; lift page state up if sections grow more levels.
  const goBack = () => {
    const innerBack = mainRef.current?.querySelector<HTMLButtonElement>(
      ".settings-section-host:not([hidden]) [data-settings-back]",
    );
    if (innerBack) innerBack.click();
    else {
      setPane("nav");
      setPaneSwitched(true);
    }
  };

  const sectionHost = (id: SettingsSection, content: ReactNode) => mountedSections.has(id) ? (
    <div
      key={id}
      hidden={section !== id}
      className="settings-section-host"
    >
      {content}
    </div>
  ) : null;

  return (
    // On a phone a close request (Android back) goes up one level, as the header's Back does.
    <ModalDialog aria-label={t("settings.title")} className="settings-dialog-backdrop" onClose={isMobile && pane === "section" ? goBack : requestClose}>
      <div className="settings-dialog-surface" data-pane={pane} data-switched={paneSwitched ? "true" : undefined}>
        <nav aria-label={t("settings.title")} className="settings-nav">
          <strong className="settings-nav-title">{t("settings.title")}</strong>
          {navGroups.map((group) => (
            <div key={group.label} role="group" aria-label={group.label} className="settings-nav-group">
              <span className="settings-nav-group-label">{group.label}</span>
              {group.sections.map((item) => {
                const disabled = item.requiresProject && !cwd;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="settings-nav-item"
                    disabled={disabled}
                    title={disabled ? t("settings.projectRequired") : undefined}
                    aria-current={section === item.id ? "page" : undefined}
                    onClick={() => activateSection(item.id)}
                  >
                    <SectionIcon section={item.id} />
                    <span className="settings-nav-label">{item.label}</span>
                    <svg className="settings-nav-chevron" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        <div className="settings-dialog-content">
          <div className="settings-dialog-header">
            <button type="button" className="settings-nav-back" onClick={goBack} aria-label={t("i18n.back")}>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>
            </button>
            <strong className="settings-dialog-title">{sectionLabel}</strong>
          </div>

          <main ref={mainRef} className="settings-dialog-main">
            {sectionHost("general", <GeneralSettings sessionId={sessionId} onSessionReloaded={onSessionReloaded} quoteSelectionEnabled={quoteSelectionEnabled} onQuoteSelectionChange={onQuoteSelectionChange} soundEnabled={soundEnabled} onSoundToggle={onSoundToggle} />)}
            {sectionHost("models", <ModelsConfig cwd={cwd} onModelsChanged={onModelsChanged} onDirtyChange={handleModelsDirty} />)}
            {cwd && sectionHost("agents", <AgentsConfig key={keyWithout("agents")} cwd={cwd} sessionId={sessionId} onReloaded={onSessionReloaded} onChanged={handleAgentsChanged} />)}
            {sectionHost("images", <ImagesConfig key={keyWithout("images")} cwd={cwd} sessionId={sessionId} onReloaded={onSessionReloaded} onChanged={handleImagesChanged} />)}
            {cwd && sectionHost("skills", <SkillsConfig key={keyWithout("skills")} cwd={cwd} sessionId={sessionId} onReloaded={onSessionReloaded} onChanged={handleSkillsChanged} openSkill={skillToOpen} onOpenSkillHandled={clearSkillToOpen} />)}
            {cwd && sectionHost("plugins", <PluginsConfig key={keyWithout("plugins")} cwd={cwd} sessionId={sessionId} onReloaded={onSessionReloaded} onChanged={handlePluginsChanged} />)}
            {sectionHost("mcp", <McpConfig key={keyWithout("mcp")} cwd={cwd} sessionId={sessionId} onReloaded={onSessionReloaded} onChanged={handleMcpChanged} />)}
            {cwd && sectionHost("project", <ProjectConfig key={keyWithout("project")} cwd={cwd} sessionId={sessionId} onReloaded={onSessionReloaded} onChanged={handleProjectResourcesChanged} onOpenSkill={(path) => { setSkillToOpen(path); activateSection("skills"); }} />)}
            {sectionHost("usage", <UsageStats />)}
          </main>
        </div>
        <button type="button" onClick={requestClose} title={t("i18n.close")} aria-label={t("i18n.close")} className="config-close-button settings-dialog-close">×</button>
      </div>
    </ModalDialog>
  );
}
