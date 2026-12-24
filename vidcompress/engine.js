// Small wrapper that runs the FFmpeg core in a worker.
//   run()  resolves with FFmpeg's exit code (0 = success)
//   FS()   returns a promise
//   mount([{ name, data }]) makes files readable at /media/<name>
//   exit() stops everything; call load() to start again
(() => {
  const workerUrl = new URL('engine-worker.js', document.currentScript.src);

  function createFFmpeg(options = {}) {
    let worker = null;
    let loaded = false;
    let nextId = 1;
    let pending = new Map();
    let logger = options.logger || (() => {});
    let progress = options.progress || (() => {});

    function exit() {
      if (worker) worker.terminate();
      worker = null;
      loaded = false;
      const waiting = pending;
      pending = new Map();
      waiting.forEach(({ reject }) => reject(new Error('ffmpeg has exited')));
    }

    function send(command, args, transfer = []) {
      if (!worker) return Promise.reject(new Error('ffmpeg is not loaded'));
      return new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        worker.postMessage({ id, command, args }, transfer);
      });
    }

    return {
      async load() {
        if (worker) exit();
        const current = new Worker(workerUrl);
        worker = current;
        current.onerror = () => { if (worker === current) exit(); };
        current.onmessage = ({ data }) => {
          if (worker !== current) return;
          if (data.event === 'log') return logger(data);
          if (data.event === 'progress') return progress(data);
          const call = pending.get(data.id);
          pending.delete(data.id);
          if (!call) return;
          if (data.error !== undefined) call.reject(new Error('ffmpeg: ' + data.error));
          else call.resolve(data.result);
        };
        try {
          await send('load');
          loaded = true;
        } catch (error) {
          if (worker === current) exit();
          throw error;
        }
      },
      run: (...args) => send('run', args),
      FS: (...args) => send('fs', args),
      mount: blobs => send('mount', blobs),
      unmount: () => send('unmount'),
      exit,
      isLoaded: () => loaded,
      setLogger(callback) { logger = callback; },
      setProgress(callback) { progress = callback; },
    };
  }

  async function fetchFile(file) {
    return new Uint8Array(await file.arrayBuffer());
  }

  window.FFmpeg = { createFFmpeg, fetchFile };
})();
