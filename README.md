# 手機迷你版無損快剪 PWA（影片修頭尾・多段合併・抽音檔）

免安裝、免費（\$0）、檔案**完全在手機本機處理不上傳**的行動版無損快剪工具！

## 核心功能
- **✂️ 無損修剪頭尾（FFmpeg `-c copy`）**：雙滑桿＋`I`/`O` 快捷鍵設起終點＋`±0.1s` 微調＋試播確認。
- **🧩 多段精華合併**：從一支比賽或表演影片擷取多段精華，直接無損合併成一支影片。
- **🎵 影片一鍵抽純音檔**：支援轉 **MP3 (192k)**（可直接上傳《旅人停泊的歌》）、無損抽 **M4A** 原音軌，以及免下載引擎即可 **0.3 秒完成的純離線 WAV 極速裁音**！
- **🔒 支援 GitHub Pages 免 SharedArrayBuffer**：採用同源單執行緒 FFmpeg.wasm Worker，首次載入後自動快取至瀏覽器。

## 部署到 GitHub Pages（3 分鐘上線）
1. 建立公開儲存庫 **`pe-quick-cut`**，上傳本資料夾內所有檔案並 Commit。
2. 到 **Settings → Pages** 選 Branch `main`、`/ (root)` 按 Save，1 分鐘後上線：`https://jeatpei.github.io/pe-quick-cut/`。
