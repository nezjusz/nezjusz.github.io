// bulkcompress: queue of up to 10 videos. Shared helpers live in media-utils.js.
const { createFFmpeg, fetchFile } = FFmpeg;

const ffmpeg = createFFmpeg({
    corePath: new URL('ffmpeg-core.js', document.location.href).href,
    log: false
});
const logs = captureLogs(ffmpeg);

const MAX_QUEUE_SIZE = 10;
const LARGE_FILE_BYTES = 500 * 1024 * 1024; // 500 MB
const LONG_CLIP_SECONDS = 5 * 60; // 5 minutes
const MAX_INPUT_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

// DOM references
const $ = (id) => document.getElementById(id);
const loadingStatus = $('loadingStatus');
const uploadView = $('uploadView');
const uploadError = $('uploadError');
const processView = $('processView');
const dropZone = $('dropZone');
const fileInput = $('fileInput');
const resetBtn = $('resetBtn');
const addMoreBtn = $('addMoreBtn');
const queueList = $('queueList');
const queueCountEl = $('queueCount');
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
const resultCard = $('resultCard');
const resultBefore = $('resultBefore');
const resultAfter = $('resultAfter');
const resultSaved = $('resultSaved');
const resultBar = $('resultBar');
const progressContainer = $('progressContainer');
const progressBar = $('progressBar');
const progressPercent = $('progressPercent');
const progressText = $('progressText');

let selectedTargetSizeMB = 8;
let removeMetadata = true;
let queue = [];
let nextItemId = 1;
let isProcessingBatch = false;
let cancelled = false;

// ---------- Messages ----------

function showError(message) {
    const target = processView.classList.contains('hidden') ? uploadError : errorText;
    target.textContent = message;
    (target === uploadError ? uploadError : errorBanner).classList.remove('hidden');
}

function clearError() {
    errorBanner.classList.add('hidden');
    uploadError.classList.add('hidden');
}

function updateLowSizeWarning() {
    lowSizeWarning.classList.toggle('hidden', !(queue.length
        ? queue.some(item => isTightBudget(selectedTargetSizeMB, item.info.duration))
        : isTightBudget(selectedTargetSizeMB, 0)));
}

// Shows or hides the large-file / long-clip warning across the whole queue
function updateQueueSizeWarning() {
    const anyLarge = queue.some(item => item.file.size > LARGE_FILE_BYTES);
    const anyLong = queue.some(item => item.info.duration > LONG_CLIP_SECONDS);

    if (!anyLarge && !anyLong) {
        sizeWarning.classList.add('hidden');
        return;
    }
    const plural = queue.length > 1;
    if (anyLarge && anyLong) {
        sizeWarningText.textContent = `${plural ? 'One or more files are' : 'This file is'} over 500 MB and longer than 5 minutes. In-browser compression may be slow or run out of memory on this device.`;
    } else if (anyLarge) {
        sizeWarningText.textContent = `${plural ? 'One or more files are' : 'This file is'} over 500 MB. In-browser compression may be slow or run out of memory on this device.`;
    } else {
        sizeWarningText.textContent = `${plural ? 'One or more clips are' : 'This clip is'} longer than 5 minutes. In-browser compression may take a while.`;
    }
    sizeWarning.classList.remove('hidden');
}

function updateQueueCount() {
    queueCountEl.textContent = String(queue.length);
    addMoreBtn.classList.toggle('hidden', queue.length >= MAX_QUEUE_SIZE);
}

function updateCompressButtonLabel() {
    if (isProcessingBatch) return;
    const eligible = queue.filter(item => item.status === 'pending' || item.status === 'error').length;
    const failed = queue.filter(item => item.status === 'error').length;
    if (eligible === 0 && queue.length > 0 && queue.every(item => item.status === 'done')) {
        compressLabel.textContent = 'All done';
    } else if (failed > 0 && failed === eligible) {
        compressLabel.textContent = `Retry failed (${failed})`;
    } else {
        compressLabel.textContent = eligible > 1 ? `Compress all (${eligible})` : 'Compress video';
    }
}

