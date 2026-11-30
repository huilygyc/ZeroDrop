import fs from 'node:fs';
import path from 'node:path';

// 1. Bundle offline @ffmpeg/core into Android assets
const ffSrcDir = path.resolve('node_modules/@ffmpeg/core/dist/esm');
const ffDestDir = path.resolve('android/app/src/main/assets/public/ffmpeg');
fs.mkdirSync(ffDestDir, { recursive: true });
for (const file of ['ffmpeg-core.js', 'ffmpeg-core.wasm']) {
  const from = path.join(ffSrcDir, file);
  const to = path.join(ffDestDir, file);
  if (fs.existsSync(from)) fs.copyFileSync(from, to);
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

console.log('[ZeroDrop] Bundled offline @ffmpeg/core and PP-OCRv4 models into Android assets.');
