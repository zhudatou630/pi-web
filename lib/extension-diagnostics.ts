export interface ExtensionIssue {
  type: "warning" | "error";
  message: string;
}

type Diagnostic = { type: string; message: string; path?: string };

export function collectExtensionIssues(sources: {
  diagnostics?: readonly Diagnostic[];
  prompts?: { diagnostics?: readonly Diagnostic[] };
  /** `modelRuntime.getError()`: pi 1.7+ repeats it as a diagnostic, but the composer's banner already shows it. */
  modelsJsonError?: string;
  extensions?: {
    errors?: readonly { path: string; error: string }[];
    warnings?: readonly { path: string; warning: string }[];
  };
}): ExtensionIssue[] {
  const withPath = (message: string, path?: string) => path && !message.includes(path) ? `${path}: ${message}` : message;
  const modelsJsonDiagnostic = sources.modelsJsonError && `models.json error: ${sources.modelsJsonError}`;
  const notices = (issues: readonly Diagnostic[] = [], prefix = ""): ExtensionIssue[] => issues.flatMap((issue) =>
    issue.type === "error" || issue.type === "warning"
      ? [{ type: issue.type, message: prefix + withPath(issue.message, issue.path) }] : []);
  return [
    ...notices(sources.diagnostics?.filter((issue) => issue.message !== modelsJsonDiagnostic)),
    ...(sources.extensions?.errors ?? []).map((issue) => ({ type: "error" as const, message: withPath(issue.error, issue.path) })),
    ...(sources.extensions?.warnings ?? []).map((issue) => ({ type: "warning" as const, message: withPath(issue.warning, issue.path) })),
    ...notices(sources.prompts?.diagnostics, "Prompt template: "),
  ];
}
