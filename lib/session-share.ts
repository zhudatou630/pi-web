// Same shape as SESSION_ID_PATTERN in sidebar-state.ts. Inlined so this module
// can be loaded by `node --test` without walking extensionless imports.
const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

/** Ids safe to put in a URL path, a query value, or an HTML attribute. */
export function shareableSessionId(id: string | null | undefined): string | null {
  return id && id.length <= 256 && SESSION_ID_PATTERN.test(id) ? id : null;
}

export function sessionPageUrl(origin: string, sessionId: string): string | null {
  if (!shareableSessionId(sessionId)) return null;
  try {
    const url = new URL("/", origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.searchParams.set("session", sessionId);
    return url.toString();
  } catch {
    return null;
  }
}

export function sessionIdFromHistoryPath(pathname: string): string | null {
  const match = /^\/api\/sessions\/([^/]+)\/export\/?$/.exec(pathname);
  if (!match) return null;
  try {
    return shareableSessionId(decodeURIComponent(match[1]));
  } catch {
    return null;
  }
}

/**
 * A full-history link Pi Web will render, not download.
 * The upstream copy-link button replaces the query string and drops `inline=1`,
 * so the shared URL comes back as `Content-Disposition: attachment`.
 */
export function historyShareUrl(href: string, entryId: string | null | undefined, leafId?: string | null): string | null {
  const targetId = shareableSessionId(entryId);
  if (!targetId) return null;
  try {
    const page = new URL(href);
    if (page.protocol !== "http:" && page.protocol !== "https:") return null;
    if (!sessionIdFromHistoryPath(page.pathname)) return null;
    const url = new URL(page.pathname, page.origin);
    url.searchParams.set("inline", "1");
    const leaf = shareableSessionId(leafId);
    if (leaf) url.searchParams.set("leafId", leaf);
    url.searchParams.set("targetId", targetId);
    return url.toString();
  } catch {
    return null;
  }
}

export interface HistoryShareResult {
  /** One pasteable value: a working link, or the session id when no link can be built. */
  clipboard: string;
  /** Session id first, then every link, for when the clipboard refuses. */
  reveal: string;
}

export function historyShareResult(input: {
  href: string;
  entryId?: string | null;
  leafId?: string | null;
  metaSessionId?: string | null;
}): HistoryShareResult | null {
  let page: URL;
  try {
    page = new URL(input.href);
  } catch {
    return null;
  }
  const sessionId = shareableSessionId(input.metaSessionId) ?? sessionIdFromHistoryPath(page.pathname);
  if (!sessionId) return null;
  const live = sessionPageUrl(page.origin, sessionId);
  const history = historyShareUrl(input.href, input.entryId, input.leafId);
  const lines = [sessionId, live, history].filter((line): line is string => Boolean(line));
  return { clipboard: history ?? live ?? sessionId, reveal: lines.join("\n") };
}

/**
 * HTML export is a download unless the caller asked to view it.
 * Deep links from the copy-link button carry `leafId` / `targetId` and used to omit `inline=1`.
 */
export function htmlExportDisplaysInline(searchParams: Pick<URLSearchParams, "get">): boolean {
  if (searchParams.get("inline") === "1") return true;
  return Boolean(shareableSessionId(searchParams.get("leafId")) || shareableSessionId(searchParams.get("targetId")));
}

/**
 * Replaces the upstream copy-link handler. Capture-phase so a click never copies the
 * query-stripped URL. Hover shows the session id and links; a refused clipboard still does.
 */
export const HISTORY_SHARE_SCRIPT = `(function(){
  var ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
  function ok(value) {
    return typeof value === "string" && value.length <= 256 && ID.test(value);
  }
  function sessionIdFrom(pathname, meta) {
    if (ok(meta)) return meta;
    var match = /^\\/api\\/sessions\\/([^/]+)\\/export\\/?$/.exec(pathname || "");
    if (!match) return null;
    try {
      var id = decodeURIComponent(match[1]);
      return ok(id) ? id : null;
    } catch (e) {
      return null;
    }
  }
  function pageUrl(origin, sessionId) {
    try {
      var url = new URL("/", origin);
      if (url.protocol !== "http:" && url.protocol !== "https:") return null;
      url.searchParams.set("session", sessionId);
      return url.toString();
    } catch (e) {
      return null;
    }
  }
  function messageUrl(href, entryId, leafId) {
    if (!ok(entryId)) return null;
    try {
      var page = new URL(href);
      if (page.protocol !== "http:" && page.protocol !== "https:") return null;
      if (!sessionIdFrom(page.pathname, null)) return null;
      var url = new URL(page.pathname, page.origin);
      url.searchParams.set("inline", "1");
      if (ok(leafId)) url.searchParams.set("leafId", leafId);
      url.searchParams.set("targetId", entryId);
      return url.toString();
    } catch (e) {
      return null;
    }
  }
  function build(href, entryId, leafId, meta) {
    var page;
    try { page = new URL(href); } catch (e) { return null; }
    var sessionId = sessionIdFrom(page.pathname, meta);
    if (!sessionId) return null;
    var live = pageUrl(page.origin, sessionId);
    var history = messageUrl(href, entryId, leafId);
    var lines = [sessionId];
    if (live) lines.push(live);
    if (history) lines.push(history);
    return { clipboard: history || live || sessionId, reveal: lines.join("\\n") };
  }
  function metaId() {
    var meta = document.querySelector('meta[name="pi-web-session-id"]');
    return meta ? meta.getAttribute("content") : null;
  }
  function buttonOf(event) {
    var target = event.target;
    return target && target.closest ? target.closest(".copy-link-btn") : null;
  }
  function currentLeafId() {
    var active = document.querySelector(".tree-node.active");
    return active && active.dataset ? active.dataset.id : null;
  }
  function copyText(text) {
    var viaClipboard = navigator.clipboard && navigator.clipboard.writeText
      ? navigator.clipboard.writeText(text)
      : Promise.reject(new Error("no-clipboard"));
    return viaClipboard.catch(function () {
      return new Promise(function (resolve, reject) {
        var ta = null;
        try {
          ta = document.createElement("textarea");
          ta.value = text;
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy") ? resolve() : reject(new Error("copy"));
        } catch (e) {
          reject(e);
        } finally {
          if (ta && ta.remove) ta.remove();
        }
      });
    });
  }
  function reveal(text) {
    var old = document.getElementById("pi-web-share-fallback");
    if (old && old.remove) old.remove();
    var box = document.createElement("dialog");
    box.id = "pi-web-share-fallback";
    var area = document.createElement("textarea");
    area.readOnly = true;
    area.value = text;
    var close = document.createElement("button");
    close.type = "button";
    close.textContent = "OK";
    close.addEventListener("click", function () { box.close(); });
    box.addEventListener("close", function () { box.remove(); });
    box.append(area, close);
    document.body.append(box);
    if (box.showModal) box.showModal();
    if (area.focus) area.focus();
    if (area.select) area.select();
  }
  function markCopied(button) {
    var html = button.innerHTML;
    button.classList.add("copied");
    button.textContent = "\\u2713";
    setTimeout(function () {
      button.innerHTML = html;
      button.classList.remove("copied");
    }, 1500);
  }
  document.addEventListener("pointerover", function (event) {
    var button = buttonOf(event);
    if (!button) return;
    var built = build(location.href, button.getAttribute("data-entry-id"), currentLeafId(), metaId());
    if (built) button.title = built.reveal;
  }, true);
  document.addEventListener("click", function (event) {
    var button = buttonOf(event);
    if (!button) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    var built = build(location.href, button.getAttribute("data-entry-id"), currentLeafId(), metaId());
    if (!built) {
      reveal(location.href);
      return;
    }
    copyText(built.clipboard).then(function () { markCopied(button); }, function () { reveal(built.reveal); });
  }, true);
})();`;
