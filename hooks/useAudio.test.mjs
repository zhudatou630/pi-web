import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// The hook runs against a stand-in for React's hooks, mocked timers and a fake
// AudioContext whose resume() settles when the test says so, so the context's
// lifecycle between chimes can be played out without a browser.
const shimPath = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shimPath } });
const { renderHook } = await import(shimPath);
const { AUDIO_IDLE_SUSPEND_MS, AUDIO_PREWARM_QUIET_MS, AUDIO_STALE_CHIME_MS, useAudio } = await jiti.import("./useAudio.ts");

const node = () => ({ connect() {}, start() {}, stop() {}, frequency: {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } });

let contexts = [];
class FakeAudioContext {
  constructor() {
    this.state = "suspended";
    this.currentTime = 0;
    this.destination = {};
    this.calls = [];
    this.resumes = [];
    this.tones = 0;
    contexts.push(this);
  }
  resume() {
    this.calls.push("resume");
    return new Promise((resolve, reject) => {
      this.resumes.push({
        resolve: () => { this.state = "running"; resolve(); },
        reject: () => reject(new DOMException("interrupted", "InvalidStateError")),
      });
    });
  }
  suspend() {
    this.calls.push("suspend");
    this.state = "suspended";
    return Promise.resolve();
  }
  close() {
    this.calls.push("close");
    this.state = "closed";
    return Promise.resolve();
  }
  createOscillator() { this.tones++; return node(); }
  createGain() { return node(); }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
// Settle every outstanding resume() of the context, then let its callbacks run.
async function resolveResumes(ctx) {
  for (const pending of ctx.resumes.splice(0)) pending.resolve();
  await flush();
}

const stored = new Map();
test.beforeEach(() => {
  contexts = [];
  stored.clear();
  globalThis.window = new EventTarget();
  globalThis.document = { readyState: "complete" };
  globalThis.localStorage = { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) };
  globalThis.AudioContext = FakeAudioContext;
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
});

test.afterEach(() => {
  mock.timers.reset();
  delete globalThis.window;
  delete globalThis.document;
  delete globalThis.localStorage;
  delete globalThis.AudioContext;
});

function mockIdleCallbacks() {
  const pending = new Map();
  let nextId = 0;
  window.requestIdleCallback = (callback, options) => {
    assert.deepEqual(options, { timeout: 1000 });
    const id = nextId++;
    pending.set(id, callback);
    return id;
  };
  window.cancelIdleCallback = (id) => assert.equal(pending.delete(id), true);
  return {
    pending,
    run() {
      assert.equal(pending.size, 1);
      const [[id, callback]] = pending;
      pending.delete(id);
      callback();
    },
  };
}

test("prewarm waits for both window load and the mount quiet period, then for idle", () => {
  document.readyState = "interactive";
  const idle = mockIdleCallbacks();
  renderHook(useAudio);
  mock.timers.tick(AUDIO_PREWARM_QUIET_MS - 1);
  assert.equal(idle.pending.size, 0);
  document.readyState = "complete";
  window.dispatchEvent(new Event("load"));
  assert.equal(idle.pending.size, 0);
  mock.timers.tick(1);
  assert.equal(contexts.length, 0);
  idle.run();
  assert.equal(contexts.length, 1);
  assert.deepEqual(contexts[0].calls, [], "no resume or suspend for an already-suspended context");
});

test("prewarm does not run before load, even if the quiet period has passed", () => {
  document.readyState = "loading";
  const idle = mockIdleCallbacks();
  renderHook(useAudio);
  mock.timers.tick(AUDIO_PREWARM_QUIET_MS * 2);
  assert.equal(idle.pending.size, 0);
  assert.equal(contexts.length, 0);
  document.readyState = "complete";
  window.dispatchEvent(new Event("load"));
  mock.timers.tick(0);
  idle.run();
  assert.equal(contexts.length, 1);
});

test("every input extends the quiet period, even if idle work is already queued", () => {
  const idle = mockIdleCallbacks();
  renderHook(useAudio);
  mock.timers.tick(AUDIO_PREWARM_QUIET_MS);
  assert.equal(idle.pending.size, 1);
  for (const event of ["pointerdown", "keydown", "wheel"]) {
    window.dispatchEvent(new Event(event));
    mock.timers.tick(AUDIO_PREWARM_QUIET_MS - 1);
    assert.equal(idle.pending.size, 0, event);
  }
  mock.timers.tick(1);
  assert.equal(contexts.length, 0);
  idle.run();
  assert.equal(contexts.length, 1);
});

