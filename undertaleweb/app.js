import { decodeSaveBackup, encodeSaveBackup, readSaveFolder, restoreSaveFolder } from "./save-backup.js";

/**
 * Undertale Web Player
 * ====================
 * - File import (zip / folder / data.win / .ogg)
 * - IndexedDB persistence
 * - OPFS mount + WASM runner (Butterscotch)
 * - Sterowanie dotykowe
 * - Diagnostyka ekranowa
 */

/* ============================================================
   0. KONFIGURACJA I STAN GLOBALNY
   ============================================================ */

const CONFIG = {
  DB_NAME: "UndertaleWebPlayer",
  DB_VERSION: 1,
  STORE_NAME: "gameFiles",
};

const BASE_TITLE = "Undertale Web Player";

let gameRunning = false;
let releaseGameSaveLock = null;
let worker = null, audioCtx = null, audioNode = null;

/* ============================================================
   1. DIAGNOSTYKA – log capture
   ============================================================ */

const logOutput = document.getElementById("log-output");
const MAX_LOG_LINES = 200;
const logLines = [];
let logDirty = false, logFrame = 0;

function flushLog() {
  logFrame = 0;
  if (!logOutput || !logDirty) return;
  logDirty = false;
  logOutput.textContent = logLines.join("\n");
  logOutput.scrollTop = logOutput.scrollHeight;
}

function screenLog(...args) {
  if (!logOutput) return;
  const timestamp = new Date().toLocaleTimeString();
  const text = args
    .map((a) => {
      if (typeof a === "string") return a;
      if (a instanceof Error) return a.stack || a.message;
      try { return JSON.stringify(a, null, 2); } catch { return String(a); }
    })
    .join(" ");

  for (const line of text.split("\n")) {
    logLines.push(`[${timestamp}] ${line}`);
  }
  while (logLines.length > MAX_LOG_LINES) logLines.shift();

  // One DOM write per frame instead of one per console call.
  logDirty = true;
  if (!logFrame) logFrame = requestAnimationFrame(flushLog);
}

function interceptConsole() {
  const originalLog = console.log.bind(console);
  const originalError = console.error.bind(console);
  const originalWarn = console.warn.bind(console);
  const originalInfo = console.info.bind(console);

  console.log = (...args) => {
    originalLog(...args);
    screenLog("[LOG]", ...args);
  };
  console.error = (...args) => {
    originalError(...args);
    screenLog("[ERR]", ...args);
  };
  console.warn = (...args) => {
    originalWarn(...args);
    screenLog("[WRN]", ...args);
  };
  console.info = (...args) => {
    originalInfo(...args);
    screenLog("[INFO]", ...args);
  };
}

document.getElementById("clear-log").addEventListener("click", () => {
  logLines.length = 0;
  logDirty = false;
  logOutput.textContent = "";
});

/** Event handlers are async; without this a rejection lands nowhere useful. */
function guarded(fn) {
  return (...args) => {
    Promise.resolve()
      .then(() => fn(...args))
      .catch((err) => screenLog("[ERR] Unhandled error:", err));
  };
}

/* ============================================================
   2. INDEXEDDB – warstwa przechowywania
   ============================================================ */

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(CONFIG.DB_NAME, CONFIG.DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(CONFIG.STORE_NAME)) {
        db.createObjectStore(CONFIG.STORE_NAME, { keyPath: "name" });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      // A dropped connection (version change, forced close) must not poison the cache.
      db.onclose = () => { dbPromise = null; };
      db.onversionchange = () => { dbPromise = null; db.close(); };
      resolve(db);
    };
    request.onerror = () => { dbPromise = null; reject(request.error); };
    request.onblocked = () => screenLog("[WRN] IndexedDB is blocked by another tab.");
  });
  return dbPromise;
}

async function saveImportedFiles(files) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CONFIG.STORE_NAME, "readwrite");
    const store = tx.objectStore(CONFIG.STORE_NAME);
    for (const record of files) store.put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function getAllFilesFromDB() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CONFIG.STORE_NAME, "readonly");
    const request = tx.objectStore(CONFIG.STORE_NAME).getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error);
  });
}

async function clearDB() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CONFIG.STORE_NAME, "readwrite");
    tx.objectStore(CONFIG.STORE_NAME).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/* ============================================================
   3. UPLOAD – Drag & Drop, input, JSZip
   ============================================================ */

const dropZone = document.getElementById("drop-zone");
const fileInput = document.getElementById("file-input");
const folderInput = document.getElementById("folder-input");
const fileListEl = document.getElementById("file-list");
const fileListContainer = document.getElementById("file-list-container");
const storageStatus = document.getElementById("storage-status");

function isGameFile(name) {
  const lower = name.toLowerCase();
  return lower === "data.win" || lower.endsWith(".ogg");
}

