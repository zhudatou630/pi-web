import { getBrowserStorage, readStorage, writeStorage } from "./browser-storage";

/**
 * A boolean browser preference that survives blocked or full storage: a value that could
 * not be saved still applies for this page, so a settings switch and the behavior agree.
 */
export function createBooleanPreference(key: string, defaultValue: boolean) {
  let unsaved: boolean | undefined;
  return {
    get(): boolean {
      if (typeof window === "undefined") return defaultValue;
      if (unsaved !== undefined) return unsaved;
      const stored = readStorage(getBrowserStorage(), key);
      return stored === null ? defaultValue : stored === "true";
    },
    set(value: boolean): void {
      unsaved = writeStorage(getBrowserStorage(), key, String(value)) ? undefined : value;
    },
  };
}
