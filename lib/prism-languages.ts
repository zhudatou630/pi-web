import { refractor } from "refractor/core";
import { PRISM_LANGUAGE_ALIASES, PRISM_LANGUAGE_MODULES } from "./prism-language-table";

// Register on the same core instance that PrismLight renders with.
const loads = new Map<string, Promise<void> | true>();
let markupEmbeddedReady = false;

const DOM_EVENT_ATTRS =
  /on(?:abort|blur|change|click|composition(?:end|start|update)|dblclick|error|focus(?:in|out)?|key(?:down|up)|load|mouse(?:down|enter|leave|move|out|over|up)|reset|resize|scroll|select|slotchange|submit|unload|wheel)/
    .source;

type MarkupTag = {
  addInlined?: (tagName: string, lang: string) => void;
  addAttribute?: (attrName: string, lang: string) => void;
};

function moduleFor(lang: string | undefined): string | undefined {
  const name = lang?.toLowerCase();
  if (!name) return;
  const source = Object.hasOwn(PRISM_LANGUAGE_ALIASES, name) ? PRISM_LANGUAGE_ALIASES[name] : name;
  if (Object.hasOwn(PRISM_LANGUAGE_MODULES, source)) return source;
}

function unregisteredModule(lang: string | undefined): string | undefined {
  const name = lang?.toLowerCase();
  const source = moduleFor(name);
  if (!source) return;
  // CSS and JS only wire <style>/<script> into markup if markup was registered first;
  // keep markup pending until embedded integrations are guaranteed regardless of load order.
  if (source === "markup" && !markupEmbeddedReady) return source;
  if (refractor.registered(name!)) return;
  return source;
}

function ensureMarkupEmbedded(cssWasRegistered: boolean, jsWasRegistered: boolean): void {
  const markup = (refractor.languages as Record<string, { tag?: MarkupTag } | undefined>).markup;
  const tag = markup?.tag;
  if (!tag) return;
  if (cssWasRegistered) {
    tag.addInlined?.("style", "css");
    tag.addAttribute?.("style", "css");
  }
  if (jsWasRegistered) {
    tag.addInlined?.("script", "javascript");
    tag.addAttribute?.(DOM_EVENT_ATTRS, "javascript");
  }
}

export function prismLanguageReady(lang: string | undefined): boolean {
  const source = unregisteredModule(lang);
  return !source || (source === "markup" ? markupEmbeddedReady : loads.get(source) === true);
}

export function loadPrismLanguage(lang: string | undefined): Promise<void> {
  const source = unregisteredModule(lang);
  if (!source) return Promise.resolve();
  const existing = loads.get(source);
  if (existing && existing !== true) return existing;
  if (existing === true && (source !== "markup" || markupEmbeddedReady)) return Promise.resolve();

  const loading = source === "markup"
    ? Promise.all([
        PRISM_LANGUAGE_MODULES.markup(),
        PRISM_LANGUAGE_MODULES.css(),
        PRISM_LANGUAGE_MODULES.javascript(),
      ]).then(([markupMod, cssMod, jsMod]) => {
        const cssWasRegistered = refractor.registered("css");
        const jsWasRegistered = refractor.registered("javascript");
        refractor.register(markupMod.default);
        refractor.register(cssMod.default);
        refractor.register(jsMod.default);
        ensureMarkupEmbedded(cssWasRegistered, jsWasRegistered);
        markupEmbeddedReady = true;
        loads.set("markup", true);
        loads.set("css", true);
        loads.set("javascript", true);
      }).catch((error: unknown) => {
        loads.delete("markup");
        throw error;
      })
    : PRISM_LANGUAGE_MODULES[source]().then(({ default: syntax }) => {
        refractor.register(syntax);
        // Some modules extend other grammars instead of registering their own name.
        loads.set(source, true);
      }).catch((error: unknown) => {
        loads.delete(source);
        throw error;
      });
  loads.set(source, loading);
  return loading;
}

export function prismLanguagesReady(langs: readonly (string | undefined)[]): boolean {
  return langs.every(prismLanguageReady);
}

export async function loadPrismLanguages(langs: readonly (string | undefined)[] = []): Promise<void> {
  await Promise.all([...new Set(langs)].map(loadPrismLanguage));
}
