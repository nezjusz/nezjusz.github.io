// gifmaker: video clip to GIF. Shared helpers live in media-utils.js.
const { createFFmpeg, fetchFile } = FFmpeg;

const ffmpeg = createFFmpeg({
    corePath: new URL('ffmpeg-core.js', document.location.href).href,
    log: false
});
const logs = captureLogs(ffmpeg);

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
const advancedToggleBtn = $('advancedToggleBtn');
const advancedPanel = $('advancedPanel');
const startInput = $('startTime');
const endInput = $('endTime');
const resolutionSelect = $('resolutionSelect');
const fpsSelect = $('fpsSelect');
const convertBtn = $('convertBtn');
const convertLabel = $('convertLabel');
const cancelBtn = $('cancelBtn');
const downloadBtn = $('downloadBtn');
const resultCard = $('resultCard');
const resultPreview = $('resultPreview');
const resultInfo = $('resultInfo');
const errorBanner = $('errorBanner');
const errorText = $('errorText');
const progressContainer = $('progressContainer');
const progressBar = $('progressBar');
const progressPercent = $('progressPercent');
const progressText = $('progressText');

const MAX_INPUT_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

let selectedFile = null;
// What the browser could tell us; any field may be 0 if unknown
let videoInfo = { duration: 0, width: 0, height: 0 };
let cancelled = false;

function showError(message) {
    errorText.textContent = message;
    errorBanner.classList.remove('hidden');
}

function clearError() {
    errorBanner.classList.add('hidden');
}

advancedToggleBtn.addEventListener('click', () => {
    const isOpen = advancedPanel.classList.toggle('hidden') === false;
    advancedToggleBtn.classList.toggle('is-open', isOpen);
    advancedToggleBtn.setAttribute('aria-expanded', String(isOpen));
});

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

wireDropZone(dropZone, fileInput, (files) => handleFileSelection(files[0]));

function resetResultState() {
    releaseDownload(downloadBtn);
    if (resultPreview.src) resultPreview.removeAttribute('src');
    downloadBtn.classList.add('hidden');
    resultCard.classList.add('hidden');
    convertBtn.classList.remove('hidden');
    progressContainer.classList.add('hidden');
    clearError();
}

function showDetails(file, info) {
    const dims = info.width && info.height ? ` \u00b7 ${info.width}\u00d7${info.height}` : '';
    fileDetailsText.textContent = formatMB(file.size) + ' \u00b7 ' + formatDuration(info.duration) + dims;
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
    fileNameText.textContent = file.name;
    fileDetailsText.textContent = formatMB(file.size) + ' \u00b7 reading\u2026';
    startInput.value = 0;
    endInput.value = '';
    convertBtn.disabled = true;
    uploadView.classList.add('hidden');
    processView.classList.remove('hidden');
    resetResultState();

    readVideoInfo(file).then(info => {
        if (selectedFile !== file) return;
        videoInfo = info;
        if (info.duration > 0) {
            showDetails(file, info);
            endInput.value = info.duration.toFixed(2);
            endInput.max = info.duration.toFixed(2);
        } else {
            // The browser can't read it, but FFmpeg usually can
            fileDetailsText.textContent = formatMB(file.size) + ' \u00b7 length read when converting';
            endInput.placeholder = 'End of clip';
        }
        convertBtn.disabled = false;
    });
}

resetBtn.addEventListener('click', () => {
    resetResultState();
    selectedFile = null;
    fileInput.value = '';
    processView.classList.add('hidden');
    uploadView.classList.remove('hidden');
    dropZone.focus();
});

cancelBtn.addEventListener('click', () => {
    cancelled = true;
    // exit() kills the running job; the engine has to be loaded again after
    try { ffmpeg.exit(); } catch (e) {}
    setEngineStatus(loadingStatus, 'init', 'Reloading engine');
    initFFmpeg();
});

function setBusy(busy) {
    convertBtn.disabled = busy;
    convertBtn.classList.toggle('is-busy', busy);
    resetBtn.disabled = busy;
    cancelBtn.classList.toggle('hidden', !busy);
    convertLabel.textContent = busy ? 'Creating GIF\u2026' : 'Create GIF';
}

function setProgress(fraction, text) {
    const pct = Math.min(Math.max(Math.round(fraction * 100), 0), 100);
    progressBar.style.width = pct + '%';
    progressPercent.textContent = pct + '%';
    if (text) progressText.textContent = text;
}

// Reads a whole-number crop field; returns null for blank, NaN for invalid
function readCropField(id, min) {
    const raw = $(id).value.trim();
    if (raw === '') return null;
    const n = Number(raw);
    return Number.isInteger(n) && n >= min ? n : NaN;
}