function refreshCompressButtonState() {
    if (isProcessingBatch) return;
    compressBtn.disabled = queue.length === 0
        || queue.some(item => item.status === 'loading')
        || !queue.some(item => item.status === 'pending' || item.status === 'error');
}

function refreshControls() {
    updateQueueCount();
    updateQueueSizeWarning();
    updateLowSizeWarning();
    updateCompressButtonLabel();
    refreshCompressButtonState();
}

// ---------- Queue rendering ----------

function renderQueueItem(item) {
    const row = document.createElement('div');
    row.className = 'queue-item flex items-center gap-3 p-3 rounded-lg border';
    row.style.cssText = 'background: var(--bg-alt); border-color: var(--line);';
    row.innerHTML = `
        <div class="queue-item-icon p-2.5 rounded-lg flex-shrink-0" style="background: var(--amber-dim); color: var(--amber);">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="w-5 h-5">
                <path stroke-linecap="round" stroke-linejoin="round" d="m15.75 10.5 4.72-4.72a.75.75 0 0 1 1.28.53v11.38a.75.75 0 0 1-1.28.53l-4.72-4.72M4.5 18.75h9a2.25 2.25 0 0 0 2.25-2.25v-9a2.25 2.25 0 0 0-2.25-2.25h-9A2.25 2.25 0 0 0 2.25 7.5v9a2.25 2.25 0 0 0 2.25 2.25Z" />
            </svg>
        </div>
        <div class="overflow-hidden flex-grow">
            <p class="queue-item-name text-sm font-medium truncate"></p>
            <p class="queue-item-status text-xs mono" style="color:var(--text-dim)">Loading\u2026</p>
        </div>
        <a class="queue-item-download hidden flex-shrink-0" download>Download</a>`;
    row.querySelector('.queue-item-name').textContent = item.file.name;
    queueList.appendChild(row);

    item.rowEl = row;
    item.statusEl = row.querySelector('.queue-item-status');
    item.iconEl = row.querySelector('.queue-item-icon');
    item.downloadEl = row.querySelector('.queue-item-download');
}

function updateItemStatusText(item, phaseText) {
    if (!item.statusEl) return;
    switch (item.status) {
        case 'loading':
            item.statusEl.textContent = 'Loading\u2026';
            break;
        case 'pending':
            item.statusEl.textContent = item.info.duration > 0
                ? `${formatMB(item.file.size)} \u00b7 ${formatDuration(item.info.duration)}`
                : `${formatMB(item.file.size)} \u00b7 length read during compression`;
            break;
        case 'processing': {
            const percentLabel = typeof item.percent === 'number' ? ` \u00b7 ${item.percent}%` : '';
            item.statusEl.textContent = `${phaseText || 'Compressing\u2026'}${percentLabel}`;
            break;
        }
        case 'done':
            item.statusEl.textContent = `Done \u00b7 ${formatMB(item.file.size)} \u2192 ${formatMB(item.outputSize)}`;
            item.rowEl.classList.remove('is-error');
            item.rowEl.classList.add('is-done');
            item.iconEl.style.background = 'var(--cyan-dim)';
            item.iconEl.style.color = 'var(--cyan)';
            item.downloadEl.href = item.downloadUrl;
            item.downloadEl.download = item.downloadName;
            item.downloadEl.classList.remove('hidden');
            item.downloadEl.classList.add('inline-flex', 'items-center', 'justify-center');
            break;
        case 'error':
            item.statusEl.textContent = item.errorMessage || 'Failed \u2014 try again';
            item.rowEl.classList.add('is-error');
            item.iconEl.style.background = 'rgba(255,107,107,0.12)';
            item.iconEl.style.color = 'var(--danger)';
            break;
    }
}

// ---------- File selection ----------

