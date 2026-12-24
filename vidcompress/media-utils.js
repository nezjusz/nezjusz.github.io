// Shared helpers for vidcompress, bulkcompress, gifmaker and the editor.

const VIDEO_EXTENSIONS = ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', '3gp', 'wmv', 'flv', 'ts', 'mts', 'm2ts', 'mpg', 'mpeg', 'ogv'];

function fileExtension(name) {
  const match = name.match(/\.([a-zA-Z0-9]{1,10})$/);
  return match ? match[1].toLowerCase() : '';
}

// Windows browsers often give MKV and other files an empty type, so fall
// back to the extension
function looksLikeVideo(file) {
  return file.type.startsWith('video/') || VIDEO_EXTENSIONS.includes(fileExtension(file.name));
}

function formatMB(bytes) {
  const mb = bytes / (1024 * 1024);
  return (mb >= 100 ? mb.toFixed(0) : mb.toFixed(1)) + ' MB';
}

function formatDuration(sec) {
  return Math.floor(sec / 60) + ':' + String(Math.floor(sec % 60)).padStart(2, '0');
}

// Keeps the original name, e.g. ("holiday.mov", "8mb", "mp4") -> "holiday-8mb.mp4"
function outputFileName(name, suffix, ext) {
  const base = name.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80) || 'video';
  return `${base}-${suffix}.${ext}`;
}

function sizeSuffix(sizeMB) {
  return parseFloat(sizeMB.toFixed(2)) + 'mb';
}

// Reads the duration through a <video> element; rejects if the browser can't.
function readVideoDuration(file) {
  return readVideoInfo(file).then(info => {
    if (info.duration > 0) return info.duration;
    throw new Error('The video is unreadable or has no finite duration.');
  });
}

// Reads duration and display size through a <video> element. Resolves with
// zeros instead of failing, so formats the browser can't play (often MKV)
// can still be handed to FFmpeg, which reads them itself.
function readVideoInfo(file) {
  return new Promise((resolve) => {
    const video = document.createElement('video');
    const url = URL.createObjectURL(file);
    video.preload = 'metadata';
    function finish(ok) {
      clearTimeout(timer);
      const info = ok && Number.isFinite(video.duration) && video.duration > 0
        ? { duration: video.duration, width: video.videoWidth, height: video.videoHeight }
        : { duration: 0, width: 0, height: 0 };
      video.onloadedmetadata = null;
      video.onerror = null;
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
      resolve(info);
    }
    const timer = setTimeout(() => finish(false), 15000);
    video.onloadedmetadata = () => finish(true);
    video.onerror = () => finish(false);
    video.src = url;
  });
}

function releaseDownload(link) {
  if (link.getAttribute('href')?.startsWith('blob:')) URL.revokeObjectURL(link.href);
  link.removeAttribute('href');
}

async function removeWorkingFiles(ffmpeg, ...names) {
  for (const name of names) {
    try { await ffmpeg.FS('unlink', name); } catch {}
  }
}

// Collects FFmpeg log lines so probeInput can read stream info from them
function captureLogs(ffmpeg) {
  const logs = { lines: [] };
  ffmpeg.setLogger(({ message }) => { logs.lines.push(message); });
  return logs;
}

