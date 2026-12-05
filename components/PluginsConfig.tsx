"use client";

import { useAsyncAction } from "@/hooks/useAsyncAction";
import { useUpdateCheck } from "@/hooks/useUpdateCheck";
import { requestJson } from "@/lib/fetch-json";
import { useCachedResource } from "@/hooks/useCachedResource";
import type { MessageKey } from "@/lib/i18n/types";
import { useEffect, useMemo, useRef, useState } from "react";
import type { PluginPackageInfo, PluginResourceInfo, PluginStandaloneExtensionInfo, PluginUpdateResult, PluginsResponse } from "@/lib/api-types";
import { isImeComposing } from "@/lib/ime";
import { useI18n } from "@/hooks/useI18n";
import { settingsUrls } from "@/lib/settings-cache";
import { ProjectOverrideTag } from "./ProjectOverride";
import { SettingsScopeRow } from "./SettingsScope";
import { ReloadNotice } from "./ReloadNotice";
import {
  shortenPath,
  SettingsMessage,
  ConfigButton,
  ConfigPanelShell,
  ConfigStatusDot,
  ConfigSwitch,
  CountedTitle,
  SettingsBackLink,
  SettingsDetailPage,
  SettingsGroup,
  SettingsLinkRow,
  SettingsLoading,
  SettingsProperties,
  SettingsProperty,
  SettingsRow,
  InstallScopeRow,
} from "./SettingsUi";

const SCOPE_KEYS: Record<PluginScope, MessageKey> = {
  global: "skills.group.global",
  project: "skills.group.project",
};

type PluginScope = PluginPackageInfo["scope"];
type PluginAction = "install" | "remove" | "update" | "disable" | "enable";

function normalizePluginSourceInput(value: string): string {
  const match = value.trim().match(/^\$?\s*pi\s+install\s+(\S+)\s*$/);
  return match?.[1] ?? value;
}

function packageKey(pkg: Pick<PluginPackageInfo, "source" | "scope">): string {
  return `${pkg.scope}\0${pkg.source}`;
}

function extensionKey(extension: PluginStandaloneExtensionInfo): string {
  return `extension\0${extension.path}`;
}

