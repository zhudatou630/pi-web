import { getBrowserStorage, readStorage, writeStorage, type StorageLike } from "./browser-storage";
import { CONFIGURED_TOOL_PRESET, isToolPreset, type ToolPreset } from "./tool-presets";

const STORAGE_KEY = "pi-tool-preset";

export function getPreferredToolPreset(
  storage: StorageLike | null = getBrowserStorage(),
): ToolPreset {
  // No stored preference means the user never picked: follow Pi's configured
  // defaultTools rather than pinning Pi Web's four built-in tools.
  const value = readStorage(storage, STORAGE_KEY);
  return isToolPreset(value) ? value : CONFIGURED_TOOL_PRESET;
}

export function setPreferredToolPreset(
  preset: ToolPreset,
  storage: StorageLike | null = getBrowserStorage(),
): void {
  writeStorage(storage, STORAGE_KEY, preset);
}
