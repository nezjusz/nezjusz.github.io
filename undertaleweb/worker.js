// Module worker: hosts butterscotch.mjs (built with ENVIRONMENT=worker, so it can't run on the main thread).
import createModule from "./butterscotch.mjs";

let mod = null, keyDownPtr = 0, keyUpPtr = 0, keyCount = 0, pump = null;
const keyEvents = new Map();
let keyFrame = null;
let inBattle = false;
const post = (type, extra = {}) => postMessage({ type, ...extra });

const TICK_MS = 8;
const MAX_LATENCY_S = 0.05;

function stopPump() {
  if (pump !== null) { clearInterval(pump); pump = null; }
}

function flushKeyEvents() {
  keyFrame = null;
  const heap = mod.HEAPU8;
  for (const [code, events] of keyEvents) {
    // The runner clears each event after consuming it. Keep a quick tap's
    // release out of the same frame as its press.
    if (heap[keyDownPtr + code] || heap[keyUpPtr + code]) continue;
    heap[(events.shift() ? keyDownPtr : keyUpPtr) + code] = 1;
    if (!events.length) keyEvents.delete(code);
  }
  if (keyEvents.size) keyFrame = requestAnimationFrame(flushKeyEvents);
}

function clearKeyEvents() {
  if (keyFrame !== null) cancelAnimationFrame(keyFrame);
  keyFrame = null;
  keyEvents.clear();
}

async function start(m) {
  const offscreen = m.canvas;
  // Emscripten's pthread_create expects an object with an id + transferControlToOffscreen()
  // so it can hand the canvas to the render thread. In a worker we already hold the OffscreenCanvas.
  const canvasShim = {
    id: "canvas",
    transferControlToOffscreen: () => offscreen,
    getContext: offscreen.getContext.bind(offscreen),
  };
  // The engine resizes the canvas through these properties – forward them or the
  // drawing buffer silently stays at the size it had when control was transferred.
  for (const dim of ["width", "height"]) {
    Object.defineProperty(canvasShim, dim, {
      get: () => offscreen[dim],
      set: (v) => { offscreen[dim] = v; },
      enumerable: true,
    });
  }

  // noInitialRun: the generated callMain() hardcodes argc/argv = 0, so an auto-run would
  // start a second runner with no paths, before the OPFS mount below has happened.
  mod = await createModule({
    canvas: canvasShim,
    noInitialRun: true,
    print: (t) => {
      const room = /^Runner: Room loaded: (\w+)/.exec(t)?.[1];
      if (room) {
        inBattle = ["room_battle", "room_fastbattle", "room_storybattle", "room_floweybattle"].includes(room);
        if (!inBattle) keyEvents.delete(46);
      }
      post("log", { text: "[GAME] " + t });
    },
    printErr: (t) => post("log", { text: "[GAME-ERR] " + t }),
    onExit: () => { stopPump(); clearKeyEvents(); post("runnerExit"); },
    onAbort: (what) => post("error", { text: "WASM abort: " + what }),
  });
  post("log", { text: "[WASM] module ready" });

  keyDownPtr = mod._getKeyDownPtr();
  keyUpPtr = mod._getKeyUpPtr();
  keyCount = mod._getKeyCount();

  if (mod._mountOpfs() !== 0) throw new Error("mountOpfs failed");
  mod._setAudioSampleRate(m.sampleRate);

  // The browser runner schedules its main loop and then returns to the worker.
  startAudioPump(m.audioSab, m.ringFrames, m.sampleRate);
  mod.ccall("startRunner", null, ["string", "string"], [m.gamePath, m.savesPath]);
  post("started");
}

function startAudioPump(sab, frames, sampleRate) {
  const ctrl = sab ? new Int32Array(sab, 0, 2) : null;
  const data = sab ? new Float32Array(sab, 8) : null;
  const mask = frames - 1;
  // One tick must carry what the device consumes in one tick, otherwise the ring
  // saturates and playback lags by the full buffer length.
  const chunk = Math.max(64, Math.min(1024, Math.round((sampleRate * TICK_MS) / 1000)));
  const maxFill = Math.min(frames - 1, Math.round(sampleRate * MAX_LATENCY_S));
  const pcmPtr = mod._malloc(chunk * 2 * 4);
  if (!pcmPtr) { post("error", { text: "Could not allocate the audio buffer." }); return; }

  pump = setInterval(() => {
    let n = chunk;
    if (ctrl) {
      const w = Atomics.load(ctrl, 0), r = Atomics.load(ctrl, 1);
      n = Math.min(chunk, maxFill - ((w - r) | 0));
      if (n < 64) return;
    }
    mod._pullAudioFrames(pcmPtr, n);
    if (!data) return; // no output device: drain and discard so the wasm queue stays bounded
    const src = new Float32Array(mod.HEAPU8.buffer, pcmPtr, n * 2);
    const w = Atomics.load(ctrl, 0);
    for (let i = 0; i < n; i++) {
      const j = ((w + i) & mask) * 2;
      data[j] = src[i * 2]; data[j + 1] = src[i * 2 + 1];
    }
    Atomics.store(ctrl, 0, (w + n) | 0);
  }, TICK_MS);
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === "start") await start(m);
    else if (m.type === "cheat-heal" && inBattle && mod && keyCount > 46 && !keyEvents.has(46)) {
      keyEvents.set(46, [true, false]);
      if (keyFrame === null) flushKeyEvents();
    }
    else if (m.type === "key" && mod) {
      const code = m.code;
      if (!Number.isInteger(code) || code <= 0 || code >= 256 || code >= keyCount) return;
      if (!keyEvents.has(code)) keyEvents.set(code, []);
      keyEvents.get(code).push(m.down);
      if (keyFrame === null) flushKeyEvents();
    }
    else if (m.type === "stop") {
      stopPump();
      clearKeyEvents();
      if (mod) mod._stopRunner();
    }
  } catch (err) {
    stopPump();
    clearKeyEvents();
    post("error", { text: String((err && err.stack) || err) });
  }
};
