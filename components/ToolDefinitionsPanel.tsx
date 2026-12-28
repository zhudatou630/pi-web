"use client";

import type { Translate } from "@/lib/i18n/types";
import { useEffect, useMemo, useState } from "react";
import type { ModelToolEntry as ToolEntry } from "@/lib/tool-declarations";
import { InfoDialog } from "./InfoDialog";


interface Props {
  loading: boolean;
  tools: ToolEntry[] | null;
  translate: Translate;
}

export function visibleToolDefinitions(tools: ToolEntry[] | null) {
  return tools?.filter((tool) => tool.active && !tool.declarationHidden) ?? null;
}

/** Selection state shared by the dialog header (phone back/title) and the panel body. */
function useToolBrowser(tools: ToolEntry[] | null) {
  const activeTools = useMemo(() => visibleToolDefinitions(tools), [tools]);
  const [selectedToolName, setSelectedToolName] = useState<string | null>(null);
  // Phone only: the list and one tool's details are two pushed panes, like the settings sheet.
  const [pane, setPane] = useState<"list" | "detail">("list");
  // The list only replays its entry motion when coming back to it; on first open the dialog itself animates.
  const [returned, setReturned] = useState(false);

  useEffect(() => {
    setSelectedToolName((current) => (
      activeTools?.some((tool) => tool.name === current)
        ? current
        : activeTools?.[0]?.name ?? null
    ));
  }, [activeTools]);

  const selectedTool = activeTools?.find((tool) => tool.name === selectedToolName)
    ?? activeTools?.[0]
    ?? null;
  return {
    activeTools,
    selectedTool,
    pane,
    select: (name: string) => { setSelectedToolName(name); setPane("detail"); },
    returned,
    back: () => { setPane("list"); setReturned(true); },
  };
}
type ToolBrowser = ReturnType<typeof useToolBrowser>;

export function ToolDefinitionsDialog({ loading, tools, translate, onClose }: Props & { onClose: () => void }) {
  const browser = useToolBrowser(tools);
  const showingDetail = browser.pane === "detail" && browser.selectedTool;
  return (
    <InfoDialog
      title={translate("tools.title")}
      phoneTitle={showingDetail ? browser.selectedTool!.name : undefined}
      onBack={showingDetail ? browser.back : undefined}
      wide
      onClose={onClose}
    >
      <ToolDefinitionsPanel loading={loading} translate={translate} browser={browser} />
    </InfoDialog>
  );
}

