import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./initial-navigation.ts");
}

test("uses cwd instead of session when both parameters are present", async () => {
  const { getInitialNavigation } = await loadSubject();
  const result = getInitialNavigation(new URLSearchParams({
    cwd: " /work/project ",
    session: "saved-session",
  }));

  assert.deepEqual(result, {
    requestedCwd: "/work/project",
    sessionId: null, routines: null,
  });
});

test("restores session when cwd is absent", async () => {
  const { getInitialNavigation } = await loadSubject();

  assert.deepEqual(
    getInitialNavigation(new URLSearchParams({ session: "saved-session" })),
    { requestedCwd: null, sessionId: "saved-session", routines: null},
  );
});

test("treats an empty cwd as absent", async () => {
  const { getInitialNavigation } = await loadSubject();

  assert.deepEqual(
    getInitialNavigation(new URLSearchParams({ cwd: "  ", session: "saved-session" })),
    { requestedCwd: null, sessionId: "saved-session", routines: null},
  );
});

test("preserves a URL-encoded Windows path", async () => {
  const { getInitialNavigation } = await loadSubject();

  assert.deepEqual(
    getInitialNavigation(new URLSearchParams("cwd=C%3A%5CProjects%5Cpi-web")),
    { requestedCwd: "C:\\Projects\\pi-web", sessionId: null, routines: null},
  );
});

test("withoutCwdParameter removes only cwd and omits the leading question mark", async () => {
  const { withoutCwdParameter } = await loadSubject();
  assert.equal(withoutCwdParameter("?cwd=%2Fgone"), "");
  assert.equal(withoutCwdParameter("?sidebar=collapsed&cwd=%2Fgone&theme=dark&cwd="), "sidebar=collapsed&theme=dark");
  assert.equal(withoutCwdParameter("?theme=custom%20dark"), "theme=custom%20dark");
  assert.equal(withoutCwdParameter(""), "");
});

test("restores the Routines view: the list or one routine", async () => {
  const { getInitialNavigation } = await loadSubject();
  assert.equal(getInitialNavigation(new URLSearchParams("routines")).routines, "");
  assert.equal(getInitialNavigation(new URLSearchParams({ routines: "r1" })).routines, "r1");
});