// The runner looks for exactly "data.win"
function canonName(n) { return n.toLowerCase() === "data.win" ? "data.win" : n; }

function normalizeGameFileName(name) {
  return (name || "").replace(/\\/g, "/").split("/").pop();
}

const MAX_GAME_ENTRY_BYTES = 256 * 1024 * 1024;
const MAX_GAME_IMPORT_BYTES = 512 * 1024 * 1024;
const MAX_GAME_FILES = 1024;
let importingGame = false;

async function processFiles(files) {
  if (importingGame || gameRunning) return;
  importingGame = true;
  try {
    await importGameFiles(files);
  } finally {
    importingGame = false;
  }
}

async function importGameFiles(files) {
  const accepted = [];
  const zipFiles = [];
  const seen = new Set();
  let remainingBytes = MAX_GAME_IMPORT_BYTES;

  async function add(name, getBlob) {
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    if (accepted.length >= MAX_GAME_FILES) throw new Error("Too many game files.");
    const limit = Math.min(MAX_GAME_ENTRY_BYTES, remainingBytes);
    const data = await getBlob(limit);
    if (data.size > limit) throw new Error("Import size limit exceeded.");
    remainingBytes -= data.size;
    seen.add(key);
    accepted.push({ name: canonName(name), data });
  }

  const input = Array.from(files);
  if (input.length > MAX_GAME_FILES || input.reduce((total, file) => total + file.size, 0) > MAX_GAME_IMPORT_BYTES) {
    throw new Error("Too much data in one import.");
  }
  for (const file of input) {
    const name = normalizeGameFileName(file.name);
    if (name.toLowerCase().endsWith(".zip")) zipFiles.push(file);
    else if (isGameFile(name)) await add(name, () => file);
  }

  for (const zipFile of zipFiles) {
    const zip = await openBoundedZip(zipFile, {
      maxInputBytes: MAX_GAME_IMPORT_BYTES, maxEntries: MAX_GAME_FILES, maxTotalBytes: remainingBytes,
    });
    try {
      for (const zipEntry of zip.entries) {
        const safeName = normalizeGameFileName(zipEntry.name);
        if (!zipEntry.dir && isGameFile(safeName)) {
          await add(safeName, limit => zip.read(zipEntry, limit));
        }
      }
    } finally {
      zip.close();
    }
  }

  if (accepted.length === 0) {
    screenLog("[WRN] No supported files found (data.win / .ogg).");
    return;
  }

  await saveImportedFiles(accepted);
  for (const { name } of accepted) screenLog(`[OK] Saved: ${name}`);
  await refreshFileList();
}

function formatSize(size) {
  if (typeof size !== "number") return "?";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

async function refreshFileList() {
  let files;
  try {
    files = await getAllFilesFromDB();
  } catch (err) {
    screenLog("[ERR] Could not read IndexedDB:", err);
    return;
  }

  if (!Array.isArray(files) || files.length === 0) {
    fileListContainer.classList.add("hidden");
    storageStatus.textContent = "";
    return;
  }

  fileListContainer.classList.remove("hidden");
  fileListEl.innerHTML = "";

  for (const f of files) {
    const li = document.createElement("li");
    const a = document.createElement("span"); a.textContent = f.name;
    const b = document.createElement("span"); b.textContent = formatSize(f.data instanceof Blob ? f.data.size : null);
    li.append(a, b);
    fileListEl.appendChild(li);
  }

  if (navigator.storage && navigator.storage.estimate) {
    try {
      const est = await navigator.storage.estimate();
      const usedMB = ((est.usage || 0) / (1024 * 1024)).toFixed(1);
      const quotaMB = ((est.quota || 0) / (1024 * 1024)).toFixed(0);
      storageStatus.textContent = `Storage: ${usedMB} MB / ${quotaMB} MB`;
    } catch {
      storageStatus.textContent = "Storage: unknown";
    }
  }
}

["dragenter", "dragover"].forEach((evt) => {
  dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropZone.classList.add("dragover");
  });
});

["dragleave", "drop"].forEach((evt) => {
  dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropZone.classList.remove("dragover");
  });
});

dropZone.addEventListener("drop", (e) => {
  const files = Array.from(e.dataTransfer?.files || []);
  if (files && files.length) guarded(processFiles)(files);
});

// Outside the zone the browser would navigate to the dropped file and lose all state.
["dragover", "drop"].forEach((evt) => {
  window.addEventListener(evt, (e) => e.preventDefault());
});

fileInput.addEventListener("change", () => {
  const files = Array.from(fileInput.files);
  fileInput.value = "";
  if (files.length) guarded(processFiles)(files);
});

folderInput.addEventListener("change", () => {
  const files = Array.from(folderInput.files);
  folderInput.value = "";
  if (files.length) guarded(processFiles)(files);
});

