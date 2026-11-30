/**
 * 100% lossless binary EXIF / GPS / XMP / IPTC / PNG-text metadata scrubber.
 * Removes identifying camera, location, software, and timestamp segments
 * without re-encoding pixels (JPEG/PNG) and falls back cleanly to Canvas for other formats.
 */

export interface ScrubResult {
  blob: Blob;
  lossless: boolean;
  removedBytes: number;
  removedSegments: string[];
}

const ICC_SIGNATURE = [0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00]; // "ICC_PROFILE\0"

function hasIccProfileHeader(bytes: Uint8Array, start: number): boolean {
  if (start + ICC_SIGNATURE.length > bytes.length) return false;
  for (let i = 0; i < ICC_SIGNATURE.length; i++) {
    if (bytes[start + i] !== ICC_SIGNATURE[i]) return false;
  }
  return true;
}

/**
 * Strips EXIF (APP1), XMP (APP1), IPTC/Photoshop (APP13), non-ICC APP2,
 * APP3-APP15, and COM comments from JPEG while preserving exact compressed image scans
 * and ICC color profiles (zero quality loss).
 */
export function stripJpegMetadataLossless(bytes: Uint8Array): ScrubResult | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }

  const keptParts: Uint8Array[] = [bytes.subarray(0, 2)];
  const removedSegments: string[] = [];
  let offset = 2;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) {
      // Unexpected framing — bail out safely to fallback
      return null;
    }

    // Skip fill bytes 0xFF
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset++;
    }
    if (offset >= bytes.length) break;

    const marker = bytes[offset];
    const markerStart = offset - 1;
    offset++;

    // Start of Scan (SOS, 0xDA) or End of Image (EOI, 0xD9): copy remainder verbatim
    if (marker === 0xda || marker === 0xd9) {
      keptParts.push(bytes.subarray(markerStart));
      break;
    }

    // Standalone markers without length (RST0..RST7, TEM)
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      keptParts.push(bytes.subarray(markerStart, offset));
      continue;
    }

    if (offset + 2 > bytes.length) return null;
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLen < 2 || offset + segLen > bytes.length) return null;

    const segEnd = offset + segLen;
    const payloadStart = offset + 2;

    // Strip APP1 (EXIF/XMP), APP3-APP15 (IPTC/Adobe/etc.), COM (0xFE), and non-ICC APP2
    let shouldStrip = false;
    if (marker === 0xe1) {
      shouldStrip = true;
      removedSegments.push('APP1 (EXIF/XMP)');
    } else if (marker === 0xe2) {
      if (!hasIccProfileHeader(bytes, payloadStart)) {
        shouldStrip = true;
        removedSegments.push('APP2 (Metadata)');
      }
    } else if (marker >= 0xe3 && marker <= 0xef) {
      shouldStrip = true;
      removedSegments.push(`APP${marker - 0xe0}`);
    } else if (marker === 0xfe) {
      shouldStrip = true;
      removedSegments.push('COM (Comment)');
    }

    if (!shouldStrip) {
      keptParts.push(bytes.subarray(markerStart, segEnd));
    }

    offset = segEnd;
  }

  const totalLen = keptParts.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of keptParts) {
    out.set(part, pos);
    pos += part.byteLength;
  }

  return {
    blob: new Blob([out], { type: 'image/jpeg' }),
    lossless: true,
    removedBytes: Math.max(0, bytes.byteLength - out.byteLength),
    removedSegments: Array.from(new Set(removedSegments)),
  };
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const STRIP_PNG_CHUNKS = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME']);

/**
 * Strips eXIf, tEXt, iTXt, zTXt, and tIME chunks from PNG binary
 * while preserving all pixel IDAT and color-space chunks bit-for-bit losslessly.
 */
export function stripPngMetadataLossless(bytes: Uint8Array): ScrubResult | null {
  if (bytes.length < 8) return null;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIG[i]) return null;
  }

  const keptParts: Uint8Array[] = [bytes.subarray(0, 8)];
  const removedSegments: string[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;

  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > bytes.length) return null;

    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7]
    );

    if (STRIP_PNG_CHUNKS.has(type)) {
      removedSegments.push(`PNG ${type}`);
    } else {
      keptParts.push(bytes.subarray(offset, chunkEnd));
    }

    offset = chunkEnd;
    if (type === 'IEND') break;
  }

  const totalLen = keptParts.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of keptParts) {
    out.set(part, pos);
    pos += part.byteLength;
  }

  return {
    blob: new Blob([out], { type: 'image/png' }),
    lossless: true,
    removedBytes: Math.max(0, bytes.byteLength - out.byteLength),
    removedSegments: Array.from(new Set(removedSegments)),
  };
}

export async function scrubImageMetadata(file: File): Promise<ScrubResult> {
  const bytes = new Uint8Array(await file.arrayBuffer());

  if (file.type === 'image/jpeg' || /\.jpe?g$/i.test(file.name)) {
    const jpegRes = stripJpegMetadataLossless(bytes);
    if (jpegRes) return jpegRes;
  }

  if (file.type === 'image/png' || /\.png$/i.test(file.name)) {
    const pngRes = stripPngMetadataLossless(bytes);
    if (pngRes) return pngRes;
  }

  // Fallback (WebP / AVIF / BMP): clean Canvas re-encode strips all EXIF/XMP/GPS containers
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap.close();
    throw new Error('Canvas 2D context unavailable');
  }
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();

  const outMime = file.type === 'image/webp' ? 'image/webp' : 'image/png';
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Failed to scrub image via Canvas'))),
      outMime,
      0.95
    );
  });

  return {
    blob,
    lossless: false,
    removedBytes: Math.max(0, file.size - blob.size),
    removedSegments: ['Container Metadata (Re-encoded)'],
  };
}