function resourceSummary(pkg: PluginPackageInfo, t: ReturnType<typeof useI18n>["t"]): string {
  if (pkg.status === "disabled") return t("i18n.disabled");
  const parts = [
    pkg.counts.extensions ? t("i18n.resourceCount", { count: pkg.counts.extensions, label: t(pkg.counts.extensions === 1 ? "i18n.extensionShortOne" : "i18n.extensionShort") }) : "",
    pkg.counts.skills ? t("i18n.resourceCount", { count: pkg.counts.skills, label: t(pkg.counts.skills === 1 ? "i18n.skillShortOne" : "i18n.skillShort") }) : "",
    pkg.counts.prompts ? t("i18n.resourceCount", { count: pkg.counts.prompts, label: t(pkg.counts.prompts === 1 ? "i18n.promptShortOne" : "i18n.promptShort") }) : "",
    pkg.counts.themes ? t("i18n.resourceCount", { count: pkg.counts.themes, label: t(pkg.counts.themes === 1 ? "i18n.themeShortOne" : "i18n.themeShort") }) : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : t("i18n.noResources");
}

function versionSummary(pkg: PluginPackageInfo, t: ReturnType<typeof useI18n>["t"]): string {
  const parts = [];
  if (pkg.version) parts.push(t("i18n.installedVersion", { version: pkg.version }));
  if (pkg.configuredVersion) parts.push(t("i18n.configuredVersion", { version: pkg.configuredVersion }));
  return parts.length ? parts.join(" · ") : t("i18n.unknown");
}

function findInstalledPackage(
  packages: PluginPackageInfo[],
  source: string,
  scope: PluginScope,
): PluginPackageInfo | undefined {
  const trimmed = source.trim();
  const withoutNpmPrefix = trimmed.startsWith("npm:") ? trimmed.slice(4) : trimmed;
  return packages.find((pkg) => pkg.scope === scope && pkg.source === trimmed)
    ?? packages.find((pkg) => pkg.scope === scope && pkg.source === `npm:${withoutNpmPrefix}`)
    ?? packages.find((pkg) => pkg.scope === scope && pkg.source.endsWith(trimmed));
}

type ToggleResource = (resource: PluginResourceInfo) => void;

/** Global switch for one resource of any kind; project-only resources have none. */
function ResourceControls({ resource, busyKey, disabled, onToggle }: {
  resource: PluginResourceInfo;
  busyKey: string | null;
  disabled?: boolean;
  onToggle: ToggleResource;
}) {
  const { t } = useI18n();
  const key = `resource:${resource.path}`;
  return (
    <>
      {resource.globalEnabled === null && <span className="settings-row-status">{t("project.projectOnly")}</span>}
      <ProjectOverrideTag value={resource.projectOverride} />
      <ConfigSwitch
        checked={resource.globalEnabled ?? resource.enabled}
        loading={busyKey === key}
        disabled={resource.globalEnabled === null || disabled || (busyKey !== null && busyKey !== key)}
        label={resource.name}
        onChange={() => onToggle(resource)}
      />
    </>
  );
}

function ResourceList({ pkg, busyKey, onToggleResource }: {
  pkg: PluginPackageInfo;
  busyKey: string | null;
  onToggleResource: ToggleResource;
}) {
  const { t } = useI18n();
  const groups = ([
    ["extension", t("i18n.extensions")],
    ["skill", t("i18n.skills")],
    ["prompt", t("i18n.prompts")],
    ["theme", t("i18n.themes")],
  ] as const)
    .map(([kind, label]) => ({
      kind,
      label,
      resources: pkg.resources.filter((resource) => resource.kind === kind),
    }))
    .filter((group) => group.resources.length > 0);

  if (groups.length === 0) {
    // A disabled package resolves nothing; its switch and Status already say it is off.
    if (pkg.disabled) return null;
    return (
      <SettingsGroup title={t("i18n.resolvedResources")}>
        <p className="settings-row-message">{t("i18n.noResolvedResources")}</p>
      </SettingsGroup>
    );
  }

  return groups.map((group) => (
    <SettingsGroup key={group.kind} title={`${group.label} · ${group.resources.length}`}>
      {group.resources.map((resource) => (
        <SettingsRow
          key={`${resource.kind}:${resource.path}`}
          title={resource.path}
          label={resource.name}
          description={resource.relativePath}
        >
          {/* A package switched off as a whole keeps its items locked until it is on again. */}
          <ResourceControls resource={resource} busyKey={busyKey} disabled={pkg.disabled} onToggle={onToggleResource} />
        </SettingsRow>
      ))}
    </SettingsGroup>
  ));
}

function ScopeTag({ scope }: { scope: PluginScope }) {
  const { t } = useI18n();
  return <span className={`config-scope-tag${scope === "project" ? " is-project" : ""}`}>{t(scope === "project" ? "skills.scope.project" : "skills.scope.global")}</span>;
}

const STATUS_LABELS = {
  loaded: "plugins.status.loaded",
  installed: "plugins.status.installed",
  missing: "plugins.status.missing",
  disabled: "i18n.disabled",
} as const;

function AddPluginPanel({
  source,
  scope,
  projectResourcesLoaded,
  busy,
  actionError,
  onSourceChange,
  onScopeChange,
  onInstall,
}: {
  source: string;
  scope: PluginScope;
  projectResourcesLoaded: boolean;
  busy: boolean;
  actionError: string | null;
  onSourceChange: (value: string) => void;
  onScopeChange: (scope: PluginScope) => void;
  onInstall: () => void;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const examples = ["npm:@scope/pi-plugin", "git:https://github.com/user/repo", "/absolute/path/to/plugin"];

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  return (
    <SettingsDetailPage
      title={<>{t("i18n.addPlugin")} <a href="https://pi.dev/packages" target="_blank" rel="noopener noreferrer" className="settings-link settings-title-link">pi.dev/packages ↗</a></>}
    >
      <SettingsGroup>
        <div className="settings-search">
          <input
            id="plugin-source"
            ref={inputRef}
            className="settings-search-input"
            aria-label={t("plugins.source")}
            value={source}
            onChange={(e) => onSourceChange(e.target.value)}
            onPaste={(e) => {
              const pasted = e.clipboardData.getData("text");
              const normalized = normalizePluginSourceInput(pasted);
              if (normalized === pasted) return;
              e.preventDefault();
              onSourceChange(normalized);
            }}
            onBlur={(e) => onSourceChange(normalizePluginSourceInput(e.currentTarget.value))}
            placeholder={t("plugins.sourcePlaceholder")}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Enter" && source.trim() && !busy) onInstall();
            }}
          />
          <ConfigButton variant="primary" onClick={onInstall} disabled={busy || !source.trim()}>
            {busy ? t("i18n.installing") : t("i18n.install")}
          </ConfigButton>
        </div>
        <InstallScopeRow value={scope} onChange={onScopeChange} projectResourcesLoaded={projectResourcesLoaded} />
        {actionError && <SettingsMessage multiline>{actionError}</SettingsMessage>}
      </SettingsGroup>

      <SettingsGroup title={t("plugins.examples")}>
        <div className="settings-examples">
          {examples.map((example) => (
            <button key={example} type="button" className="settings-example" onClick={() => onSourceChange(example)}>
              {example}
            </button>
          ))}
        </div>
      </SettingsGroup>
    </SettingsDetailPage>
  );
}

