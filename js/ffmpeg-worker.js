/**
 * 同源單執行緒 FFmpeg.wasm Web Worker（支援 GitHub Pages，免 SharedArrayBuffer）
 * - 自動從 jsDelivr / unpkg 載入 @ffmpeg/core@0.12.10（單執行緒版）
 * - 自動存入 CacheStorage('quickcut-wasm-v1')，第二次開啟免重載、離線可用
 * - 優先使用 WORKERFS 掛載輸入檔減少手機記憶體佔用，不支援時自動降級為 FS.writeFile
 */

const WASM_CACHE = 'quickcut-wasm-v1';
const CDN_BASES = [
  'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm',
  'https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm',
];

let core = null;
let loaded = false;

function post(type, payload = {}) {
  self.postMessage({ type, ...payload });
}

async function fetchWithProgressAndCache(url, mime, onProgress) {
  let cache = null;
  try {
    if ('caches' in self) {
      cache = await caches.open(WASM_CACHE);
      const hit = await cache.match(url);
      if (hit) {
        const blob = await hit.blob();
        onProgress?.(blob.size, blob.size, true);
        return URL.createObjectURL(new Blob([blob], { type: mime }));
      }
    }
  } catch {
    // ignore cache read issues
  }

  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);

  const total = Number(resp.headers.get('content-length') || 0);
  if (resp.body && onProgress) {
    const reader = resp.body.getReader();
    const chunks = [];
    let received = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.byteLength;
      onProgress(received, total, false);
    }
    const blob = new Blob(chunks, { type: mime });
    try {
      if (cache) {
        await cache.put(url, new Response(blob, { headers: { 'Content-Type': mime } }));
      }
    } catch {
      // ignore quota error
    }
    return URL.createObjectURL(blob);
  }

  const blob = await resp.blob();
  try {
    if (cache) {
      await cache.put(url, new Response(blob, { headers: { 'Content-Type': mime } }));
    }
  } catch {
    // ignore
  }
  return URL.createObjectURL(new Blob([blob], { type: mime }));
}