test("prewarm does nothing if sound starts disabled", () => {
  stored.set("pi-sound-enabled", "false");
  const idle = mockIdleCallbacks();
  const view = renderHook(useAudio);
  assert.equal(view.result.soundEnabled, false);
  mock.timers.tick(AUDIO_PREWARM_QUIET_MS * 2);
  assert.equal(idle.pending.size, 0);
  assert.equal(contexts.length, 0);
});

test("prewarm neither recreates nor suspends a context while it is resuming", () => {
  const idle = mockIdleCallbacks();
  const view = renderHook(useAudio);
  mock.timers.tick(AUDIO_PREWARM_QUIET_MS);
  view.result.unlockAudio();
  const [ctx] = contexts;
  ctx.state = "running"; // A resume can still be outstanding when the state changes.
  idle.run();
  assert.equal(contexts.length, 1);
  assert.deepEqual(ctx.calls, ["resume"]);
});

test("prewarm leaves a running context alone while held", async () => {
  const idle = mockIdleCallbacks();
  const view = renderHook(useAudio);
  const release = view.result.holdAudio();
  const [ctx] = contexts;
  await resolveResumes(ctx);
  mock.timers.tick(AUDIO_PREWARM_QUIET_MS);
  idle.run();
  assert.equal(contexts.length, 1);
  assert.deepEqual(ctx.calls, ["resume"]);
  release();
});

test("without idle callbacks, a prewarmed running context is suspended immediately", () => {
  globalThis.AudioContext = class extends FakeAudioContext {
    constructor() {
      super();
      this.state = "running";
    }
  };
  renderHook(useAudio);
  mock.timers.tick(AUDIO_PREWARM_QUIET_MS - 1);
  assert.equal(contexts.length, 0);
  mock.timers.tick(1);
  assert.equal(contexts.length, 1);
  assert.deepEqual(contexts[0].calls, ["suspend"]);
});

for (const queued of [false, true]) {
  for (const action of ["unmount", "disable"]) {
    test(`${action} cancels pending prewarm ${queued ? "idle work" : "timer"} and removes listeners`, (t) => {
      const idle = mockIdleCallbacks();
      const add = t.mock.method(window, "addEventListener");
      const remove = t.mock.method(window, "removeEventListener");
      const view = renderHook(useAudio);
      mock.timers.tick(queued ? AUDIO_PREWARM_QUIET_MS : 1);
      assert.equal(idle.pending.size, queued ? 1 : 0);
      if (action === "unmount") view.unmount();
      else {
        view.result.onSoundToggle();
        view.flush();
      }
      assert.deepEqual(add.mock.calls.map(({ arguments: [event, , options] }) => [event, options]), [
        ["load", undefined],
        ...["pointerdown", "keydown", "wheel"].map((event) => [event, { capture: true, passive: true }]),
      ]);
      assert.deepEqual(remove.mock.calls.map((call) => call.arguments), add.mock.calls.map((call) => call.arguments));
      mock.timers.tick(AUDIO_PREWARM_QUIET_MS * 2);
      assert.equal(idle.pending.size, 0);
      assert.equal(contexts.length, 0);
    });
  }
}

test("a chime resumes the context, plays, and suspends it once the chime is over", async () => {
  const view = renderHook(() => useAudio());
  view.result.playDoneSound();
  const [ctx] = contexts;
  await resolveResumes(ctx);
  assert.equal(ctx.tones, 2, "both tones were scheduled");
  mock.timers.tick(AUDIO_IDLE_SUSPEND_MS - 1);
  assert.deepEqual(ctx.calls, ["resume"], "still running while the chime plays");
  mock.timers.tick(1);
  assert.deepEqual(ctx.calls, ["resume", "suspend"]);
  assert.equal(ctx.state, "suspended");

  view.result.playDoneSound();
  await resolveResumes(ctx);
  assert.equal(ctx.tones, 4, "the next chime resumes the same context");
  mock.timers.tick(AUDIO_IDLE_SUSPEND_MS);
  assert.deepEqual(ctx.calls, ["resume", "suspend", "resume", "suspend"]);
  assert.equal(contexts.length, 1, "never a new context");
});

