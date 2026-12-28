"use client";

import { requestJson } from "@/lib/fetch-json";
import { cachedData, unwrapResource, useCachedResource } from "@/hooks/useCachedResource";
import { useAsyncAction } from "@/hooks/useAsyncAction";
import { errorMessage } from "@/lib/errors";
import type { MessageKey } from "@/lib/i18n/types";
import { mcpBuiltinLabel } from "@/lib/mcp-view";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  McpServerView,
  McpSettingsResponse,
  ProjectOverridesWriteResponse,
  ProjectResourceGroup,
  ProjectResourceItem,
  ProjectFeatureState,
  ProjectResourcesResponse,
  SubagentProfilesResponse,
} from "@/lib/api-types";
import { compareSubagentProfiles, subagentProfileSources } from "@/lib/subagent-profile-precedence";
import { useI18n } from "@/hooks/useI18n";
import { useConfirm } from "@/hooks/useConfirm";
import { getJson, settingsUrls } from "@/lib/settings-cache";
import {
  shortenPath,
  SettingsMessage,
  ConfigButton,
  ConfigPanelShell,
  CountedTitle,
  SettingsBackLink,
  SettingsGroup,
  SettingsLinkRow,
  SettingsLoading,
  SettingsRow,
  SettingsSearch,
} from "./SettingsUi";
import { SettingsScopeControl } from "./SettingsScope";
import { ReloadNotice } from "./ReloadNotice";
import { AgentDetail, AgentSaveFooter, useAgentEditor } from "./AgentEditor";
import { AgentsImportDialog } from "./AgentsImportDialog";

const RESOURCE_TYPE_KEYS: Record<ProjectResourceItem["type"], MessageKey> = {
  extensions: "project.type.extensions",
  skills: "project.type.skills",
  prompts: "project.type.prompts",
  themes: "project.type.themes",
};

type Target = Pick<ProjectResourceItem, "type" | "path">;

/** A Pi Web feature: a global default plus this project's state (lib/project-feature-switch.ts). */
interface FeatureState {
  enabled: boolean;
  project?: ProjectFeatureState;
}

/**
 * Same settings as "Enable in this project" on the Agents and Images pages; codemode is pi's project `defaultTools`, so it needs trust.
 * Routines switch only the agent tools; scheduling is per routine (its routines keep running).
 */
const FEATURES = [
  { id: "subagents", label: "project.subagents", putUrl: "/api/subagents/settings", url: settingsUrls.subagentSettings, needsTrust: false },
  { id: "images", label: "project.images", putUrl: "/api/image-generation/settings", url: settingsUrls.imageSettings, needsTrust: false },
  { id: "routines", label: "project.routines", putUrl: "/api/routines/settings", url: settingsUrls.routineSettings, needsTrust: false },
  { id: "codemode", label: "project.codemode", putUrl: "/api/tools/codemode", url: settingsUrls.codemodeSettings, needsTrust: true },
] as const;
type FeatureId = (typeof FEATURES)[number]["id"];

export async function resetProjectResources<T extends Pick<ProjectResourceItem, "overridden" | "globalEnabled">>(items: T[], post: (items: T[], enabled: boolean) => Promise<unknown>) {
  for (const enabled of [true, false]) {
    const group = items.filter((item) => item.overridden && (item.globalEnabled ?? true) === enabled);
    if (group.length) await post(group, enabled);
  }
}

/**
 * What the agent can use in this project: every global package and standalone
 * resource with one switch showing its effective state here. Flipping a switch
 * back to the global state drops the project override.
 */
