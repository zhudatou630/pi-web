import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { errorCode, errorMessage, httpErrorStatus, refusal } = await createJiti(import.meta.url).import("./errors.ts");

test("refusals are Errors with an explicit allowed HTTP status", () => {
  for (const status of [400, 404, 409]) {
    const error = refusal("Not as requested", status);
    assert.ok(error instanceof Error);
    assert.equal(error.message, "Not as requested");
    assert.equal(error.status, status);
    assert.equal(error.refusal, true);
    assert.equal(httpErrorStatus(error), status);
    assert.equal(httpErrorStatus({ status, refusal: true }), status);
  }
});

test("unmarked, unsupported, or malformed statuses are server faults", () => {
  for (const status of [401, 429, 503, 400, 404, 409]) {
    assert.equal(httpErrorStatus(Object.assign(new Error("Upstream error"), { status })), 500);
  }
  for (const error of [
    { status: 418, refusal: true }, { status: "409", refusal: true },
    { status: 400, refusal: "true" }, { status: 400, refusal: false }, { refusal: true },
    new Error("Disk full"), undefined, null, "fault",
  ]) {
    assert.equal(httpErrorStatus(error), 500);
  }
});

test("messages and string codes are read independently of status", () => {
  assert.equal(errorMessage(new Error("Broken")), "Broken");
  assert.equal(errorMessage(42), "42");
  assert.equal(errorCode({ code: "bash_busy" }), "bash_busy");
  assert.equal(errorCode({ code: 409 }), undefined);
  assert.equal(errorCode(null), undefined);
});
