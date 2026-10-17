# 第三方程式庫

Chrome 擴充功能不能從網路載入程式碼，所以語音辨識需要的程式庫直接放在這裡。

| 檔案 | 來源 | 版本 | 授權 |
|---|---|---|---|
| `transformers.min.js` | [@huggingface/transformers](https://github.com/huggingface/transformers.js) | 3.8.1 | Apache-2.0（見 `LICENSE-transformers.txt`） |
| `ort-wasm-simd-threaded.jsep.mjs`、`ort-wasm-simd-threaded.jsep.wasm` | [onnxruntime-web](https://github.com/microsoft/onnxruntime) | 1.22.0-dev.20250409-89f8206ba4 | MIT（© Microsoft Corporation） |

更新方式：`npm i @huggingface/transformers@3`，再從 `node_modules/@huggingface/transformers/dist/` 和 `node_modules/onnxruntime-web/dist/` 複製上面三個檔案。

Whisper 模型本身不放在這裡：第一次使用時會從 Hugging Face 下載，之後存在瀏覽器快取。
