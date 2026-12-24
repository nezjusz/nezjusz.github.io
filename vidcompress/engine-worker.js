// Runs the FFmpeg core off the main thread. Driven by engine.js.
importScripts('ffmpeg-core.js');

let core;
const MOUNT = '/media';
let mounted = false;

const commands = {
  async load() {
    core = await createFFmpegCore({ locateFile: name => new URL(name, self.location.href).href });
    core.setLogger(({ type, message }) => postMessage({ event: 'log', type, message }));
    core.setProgress(({ progress }) => postMessage({ event: 'progress', ratio: progress }));
  },
  run(args) {
    core.reset();
    return core.exec(...args);
  },
  // Lets FFmpeg read files straight from disk, without copying them into memory
  mount(blobs) {
    commands.unmount();
    if (!core.FS.analyzePath(MOUNT).exists) core.FS.mkdir(MOUNT);
    core.FS.mount(core.FS.filesystems.WORKERFS, { blobs }, MOUNT);
    mounted = true;
  },
  unmount() {
    if (mounted) core.FS.unmount(MOUNT);
    mounted = false;
  },
  fs([method, ...args]) {
    const result = core.FS[method](...args);
    // Only plain data can be sent back
    if (method === 'stat') return { size: result.size };
    return method === 'readFile' ? result : undefined;
  },
};

onmessage = async ({ data: { id, command, args } }) => {
  try {
    const result = await commands[command](args);
    postMessage({ id, result }, result instanceof Uint8Array ? [result.buffer] : []);
  } catch (error) {
    postMessage({ id, error: (error && error.message) || 'FFmpeg failed' });
  }
};
