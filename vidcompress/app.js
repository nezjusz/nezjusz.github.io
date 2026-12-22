const { createFFmpeg, fetchFile } = FFmpeg;

// Point at the sister core files shipped next to index.html
const ffmpeg = createFFmpeg({
    corePath: new URL('ffmpeg-core.js', document.location.href).href,
    log: false
});

// Collect FFmpeg log lines so a probe run can read stream info from them
let logLines = [];
ffmpeg.setLogger(({ message }) => { logLines.push(message); });

// DOM references
const $ = (id) => document.getElementById(id);
const loadingStatus = $('loadingStatus');
const uploadView = $('uploadView');
const processView = $('processView');
const dropZone = $('dropZone');
const fileInput = $('fileInput');
const fileNameText = $('fileName');
const fileDetailsText = $('fileDetails');
const resetBtn = $('resetBtn');
const sizeButtons = document.querySelectorAll('.size-opt');
const sizeControls = $('sizeControls');
const customSizeBtn = $('customSizeBtn');
const customSizeRow = $('customSizeRow');
const customSizeInput = $('customSizeInput');
const sizeWarning = $('sizeWarning');
const sizeWarningText = $('sizeWarningText');
const lowSizeWarning = $('lowSizeWarning');
const errorBanner = $('errorBanner');
const errorText = $('errorText');
const metadataToggle = $('metadataToggle');
const advancedToggleBtn = $('advancedToggleBtn');
const advancedPanel = $('advancedPanel');
const fpsSelect = $('fpsSelect');
const resolutionSelect = $('resolutionSelect');
const speedSelect = $('speedSelect');
const compressBtn = $('compressBtn');
const compressLabel = $('compressLabel');
const cancelBtn = $('cancelBtn');
const downloadBtn = $('downloadBtn');
const resultCard = $('resultCard');
const resultBefore = $('resultBefore');
const resultAfter = $('resultAfter');
const resultSaved = $('resultSaved');
const resultBar = $('resultBar');
const progressContainer = $('progressContainer');
const progressBar = $('progressBar');
const progressPercent = $('progressPercent');
const progressText = $('progressText');

const LARGE_FILE_BYTES = 500 * 1024 * 1024; // 500 MB
const LONG_CLIP_SECONDS = 5 * 60; // 5 minutes
const MAX_INPUT_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const VIDEO_EXTENSIONS = ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', '3gp', 'wmv', 'flv', 'ts', 'mts', 'm2ts', 'mpg', 'mpeg', 'ogv'];

let selectedFile = null;
let selectedTargetSizeMB = 8;
let removeMetadata = true;
// What the browser could tell us about the clip; any field may be 0 if unknown
let videoInfo = { duration: 0, width: 0, height: 0 };
let cancelled = false;

// ---------- Small helpers ----------

function formatMB(bytes) {
    const mb = bytes / (1024 * 1024);
    return (mb >= 100 ? mb.toFixed(0) : mb.toFixed(1)) + ' MB';
}

function formatDuration(sec) {
    const minutes = Math.floor(sec / 60);
    const seconds = String(Math.floor(sec % 60)).padStart(2, '0');
    return minutes + ':' + seconds;
}

function fileExtension(name) {
    const match = name.match(/\.([a-zA-Z0-9]{1,10})$/);
    return match ? match[1].toLowerCase() : '';
}

// Keep the original name, e.g. "holiday.mov" -> "holiday-8mb.mp4"
function outputFileName(name, sizeMB) {
    const base = name.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80) || 'video';
    return `${base}-${parseFloat(sizeMB.toFixed(2))}mb.mp4`;
}

function showError(message) {
    errorText.textContent = message;
    errorBanner.classList.remove('hidden');
}

function clearError() {
    errorBanner.classList.add('hidden');
}

function updateLowSizeWarning() {
    lowSizeWarning.classList.toggle('hidden', !(selectedTargetSizeMB < 4));
}