test("a newer chime pushes the suspend back instead of cutting itself off", async () => {
  const view = renderHook(() => useAudio());
  view.result.playDoneSound();
  const [ctx] = contexts;
  await resolveResumes(ctx);
  mock.timers.tick(600);
  view.result.playDoneSound();
  await resolveResumes(ctx);
  mock.timers.tick(AUDIO_IDLE_SUSPEND_MS - 1);
  assert.ok(!ctx.calls.includes("suspend"), "the first chime's timer did not fire");
  mock.timers.tick(1);
  assert.deepEqual(ctx.calls, ["resume", "resume", "suspend"], "one suspend after the last chime");
});

test("an outstanding resume holds off the idle suspend until it settles", async () => {
  const view = renderHook(() => useAudio());
  view.result.playDoneSound();
  const [ctx] = contexts;
  await resolveResumes(ctx);
  mock.timers.tick(900);
  view.result.playDoneSound();
  mock.timers.tick(200);
  assert.ok(!ctx.calls.includes("suspend"), "the second chime is still resuming");
  await resolveResumes(ctx);
  assert.equal(ctx.tones, 4);
  mock.timers.tick(AUDIO_IDLE_SUSPEND_MS);
  assert.deepEqual(ctx.calls, ["resume", "resume", "suspend"]);
});

test("an unlock resumes a suspended context from the gesture, then suspends it again", async () => {
  const view = renderHook(() => useAudio());
  view.result.unlockAudio();
  const [ctx] = contexts;
  await resolveResumes(ctx);
  assert.equal(ctx.tones, 0, "an unlock plays nothing");
  mock.timers.tick(AUDIO_IDLE_SUSPEND_MS);
  assert.deepEqual(ctx.calls, ["resume", "suspend"], "an unlock does not leave the context running");

  view.result.unlockAudio();
  assert.deepEqual(ctx.calls, ["resume", "suspend", "resume"], "every send's gesture resumes a suspended context");
  await resolveResumes(ctx);
  mock.timers.tick(AUDIO_IDLE_SUSPEND_MS);
  assert.equal(ctx.calls.at(-1), "suspend");
});

test("an unlock while the context runs does nothing", async () => {
  const view = renderHook(() => useAudio());
  view.result.playDoneSound();
  const [ctx] = contexts;
  await resolveResumes(ctx);
  view.result.unlockAudio();
  view.result.unlockAudio(true);
  assert.deepEqual(ctx.calls, ["resume"]);
  mock.timers.tick(AUDIO_IDLE_SUSPEND_MS);
  assert.deepEqual(ctx.calls, ["resume", "suspend"], "nor does it delay the chime's suspend");
});

test("a chime after an earlier unlock resumes the context without a gesture", async () => {
  const view = renderHook(() => useAudio());
  view.result.unlockAudio();
  const [ctx] = contexts;
  await resolveResumes(ctx);
  mock.timers.tick(AUDIO_IDLE_SUSPEND_MS);
  assert.equal(ctx.state, "suspended");

  view.result.playDoneSound();
  assert.deepEqual(ctx.calls, ["resume", "suspend", "resume"]);
  await resolveResumes(ctx);
  assert.equal(ctx.tones, 2);
  mock.timers.tick(AUDIO_IDLE_SUSPEND_MS);
  assert.deepEqual(ctx.calls, ["resume", "suspend", "resume", "suspend"]);
});

test("a rejected resume plays nothing, still suspends, and the next gesture tries again", async () => {
  const view = renderHook(() => useAudio());
  view.result.unlockAudio();
  const [ctx] = contexts;
  ctx.resumes.splice(0).forEach((pending) => pending.reject());
  await flush();
  mock.timers.tick(AUDIO_IDLE_SUSPEND_MS);
  assert.deepEqual(ctx.calls, ["resume", "suspend"]);

  view.result.unlockAudio();
  assert.deepEqual(ctx.calls, ["resume", "suspend", "resume"]);

  view.result.playDoneSound();
  ctx.resumes.splice(0).forEach((pending) => pending.reject());
  await flush();
  assert.equal(ctx.tones, 0);
});