function addFilesToQueue(fileList) {
    clearError();
    const all = Array.from(fileList);
    const notVideo = all.filter(f => !looksLikeVideo(f)).length;
    const oversized = all.filter(f => looksLikeVideo(f) && f.size > MAX_INPUT_FILE_BYTES).length;
    const incoming = all.filter(f => looksLikeVideo(f) && f.size <= MAX_INPUT_FILE_BYTES);

    const notes = [];
    if (notVideo) notes.push(`${notVideo} ${notVideo === 1 ? 'file isn\u2019t a video' : 'files aren\u2019t videos'}`);
    if (oversized) notes.push(`${oversized} ${oversized === 1 ? 'video is' : 'videos are'} over the 2 GiB limit`);

    const availableSlots = MAX_QUEUE_SIZE - queue.length;
    const filesToAdd = incoming.slice(0, Math.max(availableSlots, 0));
    if (incoming.length > filesToAdd.length) {
        notes.push(`${incoming.length - filesToAdd.length} skipped \u2014 the queue holds ${MAX_QUEUE_SIZE} videos`);
    }

    if (filesToAdd.length === 0) {
        showError(notes.length ? `Nothing added: ${notes.join(', ')}.` : 'Please choose video files.');
        fileInput.value = '';
        return;
    }

    filesToAdd.forEach(file => {
        const item = {
            id: `f${nextItemId++}`,
            file,
            info: { duration: 0, width: 0, height: 0 },
            status: 'loading',
            percent: null,
        };
        queue.push(item);
        renderQueueItem(item);

        // Files the browser can't read stay in the queue: FFmpeg reads them itself
        readVideoInfo(file).then(info => {
            if (!queue.includes(item)) return;
            item.info = info;
            item.status = 'pending';
            updateItemStatusText(item);
            refreshControls();
        });
    });

    uploadView.classList.add('hidden');
    processView.classList.remove('hidden');
    progressContainer.classList.add('hidden');
    resultCard.classList.add('hidden');
    sizeControls.classList.remove('opacity-40', 'pointer-events-none');
    if (notes.length) showError(`Some files weren\u2019t added: ${notes.join(', ')}.`);
    fileInput.value = '';
    refreshControls();
}

resetBtn.addEventListener('click', () => {
    if (isProcessingBatch) return;
    queue.forEach(item => {
        if (item.downloadUrl) URL.revokeObjectURL(item.downloadUrl);
    });
    queue = [];
    nextItemId = 1;
    queueList.innerHTML = '';
    fileInput.value = '';
    sizeWarning.classList.add('hidden');
    progressContainer.classList.add('hidden');
    resultCard.classList.add('hidden');
    clearError();
    refreshControls();
    processView.classList.add('hidden');
    uploadView.classList.remove('hidden');
    dropZone.focus();
});

addMoreBtn.addEventListener('click', () => {
    if (!isProcessingBatch) fileInput.click();
});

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

wireDropZone(dropZone, fileInput, addFilesToQueue);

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
    isProcessingBatch = busy;
    compressBtn.disabled = busy;
    compressBtn.classList.toggle('is-busy', busy);
    resetBtn.disabled = busy;
    addMoreBtn.disabled = busy;
    cancelBtn.classList.toggle('hidden', !busy);
    if (busy) compressLabel.textContent = 'Compressing\u2026';
    sizeControls.classList.toggle('opacity-40', busy);
    sizeControls.classList.toggle('pointer-events-none', busy);
}

function setOverallProgress(pct, text) {
    progressBar.style.width = pct + '%';
    progressPercent.textContent = pct + '%';
    if (text) progressText.textContent = text;
}