// Shows or hides the large-file / long-clip warning. durationSec is
// optional — called once with just the file size, then again once the
// clip's duration is known.
function updateSizeWarning(file, durationSec) {
    const isLarge = file.size > LARGE_FILE_BYTES;
    const isLong = typeof durationSec === 'number' && durationSec > LONG_CLIP_SECONDS;

    if (!isLarge && !isLong) {
        sizeWarning.classList.add('hidden');
        return;
    }
    if (isLarge && isLong) {
        sizeWarningText.textContent = 'This file is over 500 MB and longer than 5 minutes. In-browser compression may be slow or run out of memory on this device.';
    } else if (isLarge) {
        sizeWarningText.textContent = 'This file is over 500 MB. In-browser compression may be slow or run out of memory on this device.';
    } else {
        sizeWarningText.textContent = 'This clip is longer than 5 minutes. In-browser compression may take a while.';
    }
    sizeWarning.classList.remove('hidden');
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

// Runs FFmpeg on the input with no real output, then reads the stream
// details it prints: duration, frame rate and picture size.
async function probeInput(inputName) {
    logLines = [];
    try {
        await ffmpeg.run('-hide_banner', '-i', inputName, '-t', '0', '-f', 'null', '-');
    } catch (e) {
        // Stream info is printed before any failure, so carry on and parse it
    }
    const log = logLines.join('\n');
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
// budgets so it never eats the whole file, which used to make long clips
// come out at double the target.
function planBitrates(targetMB, durationSec) {
    const targetBits = targetMB * 1024 * 1024 * 8 * 0.96; // 4% for container overhead
    const totalK = Math.floor(targetBits / durationSec / 1000);
    let audioK;
    if (totalK >= 600) audioK = 128;
    else if (totalK >= 300) audioK = 96;
    else if (totalK >= 160) audioK = 64;
    else audioK = 32;
    const videoK = Math.max(totalK - audioK, 20);
    return { audioK, videoK };
}

// Builds the scale filter. Shrinks so the shorter side fits the chosen
// resolution, works for portrait clips, and never upscales.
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

// ---------- Engine ----------

function setStatus(state, text) {
    loadingStatus.className = 'status-badge status-' + state;
    loadingStatus.innerHTML = '<span class="dot"></span>';
    loadingStatus.append(' ' + text);
}

async function initFFmpeg() {
    try {
        await ffmpeg.load();
        setStatus('ready', 'Engine ready');
    } catch (error) {
        console.error(error);
        setStatus('error', 'Engine failed to load');
    }
}
initFFmpeg();

// ---------- UI wiring ----------

metadataToggle.addEventListener('click', () => {
    removeMetadata = !removeMetadata;
    metadataToggle.classList.toggle('is-on', removeMetadata);
    metadataToggle.setAttribute('aria-checked', String(removeMetadata));
});

advancedToggleBtn.addEventListener('click', () => {
    const isOpen = advancedPanel.classList.toggle('hidden') === false;
    advancedToggleBtn.classList.toggle('is-open', isOpen);
    advancedToggleBtn.setAttribute('aria-expanded', String(isOpen));
});

dropZone.addEventListener('click', () => fileInput.click());
dropZone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
});
dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('drag-over'); });
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    if (e.dataTransfer.files.length > 0) handleFileSelection(e.dataTransfer.files[0]);
});
fileInput.addEventListener('change', (e) => {
    if (e.target.files.length > 0) handleFileSelection(e.target.files[0]);
});

function resetResultState() {
    releaseDownload(downloadBtn);
    downloadBtn.classList.add('hidden');
    resultCard.classList.add('hidden');
    compressBtn.classList.remove('hidden');
    progressContainer.classList.add('hidden');
    sizeControls.classList.remove('opacity-40', 'pointer-events-none');
    clearError();
}

function handleFileSelection(file) {
    const uploadError = $('uploadError');
    uploadError.classList.add('hidden');
    // Windows browsers often give MKV and other files an empty type, so
    // fall back to the extension
    const looksLikeVideo = file.type.startsWith('video/') || VIDEO_EXTENSIONS.includes(fileExtension(file.name));
    if (!looksLikeVideo) {
        uploadError.textContent = 'That doesn\u2019t look like a video file. Try MP4, MOV, MKV or WEBM.';
        uploadError.classList.remove('hidden');
        return;
    }
    if (file.size > MAX_INPUT_FILE_BYTES) {
        uploadError.textContent = 'This file is over 2 GiB, which is more than a browser tab can hold. Try a shorter clip.';
        uploadError.classList.remove('hidden');
        return;
    }

    selectedFile = file;
    videoInfo = { duration: 0, width: 0, height: 0 };
    updateSizeWarning(file);

    fileNameText.textContent = file.name;
    fileDetailsText.textContent = formatMB(file.size) + ' \u00b7 reading\u2026';
    compressBtn.disabled = true;
    uploadView.classList.add('hidden');
    processView.classList.remove('hidden');
    resetResultState();

    readVideoInfo(file).then(info => {
        if (selectedFile !== file) return;
        videoInfo = info;
        if (info.duration > 0) {
            const dims = info.width && info.height ? ` \u00b7 ${info.width}\u00d7${info.height}` : '';
            fileDetailsText.textContent = formatMB(file.size) + ' \u00b7 ' + formatDuration(info.duration) + dims;
            updateSizeWarning(file, info.duration);
        } else {
            // The browser can't read it, but FFmpeg usually can
            fileDetailsText.textContent = formatMB(file.size) + ' \u00b7 length read during compression';
        }
        compressBtn.disabled = false;
    });
}

