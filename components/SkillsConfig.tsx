"use client";

import { useAsyncAction } from "@/hooks/useAsyncAction";
import { useUpdateCheck } from "@/hooks/useUpdateCheck";
import { requestJson } from "@/lib/fetch-json";
import { useCachedResource } from "@/hooks/useCachedResource";
import { errorMessage } from "@/lib/errors";
import { useState, useEffect, useCallback, useRef } from "react";
import { isImeComposing } from "@/lib/ime";
import { useI18n } from "@/hooks/useI18n";
import { useConfirm } from "@/hooks/useConfirm";
import { settingsUrls } from "@/lib/settings-cache";
import type {
  SkillInfo as Skill,
  SkillInstallScope,
  SkillSearchResult,
  SkillsResponse,
  SkillUpdateResult,
} from "@/lib/api-types";
import { ProjectOverrideTag } from "./ProjectOverride";
import { ReloadNotice } from "./ReloadNotice";
import { MarkdownBody } from "./MarkdownBody";
import { bodyWithoutRepeatedTitle } from "@/lib/frontmatter";
import { SettingsScopeRow } from "./SettingsScope";
import {
  shortenPath,
  SettingsMessage,
  ConfigButton,
  ConfigPanelShell,
  ConfigSwitch,
  CountedTitle,
  SettingsBackLink,
  SettingsDetailPage,
  SettingsGroup,
  SettingsLinkRow,
  SettingsLoading,
  SettingsRow,
  SettingsSearch,
  InstallScopeRow,
} from "./SettingsUi";

/** A package owns its SKILL.md: writing to it dirties a git checkout or is lost on update. */
function isPackageSkill(skill: Skill): boolean {
  return skill.sourceInfo?.origin === "package";
}

/** A standalone skill file inside this project (`.pi/skills`, `.agents/skills`, project settings paths). */
function isProjectFile(skill: Skill): boolean {
  return !isPackageSkill(skill) && skill.sourceInfo?.scope === "project";
}

/** Readable package name from a pi package source: npm spec, git URL, or local path. */
export function packageDisplayName(source: string): string {
  const bare = source.replace(/^(npm|git|github|https?|ssh):/, "").replace(/[\/]+$/, "");
  const last = bare.startsWith("@") && !bare.includes("/") ? bare : bare.split(/[\/]/).pop() ?? bare;
  return last.replace(/(.)@.*$/, "$1") || source;
}

/** Where a skill comes from, which is how the list is grouped. */
function sourceGroup(skill: Skill): { key: string; kind: "mine" | "projectFiles" | "package"; name?: string } {
  if (isPackageSkill(skill)) {
    const source = skill.sourceInfo.source ?? "";
    return { key: `package:${source}`, kind: "package", name: packageDisplayName(source) };
  }
  return isProjectFile(skill) ? { key: "projectFiles", kind: "projectFiles" } : { key: "mine", kind: "mine" };
}

/** Switched on for the page's scope: the global switch, or the effective state when there is none. */
function isOn(skill: Skill): boolean {
  return skill.globalEnabled ?? skill.enabled;
}

export function orderSkillsByDormancy<
  T extends Pick<Skill, "disableModelInvocation">,
>(skills: T[]): T[] {
  return [
    ...skills.filter((skill) => !skill.disableModelInvocation),
    ...skills.filter((skill) => skill.disableModelInvocation),
  ];
}

const skillUpdateKey = (update: SkillUpdateResult) => `${update.scope}\0${update.package}`;

type SkillError = { key: string | null; message: string };

export function skillErrorFor(error: SkillError | null, key: string | null): string | null {
  return error && (error.key === null || error.key === key) ? error.message : null;
}

function updateKey(skill: Skill): string | null {
  return skill.install
    ? `${skill.install.scope}\0${skill.install.package}`
    : null;
}

function shortVersion(version?: string): string {
  return version ? version.slice(0, 8) : "unknown";
}