document.getElementById("reset-btn").addEventListener("click", guarded(async () => {
  if (importingGame || gameRunning) return;
  await clearDB();
  await clearGameOPFS();
  screenLog("[OK] Cleared IndexedDB and OPFS.");
  await refreshFileList();
}));

const resetSaveButton = document.getElementById("reset-save-btn");
const restartRunButton = document.getElementById("restart-run-btn");
const exportSaveButton = document.getElementById("export-save-btn");
const importSaveButton = document.getElementById("import-save-btn");
const saveFileInput = document.getElementById("save-file-input");
const resetSaveStatus = document.getElementById("reset-save-status");
const saveButtons = [resetSaveButton, restartRunButton, exportSaveButton, importSaveButton];

async function runSaveOperation(status, operation) {
  if (gameRunning || importingGame || editingSave) return;
  editingSave = true;
  resetSaveStatus.textContent = status;
  updateCheatMenu();
  let release;
  try {
    await workerStopped;
    release = await acquireSaveLock();
    resetSaveStatus.textContent = await operation();
  } catch (error) {
    resetSaveStatus.textContent = error.name === "NotFoundError"
      ? "There is no local Undertale save."
      : error.message;
  } finally {
    release?.();
    editingSave = false;
    updateCheatMenu();
  }
}

function resetSave({ confirmation, remove, success }) {
  if (gameRunning || importingGame || editingSave || !window.confirm(confirmation)) return;
  return runSaveOperation("Resetting save…", async () => {
    await remove();
    cheatStatus.textContent = "";
    return success;
  });
}

resetSaveButton.addEventListener("click", guarded(() => resetSave({
  confirmation: "Delete your Undertale save, ending flags, and local save backups? Your imported game files will be kept.",
  remove: () => removeOPFS(SAVES_SUBDIR),
  success: "Save reset. Select Start Game to begin again."
})));

restartRunButton.addEventListener("click", guarded(() => resetSave({
  confirmation: "Delete the current save and autosave, and keep ending history? If Genocide left the world erased, the black screen can persist. Reset Save clears that state.",
  remove: clearRunSave,
  success: "Run reset. Ending history was kept. Select Start Game to begin again."
})));