test("turning sound off suspends at once and drops a chime still resuming", async () => {
  const view = renderHook(() => useAudio());
  view.result.unlockAudio();
  const [ctx] = contexts;
  await resolveResumes(ctx);
  view.result.playDoneSound();
  view.result.onSoundToggle();
  view.flush();
  assert.equal(view.result.soundEnabled, false);
  assert.equal(ctx.calls.at(-1), "suspend", "suspended without waiting for the timer");
  await resolveResumes(ctx);
  assert.equal(ctx.tones, 0, "the resumed chime saw the sound turned off");

  view.result.playDoneSound();
  view.result.unlockAudio();
  assert.equal(ctx.resumes.length, 0, "nothing resumes while sound is off");
  assert.ok(!ctx.calls.includes("close"), "the context is never closed");
  assert.equal(stored.get("pi-sound-enabled"), "false");

  view.result.onSoundToggle();
  view.flush();
  view.result.playDoneSound();
  await resolveResumes(ctx);
  assert.equal(ctx.tones, 2, "back on, the same context plays");
});

test("a hold keeps the context running through a run and its chime, then lets it suspend", async () => {
  const view = renderHook(() => useAudio());
  view.result.unlockAudio();
  const [ctx] = contexts;
  await resolveResumes(ctx);
  const release = view.result.holdAudio();
  mock.timers.tick(AUDIO_IDLE_SUSPEND_MS * 60);
  assert.deepEqual(ctx.calls, ["resume"], "no suspend while held, and no second resume of a running context");

  view.result.playDoneSound();
  await resolveResumes(ctx);
  assert.equal(ctx.tones, 2);
  mock.timers.tick(AUDIO_IDLE_SUSPEND_MS * 60);
  assert.equal(ctx.state, "running", "the chime's own idle timer does not end the hold");

  release();
  release();
  mock.timers.tick(AUDIO_IDLE_SUSPEND_MS - 1);
  assert.equal(ctx.state, "running");
  mock.timers.tick(1);
  assert.deepEqual(ctx.calls, ["resume", "resume", "suspend"], "suspended once, after the release");
});

test("a hold resumes a suspended context, and every hold must be released", async () => {
  const view = renderHook(() => useAudio());
  const first = view.result.holdAudio();
  const [ctx] = contexts;
  assert.deepEqual(ctx.calls, ["resume"]);
  await resolveResumes(ctx);
  const second = view.result.holdAudio();
  first();
  mock.timers.tick(AUDIO_IDLE_SUSPEND_MS * 10);
  assert.equal(ctx.state, "running", "the second hold still keeps it running");
  second();
  mock.timers.tick(AUDIO_IDLE_SUSPEND_MS);
  assert.deepEqual(ctx.calls, ["resume", "suspend"]);
});

test("a hold while sound is off resumes nothing; turning sound on keeps the held context running", async () => {
  stored.set("pi-sound-enabled", "false");
  const view = renderHook(() => useAudio());
  const release = view.result.holdAudio();
  assert.equal(contexts.length, 0, "no context while sound is off");
  view.result.onSoundToggle();
  view.flush();
  const [ctx] = contexts;
  await resolveResumes(ctx);
  mock.timers.tick(AUDIO_IDLE_SUSPEND_MS * 10);
  assert.equal(ctx.state, "running");

  view.result.onSoundToggle();
  view.flush();
  assert.equal(ctx.calls.at(-1), "suspend", "sound off suspends even a held context");
  release();
});

test("a chime the browser held back for longer than AUDIO_STALE_CHIME_MS is dropped", async () => {
  const view = renderHook(() => useAudio());
  view.result.playDoneSound();
  const [ctx] = contexts;
  mock.timers.tick(AUDIO_STALE_CHIME_MS + 1);
  await resolveResumes(ctx);
  assert.equal(ctx.tones, 0, "no chime once the user is back");
  mock.timers.tick(AUDIO_IDLE_SUSPEND_MS);
  assert.deepEqual(ctx.calls, ["resume", "suspend"]);

  view.result.playDoneSound();
  mock.timers.tick(AUDIO_STALE_CHIME_MS);
  await resolveResumes(ctx);
  assert.equal(ctx.tones, 2, "a resume within the limit still plays");
});

test("muting during a held run's pending resume still suspends the context", async () => {
  const view = renderHook(() => useAudio());
  view.result.holdAudio();
  const [ctx] = contexts;
  view.result.onSoundToggle();
  await resolveResumes(ctx);
  mock.timers.tick(AUDIO_IDLE_SUSPEND_MS);
  assert.equal(ctx.calls.at(-1), "suspend", "a hold must not keep a muted context running");
  assert.equal(ctx.state, "suspended");
});
