import { generateDemoAudioFile, trimAudioOfflineWav } from './audio-trimmer.js';

const $ = (id) => document.getElementById(id);

function formatPrecise(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '00:00.00';
  const m = Math.floor(sec / 60);
  const rem = sec - m * 60;
  const s = Math.floor(rem);
  const cs = Math.floor((rem - s) * 100);
  return `${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}.${cs < 10 ? '0' : ''}${cs}`;
}

function formatMB(bytes) {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(2)} MB`;
}

function showToast(msg) {
  const wrap = $('toastWrap');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s ease';
    setTimeout(() => el.remove(), 260);
  }, 2500);
}

/* ---------- App State ---------- */
const state = {
  file: null,
  fileUrl: '',
  isAudio: false,
  duration: 0,
  inTime: 0,
  outTime: 0,
  previewingRange: false,
  previewRangeEnd: null,
  segments: [], // [{ id, start, end }]
  exportMode: 'trim', // trim | audio-wav-instant | audio-mp3 | audio-copy
  busy: false,
  ffmpegReady: false,
  worker: null,
  pendingJob: null,
  resultUrl: '',
  resultFile: null,
  deferredInstallPrompt: null,
};

function getActiveMedia() {
  return state.isAudio ? $('previewAudio') : $('previewVideo');
}

/* ---------- Worker Bridge ---------- */
function ensureWorker() {
  if (state.worker) return state.worker;
  state.worker = new Worker('./js/ffmpeg-worker.js', { type: 'module' });
  state.worker.onmessage = (evt) => {
    const msg = evt.data;
    if (msg.type === 'load-progress') {
      setProgress(msg.pct, msg.text);
      $('preloadFfmpegBtn').textContent = `⏳ 載入中 ${msg.pct}%`;
    } else if (msg.type === 'ready') {
      state.ffmpegReady = true;
      $('preloadFfmpegBtn').textContent = '⚡ FFmpeg 就緒';
      hideProgressSoon();
      showToast('⚡ FFmpeg 無損核心已載入並快取完成！');
    } else if (msg.type === 'status') {
      setProgress(60, msg.text);
    } else if (msg.type === 'exec-progress') {
      setProgress(Math.max(15, msg.pct), `正在處理中… ${msg.pct}%`);
    } else if (msg.type === 'done') {
      state.ffmpegReady = true;
      $('preloadFfmpegBtn').textContent = '⚡ FFmpeg 就緒';
      if (state.pendingJob?.jobId === msg.jobId) {
        state.pendingJob.resolve(msg);
        state.pendingJob = null;
      }
    } else if (msg.type === 'error') {
      if (state.pendingJob?.jobId === msg.jobId) {
        state.pendingJob.reject(new Error(msg.message));
        state.pendingJob = null;
      } else {
        $('preloadFfmpegBtn').textContent = '⚙️ FFmpeg 待命';
        showToast(msg.message || '無法載入 FFmpeg 核心');
        hideProgressSoon();
      }
    }
  };
  return state.worker;
}

function setProgress(pct, text) {
  $('progressBox').classList.add('visible');
  $('progressBar').style.width = `${Math.max(0, Math.min(100, pct))}%`;
  $('progressPct').textContent = `${Math.round(pct)}%`;
  $('progressText').textContent = text;
}

function hideProgressSoon() {
  setTimeout(() => {
    if (!state.busy) $('progressBox').classList.remove('visible');
  }, 1200);
}

/* ---------- Load Media File ---------- */
function loadMediaFile(file) {
  if (!file) return;
  if (state.fileUrl) URL.revokeObjectURL(state.fileUrl);

  const isAudio =
    file.type.startsWith('audio/') ||
    /\.(mp3|m4a|wav|aac|ogg|flac)$/i.test(file.name);

  state.file = file;
  state.isAudio = isAudio;
  state.fileUrl = URL.createObjectURL(file);
  state.segments = [];
  state.previewingRange = false;

  // Reset result card
  $('resultCard').classList.remove('visible');

  // Switch landing -> editor
  $('landingSection').style.display = 'none';
  $('editorSection').classList.add('active');
  $('changeFileBtn').style.display = 'inline-flex';

  $('fileNameLabel').textContent = file.name;
  $('fileMetaLabel').textContent = `大小：${formatMB(file.size)}${file.size > 320 * 1048576 ? '（提醒：超過 300 MB 在手機上可能吃記憶體）' : ''}`;
  $('fileTypeBadge').textContent = isAudio ? '🎵 音檔' : '🎬 影片';

  const vid = $('previewVideo');
  const aud = $('previewAudio');
  vid.pause();
  aud.pause();

  if (isAudio) {
    vid.style.display = 'none';
    vid.removeAttribute('src');
    $('audioVisualBox').classList.add('visible');
    aud.src = state.fileUrl;
    aud.load();
    // Auto-select instant offline WAV mode for audio so user can cut in 0.3s!
    setExportMode('audio-wav-instant');
  } else {
    $('audioVisualBox').classList.remove('visible');
    aud.removeAttribute('src');
    vid.style.display = 'block';
    vid.src = state.fileUrl;
    vid.load();
    setExportMode('trim');
  }

  const media = getActiveMedia();
  media.onloadedmetadata = () => {
    state.duration = Number.isFinite(media.duration) ? media.duration : 0;
    state.inTime = 0;
    state.outTime = state.duration;
    $('durTimeLabel').textContent = formatPrecise(state.duration);
    syncTimelineUI();
    renderSegmentsList();
    updateExportButtonLabel();
  };
}

/* ---------- Timeline UI Sync ---------- */
function syncTimelineUI() {
  const dur = state.duration || 1;
  const inPct = (state.inTime / dur) * 100;
  const outPct = (state.outTime / dur) * 100;

  $('inSlider').value = Math.round((state.inTime / dur) * 1000);
  $('outSlider').value = Math.round((state.outTime / dur) * 1000);

  const keepBar = $('keepRangeBar');
  keepBar.style.left = `${inPct}%`;
  keepBar.style.width = `${Math.max(0.5, outPct - inPct)}%`;

  $('inTimeText').textContent = formatPrecise(state.inTime);
  $('outTimeText').textContent = formatPrecise(state.outTime);
  $('keepLenLabel').textContent = `選取長度：${formatPrecise(Math.max(0, state.outTime - state.inTime))}`;

  // Draw saved multi-clip segments on rail
  $('savedSegmentsTrack').innerHTML = state.segments
    .map((s) => {
      const l = (s.start / dur) * 100;
      const w = ((s.end - s.start) / dur) * 100;
      return `<div class="timeline-saved-seg" style="left:${l}%;width:${w}%;"></div>`;
    })
    .join('');
}

function updatePlayheadUI() {
  const media = getActiveMedia();
  const cur = media.currentTime || 0;
  const dur = state.duration || 1;
  $('curTimeLabel').textContent = formatPrecise(cur);
  $('playheadNeedle').style.left = `${Math.min(100, (cur / dur) * 100)}%`;

  if (state.previewingRange && state.previewRangeEnd !== null && cur >= state.previewRangeEnd) {
    media.pause();
    media.currentTime = state.inTime;
    state.previewingRange = false;
    state.previewRangeEnd = null;
    updatePlayBtnUI();
  }
}

function updatePlayBtnUI() {
  const media = getActiveMedia();
  const playing = !media.paused && !media.ended;
  $('playPauseBtn').textContent = playing ? '⏸ 暫停' : '▶ 播放';
  $('waveBars').classList.toggle('playing', playing && state.isAudio);
}

/* ---------- Multi-Segment List ---------- */
function renderSegmentsList() {
  const list = $('segmentsList');
  $('segCountLabel').textContent = state.segments.length;
  $('clearSegmentsBtn').style.display = state.segments.length ? 'inline-flex' : 'none';

  if (!state.segments.length) {
    list.innerHTML = '';
    $('segHintText').style.display = 'block';
    updateExportButtonLabel();
    syncTimelineUI();
    return;
  }

  $('segHintText').style.display = 'none';
  list.innerHTML = state.segments
    .map(
      (s, i) => `
      <div class="seg-row">
        <span class="seg-info">
          <strong>片段 ${i + 1}</strong>：${formatPrecise(s.start)} → ${formatPrecise(s.end)}
          <span style="color:var(--amber);">（${formatPrecise(s.end - s.start)}）</span>
        </span>
        <div style="display:flex;gap:5px;">
          <button class="btn" data-seg-play="${i}" type="button" style="padding:4px 8px;font-size:12px;">▶ 試播</button>
          <button class="btn" data-seg-up="${i}" type="button" style="padding:4px 7px;font-size:12px;" ${i === 0 ? 'disabled' : ''}>↑</button>
          <button class="btn" data-seg-down="${i}" type="button" style="padding:4px 7px;font-size:12px;" ${i === state.segments.length - 1 ? 'disabled' : ''}>↓</button>
          <button class="btn danger" data-seg-del="${i}" type="button" style="padding:4px 8px;font-size:12px;">✕</button>
        </div>
      </div>
    `
    )
    .join('');

  list.querySelectorAll('[data-seg-play]').forEach((btn) => {
    btn.onclick = () => {
      const s = state.segments[Number(btn.dataset.segPlay)];
      if (!s) return;
      const media = getActiveMedia();
      state.previewingRange = true;
      state.previewRangeEnd = s.end;
      media.currentTime = s.start;
      media.play().catch(() => {});
    };
  });
  list.querySelectorAll('[data-seg-up]').forEach((btn) => {
    btn.onclick = () => {
      const i = Number(btn.dataset.segUp);
      if (i > 0) {
        [state.segments[i - 1], state.segments[i]] = [state.segments[i], state.segments[i - 1]];
        renderSegmentsList();
      }
    };
  });
  list.querySelectorAll('[data-seg-down]').forEach((btn) => {
    btn.onclick = () => {
      const i = Number(btn.dataset.segDown);
      if (i < state.segments.length - 1) {
        [state.segments[i + 1], state.segments[i]] = [state.segments[i], state.segments[i + 1]];
        renderSegmentsList();
      }
    };
  });
  list.querySelectorAll('[data-seg-del]').forEach((btn) => {
    btn.onclick = () => {
      state.segments.splice(Number(btn.dataset.segDel), 1);
      renderSegmentsList();
    };
  });

  syncTimelineUI();
  updateExportButtonLabel();
}

function setExportMode(mode) {
  state.exportMode = mode;
  document.querySelectorAll('#exportModes .mode-card').forEach((card) => {
    card.classList.toggle('active', card.dataset.mode === mode);
  });
  $('accurateWrap').style.display = mode === 'trim' && !state.isAudio ? 'block' : 'none';
  updateExportButtonLabel();
}

function updateExportButtonLabel() {
  const count = state.segments.length;
  const totalSec = count
    ? state.segments.reduce((acc, s) => acc + (s.end - s.start), 0)
    : Math.max(0, state.outTime - state.inTime);

  $('exportRunBtn').textContent =
    count > 1 ? `🧩 合併匯出 ${count} 段精華` : count === 1 ? '✂️ 匯出片段清單（1 段）' : '✂️ 開始匯出目前選取區';
  $('exportTargetHint').textContent = `預計輸出總長：${formatPrecise(totalSec)}`;
}

/* ---------- Export Execution ---------- */
async function runExport() {
  if (!state.file || state.busy) return;
  const segments = state.segments.length
    ? state.segments.map((s) => ({ start: s.start, end: s.end }))
    : [{ start: state.inTime, end: state.outTime }];

  if (segments.some((s) => s.end - s.start < 0.08)) {
    showToast('請確認起點與終點至少間隔 0.1 秒');
    return;
  }

  state.busy = true;
  $('exportRunBtn').disabled = true;
  $('resultCard').classList.remove('visible');
  const t0 = performance.now();

  try {
    let outBlob;
    let outExt;
    let outMime;

    if (state.exportMode === 'audio-wav-instant') {
      setProgress(35, '正在使用本機 Web Audio 毫秒精準裁切音軌…');
      outBlob = await trimAudioOfflineWav(state.file, segments);
      outExt = 'wav';
      outMime = 'audio/wav';
      setProgress(100, '完成！');
    } else {
      const worker = ensureWorker();
      const jobId = `job-${Date.now()}`;
      setProgress(10, state.ffmpegReady ? '正在傳入檔案給 FFmpeg…' : '首次執行，正在載入 FFmpeg 無損核心…');

      const res = await new Promise((resolve, reject) => {
        state.pendingJob = { jobId, resolve, reject };
        worker.postMessage({
          type: 'process',
          jobId,
          file: state.file,
          segments,
          mode: state.exportMode,
          accurate: $('accurateCheck').checked,
          isAudioInput: state.isAudio,
        });
      });

      outBlob = new Blob([res.buffer], { type: res.mime });
      outExt = res.ext;
      outMime = res.mime;
      setProgress(100, '無損剪輯完成 ✓');
    }

    const elapsedSec = ((performance.now() - t0) / 1000).toFixed(2);
    presentExportResult(outBlob, outExt, outMime, elapsedSec);
    showToast(`🎉 剪輯完成！耗時 ${elapsedSec} 秒`);
  } catch (err) {
    showToast(err?.message || '剪輯失敗，請重試');
  } finally {
    state.busy = false;
    $('exportRunBtn').disabled = false;
    hideProgressSoon();
  }
}

function presentExportResult(blob, ext, mime, elapsedSec) {
  if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
  state.resultUrl = URL.createObjectURL(blob);

  const baseName = (state.file?.name || 'clip').replace(/\.[^.]+$/, '');
  const outName = `${baseName}_快剪.${ext}`;
  state.resultFile = new File([blob], outName, { type: mime });

  const isAudioOut = mime.startsWith('audio/') || ['mp3', 'm4a', 'wav', 'aac', 'ogg'].includes(ext);
  const rv = $('resultVideo');
  const ra = $('resultAudio');
  rv.pause();
  ra.pause();

  if (isAudioOut) {
    rv.style.display = 'none';
    ra.style.display = 'block';
    ra.src = state.resultUrl;
  } else {
    ra.style.display = 'none';
    rv.style.display = 'block';
    rv.src = state.resultUrl;
  }

  $('resultStats').textContent = `${outName} · ${formatMB(blob.size)} · 耗時 ${elapsedSec} 秒`;
  const dl = $('resultDownloadLink');
  dl.href = state.resultUrl;
  dl.download = outName;

  $('resultCard').classList.add('visible');
  $('resultCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/* ---------- Bind Events ---------- */
function bindEvents() {
  const fileInput = $('mediaFileInput');
  const dropzone = $('dropzone');

  $('pickFileBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
  });
  $('changeFileBtn').addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('click', () => fileInput.click());

  fileInput.addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (f) loadMediaFile(f);
    e.target.value = '';
  });

  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    const f = e.dataTransfer.files?.[0];
    if (f) loadMediaFile(f);
  });

  $('loadDemoBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const demo = generateDemoAudioFile();
    loadMediaFile(demo);
    showToast('🎵 已載入 8 秒示範音檔！拉動滑桿就能直接試剪與合併');
  });

  // Preload FFmpeg manually
  $('preloadFfmpegBtn').addEventListener('click', () => {
    if (state.ffmpegReady) {
      showToast('⚡ FFmpeg 無損核心已經就緒（並已快取）');
      return;
    }
    const w = ensureWorker();
    w.postMessage({ type: 'preload' });
  });

  // Media events
  [$('previewVideo'), $('previewAudio')].forEach((m) => {
    m.addEventListener('timeupdate', updatePlayheadUI);
    m.addEventListener('play', updatePlayBtnUI);
    m.addEventListener('pause', updatePlayBtnUI);
    m.addEventListener('ended', updatePlayBtnUI);
  });

  // Dual sliders
  $('inSlider').addEventListener('input', (e) => {
    const val = (Number(e.target.value) / 1000) * state.duration;
    state.inTime = Math.max(0, Math.min(val, state.outTime - 0.1));
    getActiveMedia().currentTime = state.inTime;
    syncTimelineUI();
    updateExportButtonLabel();
  });

  $('outSlider').addEventListener('input', (e) => {
    const val = (Number(e.target.value) / 1000) * state.duration;
    state.outTime = Math.min(state.duration, Math.max(val, state.inTime + 0.1));
    getActiveMedia().currentTime = state.outTime;
    syncTimelineUI();
    updateExportButtonLabel();
  });

  // Transport & I/O buttons
  $('playPauseBtn').addEventListener('click', () => {
    const media = getActiveMedia();
    state.previewingRange = false;
    if (media.paused) media.play().catch(() => {});
    else media.pause();
  });

  $('previewRangeBtn').addEventListener('click', () => {
    const media = getActiveMedia();
    state.previewingRange = true;
    state.previewRangeEnd = state.outTime;
    media.currentTime = state.inTime;
    media.play().catch(() => {});
  });

  $('setInBtn').addEventListener('click', () => {
    const cur = getActiveMedia().currentTime || 0;
    state.inTime = Math.max(0, Math.min(cur, state.outTime - 0.1));
    syncTimelineUI();
    updateExportButtonLabel();
    showToast(`起點 IN 設為 ${formatPrecise(state.inTime)}`);
  });

  $('setOutBtn').addEventListener('click', () => {
    const cur = getActiveMedia().currentTime || 0;
    state.outTime = Math.min(state.duration, Math.max(cur, state.inTime + 0.1));
    syncTimelineUI();
    updateExportButtonLabel();
    showToast(`終點 OUT 設為 ${formatPrecise(state.outTime)}`);
  });

  $('addSegmentBtn').addEventListener('click', () => {
    if (state.outTime - state.inTime < 0.1) {
      showToast('選取區間太短，無法加入');
      return;
    }
    state.segments.push({
      id: `seg-${Date.now()}`,
      start: state.inTime,
      end: state.outTime,
    });
    renderSegmentsList();
    showToast(`🧩 已加入第 ${state.segments.length} 段精華片段`);
  });

  $('clearSegmentsBtn').addEventListener('click', () => {
    state.segments = [];
    renderSegmentsList();
    showToast('已清空精華片段清單');
  });

  // Fine-tune nudgers
  document.querySelectorAll('[data-nudge]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const which = btn.dataset.nudge;
      const delta = Number(btn.dataset.delta);
      if (which === 'in') {
        state.inTime = Math.max(0, Math.min(state.inTime + delta, state.outTime - 0.1));
        getActiveMedia().currentTime = state.inTime;
      } else {
        state.outTime = Math.min(state.duration, Math.max(state.outTime + delta, state.inTime + 0.1));
        getActiveMedia().currentTime = state.outTime;
      }
      syncTimelineUI();
      updateExportButtonLabel();
    });
  });

  // Export mode cards
  document.querySelectorAll('#exportModes .mode-card').forEach((card) => {
    card.addEventListener('click', () => setExportMode(card.dataset.mode));
  });

  $('exportRunBtn').addEventListener('click', runExport);

  $('resultShareBtn').addEventListener('click', async () => {
    if (!state.resultFile) return;
    if (navigator.canShare && navigator.canShare({ files: [state.resultFile] })) {
      try {
        await navigator.share({
          title: state.resultFile.name,
          files: [state.resultFile],
        });
        return;
      } catch {
        // user cancelled
      }
    }
    showToast('此瀏覽器不支援直接分享檔案，請點左側「⬇️ 下載儲存檔案」');
  });

  // Keyboard shortcuts (I, O, Space)
  window.addEventListener('keydown', (e) => {
    if (!state.file || ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
    if (e.code === 'Space') {
      e.preventDefault();
      $('playPauseBtn').click();
    } else if (e.key === 'i' || e.key === 'I') {
      $('setInBtn').click();
    } else if (e.key === 'o' || e.key === 'O') {
      $('setOutBtn').click();
    }
  });

  // PWA Install
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    $('pwaInstallBtn').style.display = 'inline-flex';
  });
  $('pwaInstallBtn').addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    await state.deferredInstallPrompt.userChoice;
    state.deferredInstallPrompt = null;
    $('pwaInstallBtn').style.display = 'none';
  });
}

function registerSW() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }
}

bindEvents();
registerSW();