function PackageDetail({
  pkg,
  busyKey,
  actionError,
  actionMessage,
  updateStatus,
  checkingUpdate,
  updateError,
  onAction,
  onCheckUpdate,
  onToggleResource,
}: {
  pkg: PluginPackageInfo;
  busyKey: string | null;
  actionError: string | null;
  actionMessage: string | null;
  updateStatus?: PluginUpdateResult;
  checkingUpdate: boolean;
  updateError: string | null;
  onAction: (action: PluginAction, pkg: PluginPackageInfo) => void;
  onCheckUpdate: () => void;
  onToggleResource: ToggleResource;
}) {
  const { t } = useI18n();
  const key = packageKey(pkg);
  const busy = busyKey?.endsWith(key) ?? false;
  const enabled = !pkg.disabled;
  const loaded = pkg.resources.filter((resource) => resource.globalEnabled !== false).length;
  const canCheckForUpdates = pkg.canCheckForUpdates;
  const updateAvailable = updateStatus?.state === "update-available";
  const statusText = canCheckForUpdates && (checkingUpdate || (updateStatus && !updateAvailable))
    ? checkingUpdate
      ? t("i18n.checking")
      : updateStatus?.state === "up-to-date"
        ? t("i18n.upToDate")
        : updateStatus?.state === "unsupported"
          ? t("i18n.automaticChecksUnavailable")
          : updateStatus?.message || t("i18n.checkFailed")
    : null;

  return (
    <SettingsDetailPage
      title={pkg.packageName ?? pkg.source}
      meta={(
        <>
          <ScopeTag scope={pkg.scope} />
          {!pkg.disabled && loaded < pkg.resources.length && (
            <span className="config-scope-tag">{t("project.loadedCount", { loaded, total: pkg.resources.length })}</span>
          )}
          <span className="config-detail-path" title={pkg.source}>{pkg.source}</span>
        </>
      )}
    >
      <SettingsGroup>
        <SettingsScopeRow
          label={pkg.scope === "project" ? t("settings.scope.project") : undefined}
          checked={enabled}
          loading={busy}
          onChange={() => onAction(pkg.disabled ? "enable" : "disable", pkg)}
        />
        <SettingsRow
          label={t("i18n.version")}
          description={(
            <>
              <span>{versionSummary(pkg, t)}</span>
              {updateAvailable && <> · <span className="is-accent" title={updateStatus.displayName}>{t("i18n.updateAvailable")}</span></>}
              {statusText && <> · <span className={updateStatus?.state === "error" ? "is-error" : undefined}>{statusText}</span></>}
            </>
          )}
        >
          <ConfigButton
            size="small"
            variant={updateAvailable ? "primary" : undefined}
            onClick={updateAvailable || !canCheckForUpdates
              ? () => onAction("update", pkg)
              : onCheckUpdate}
            disabled={busy || checkingUpdate}
          >
            {busyKey === `update:${key}`
              ? t("i18n.updating")
              : checkingUpdate
                ? t("i18n.checking")
                : updateAvailable || !canCheckForUpdates
                  ? t("i18n.update")
                  : t("i18n.check")}
          </ConfigButton>
        </SettingsRow>
        {updateError && <SettingsMessage>{updateError}</SettingsMessage>}
        {actionMessage && <p role="status" className="settings-row-message is-success">{actionMessage}</p>}
        {actionError && <SettingsMessage>{actionError}</SettingsMessage>}
      </SettingsGroup>

      <SettingsGroup title={t("settings.details")}>
        <SettingsProperties>
          <SettingsProperty label={t("i18n.status")}>
            <span className={`settings-status is-${pkg.status}`}>{t(STATUS_LABELS[pkg.status])}</span>
          </SettingsProperty>
          {!pkg.disabled && <SettingsProperty label={t("i18n.resources")}>{resourceSummary(pkg, t)}</SettingsProperty>}
          <SettingsProperty label={t("i18n.installedPath")}>
            {pkg.installedPath ? shortenPath(pkg.installedPath) : <span className="is-error">{t("i18n.notFound")}</span>}
          </SettingsProperty>
        </SettingsProperties>
      </SettingsGroup>

      <ResourceList pkg={pkg} busyKey={busyKey} onToggleResource={onToggleResource} />

      <SettingsGroup>
        <SettingsRow label={t("plugins.removeTitle")}>
          <ConfigButton variant="danger" size="small" onClick={() => onAction("remove", pkg)} disabled={busy}>
            {busyKey === `remove:${key}` ? t("i18n.removing") : t("i18n.remove")}
          </ConfigButton>
        </SettingsRow>
      </SettingsGroup>
    </SettingsDetailPage>
  );
}

