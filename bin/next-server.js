"use strict";

/* eslint-disable @typescript-eslint/no-require-imports -- Packaged entry runs as CommonJS. */
const http = require("http");

// Next skips proxy.ts (password, Host/Origin checks) when this header carries the
// build's preview mode id, which anyone can read in the npm package. Pi Web never
// uses on-demand revalidation, so drop the header before Next sees the request.
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, ...args) {
  if (event === "request" || event === "upgrade") delete args[0].headers["x-prerender-revalidate"];
  return emit.call(this, event, ...args);
};

require("next/dist/bin/next");