// Runs FFmpeg on the input with no real output, then reads the stream
// details it prints: duration, frame rate and picture size.
async function probeInput(ffmpeg, logs, inputName) {
  logs.lines = [];
  try {
    await ffmpeg.run('-hide_banner', '-i', inputName, '-t', '0', '-f', 'null', '-');
  } catch (e) {
    // Stream info is printed before any failure, so carry on and parse it
  }
  const log = logs.lines.join('\n');
  const info = { duration: 0, fps: 0, width: 0, height: 0 };

  const d = log.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (d) info.duration = (+d[1]) * 3600 + (+d[2]) * 60 + parseFloat(d[3]);

  const videoLine = log.split('\n').find(l => /Stream #\d+:\d+.*Video:/.test(l)) || '';
  const fps = videoLine.match(/(\d+(?:\.\d+)?)\s*fps/);
  if (fps) info.fps = parseFloat(fps[1]);
  const size = videoLine.match(/\b(\d{2,5})x(\d{2,5})\b/);
  if (size) {
    info.width = +size[1];
    info.height = +size[2];
    // Phone clips are often stored sideways with a rotation flag
    if (/rotation of -?(90|270)/.test(log)) [info.width, info.height] = [info.height, info.width];
  }
  return info;
}

// Splits the size budget between audio and video. Audio steps down on tight
// budgets so it never eats the whole file.
function planBitrates(targetMB, durationSec) {
  const targetBits = targetMB * 1024 * 1024 * 8 * 0.96; // 4% for container overhead
  const totalK = Math.floor(targetBits / durationSec / 1000);
  let audioK;
  if (totalK >= 600) audioK = 128;
  else if (totalK >= 300) audioK = 96;
  else if (totalK >= 160) audioK = 64;
  else audioK = 32;
  return { audioK, videoK: Math.max(totalK - audioK, 20) };
}

// True when a target leaves so little data per second that the picture will
// visibly suffer. Falls back to the size alone until the length is known.
function isTightBudget(targetMB, durationSec) {
  return durationSec > 0 ? planBitrates(targetMB, durationSec).videoK < 300 : targetMB < 4;
}

// Frames written or read by the last FFmpeg run, from its progress lines
function lastFrameCount(logs) {
  const counts = [...logs.lines.join('\n').matchAll(/frame=\s*(\d+)/g)];
  return counts.length ? +counts[counts.length - 1][1] : 0;
}

// An MP4 cut off mid-write has no "moov" index, or boxes that don't add up
function isCompleteMp4(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const found = new Set();
  let pos = 0;
  while (pos + 8 <= data.length) {
    let size = view.getUint32(pos);
    found.add(String.fromCharCode(...data.subarray(pos + 4, pos + 8)));
    if (size === 1 && pos + 16 <= data.length) size = view.getUint32(pos + 8) * 2 ** 32 + view.getUint32(pos + 12);
    if (size < 8) return false;
    pos += size;
  }
  return pos === data.length && found.has('moov') && found.has('mdat');
}

// Every result is checked before it's offered as a download: the file must be complete, and must decode from start to end
// without errors and with as many frames as were encoded.
async function verifyVideo(ffmpeg, logs, name, data, expectedFrames) {
  if (!isCompleteMp4(data)) return false;
  logs.lines = [];
  await ffmpeg.run('-hide_banner', '-i', name, '-map', '0', '-fps_mode', 'passthrough', '-f', 'null', '-');
  const log = logs.lines.join('\n');
  if (/error while decoding|invalid data|conversion failed|corrupt|concealing/i.test(log)) return false;
  const frames = lastFrameCount(logs);
  return frames > 0 && Math.abs(frames - expectedFrames) <= 1;
}

const PASS_LOG = 'x264pass';

// Shrinks so the shorter side fits the limit, works for portrait clips,
// and never upscales.
function scaleFilter(choice, width, height) {
  if (choice === 'original') return null;
  const limit = parseInt(choice, 10);
  if (!width || !height) {
    // Unknown size: let FFmpeg cap the shorter side itself
    return `scale='if(gte(iw\\,ih)\\,-2\\,min(iw\\,${limit}))':'if(gte(iw\\,ih)\\,min(ih\\,${limit})\\,-2)'`;
  }
  if (Math.min(width, height) <= limit) return null;
  return width >= height ? `scale=-2:${limit}` : `scale=${limit}:-2`;
}

// Encodes inputName to an MP4 of at most targetMB. Probes the input first,
// then encodes in two passes; if x264 overshot, repeats the second pass at a
// lower bitrate. The result is verified, and never returned if it's damaged. There is no -maxrate cap: it starved busy scenes.
// opts: { inputName, outputName, targetMB, known: {duration,width,height},
//         fpsChoice, resolutionChoice, preset, removeMetadata,
//         onProgress(ratio, label), isCancelled() }
// Returns { data, duration } or null when cancelled.
async function encodeToTarget(ffmpeg, logs, opts) {
  const probe = await probeInput(ffmpeg, logs, opts.inputName);
  if (opts.isCancelled()) return null;

  const duration = opts.known.duration || probe.duration;
  if (!(duration > 0)) {
    throw new Error('Couldn\u2019t read how long this video is. It may be damaged or in an unusual format.');
  }
  const width = opts.known.width || probe.width;
  const height = opts.known.height || probe.height;

  // Only ever lower the frame rate, never raise it
  const chosenFps = opts.fpsChoice === 'original' ? 0 : parseInt(opts.fpsChoice, 10);
  const applyFps = chosenFps > 0 && (!probe.fps || chosenFps < probe.fps - 0.5);
  const effectiveFps = applyFps ? chosenFps : (probe.fps || 30);
  const gopSize = Math.max(Math.round(effectiveFps * 2), 1);

  const vfParts = [];
  const scale = scaleFilter(opts.resolutionChoice, width, height);
  // x264 needs even dimensions; screen recordings are often odd
  vfParts.push(scale || 'crop=trunc(iw/2)*2:trunc(ih/2)*2');
  if (applyFps) vfParts.push(`fps=${chosenFps}`);

  const targetBytes = opts.targetMB * 1024 * 1024;
  let { audioK, videoK } = planBitrates(opts.targetMB, duration);
  let data = null;
  let valid = false;

  // Everything that affects the picture must match between the two passes
  const videoArgs = () => {
    const args = [
      '-c:v', 'libx264',
      '-b:v', `${videoK}k`,
      '-preset', opts.preset,
      '-g', String(gopSize),
      '-profile:v', 'high',
      '-level', '4.0',
      '-pix_fmt', 'yuv420p',
      // Set explicitly: the default differs per output format, and pass 2 fails
      // if it sees a different number of frames than pass 1
      '-fps_mode', 'vfr'
    ];
    if (vfParts.length > 0) args.push('-vf', vfParts.join(','));
    return args;
  };
  const input = ['-y', '-i', opts.inputName, '-threads', '2', '-map', '0:v:0'];
  let twoPass = opts.preset !== 'ultrafast';
  const report = (from, to, label) => {
    opts.onProgress(from, label);
    ffmpeg.setProgress(({ ratio }) => {
      const done = Math.min(Math.max(ratio || 0, 0), 1);
      opts.onProgress(from + (to - from) * done, done >= 1 && to === 1 ? 'Wrapping up\u2026' : label);
    });
  };

  try {
    // Pass 1 only measures the video, so pass 2 can give busy scenes more of
    // the budget and calm ones less. "Fastest" skips it.
    if (twoPass) {
      report(0, 0.4, 'Analysing\u2026');
      await ffmpeg.run(...input, ...videoArgs(), '-pass', '1', '-passlogfile', PASS_LOG, '-an', '-f', 'null', '-');
      if (opts.isCancelled()) return null;
    }

    // At most three encodes: one more if it overshot, one more if it was broken
    let label = 'Compressing\u2026';
    let from = twoPass ? 0.4 : 0;
    let retriedSize = false;
    let retriedBroken = false;
    while (true) {
      report(from, 1, label);
      from = 0;

      const args = [...input, '-map', '0:a:0?'];
      if (opts.removeMetadata) {
        args.push('-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1');
      }
      args.push(...videoArgs());
      if (twoPass) args.push('-pass', '2', '-passlogfile', PASS_LOG);
      args.push('-c:a', 'aac', '-b:a', `${audioK}k`, '-movflags', '+faststart', opts.outputName);

      await removeWorkingFiles(ffmpeg, opts.outputName);
      logs.lines = [];
      await ffmpeg.run(...args);
      if (opts.isCancelled()) return null;
      const encodedFrames = lastFrameCount(logs);

      try {
        data = await ffmpeg.FS('readFile', opts.outputName);
      } catch {
        data = new Uint8Array(0);
      }

      if (data.length > targetBytes && !retriedSize && isCompleteMp4(data)) {
        // Overshot: scale the video bitrate down by how far over it went
        retriedSize = true;
        videoK = Math.max(Math.floor(videoK * (targetBytes / data.length) * 0.95), 16);
        label = 'Squeezing to fit\u2026';
        continue;
      }

      ffmpeg.setProgress(() => {});
      opts.onProgress(1, 'Checking the result\u2026');
      valid = await verifyVideo(ffmpeg, logs, opts.outputName, data, encodedFrames);
      if (opts.isCancelled()) return null;
      if (valid || retriedBroken) break;

      // Try once more the simplest way before giving up
      retriedBroken = true;
      twoPass = false;
      label = 'Trying another way\u2026';
    }
  } finally {
    if (!opts.isCancelled()) await removeWorkingFiles(ffmpeg, `${PASS_LOG}-0.log`, `${PASS_LOG}-0.log.mbtree`);
  }
  if (!valid) {
    throw new Error('The compressed video came out damaged, so it was discarded. Try a different target size or encode speed.');
  }
  return { data, duration };
}

// Shared page wiring: status badge and keyboard-accessible drop zone
function setEngineStatus(el, state, text) {
  el.className = 'status-badge status-' + state;
  el.innerHTML = '<span class="dot"></span>';
  el.append(' ' + text);
}

function wireDropZone(dropZone, fileInput, onFiles) {
  dropZone.addEventListener('click', () => fileInput.click());
  dropZone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
  });
  dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('drag-over'); });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    if (e.dataTransfer.files.length > 0) onFiles(e.dataTransfer.files);
  });
  fileInput.addEventListener('change', (e) => {
    if (e.target.files.length > 0) onFiles(e.target.files);
  });
}
