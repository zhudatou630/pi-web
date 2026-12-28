import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);

test("the server entry drops x-prerender-revalidate from requests and upgrades only", async (t) => {
  // Stands in for Next's CLI, which would start a server.
  const nextCli = require.resolve("next/dist/bin/next");
  require.cache[nextCli] = { id: nextCli, filename: nextCli, loaded: true, exports: {} };
  const { emit } = http.Server.prototype;
  t.after(() => { http.Server.prototype.emit = emit; });
  require("./next-server.js");

  const seen = {};
  const server = http.createServer((request, response) => {
    seen.request = request.headers;
    response.end();
  });
  server.on("upgrade", (request, socket) => {
    seen.upgrade = request.headers;
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });
  t.after(() => server.close());
  await once(server.listen(0, "127.0.0.1"), "listening");

  for (const [event, extra] of [["request", {}], ["upgrade", { connection: "Upgrade", upgrade: "websocket" }]]) {
    const request = http.get({
      host: "127.0.0.1", port: server.address().port, agent: false,
      headers: { "X-Prerender-Revalidate": "published-id", "x-other": "kept", ...extra },
    });
    const [response] = await once(request, "response");
    response.resume();
    assert.equal("x-prerender-revalidate" in seen[event], false, event);
    assert.equal(seen[event]["x-other"], "kept", event);
  }
});
