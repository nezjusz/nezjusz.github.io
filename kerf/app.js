(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const clamp = (v, min, max) => Math.min(Math.max(v, min), max);
  const MIN_LENGTH = 0.1;
  const LAYERS = 3;
  const MAX_FILE_BYTES = 2 * 1024 ** 3;
  const FONT = 'Onest, sans-serif';
  const KEY_PROPS = ['x', 'y', 'scale', 'rotate', 'opacity'];
  const TYPE_NAMES = { text: 'Text', image: 'Picture', video: 'Video on top', audio: 'Sound' };

  // ---------- project ----------
  // source:  an imported file. { file, url, name, duration, width, height, el, thumbs, wave }
  // clip:    { id, src, inPoint, outPoint, muted, fadeIn, fadeOut }, played one after another
  // overlay: { id, type, track, start, duration, x, y, scale, rotate, opacity, keys, ... }
  //          fadeIn, fadeOut in seconds, like clips
  //          keys: [{ t, x, y, scale, rotate, opacity }], t counted from the overlay's start
  let clips = [];
  let overlays = [];
  let selected = null; // id of a clip or overlay
  let time = 0;
  let playing = false;
  let muted = false;
  let pxPerSec = 60;
  let nextId = 1;

  const newId = () => 'i' + nextId++;
  // How visible (or loud) something is while it fades: 0 to 1
  const fadeLevel = (item, local, length) =>
    (item.fadeIn ? clamp(local / item.fadeIn, 0, 1) : 1) * (item.fadeOut ? clamp((length - local) / item.fadeOut, 0, 1) : 1);
  const clipLength = c => c.outPoint - c.inPoint;
  const clipsLength = () => clips.reduce((sum, c) => sum + clipLength(c), 0);
  const totalLength = () => overlays.reduce((end, o) => Math.max(end, o.start + o.duration), clipsLength());
  const selectedClip = () => clips.find(c => c.id === selected);
  const selectedOverlay = () => overlays.find(o => o.id === selected);

  function clipAt(t) {
    let start = 0;
    for (const clip of clips) {
      const end = start + clipLength(clip);
      if (t < end - 1e-6) return { clip, start, end };
      start = end;
    }
    return null;
  }

  function formatTime(s) {
    const tenths = Math.round(Math.max(s, 0) * 10);
    return Math.floor(tenths / 600) + ':' + String(Math.floor(tenths / 10) % 60).padStart(2, '0') + '.' + tenths % 10;
  }

  let toastTimer;
  function toast(message) {
    $('toast').textContent = message;
    $('toast').classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $('toast').classList.remove('show'), 5000);
  }

  // ---------- undo ----------
  let history = [];
  let historyPos = -1;
  const snapshot = () => ({
    clips: clips.map(c => ({ ...c })),
    overlays: overlays.map(o => ({ ...o, keys: o.keys.map(k => ({ ...k })) })),
  });

  // Call after every finished edit
  function commit() {
    // Trimming can leave a fade longer than what it belongs to
    for (const item of [...clips, ...overlays]) {
      const length = item.duration ?? clipLength(item);
      item.fadeIn = Math.min(item.fadeIn, length);
      item.fadeOut = Math.min(item.fadeOut, length);
    }
    history = history.slice(Math.max(0, historyPos - 99), historyPos + 1);
    history.push(snapshot());
    historyPos = history.length - 1;
    $('result').hidden = true;
    refresh();
    scheduleSave();
  }

  function travel(step) {
    if (!history[historyPos + step]) return;
    historyPos += step;
    const saved = history[historyPos];
    clips = saved.clips.map(c => ({ ...c }));
    overlays = saved.overlays.map(o => ({ ...o, keys: o.keys.map(k => ({ ...k })) }));
    if (!selectedClip() && !selectedOverlay()) selected = null;
    $('result').hidden = true;
    refresh();
    scheduleSave();
  }

  // ---------- files ----------
  function loadElement(el, url, event) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 20000);
      el.addEventListener(event, () => { clearTimeout(timer); resolve(); }, { once: true });
      el.addEventListener('error', () => { clearTimeout(timer); reject(new Error('unreadable')); }, { once: true });
      el.src = url;
    });
  }

  function seekElement(el, t) {
    if (Math.abs(el.currentTime - t) < 0.001 && el.readyState >= 2 && !el.seeking) return Promise.resolve();
    return new Promise(resolve => {
      const timer = setTimeout(done, 5000);
      function done() { clearTimeout(timer); el.removeEventListener('seeked', done); resolve(); }
      el.addEventListener('seeked', done);
      el.currentTime = t;
    });
  }

  // kind: 'video', 'audio' or 'image'
  async function openSource(file, kind, id = crypto.randomUUID()) {
    if (file.size > MAX_FILE_BYTES) throw new Error(`${file.name} is larger than 2 GB.`);
    const url = URL.createObjectURL(file);
    const el = kind === 'image' ? new Image() : document.createElement(kind);
    const source = { id, file, url, kind, el, name: file.name, duration: 0, width: 0, height: 0, thumbs: [], wave: null };
    try {
      if (kind === 'image') {
        await loadElement(el, url, 'load');
        source.width = el.naturalWidth;
        source.height = el.naturalHeight;
      } else {
        el.preload = 'auto';
        el.playsInline = true;
        await loadElement(el, url, 'loadedmetadata');
        if (!Number.isFinite(el.duration)) {
          // Recordings made in a browser often don't store their length
          await new Promise(resolve => {
            const timer = setTimeout(resolve, 8000);
            el.ondurationchange = () => { if (Number.isFinite(el.duration)) { clearTimeout(timer); resolve(); } };
            el.currentTime = 1e7;
          });
          el.ondurationchange = null;
          el.currentTime = 0;
        }
        source.duration = el.duration;
        source.width = el.videoWidth || 0;
        source.height = el.videoHeight || 0;
        if (!(source.duration > 0 && Number.isFinite(source.duration))) throw new Error('no length');
        if (kind === 'video' && !source.width) throw new Error('no picture');
      }
    } catch {
      URL.revokeObjectURL(url);
      throw new Error(`This browser can't open ${file.name}. It may be damaged or in an unusual format.`);
    }
    // A paused video shows its new frame a moment after a jump
    if (kind === 'video') el.addEventListener('seeked', () => { if (!playing && !exporting) drawPreview(); });
    return source;
  }

  let previewWork = Promise.resolve(); // one file at a time, to stay light
  function makePreviews(source) {
    previewWork = previewWork.then(() => makeThumbs(source)).catch(() => {})
      .then(() => makeWave(source)).catch(() => { source.wave = []; }).then(renderTimeline);
  }

  async function makeThumbs(source) {
    const video = document.createElement('video');
    video.muted = true;
    video.preload = 'auto';
    await loadElement(video, source.url, 'loadeddata');
    const canvas = document.createElement('canvas');
    canvas.height = 90;
    canvas.width = Math.round(clamp(90 * source.width / source.height, 40, 200));
    const count = clamp(Math.ceil(source.duration / 2), 4, 24);
    for (let i = 0; i < count; i++) {
      await seekElement(video, (i + 0.5) / count * source.duration);
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      source.thumbs.push(canvas.toDataURL('image/jpeg', 0.6));
      if (i % 4 === 3) renderTimeline();
    }
    video.removeAttribute('src');
    video.load();
  }

  async function makeWave(source) {
    source.wave = [];
    if (source.file.size > 300 * 1024 ** 2 || source.duration > 1800) return;
    // A low sample rate is plenty for drawing, and keeps memory use down
    const audio = await new OfflineAudioContext(1, 1, 8000).decodeAudioData(await source.file.arrayBuffer());
    const data = audio.getChannelData(0);
    const step = Math.max(1, Math.floor(8000 / 20)); // 20 points a second
    const peaks = [];
    let top = 0.01;
    for (let i = 0; i < data.length; i += step) {
      let peak = 0;
      for (let j = i; j < i + step && j < data.length; j++) peak = Math.max(peak, Math.abs(data[j]));
      peaks.push(peak);
      top = Math.max(top, peak);
    }
    source.wave = peaks.map(p => p / top);
  }

  async function addClips(files) {
    const problems = [];
    let added = 0;
    for (const file of files) {
      if (!looksLikeVideo(file)) { problems.push(`${file.name} isn't a video.`); continue; }
      try {
        const src = await openSource(file, 'video');
        $('videos').append(src.el);
        const clip = { id: newId(), src, inPoint: 0, outPoint: src.duration, muted: false, fadeIn: 0, fadeOut: 0 };
        clips.push(clip);
        if (!added++) selected = clip.id;
        makePreviews(src);
      } catch (e) {
        problems.push(e.message);
      }
    }
    if (problems.length) toast(problems.map(i18n.t).join(' '));
    if (!added) return;
    const first = $('editor').hidden;
    if (first) {
      project = { id: crypto.randomUUID(), name: clips[0].src.name.replace(/\.[^.]+$/, '') };
      showEditor();
    }
    commit();
  }

  function freeLayer(start, duration) {
    for (let t = LAYERS - 1; t >= 0; t--) {
      if (!overlays.some(o => o.track === t && start < o.start + o.duration && o.start < start + duration)) return t;
    }
    return 0;
  }

  function addOverlay(type, props) {
    const start = Math.min(time, Math.max(0, clipsLength() - 0.5));
    const duration = props.duration || Math.max(0.5, Math.min(4, clipsLength() - start));
    const overlay = {
      id: newId(), type, track: freeLayer(start, duration), start, duration,
      x: 0.5, y: 0.5, scale: 1, rotate: 0, opacity: 1, fadeIn: 0, fadeOut: 0, keys: [], ...props,
    };
    overlays.push(overlay);
    selected = overlay.id;
    time = Math.max(time, start);
    commit();
    return overlay;
  }

  async function addMedia(type, file) {
    if (!file) return;
    try {
      const src = await openSource(file, type);
      const props = { src, name: file.name };
      if (type !== 'image') {
        const start = Math.min(time, Math.max(0, clipsLength() - 0.5));
        Object.assign(props, { inPoint: 0, volume: 1, duration: Math.min(src.duration, Math.max(0.5, clipsLength() - start)) });
      }
      addOverlay(type, props);
    } catch (e) {
      toast(e.message);
    }
  }

  // ---------- drawing overlays (used by both the preview and the export) ----------
  function outputSize(limit = 0) {
    let best = { width: 1280, height: 720 };
    let area = 0;
    for (const { src } of clips) {
      if (src.width * src.height > area) { best = src; area = src.width * src.height; }
    }
    const longest = Math.max(best.width, best.height);
    let k = Math.min(1, 3840 / longest);
    if (limit) k = Math.min(k, limit / Math.min(best.width, best.height));
    const even = v => Math.max(2, Math.round(v * k / 2) * 2);
    return { W: even(best.width), H: even(best.height) };
  }

  // Position, size and opacity at a moment of the timeline
  function stateAt(o, t) {
    const local = t - o.start;
    const keys = o.keys;
    if (!keys.length) return o;
    if (local <= keys[0].t) return keys[0];
    const next = keys.findIndex(k => k.t > local);
    if (next < 0) return keys[keys.length - 1];
    const a = keys[next - 1];
    const b = keys[next];
    const p = (local - a.t) / (b.t - a.t);
    return Object.fromEntries(KEY_PROPS.map(prop => [prop, a[prop] + (b[prop] - a[prop]) * p]));
  }

  const isVisible = (o, t) => o.type !== 'audio' && t >= o.start - 1e-6 && t < o.start + o.duration - 1e-6;
  const measure = document.createElement('canvas').getContext('2d');

  // Unrotated size on a W x H picture; for text also its lines
  function layout(o, state, W, H) {
    if (o.type !== 'text') {
      const fit = Math.min(0.6 * W / o.src.width, 0.6 * H / o.src.height) * state.scale;
      return { w: o.src.width * fit, h: o.src.height * fit };
    }
    // Text size is relative to the picture, so it looks the same at any size
    const size = o.fontSize * state.scale * Math.min(W, H) / 1000;
    measure.font = `600 ${size}px ${FONT}`;
    const lines = [];
    for (const paragraph of o.text.split('\n')) {
      let line = '';
      for (const word of paragraph.split(' ')) {
        const longer = line ? line + ' ' + word : word;
        if (line && measure.measureText(longer).width > W * 0.9) { lines.push(line); line = word; } else line = longer;
      }
      lines.push(line);
    }
    const pad = o.background === 'none' ? size * 0.1 : size * 0.4;
    const width = Math.max(...lines.map(l => measure.measureText(l).width), size * 0.3);
    return { w: width + pad * 2, h: lines.length * size * 1.25 + pad, lines, size };
  }

  function drawOverlay(ctx, o, t, W, H, withFade = true) {
    const state = stateAt(o, t);
    const { w, h, lines, size } = layout(o, state, W, H);
    ctx.save();
    ctx.globalAlpha = clamp(state.opacity, 0, 1) * (withFade ? fadeLevel(o, t - o.start, o.duration) : 1);
    ctx.translate(state.x * W, state.y * H);
    ctx.rotate(state.rotate * Math.PI / 180);
    if (o.type === 'text') {
      if (o.background !== 'none') {
        ctx.fillStyle = o.backgroundColor;
        ctx.beginPath();
        ctx.roundRect(-w / 2, -h / 2, w, h, o.background === 'rounded' ? Math.min(h / 2, size * 0.7) : 0);
        ctx.fill();
      }
      ctx.font = `600 ${size}px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = o.color;
      lines.forEach((line, i) => ctx.fillText(line, 0, (i - (lines.length - 1) / 2) * size * 1.25));
    } else if (o.type === 'image' || o.src.el.readyState >= 2) {
      ctx.drawImage(o.src.el, -w / 2, -h / 2, w, h);
    }
    ctx.restore();
  }

  // Layer 0 is the top one, so it's drawn last
  const inDrawOrder = () => [...overlays].sort((a, b) => b.track - a.track);

  // ---------- preview ----------
  let stageW = 0;
  let stageH = 0;
  function sizeStage() {
    if ($('editor').hidden) return;
    const { W, H } = outputSize();
    const k = Math.min($('frame').clientWidth / W, $('frame').clientHeight / H);
    stageW = Math.floor(W * k);
    stageH = Math.floor(H * k);
    $('stage').style.width = stageW + 'px';
    $('stage').style.height = stageH + 'px';
    const canvas = $('canvas');
    const ratio = Math.min(devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(stageW * ratio) || canvas.height !== Math.round(stageH * ratio)) {
      canvas.width = Math.round(stageW * ratio);
      canvas.height = Math.round(stageH * ratio);
    }
  }

  function drawPreview() {
    const canvas = $('canvas');
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const o of inDrawOrder()) if (isVisible(o, time)) drawOverlay(ctx, o, time, canvas.width, canvas.height);

    const o = selectedOverlay();
    const box = $('box');
    box.hidden = !o || playing || !isVisible(o, time);
    if (box.hidden) return;
    const state = stateAt(o, time);
    const { w, h } = layout(o, state, stageW, stageH);
    Object.assign(box.style, {
      width: w + 'px', height: h + 'px',
      left: state.x * stageW - w / 2 + 'px', top: state.y * stageH - h / 2 + 'px',
      transform: `rotate(${state.rotate}deg)`,
    });
  }

  let shownVideo = null;
  let shownClip = null;
  function syncMedia() {
    const hit = clipAt(time);
    const video = hit ? hit.clip.src.el : null;
    if (video !== shownVideo) {
      if (shownVideo) { shownVideo.pause(); shownVideo.classList.remove('shown'); }
      if (video) video.classList.add('shown');
      shownVideo = video;
      shownClip = null;
    }
    if (hit) {
      const want = hit.clip.inPoint + (time - hit.start);
      const level = fadeLevel(hit.clip, time - hit.start, clipLength(hit.clip));
      video.style.opacity = level;
      video.volume = level;
      video.muted = muted || hit.clip.muted || $('muteAll').checked;
      // While playing, the video itself is the clock, so only jump on a new clip
      if (playing ? shownClip !== hit.clip.id && Math.abs(video.currentTime - want) > 0.1 : Math.abs(video.currentTime - want) > 0.001) {
        video.currentTime = want;
      }
      shownClip = hit.clip.id;
      if (playing && video.paused) video.play().catch(() => { if (playing) stop(); });
      if (!playing) video.pause();
    }
    for (const o of overlays) {
      if (o.type !== 'video' && o.type !== 'audio') continue;
      const el = o.src.el;
      const active = time >= o.start && time < o.start + o.duration;
      if (!active) { el.pause(); continue; }
      const want = o.inPoint + time - o.start;
      if (Math.abs(el.currentTime - want) > (playing ? 0.25 : 0.001)) el.currentTime = want;
      el.muted = muted || $('muteAll').checked || o.volume === 0;
      el.volume = o.volume * fadeLevel(o, time - o.start, o.duration);
      if (playing && el.paused) el.play().catch(() => {});
      if (!playing) el.pause();
    }
  }

  function showTime() {
    const total = totalLength();
    $('timeNow').textContent = formatTime(time);
    $('timeTotal').textContent = formatTime(total);
    $('seek').max = total || 1;
    $('seek').value = time;
    $('playhead').style.left = time * pxPerSec + 'px';
    drawPreview();
  }

  function seekTo(t) {
    time = clamp(t, 0, totalLength());
    syncMedia();
    showTime();
  }

  let lastTick = 0;
  function tick(now) {
    if (!playing) return;
    const passed = Math.min((now - lastTick) / 1000, 0.25);
    lastTick = now;
    const hit = clipAt(time);
    if (hit) {
      const video = hit.clip.src.el;
      if (shownClip === hit.clip.id && !video.seeking && video.readyState >= 2) {
        const at = hit.start + video.currentTime - hit.clip.inPoint;
        const finished = video.ended || video.currentTime >= hit.clip.outPoint - 0.015;
        time = finished ? hit.end : clamp(at, time, hit.end);
      }
    } else {
      time += passed;
    }
    if (time >= totalLength() - 0.001) { time = totalLength(); stop(); return; }
    syncMedia();
    showTime();
    const x = time * pxPerSec;
    const view = $('scroll');
    if (x < view.scrollLeft || x > view.scrollLeft + view.clientWidth - 30) view.scrollLeft = x - 60;
    requestAnimationFrame(tick);
  }

  function setPlaying(value) {
    playing = value;
    $('playIcon').setAttribute('d', value ? 'M6 5h4v14H6zM14 5h4v14h-4z' : 'M8 5v14l11-7z');
    $('playBtn').setAttribute('aria-label', value ? 'Pause' : 'Play');
  }
  function stop() {
    if (!playing) return;
    setPlaying(false);
    syncMedia();
    showTime();
  }
  function play() {
    if (exporting || !totalLength()) return;
    if (time >= totalLength() - 0.05) time = 0;
    setPlaying(true);
    shownClip = null;
    syncMedia();
    lastTick = performance.now();
    requestAnimationFrame(tick);
  }

  // ---------- timeline ----------
  function fitZoom() {
    const width = Math.max(200, ($('scroll').clientWidth || 800) - 40);
    setZoom(width / Math.max(totalLength(), 1));
  }
  // The slider is exponential: 2 to 400 pixels a second
  function setZoom(value) {
    pxPerSec = clamp(value, 2, 400);
    $('zoom').value = Math.log(pxPerSec / 2) / Math.log(200) * 100;
  }

  function addNode(parent, tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    parent.append(node);
    return node;
  }

  function wavePath(clip) {
    const { wave, duration } = clip.src;
    const from = Math.floor(clip.inPoint / duration * wave.length);
    const to = Math.max(from + 1, Math.ceil(clip.outPoint / duration * wave.length));
    const step = Math.max(1, Math.ceil((to - from) / 600));
    let path = '';
    for (let i = from; i < to; i += step) {
      const height = Math.max(0.03, ...wave.slice(i, i + step));
      path += `M${i - from} ${1 - height}h${step * 0.7}V${1 + height}h-${step * 0.7}z`;
    }
    return { path, width: to - from };
  }

  function makeBlock(lane, item, start, length, name) {
    const block = addNode(lane, 'div', 'block' + (item.id === selected ? ' selected' : ''));
    block.dataset.id = item.id;
    block.style.left = start * pxPerSec + 'px';
    block.style.width = Math.max(length * pxPerSec - 1, 6) + 'px';
    block.title = name;
    return block;
  }
  function addFades(block, item) {
    for (const [side, length] of [['l', item.fadeIn], ['r', item.fadeOut]]) {
      if (length) addNode(block, 'i', 'fade ' + side).style.width = length * pxPerSec + 'px';
    }
  }
  function addGrips(block) {
    addNode(block, 'i', 'grip l').dataset.edge = 'start';
    addNode(block, 'i', 'grip r').dataset.edge = 'end';
  }

  function renderTimeline() {
    const total = totalLength();
    $('lanes').style.width = total * pxPerSec + 120 + 'px';

    const ruler = $('ruler');
    ruler.textContent = '';
    const step = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600].find(s => s * pxPerSec >= 64) || 1200;
    const visible = Math.max(total + 120 / pxPerSec, $('scroll').clientWidth / pxPerSec);
    for (let t = 0; t < visible; t += step) {
      const label = step < 1 ? formatTime(t) : formatDuration(t);
      addNode(ruler, 'span', '', label).style.left = t * pxPerSec + 'px';
    }

    const lane = $('clipLane');
    lane.textContent = '';
    let start = 0;
    for (const clip of clips) {
      const length = clipLength(clip);
      const block = makeBlock(lane, clip, start, length, clip.src.name);
      if (clip.muted) block.classList.add('muted');
      if (clip.src.wave && !clip.src.wave.length) block.classList.add('silent');
      const thumbs = addNode(block, 'div', 'thumbs');
      const { thumbs: images, duration, wave } = clip.src;
      const tiles = Math.min(Math.ceil(length * pxPerSec / 92), 200);
      for (let i = 0; i < tiles && images.length; i++) {
        const at = clip.inPoint + (i + 0.5) * 92 / pxPerSec;
        const index = clamp(Math.floor(at / duration * images.length), 0, images.length - 1);
        addNode(thumbs, 'i').style.backgroundImage = `url(${images[index]})`;
      }
      if (wave && wave.length) {
        const { path, width } = wavePath(clip);
        block.insertAdjacentHTML('beforeend', `<svg class="wave" viewBox="0 0 ${width} 2" preserveAspectRatio="none" aria-hidden="true"><path d="${path}"/></svg>`);
      }
      addFades(block, clip);
      addNode(block, 'span', 'name', clip.src.name);
      addGrips(block);
      start += length;
    }

    for (const layer of document.querySelectorAll('.layer')) {
      layer.textContent = '';
      for (const o of overlays) {
        if (o.track !== +layer.dataset.track) continue;
        const name = o.type === 'text' ? o.text : o.name;
        const block = makeBlock(layer, o, o.start, o.duration, name);
        block.classList.add('t-' + o.type);
        addFades(block, o);
        addNode(block, 'span', 'name', name);
        for (const key of o.keys) addNode(block, 'i', 'key').style.left = key.t * pxPerSec + 'px';
        addGrips(block);
      }
    }
    $('playhead').style.left = time * pxPerSec + 'px';
  }

  // Redraws everything after a change to the project
  function refresh() {
    sizeStage();
    renderTimeline();
    renderInspector();
    updateControls();
    seekTo(time);
  }

  const canCopy = () => clips.length === 1 && !overlays.length && !clips[0].fadeIn && !clips[0].fadeOut && $('resolution').value === '0';
  function updateControls() {
    $('undoBtn').disabled = historyPos <= 0;
    $('redoBtn').disabled = historyPos >= history.length - 1;
    $('deleteBtn').disabled = !selected;
    $('exportBtn').disabled = exporting || !clips.length;
    $('fastRow').hidden = !canCopy();
    // Nothing may change while an export is reading the project
    for (const part of document.querySelectorAll('.viewer, .timeline, #inspector')) part.inert = exporting;
    for (const id of ['resolution', 'quality', 'muteAll', 'fast', 'closeProject']) $(id).disabled = exporting;
    const { W, H } = outputSize(+$('resolution').value);
    $('outputInfo').textContent = clips.length ? `${W} × ${H}, ${formatTime(totalLength())}` : 'Add a clip to export.';
  }

  // ---------- timeline editing ----------
  const timeAtX = x => (x - $('lanes').getBoundingClientRect().left) / pxPerSec;

  // Pulls a time to the playhead or to a nearby clip edge
  function snap(t) {
    const points = [0, time];
    let edge = 0;
    for (const c of clips) points.push(edge += clipLength(c));
    const near = points.reduce((a, b) => Math.abs(b - t) < Math.abs(a - t) ? b : a);
    return Math.abs(near - t) * pxPerSec < 7 ? near : t;
  }

  let drag = null;
  $('lanes').addEventListener('pointerdown', e => {
    if (e.button || exporting) return;
    stop();
    const block = e.target.closest('.block');
    const edge = e.target.dataset.edge;
    if (!block) {
      if (e.pointerType === 'touch' && !e.target.closest('.ruler')) { seekTo(timeAtX(e.clientX)); return; }
      drag = { kind: 'scrub' };
      seekTo(timeAtX(e.clientX));
    } else {
      const wasSelected = selected === block.dataset.id;
      selected = block.dataset.id;
      const item = selectedClip() || selectedOverlay();
      if (!edge && !(e.pointerType === 'touch' && wasSelected)) time = clamp(timeAtX(e.clientX), 0, totalLength());
      drag = { kind: edge ? 'trim' : 'move', edge, isClip: !!selectedClip(), item, before: { ...item }, x: e.clientX, grab: timeAtX(e.clientX) - (item.start || 0), changed: false };
      refresh();
      // On touch, the first tap only selects, so swiping still scrolls the timeline
      if (e.pointerType === 'touch' && !wasSelected) { drag = null; return; }
    }
    $('lanes').setPointerCapture(e.pointerId);
  });

  $('lanes').addEventListener('pointermove', e => {
    if (!drag) return;
    if (drag.kind === 'scrub') { seekTo(timeAtX(e.clientX)); return; }
    if (!drag.changed && Math.abs(e.clientX - drag.x) < 4 && drag.kind === 'trim') return;
    const { item, before } = drag;
    const moved = (e.clientX - drag.x) / pxPerSec;

    if (drag.kind === 'trim' && drag.isClip) {
      if (drag.edge === 'start') item.inPoint = clamp(before.inPoint + moved, 0, item.outPoint - MIN_LENGTH);
      else item.outPoint = clamp(before.outPoint + moved, item.inPoint + MIN_LENGTH, item.src.duration);
      // Show the frame being cut at
      const start = clips.slice(0, clips.indexOf(item)).reduce((s, c) => s + clipLength(c), 0);
      time = drag.edge === 'start' ? start : start + clipLength(item) - 0.04;
    } else if (drag.kind === 'trim') {
      const timed = item.type === 'video' || item.type === 'audio';
      if (drag.edge === 'start') {
        const earliest = timed ? Math.max(0, before.start - before.inPoint) : 0;
        item.start = clamp(snap(before.start + moved), earliest, before.start + before.duration - MIN_LENGTH);
        item.duration = before.start + before.duration - item.start;
        if (timed) item.inPoint = before.inPoint + item.start - before.start;
      } else {
        const longest = timed ? item.src.duration - item.inPoint : Infinity;
        item.duration = clamp(snap(before.start + before.duration + moved) - item.start, MIN_LENGTH, longest);
      }
    } else if (drag.isClip) {
      if (Math.abs(e.clientX - drag.x) < 8 && !drag.changed) return;
      const others = clips.filter(c => c !== item);
      const at = timeAtX(e.clientX);
      let index = 0;
      let start = 0;
      for (const c of others) {
        if (at < start + clipLength(c) / 2) break;
        start += clipLength(c);
        index++;
      }
      if (clips.indexOf(item) === index) return;
      others.splice(index, 0, item);
      clips = others;
    } else {
      const lane = document.elementsFromPoint(e.clientX, e.clientY).find(n => n.classList.contains('layer'));
      if (Math.abs(e.clientX - drag.x) < 4 && !drag.changed && (!lane || +lane.dataset.track === item.track)) return;
      if (lane) item.track = +lane.dataset.track;
      const free = Math.max(0, timeAtX(e.clientX) - drag.grab);
      const byStart = snap(free);
      item.start = Math.max(0, byStart !== free ? byStart : snap(free + item.duration) - item.duration);
    }
    drag.changed = true;
    sizeStage();
    renderTimeline();
    seekTo(time);
  });

  function endDrag() {
    if (drag && drag.changed) commit();
    drag = null;
  }
  $('lanes').addEventListener('pointerup', endDrag);
  $('lanes').addEventListener('pointercancel', endDrag);

  function split() {
    stop();
    const o = selectedOverlay();
    if (o) {
      const local = time - o.start;
      if (local < MIN_LENGTH || local > o.duration - MIN_LENGTH) { toast('Move the playhead inside the selected item to split it.'); return; }
      const cut = { t: 0, ...Object.fromEntries(KEY_PROPS.map(p => [p, stateAt(o, time)[p]])) };
      const second = { ...o, id: newId(), start: time, duration: o.duration - local, fadeIn: 0 };
      o.fadeOut = 0;
      if (o.inPoint !== undefined) second.inPoint = o.inPoint + local;
      if (o.keys.length) {
        second.keys = [cut, ...o.keys.filter(k => k.t > local).map(k => ({ ...k, t: k.t - local }))];
        o.keys = [...o.keys.filter(k => k.t < local), { ...cut, t: local }];
      } else second.keys = [];
      o.duration = local;
      overlays.push(second);
      selected = second.id;
    } else {
      const hit = clipAt(time);
      const at = hit && hit.clip.inPoint + time - hit.start;
      if (!hit || at - hit.clip.inPoint < MIN_LENGTH || hit.clip.outPoint - at < MIN_LENGTH) { toast('Move the playhead inside a clip to split it.'); return; }
      const second = { ...hit.clip, id: newId(), inPoint: at, fadeIn: 0 };
      hit.clip.fadeOut = 0;
      hit.clip.outPoint = at;
      clips.splice(clips.indexOf(hit.clip) + 1, 0, second);
      selected = second.id;
    }
    commit();
  }

  function removeSelected() {
    if (!selected) return;
    stop();
    const o = selectedOverlay();
    if (o && o.src && o.src.el.pause) o.src.el.pause();
    clips = clips.filter(c => c.id !== selected);
    overlays = overlays.filter(x => x.id !== selected);
    selected = null;
    commit();
  }

  // ---------- inspector ----------
  function field(label, prop, value, attributes) {
    const wrap = document.createElement('label');
    wrap.textContent = label;
    const input = document.createElement(attributes.type === 'textarea' ? 'textarea' : 'input');
    if (attributes.type === 'textarea') delete attributes.type;
    for (const [name, v] of Object.entries(attributes)) input.setAttribute(name, v);
    input.value = value;
    input.dataset.prop = prop;
    wrap.append(input);
    return wrap;
  }
  function pair(...nodes) {
    const row = document.createElement('div');
    row.className = 'pair';
    row.append(...nodes);
    return row;
  }
  function button(text, action) {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = 'btn';
    node.textContent = text;
    node.addEventListener('click', action);
    return node;
  }
  function hint(text) {
    const node = document.createElement('p');
    node.className = 'hint';
    node.textContent = text;
    return node;
  }
  const seconds = v => (+v.toFixed(2)).toString();
  const fadeFields = item => pair(secondsField('Fade in (s)', 'fadeIn', item.fadeIn), secondsField('Fade out (s)', 'fadeOut', item.fadeOut));
  const secondsField = (label, prop, value) => field(label, prop, seconds(value), { type: 'number', min: 0, step: 0.1 });

  function renderInspector() {
    const panel = $('inspector');
    const clip = selectedClip();
    const o = selectedOverlay();
    panel.textContent = '';
    const title = document.createElement('h2');
    panel.append(title);
    if (clip) {
      title.textContent = clip.src.name;
      title.translate = false;
      const mute = document.createElement('label');
      mute.className = 'check';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = clip.muted;
      box.dataset.prop = 'muted';
      mute.append(box, ' Mute this clip');
      panel.append(
        pair(secondsField('Starts at (s)', 'inPoint', clip.inPoint), secondsField('Ends at (s)', 'outPoint', clip.outPoint)),
        fadeFields(clip),
        mute,
        hint(`Uses ${seconds(clipLength(clip))} s of ${seconds(clip.src.duration)} s. Drag the ends on the timeline to trim, or drag the clip to move it.`)
      );
      if (clips.length > 1) panel.append(button('Fade between all clips', () => {
        clips.forEach((c, i) => {
          const length = Math.min(0.5, clipLength(c) / 2);
          if (i > 0) c.fadeIn = length;
          if (i < clips.length - 1) c.fadeOut = length;
        });
        commit();
      }));
      return;
    }
    if (!o) {
      title.textContent = 'Nothing selected';
      panel.append(hint('Click something on the timeline to edit it.'));
      return;
    }
    title.textContent = TYPE_NAMES[o.type];
    if (o.type === 'text') {
      panel.append(field('Text', 'text', o.text, { type: 'textarea', rows: 2 }));
      const label = document.createElement('label');
      label.textContent = 'Background';
      const select = document.createElement('select');
      select.dataset.prop = 'background';
      for (const [value, name] of [['none', 'None'], ['box', 'Box'], ['rounded', 'Rounded']]) select.add(new Option(name, value, false, o.background === value));
      label.append(select);
      panel.append(
        pair(field('Size', 'fontSize', o.fontSize, { type: 'number', min: 10, max: 400, step: 5 }), field('Colour', 'color', o.color, { type: 'color' })),
        o.background === 'none' ? label : pair(label, field('Background colour', 'backgroundColor', o.backgroundColor, { type: 'color' }))
      );
    } else panel.append(hint(o.name));
    panel.append(pair(secondsField('Appears at (s)', 'start', o.start), secondsField('Lasts (s)', 'duration', o.duration)), fadeFields(o));
    if (o.type === 'video' || o.type === 'audio') {
      panel.append(field('Volume', 'volume', o.volume, { type: 'range', min: 0, max: 1, step: 0.05 }));
    }
    if (o.type === 'audio') return;
    const state = stateAt(o, time);
    panel.append(
      field('Opacity', 'opacity', state.opacity, { type: 'range', min: 0, max: 1, step: 0.05 }),
      pair(field('Scale (%)', 'scale', Math.round(state.scale * 100), { type: 'number', min: 5, max: 500, step: 5 }),
        field('Rotation (°)', 'rotate', Math.round(state.rotate), { type: 'number', step: 5 })),
      button(o.keys.length ? 'Add another position here' : 'Animate from here', () => {
        if (!isVisible(o, time)) { toast('Move the playhead inside this item first.'); return; }
        setState(o, {}, true);
        commit();
      })
    );
    if (o.keys.length) {
      panel.append(' ', button('Stop animating', () => { Object.assign(o, stateAt(o, time)); delete o.t; o.keys = []; commit(); }));
      const text = hint('Move the playhead, then move, resize or turn the item. It glides between the marked positions.');
      text.style.marginTop = '10px';
      panel.append(text);
    }
  }

  // Changes position, size and so on. An animated item gets a new mark at the playhead.
  function setState(o, change, animate = o.keys.length > 0) {
    if (!animate) { Object.assign(o, change); return; }
    const now = stateAt(o, time);
    const t = clamp(time - o.start, 0, o.duration);
    const key = { t, ...Object.fromEntries(KEY_PROPS.map(p => [p, now[p]])), ...change };
    o.keys = [...o.keys.filter(k => Math.abs(k.t - t) > 0.04), key].sort((a, b) => a.t - b.t);
  }

  function applyField(input) {
    const prop = input.dataset.prop;
    const clip = selectedClip();
    const item = clip || selectedOverlay();
    if (!prop || !item) return false;
    if (input.type === 'checkbox') { item[prop] = input.checked; return true; }
    if (['text', 'color', 'background', 'backgroundColor'].includes(prop)) { item[prop] = input.value; return true; }
    const value = parseFloat(input.value);
    if (!Number.isFinite(value)) return false;
    const timed = item.type === 'video' || item.type === 'audio';
    if (prop === 'inPoint') item.inPoint = clamp(value, 0, item.outPoint - MIN_LENGTH);
    else if (prop === 'outPoint') item.outPoint = clamp(value, item.inPoint + MIN_LENGTH, item.src.duration);
    else if (prop === 'start') item.start = clamp(value, 0, 36000);
    else if (prop === 'duration') item.duration = clamp(value, MIN_LENGTH, timed ? item.src.duration - item.inPoint : 36000);
    else if (prop === 'fadeIn' || prop === 'fadeOut') item[prop] = clamp(value, 0, clip ? clipLength(clip) : item.duration);
    else if (prop === 'fontSize') item.fontSize = clamp(value, 10, 400);
    else if (prop === 'volume') item.volume = clamp(value, 0, 1);
    else if (prop === 'scale') setState(item, { scale: clamp(value / 100, 0.05, 5) });
    else if (prop === 'rotate') setState(item, { rotate: value });
    else if (prop === 'opacity') setState(item, { opacity: clamp(value, 0, 1) });
    return true;
  }
  // Text, colours and sliders update as you go; numbers once you've finished typing
  $('inspector').addEventListener('input', e => {
    if (e.target.type === 'number' || e.target.type === 'checkbox' || e.target.tagName === 'SELECT') return;
    if (applyField(e.target)) { renderTimeline(); syncMedia(); drawPreview(); }
  });
  $('inspector').addEventListener('change', e => { if (applyField(e.target)) commit(); });

  // ---------- moving things in the preview ----------
  let grip = null;
  function startGrip(e, action) {
    const o = selectedOverlay();
    const rect = $('stage').getBoundingClientRect();
    const state = stateAt(o, time);
    const cx = rect.left + state.x * rect.width;
    const cy = rect.top + state.y * rect.height;
    grip = {
      o, action, rect, cx, cy, x: e.clientX, y: e.clientY, changed: false,
      from: { ...state }, distance: Math.max(8, Math.hypot(e.clientX - cx, e.clientY - cy)), angle: Math.atan2(e.clientY - cy, e.clientX - cx),
    };
    $('stage').setPointerCapture(e.pointerId);
    e.preventDefault();
  }

  $('stage').addEventListener('pointerdown', e => {
    if (e.button || exporting) return;
    if (e.target.closest('#box')) { startGrip(e, e.target.dataset.act || 'move'); return; }
    const rect = $('stage').getBoundingClientRect();
    const hit = inDrawOrder().reverse().find(o => {
      if (!isVisible(o, time)) return false;
      const state = stateAt(o, time);
      const { w, h } = layout(o, state, rect.width, rect.height);
      const dx = e.clientX - rect.left - state.x * rect.width;
      const dy = e.clientY - rect.top - state.y * rect.height;
      const a = -state.rotate * Math.PI / 180;
      return Math.abs(dx * Math.cos(a) - dy * Math.sin(a)) <= w / 2 && Math.abs(dx * Math.sin(a) + dy * Math.cos(a)) <= h / 2;
    });
    if (hit) {
      stop();
      selected = hit.id;
      refresh();
      startGrip(e, 'move');
    } else if (playing) stop();
    else play();
  });
  $('stage').addEventListener('pointermove', e => {
    if (!grip) return;
    const { o, action, from, rect, cx, cy } = grip;
    if (!grip.changed && Math.hypot(e.clientX - grip.x, e.clientY - grip.y) < 3) return;
    grip.changed = true;
    if (action === 'move') {
      const centre = v => Math.abs(v - 0.5) < 0.012 ? 0.5 : v;
      setState(o, {
        x: centre(clamp(from.x + (e.clientX - grip.x) / rect.width, 0, 1)),
        y: centre(clamp(from.y + (e.clientY - grip.y) / rect.height, 0, 1)),
      });
    } else if (action === 'scale') {
      setState(o, { scale: clamp(from.scale * Math.hypot(e.clientX - cx, e.clientY - cy) / grip.distance, 0.05, 5) });
    } else {
      let turned = (Math.atan2(e.clientY - cy, e.clientX - cx) - grip.angle) * 180 / Math.PI;
      turned = ((turned + 540) % 360) - 180;
      const angle = from.rotate + turned;
      const straight = Math.round(angle / 45) * 45;
      setState(o, { rotate: Math.abs(angle - straight) < 3 ? straight : angle });
    }
    drawPreview();
  });
  function endGrip() {
    if (grip && grip.changed) commit();
    grip = null;
  }
  $('stage').addEventListener('pointerup', endGrip);
  $('stage').addEventListener('pointercancel', endGrip);

  // ---------- export ----------
  const ffmpeg = FFmpeg.createFFmpeg();
  let engineLoading = null;
  let exporting = false;
  let cancelled = false;
  let downloadUrl = null;

  function loadEngine() {
    if (ffmpeg.isLoaded()) return Promise.resolve();
    if (!engineLoading) {
      setEngineStatus($('status'), 'init', 'Loading engine');
      engineLoading = ffmpeg.load().then(
        () => setEngineStatus($('status'), 'ready', 'Engine ready'),
        error => { setEngineStatus($('status'), 'error', 'Engine failed to load'); throw error; }
      ).finally(() => { engineLoading = null; });
    }
    return engineLoading;
  }

  function setProgress(done, text) {
    const percent = Math.round(clamp(done, 0, 1) * 100);
    $('progressFill').style.width = percent + '%';
    document.querySelector('.bar').setAttribute('aria-valuenow', percent);
    $('progressText').textContent = `${text} ${percent}%`;
  }

  const STOPPED = 'cancelled';
  const checkCancelled = () => { if (cancelled) throw new Error(STOPPED); };

  async function run(logs, ...args) {
    checkCancelled();
    logs.lines = [];
    const code = await ffmpeg.run('-hide_banner', '-y', ...args);
    checkCancelled();
    if (code !== 0) throw new Error(logs.lines.slice(-6).join('\n'));
  }

  const toBlob = (canvas, type, quality) => new Promise((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error('Couldn’t draw an overlay.')), type, quality));

  // The smallest even-aligned rectangle that holds the overlay at all given times
  function boundsOf(o, times, W, H) {
    let [left, top, right, bottom] = [W, H, 0, 0];
    for (const t of times) {
      const state = stateAt(o, t);
      const { w, h } = layout(o, state, W, H);
      const a = state.rotate * Math.PI / 180;
      const halfW = (Math.abs(w * Math.cos(a)) + Math.abs(h * Math.sin(a))) / 2 + 2;
      const halfH = (Math.abs(w * Math.sin(a)) + Math.abs(h * Math.cos(a))) / 2 + 2;
      left = Math.min(left, state.x * W - halfW);
      right = Math.max(right, state.x * W + halfW);
      top = Math.min(top, state.y * H - halfH);
      bottom = Math.max(bottom, state.y * H + halfH);
    }
    const x = Math.floor(clamp(left, 0, W - 2) / 2) * 2;
    const y = Math.floor(clamp(top, 0, H - 2) / 2) * 2;
    return { x, y, w: Math.max(2, Math.ceil(clamp(right, 0, W) - x)), h: Math.max(2, Math.ceil(clamp(bottom, 0, H) - y)) };
  }

  // FFmpeg's version of fadeLevel. extra: ':alpha=1' fades to see-through, not black
  function fadeFilters(filter, item, length, extra = '') {
    const steps = [];
    if (item.fadeIn) steps.push(`${filter}=t=in:st=0:d=${item.fadeIn.toFixed(4)}${extra}`);
    if (item.fadeOut) steps.push(`${filter}=t=out:st=${Math.max(0, length - item.fadeOut).toFixed(4)}:d=${item.fadeOut.toFixed(4)}${extra}`);
    return steps;
  }

  // Renders frames [from, to) of the timeline: one clip, or black after the last
  // one, with the overlays on top. Working clip by clip keeps memory use low.
  async function renderPart(job, part, name) {
    const { W, H, fps, logs, paths } = job;
    const frames = part.to - part.from;
    const partStart = part.from / fps;
    const partEnd = part.to / fps;
    const inputs = [];
    const filters = [];
    const temporary = [];
    let count = 0;
    const input = (...args) => { inputs.push(...args); return count++; };

    try {
      if (part.clip) {
        input('-ss', part.clip.inPoint.toFixed(4), '-t', (frames / fps + 0.5).toFixed(4), '-i', paths.get(part.clip.src));
        filters.push(`[0:v:0]fps=${fps}:start_time=0,scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,tpad=stop=-1:stop_mode=clone${fadeFilters('fade', part.clip, clipLength(part.clip)).map(x => ',' + x).join('')}[v0]`);
      } else {
        input('-f', 'lavfi', '-i', `color=black:s=${W}x${H}:r=${fps}`);
        filters.push('[0:v]setsar=1,format=yuv420p[v0]');
      }

      let last = 'v0';
      for (const o of inDrawOrder()) {
        if (o.type === 'audio' || o.start >= partEnd || o.start + o.duration <= partStart) continue;
        const first = Math.max(part.from, Math.ceil(o.start * fps - 1e-6));
        const end = Math.min(part.to, Math.ceil((o.start + o.duration) * fps - 1e-6));
        if (end <= first) continue;
        const from = ((first - part.from - 0.5) / fps).toFixed(4);
        const until = ((end - part.from - 0.5) / fps).toFixed(4);
        const shift = `setpts=PTS-STARTPTS+${((first - part.from) / fps).toFixed(5)}/TB`;
        // Fades count from the overlay's own start, which may be in an earlier part
        const local = first / fps - o.start;
        const fades = fadeFilters('fade', o, o.duration, ':alpha=1');
        const fadeAndShift = fades.length
          ? `setpts=PTS-STARTPTS+${local.toFixed(5)}/TB,${fades.join(',')},setpts=PTS+${((first - part.from) / fps - local).toFixed(5)}/TB`
          : shift;
        const next = 'v' + count;
        const label = 'o' + count;

        if (o.type === 'video' && !o.keys.length) {
          // A video that doesn't move: FFmpeg can place it by itself
          const { w, h } = layout(o, o, W, H);
          const index = input('-ss', (o.inPoint + first / fps - o.start).toFixed(4), '-t', ((end - first) / fps + 0.2).toFixed(4), '-i', paths.get(o.src));
          const steps = [`fps=${fps}:start_time=0`, `scale=${Math.max(2, Math.round(w))}:${Math.max(2, Math.round(h))}`, 'setsar=1', 'format=rgba'];
          if (o.opacity < 1) steps.push(`colorchannelmixer=aa=${o.opacity}`);
          if (o.rotate % 360) steps.push(`rotate=${o.rotate}*PI/180:ow=rotw(${o.rotate}*PI/180):oh=roth(${o.rotate}*PI/180):c=none`);
          filters.push(`[${index}:v:0]${steps.join(',')},${fadeAndShift}[${label}]`);
          filters.push(`[${last}][${label}]overlay=x=${(o.x * W).toFixed(2)}-w/2:y=${(o.y * H).toFixed(2)}-h/2:enable='between(t,${from},${until})':eof_action=repeat[${next}]`);
        } else {
          // Everything else is drawn by the same code as the preview
          const moving = o.keys.length > 0;
          const times = [];
          for (let f = first; f < (moving ? end : first + 1); f++) times.push(f / fps);
          const area = boundsOf(o, times, W, H);
          const canvas = document.createElement('canvas');
          canvas.width = area.w;
          canvas.height = area.h;
          const ctx = canvas.getContext('2d');
          const photo = o.type === 'video' && job.webp;
          const pattern = `${name}-${count}`;
          const extension = photo ? 'webp' : 'png';
          for (let i = 0; i < times.length; i++) {
            checkCancelled();
            if (o.type === 'video') await seekElement(o.src.el, clamp(o.inPoint + times[i] - o.start, 0, o.src.duration - 0.01));
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.clearRect(0, 0, area.w, area.h);
            ctx.translate(-area.x, -area.y);
            drawOverlay(ctx, o, times[i], W, H, moving);
            const blob = photo ? await toBlob(canvas, 'image/webp', 0.92) : await toBlob(canvas, 'image/png');
            const file = `${pattern}-${String(i).padStart(5, '0')}.${extension}`;
            await ffmpeg.FS('writeFile', file, await FFmpeg.fetchFile(blob));
            temporary.push(file);
            if (moving && i % 10 === 0) setProgress(job.progress(part.from), `Drawing the animation (${i} of ${times.length})…`);
          }
          const still = temporary[temporary.length - 1];
          const index = moving ? input('-framerate', String(fps), '-i', `${pattern}-%05d.${extension}`)
            : fades.length ? input('-loop', '1', '-framerate', String(fps), '-t', ((end - first) / fps).toFixed(4), '-i', still)
              : input('-i', still);
          filters.push(`[${index}:v]${moving ? shift : fades.length ? 'format=rgba,' + fadeAndShift : 'null'}[${label}]`);
          filters.push(`[${last}][${label}]overlay=x=${area.x}:y=${area.y}:enable='between(t,${from},${until})':eof_action=repeat[${next}]`);
        }
        last = next;
      }

      ffmpeg.setProgress(() => {});
      ffmpeg.setLogger(({ message }) => {
        logs.lines.push(message);
        const frame = message.match(/frame=\s*(\d+)/);
        if (frame && !cancelled) setProgress(job.progress(part.from + +frame[1]), 'Rendering…');
      });
      await run(logs, ...inputs, '-filter_complex', filters.join(';'), '-map', `[${last}]`, '-an',
        '-frames:v', String(frames), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', job.crf,
        '-pix_fmt', 'yuv420p', '-r', String(fps), '-video_track_timescale', '90000', name + '.mp4');
      const made = lastFrameCount(logs);
      if (made !== frames) throw new Error(`Expected ${frames} frames but got ${made}.`);
    } finally {
      if (!cancelled) await removeWorkingFiles(ffmpeg, ...temporary);
    }
  }

  // Mixes all sound in one go, so there are no clicks where clips meet
  async function renderSound(job, length) {
    const parts = [];
    let start = 0;
    for (const clip of clips) {
      if (!clip.muted) parts.push({ src: clip.src, from: clip.inPoint, length: clipLength(clip), start, volume: 1, fadeIn: clip.fadeIn, fadeOut: clip.fadeOut });
      start += clipLength(clip);
    }
    for (const o of overlays) {
      if ((o.type === 'video' || o.type === 'audio') && o.volume > 0) parts.push({ src: o.src, from: o.inPoint, length: o.duration, start: o.start, volume: o.volume, fadeIn: o.fadeIn, fadeOut: o.fadeOut });
    }
    const audible = parts.filter(p => job.info.get(p.src).audio);
    if (!audible.length) return false;
    const inputs = ['-f', 'lavfi', '-t', length.toFixed(4), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000'];
    const filters = audible.map((p, i) => {
      inputs.push('-ss', p.from.toFixed(4), '-t', p.length.toFixed(4), '-i', job.paths.get(p.src));
      return `[${i + 1}:a:0]aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=0:${p.length.toFixed(4)},${fadeFilters('afade', p, p.length).map(x => x + ',').join('')}volume=${p.volume},adelay=${Math.round(p.start * 1000)}:all=1[a${i + 1}]`;
    });
    filters.push(`[0:a]${audible.map((_, i) => `[a${i + 1}]`).join('')}amix=inputs=${audible.length + 1}:duration=first:normalize=0,alimiter=limit=0.98:level=0[mix]`);
    await run(job.logs, ...inputs, '-filter_complex', filters.join(';'), '-map', '[mix]', '-c:a', 'aac', '-b:a', '192k', 'sound.m4a');
    return true;
  }

  async function exportVideo() {
    if (exporting || !clips.length) return;
    stop();
    exporting = true;
    cancelled = false;
    updateControls();
    $('exportError').hidden = true;
    $('result').hidden = true;
    $('progress').hidden = false;
    setProgress(0, 'Getting ready…');
    const working = [];
    const usesOverlayVideo = overlays.some(o => o.type === 'video' && o.keys.length);
    try {
      await loadEngine();
      checkCancelled();
      const logs = captureLogs(ffmpeg);
      const sources = [...new Set([...clips, ...overlays].map(item => item.src).filter(s => s && s.kind !== 'image'))];
      await ffmpeg.mount(sources.map((s, i) => ({ name: 'file' + i, data: s.file })));
      const paths = new Map(sources.map((s, i) => [s, '/media/file' + i]));
      const info = new Map();
      for (const s of sources) {
        const probe = await probeInput(ffmpeg, logs, paths.get(s));
        checkCancelled();
        info.set(s, { fps: probe.fps, audio: logs.lines.some(l => /Stream #\d+:\d+.*Audio:/.test(l)) });
      }

      const silent = $('muteAll').checked;
      let expected;
      const output = 'output.mp4';
      working.push(output);
      if (canCopy() && $('fast').checked) {
        const [clip] = clips;
        setProgress(0.5, 'Cutting…');
        await run(logs, '-ss', clip.inPoint.toFixed(4), '-t', clipLength(clip).toFixed(4), '-i', paths.get(clip.src),
          '-map', '0:v:0', ...(silent || clip.muted ? ['-an'] : ['-map', '0:a:0?']), '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', output);
        expected = null;
      } else {
        await document.fonts.load(`600 40px Onest`);
        const { W, H } = outputSize(+$('resolution').value);
        const fastest = Math.max(...clips.map(c => info.get(c.src).fps || 30));
        const fps = fastest > 32 ? Math.min(60, Math.round(fastest)) : fastest > 24.5 ? 30 : fastest > 23 ? 24 : 30;
        const total = Math.max(1, Math.round(totalLength() * fps));
        const canvas = document.createElement('canvas');
        const webp = canvas.toDataURL('image/webp').startsWith('data:image/webp');
        const job = { W, H, fps, logs, paths, info, webp, crf: $('quality').value, progress: frame => frame / total * 0.88 };

        const parts = [];
        let end = 0;
        for (const clip of clips) {
          const from = Math.round(end * fps);
          end += clipLength(clip);
          const to = Math.round(end * fps);
          if (to > from) parts.push({ clip, from, to });
        }
        const covered = parts.length ? parts[parts.length - 1].to : 0;
        if (total > covered) parts.push({ from: covered, to: total });

        for (let i = 0; i < parts.length; i++) {
          working.push(`part${i}.mp4`);
          await renderPart(job, parts[i], 'part' + i);
        }
        captureLogsInto(logs);
        setProgress(0.89, 'Mixing sound…');
        working.push('sound.m4a', 'list.txt');
        const sound = !silent && await renderSound(job, total / fps);
        setProgress(0.93, 'Putting it together…');
        await ffmpeg.FS('writeFile', 'list.txt', new TextEncoder().encode(parts.map((_, i) => `file 'part${i}.mp4'`).join('\n')));
        await run(logs, '-f', 'concat', '-safe', '0', '-i', 'list.txt', ...(sound ? ['-i', 'sound.m4a', '-map', '0:v:0', '-map', '1:a:0'] : []), '-c', 'copy', '-movflags', '+faststart', output);
        expected = total;
      }

      setProgress(0.96, 'Checking the result…');
      const copied = lastFrameCount(logs);
      const data = await ffmpeg.FS('readFile', output);
      const good = await verifyVideo(ffmpeg, logs, output, data, expected === null ? copied : expected);
      checkCancelled();
      if (!good) throw new Error('The finished video didn’t pass the check:\n' + logs.lines.slice(-4).join('\n'));

      if (downloadUrl) URL.revokeObjectURL(downloadUrl);
      downloadUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      const link = $('download');
      link.href = downloadUrl;
      link.download = outputFileName(project.name + '.mp4', 'edit', 'mp4');
      $('resultInfo').textContent = `${link.download}, ${formatMB(data.length)}`;
      $('result').hidden = false;
    } catch (error) {
      if (!cancelled) {
        console.error(error);
        $('exportError').textContent = 'The export didn’t work, so there’s no file to download. Try a lower resolution, or shorter clips if this device is low on memory.';
        $('exportError').hidden = false;
      }
    } finally {
      exporting = false;
      $('progress').hidden = true;
      if (cancelled) toast('Export cancelled.');
      else if (ffmpeg.isLoaded()) {
        await removeWorkingFiles(ffmpeg, ...working);
        await ffmpeg.unmount().catch(() => {});
      }
      if (usesOverlayVideo) syncMedia();
      updateControls();
    }
  }
  function captureLogsInto(logs) {
    ffmpeg.setLogger(({ message }) => { logs.lines.push(message); });
  }

  $('exportBtn').addEventListener('click', exportVideo);
  $('cancelBtn').addEventListener('click', () => {
    cancelled = true;
    ffmpeg.exit();
    loadEngine().catch(() => {});
  });

  // ---------- saving ----------
  let project = null; // { id, name }
  let unsaved = false;
  let saveTimer = null;
  let saving = Promise.resolve();

  function scheduleSave() {
    if (!project) return;
    unsaved = true;
    $('saveState').textContent = 'Saving…';
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 700);
  }

  function save() {
    clearTimeout(saveTimer);
    saving = saving.then(async () => {
      if (!unsaved || !project) return;
      unsaved = false;
      const pack = ({ src, ...item }) => ({ ...item, file: src && src.id });
      const media = new Map();
      for (const { src } of [...clips, ...overlays]) if (src) media.set(src.id, src.file);
      const { clips: savedClips, overlays: savedOverlays } = snapshot();
      try {
        await projectStore.save({
          ...project, updated: Date.now(), length: totalLength(),
          data: {
            clips: savedClips.map(pack), overlays: savedOverlays.map(pack), nextId,
            settings: { resolution: $('resolution').value, quality: $('quality').value, silent: $('muteAll').checked },
          },
        }, media);
        if (!unsaved) $('saveState').textContent = 'Saved in this browser';
      } catch (error) {
        console.error(error);
        unsaved = true;
        $('saveState').textContent = 'Not saved';
        toast(error && error.name === 'QuotaExceededError'
          ? 'There isn’t enough space in this browser to save the project. Export it before you close this tab.'
          : 'The project couldn’t be saved. Export it before you close this tab.');
      }
    });
    return saving;
  }

  function showEditor() {
    $('start').hidden = true;
    $('editor').hidden = false;
    $('projectBar').hidden = false;
    $('projectName').value = project.name;
    fitZoom();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }

  async function closeProject() {
    if (exporting) return;
    stop();
    await save();
    if (unsaved && !confirm(i18n.t('This project isn’t saved. Close it anyway?'))) return;
    unsaved = false;
    const sources = new Set(history.flatMap(h => [...h.clips, ...h.overlays]).map(item => item.src).filter(Boolean));
    for (const { el, url, kind } of sources) {
      if (kind !== 'image') { el.pause(); el.removeAttribute('src'); el.load(); }
      el.remove();
      URL.revokeObjectURL(url);
    }
    project = null;
    clips = [];
    overlays = [];
    selected = shownVideo = shownClip = null;
    time = 0;
    history = [snapshot()];
    historyPos = 0;
    $('result').hidden = $('exportError').hidden = true;
    $('editor').hidden = $('projectBar').hidden = true;
    $('start').hidden = false;
    listProjects();
  }

  async function openProject(id) {
    const list = $('projects');
    list.inert = true;
    const opened = [];
    try {
      const { project: stored, media } = await projectStore.load(id);
      const kinds = new Map(stored.data.clips.map(c => [c.file, 'video']));
      for (const o of stored.data.overlays) if (o.file) kinds.set(o.file, o.type);
      const sources = new Map();
      for (const [fileId, file] of media) {
        const source = await openSource(file, kinds.get(fileId), fileId);
        opened.push(source);
        sources.set(fileId, source);
      }
      const unpack = ({ file, ...item }) => file ? { ...item, src: sources.get(file) } : item;
      clips = stored.data.clips.map(unpack);
      overlays = stored.data.overlays.map(unpack);
      nextId = stored.data.nextId;
      project = { id: stored.id, name: stored.name };
      const { resolution, quality, silent } = stored.data.settings;
      $('resolution').value = resolution;
      $('quality').value = quality;
      $('muteAll').checked = silent;
      for (const { src } of clips) if (!src.el.isConnected) { $('videos').append(src.el); makePreviews(src); }
      await document.fonts.load('600 40px Onest');
      history = [snapshot()];
      historyPos = 0;
      showEditor();
      refresh();
      $('saveState').textContent = 'Saved in this browser';
    } catch (error) {
      console.error(error);
      for (const { url } of opened) URL.revokeObjectURL(url);
      toast(error.message || 'The project couldn’t be opened.');
    } finally {
      list.inert = false;
    }
  }

  async function listProjects() {
    let projects = [];
    try { projects = await projectStore.list(); } catch { /* storage is off, so there's nothing to list */ }
    $('saved').hidden = !projects.length;
    $('projects').textContent = '';
    for (const p of projects) {
      const row = addNode($('projects'), 'li');
      const openButton = addNode(row, 'button', 'project');
      openButton.type = 'button';
      addNode(openButton, 'b', '', p.name);
      addNode(openButton, 'span', '', `${formatDuration(p.length)}, edited ${new Date(p.updated).toLocaleString(i18n.lang === 'pl' ? 'pl-PL' : 'en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`);
      openButton.addEventListener('click', () => openProject(p.id));
      const removeButton = button('Delete', async () => {
        if (!confirm(i18n.t(`Delete “${p.name}” from this browser? Your original files stay where they are.`))) return;
        try { await projectStore.remove(p.id); } catch { toast('The project couldn’t be deleted.'); }
        listProjects();
      });
      removeButton.setAttribute('aria-label', `Delete ${p.name}`);
      row.append(removeButton);
    }
  }

  $('projectName').addEventListener('change', () => {
    project.name = $('projectName').value.trim() || i18n.t('Untitled');
    $('projectName').value = project.name;
    scheduleSave();
  });
  $('closeProject').addEventListener('click', closeProject);
  document.addEventListener('visibilitychange', () => { if (document.hidden && unsaved) save(); });

  // ---------- controls ----------
  addEventListener('beforeunload', e => { if (exporting || unsaved) e.preventDefault(); });

  const pick = (buttonId, inputId, use) => {
    $(buttonId).addEventListener('click', () => $(inputId).click());
    $(inputId).addEventListener('change', () => {
      const files = [...$(inputId).files];
      $(inputId).value = ''; // so the same file can be picked again
      if (files.length) use(files);
    });
  };
  pick('addClips', 'clipInput', addClips);
  pick('addImage', 'imageInput', files => addMedia('image', files[0]));
  pick('addVideo', 'videoInput', files => addMedia('video', files[0]));
  pick('addAudio', 'audioInput', files => addMedia('audio', files[0]));
  $('dropZone').addEventListener('click', () => $('clipInput').click());
  $('addText').addEventListener('click', async () => {
    stop();
    await document.fonts.load(`600 40px Onest`);
    addOverlay('text', { text: i18n.t('Your text'), fontSize: 80, color: '#ffffff', background: 'none', backgroundColor: '#251a30' });
    const box = $('inspector').querySelector('textarea');
    box.focus();
    box.select();
  });

  let dragDepth = 0;
  addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
  addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
  addEventListener('dragover', e => e.preventDefault());
  addEventListener('drop', e => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragging');
    if (exporting) return;
    const files = [...e.dataTransfer.files];
    const first = files[0];
    if (!first) return;
    if (!clips.length || looksLikeVideo(first)) addClips(files);
    else if (first.type.startsWith('image/')) addMedia('image', first);
    else if (first.type.startsWith('audio/')) addMedia('audio', first);
    else toast(`Kerf can't use ${first.name}.`);
  });

  $('playBtn').addEventListener('click', () => playing ? stop() : play());
  $('seek').addEventListener('input', () => { stop(); seekTo(+$('seek').value); });
  $('soundBtn').addEventListener('click', () => {
    muted = !muted;
    $('soundBtn').setAttribute('aria-pressed', muted);
    syncMedia();
  });
  $('muteAll').addEventListener('change', () => { syncMedia(); scheduleSave(); });
  $('quality').addEventListener('change', scheduleSave);
  $('resolution').addEventListener('change', () => { updateControls(); scheduleSave(); });
  $('splitBtn').addEventListener('click', split);
  $('deleteBtn').addEventListener('click', removeSelected);
  $('undoBtn').addEventListener('click', () => { stop(); travel(-1); });
  $('redoBtn').addEventListener('click', () => { stop(); travel(1); });
  $('zoom').addEventListener('input', () => {
    const view = $('scroll');
    const offset = time * pxPerSec - view.scrollLeft;
    pxPerSec = 2 * 200 ** ($('zoom').value / 100);
    renderTimeline();
    view.scrollLeft = time * pxPerSec - offset;
  });
  new ResizeObserver(() => { sizeStage(); if (!$('editor').hidden) { renderTimeline(); drawPreview(); } }).observe($('frame'));

  addEventListener('keydown', e => {
    if ($('editor').hidden || exporting) return;
    const target = e.target;
    const typing = target.matches('textarea, select, input:not([type=range]):not([type=checkbox])');
    if (typing) return;
    const key = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && (key === 'z' || key === 'y')) {
      e.preventDefault();
      stop();
      travel(key === 'y' || e.shiftKey ? 1 : -1);
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (key === ' ' && !target.matches('button, a, input')) { e.preventDefault(); if (playing) stop(); else play(); }
    else if (key === 's') split();
    else if (key === 'delete' || key === 'backspace') { e.preventDefault(); removeSelected(); }
    else if ((key === 'arrowleft' || key === 'arrowright') && !target.matches('input')) {
      e.preventDefault();
      stop();
      seekTo(time + (key === 'arrowleft' ? -1 : 1) * (e.shiftKey ? 1 : 1 / 30));
    } else if (key === 'home') { stop(); seekTo(0); } else if (key === 'end') { stop(); seekTo(totalLength()); }
  });

  history.push(snapshot());
  historyPos = 0;
  listProjects();
  loadEngine().catch(() => {});
})();