export function SkillDetail({
  skill,
  cwd,
  onToggleEnabled,
  onToggleAutoInvoke,
  toggling,
  saveError,
  updateStatus,
  checkingUpdate,
  updating,
  updateError,
  onCheckUpdate,
  onUpdate,
  onDelete,
  deleting,
  deleteError,
}: {
  skill: Skill;
  cwd: string;
  onToggleEnabled: (skill: Skill) => void;
  onToggleAutoInvoke: (skill: Skill) => void;
  toggling: boolean;
  saveError: string | null;
  updateStatus?: SkillUpdateResult;
  checkingUpdate: boolean;
  updating: boolean;
  updateError: string | null;
  onCheckUpdate: () => void;
  onUpdate: () => void;
  onDelete: () => void;
  deleting: boolean;
  deleteError: string | null;
}) {
  const { t } = useI18n();
  const group = sourceGroup(skill);
  const autoInvoke = !skill.disableModelInvocation;

  function displayPath(p: string): string {
    if (isProjectFile(skill) && p.startsWith(cwd)) {
      const rel = p.slice(cwd.length).replace(/^[/\\]/, "");
      return `./${rel}`;
    }
    return shortenPath(p);
  }

  // The SKILL.md body (frontmatter already shows as name and description).
  const [instructions, setInstructions] = useState<{ text?: string; error?: string } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setInstructions(null);
    const params = new URLSearchParams({ cwd, filePath: skill.filePath });
    fetch(`/api/skills?${params}`, { signal: controller.signal })
      .then(async (response) => {
        const data = await response.json().catch(() => ({})) as { content?: unknown; error?: string };
        if (!response.ok || typeof data.content !== "string") throw new Error(data.error ?? `HTTP ${response.status}`);
        setInstructions({ text: bodyWithoutRepeatedTitle(data.content, skill.name) });
      })
      .catch((error) => {
        if (!controller.signal.aborted) setInstructions({ error: errorMessage(error) });
      });
    return () => controller.abort();
    // An update rewrites SKILL.md at the same path.
  }, [cwd, skill.filePath, skill.name, skill.install?.versionHash]);

  const updateAvailable = updateStatus?.state === "update-available";
  const statusText = checkingUpdate
    ? t("i18n.checking")
    : updateStatus && !updateAvailable
      ? updateStatus.state === "up-to-date"
        ? t("i18n.upToDate")
        : updateStatus.state === "unsupported"
          ? t("i18n.automaticChecksUnavailable")
          : updateStatus.message || t("i18n.checkFailed")
      : null;

  return (
    <SettingsDetailPage
      title={skill.name}
      meta={(
        <>
          <span className={`config-scope-tag${group.kind === "projectFiles" ? " is-project" : ""}`}>
            {group.kind === "package" ? t("skills.group.package", { name: group.name ?? "" }) : t(group.kind === "mine" ? "skills.group.mine" : "skills.group.projectFiles")}
          </span>
          <span className="config-detail-path" title={skill.filePath}>{displayPath(skill.filePath)}</span>
        </>
      )}
      description={skill.description}
    >
      <SettingsGroup>
        <SettingsScopeRow
          checked={skill.globalEnabled ?? skill.enabled}
          disabled={skill.globalEnabled === null}
          loading={toggling}
          onChange={() => onToggleEnabled(skill)}
        >
          {skill.globalEnabled === null && <span className="settings-row-status">{t("project.projectOnly")}</span>}
        </SettingsScopeRow>
        {/* A property of the skill file: it applies wherever the skill is loaded, so a skill off globally but on in a project stays editable. */}
        <SettingsRow
          label={t("skills.modelInvocation")}
        >
          {isPackageSkill(skill) && <span className="settings-row-status">{t("skills.fromPlugin")}</span>}
          <ConfigSwitch
            checked={autoInvoke}
            disabled={isPackageSkill(skill)}
            loading={toggling}
            label={t("skills.modelInvocation")}
            onChange={() => onToggleAutoInvoke(skill)}
          />
        </SettingsRow>
        {saveError && <SettingsMessage>{saveError}</SettingsMessage>}
        {skill.install && (
          <SettingsRow
            label={t("i18n.version")}
            description={(
              <>
                <span>{shortVersion(updateStatus?.currentVersion ?? skill.install.versionHash)}</span>
                {updateAvailable && <> → <span className="is-accent">{shortVersion(updateStatus.latestVersion)}</span></>}
                {statusText && <> · <span className={updateStatus?.state === "error" ? "is-error" : undefined}>{statusText}</span></>}
              </>
            )}
          >
            {updateAvailable ? (
              <ConfigButton variant="primary" size="small" onClick={onUpdate} disabled={updating || checkingUpdate}>
                {updating ? t("i18n.updating") : t("i18n.update")}
              </ConfigButton>
            ) : skill.install.canCheckForUpdates && (
              <ConfigButton size="small" onClick={onCheckUpdate} disabled={checkingUpdate || updating}>
                {t("i18n.check")}
              </ConfigButton>
            )}
          </SettingsRow>
        )}
        {updateError && <SettingsMessage>{updateError}</SettingsMessage>}
        {skill.install?.skillsShUrl && (
          <SettingsRow label={t("skills.source")}>
            <a href={skill.install.skillsShUrl} target="_blank" rel="noreferrer" title={skill.install.skillsShUrl} className="settings-link">
              {skill.install.skillsShUrl.replace(/^https?:\/\//, "")} ↗
            </a>
          </SettingsRow>
        )}
      </SettingsGroup>

      <SettingsGroup title={t("skills.instructions")}>
        {instructions === null ? (
          <SettingsLoading label={t("i18n.loading")} />
        ) : instructions.error ? (
          <SettingsMessage>{instructions.error}</SettingsMessage>
        ) : instructions.text ? (
          <MarkdownBody className="markdown-file-preview settings-skill-instructions" cwd={skill.baseDir}>
            {instructions.text}
          </MarkdownBody>
        ) : (
          <p className="settings-row-message">{t("skills.noInstructions")}</p>
        )}
      </SettingsGroup>

      <SettingsGroup>
        <SettingsRow label={t("skills.deleteTitle")}>
          {!skill.removable && (isPackageSkill(skill) || isProjectFile(skill)) && <span className="settings-row-status">{t(isProjectFile(skill) ? "project.projectOnly" : "skills.fromPlugin")}</span>}
          <ConfigButton variant="danger" size="small" onClick={onDelete} disabled={deleting || !skill.removable}>
            {t("i18n.delete")}
          </ConfigButton>
        </SettingsRow>
        {deleteError && <SettingsMessage>{deleteError}</SettingsMessage>}
      </SettingsGroup>
    </SettingsDetailPage>
  );
}

function AddSkillPanel({
  cwd,
  installedPackages,
  projectResourcesLoaded,
  onInstalled,
}: {
  cwd: string;
  installedPackages: Record<SkillInstallScope, ReadonlySet<string>>;
  projectResourcesLoaded: boolean;
  onInstalled: () => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SkillSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [installing, setInstalling] = useState<string | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [newlyInstalledPkgs, setNewlyInstalledPkgs] = useState<Set<string>>(
    new Set(),
  );
  const [scope, setScope] = useState<"global" | "project">("global");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const searchInFlight = useRef(false);
  const search = useCallback(async (q: string) => {
    if (!q.trim() || searchInFlight.current) return;
    searchInFlight.current = true;
    setSearching(true);
    setSearchError(null);
    setResults([]);
    try {
      const res = await fetch("/api/skills/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: q.trim() }),
      });
      const d = (await res.json()) as {
        results?: SkillSearchResult[];
        error?: string;
      };
      if (d.error) {
        setSearchError(d.error);
        return;
      }
      setResults(d.results ?? []);
      if ((d.results ?? []).length === 0) setSearchError(t("skills.noResults"));
    } catch (e) {
      setSearchError(String(e));
    } finally {
      searchInFlight.current = false;
      setSearching(false);
    }
  }, [t]);

  const install = useCallback(
    async (pkg: string) => {
      setInstalling(pkg);
      setInstallError(null);
      try {
        const res = await fetch("/api/skills/install", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ package: pkg, scope, cwd }),
        });
        const d = (await res.json()) as { success?: boolean; error?: string };
        if (!res.ok || d.error) {
          setInstallError(d.error ?? `HTTP ${res.status}`);
          return;
        }
        setNewlyInstalledPkgs((prev) =>
          new Set(prev).add(`${scope}:${pkg}`),
        );
        onInstalled();
      } catch (e) {
        setInstallError(String(e));
      } finally {
        setInstalling(null);
      }
    },
    [onInstalled, scope, cwd],
  );

  return (
    <SettingsDetailPage
      title={<>{t("i18n.addSkill")} <a href="https://skills.sh" target="_blank" rel="noreferrer" className="settings-link settings-title-link">skills.sh ↗</a></>}
    >
      <SettingsGroup>
        <div className="settings-search">
          <label className="settings-search-field settings-search-field-wide">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && !searching) void search(query);
              }}
              placeholder={t("i18n.skillSearchPlaceholder")}
              aria-label={t("i18n.skillSearchPlaceholder")}
            />
          </label>
          <ConfigButton
            variant="primary"
            onClick={() => search(query)}
            disabled={searching || !query.trim()}
          >
            {searching ? t("i18n.searching") : t("i18n.search")}
          </ConfigButton>
        </div>
        <InstallScopeRow value={scope} onChange={setScope} projectResourcesLoaded={projectResourcesLoaded} />
        {searchError && <SettingsMessage>{searchError}</SettingsMessage>}
        {installError && <SettingsMessage>{installError}</SettingsMessage>}
      </SettingsGroup>

      {results.length > 0 && (
        <SettingsGroup title={`${t("skills.results")} · ${results.length}`}>
          {results.map((r) => {
            const isInstalled =
              installedPackages[scope].has(r.package) ||
              newlyInstalledPkgs.has(`${scope}:${r.package}`);
            const isInstalling = installing === r.package;
            // "owner/repo@skill": the skill is the name, the repo is where it comes from.
            const atIdx = r.package.indexOf("@");
            const repopart = atIdx > -1 ? r.package.slice(0, atIdx) : r.package;
            const skillpart = atIdx > -1 ? r.package.slice(atIdx + 1) : null;
            return (
              <SettingsRow
                key={r.package}
                label={skillpart ?? repopart}
                description={(
                  <>
                    <span>{repopart}</span>
                    {" · "}{r.installs}
                    {r.url && <>{" · "}<a href={r.url} target="_blank" rel="noreferrer" className="settings-link">skills.sh ↗</a></>}
                  </>
                )}
              >
                {isInstalled ? (
                  <span className="settings-row-status is-success">✓ {t("i18n.installed")}</span>
                ) : (
                  <ConfigButton size="small" onClick={() => void install(r.package)} disabled={installing !== null}>
                    {isInstalling ? t("i18n.installing") : t("i18n.install")}
                  </ConfigButton>
                )}
              </SettingsRow>
            );
          })}
        </SettingsGroup>
      )}
    </SettingsDetailPage>
  );
}