exportSaveButton.addEventListener("click", () => runSaveOperation("Preparing backup…", async () => {
  const {parent, name} = await getSaveLocation();
  const entries = await readSaveFolder(parent, name);
  if (!entries?.length) return "There is no local Undertale save to download.";
  const blob = new Blob([encodeSaveBackup(entries)], {type: "application/json"});
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `undertale-save-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  return "Save backup downloaded.";
}));

importSaveButton.addEventListener("click", () => saveFileInput.click());
saveFileInput.addEventListener("change", () => {
  const [file] = saveFileInput.files;
  saveFileInput.value = "";
  if (!file) return;
  runSaveOperation("Reading backup…", async () => {
    const entries = await decodeSaveBackup(file);
    const {parent, name} = await getSaveLocation();
    const previous = await readSaveFolder(parent, name);
    if (previous?.length && !window.confirm("Replace your current Undertale save with this backup?")) {
      return "Import cancelled.";
    }
    await restoreSaveFolder(parent, name, entries, previous);
    cheatStatus.textContent = "";
    return "Save imported. Select Start game to continue.";
  });
});

/* ============================================================
   4. OPFS + WORKER – uruchomienie gry
   ============================================================ */
// butterscotch.mjs is built with ENVIRONMENT=worker: it must run inside a Web Worker and
// render into an OffscreenCanvas. The runner sees OPFS at /butterscotch.
const GAME_SUBDIR = ["games", "undertale"];
const SAVES_SUBDIR = ["saves", "undertale"];
const GAME_PATH = "/butterscotch/games/undertale/data.win";
const SAVES_PATH = "/butterscotch/saves/undertale";
const RING_FRAMES = 8192; // power of two
const CANVAS_W = 640, CANVAS_H = 480;
let lastCanvas = { w: CANVAS_W, h: CANVAS_H };

async function dirAt(root, parts) {
  let d = root;
  for (const p of parts) d = await d.getDirectoryHandle(p, { create: true });
  return d;
}

async function getSaveLocation() {
  if (!navigator.storage?.getDirectory) throw new Error("This browser does not support local game saves.");
  const root = await navigator.storage.getDirectory();
  return {
    parent: await dirAt(root, SAVES_SUBDIR.slice(0, -1)),
    name: SAVES_SUBDIR.at(-1),
  };
}

function acquireSaveLock() {
  if (!navigator.locks) return Promise.resolve(() => {});
  return new Promise((resolve, reject) => {
    navigator.locks.request("undertale-web-save", {ifAvailable: true}, lock => {
      if (!lock) throw new Error("Close Undertale Web in the other tab before using this save.");
      return new Promise(release => resolve(release));
    }).catch(reject);
  });
}

async function removeOPFS(parts) {
  const root = await navigator.storage.getDirectory();
  let dir = root;
  for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p);
  await dir.removeEntry(parts[parts.length - 1], { recursive: true });
}

async function clearRunSave() {
  const root = await navigator.storage.getDirectory();
  const saves = await root.getDirectoryHandle(SAVES_SUBDIR[0]);
  const folder = await saves.getDirectoryHandle(SAVES_SUBDIR[1]);
  // Keep file8, undertale.ini and system_information_* for cross-run history.
  for (const name of ["file0", "file9"]) {
    try {
      await folder.removeEntry(name);
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
    }
  }
}

/** Deleting game files also removes the mounted copy. */
async function clearGameOPFS() {
  if (!navigator.storage?.getDirectory) return;
  try {
    await removeOPFS(GAME_SUBDIR);
    screenLog("[OPFS] Removed the game directory.");
  } catch (err) {
    if (err && err.name !== "NotFoundError") screenLog("[ERR] Could not clear OPFS:", err);
  }
}

async function debugGameData(data) {
  // Undertale Windows 1.08, verified against the bytes around the debug flag.
  const offset = 0x7748c4;
  const signature = [0x5c,0xa6,0x44,0,0,0,5,0x9e,0,0,0x0f,0x84,0xfb,0xff,0x25,0x45];
  const bytes = new Uint8Array(await data.slice(offset - 8, offset + 8).arrayBuffer());
  if (bytes.length !== signature.length ||
      signature.some((byte, index) => byte !== bytes[index] && !(index === 8 && bytes[index] === 1))) {
    throw new Error("Debug mode requires a supported Undertale Windows 1.08 data.win.");
  }
  return new Blob([data.slice(0, offset), new Uint8Array([1]), data.slice(offset + 1)]);
}

async function copyFilesToOPFS(enableDebug) {
  const files = await getAllFilesFromDB();
  if (!files.some((f) => f.name === "data.win")) throw new Error("Missing data.win in the imported files.");
  const root = await navigator.storage.getDirectory();
  const gameDir = await dirAt(root, GAME_SUBDIR);
  await dirAt(root, SAVES_SUBDIR); // never wiped, so saves survive restarts
  for (const f of files) {
    // Always overwrite: a size match does not prove the content is the same data.win.
    const data = enableDebug && f.name === "data.win" ? await debugGameData(f.data) : f.data;
    const w = await (await gameDir.getFileHandle(f.name, { create: true })).createWritable();
    await w.write(data);
    await w.close();
    screenLog(`[OPFS] Copied: ${f.name}`);
  }
}

async function setupAudio() {
  audioCtx = null;
  audioNode = null;
  try {
    audioCtx = new AudioContext({ latencyHint: "interactive" });
    const sab = new SharedArrayBuffer(8 + RING_FRAMES * 2 * 4);
    await audioCtx.audioWorklet.addModule(new URL("./audio-worklet.js", import.meta.url));
    audioNode = new AudioWorkletNode(audioCtx, "ring-player", {
      outputChannelCount: [2], processorOptions: { sab, frames: RING_FRAMES },
    });
    audioNode.connect(audioCtx.destination);
    await audioCtx.resume();
    return sab;
  } catch (err) {
    screenLog("[WRN] Audio disabled:", err);
    if (audioCtx) { audioCtx.close().catch(() => {}); audioCtx = null; audioNode = null; }
    return null;
  }
}

function stopAudio() {
  if (audioNode) { audioNode.disconnect(); audioNode = null; }
  if (audioCtx) { audioCtx.close().catch(() => {}); audioCtx = null; }
}

/** A canvas whose control went to a worker can't be reused – swap in a fresh one. */
function resetCanvas() {
  const old = document.getElementById("game-canvas");
  const fresh = document.createElement("canvas");
  fresh.id = "game-canvas";
  fresh.width = lastCanvas.w;
  fresh.height = lastCanvas.h;
  if (old) old.replaceWith(fresh);
  else document.getElementById("canvas-wrapper").appendChild(fresh);
  return fresh;
}

function showUpload() {
  document.getElementById("imported-files").open = false;
  document.getElementById("game-screen").classList.remove("active");
  document.getElementById("upload-screen").classList.add("active");
}

function endGame() {
  closeCheatMenu();
  debugActive = false;
  stopAutoHeal();
  const dying = worker;
  worker = null;
  if (dying) {
    dying.onmessage = null;
    dying.onerror = null;
    try { dying.postMessage({ type: "stop" }); } catch {}
    workerStopped = new Promise(resolve => setTimeout(() => { dying.terminate(); resolve(); }, 50));
  }
  if (releaseGameSaveLock) {
    workerStopped.then(releaseGameSaveLock);
    releaseGameSaveLock = null;
  }
  stopAudio();
  releaseAllKeys();
  gameRunning = false;
  updateCheatMenu();
  document.title = BASE_TITLE;
  resetCanvas();
  showUpload();
  if (getFullscreenElement() === document.documentElement) toggleFullscreen();
}

async function startGame() {
  if (gameRunning || importingGame || editingSave) return;
  const enableDebug = debugToggle.checked;
  gameRunning = true;
  updateCheatMenu();
  try {
    closeCheatMenu();
    await workerStopped;
    if (!window.crossOriginIsolated || typeof SharedArrayBuffer === "undefined")
      throw new Error("Cross-origin isolation is unavailable. Reload after the service worker registers.");
    if (!navigator.storage?.getDirectory) throw new Error("This browser does not support OPFS.");

    const release = await acquireSaveLock();
    releaseGameSaveLock = release;
    screenLog("[START] Copying files to OPFS...");
    await copyFilesToOPFS(enableDebug);

    document.getElementById("upload-screen").classList.remove("active");
    document.getElementById("game-screen").classList.add("active");
    document.getElementById("log-panel").classList.remove("collapsed");

    const audioSab = await setupAudio();
    if (releaseGameSaveLock !== release) return;
    const el = resetCanvas();
    lastCanvas = { w: el.width, h: el.height };
    // IMPORTANT: never call canvas.getContext() on this element – it would block transferControlToOffscreen().
    const offscreen = el.transferControlToOffscreen();

    const session = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    worker = session;
    session.onerror = (e) => {
      screenLog("[ERR] Worker:", `${e.message || "unknown error"} (${e.filename}:${e.lineno})`);
      endGame();
    };
    session.onmessage = (e) => {
      const m = e.data || {};
      if (m.type === "log") screenLog(m.text);
      else if (m.type === "error") {
        screenLog("[ERR]", m.text);
        setTimeout(() => { if (worker === session) endGame(); }, 4000);
      }
      else if (m.type === "started") {
        debugActive = enableDebug;
        updateCheatMenu();
        screenLog("[START] Runner started. F4: fullscreen. F9: logs.");
        setTimeout(() => {
          if (worker === session) document.getElementById("log-panel").classList.add("collapsed");
        }, 5000);
      }
      else if (m.type === "runnerExit") { screenLog("[STOP] The runner ended the session."); endGame(); }
    };
    session.postMessage({
      type: "start", canvas: offscreen, gamePath: GAME_PATH, savesPath: SAVES_PATH,
      sampleRate: audioCtx ? audioCtx.sampleRate : 48000,
      audioSab, ringFrames: RING_FRAMES,
    }, [offscreen]);
  } catch (err) {
    screenLog("[ERR] Game startup failed:", err);
    endGame();
  }
}

document.getElementById("start-btn").addEventListener("click", startGame);
document.getElementById("back-btn").addEventListener("click", endGame);

const cheatMenu = document.getElementById("cheat-menu");
const cheatStatus = document.getElementById("cheat-status");
const debugToggle = document.getElementById("cheat-debug");
const healButton = document.getElementById("cheat-heal");
const unlockButton = document.getElementById("cheat-unlock");
const autoHealButton = document.getElementById("cheat-auto-heal");
const levelButton = document.getElementById("cheat-level");
const itemsButton = document.getElementById("cheat-items");
const saveForms = ["stats", "inventory", "teleport"].map(name => document.getElementById("cheat-" + name));
const inventoryForm = saveForms[1];
for (let index = 0; index < 8; index++) {
  const label = document.createElement("label");
  label.textContent = "Slot " + (index + 1) + " (ID) ";
  const field = document.createElement("input");
  Object.assign(field, {type:"number", name:String(12 + index * 2), min:"0", max:"64"});
  label.append(field);
  inventoryForm.insertBefore(label, inventoryForm.querySelector("button"));
}
let debugActive = false, editingSave = false, autoHeal = null, workerStopped = Promise.resolve();

function updateCheatMenu() {
  for (const button of saveButtons) button.disabled = gameRunning || editingSave;
  levelButton.disabled = itemsButton.disabled = gameRunning || editingSave;
  for (const form of saveForms) {
    for (const field of form.elements) field.disabled = gameRunning || editingSave;
  }
  healButton.disabled = autoHealButton.disabled = !debugActive;
  unlockButton.disabled = !debugActive;
  autoHealButton.checked = autoHeal !== null;
}

async function readCheatSave() {
  await workerStopped;
  const folder = await dirAt(await navigator.storage.getDirectory(), SAVES_SUBDIR);
  const handle = await folder.getFileHandle("file0");
  const original = await (await handle.getFile()).text();
  const rows = original.split(/\r?\n/);
  if (rows.length < 549 || !/^\d+(?:\.0+)?$/.test(rows[1]) || !/^\d+(?:\.0+)?$/.test(rows[547])) {
    throw new Error("Unexpected save format.");
  }
  return { folder, handle, original, rows };
}

async function populateCheatFields() {
  try {
    const { rows } = await readCheatSave();
    if (gameRunning || cheatMenu.hidden) return;
    for (const form of saveForms) {
      for (const field of form.querySelectorAll("input")) {
        if (field !== document.activeElement) field.value = Number(rows[field.name === "room" ? 547 : Number(field.name)]);
      }
    }
  } catch (error) {
    if (!cheatMenu.hidden) cheatStatus.textContent = error.name === "NotFoundError"
      ? "Save at an in-game SAVE point first." : error.message;
  }
}

function healBattle() {
  if (!debugActive || !worker) return;
  worker.postMessage({ type: "cheat-heal" });
}

function stopAutoHeal() {
  clearInterval(autoHeal);
  autoHeal = null;
  updateCheatMenu();
}

async function editCheatSave(edit) {
  if (gameRunning || importingGame || editingSave) return;
  editingSave = true;
  updateCheatMenu();
  let release;
  try {
    await workerStopped;
    release = await acquireSaveLock();
    const { folder, handle, original, rows } = await readCheatSave();
    edit(rows);
    const backup = await folder.getFileHandle("file0-before-cheat-" + Date.now(), { create: true });
    const copy = await backup.createWritable();
    await copy.write(original);
    await copy.close();
    const writer = await handle.createWritable();
    await writer.write(rows.join(original.includes("\r\n") ? "\r\n" : "\n"));
    await writer.close();
    await populateCheatFields();
    cheatStatus.textContent = "Save updated. Start the game and choose Continue. A backup was kept.";
  } catch (error) {
    cheatStatus.textContent = error.name === "NotFoundError" ? "Save at an in-game SAVE point first." : error.message;
  } finally {
    release?.();
    editingSave = false;
    updateCheatMenu();
  }
}

document.querySelectorAll("[data-cheat-menu]").forEach(button => button.addEventListener("click", () => {
  if (!cheatMenu.hidden) { closeCheatMenu(); return; }
  releaseAllKeys();
  cheatStatus.textContent = "";
  updateCheatMenu();
  cheatMenu.hidden = false;
  if (!gameRunning) populateCheatFields();
  document.querySelectorAll("[data-cheat-menu]").forEach(control => control.setAttribute("aria-expanded", "true"));
}));
function closeCheatMenu() {
  cheatMenu.hidden = true;
  document.querySelectorAll("[data-cheat-menu]").forEach(control => control.setAttribute("aria-expanded", "false"));
  if (gameRunning && document.activeElement?.matches("[data-cheat-menu], #cheat-menu *")) {
    document.activeElement.blur();
  }
}
document.getElementById("cheat-close").addEventListener("click", closeCheatMenu);
healButton.addEventListener("click", healBattle);
unlockButton.addEventListener("click", () => {
  if (!debugActive || !worker) return;
  worker.postMessage({ type: "key", code: 121, down: true });
  worker.postMessage({ type: "key", code: 121, down: false });
  closeCheatMenu();
});
autoHealButton.addEventListener("change", () => {
  if (!autoHealButton.checked) stopAutoHeal();
  else {
    healBattle();
    autoHeal = setInterval(healBattle, 300);
    updateCheatMenu();
  }
});
for (const form of saveForms) {
  form.addEventListener("submit", event => {
    event.preventDefault();
    const values = [...new FormData(form)].filter(([, value]) => value !== "");
    if (!values.length) return;
    editCheatSave(rows => {
      for (const [field, value] of values) rows[field === "room" ? 547 : Number(field)] = String(Number(value));
      if (form === inventoryForm) {
        const attack = {3:0,13:3,14:5,25:7,45:2,47:10,49:12,51:15,52:99};
        const defense = {4:0,12:3,15:7,24:10,44:6,46:11,48:12,50:15,53:99,64:20};
        if (values.some(([field]) => field === "28" || field === "29")) {
          if (!(rows[28] in attack) || !(rows[29] in defense)) throw new Error("Invalid weapon or armor ID.");
          rows[5] = String(attack[rows[28]] + (rows[29] === "64" ? 10 : rows[29] === "48" ? 5 : 0));
          rows[7] = String(defense[rows[29]]);
        }
      }
    });
  });
}
levelButton.addEventListener("click", () => editCheatSave(rows => {
  rows[1] = "20";
  rows[2] = "99";
  rows[9] = "99999";
}));
itemsButton.addEventListener("click", () => editCheatSave(rows => {
  rows[5] = "10";
  rows[7] = "6";
  rows[28] = "47"; // Burnt Pan
  rows[29] = "44"; // Cloudy Glasses
  [11, 36, 61, 43, 43, 41, 52, 53].forEach((item, index) => {
    rows[12 + index * 2] = String(item);
  });
}));

/* ============================================================
   5. KLAWIATURA + STEROWANIE DOTYKOWE
   ============================================================ */
// GameMaker vk_* codes equal the browser's legacy keyCode values.
const held = new Map();
const touchPointers = new Map();

function setKey(code, down, source = "keyboard") {
  if (!worker || !(code > 0 && code < 256)) return;
  const sources = held.get(code);
  if (down) {
    if (sources) {
      sources.add(source);
      return;
    }
    held.set(code, new Set([source]));
  } else {
    if (!sources?.delete(source) || sources.size) return;
    held.delete(code);
  }
  worker.postMessage({ type: "key", code, down });
}

function releaseAllKeys() {
  for (const code of held.keys()) worker?.postMessage({ type: "key", code, down: false });
  held.clear();
  for (const button of touchPointers.values()) button?.classList.remove("active");
  touchPointers.clear();
}

const KEY_NAMES = { ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39 };
const codeFromName = (k) => KEY_NAMES[k] ?? k.toUpperCase().charCodeAt(0);

// GameMaker mouse buttons: mb_left = 1, mb_right = 2, mb_middle = 3.
const MOUSE_CODES = [1, 2, 3];

const BLOCKED = new Set([8, 32, 37, 38, 39, 40]);
const fullscreenButton = document.getElementById("fullscreen-btn");
const fullscreenStatus = document.getElementById("fullscreen-status");

function getFullscreenElement() {
  return document.fullscreenElement ?? document.webkitFullscreenElement;
}

function updateFullscreenButton() {
  if (!fullscreenButton) return;
  const active = Boolean(getFullscreenElement());
  const label = active ? "Exit fullscreen" : "Enter fullscreen";
  fullscreenButton.classList.toggle("is-fullscreen", active);
  fullscreenButton.setAttribute("aria-label", label);
  fullscreenButton.title = `${label} (F4)`;
  fullscreenStatus.textContent = "";
}

async function toggleFullscreen() {
  const root = document.documentElement;
  const active = Boolean(getFullscreenElement());
  const target = active ? document : root;
  const action = active
    ? document.exitFullscreen ?? document.webkitExitFullscreen
    : root.requestFullscreen ?? root.webkitRequestFullscreen;
  try {
    if (!action) throw new Error("Fullscreen is unavailable in this browser.");
    await action.call(target);
    updateFullscreenButton();
  } catch (error) {
    if (fullscreenStatus) fullscreenStatus.textContent = "Fullscreen is unavailable in this browser.";
    screenLog("[WRN] Fullscreen:", error.message);
  }
}

fullscreenButton?.addEventListener("click", toggleFullscreen);
document.addEventListener("fullscreenchange", updateFullscreenButton);
document.addEventListener("webkitfullscreenchange", updateFullscreenButton);

function isUIFocused() {
  const a = document.activeElement;
  return !!a && a !== document.body && a.tagName === "BUTTON";
}

window.addEventListener("keydown", (e) => {
  if (!cheatMenu.hidden) {
    if (e.key === "Escape") { e.preventDefault(); closeCheatMenu(); }
    return;
  }
  if (!gameRunning) return;
  if (e.keyCode === 115) { e.preventDefault(); if (!e.repeat) toggleFullscreen(); return; } // F4
  if (e.keyCode === 120) { e.preventDefault(); if (!e.repeat) document.getElementById("log-panel").classList.toggle("collapsed"); return; } // F9
  // Keep the game toolbar reachable without a mouse.
  if (e.key === "Tab" || (isUIFocused() && (e.key === " " || e.key === "Enter"))) return;
  if (BLOCKED.has(e.keyCode)) e.preventDefault();
  if (!e.repeat) setKey(e.keyCode, true);
});
window.addEventListener("keyup", (e) => { if (gameRunning) setKey(e.keyCode, false); });
window.addEventListener("blur", releaseAllKeys);
document.addEventListener("visibilitychange", () => { if (document.hidden) releaseAllKeys(); });

function initTouchControls() {
  const tc = document.getElementById("touch-controls");
  const hasTouch = "ontouchstart" in window || (navigator.maxTouchPoints || 0) > 0;
  if (!hasTouch) { tc.classList.add("hidden"); return; }
  tc.classList.remove("hidden");
  document.getElementById("game-screen").classList.add("touch-enabled");
  tc.addEventListener("contextmenu", (e) => e.preventDefault());

  function moveTouch(pointer, next) {
    const previous = touchPointers.get(pointer);
    if (previous === next) return;
    touchPointers.set(pointer, next);
    if (previous) {
      setKey(codeFromName(previous.dataset.key), false, pointer);
      if (![...touchPointers.values()].includes(previous)) previous.classList.remove("active");
    }
    if (next) {
      setKey(codeFromName(next.dataset.key), true, pointer);
      next.classList.add("active");
    }
  }

  tc.querySelectorAll(".dpad, .action-buttons").forEach(group => {
    const isDpad = group.classList.contains("dpad");
    group.addEventListener("click", e => {
      if (e.detail !== 0 || !gameRunning || !worker) return;
      const button = e.target.closest("button[data-key]");
      if (!button) return;
      const code = codeFromName(button.dataset.key);
      const source = Symbol();
      setKey(code, true, source);
      setTimeout(() => setKey(code, false, source), 70);
    });
    group.addEventListener("pointerdown", e => {
      if (e.button !== 0 || !gameRunning || !worker) return;
      const button = e.target.closest("button[data-key]");
      if (!button && !isDpad) return;
      e.preventDefault();
      group.setPointerCapture(e.pointerId);
      moveTouch(e.pointerId, button);
    });
    if (isDpad) {
      group.addEventListener("pointermove", e => {
        if (!touchPointers.has(e.pointerId)) return;
        const button = document.elementFromPoint(e.clientX, e.clientY)?.closest(".dpad-btn");
        moveTouch(e.pointerId, button && group.contains(button) ? button : null);
      });
    }
    for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) {
      group.addEventListener(event, e => {
        if (!touchPointers.has(e.pointerId)) return;
        moveTouch(e.pointerId, null);
        touchPointers.delete(e.pointerId);
      });
    }
  });
}

function initMouseControls() {
  // The element stays in the DOM after transferControlToOffscreen, so it still gets events.
  document.getElementById("canvas-wrapper").addEventListener("mousedown", (e) => {
    if (gameRunning && MOUSE_CODES[e.button] !== undefined) { e.preventDefault(); setKey(MOUSE_CODES[e.button], true); }
  });
  window.addEventListener("mouseup", (e) => {
    if (MOUSE_CODES[e.button] !== undefined) setKey(MOUSE_CODES[e.button], false);
  });
}

/* ============================================================
   6. INICJALIZACJA
   ============================================================ */

async function init() {
  interceptConsole();

  screenLog("╔════════════════════════════════════╗");
  screenLog("║   UNDERTALE WEB PLAYER v2.1        ║");
  screenLog("║                                    ║");
  screenLog("╚════════════════════════════════════╝");

  screenLog(`[CONFIG] DB: ${CONFIG.DB_NAME}`);

  // Check browser capabilities
  screenLog("[CHECK] Checking browser support...");

  // OPFS
  if (navigator.storage && navigator.storage.getDirectory) {
    screenLog("[OK] ✓ OPFS (Origin Private File System) available");
  } else {
    screenLog("[WRN] ⚠ OPFS unavailable");
  }

  // WebGL
  const testCanvas = document.createElement("canvas");
  const hasWebGL = testCanvas.getContext("webgl") || testCanvas.getContext("webgl2");
  if (hasWebGL) {
    screenLog("[OK] ✓ WebGL available");
  } else {
    screenLog("[ERR] ✗ WebGL unavailable!");
  }

  screenLog(typeof OffscreenCanvas !== "undefined" ? "[OK] ✓ OffscreenCanvas" : "[ERR] ✗ OffscreenCanvas unavailable.");

  // WebAssembly
  if (typeof WebAssembly === "object" && typeof WebAssembly.validate === "function") {
    screenLog("[OK] ✓ WebAssembly wspierane");
  } else {
    screenLog("[ERR] ✗ WebAssembly is unavailable.");
  }

  // Cross-Origin Isolation
  if (window.crossOriginIsolated) {
    screenLog("[OK] ✓ Cross-origin isolation active");
  } else {
    screenLog("[WRN] ⚠ Cross-origin isolation inactive");
  }

  // SharedArrayBuffer
  if (typeof SharedArrayBuffer !== "undefined") {
    screenLog("[OK] ✓ SharedArrayBuffer available");
  } else {
    screenLog("[WRN] ⚠ SharedArrayBuffer unavailable");
  }

  screenLog("[INIT] Loading files from IndexedDB...");
  await refreshFileList();

  initTouchControls();
  initMouseControls();

  screenLog("[READY] ✓ Undertale Web Player is ready.");
  screenLog("[INFO] 1. Import the game file (data.win)");
  screenLog("[INFO] 2. Select START GAME");
  screenLog("[INFO] 3. See the logs below");
}

// Wait for DOM to be fully loaded
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", guarded(init));
} else {
  guarded(init)();
}
