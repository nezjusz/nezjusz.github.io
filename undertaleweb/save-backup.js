const FORMAT = "undertale-web-save";
const VERSION = 1;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_JSON_BYTES = 24 * 1024 * 1024;
const MAX_ENTRIES = 512;
const MAX_DEPTH = 12;
const pathEncoder = new TextEncoder();
const pathDecoder = new TextDecoder("utf-8", {ignoreBOM: true});

function validPath(path) {
  return Array.isArray(path) && path.length > 0 && path.length <= MAX_DEPTH &&
    path.every(name => {
      if (typeof name !== "string" || !name.length || name.length > 255 ||
          name === "." || name === ".." || /[\x00/\\]/.test(name)) return false;
      const encoded = pathEncoder.encode(name);
      return encoded.length <= 255 && pathDecoder.decode(encoded) === name;
    });
}

function encodeBytes(bytes) {
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 32768)));
  }
  return btoa(chunks.join(""));
}

export async function readSaveFolder(parent, name) {
  let folder;
  try {
    folder = await parent.getDirectoryHandle(name);
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }

  const entries = [];
  let total = 0;
  async function visit(directory, prefix) {
    for await (const [name, handle] of directory.entries()) {
      const path = [...prefix, name];
      if (entries.length >= MAX_ENTRIES || !validPath(path)) throw new Error("Too many save entries or an unsupported save path.");
      if (handle.kind === "directory") {
        entries.push({path, kind: "directory"});
        await visit(handle, path);
      } else {
        const file = await handle.getFile();
        total += file.size;
        if (total > MAX_BYTES) throw new Error("The save exceeds 16 MiB.");
        entries.push({path, kind: "file", bytes: new Uint8Array(await file.arrayBuffer())});
      }
    }
  }
  await visit(folder, []);
  return entries;
}

export function encodeSaveBackup(entries) {
  return JSON.stringify({
    format: FORMAT,
    version: VERSION,
    entries: entries.map(({path, kind, bytes}) => kind === "file"
      ? {path, kind, base64: encodeBytes(bytes)}
      : {path, kind}),
  });
}

export async function decodeSaveBackup(file) {
  if (file.size > MAX_JSON_BYTES) throw new Error("The JSON backup exceeds 24 MiB.");
  let backup;
  try {
    backup = JSON.parse(await file.text());
  } catch {
    throw new Error("This file is not valid JSON.");
  }
  if (backup?.format !== FORMAT || backup.version !== VERSION ||
      !Array.isArray(backup.entries) || !backup.entries.length || backup.entries.length > MAX_ENTRIES) {
    throw new Error("This file is not a supported Undertale Web save backup.");
  }

  const entries = new Map();
  let total = 0;
  for (const entry of backup.entries) {
    if (!validPath(entry?.path) || !["file", "directory"].includes(entry.kind)) {
      throw new Error("The backup contains an invalid save entry.");
    }
    const {path, kind, base64} = entry;
    const key = path.join("/");
    if (entries.has(key)) throw new Error("The backup contains duplicate save paths.");
    if (kind === "directory") {
      entries.set(key, {path, kind});
      continue;
    }
    if (typeof base64 !== "string" || base64.length % 4 !== 0 ||
        /[^A-Za-z0-9+/]/.test(base64.replace(/={1,2}$/, ""))) {
      throw new Error("The backup contains invalid file data.");
    }
    const padding = base64.endsWith("==") ? 2 : Number(base64.endsWith("="));
    const size = base64.length / 4 * 3 - padding;
    total += size;
    if (total > MAX_BYTES) throw new Error("The save exceeds 16 MiB.");
    const decoded = atob(base64);
    const bytes = new Uint8Array(size);
    for (let index = 0; index < size; index++) bytes[index] = decoded.charCodeAt(index);
    entries.set(key, {path, kind, bytes});
  }
  for (const {path} of entries.values()) {
    if (path.length > 1 && entries.get(path.slice(0, -1).join("/"))?.kind !== "directory") {
      throw new Error("The backup contains an invalid folder structure.");
    }
  }
  return [...entries.values()].sort((first, second) => first.path.length - second.path.length);
}

async function removeSaveFolder(parent, name) {
  try {
    await parent.removeEntry(name, {recursive: true});
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
  }
}

async function writeSaveFolder(parent, name, entries) {
  if (!entries) return;

  const folders = new Map([["", await parent.getDirectoryHandle(name, {create: true})]]);
  for (const {path, kind, bytes} of entries) {
    const directory = folders.get(path.slice(0, -1).join("/"));
    const name = path.at(-1);
    if (kind === "directory") {
      folders.set(path.join("/"), await directory.getDirectoryHandle(name, {create: true}));
    } else {
      const handle = await directory.getFileHandle(name, {create: true});
      const writer = await handle.createWritable();
      try {
        await writer.write(bytes);
        await writer.close();
      } catch (error) {
        await writer.abort().catch(() => {});
        throw error;
      }
    }
  }
}

export async function restoreSaveFolder(parent, name, entries, previous) {
  await removeSaveFolder(parent, name);
  try {
    await writeSaveFolder(parent, name, entries);
  } catch (error) {
    try {
      await removeSaveFolder(parent, name);
      await writeSaveFolder(parent, name, previous);
    } catch (rollbackError) {
      throw new Error("Import failed and the previous save could not be restored.", {cause: rollbackError});
    }
    throw new Error("Import failed. The previous save was preserved.", {cause: error});
  }
}
