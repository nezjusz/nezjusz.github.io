// vidcompress: single-file compressor. Shared helpers live in media-utils.js.
const { createFFmpeg, fetchFile } = FFmpeg;

const ffmpeg = createFFmpeg({
    corePath: new URL('ffmpeg-core.js', document.location.href).href,
    log: false
});
const logs = captureLogs(ffmpeg);

// DOM references
const $ = (id) => document.getElementById(id);
const loadingStatus = $('loadingStatus');
const uploadView = $('uploadView');
const uploadError = $('uploadError');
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

let selectedFile = null;
let selectedTargetSizeMB = 8;
let removeMetadata = true;
// What the browser could tell us about the clip; any field may be 0 if unknown
let videoInfo = { duration: 0, width: 0, height: 0 };
let cancelled = false;

function showError(message) {
    errorText.textContent = message;
    errorBanner.classList.remove('hidden');
}

function clearError() {
    errorBanner.classList.add('hidden');
}

function updateLowSizeWarning() {
    lowSizeWarning.classList.toggle('hidden', !isTightBudget(selectedTargetSizeMB, videoInfo.duration));
}

// durationSec is optional: called once with just the file size, then again
// once the clip's duration is known.
function updateSizeWarning(file, durationSec) {
    updateLowSizeWarning();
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

// ---------- Engine ----------

async function initFFmpeg() {
    try {
        await ffmpeg.load();
        setEngineStatus(loadingStatus, 'ready', 'Engine ready');
    } catch (error) {
        console.error(error);
        setEngineStatus(loadingStatus, 'error', 'Engine failed to load');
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

wireDropZone(dropZone, fileInput, (files) => handleFileSelection(files[0]));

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
    uploadError.classList.add('hidden');
    if (!looksLikeVideo(file)) {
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
    setEngineStatus(loadingStatus, 'init', 'Reloading engine');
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
    const inputName = 'input.' + (fileExtension(file.name) || 'mp4');
    const outputName = 'compressed_output.mp4';

    cancelled = false;
    setBusy(true);
    progressContainer.classList.remove('hidden');
    setProgress(0, 'Reading video\u2026');

    try {
        ffmpeg.FS('writeFile', inputName, await fetchFile(file));
        const result = await encodeToTarget(ffmpeg, logs, {
            inputName,
            outputName,
            targetMB,
            known: videoInfo,
            fpsChoice: fpsSelect.value,
            resolutionChoice: resolutionSelect.value,
            preset: speedSelect.value,
            removeMetadata,
            onProgress: setProgress,
            isCancelled: () => cancelled,
        });
        if (!result) return;

        if (!videoInfo.duration) {
            fileDetailsText.textContent = formatMB(file.size) + ' \u00b7 ' + formatDuration(result.duration);
            updateSizeWarning(file, result.duration);
        }

        const blob = new Blob([result.data.buffer], { type: 'video/mp4' });
        downloadBtn.href = URL.createObjectURL(blob);
        downloadBtn.download = outputFileName(file.name, sizeSuffix(targetMB), 'mp4');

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
        if (blob.size > targetMB * 1024 * 1024) {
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