export function SkillsConfig({
  cwd,
  sessionId = null,
  onReloaded,
  onChanged,
  openSkill = null,
  onOpenSkillHandled,
}: {
  cwd: string;
  sessionId?: string | null;
  onReloaded?: () => void;
  /** A global switch changed what the Plugins/Project pages show. */
  onChanged?: () => void;
  /** A skill file another page asked to show; cleared through onOpenSkillHandled. */
  openSkill?: string | null;
  onOpenSkillHandled?: () => void;
}) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const { data, loading, error, reload } = useCachedResource<Partial<SkillsResponse>>(settingsUrls.skills(cwd), { formatError: String });
  const skills = data?.skills ?? [];
  const projectResourcesLoaded = data?.projectResourcesLoaded ?? true;
  const loadSkills = () => reload().catch(() => undefined);
  const [selected, setSelected] = useState<string | null>(null);
  const [toggling, setToggling] = useState<Set<string>>(new Set());
  const [saveError, setSaveError] = useState<SkillError | null>(null);
  const [view, setView] = useState<"list" | "detail" | "add">("list");
  const [filter, setFilter] = useState("");
  useEffect(() => {
    if (!openSkill) return;
    setSelected(openSkill);
    setView("detail");
    onOpenSkillHandled?.();
  }, [openSkill, onOpenSkillHandled]);
  const selectedSkill = skills.find((s) => s.filePath === selected) ?? null;
  const selectedKey = selectedSkill && updateKey(selectedSkill);
  const { statuses: updateStatuses, setStatuses: setUpdateStatuses, checking: checkingUpdates, checkingAll, failure: updateError, setError: setUpdateError, check } = useUpdateCheck<SkillUpdateResult>("/api/skills/check", cwd, skillUpdateKey);
  const { busy: updatingSkill, run: runUpdate } = useAsyncAction<string>((message) => setUpdateError(message, selectedKey));
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const { busy: deletingSkill, run: runDelete } = useAsyncAction<string>(setDeleteError);
  const [reloadNeeded, setReloadNeeded] = useState(false);

  const checkForUpdates = (skill?: Skill) => check(
    (skill ? [skill] : skills).map(updateKey).filter((key): key is string => key !== null),
    skill && { package: skill.install?.package, scope: skill.install?.scope },
  );

  const updateInstalledSkill = async () => {
    const install = selectedSkill?.install;
    if (!install || !selectedKey) return;
    await runUpdate(selectedKey, async () => {
      const data = await requestJson<{ success?: boolean; skill?: Skill }>("/api/skills/update", "POST", { cwd, package: install.package, scope: install.scope }, data => Boolean(data?.success));
      await loadSkills();
      const versionHash = data.skill?.install?.versionHash;
      setUpdateStatuses((current) => ({ ...current, [selectedKey]: {
        package: install.package, scope: install.scope, state: "up-to-date", currentVersion: versionHash, latestVersion: versionHash,
      } }));
    });
  };

  const patchSkill = async (skill: Skill, change: { enabled: boolean } | { disableModelInvocation: boolean }) => {
    setToggling((s) => new Set(s).add(skill.filePath));
    setSaveError(null);
    try {
      const res = await fetch("/api/skills", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, filePath: skill.filePath, ...change }),
      });
      const d = (await res.json()) as { success?: boolean; error?: string; code?: string };
      if (!res.ok || d.error) {
        const message = d.code === "read_only" ? t("skills.readOnly", { path: skill.filePath }) : d.error ?? `HTTP ${res.status}`;
        setSaveError({ key: skill.filePath, message });
        return;
      }
      // Switching a skill on or off also moves its effective and project state: reload the list.
      await loadSkills();
      setReloadNeeded(true);
      if ("enabled" in change) onChanged?.();
    } catch (e) {
      setSaveError({ key: skill.filePath, message: String(e) });
    } finally {
      setToggling((s) => {
        const n = new Set(s);
        n.delete(skill.filePath);
        return n;
      });
    }
  };

  const toggleEnabled = (skill: Skill) => patchSkill(skill, { enabled: !skill.globalEnabled });
  const toggleAutoInvoke = (skill: Skill) => patchSkill(skill, { disableModelInvocation: !skill.disableModelInvocation });

  const deleteSkill = async (skill: Skill) => {
    const message = [
      t("skills.deleteConfirm", { path: shortenPath(skill.filePath) }),
      skill.install ? t("skills.deleteViaSkillsSh") : null,
    ].filter(Boolean).join("\n\n");
    if (!(await confirm(message, { danger: true, confirmLabel: t("i18n.delete") }))) return;
    await runDelete(skill.filePath, async () => {
      await requestJson<{ success?: boolean }>("/api/skills", "DELETE", { cwd, filePath: skill.filePath }, data => Boolean(data?.success));
      setSelected(null);
      setView("list");
      await loadSkills();
      setReloadNeeded(true);
    });
  };

  const openList = () => { setView("list"); setDeleteError(null); };
  const availableUpdates = Object.values(updateStatuses).filter((status) => status.state === "update-available").length;
  const needle = filter.trim().toLowerCase();
  const filterTerms = needle ? needle.split(/\s+/) : [];
  const visibleSkills = filterTerms.length
    ? skills.filter((skill) => {
      const haystack = `${skill.name} ${skill.description}`.toLowerCase();
      return filterTerms.every((term) => haystack.includes(term));
    })
    : skills;
  // Grouped by where a skill comes from: yours, this project's files, then one group per package.
  const sourceGroups = new Map<string, { label: string; rank: string; skills: Skill[] }>();
  for (const skill of skills) {
    const group = sourceGroup(skill);
    if (sourceGroups.has(group.key)) continue;
    sourceGroups.set(group.key, group.kind === "package"
      ? { label: t("skills.group.package", { name: group.name ?? "" }), rank: `2${group.name}`, skills: [] }
      : { label: t(group.kind === "mine" ? "skills.group.mine" : "skills.group.projectFiles"), rank: group.kind === "mine" ? "0" : "1", skills: [] });
  }
  const matches = (key: string) => (skill: Skill) => sourceGroup(skill).key === key;
  const groups = [...sourceGroups.entries()]
    .sort(([, a], [, b]) => a.rank.localeCompare(b.rank))
    .map(([key, group]) => ({ label: group.label, skills: orderSkillsByDormancy(visibleSkills.filter(matches(key))) }))
    .filter((group) => group.skills.length > 0);

  return (
    <ConfigPanelShell title={t("common.skills")}>
      {reloadNeeded && <ReloadNotice sessionId={sessionId} onReloaded={onReloaded} onDone={() => setReloadNeeded(false)} />}
      <div className="settings-scroll">
        <div key={loading ? "loading" : view} className="settings-page">
          {view === "add" ? (
            <>
              <SettingsBackLink label={t("common.skills")} onClick={openList} />
              <AddSkillPanel
                cwd={cwd}
                projectResourcesLoaded={projectResourcesLoaded}
                installedPackages={{
                  global: new Set(skills.filter((skill) => skill.install?.scope === "global").map((skill) => skill.install!.package)),
                  project: new Set(skills.filter((skill) => skill.install?.scope === "project").map((skill) => skill.install!.package)),
                }}
                onInstalled={() => { void loadSkills(); }}
              />
            </>
          ) : view === "detail" && selectedSkill ? (
            <>
              <SettingsBackLink label={t("common.skills")} onClick={openList} />
              <SkillDetail
                key={selectedSkill.filePath}
                skill={selectedSkill}
                cwd={cwd}
                onToggleEnabled={(skill) => void toggleEnabled(skill)}
                onToggleAutoInvoke={(skill) => void toggleAutoInvoke(skill)}
                toggling={toggling.has(selectedSkill.filePath)}
                saveError={skillErrorFor(saveError, selectedSkill.filePath)}
                updateStatus={selectedKey ? updateStatuses[selectedKey] : undefined}
                checkingUpdate={selectedKey ? checkingUpdates.has(selectedKey) : false}
                updating={updatingSkill !== null && updatingSkill === selectedKey}
                updateError={skillErrorFor(updateError, selectedKey)}
                onCheckUpdate={() => void checkForUpdates(selectedSkill)}
                onUpdate={() => void updateInstalledSkill()}
                onDelete={() => void deleteSkill(selectedSkill)}
                deleting={deletingSkill === selectedSkill.filePath}
                deleteError={deleteError}
              />
            </>
          ) : (
            <>
              {!projectResourcesLoaded && <p role="status" className="settings-row-message is-warning">{t("trust.skillsNotLoaded")}</p>}
              <div className="settings-toolbar">
                <SettingsSearch value={filter} onChange={setFilter} placeholder={t("skills.filterPlaceholder")} />
                <span className="settings-toolbar-spacer" />
                {skills.some((skill) => Boolean(skill.install)) && (
                  <ConfigButton size="small" variant="ghost" onClick={() => void checkForUpdates()} disabled={checkingAll || updatingSkill !== null}>
                    {checkingAll ? t("i18n.checking") : availableUpdates > 0 ? `${t("i18n.checkUpdates")} · ${availableUpdates}` : t("i18n.checkUpdates")}
                  </ConfigButton>
                )}
                <ConfigButton size="small" onClick={() => setView("add")}>{t("i18n.addSkill")}</ConfigButton>
              </div>
              {updateError?.key === null && <SettingsMessage>{updateError.message}</SettingsMessage>}
              {loading ? (
                <SettingsLoading label={t("i18n.loading")} />
              ) : error ? (
                <SettingsMessage>{error}</SettingsMessage>
              ) : groups.length === 0 ? (
                <p className="settings-row-message">{needle ? t("skills.noResults") : t("i18n.noSkills")}</p>
              ) : groups.map((group) => (
                <SettingsGroup key={group.label} title={<CountedTitle label={group.label} count={group.skills.length} />}>
                  {group.skills.map((skill) => {
                    const key = updateKey(skill);
                    const rowError = skillErrorFor(saveError, skill.filePath)
                      ?? (updateError?.key ? skillErrorFor(updateError, key) : null);
                    const hasUpdate = key ? updateStatuses[key]?.state === "update-available" : false;
                    return (
                      <SettingsLinkRow
                        key={skill.filePath}
                        label={(
                          <>
                            {skill.name}
                            {skill.disableModelInvocation && <span className="settings-row-tag">{t("skills.tag.manual")}</span>}
                            {skill.install?.skillsShUrl && <span className="settings-row-tag">skills.sh</span>}
                          </>
                        )}
                        description={rowError ? <SettingsMessage inline>{rowError}</SettingsMessage> : skill.description}
                        muted={!isOn(skill)}
                        title={skill.filePath}
                        onOpen={() => { setSelected(skill.filePath); setDeleteError(null); setView("detail"); }}
                      >
                        {hasUpdate && <span className="settings-row-status is-accent">{t("i18n.updateAvailable")}</span>}
                        <ProjectOverrideTag value={skill.projectOverride} />
                        {skill.globalEnabled === null && <span className="settings-row-status">{t("project.projectOnly")}</span>}
                        <ConfigSwitch
                          checked={skill.globalEnabled ?? skill.enabled}
                          disabled={skill.globalEnabled === null}
                          loading={toggling.has(skill.filePath)}
                          label={t("settings.scope.default")}
                          onChange={() => void toggleEnabled(skill)}
                        />
                      </SettingsLinkRow>
                    );
                  })}
                </SettingsGroup>
              ))}
            </>
          )}
        </div>
      </div>
    </ConfigPanelShell>
  );
}