async function ensureCoreLoaded() {
  if (loaded && core) return core;

  let lastErr = null;
  for (const base of CDN_BASES) {
    try {
      post('load-progress', { pct: 5, text: '正在準備 FFmpeg 無損核心…' });
      const coreJsUrl = await fetchWithProgressAndCache(`${base}/ffmpeg-core.js`, 'text/javascript');
      post('load-progress', { pct: 15, text: '正在下載 FFmpeg 引擎（首次約 31 MB，之後會快取）…' });

      const wasmUrl = await fetchWithProgressAndCache(
        `${base}/ffmpeg-core.wasm`,
        'application/wasm',
        (received, total, fromCache) => {
          if (fromCache) {
            post('load-progress', { pct: 92, text: '已從本機快取秒載 FFmpeg 引擎…' });
            return;
          }
          const mb = (received / 1048576).toFixed(1);
          const totMb = total ? (total / 1048576).toFixed(1) : '31.0';
          const pct = total ? Math.min(92, Math.round(15 + (received / total) * 75)) : 50;
          post('load-progress', { pct, text: `正在下載 FFmpeg 引擎：${mb} / ${totMb} MB…` });
        }
      );

      post('load-progress', { pct: 95, text: '正在啟動 WebAssembly 核心…' });
      const mod = await import(coreJsUrl);
      const createFFmpegCore = mod.default || mod.createFFmpegCore;
      if (typeof createFFmpegCore !== 'function') {
        throw new Error('FFmpeg core module format unexpected');
      }

      core = await createFFmpegCore({
        locateFile: (path) => (path.endsWith('.wasm') ? wasmUrl : path),
      });

      core.setLogger?.(({ message }) => {
        if (message) post('log', { message });
      });
      core.setProgress?.(({ progress }) => {
        if (Number.isFinite(progress)) {
          post('exec-progress', { pct: Math.max(0, Math.min(100, Math.round(progress * 100))) });
        }
      });

      loaded = true;
      post('load-progress', { pct: 100, text: 'FFmpeg 無損核心就緒 ✓' });
      return core;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('無法載入 FFmpeg 核心，請確認網路連線');
}

function safeUnlink(fs, path) {
  try {
    fs.unlink(path);
  } catch {
    // ignore
  }
}

function safeUnmount(fs, dir) {
  try {
    fs.unmount(dir);
  } catch {
    // ignore
  }
}

function formatSec(sec) {
  return Number(sec).toFixed(3);
}

function getExt(filename, fallback = 'mp4') {
  const m = (filename || '').toLowerCase().match(/\.([a-z0-9]{2,5})$/);
  return m ? m[1] : fallback;
}

async function mountInputFile(fs, file, ext) {
  // Prefer WORKERFS to avoid copying large videos into WASM heap RAM
  if (fs.filesystems?.WORKERFS) {
    try {
      try {
        fs.mkdir('/in');
      } catch {
        // already exists
      }
      safeUnmount(fs, '/in');
      fs.mount(fs.filesystems.WORKERFS, { files: [file] }, '/in');
      return { inputPath: `/in/${file.name}`, mounted: true };
    } catch {
      // fall through to writeFile
    }
  }
  const inputPath = `/input.${ext}`;
  const buf = new Uint8Array(await file.arrayBuffer());
  fs.writeFile(inputPath, buf);
  return { inputPath, mounted: false };
}

function runExec(args) {
  const code = core.exec(...args);
  if (code !== 0) {
    throw new Error(`FFmpeg 處理失敗（錯誤碼 ${code}），請嘗試切換「精準重編碼」或更換格式`);
  }
}

async function handleProcessJob(data) {
  const { jobId, file, segments, mode, accurate, isAudioInput } = data;
  await ensureCoreLoaded();

  const fs = core.FS;
  const inExt = getExt(file.name, isAudioInput ? 'mp3' : 'mp4');
  const { inputPath, mounted } = await mountInputFile(fs, file, inExt);
  const cleanupFiles = [];

  try {
    // Determine output extension & mime
    let outExt = inExt;
    let outMime = file.type || 'video/mp4';

    if (mode === 'audio-mp3') {
      outExt = 'mp3';
      outMime = 'audio/mpeg';
    } else if (mode === 'audio-copy') {
      outExt = inExt === 'mp3' ? 'mp3' : 'm4a';
      outMime = outExt === 'mp3' ? 'audio/mpeg' : 'audio/mp4';
    } else if (mode === 'audio-wav') {
      outExt = 'wav';
      outMime = 'audio/wav';
    } else if (mode === 'trim' || mode === 'merge') {
      if (isAudioInput) {
        outExt = inExt;
        outMime = file.type || 'audio/mpeg';
      } else if (accurate) {
        outExt = 'mp4';
        outMime = 'video/mp4';
      }
    }

    const outPath = `/output.${outExt}`;
    cleanupFiles.push(outPath);

    if (segments.length === 1) {
      const seg = segments[0];
      post('status', { text: mode.startsWith('audio-') ? '正在抽取並裁切音檔…' : accurate ? '正在精準影格剪輯中…' : '正在執行無損極速裁切…' });

      const args = ['-ss', formatSec(seg.start), '-to', formatSec(seg.end), '-i', inputPath];

      if (mode === 'audio-mp3') {
        args.push('-vn', '-c:a', 'libmp3lame', '-b:a', '192k', '-y', outPath);
      } else if (mode === 'audio-copy') {
        args.push('-vn', '-c:a', 'copy', '-y', outPath);
      } else if (mode === 'audio-wav') {
        args.push('-vn', '-c:a', 'pcm_s16le', '-y', outPath);
      } else if (accurate && !isAudioInput) {
        args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '22', '-c:a', 'aac', '-movflags', '+faststart', '-y', outPath);
      } else {
        args.push('-c', 'copy', '-avoid_negative_ts', 'make_zero', '-y', outPath);
      }
      runExec(args);
    } else {
      // Multi-segment lossless cut & merge!
      const listLines = [];
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        post('status', { text: `正在擷取第 ${i + 1} / ${segments.length} 段精華…` });
        const segPath = `/seg_${i}.${outExt}`;
        cleanupFiles.push(segPath);
        listLines.push(`file '${segPath}'`);

        const segArgs = ['-ss', formatSec(seg.start), '-to', formatSec(seg.end), '-i', inputPath];
        if (mode === 'audio-mp3') {
          segArgs.push('-vn', '-c:a', 'libmp3lame', '-b:a', '192k', '-y', segPath);
        } else if (mode === 'audio-copy') {
          segArgs.push('-vn', '-c:a', 'copy', '-y', segPath);
        } else if (mode === 'audio-wav') {
          segArgs.push('-vn', '-c:a', 'pcm_s16le', '-y', segPath);
        } else if (accurate && !isAudioInput) {
          segArgs.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '22', '-c:a', 'aac', '-y', segPath);
        } else {
          segArgs.push('-c', 'copy', '-avoid_negative_ts', 'make_zero', '-y', segPath);
        }
        runExec(segArgs);
      }

      post('status', { text: `正在無損合併 ${segments.length} 段精華…` });
      const concatPath = '/concat.txt';
      cleanupFiles.push(concatPath);
      fs.writeFile(concatPath, new TextEncoder().encode(listLines.join('\n')));
      runExec(['-f', 'concat', '-safe', '0', '-i', concatPath, '-c', 'copy', '-y', outPath]);
    }

    const outData = fs.readFile(outPath);
    const outBuffer = outData.buffer.slice(outData.byteOffset, outData.byteOffset + outData.byteLength);
    post(
      'done',
      {
        jobId,
        buffer: outBuffer,
        mime: outMime,
        ext: outExt,
      }
    );
  } finally {
    for (const p of cleanupFiles) safeUnlink(fs, p);
    if (mounted) safeUnmount(fs, '/in');
    else safeUnlink(fs, inputPath);
    try {
      core.reset?.();
    } catch {
      // ignore
    }
  }
}

self.onmessage = async (evt) => {
  const msg = evt.data;
  try {
    if (msg.type === 'preload') {
      await ensureCoreLoaded();
      post('ready');
    } else if (msg.type === 'process') {
      await handleProcessJob(msg);
    }
  } catch (err) {
    post('error', {
      jobId: msg.jobId,
      message: err?.message || '處理過程發生錯誤',
    });
  }
};
