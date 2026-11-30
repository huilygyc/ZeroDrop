import fs from 'node:fs';
import path from 'node:path';

const srcDir = path.resolve('node_modules/@ffmpeg/core/dist/esm');
const destDir = path.resolve('android/app/src/main/assets/public/ffmpeg');

fs.mkdirSync(destDir, { recursive: true });
for (const file of ['ffmpeg-core.js', 'ffmpeg-core.wasm']) {
  const from = path.join(srcDir, file);
  const to = path.join(destDir, file);
  if (fs.existsSync(from)) {
    fs.copyFileSync(from, to);
  }
}
console.log('[ZeroDrop] Bundled offline @ffmpeg/core into Android assets.');