convertBtn.addEventListener('click', async () => {
    clearError();
    if (!ffmpeg.isLoaded()) {
        showError('The engine is still loading. Try again in a moment.');
        return;
    }
    if (!selectedFile) return;

    // Crop: width and height go together; offsets default to 0
    const cW = readCropField('cropW', 1);
    const cH = readCropField('cropH', 1);
    const cX = readCropField('cropX', 0) ?? 0;
    const cY = readCropField('cropY', 0) ?? 0;
    if ([cW, cH, cX, cY].some(Number.isNaN)) {
        showError('Crop values must be whole numbers: width and height of 1 or more, offsets of 0 or more.');
        return;
    }
    if ((cW === null) !== (cH === null)) {
        showError('Set both crop width and height, or leave both blank.');
        return;
    }
    if (cW !== null && videoInfo.width && (cX + cW > videoInfo.width || cY + cH > videoInfo.height)) {
        showError(`The crop goes outside the ${videoInfo.width}\u00d7${videoInfo.height} video. Make it smaller or move the offsets.`);
        return;
    }

    const file = selectedFile;
    const inputName = 'input.' + (fileExtension(file.name) || 'mp4');
    const outputName = 'output.gif';

    cancelled = false;
    setBusy(true);
    resetResultState();
    convertBtn.disabled = true;
    progressContainer.classList.remove('hidden');
    setProgress(0, 'Reading video\u2026');

    try {
        ffmpeg.FS('writeFile', inputName, await fetchFile(file));

        // Fill in what the browser couldn't read
        let duration = videoInfo.duration;
        if (!duration) {
            const probe = await probeInput(ffmpeg, logs, inputName);
            if (cancelled) return;
            duration = probe.duration;
            if (!(duration > 0)) {
                throw new Error('Couldn\u2019t read how long this video is. It may be damaged or in an unusual format.');
            }
            videoInfo = { duration, width: probe.width, height: probe.height };
            showDetails(file, videoInfo);
            if (endInput.value === '') endInput.value = duration.toFixed(2);
        }

        const startT = Number(startInput.value || 0);
        const endT = Number(endInput.value || duration);
        if (!Number.isFinite(startT) || !Number.isFinite(endT) || startT < 0 || endT <= startT || endT > duration + 0.01) {
            throw new Error(`Choose a start and end time between 0 and ${duration.toFixed(1)} seconds, with the end after the start.`);
        }

        // Never upscale: cap at the chosen width, keep anything narrower as-is
        const maxWidth = parseInt(resolutionSelect.value, 10);
        const vf = [];
        if (cW !== null) vf.push(`crop=${cW}:${cH}:${cX}:${cY}`);
        vf.push(`fps=${parseInt(fpsSelect.value, 10)}`);
        vf.push(`scale='min(${maxWidth},iw)':-1:flags=lanczos`);

        // A palette built from the clip itself keeps the GIF small and the colours right
        const filterComplex = `${vf.join(',')},split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`;

        ffmpeg.setProgress(({ ratio }) => setProgress(ratio, ratio >= 1 ? 'Wrapping up\u2026' : 'Creating GIF\u2026'));
        setProgress(0, 'Creating GIF\u2026');
        await ffmpeg.run(
            '-ss', String(startT),
            '-to', String(endT),
            '-i', inputName,
            '-filter_complex', filterComplex,
            '-loop', '0',
            outputName
        );
        if (cancelled) return;

        const data = ffmpeg.FS('readFile', outputName);
        // run() doesn't report failures; a finished GIF always ends with 0x3B
        if (data[data.length - 1] !== 0x3B) throw new Error('The GIF came out damaged, so it was discarded. Try a shorter clip or a smaller width.');
        const blob = new Blob([data.buffer], { type: 'image/gif' });
        const url = URL.createObjectURL(blob);

        downloadBtn.href = url;
        downloadBtn.download = outputFileName(file.name, 'clip', 'gif');
        resultPreview.src = url;
        resultInfo.textContent = `${formatMB(blob.size)} \u00b7 ${(endT - startT).toFixed(1)}s`;
        resultCard.classList.remove('hidden');

        convertBtn.classList.add('hidden');
        downloadBtn.classList.remove('hidden');
        progressContainer.classList.add('hidden');
    } catch (err) {
        if (cancelled) return;
        console.error(err);
        showError(err && err.message && !/^ffmpeg/i.test(err.message)
            ? err.message
            : 'Something went wrong while creating the GIF. Try a shorter clip or a smaller width.');
        progressContainer.classList.add('hidden');
    } finally {
        setBusy(false);
        if (cancelled) {
            progressContainer.classList.add('hidden');
            showError('Cancelled.');
        } else {
            removeWorkingFiles(ffmpeg, inputName, outputName);
        }
    }
});