resetBtn.addEventListener('click', () => {
    releaseDownload(downloadBtn);
    selectedFile = null;
    videoInfo = { duration: 0, width: 0, height: 0 };
    fileInput.value = '';
    sizeWarning.classList.add('hidden');
    processView.classList.add('hidden');
    uploadView.classList.remove('hidden');
    dropZone.focus();
});

sizeButtons.forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.classList.contains('is-selected')));
    btn.addEventListener('click', () => {
        sizeButtons.forEach(b => {
            b.classList.remove('is-selected');
            b.setAttribute('aria-pressed', 'false');
        });
        btn.classList.add('is-selected');
        btn.setAttribute('aria-pressed', 'true');

        if (btn.dataset.size === 'custom') {
            customSizeRow.classList.remove('hidden');
            customSizeInput.focus();
            if (customSizeInput.value) selectedTargetSizeMB = parseFloat(customSizeInput.value);
        } else {
            customSizeRow.classList.add('hidden');
            selectedTargetSizeMB = parseFloat(btn.dataset.size);
        }
        updateLowSizeWarning();
    });
});

// Only allow digits and one decimal separator (comma becomes a dot)
customSizeInput.addEventListener('input', () => {
    let raw = customSizeInput.value.replace(',', '.').replace(/[^0-9.]/g, '');
    const parts = raw.split('.');
    if (parts.length > 2) raw = parts[0] + '.' + parts.slice(1).join('');
    customSizeInput.value = raw;

    const value = parseFloat(raw);
    if (value > 0) {
        selectedTargetSizeMB = value;
        updateLowSizeWarning();
    }
});

cancelBtn.addEventListener('click', () => {
    cancelled = true;
    // exit() kills the running encode; the engine has to be loaded again after
    try { ffmpeg.exit(); } catch (e) {}
    setStatus('init', 'Reloading engine');
    initFFmpeg();
});

// ---------- Compression ----------

function setBusy(busy) {
    compressBtn.disabled = busy;
    compressBtn.classList.toggle('is-busy', busy);
    resetBtn.disabled = busy;
    cancelBtn.classList.toggle('hidden', !busy);
    compressLabel.textContent = busy ? 'Compressing\u2026' : 'Compress video';
    sizeControls.classList.toggle('opacity-40', busy);
    sizeControls.classList.toggle('pointer-events-none', busy);
}

function setProgress(fraction, text) {
    const pct = Math.min(Math.max(Math.round(fraction * 100), 0), 100);
    progressBar.style.width = pct + '%';
    progressPercent.textContent = pct + '%';
    if (text) progressText.textContent = text;
}

