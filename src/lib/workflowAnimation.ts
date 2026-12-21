// Read headers and skip image data instead of decoding every queued image again.
function readPart(file: File, start: number, size: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file.slice(start, start + size));
  });
}

function ascii(bytes: Uint8Array, start: number, size: number) {
  return String.fromCharCode(...bytes.subarray(start, start + size));
}

async function animatedGif(file: File, data: Uint8Array) {
  let offset = 0;
  let pos = 13;
  let frames = 0;
  async function byte() {
    if (pos >= file.size) throw Error('GIF_EOF');
    if (pos >= offset + data.length) {
      offset = pos;
      data = await readPart(file, pos, 65536);
    }
    return data[pos++ - offset];
  }
  const palette = (flags: number) => (flags & 128) ? 6 << (flags & 7) : 0;
  pos += palette(data[10]);
  while (pos < file.size) {
    const tag = await byte();
    if (tag === 0x3b) return false;
    if (tag === 0x00) continue;
    if (tag === 0x2c) {
      if (++frames > 1) return true;
      pos += 8;
      const flags = await byte();
      pos += palette(flags) + 1;
    } else if (tag === 0x21) pos++;
    else return true;
    for (let n = await byte(); n; n = await byte()) pos += n;
  }
  return true;
}

// AVIF sequences can declare avis as the major brand or in compatible brands.
// Ignore the minor version and never search compressed pixel data for brand names.
function isImageSequence(data: Uint8Array): boolean {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const end = view.getUint32(0);
  // Nonstandard or incomplete ftyp boxes cannot safely be treated as still images.
  if (end < 16 || end > data.length || end % 4 !== 0) return true;
  for (let i = 8; i < end; i += 4) {
    if (i === 12) continue;
    const brand = ascii(data, i, 4);
    if (brand === 'avis' || brand === 'msf1') return true;
  }
  return false;
}

export async function hasAnimation(file: File): Promise<boolean> {
  try {
    let data = await readPart(file, 0, 4096);
    if (ascii(data, 4, 4) === 'ftyp') return isImageSequence(data);
    if (ascii(data, 0, 3) === 'GIF') return await animatedGif(file, data);
    if (ascii(data, 8, 4) === 'WEBP') {
      if (ascii(data, 12, 4) !== 'VP8X') return false;
      if (data.length <= 20) return true;
      return !!(data[20] & 2);
    }
    if (ascii(data, 1, 3) !== 'PNG') return false;
    if (file.size < 33) return true;
    let offset = 0;
    let pos = 8;
    while (pos + 8 <= file.size) {
      if (pos + 8 > offset + data.length) {
        offset = pos;
        data = await readPart(file, pos, 4096);
      }
      const i = pos - offset;
      if (i + 8 > data.length) return true;
      const tag = ascii(data, i + 4, 4);
      if (tag === 'acTL') return true;
      if (tag === 'IDAT' || tag === 'IEND') return false;
      const len = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(i);
      if (pos + 12 + len > file.size) return true;
      pos += 12 + len;
    }
    return true;
  } catch {
    // If the header is unreadable, require consent before flattening.
    return true;
  }
}
