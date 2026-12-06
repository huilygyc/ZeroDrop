import fs from 'node:fs';
import path from 'node:path';

// 1. Bundle offline @ffmpeg/core (both ESM and UMD classic worker for Android 7-9) into Android assets
const ffEsmDir = path.resolve('node_modules/@ffmpeg/core/dist/esm');
const ffUmdDir = path.resolve('node_modules/@ffmpeg/core/dist/umd');
const ffDestDir = path.resolve('android/app/src/main/assets/public/ffmpeg');
fs.mkdirSync(ffDestDir, { recursive: true });
for (const file of ['ffmpeg-core.js', 'ffmpeg-core.wasm']) {
  const from = path.join(ffEsmDir, file);
  const to = path.join(ffDestDir, file);
  if (fs.existsSync(from)) fs.copyFileSync(from, to);
}
const umdJs = path.join(ffUmdDir, 'ffmpeg-core.js');
if (fs.existsSync(umdJs)) {
  fs.copyFileSync(umdJs, path.join(ffDestDir, 'ffmpeg-core-umd.js'));
}

// 2. Bundle offline PaddleOCR PP-OCRv4 models into Android assets
const ocrSrcDir = path.resolve('node_modules/@gutenye/ocr-models/assets');
const ocrDestDir = path.resolve('android/app/src/main/assets/public/ocr');
fs.mkdirSync(ocrDestDir, { recursive: true });
for (const file of [
  'ch_PP-OCRv4_det_infer.onnx',
  'ch_PP-OCRv4_rec_infer.onnx',
  'ppocr_keys_v1.txt',
]) {
  const from = path.join(ocrSrcDir, file);
  const to = path.join(ocrDestDir, file);
  if (fs.existsSync(from)) fs.copyFileSync(from, to);
}

// 3. Bundle non-SIMD classic Tesseract.js worker & LSTM core for Android 7-9 WebViews without WASM SIMD
const tessDestDir = path.resolve('android/app/src/main/assets/public/tesseract');
fs.mkdirSync(tessDestDir, { recursive: true });
const tessCopies = [
  [path.resolve('node_modules/tesseract.js/dist/worker.min.js'), 'worker.min.js'],
  [path.resolve('node_modules/tesseract.js-core/tesseract-core-lstm.wasm.js'), 'tesseract-core-lstm.wasm.js'],
  [path.resolve('node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js'), 'tesseract-core-simd-lstm.wasm.js'],
];
for (const [from, destName] of tessCopies) {
  if (fs.existsSync(from)) {
    fs.copyFileSync(from, path.join(tessDestDir, destName));
  }
}

console.log('[ZeroDrop] Bundled offline @ffmpeg/core (ESM+UMD), PP-OCRv4, and Android 7-9 non-SIMD Tesseract core.');