export function ProjectConfig({ cwd, sessionId, onReloaded, onChanged, onOpenSkill }: {
  cwd: string;
  sessionId: string | null;
  onReloaded?: () => void;
  /** Opens a skill's detail page, where its auto-invocation is edited. */
  onOpenSkill?: (path: string) => void;
  /** A project override or trust changed what the Plugins/Skills pages show. */
  onChanged?: () => void;
}) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const [error, setError] = useState<string | null>(null);
  const { data, reload } = useCachedResource<ProjectResourcesResponse>(settingsUrls.projectResources(cwd), { onError: setError });
  const { data: mcp, reload: loadMcp } = useCachedResource<McpSettingsResponse>(settingsUrls.mcp(cwd), { onError: setError });
  const { data: profilesData, reload: reloadProfiles } = useCachedResource<SubagentProfilesResponse>(settingsUrls.subagentProfiles(cwd), { onError: setError });
  const agentProfiles = profilesData?.profiles;
  const loadAgentProfiles = useCallback(async () => (await reloadProfiles())?.profiles ?? [], [reloadProfiles]);
  const { busy: running, run: runAction } = useAsyncAction(setError);
  const busy = running !== null;
  const [reloadNeeded, setReloadNeeded] = useState(false);
  const [syncFailures, setSyncFailures] = useState<ProjectOverridesWriteResponse["failures"]>([]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [agentPage, setAgentPage] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [features, setFeatures] = useState<Partial<Record<FeatureId, FeatureState>>>(() => Object.fromEntries(
    FEATURES.flatMap((feature) => {
      const data = cachedData<FeatureState>(feature.url(cwd));
      return data ? [[feature.id, data]] : [];
    }),
  ));
  const loadFeatures = useCallback(async (signal?: AbortSignal) => {
    const replies = await Promise.all(FEATURES.map(async (feature) => [feature.id, unwrapResource(await getJson<FeatureState & { error?: string }>(feature.url(cwd)))] as const));
    if (!signal?.aborted) setFeatures(Object.fromEntries(replies));
  }, [cwd]);

  // The same editor as the Agents page, limited to this project's files.
  const editor = useAgentEditor({
    cwd,
    profiles: agentProfiles ?? [],
    refresh: loadAgentProfiles,
    onChanged: () => { setReloadNeeded(true); onChanged?.(); },
    fixedScope: "project",
    onGone: () => setAgentPage(false),
  });

  useEffect(() => {
    const controller = new AbortController();
    void loadFeatures(controller.signal).catch((cause) => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, [loadFeatures]);

  // An open session picks up saved changes only after a reload.
  const run = (action: () => Promise<void>, needsReload: boolean) => runAction(true, async () => {
    setSyncFailures([]);
    await action();
    await Promise.all([reload().catch(() => {}), loadFeatures(), loadAgentProfiles(), loadMcp()]);
    setReloadNeeded(needsReload);
    onChanged?.();
  });

  const write = async (url: string, method: string, body: object) => {
    const { failures } = await requestJson<Partial<ProjectOverridesWriteResponse>>(url, method, { cwd, ...body });
    if (failures?.length) setSyncFailures((current) => [...current, ...failures]);
  };
  const post = (targets: Target[], enabled: boolean) =>
    write("/api/project-overrides", "POST", { enabled, targets: targets.map(({ type, path }) => ({ type, path })) });
  const setEnabled = (targets: Target[], enabled: boolean) => run(() => post(targets, enabled), true);
  const putFeatureEnabled = (url: string, projectEnabled: boolean) => write(url, "PUT", { projectEnabled });
  const featuresOverridden = FEATURES.filter((feature) => features[feature.id]?.project?.overridden);
  const mcpRequest = (method: "PATCH" | "DELETE", body: object) => write("/api/mcp", method, { scope: "project", ...body });
  const setMcpEnabled = (server: McpServerView, enabled: boolean) => run(() => mcpRequest("PATCH", server.scope === "project"
    ? { name: server.name, enabled }
    // Back to the global state drops the override's `enabled` (and the override when nothing else is left).
    : { name: server.name, override: true, enabled: server.projectOverride && enabled === server.globalEnabled ? null : enabled }), true);
  // A full project entry of the same name replaces the global one; only the project's row is shown.
  const mcpServers = (mcp?.servers ?? []).filter((server) => !server.overridden);
  const mcpReplaced = new Set((mcp?.servers ?? []).filter((server) => server.overridden).map((server) => server.name));
  const mcpOverrides = mcpServers.filter((server) => server.projectOverride);
  const mcpBuiltinOff = mcp?.builtins.find((builtin) => builtin.name === "mcp")?.enabled === false;

  /** One row per agent name: is it available in this project? Project state wins over global. */
  const agentRows = useMemo(() => {
    const profiles = agentProfiles ?? [];
    return [...new Set(profiles.map((profile) => profile.name.toLowerCase()))]
      .map((key) => {
        const sources = subagentProfileSources(profiles, key);
        const top = sources[0];
        const project = sources.find((source) => source.scope === "project");
        const inherited = sources.find((source) => source.scope !== "project");
        // A stub has no definition of its own; show the one it hides (same rule as AgentsConfig).
        const shown = top.disableStub ? sources[1] ?? top : top;
        return {
          // Original case: DELETE resolves files by exact name, not case-folded.
          name: top.name,
          label: shown.displayName,
          description: shown.description,
          available: top.enabled,
          // Inherited definition is off and no project definition exists: only creating one enables it.
          enableBlocked: project == null && !top.enabled,
          // The two ways a project differs from global: hidden here, or keeping its own copy.
          stub: project?.disableStub === true,
          customized: project != null && !project.disableStub && inherited != null,
          projectOnly: project != null && !project.disableStub && inherited == null,
        };
      })
      .sort(compareSubagentProfiles);
  }, [agentProfiles]);
  const agentDiffs = agentRows.filter((row) => row.stub || row.customized);
  const agentCustomized = agentRows.filter((row) => row.customized);

  const patchAgentAvailability = (name: string, enabled: boolean) => requestJson<void>("/api/subagents/profiles", "PATCH", { cwd, name, projectEnabled: enabled });
  const setAgentAvailability = (name: string, enabled: boolean) => run(() => patchAgentAvailability(name, enabled), true);
  // A disable stub comes off; a customized copy of an inherited agent is deleted.
  const followGlobal = ({ name, customized }: (typeof agentRows)[number]) => customized
    ? requestJson<void>("/api/subagents/profiles", "DELETE", { cwd, scope: "project", name })
    : patchAgentAvailability(name, true);
  const restoreAgent = (row: (typeof agentRows)[number]) => {
    void confirm(t("agents.restoreGlobalConfirm", { name: row.label }), { danger: true, confirmLabel: t("agents.restoreGlobal") }).then((ok) => {
      if (ok) void run(() => followGlobal(row), true);
    });
  };

  const groups = data?.groups ?? [];
  const overridden = groups.flatMap((group) => group.items.filter((item) => item.overridden));
  const itemCount = groups.reduce((sum, group) => sum + group.items.length, 0);
  const enabledCount = groups.reduce((sum, group) => sum + group.items.filter((item) => item.enabled).length, 0);
  // Everything this project does differently from global: resource overrides plus the sub-agent switch.
  const differences = overridden.length + featuresOverridden.length + agentDiffs.length + mcpOverrides.length;
  const resetAll = async () => {
    // A project copy is content, not just a switch: deleting it needs a yes.
    if (agentCustomized.length > 0 && !(await confirm(t("project.resetAgentsConfirm", { count: agentCustomized.length }), { danger: true, confirmLabel: t("project.resetAll") }))) return;
    return resetAllNow();
  };
  const resetAllNow = () => run(async () => {
    await resetProjectResources(overridden, post);
    // Setting a project back to the global default drops its override.
    for (const feature of featuresOverridden) await putFeatureEnabled(feature.putUrl, features[feature.id]!.enabled);
    // Project-only agents have no global counterpart to follow, so they stay.
    for (const row of agentDiffs) await followGlobal(row);
    for (const server of mcpOverrides) await mcpRequest("DELETE", { name: server.name });
  }, true);

  // Same endpoint as the trust dialog; it also drops runtimes built without project resources.
  const trust = () => run(() => requestJson<void>("/api/project-trust", "POST", { cwd }), false);

  const needle = filter.trim().toLowerCase();
  const filterTerms = needle ? needle.split(/\s+/) : [];
  const hasAllTerms = (haystack: string) => filterTerms.length === 0 || filterTerms.every((term) => haystack.includes(term));
  const matches = (group: ProjectResourceGroup, item: ProjectResourceItem) =>
    hasAllTerms(`${group.label} ${item.name}`.toLowerCase());
  const visible = groups.filter((group) => group.items.some((item) => matches(group, item)));
  // Sorted, so a row does not jump when an override adds or drops its project entry.
  // Package switches and counts always cover the whole package; search only picks rows.
  const packages = visible
    .filter((group) => group.origin === "package")
    .sort((a, b) => a.label.localeCompare(b.label));
  // pi's built-in mcp/codemode/tool-search extensions (`builtin:<name>`) belong with the MCP servers.
  const isBuiltin = (item: ProjectResourceItem) => item.type === "extensions" && item.path.startsWith("builtin:");
  const builtinLabel = (item: ProjectResourceItem) => mcpBuiltinLabel(item.path.slice("builtin:".length), t);
  const visibleBuiltins = groups.flatMap((group) => group.items.filter(isBuiltin))
    .filter((item) => hasAllTerms(`mcp ${builtinLabel(item)}`.toLowerCase()));
  const standalone = visible
    .filter((group) => group.origin === "top-level")
    .map((group) => ({ ...group, items: group.items.filter((item) => !isBuiltin(item)) }))
    .filter((group) => group.items.some((item) => matches(group, item)));
  const visibleAgentRows = agentRows.filter((row) => hasAllTerms(`${row.label} ${row.name}`.toLowerCase()));
  const visibleMcpServers = mcpServers.filter((server) => hasAllTerms(`mcp ${server.name}`.toLowerCase()));
  /** The whole feature can be off in this project; the rows still show what would apply. */
  const subagentsInactive = features.subagents ? !(features.subagents.project?.enabled ?? features.subagents.enabled) : false;
  const trusted = data?.projectResourcesLoaded ?? true;
  const locked = busy || !trusted;
  const resetLocked = busy || (!trusted && (overridden.length > 0 || agentDiffs.length > 0));
  const projectName = cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;
  const sync = data?.sync;
  const syncHint = !sync ? null
    : sync.kind === "worktrees" ? (sync.otherWorktrees > 0 ? t("project.sync.worktrees", { count: sync.otherWorktrees }) : null)
      : sync.kind === "tracked" ? t("project.sync.tracked")
        : sync.kind === "subdirectory" ? t("project.sync.subdirectory")
          : null;

  const typeLabel = (item: ProjectResourceItem) => t(RESOURCE_TYPE_KEYS[item.type]);
  const itemState = (item: ProjectResourceItem) => !item.editable
    ? t("project.handWritten")
    : item.globalEnabled === null
    ? t("project.projectOnly")
    : null;

  const itemRow = (item: ProjectResourceItem, nested: boolean, label = item.name, description = typeLabel(item)) => {
    const state = itemState(item);
    return (
      <div key={`${item.type}:${item.path}`} className={`settings-row${nested ? " is-nested" : ""}`} title={item.path}>
        <div className="settings-row-copy">
          <span className={`settings-row-label${item.enabled ? "" : " is-dim"}`}>
            {label}
            {item.manualOnly && (onOpenSkill ? (
              <button type="button" className="settings-row-tag is-link" onClick={() => onOpenSkill(item.path)}>{t("skills.tag.manual")}</button>
            ) : <span className="settings-row-tag">{t("skills.tag.manual")}</span>)}
          </span>
          {(description || state) && <span className="settings-row-description">{description}{description && state ? " · " : ""}{state}</span>}
        </div>
        <div className="settings-row-control">
          <SettingsScopeControl
            checked={item.enabled}
            overridden={item.globalEnabled === null ? undefined : item.overridden}
            onReset={() => void run(() => resetProjectResources([item], post), true)}
            disabled={locked || !item.editable}
            label={label}
            onChange={(enabled) => void setEnabled([item], enabled)}
          />
        </div>
      </div>
    );
  };

  if (agentPage) {
    return (
      <ConfigPanelShell title={t("project.title")}>
        {reloadNeeded && <ReloadNotice sessionId={sessionId} onReloaded={onReloaded} onDone={() => setReloadNeeded(false)} />}
        <div className="settings-scroll">
          <div className="settings-page">
            <SettingsBackLink label={t("project.title")} onClick={() => { setAgentPage(false); editor.setError(null); }} />
            <AgentDetail editor={editor} />
          </div>
        </div>
        <AgentSaveFooter editor={editor} />
      </ConfigPanelShell>
    );
  }

  return (
    <ConfigPanelShell title={t("project.title")}>
      {reloadNeeded && <ReloadNotice sessionId={sessionId} onReloaded={onReloaded} onDone={() => setReloadNeeded(false)} />}
      <div className="settings-scroll">
        <div className="settings-page">
          <div className="settings-sticky-head">
            <div className="project-head" title={cwd}>
              <span className="project-head-name">{projectName}</span>
              {syncHint && <span className="settings-row-status">{syncHint}</span>}
              <span className="project-head-path">{shortenPath(cwd)}</span>
            </div>
            <div className="settings-toolbar">
              <SettingsSearch value={filter} onChange={setFilter} placeholder={t("project.filterPlaceholder")} />
              <span className="settings-toolbar-spacer" />
              {data && <span className="settings-toolbar-summary">{t("project.summary", { loaded: enabledCount, total: itemCount })}</span>}
            </div>
            {differences > 0 && (
              <p role="status" className="settings-row-message project-differences">
                <span>{t("project.differences", { count: differences })}</span>
                <ConfigButton size="small" onClick={() => void resetAll()} disabled={resetLocked}>{t("project.resetAll")}</ConfigButton>
              </p>
            )}
            {!trusted && (
              <p role="status" className="settings-row-message is-warning">
                {t("project.untrusted")}{" "}
                <ConfigButton size="small" onClick={() => void trust()} disabled={busy}>{t("trust.trustProject")}</ConfigButton>
              </p>
            )}
            {syncFailures.length > 0 && (
              <p role="alert" className="settings-row-message is-warning is-pre">
                {t("project.sync.failed")}
                {syncFailures.map((failure) => `\n${shortenPath(failure.path)}: ${failure.error}`).join("")}
              </p>
            )}
            {error && <SettingsMessage multiline>{error}</SettingsMessage>}
          </div>
          {!data ? (
            error ? null : <SettingsLoading label={t("i18n.loading")} />
          ) : (
            <>
              {FEATURES.some((feature) => features[feature.id]?.project) && (
                <SettingsGroup>
                  {FEATURES.map((feature) => {
                    const state = features[feature.id];
                    if (!state?.project) return null;
                    return (
                      <SettingsRow
                        key={feature.id}
                        label={t(feature.label)}
                      >
                        <SettingsScopeControl
                          overridden={state.project.overridden}
                          onReset={() => void run(() => putFeatureEnabled(feature.putUrl, state.enabled), true)}
                          checked={state.project.enabled}
                          disabled={busy || (feature.needsTrust && !trusted)}
                          label={t(feature.label)}
                          onChange={(enabled) => void run(() => putFeatureEnabled(feature.putUrl, enabled), true)}
                        />
                      </SettingsRow>
                    );
                  })}
                </SettingsGroup>
              )}
              {agentRows.length > 0 && (
                <SettingsGroup
                  title={<CountedTitle label={t("project.group.subagents")} count={visibleAgentRows.length} />}
                  action={(
                    <span className="settings-group-actions">
                      <ConfigButton size="small" onClick={() => setImportOpen(true)} disabled={locked}>{t("agents.import")}</ConfigButton>
                      <ConfigButton size="small" onClick={() => { editor.beginCreate(); setAgentPage(true); }} disabled={locked}>{t("agents.new")}</ConfigButton>
                    </span>
                  )}
                >
                  {subagentsInactive && <p role="status" className="settings-row-message">{t("agents.inactiveNotice")}</p>}
                  {visibleAgentRows.map((row) => {
                    const state = row.projectOnly ? t("project.projectOnly") : null;
                    return (
                      <SettingsLinkRow
                        key={row.name}
                        label={row.label}
                        description={<>{row.description}{state && <> · {state}</>}</>}
                        muted={!row.available}
                        title={row.name}
                        onOpen={() => { editor.open(row.name); setAgentPage(true); }}
                      >
                        <SettingsScopeControl
                          overridden={row.projectOnly ? undefined : row.stub || row.customized}
                          onReset={() => restoreAgent(row)}
                          checked={row.available}
                          disabled={locked || row.enableBlocked}
                          label={row.label}
                          onChange={(enabled) => void setAgentAvailability(row.name, enabled)}
                        />
                      </SettingsLinkRow>
                    );
                  })}
                </SettingsGroup>
              )}
              {mcp?.errors.map((message) => <p key={message} role="alert" className="settings-row-message is-error">{message}</p>)}
              {visibleMcpServers.length + visibleBuiltins.length > 0 && (
                <SettingsGroup title={<CountedTitle label={t("settings.mcp")} count={visibleMcpServers.length + visibleBuiltins.length} />}>
                  {mcpBuiltinOff && visibleMcpServers.length > 0 && <p role="status" className="settings-row-message">{t("mcp.builtinOff")}</p>}
                  {/* First: the MCP servers switch describes "the servers below". */}
                  {visibleBuiltins.map((item) => itemRow(item, false, builtinLabel(item), ""))}
                  {visibleMcpServers.map((server) => {
                    const replaces = server.scope === "project" && mcpReplaced.has(server.name);
                    const state = server.scope === "project" ? t(replaces ? "mcp.overridden" : "project.projectOnly") : null;
                    return (
                      <div key={`${server.scope}:${server.name}`} className="settings-row" title={server.scope === "project" ? mcp?.project?.path : mcp?.globalPath}>
                        <div className="settings-row-copy">
                          <span className={`settings-row-label${server.enabled ? "" : " is-dim"}`}>{server.name}</span>
                          <span className="settings-row-description">{server.description ?? shortenPath(server.transport)}{state && <> · {state}</>}</span>
                        </div>
                        <div className="settings-row-control">
                          <SettingsScopeControl
                            overridden={server.scope === "project" ? undefined : Boolean(server.projectOverride)}
                            onReset={() => void run(() => mcpRequest("DELETE", { name: server.name }), true)}
                            checked={server.enabled}
                            disabled={locked}
                            label={server.name}
                            onChange={(enabled) => void setMcpEnabled(server, enabled)}
                          />
                        </div>
                      </div>
                    );
                  })}
                </SettingsGroup>
              )}
              {packages.length > 0 && (
                <SettingsGroup title={<CountedTitle label={t("project.group.packages")} count={packages.length} />}>
                  {packages.flatMap((group) => {
                    const loaded = group.items.filter((item) => item.enabled).length;
                    const editable = group.items.every((item) => item.editable);
                    const open = Boolean(needle) || expanded.has(group.key);
                    const toggleOpen = () => setExpanded((current) => {
                      const next = new Set(current);
                      if (next.has(group.key)) next.delete(group.key);
                      else next.add(group.key);
                      return next;
                    });
                    return [
                      <SettingsLinkRow
                        key={group.key}
                        label={(
                          <span className="settings-disclosure-label">
                            <svg className="settings-disclosure" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
                              <path d={open ? "m6 9 6 6 6-6" : "m9 18 6-6-6-6"} />
                            </svg>
                            {group.label}
                          </span>
                        )}
                        description={<>{shortenPath(group.source)} · {t("project.loadedCount", { loaded, total: group.items.length })}{!editable && <> · {t("project.handWritten")}</>}</>}
                        muted={loaded === 0}
                        title={group.source}
                        onOpen={toggleOpen}
                      >
                        <SettingsScopeControl
                          overridden={group.scope === "project" ? undefined : group.items.some((item) => item.overridden)}
                          onReset={() => void run(() => resetProjectResources(group.items, post), true)}
                          checked={loaded > 0}
                          disabled={locked || !editable}
                          label={group.label}
                          onChange={(enabled) => void setEnabled(group.items, enabled)}
                        />
                      </SettingsLinkRow>,
                      ...(open ? group.items.filter((item) => matches(group, item)).map((item) => itemRow(item, true)) : []),
                    ];
                  })}
                </SettingsGroup>
              )}
              {standalone.map((group) => (
                <SettingsGroup
                  key={group.key}
                  title={<CountedTitle label={t(group.scope === "project" ? "project.group.projectLocal" : "project.group.standalone")} count={group.items.filter((item) => matches(group, item)).length} />}
                >
                  {group.items.filter((item) => matches(group, item)).map((item) => itemRow(item, false))}
                </SettingsGroup>
              ))}
              {standalone.length === 0 && packages.length === 0 && visibleAgentRows.length === 0 && visibleMcpServers.length === 0 && visibleBuiltins.length === 0 && <p className="settings-row-message">{t("skills.noResults")}</p>}
            </>
          )}
        </div>
      </div>
      {importOpen && (
        <AgentsImportDialog
          cwd={cwd}
          fixedScope="project"
          onClose={() => setImportOpen(false)}
          onImported={() => { void loadAgentProfiles(); setReloadNeeded(true); onChanged?.(); }}
        />
      )}
    </ConfigPanelShell>
  );
}