compressBtn.addEventListener('click', async () => {
    clearError();
    if (!ffmpeg.isLoaded()) {
        showError('The compression engine is still loading. Try again in a moment.');
        return;
    }
    if (!selectedFile) return;
    if (customSizeBtn.classList.contains('is-selected') && !(parseFloat(customSizeInput.value) > 0)) {
        showError('Enter a target size in MB first.');
        customSizeInput.focus();
        return;
    }

    const file = selectedFile;
    const targetMB = selectedTargetSizeMB;
    const targetBytes = targetMB * 1024 * 1024;
    const inputName = 'input.' + (fileExtension(file.name) || 'mp4');
    const outputName = 'compressed_output.mp4';

    cancelled = false;
    setBusy(true);
    progressContainer.classList.remove('hidden');
    setProgress(0, 'Reading video\u2026');

    try {
        ffmpeg.FS('writeFile', inputName, await fetchFile(file));
        const probe = await probeInput(inputName);
        if (cancelled) return;

        const duration = videoInfo.duration || probe.duration;
        if (!(duration > 0)) {
            throw new Error('Couldn\u2019t read how long this video is. It may be damaged or in an unusual format.');
        }
        if (!videoInfo.duration) {
            fileDetailsText.textContent = formatMB(file.size) + ' \u00b7 ' + formatDuration(duration);
            updateSizeWarning(file, duration);
        }
        const width = videoInfo.width || probe.width;
        const height = videoInfo.height || probe.height;

        // Only ever lower the frame rate, never raise it
        const chosenFps = fpsSelect.value === 'original' ? 0 : parseInt(fpsSelect.value, 10);
        const applyFps = chosenFps > 0 && (!probe.fps || chosenFps < probe.fps - 0.5);
        const effectiveFps = applyFps ? chosenFps : (probe.fps || 30);
        const gopSize = Math.max(Math.round(effectiveFps * 2), 1);

        const vfParts = [];
        const scale = scaleFilter(resolutionSelect.value, width, height);
        if (scale) vfParts.push(scale);
        if (applyFps) vfParts.push(`fps=${chosenFps}`);

        let { audioK, videoK } = planBitrates(targetMB, duration);
        let data = null;

        // Encode, then check the result. If x264 overshot the target,
        // encode once more at a proportionally lower bitrate.
        for (let attempt = 1; attempt <= 2; attempt++) {
            const passLabel = attempt === 1 ? 'Compressing\u2026' : 'Squeezing to fit\u2026';
            setProgress(0, passLabel);
            ffmpeg.setProgress(({ ratio }) => {
                setProgress(ratio, ratio >= 1 ? 'Wrapping up\u2026' : passLabel);
            });

            const args = ['-i', inputName, '-threads', '2', '-map', '0:v:0', '-map', '0:a:0?'];
            if (removeMetadata) {
                args.push('-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1');
            }
            args.push(
                '-c:v', 'libx264',
                '-b:v', `${videoK}k`,
                '-maxrate', `${videoK}k`,
                '-bufsize', `${videoK * 2}k`,
                '-preset', speedSelect.value,
                '-g', String(gopSize),
                '-profile:v', 'high',
                '-level', '4.0',
                '-pix_fmt', 'yuv420p'
            );
            if (vfParts.length > 0) args.push('-vf', vfParts.join(','));
            args.push('-c:a', 'aac', '-b:a', `${audioK}k`, '-movflags', '+faststart', outputName);

            await ffmpeg.run(...args);
            if (cancelled) return;

            data = ffmpeg.FS('readFile', outputName);
            if (data.length <= targetBytes || attempt === 2) break;

            // Overshot: scale the video bitrate down by how far over we were
            const ratio = targetBytes / data.length;
            videoK = Math.max(Math.floor(videoK * ratio * 0.95), 16);
            removeWorkingFiles(ffmpeg, outputName);
        }

        const blob = new Blob([data.buffer], { type: 'video/mp4' });
        downloadBtn.href = URL.createObjectURL(blob);
        downloadBtn.download = outputFileName(file.name, targetMB);

        // Before / after summary
        const saved = 1 - blob.size / file.size;
        resultBefore.textContent = formatMB(file.size);
        resultAfter.textContent = formatMB(blob.size);
        resultSaved.textContent = saved > 0 ? `\u2212${Math.round(saved * 100)}%` : `+${Math.round(-saved * 100)}%`;
        resultBar.style.width = Math.min(100, Math.max(2, (blob.size / file.size) * 100)) + '%';
        resultCard.classList.remove('hidden');

        compressBtn.classList.add('hidden');
        downloadBtn.classList.remove('hidden');
        progressContainer.classList.add('hidden');
        if (blob.size > targetBytes) {
            showError(`The result is ${formatMB(blob.size)}, a little over the target. Try a lower resolution or frame rate for this clip.`);
        }
    } catch (err) {
        if (cancelled) return;
        console.error(err);
        showError(err && err.message && !/^ffmpeg/i.test(err.message)
            ? err.message
            : 'Something went wrong during compression. Try a different target size, or another browser.');
        progressContainer.classList.add('hidden');
    } finally {
        setBusy(false);
        if (cancelled) {
            progressContainer.classList.add('hidden');
            showError('Compression cancelled.');
        } else {
            // Free the virtual filesystem so memory doesn't build up across runs
            removeWorkingFiles(ffmpeg, inputName, outputName);
        }
    }
});