interface ParameterField {
  name: string;
  type: string;
  description?: string;
  required: boolean;
  allowedValues?: string;
  defaultValue?: string;
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function formatSchemaType(schema: Record<string, unknown>): string {
  const variants = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : null;
  if (variants) {
    return variants
      .map((variant) => variant && typeof variant === "object"
        ? formatSchemaType(variant as Record<string, unknown>)
        : "unknown")
      .filter((value, index, values) => values.indexOf(value) === index)
      .join(" | ");
  }

  if (schema.const !== undefined) return formatValue(schema.const);
  if (Array.isArray(schema.enum) && schema.enum.length > 0 && schema.type === undefined) {
    return [...new Set(schema.enum.map((value) => value === null ? "null" : typeof value))].join(" | ");
  }

  const rawType = schema.type;
  const type = Array.isArray(rawType)
    ? rawType.filter((value): value is string => typeof value === "string").join(" | ")
    : typeof rawType === "string"
      ? rawType
      : typeof schema.$ref === "string"
        ? schema.$ref.split("/").pop() ?? "object"
        : "unknown";

  if (type === "array") {
    const items = schema.items;
    const itemType = items && typeof items === "object"
      ? formatSchemaType(items as Record<string, unknown>)
      : "unknown";
    return `${itemType}[]`;
  }
  return type;
}

export function getToolParameterFields(parameters?: Record<string, unknown>): ParameterField[] {
  if (!parameters || !parameters.properties || typeof parameters.properties !== "object") return [];
  const properties = parameters.properties as Record<string, unknown>;
  const required = new Set(
    Array.isArray(parameters.required)
      ? parameters.required.filter((value): value is string => typeof value === "string")
      : [],
  );

  return Object.entries(properties).map(([name, value]) => {
    const schema = value && typeof value === "object" ? value as Record<string, unknown> : {};
    return {
      name,
      type: formatSchemaType(schema),
      description: typeof schema.description === "string" ? schema.description : undefined,
      required: required.has(name),
      allowedValues: Array.isArray(schema.enum) ? schema.enum.map(formatValue).join(", ") : undefined,
      defaultValue: schema.default === undefined ? undefined : formatValue(schema.default),
    };
  });
}

// First sentence of a tool description, shown under its name in the list.
function summarize(description: string): string {
  return description.trim().split(/(?<=[.。])\s/)[0];
}

function EmptyState({ children }: { children: string }) {
  return <div className="tool-definitions-empty">{children}</div>;
}

export function ToolDefinitionsPanel({ loading, translate, browser }: Omit<Props, "tools"> & { browser: ToolBrowser }) {
  const { activeTools, selectedTool } = browser;
  const fields = selectedTool ? getToolParameterFields(selectedTool.parameters) : [];

  return (
    <div className="tool-definitions-panel" data-pane={browser.pane} data-returned={browser.returned || undefined}>
      <nav className="tool-definitions-sidebar" aria-label={translate("tools.title")}>
        <div className="tool-definitions-list">
          {activeTools && activeTools.length > 0 ? activeTools.map((tool) => {
            const selected = tool.name === selectedTool?.name;
            return (
              <button
                key={tool.name}
                type="button"
                className={`tool-definitions-item${selected ? " selected" : ""}`}
                aria-pressed={selected}
                onClick={() => browser.select(tool.name)}
              >
                <span className="tool-definitions-name">{tool.name}</span>
                <span className="tool-definitions-summary">{summarize(tool.description)}</span>
                <svg className="tool-definitions-chevron" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
              </button>
            );
          }) : activeTools ? (
            <EmptyState>{translate("tools.noTools")}</EmptyState>
          ) : (
            <EmptyState>{loading ? translate("tools.loading") : translate("tools.load")}</EmptyState>
          )}
        </div>
      </nav>

      <section className="tool-definition-detail" aria-label={translate("tools.details")}>
        {selectedTool ? (
          <div className="tool-definition-scroll" key={selectedTool.name}>
            <h3 className="tool-definition-title">{selectedTool.name}</h3>
            {selectedTool.description && (
              <section className="tool-definition-section">
                <div className="tool-definition-section-label">{translate("tools.description")}</div>
                <div className="tool-definition-description">{selectedTool.description}</div>
              </section>
            )}

            <section className="tool-definition-section">
              <div className="tool-definition-section-label">
                <span>{translate("tools.parameters")}</span>
                <span>{translate("tools.parameterCount", { count: fields.length })}</span>
              </div>
              {fields.length > 0 ? (
                <div className="tool-definition-fields">
                  {fields.map((field) => (
                    <div className="tool-definition-field" key={field.name}>
                      <div className="tool-definition-field-name">
                        <span className="tool-definition-field-label">{field.name}</span>
                        <span className={field.required ? "required" : undefined}>
                          {translate(field.required ? "tools.required" : "tools.optional")}
                        </span>
                      </div>
                      <div className="tool-definition-field-value">
                        <div className="tool-definition-type">{field.type}</div>
                        {field.description && <div>{field.description}</div>}
                        {field.allowedValues && (
                          <div className="tool-definition-meta">
                            {translate("tools.allowedValues")}: {field.allowedValues}
                          </div>
                        )}
                        {field.defaultValue !== undefined && (
                          <div className="tool-definition-meta">
                            {translate("tools.defaultValue")}: {field.defaultValue}
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="tool-definition-no-parameters">{translate("tools.noParameters")}</div>
              )}
            </section>

            {selectedTool.promptGuidelines && selectedTool.promptGuidelines.length > 0 && (
              <section className="tool-definition-section">
                <div className="tool-definition-section-label">{translate("tools.guidelines")}</div>
                <ul className="tool-definition-guidelines">
                  {selectedTool.promptGuidelines.map((guideline, index) => (
                    <li key={`${selectedTool.name}:${index}`}>{guideline}</li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        ) : (
          <EmptyState>
            {activeTools
              ? translate("tools.noTools")
              : loading
                ? translate("tools.loading")
                : translate("tools.load")}
          </EmptyState>
        )}
      </section>
    </div>
  );
}
