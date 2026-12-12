"use client";

import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import { useI18n } from "@/hooks/useI18n";
import { computeFlyoutStyle, hasFinePointer, isMousePointer, rectOf, type MenuRect } from "@/lib/menu-flyout";
import { THINKING_LEVEL_LABELS } from "@/lib/thinking-levels";
import { MenuCheck } from "./MenuCheck";

export interface ModelSelectorOption {
  provider: string;
  modelId: string;
  name: string;
  modelOrder?: number;
}

/** Thinking effort per row: a submenu beside each model that supports more than one level. */
export interface ModelSelectorThinking {
  levels: (option: ModelSelectorOption) => readonly string[] | null | undefined;
  /** What the row shows and what picking it applies: the current level for the selected model. */
  levelFor: (option: ModelSelectorOption) => string | null | undefined;
  /** The provider's own value for a level, shown on hover. */
  mappedValue?: (option: ModelSelectorOption, level: string) => string | null | undefined;
  onChange: (provider: string, modelId: string, level: string) => void;
}

interface ModelSelectorProps {
  options: ModelSelectorOption[];
  providerNames?: Record<string, string>;
  value?: { provider: string; modelId: string } | null;
  onChange: (provider: string, modelId: string) => void;
  onReselect?: (provider: string, modelId: string) => void;
  onClear?: () => void;
  thinking?: ModelSelectorThinking;
  emptyLabel?: string;
  selectedLabel?: string;
  disabled?: boolean;
  busy?: boolean;
  isAutoSelection?: boolean;
  ariaLabel?: string;
  variant?: "toolbar" | "field";
  placement?: "up" | "auto";
}

const MODEL_OPTION_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
// Room the effort flyout needs beside the list before it flips to the other side.
const FLYOUT_SPACE = 150;
// Height of the flyout's "Thinking" caption (.menu-surface-label plus its top padding).
const FLYOUT_CAPTION = 18;

function compareModelOptions(a: ModelSelectorOption, b: ModelSelectorOption): number {
  return MODEL_OPTION_COLLATOR.compare(a.provider, b.provider)
    || (a.modelOrder ?? Number.MAX_SAFE_INTEGER) - (b.modelOrder ?? Number.MAX_SAFE_INTEGER)
    || MODEL_OPTION_COLLATOR.compare(a.name || a.modelId, b.name || b.modelId)
    || MODEL_OPTION_COLLATOR.compare(a.modelId, b.modelId);
}

function levelLabel(level: string): string {
  return THINKING_LEVEL_LABELS[level as keyof typeof THINKING_LEVEL_LABELS] ?? level;
}

