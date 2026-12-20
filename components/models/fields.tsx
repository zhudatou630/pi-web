"use client";

import { useEffect, useRef, useState, type KeyboardEventHandler, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { THINKING_LEVELS, THINKING_LEVEL_LABELS } from "@/lib/thinking-levels";
import {
  serializeHeaderRows,
  setThinkingLevelState,
  thinkingLevelState,
  updateHeaderRow,
  type CompatChoice,
  type HeaderRow,
  type ThinkingLevelMap,
  type ThinkingLevelState,
} from "../models-config-helpers";
import { ModalDialog } from "../ModalDialog";
import { Select as SelectField } from "../Select";
import { ConfigButton, SettingsRow, SettingsSegmented } from "../SettingsUi";

// ── Inputs ────────────────────────────────────────────────────────────────────

export function TextInput({ value, onChange, placeholder, disabled, id }: {
  value: string; onChange: (v: string) => void; placeholder?: string; disabled?: boolean; id?: string;
}) {
  return (
    <input
      id={id}
      className="models-input"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      disabled={disabled}
    />
  );
}

export function SecretTextInput({ value, onChange, placeholder, onKeyDown }: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  onKeyDown?: KeyboardEventHandler<HTMLInputElement>;
}) {
  const [visible, setVisible] = useState(false);
  const { t } = useI18n();

  useEffect(() => {
    if (!value) setVisible(false);
  }, [value]);

  return (
    <div className="models-secret">
      <input
        type={visible ? "text" : "password"}
        className="models-input"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
      />
      <button
        type="button"
        className="models-secret-toggle"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? t("i18n.hideDetails") : t("i18n.showDetails")}
        title={visible ? t("i18n.hideDetails") : t("i18n.showDetails")}
      >
        {visible ? (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M17.94 17.94A10.94 10.94 0 0 1 12 20C7 20 2.73 16.89 1 12a18.45 18.45 0 0 1 5.06-6.94" />
            <path d="M9.9 4.24A10.94 10.94 0 0 1 12 4c5 0 9.27 3.11 11 8a18.5 18.5 0 0 1-2.16 3.19" />
            <path d="M14.12 14.12A3 3 0 0 1 9.88 9.88" />
            <path d="M1 1l22 22" />
          </svg>
        ) : (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8S1 12 1 12Z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        )}
      </button>
    </div>
  );
}

export function NumInput({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  return <input type="number" className="models-input" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} />;
}

export function Select({ value, onChange, options, required }: { value: string; onChange: (v: string) => void; options: readonly string[]; required?: boolean }) {
  const { t } = useI18n();
  return (
    <SelectField
      value={value}
      onChange={onChange}
      options={[...(required ? [] : [{ value: "", label: t("models.useDefault") }]), ...options.map((o) => ({ value: o, label: o }))]}
    />
  );
}

/** Default / On / Off for a setting pi auto-detects when the model leaves it unset. */
export function CompatChoiceRow({ label, value, onChange, nested }: {
  label: string;
  value: CompatChoice;
  onChange: (v: CompatChoice) => void;
  nested?: boolean;
}) {
  const { t } = useI18n();
  return (
    <SettingsRow label={label} nested={nested} stacked>
      <SettingsSegmented
        label={label}
        value={value}
        onChange={onChange}
        options={[
          { value: "default", label: t("i18n.default") },
          { value: "on", label: t("models.choiceOn") },
          { value: "off", label: t("models.choiceOff") },
        ]}
      />
    </SettingsRow>
  );
}

/** Section heading in the style of the General settings page. */
export function SectionHeading({ title, hint, actions }: { title: ReactNode; hint?: string; actions?: ReactNode }) {
  return (
    <div className="models-section-header">
      <div className="models-section-heading">
        <h3 className="settings-group-title">{title}</h3>
        {hint && <p className="settings-row-description">{hint}</p>}
      </div>
      {actions && <span className="models-form-actions">{actions}</span>}
    </div>
  );
}

/** A section that folds: its title is the toggle, styled like a section heading. */
export function Disclosure({ title, summary, open, onToggle, controls }: {
  title: string; summary?: string; open: boolean; onToggle: () => void; controls?: string;
}) {
  return (
    <h3 className="models-disclosure-heading">
      <button type="button" className="models-disclosure" onClick={onToggle} aria-expanded={open} aria-controls={controls}>
        <span className="models-disclosure-copy">
          <strong>{title}</strong>
          {summary && <span>{summary}</span>}
        </span>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="models-disclosure-chevron">
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>
    </h3>
  );
}

export function Hint({ children }: { children: ReactNode }) {
  return <span className="models-hint">{children}</span>;
}

export function Notice({ tone = "info", children, action }: { tone?: "info" | "warning" | "danger" | "success"; children: ReactNode; action?: ReactNode }) {
  return (
    <div className={`models-notice is-${tone}`} role={tone === "danger" ? "alert" : "status"}>
      <div className="models-notice-body">{children}</div>
      {action}
    </div>
  );
}

// ── Header list ───────────────────────────────────────────────────────────────