async function compressQueueItem(item, fileIndex, totalCount) {
    item.status = 'processing';
    item.percent = 0;
    updateItemStatusText(item);

    const inputName = `input_${item.id}.${fileExtension(item.file.name) || 'mp4'}`;
    const outputName = `output_${item.id}.mp4`;
    const targetMB = selectedTargetSizeMB;

    const onProgress = (ratio, label) => {
        const pct = Math.min(Math.max(Math.round(ratio * 100), 0), 100);
        item.percent = pct;
        const prefix = totalCount > 1 ? `File ${fileIndex} of ${totalCount} \u2014 ` : '';
        setOverallProgress(pct, prefix + label);
        updateItemStatusText(item, label);
    };

    try {
        onProgress(0, 'Reading video\u2026');
        ffmpeg.FS('writeFile', inputName, await fetchFile(item.file));
        const result = await encodeToTarget(ffmpeg, logs, {
            inputName,
            outputName,
            targetMB,
            known: item.info,
            fpsChoice: fpsSelect.value,
            resolutionChoice: resolutionSelect.value,
            preset: speedSelect.value,
            removeMetadata,
            onProgress,
            isCancelled: () => cancelled,
        });
        if (!result) return;

        const blob = new Blob([result.data.buffer], { type: 'video/mp4' });
        item.info.duration = item.info.duration || result.duration;
        item.downloadUrl = URL.createObjectURL(blob);
        item.downloadName = outputFileName(item.file.name, sizeSuffix(targetMB), 'mp4');
        item.outputSize = blob.size;
        item.status = 'done';
    } catch (err) {
        if (cancelled) return;
        console.error(err);
        item.status = 'error';
        item.errorMessage = err && err.message && !/^ffmpeg/i.test(err.message) ? err.message : null;
    } finally {
        if (!cancelled) removeWorkingFiles(ffmpeg, inputName, outputName);
        updateItemStatusText(item);
    }
}

compressBtn.addEventListener('click', async () => {
    clearError();
    if (!ffmpeg.isLoaded()) {
        showError('The compression engine is still loading. Try again in a moment.');
        return;
    }
    if (queue.length === 0 || queue.some(item => item.status === 'loading')) return;
    if (customSizeBtn.classList.contains('is-selected') && !(parseFloat(customSizeInput.value) > 0)) {
        showError('Enter a target size in MB first.');
        customSizeInput.focus();
        return;
    }

    cancelled = false;
    setBusy(true);
    progressContainer.classList.remove('hidden');
    resultCard.classList.add('hidden');
    setOverallProgress(0);

    const pending = queue.filter(item => item.status === 'pending' || item.status === 'error');
    let fileIndex = 0;
    try {
        for (const item of pending) {
            if (cancelled) break;
            fileIndex++;
            await compressQueueItem(item, fileIndex, pending.length);
        }
    } finally {
        // Anything interrupted goes back to waiting so it can be run again
        queue.forEach(item => {
            if (item.status === 'processing') {
                item.status = 'pending';
                item.percent = null;
                updateItemStatusText(item);
            }
        });
        setBusy(false);
        refreshControls();
    }

    const done = queue.filter(item => item.status === 'done');
    const failCount = queue.filter(item => item.status === 'error').length;
    progressContainer.classList.add('hidden');

    if (cancelled) {
        showError(`Cancelled. ${done.length} ${done.length === 1 ? 'video is' : 'videos are'} ready; the rest are still in the queue.`);
    } else if (failCount) {
        showError(`${failCount} ${failCount === 1 ? 'video' : 'videos'} failed. Try a different target size, or press Retry.`);
    }

    if (done.length > 0) {
        const before = done.reduce((sum, item) => sum + item.file.size, 0);
        const after = done.reduce((sum, item) => sum + item.outputSize, 0);
        const saved = 1 - after / before;
        resultBefore.textContent = formatMB(before);
        resultAfter.textContent = formatMB(after);
        resultSaved.textContent = saved > 0 ? `\u2212${Math.round(saved * 100)}%` : `+${Math.round(-saved * 100)}%`;
        resultBar.style.width = Math.min(100, Math.max(2, (after / before) * 100)) + '%';
        resultCard.classList.remove('hidden');
    }
});