function StandaloneExtensionDetail({ extension, busyKey, actionError, actionMessage, onToggle }: {
  extension: PluginStandaloneExtensionInfo;
  busyKey: string | null;
  actionError: string | null;
  actionMessage: string | null;
  onToggle: ToggleResource;
}) {
  const { t } = useI18n();
  const status = extension.enabled ? "loaded" : "disabled";

  return (
    <SettingsDetailPage
      title={extension.name}
      meta={(
        <>
          <ScopeTag scope={extension.scope} />
          <span className="config-detail-path" title={extension.path}>{shortenPath(extension.path)}</span>
        </>
      )}
    >
      <SettingsGroup>
        <SettingsScopeRow
          checked={extension.globalEnabled ?? extension.enabled}
          disabled={extension.globalEnabled === null || busyKey !== null}
          loading={busyKey === `resource:${extension.path}`}
          onChange={() => onToggle(extension)}
        >
          {extension.globalEnabled === null && <span className="settings-row-status">{t("project.projectOnly")}</span>}
          <ProjectOverrideTag value={extension.projectOverride} />
        </SettingsScopeRow>
        {actionMessage && <p role="status" className="settings-row-message is-success">{actionMessage}</p>}
        {actionError && <SettingsMessage>{actionError}</SettingsMessage>}
      </SettingsGroup>
      <SettingsGroup title={t("settings.details")}>
        <SettingsProperties>
          <SettingsProperty label={t("i18n.status")}>
            <span className={`settings-status is-${status}`}>{t(STATUS_LABELS[status])}</span>
          </SettingsProperty>
          <SettingsProperty label={t("i18n.installedPath")}>{shortenPath(extension.path)}</SettingsProperty>
        </SettingsProperties>
      </SettingsGroup>
    </SettingsDetailPage>
  );
}

