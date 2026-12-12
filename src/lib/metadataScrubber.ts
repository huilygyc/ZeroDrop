/**
 * 100% lossless binary EXIF / GPS / XMP / IPTC / PNG-text metadata scrubber.
 * Removes identifying camera, location, software, and timestamp segments
 * without re-encoding pixels (upright JPEG/PNG), preserves Adobe APP14 color transform
 * & ICC profiles, bakes EXIF Orientation (>1) cleanly so portrait photos never rotate sideways,
 * and falls back cleanly to Canvas for other formats.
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
 * Reads the JPEG EXIF Orientation tag (0x0112) from raw JPEG bytes without external libraries.
 * Returns 1 (upright / no EXIF) or 2..8 when rotated/mirrored by a smartphone camera.
 */
export function readJpegExifOrientation(bytes: Uint8Array): number {
  if (bytes.length < 12 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;

  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) break;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9) break;
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
    if (offset + 2 > bytes.length) break;
    const segLen = view.getUint16(offset, false);
    if (segLen < 2 || offset + segLen > bytes.length) break;

    if (marker === 0xe1 && segLen >= 16) {
      const p = offset + 2;
      // "Exif\0\0"
      if (
        bytes[p] === 0x45 &&
        bytes[p + 1] === 0x78 &&
        bytes[p + 2] === 0x69 &&
        bytes[p + 3] === 0x66 &&
        bytes[p + 4] === 0x00 &&
        bytes[p + 5] === 0x00
      ) {
        const tiffStart = p + 6;
        if (tiffStart + 8 <= offset + segLen) {
          const little = bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49;
          const big = bytes[tiffStart] === 0x4d && bytes[tiffStart + 1] === 0x4d;
          if (little || big) {
            const ifdOffset = view.getUint32(tiffStart + 4, little);
            const ifdStart = tiffStart + ifdOffset;
            if (ifdStart + 2 <= offset + segLen) {
              const entries = view.getUint16(ifdStart, little);
              for (let i = 0; i < entries; i++) {
                const entryPos = ifdStart + 2 + i * 12;
                if (entryPos + 12 > offset + segLen) break;
                const tag = view.getUint16(entryPos, little);
                if (tag === 0x0112) {
                  const val = view.getUint16(entryPos + 8, little);
                  return val >= 1 && val <= 8 ? val : 1;
                }
              }
            }
          }
        }
      }
    }
    offset += segLen;
  }
  return 1;
}

/**
 * Strips EXIF (APP1), XMP (APP1), IPTC/Photoshop (APP13), non-ICC APP2,
 * APP3-APP15 (excluding APP14 Adobe Color Transform!), and COM comments from JPEG
 * while preserving exact compressed image scans and color profiles (zero quality loss).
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
      return null;
    }

    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset++;
    }
    if (offset >= bytes.length) break;

    const marker = bytes[offset];
    const markerStart = offset - 1;
    offset++;

    if (marker === 0xda || marker === 0xd9) {
      keptParts.push(bytes.subarray(markerStart));
      break;
    }

    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      keptParts.push(bytes.subarray(markerStart, offset));
      continue;
    }

    if (offset + 2 > bytes.length) return null;
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLen < 2 || offset + segLen > bytes.length) return null;

    const segEnd = offset + segLen;
    const payloadStart = offset + 2;

    // Strip APP1 (EXIF/XMP), APP3-APP15 EXCEPT APP14 (0xEE Adobe Color Transform for CMYK/YCCK!), COM, non-ICC APP2
    let shouldStrip = false;
    if (marker === 0xe1) {
      shouldStrip = true;
      removedSegments.push('APP1 (EXIF/XMP)');
    } else if (marker === 0xe2) {
      if (!hasIccProfileHeader(bytes, payloadStart)) {
        shouldStrip = true;
        removedSegments.push('APP2 (Metadata)');
      }
    } else if (marker >= 0xe3 && marker <= 0xef && marker !== 0xee) {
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
  const isJpeg = file.type === 'image/jpeg' || /\.jpe?g$/i.test(file.name);
  const isPng = file.type === 'image/png' || /\.png$/i.test(file.name);

  if (isJpeg) {
    // Only do raw binary strip when EXIF Orientation === 1 (upright);
    // portrait/rotated smartphone JPEGs (orientation 2..8) must bake rotation into pixels before dropping EXIF!
    const orientation = readJpegExifOrientation(bytes);
    if (orientation === 1) {
      const jpegRes = stripJpegMetadataLossless(bytes);
      if (jpegRes) return jpegRes;
    }
  }

  if (isPng) {
    const pngRes = stripPngMetadataLossless(bytes);
    if (pngRes) return pngRes;
  }

  // Fallback (Rotated JPEG / WebP / AVIF / BMP): clean Canvas re-encode bakes orientation & strips all EXIF/XMP/GPS
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas 2D context unavailable');
    }
    if (isJpeg) {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(bitmap, 0, 0);

    const outMime = isJpeg
      ? 'image/jpeg'
      : file.type === 'image/webp'
        ? 'image/webp'
        : 'image/png';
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
      removedSegments: isJpeg
        ? ['EXIF/XMP/GPS (Orientation Baked)']
        : ['Container Metadata (Re-encoded)'],
    };
  } finally {
    bitmap.close();
    canvas.width = 0;
    canvas.height = 0;
  }
}
