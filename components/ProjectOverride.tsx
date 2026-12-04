"use client";

import type { MessageKey } from "@/lib/i18n/types";
import type { ProjectOverride } from "@/lib/api-types";
import { useI18n } from "@/hooks/useI18n";

const OVERRIDE_KEYS: Record<Exclude<ProjectOverride, "inherit"> | "mixed", MessageKey> = {
  load: "project.tag.load",
  unload: "project.tag.unload",
  mixed: "project.tag.mixed",
};

/** Marks a global resource whose state this project overrides (edited on the Project page). */
export function ProjectOverrideTag({ value }: { value?: ProjectOverride | "mixed" }) {
  const { t } = useI18n();
  if (!value || value === "inherit") return null;
  return <span className="settings-row-status">{t(OVERRIDE_KEYS[value])}</span>;
}