export const ModelSelector = memo(function ModelSelector({
  options,
  providerNames = {},
  value,
  onChange,
  onReselect,
  onClear,
  thinking,
  emptyLabel,
  selectedLabel,
  disabled = false,
  busy = false,
  isAutoSelection = false,
  ariaLabel,
  variant = "toolbar",
  placement = "up",
}: ModelSelectorProps) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [anchorLayout, setAnchorLayout] = useState<{ rect: MenuRect; viewportLeft: number; viewportTop: number; viewportWidth: number; viewportHeight: number } | null>(null);
  // The row whose effort list is open, beside the menu (`flyout`) or in its place.
  const [effort, setEffort] = useState<{ index: number; flyout: MenuRect | null; panel: MenuRect | null } | null>(null);
  const [effortActive, setEffortActive] = useState(-1);
  const locked = disabled || busy;
  const isValue = (option: ModelSelectorOption) => option.modelId === value?.modelId && option.provider === value?.provider;
  const sortedOptions = useMemo(() => [...options].sort(compareModelOptions), [options]);
  const modelsByProvider = useMemo(() => {
    const groups: { provider: string; options: ModelSelectorOption[] }[] = [];
    for (const option of sortedOptions) {
      const group = groups.at(-1);
      if (group?.provider === option.provider) group.options.push(option);
      else groups.push({ provider: option.provider, options: [option] });
    }
    return groups;
  }, [sortedOptions]);

  const valueOption = value ? options.find(isValue) ?? { ...value, name: value.modelId } : null;
  const currentName = selectedLabel ?? (valueOption
    ? valueOption.name
    : emptyLabel ?? (sortedOptions.length > 0 ? t("modelSelector.select") : t("modelSelector.none")));
  const effortLevels = (option: ModelSelectorOption | null | undefined) => {
    const levels = option && thinking?.levels(option);
    return levels && levels.length > 1 ? levels : null;
  };
  const shownLevel = (option: ModelSelectorOption | null | undefined) => (effortLevels(option) && thinking?.levelFor(option!)) || null;
  const currentLevel = selectedLabel ? null : shownLevel(valueOption);
  const selectableOptions = useMemo<(ModelSelectorOption | null)[]>(
    () => (onClear ? [null, ...sortedOptions] : sortedOptions),
    [onClear, sortedOptions],
  );
  const optionIndices = useMemo(
    () => new Map(selectableOptions.map((option, index) => [option, index])),
    [selectableOptions],
  );
  const selectedIndex = selectableOptions.findIndex((option) => option !== null ? isValue(option) : !value);
  const activeOptionIndex = activeIndex >= 0 && selectableOptions.length
    ? Math.min(activeIndex, selectableOptions.length - 1)
    : -1;
  const effortOption = effort ? selectableOptions[effort.index] ?? null : null;
  const openLevels = effortLevels(effortOption);
  const effortOpen = Boolean(effortOption && openLevels);
  const activeOptionId = effortOpen && effortActive >= 0
    ? `${listboxId}-level-${effortActive}`
    : activeOptionIndex >= 0 ? `${listboxId}-option-${activeOptionIndex}` : undefined;

  const updateAnchor = useCallback(() => {
    const rect = rectOf(buttonRef.current);
    if (!rect) return;
    // A pinch-zoom pan moves only these offsets: fixed coordinates and the trigger's rect stay put.
    const viewportLeft = window.visualViewport?.offsetLeft ?? 0;
    const viewportTop = window.visualViewport?.offsetTop ?? 0;
    const viewportWidth = window.visualViewport?.width ?? window.innerWidth;
    const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
    setAnchorLayout((previous) => (
      previous
      && previous.viewportLeft === viewportLeft
      && previous.viewportTop === viewportTop
      && previous.viewportWidth === viewportWidth
      && previous.viewportHeight === viewportHeight
      && previous.rect.top === rect.top
      && previous.rect.left === rect.left
      && previous.rect.right === rect.right
      && previous.rect.bottom === rect.bottom
      && previous.rect.width === rect.width
        ? previous
        : { rect, viewportLeft, viewportTop, viewportWidth, viewportHeight }
    ));
  }, []);

  /** Beside the menu (`flyout`) for a mouse, in its place for touch. */
  const openEffort = (index: number, keyboard: boolean, beside: boolean) => {
    const option = selectableOptions[index];
    const levels = effortLevels(option);
    if (!option || !levels) {
      setEffort(null);
      return;
    }
    const flyout = beside ? rectOf(document.getElementById(`${listboxId}-option-${index}`)) : null;
    setEffort((current) => current?.index === index && Boolean(current.flyout) === Boolean(flyout) ? current : { index, flyout, panel: rectOf(panelRef.current) });
    setEffortActive(keyboard ? Math.max(0, levels.indexOf(thinking?.levelFor(option) ?? "")) : -1);
  };

  const closeEffort = () => {
    setEffort(null);
    setEffortActive(-1);
  };

  useEffect(() => {
    if (!open) return;
    const handleOutsideClick = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        rootRef.current && !rootRef.current.contains(target)
        && panelRef.current && !panelRef.current.contains(target)
        && !flyoutRef.current?.contains(target)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", handleOutsideClick);
    return () => document.removeEventListener("pointerdown", handleOutsideClick);
  }, [open]);

  useEffect(() => {
    if (!locked) return;
    setOpen(false);
  }, [locked]);

  useEffect(() => {
    if (!open) return;
    updateAnchor();
    let frame = 0;
    const scheduleUpdate = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; updateAnchor(); });
    };
    const handleScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && (panelRef.current?.contains(target) || flyoutRef.current?.contains(target))) {
        return;
      }
      scheduleUpdate();
    };
    const viewport = window.visualViewport;
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", scheduleUpdate);
    viewport?.addEventListener("scroll", scheduleUpdate);
    viewport?.addEventListener("resize", scheduleUpdate);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", scheduleUpdate);
      viewport?.removeEventListener("scroll", scheduleUpdate);
      viewport?.removeEventListener("resize", scheduleUpdate);
    };
  }, [open, updateAnchor]);

  useEffect(() => {
    if (open) return;
    setActiveIndex(-1);
    setEffort(null);
    setEffortActive(-1);
  }, [open]);

  // Opening reveals the current model; afterwards only the keyboard's row is followed, so
  // clearing the hover on mouseleave never jumps the list back.
  useEffect(() => {
    if (open && selectedIndex >= 0) document.getElementById(`${listboxId}-option-${selectedIndex}`)?.scrollIntoView({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per opening
  }, [open, listboxId]);

  useEffect(() => {
    if (open && activeOptionId) document.getElementById(activeOptionId)?.scrollIntoView({ block: "nearest" });
  }, [open, activeOptionId]);

  const choose = (option: ModelSelectorOption) => {
    setOpen(false);
    if (!isValue(option) || isAutoSelection) onChange(option.provider, option.modelId);
    else onReselect?.(option.provider, option.modelId);
  };

  const chooseLevel = (option: ModelSelectorOption, level: string) => {
    setOpen(false);
    if (!isValue(option) || isAutoSelection || level !== thinking?.levelFor(option)) thinking?.onChange(option.provider, option.modelId, level);
  };

  const effortList = (option: ModelSelectorOption, levels: readonly string[]) => {
    const selected = thinking?.levelFor(option);
    return levels.map((level, index) => {
      const mapped = thinking?.mappedValue?.(option, level);
      return (
        <button
          key={level}
          id={`${listboxId}-level-${index}`}
          type="button"
          role="option"
          aria-selected={level === selected}
          data-active={effortActive === index || undefined}
          title={mapped != null && mapped !== level ? mapped : undefined}
          onMouseEnter={() => setEffortActive(index)}
          onClick={() => chooseLevel(option, level)}
        >
          <span>{levelLabel(level)}</span>
          <MenuCheck checked={level === selected} />
        </button>
      );
    });
  };

  return (
    <div
      ref={rootRef}
      className={`model-selector is-${variant}${locked ? " is-disabled" : ""}`}
      style={{
        position: "relative",
        width: variant === "field" ? "100%" : undefined,
        minWidth: 0,
        display: variant === "toolbar" ? "flex" : undefined,
        alignItems: variant === "toolbar" ? "center" : undefined,
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-controls={listboxId}
        aria-activedescendant={open ? activeOptionId : undefined}
        aria-expanded={open}
        onKeyDown={(event) => {
          // A flyout opened by hover leaves the keys on the models until → or the pointer enters it.
          if (open && effortOpen && effortOption && openLevels && (effortActive >= 0 || !effort?.flyout)) {
            // The effort list owns the keys until Escape or ← returns to the models.
            const key = event.key;
            if (key === "Escape" || key === "ArrowLeft") {
              event.preventDefault();
              event.stopPropagation();
              closeEffort();
            } else if (key === "ArrowDown" || key === "ArrowUp") {
              event.preventDefault();
              const direction = key === "ArrowDown" ? 1 : -1;
              setEffortActive((index) => index < 0 ? 0 : (index + direction + openLevels.length) % openLevels.length);
            } else if (key === "Home" || key === "End") {
              event.preventDefault();
              setEffortActive(key === "Home" ? 0 : openLevels.length - 1);
            } else if ((key === "Enter" || key === " ") && effortActive >= 0) {
              event.preventDefault();
              chooseLevel(effortOption, openLevels[effortActive]);
            }
            return;
          }
          if (event.key === "Escape" && open) {
            event.preventDefault();
            setOpen(false);
            return;
          }
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (!open) {
              updateAnchor();
              setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0);
              setOpen(true);
              return;
            }
            const direction = event.key === "ArrowDown" ? 1 : -1;
            setEffort(null);
            setActiveIndex((index) => {
              if (!selectableOptions.length) return 0;
              if (index < 0) return selectedIndex >= 0 ? selectedIndex : (direction > 0 ? 0 : selectableOptions.length - 1);
              return (index + direction + selectableOptions.length) % selectableOptions.length;
            });
            return;
          }
          if (!open || !selectableOptions.length) return;
          if (event.key === "ArrowRight" && activeOptionIndex >= 0 && effortLevels(selectableOptions[activeOptionIndex])) {
            event.preventDefault();
            openEffort(activeOptionIndex, true, hasFinePointer());
          } else if (event.key === "Home" || event.key === "End") {
            event.preventDefault();
            setEffort(null);
            setActiveIndex(event.key === "Home" ? 0 : selectableOptions.length - 1);
          } else if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            const option = selectableOptions[activeOptionIndex];
            if (option === null) {
              setOpen(false);
              onClear?.();
            } else if (option) {
              choose(option);
            }
          }
        }}
        aria-busy={busy || undefined}
        disabled={locked}
        title={busy ? t("modelSelector.switching") : locked ? currentName : sortedOptions.length > 0 || onClear ? t("modelSelector.change") : t("modelSelector.noneAvailable")}
        // Field variant looks exactly like Select.tsx's trigger.
        className={variant === "toolbar" ? "composer-btn model-selector-trigger" : "select-trigger"}
        onClick={() => {
          updateAnchor();
          setOpen((current) => !current);
        }}
      >
        {busy ? (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" style={{ animation: "spin 0.8s linear infinite", display: "block", flexShrink: 0, transform: "translateY(-1px)" }} aria-hidden="true">
            <path d="M21 12a9 9 0 1 1-2.64-6.36" />
          </svg>
        ) : null}
        <span className={variant === "field" ? "select-trigger-label" : undefined} style={variant === "field" ? undefined : { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", lineHeight: 1.4 }}>{currentName}</span>
        {/* Match the menu's display label (e.g. Medium, Extra) so the trigger and picker agree. */}
        {currentLevel && <span className="model-selector-trigger-level">{levelLabel(currentLevel)}</span>}
        {variant === "field" && (
          <svg className="select-trigger-chevron" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m6 9 6 6 6-6" />
          </svg>
        )}
      </button>

      {open && anchorLayout && (() => {
        const { rect: anchorRect, viewportLeft, viewportTop, viewportHeight, viewportWidth } = anchorLayout;
        // Fixed coordinates belong to the layout viewport, which a zoom (or an iOS keyboard) leaves larger
        // than the visible part: measure from the visible edges, clamp a trigger outside them, and hang an
        // upward panel from `top`, since `bottom` would count from the hidden layout edge.
        const visibleBottom = viewportTop + viewportHeight;
        const triggerTop = Math.min(anchorRect.top, visibleBottom);
        const triggerBottom = Math.max(anchorRect.bottom, viewportTop);
        const spaceAbove = triggerTop - viewportTop - 8;
        const spaceBelow = visibleBottom - triggerBottom - 8;
        const openAbove = (placement === "up" && spaceAbove >= 120) || spaceAbove > spaceBelow;
        const maxHeight = Math.min(openAbove ? spaceAbove : spaceBelow, Math.max(120, viewportHeight * 0.6));
        const verticalPosition: CSSProperties = openAbove
          ? { top: triggerTop - 6, transform: "translateY(-100%)" }
          : { top: triggerBottom + 6 };
        // Size to the longest name on every screen; a full-width sheet made short names float.
        const drilled = effortOpen && !effort?.flyout;
        // The effort list keeps the model list's width, so the menu does not jump.
        const minWidth = Math.min(Math.max(anchorRect.width, drilled ? effort?.panel?.width ?? 0 : 0), viewportWidth - 16);
        const visibleRight = viewportLeft + viewportWidth;
        const left = Math.max(viewportLeft + 8, Math.min(anchorRect.left, visibleRight - 8 - minWidth));
        const horizontalPosition: CSSProperties = { left, width: "max-content", minWidth, maxWidth: visibleRight - left - 8 };

        // Beside the menu, level with its row; flipped left or upward when the viewport ends.
        const flyoutStyle = effortOpen && effort?.flyout && effort.panel
          ? computeFlyoutStyle({
            panel: effort.panel,
            row: effort.flyout,
            viewportWidth: document.documentElement.clientWidth,
            viewportHeight: document.documentElement.clientHeight,
            visible: window.visualViewport,
            estimatedWidth: FLYOUT_SPACE,
            estimatedHeight: FLYOUT_CAPTION + 8 + openLevels!.length * 26,
            topOffset: FLYOUT_CAPTION,
            minWidth: 140,
            zIndex: 501,
          })
          : null;

        return (
          <>
            <div
              ref={panelRef}
              className="menu-surface is-scrolling"
              onMouseLeave={() => { if (!effortOpen) setActiveIndex(-1); }}
              style={{
                position: "fixed",
                ...verticalPosition,
                ...horizontalPosition,
                zIndex: 500,
                display: "flex",
                flexDirection: "column",
                maxHeight,
                overflow: "hidden",
              }}
            >
              <div
                id={listboxId}
                role="listbox"
                aria-label={drilled ? effortOption!.name : ariaLabel}
                aria-activedescendant={activeOptionId}
                className="menu-surface-scroll"
                // The flyout is pinned to its row; a scrolled list would leave it behind.
                onScroll={() => { if (effort?.flyout) closeEffort(); }}
              >
                {drilled ? (
                  <>
                    <button type="button" className="menu-surface-item chat-input-menu-back" onClick={closeEffort}>
                      <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M6 2.5 3.5 5 6 7.5" />
                      </svg>
                      <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{effortOption!.name}</span>
                    </button>
                    <div role="separator" className="menu-surface-divider" />
                    {effortList(effortOption!, openLevels!)}
                  </>
                ) : (
                  <>
                    {onClear && (
                      <div className="menu-surface-group is-lead">
                        <ModelOptionButton
                          id={`${listboxId}-option-0`}
                          active={!value}
                          highlighted={activeOptionIndex === 0}
                          label={emptyLabel ?? t("i18n.default")}
                          onActive={() => { setActiveIndex(0); setEffort(null); }}
                          onClick={() => {
                            setOpen(false);
                            onClear();
                          }}
                        />
                      </div>
                    )}
                    {modelsByProvider.length === 0 ? (
                      <div style={{ padding: "7px 8px", color: "var(--text-dim)", fontSize: 12, whiteSpace: "nowrap" }}>
                        {t("modelSelector.noneAvailable")}
                      </div>
                    ) : modelsByProvider.map((group) => (
                      <div key={group.provider} className="menu-surface-group">
                        <div className="menu-surface-label" title={group.provider}>{providerNames[group.provider] ?? group.provider}</div>
                        {group.options.map((option) => {
                          const index = optionIndices.get(option)!;
                          const level = shownLevel(option);
                          return (
                            <ModelOptionButton
                              key={`${option.provider}:${option.modelId}`}
                              id={`${listboxId}-option-${index}`}
                              active={isValue(option)}
                              highlighted={activeOptionIndex === index || effort?.index === index}
                              label={option.name}
                              level={level ? levelLabel(level) : undefined}
                              hasEffort={Boolean(effortLevels(option))}
                              onActive={(mouse) => {
                                setActiveIndex(index);
                                if (mouse) openEffort(index, false, true);
                              }}
                              onEffort={() => openEffort(index, false, false)}
                              onClick={() => choose(option)}
                            />
                          );
                        })}
                      </div>
                    ))}
                  </>
                )}
              </div>
            </div>
            {flyoutStyle && (
              <div
                ref={flyoutRef}
                role="listbox"
                aria-label={t("modelSelector.thinking")}
                className="menu-surface"
                style={flyoutStyle}
                onMouseLeave={() => setEffortActive(-1)}
              >
                <div className="menu-surface-label model-selector-flyout-label">{t("modelSelector.thinking")}</div>
                {effortList(effortOption!, openLevels!)}
              </div>
            )}
          </>
        );
      })()}
    </div>
  );
});

function ModelOptionButton({ id, active, highlighted, label, level, hasEffort = false, onActive, onEffort, onClick }: {
  id: string;
  active: boolean;
  highlighted: boolean;
  label: string;
  level?: string;
  hasEffort?: boolean;
  onActive?: (mouse: boolean) => void;
  onEffort?: () => void;
  onClick: () => void;
}) {
  return (
    <button
      id={id}
      type="button"
      role="option"
      aria-selected={active}
      data-active={highlighted || undefined}
      onClick={onClick}
      onPointerEnter={(event) => onActive?.(isMousePointer(event))}
    >
      <span title={label} style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{label}</span>
      {hasEffort ? (
        // Touch has no hover: the level side opens the effort list, the name picks the model.
        // A mouse click passes through, so the whole row picks.
        <span className="model-selector-effort" onClick={(event) => { if (isMousePointer(event)) return; event.stopPropagation(); onEffort?.(); }}>
          {level && <span className="model-selector-level">{level}</span>}
          {/* One trailing mark: the check on the current model, a chevron on the others. */}
          {active ? <MenuCheck checked /> : (
            <svg className="chat-input-menu-chevron" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 2.5 6.5 5 4 7.5" />
            </svg>
          )}
        </span>
      ) : <MenuCheck checked={active} />}
    </button>
  );
}