export function PluginsConfig({
  cwd,
  sessionId,
  onReloaded,
  onChanged,
}: {
  cwd: string;
  sessionId: string | null;
  onReloaded?: () => void;
  /** A package change altered what the Project page shows. */
  onChanged?: () => void;
}) {
  const { t } = useI18n();
  const { data, setData, loading, error, reload } = useCachedResource<PluginsResponse>(settingsUrls.plugins(cwd), { loadingOnReload: true });
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<"list" | "detail" | "add">("list");
  const [installSource, setInstallSource] = useState("");
  const [installScope, setInstallScope] = useState<PluginScope>("global");
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const { busy: busyKey, run } = useAsyncAction<string>(setActionError);
  const { busy: bulkKey, run: runBulk } = useAsyncAction(setActionError);
  const updatingAll = bulkKey !== null;
  const { statuses: updateStatuses, setStatuses: setUpdateStatuses, checking: checkingUpdates, checkingAll, error: updateError, setError: setUpdateError, check } = useUpdateCheck<PluginUpdateResult>("/api/plugins/check", cwd, packageKey);
  const [reloadNeeded, setReloadNeeded] = useState(false);

  const packages = useMemo(() => data?.packages ?? [], [data?.packages]);
  const standaloneExtensions = useMemo(() => data?.standaloneExtensions ?? [], [data?.standaloneExtensions]);
  const selectedPackage = packages.find((pkg) => packageKey(pkg) === selected) ?? null;
  const selectedExtension = standaloneExtensions.find((extension) => extensionKey(extension) === selected) ?? null;
  const projectResourcesLoaded = data?.projectResourcesLoaded ?? true;

  const groupedPackages = useMemo(() => {
    return (["project", "global"] as PluginScope[])
      .map((scope) => ({ scope, packages: packages.filter((pkg) => pkg.scope === scope) }))
      .filter((group) => group.packages.length > 0);
  }, [packages]);

  const checkForUpdates = (pkg?: PluginPackageInfo) => check(
    (pkg ? [pkg] : packages.filter((item) => item.canCheckForUpdates)).map(packageKey),
    pkg && { source: pkg.source, scope: pkg.scope },
  );

  const post = (body: Record<string, unknown>, after?: (data: PluginsResponse) => void) => async () => {
    setActionMessage(null);
    const next = await requestJson<PluginsResponse>("/api/plugins", "POST", { ...body, cwd });
    setData(next);
    onChanged?.();
    after?.(next);
    setReloadNeeded(true);
  };

  const updateAllPluginsAction = () => {
    setUpdateError(null);
    return runBulk(true, post({ action: "update" }, () => {
      setUpdateStatuses({});
      setActionMessage(t("i18n.packagesUpdated"));
    }));
  };

  const runAction = (action: PluginAction, pkg: PluginPackageInfo) => {
    const key = packageKey(pkg);
    return run(`${action}:${key}`, post({ action, source: pkg.source, scope: pkg.scope }, () => {
      if (action === "remove") { setSelected(null); setView("list"); }
      if (action === "remove" || action === "update") setUpdateStatuses((current) => { const next = { ...current }; delete next[key]; return next; });
      const messages = { install: "installed", update: "updated", disable: "disabled", enable: "enabled", remove: "removed" } as const;
      setActionMessage(t(`plugins.message.${messages[action]}`));
    }));
  };

  const toggleResource = (resource: PluginResourceInfo) => run(`resource:${resource.path}`, post({
    action: resource.globalEnabled ? "disable-resource" : "enable-resource", kind: resource.kind, path: resource.path,
  }));

  const installPlugin = async () => {
    const source = normalizePluginSourceInput(installSource).trim();
    if (!source) return;
    setInstallSource(source);
    const key = packageKey({ source, scope: installScope });
    await run(`install:${key}`, post({ action: "install", source, scope: installScope }, (next) => {
      const installed = findInstalledPackage(next.packages, source, installScope);
      setSelected(installed ? packageKey(installed) : key);
      setView("detail");
      setInstallSource("");
      setActionMessage(t("plugins.message.installed"));
    }));
  };

  const addBusy = busyKey?.startsWith("install:") ?? false;
  const availableUpdateCount = Object.values(updateStatuses).filter(
    (status) => status.state === "update-available",
  ).length;
  const hasCheckablePackages = packages.some((pkg) => pkg.canCheckForUpdates);
  const toolbarBusy = loading || busyKey !== null || checkingUpdates.size > 0 || updatingAll;
  const openList = () => { setView("list"); setActionError(null); setActionMessage(null); };
  const openItem = (key: string) => { setSelected(key); setActionError(null); setActionMessage(null); setView("detail"); };

  return (
    <ConfigPanelShell title={t("common.plugins")}>
      {reloadNeeded && <ReloadNotice sessionId={sessionId} onReloaded={onReloaded} onDone={() => setReloadNeeded(false)} />}
      <div className="settings-scroll">
        <div key={loading && !data ? "loading" : view} className="settings-page">
          {view === "add" ? (
            <>
              <SettingsBackLink label={t("common.plugins")} onClick={openList} />
              <AddPluginPanel
                source={installSource}
                scope={installScope}
                projectResourcesLoaded={projectResourcesLoaded}
                busy={addBusy}
                actionError={actionError}
                onSourceChange={setInstallSource}
                onScopeChange={setInstallScope}
                onInstall={installPlugin}
              />
            </>
          ) : view === "detail" && (selectedExtension || selectedPackage) ? (
            <>
              <SettingsBackLink label={t("common.plugins")} onClick={openList} />
              {selectedExtension ? (
                <StandaloneExtensionDetail
                  extension={selectedExtension}
                  busyKey={busyKey}
                  actionError={actionError}
                  actionMessage={actionMessage}
                  onToggle={toggleResource}
                />
              ) : selectedPackage && (
                <PackageDetail
                  key={packageKey(selectedPackage)}
                  pkg={selectedPackage}
                  busyKey={busyKey}
                  actionError={actionError}
                  actionMessage={actionMessage}
                  updateStatus={updateStatuses[packageKey(selectedPackage)]}
                  checkingUpdate={checkingUpdates.has(packageKey(selectedPackage))}
                  updateError={updateError}
                  onAction={runAction}
                  onCheckUpdate={() => void checkForUpdates(selectedPackage)}
                  onToggleResource={toggleResource}
                />
              )}
            </>
          ) : (
            <>
              {!projectResourcesLoaded && <p role="status" className="settings-row-message is-warning">{t("trust.pluginsNotLoaded")}</p>}
              <div className="settings-toolbar">
                {data && (
                  <span className="settings-toolbar-summary">
                    {t("plugins.summary", { count: packages.length, enabled: packages.filter((pkg) => !pkg.disabled).length })}
                  </span>
                )}
                <span className="settings-toolbar-spacer" />
                <ConfigButton size="small" variant="ghost" onClick={() => void reload().catch(() => {})} disabled={toolbarBusy}>
                  {t("i18n.refresh")}
                </ConfigButton>
                {hasCheckablePackages && (
                  <ConfigButton
                    size="small"
                    variant={availableUpdateCount > 0 ? "primary" : "ghost"}
                    onClick={() => void (availableUpdateCount > 0 ? updateAllPluginsAction() : checkForUpdates())}
                    disabled={toolbarBusy}
                    title={availableUpdateCount > 0 ? t("i18n.updateAllPluginsHint") : undefined}
                  >
                    {updatingAll
                      ? t("i18n.updating")
                      : checkingAll
                        ? t("i18n.checking")
                        : availableUpdateCount > 0
                          ? `${t("i18n.updateAllPlugins")} · ${availableUpdateCount}`
                          : t("i18n.checkUpdates")}
                  </ConfigButton>
                )}
                <ConfigButton size="small" onClick={() => { setActionError(null); setView("add"); }}>{t("i18n.addPlugin")}</ConfigButton>
              </div>
              {data?.diagnostics.length ? (
                <details className={`settings-row-message ${data.diagnostics.some((d) => d.type === "error") ? "is-error" : "is-warning"}`}>
                  <summary>{t("plugins.diagnostics", { count: data.diagnostics.length })}</summary>
                  {data.diagnostics.map((d, index) => <p key={index}>{d.source && `${d.source}: `}{d.message}</p>)}
                </details>
              ) : null}
              {actionMessage && <p role="status" className="settings-row-message is-success">{actionMessage}</p>}
              {(actionError || updateError) && <SettingsMessage multiline>{actionError || updateError}</SettingsMessage>}
              {loading && !data ? (
                <SettingsLoading label={t("i18n.loading")} />
              ) : error ? (
                <SettingsMessage>{error}</SettingsMessage>
              ) : packages.length === 0 && standaloneExtensions.length === 0 ? (
                <p className="settings-row-message">{t("plugins.empty")}</p>
              ) : (
                <>
                  {groupedPackages.map((group) => (
                    <SettingsGroup key={group.scope} title={<CountedTitle label={t(SCOPE_KEYS[group.scope])} count={group.packages.length} />}>
                      {group.packages.map((pkg) => {
                        const key = packageKey(pkg);
                        const busy = busyKey?.endsWith(key) ?? false;
                        return (
                          <SettingsLinkRow
                            key={key}
                            label={pkg.packageName ?? pkg.source}
                            description={<>{shortenPath(pkg.source)}{" · "}{resourceSummary(pkg, t)}</>}
                            muted={pkg.status === "disabled"}
                            title={pkg.source}
                            onOpen={() => openItem(key)}
                          >
                            {(pkg.status === "installed" || pkg.status === "missing") && (
                              <ConfigStatusDot tone={pkg.status === "missing" ? "danger" : "warning"} title={pkg.status} />
                            )}
                            {updateStatuses[key]?.state === "update-available" && (
                              <span className="settings-row-status is-accent">{t("i18n.updateAvailable")}</span>
                            )}
                            {pkg.scope === "global" && <ProjectOverrideTag value={pkg.projectOverride} />}
                            <ConfigSwitch
                              checked={!pkg.disabled}
                              loading={busy}
                              label={pkg.disabled ? t("i18n.enablePackage") : t("i18n.disablePackage")}
                              onChange={() => void runAction(pkg.disabled ? "enable" : "disable", pkg)}
                            />
                          </SettingsLinkRow>
                        );
                      })}
                    </SettingsGroup>
                  ))}
                  {standaloneExtensions.length > 0 && (
                    <SettingsGroup title={<CountedTitle label={t("i18n.extensions")} count={standaloneExtensions.length} />}>
                      {standaloneExtensions.map((extension) => (
                        <SettingsLinkRow
                          key={extensionKey(extension)}
                          label={extension.name}
                          description={shortenPath(extension.path)}
                          muted={!extension.enabled}
                          title={extension.path}
                          onOpen={() => openItem(extensionKey(extension))}
                        >
                          <ResourceControls resource={extension} busyKey={busyKey} onToggle={toggleResource} />
                        </SettingsLinkRow>
                      ))}
                    </SettingsGroup>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </div>
    </ConfigPanelShell>
  );
}