// Editable key/value request-header list for a provider or model. Rows stay
// local so a blank draft is never persisted as an invalid HTTP header name.
export function HeaderListEditor({ headers, onChange }: {
  headers: Record<string, string> | undefined;
  onChange: (h: Record<string, string> | undefined) => void;
}) {
  const { t } = useI18n();
  const [rows, setRows] = useState<HeaderRow[]>(() => Object.entries(headers ?? {}).map(
    ([name, value], id) => ({ id, name, value }),
  ));
  const nextRowIdRef = useRef(rows.length);

  const applyRows = (next: HeaderRow[]): void => {
    setRows(next);
    onChange(serializeHeaderRows(next));
  };
  const setEntry = (id: number, changes: Partial<Pick<HeaderRow, "name" | "value">>): void => {
    applyRows(updateHeaderRow(rows, id, changes));
  };
  const removeEntry = (id: number): void => {
    applyRows(rows.filter((row) => row.id !== id));
  };
  return (
    <div className="models-header-list">
      {rows.map((row) => (
        <div key={row.id} className="models-header-row">
          <input className="models-input" value={row.name} onChange={(e) => setEntry(row.id, { name: e.target.value })} placeholder="Header-Name" aria-label={t("models.headerName")} />
          <input className="models-input" value={row.value} onChange={(e) => setEntry(row.id, { value: e.target.value })} placeholder="value" aria-label={t("models.headerValue")} />
          <button type="button" className="models-icon-button is-danger" onClick={() => removeEntry(row.id)} aria-label={t("i18n.remove")} title={t("i18n.remove")}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M18 6 6 18M6 6l12 12" /></svg>
          </button>
        </div>
      ))}
      <ConfigButton size="small" className="models-self-start" onClick={() => setRows((current) => [
        ...current,
        { id: nextRowIdRef.current++, name: "", value: "" },
      ])}>
        {t("models.addHeader")}
      </ConfigButton>
    </div>
  );
}

// ── Thinking level map ────────────────────────────────────────────────────────

/** Per level: what pi offers (unsupported / supported) or the provider value it sends instead. */
export function ThinkingLevelMapEditor({
  value,
  onChange,
  explicit = false,
}: {
  value: ThinkingLevelMap | undefined;
  onChange: (v: ThinkingLevelMap | undefined) => void;
  /** Built-in model override: write every choice, see `setThinkingLevelState`. */
  explicit?: boolean;
}) {
  const { t } = useI18n();
  // A custom value equal to the level name is just "supported"; keep it shown as Custom while edited.
  const [customLevels, setCustomLevels] = useState<ReadonlySet<string>>(() => new Set());

  const setState = (level: string, state: ThinkingLevelState) => {
    setCustomLevels((current) => {
      const next = new Set(current);
      if (state === "custom") next.add(level);
      else next.delete(level);
      return next;
    });
    onChange(setThinkingLevelState(value, level, state, explicit));
  };

  return (
    <div className="models-thinking-map">
      {THINKING_LEVELS.map((level) => {
        const raw = value?.[level];
        const state = customLevels.has(level) && typeof raw === "string" ? "custom" : thinkingLevelState(value, level);
        const label = THINKING_LEVEL_LABELS[level];
        return (
          <div key={level} className={`models-thinking-row is-${state}`}>
            <span className="models-thinking-level">{label}</span>
            <div className="models-segmented" role="radiogroup" aria-label={label}>
              <button type="button" role="radio" aria-checked={state === "unsupported"} className="is-danger" onClick={() => setState(level, "unsupported")}>
                {t("models.levelUnsupported")}
              </button>
              <button type="button" role="radio" aria-checked={state === "supported"} onClick={() => setState(level, "supported")}>
                {t("models.levelSupported")}
              </button>
              <button type="button" role="radio" aria-checked={state === "custom"} onClick={() => setState(level, "custom")}>
                {t("models.levelCustom")}
              </button>
            </div>
            <input
              className="models-input models-thinking-input"
              value={state === "custom" && typeof raw === "string" ? raw : ""}
              onChange={(e) => {
                setCustomLevels((current) => new Set(current).add(level));
                onChange({ ...value, [level]: e.target.value });
              }}
              onFocus={() => { if (state !== "custom") setState(level, "custom"); }}
              placeholder={level}
              maxLength={10}
              aria-label={`${label} ${t("models.levelCustom")}`}
            />
          </div>
        );
      })}
    </div>
  );
}

// ── Dialog shell ──────────────────────────────────────────────────────────────

/** Nested dialog inside Settings. Escape closes only this layer. */
export function ModelsDialog({ title, description, width = 560, onClose, children, footer, header }: {
  title?: string;
  description?: string;
  width?: number;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  /** Replaces the title block, e.g. with a search field. */
  header?: ReactNode;
}) {
  return (
    <ModalDialog className="models-dialog-backdrop" aria-label={title} onClose={onClose}>
      <div className="models-dialog" style={{ width }}>
        {header ?? (
          <div className="models-dialog-header">
            <strong>{title}</strong>
            {description && <span>{description}</span>}
          </div>
        )}
        <div className="models-dialog-body">{children}</div>
        {footer && <div className="models-dialog-footer">{footer}</div>}
      </div>
    </ModalDialog>
  );
}
