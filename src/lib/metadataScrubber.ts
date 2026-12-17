/**
 * 100% lossless binary EXIF / GPS / XMP / IPTC / C2PA / AIGC / PNG-text / WebP-RIFF scrubber.
 * Removes identifying camera, location, AI prompt/workflow, C2PA provenance, software,
 * and timestamp segments without re-encoding pixels (PNG, upright JPEG, and WebP),
 * preserves ICC color profiles & Adobe APP14 color transform, bakes JPEG EXIF Orientation (>1)
 * cleanly so portrait photos never rotate sideways, and falls back to Canvas for other formats.
 */

export type DetectedImageFormat = 'png' | 'jpeg' | 'webp' | 'avif' | 'other';

export interface ScrubResult {
  blob: Blob;
  format: DetectedImageFormat;
  lossless: boolean;
  removedBytes: number;
  removedSegments: string[];
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const ICC_SIGNATURE = [0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00]; // "ICC_PROFILE\0"
const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]; // "Exif\0\0"
const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/';
const XMP_EXT_HEADER = 'http://ns.adobe.com/xmp/extension/';

const STRIP_PNG_CHUNKS = new Set([
  'eXIf',
  'tEXt',
  'iTXt',
  'zTXt',
  'tIME',
  'caBX', // C2PA Content Credentials JUMBF box in PNG
  'c2pa', // Non-standard lowercase C2PA alias
  'dSIG', // PNG Digital Signature
]);

const KEEP_WEBP_CHUNKS = new Set([
  'VP8 ',
  'VP8L',
  'VP8X',
  'ICCP',
  'ALPH',
  'ANIM',
  'ANMF',
]);

function matchBytesAt(bytes: Uint8Array, start: number, sig: number[]): boolean {
  if (start + sig.length > bytes.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (bytes[start + i] !== sig[i]) return false;
  }
  return true;
}

function readAscii(bytes: Uint8Array, start: number, maxLen: number): string {
  const end = Math.min(bytes.length, start + maxLen);
  let out = '';
  for (let i = start; i < end; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

export function detectImageFormat(
  bytes: Uint8Array,
  mime = '',
  filename = ''
): DetectedImageFormat {
  if (bytes.length >= 8 && matchBytesAt(bytes, 0, PNG_SIG)) {
    return 'png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpeg';
  }
  if (
    bytes.length >= 12 &&
    readAscii(bytes, 0, 4) === 'RIFF' &&
    readAscii(bytes, 8, 4) === 'WEBP'
  ) {
    return 'webp';
  }
  if (bytes.length >= 12 && readAscii(bytes, 4, 4) === 'ftyp') {
    const brand = readAscii(bytes, 8, 4).toLowerCase();
    if (brand === 'avif' || brand === 'avis' || brand === 'mif1') {
      return 'avif';
    }
  }

  const m = mime.toLowerCase();
  if (m === 'image/png' || /\.png$/i.test(filename)) return 'png';
  if (m === 'image/jpeg' || /\.jpe?g$/i.test(filename)) return 'jpeg';
  if (m === 'image/webp' || /\.webp$/i.test(filename)) return 'webp';
  if (m === 'image/avif' || /\.avif$/i.test(filename)) return 'avif';
  return 'other';
}

function hasIccProfileHeader(bytes: Uint8Array, start: number): boolean {
  return matchBytesAt(bytes, start, ICC_SIGNATURE);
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
      if (matchBytesAt(bytes, p, EXIF_HEADER)) {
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
 * Strips EXIF (APP1), XMP (APP1), C2PA/JUMBF (APP11), IPTC/Photoshop (APP13), non-ICC APP2,
 * APP3-APP15 (excluding APP14 Adobe Color Transform!), COM comments, and trailing bytes after EOI
 * from JPEG while preserving exact compressed image scans and ICC color profiles (zero quality loss).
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

    const markerStart = offset;
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset++;
    }
    if (offset >= bytes.length) break;

    const marker = bytes[offset++];

    if (marker === 0xd9) {
      keptParts.push(bytes.subarray(markerStart, offset));
      if (offset < bytes.length) {
        removedSegments.push('JPEG Trailing Data');
      }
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

    if (marker === 0xda) {
      // Start Of Scan (SOS): preserve header + exact entropy-coded bitstream, then continue to handle
      // progressive multi-scan JPEGs and cleanly trim any metadata appended after EOI (0xFFD9).
      let scanPos = segEnd;
      let nextMarkerOffset = -1;
      while (scanPos < bytes.length) {
        if (bytes[scanPos] !== 0xff) {
          scanPos++;
          continue;
        }
        const ffPos = scanPos;
        while (scanPos < bytes.length && bytes[scanPos] === 0xff) {
          scanPos++;
        }
        if (scanPos >= bytes.length) break;
        const code = bytes[scanPos];
        if (code === 0x00 || (code >= 0xd0 && code <= 0xd7)) {
          scanPos++;
          continue;
        }
        nextMarkerOffset = ffPos;
        break;
      }

      if (nextMarkerOffset === -1) {
        keptParts.push(bytes.subarray(markerStart));
        break;
      }

      keptParts.push(bytes.subarray(markerStart, nextMarkerOffset));
      offset = nextMarkerOffset;
      continue;
    }

    const payloadStart = offset + 2;
    const payloadLen = segEnd - payloadStart;

    // Strip APP1 (EXIF/XMP), APP3-APP15 EXCEPT APP14 (0xEE Adobe Color Transform for CMYK/YCCK!), COM, non-ICC APP2
    let shouldStrip = false;
    if (marker === 0xe1) {
      shouldStrip = true;
      const head = readAscii(bytes, payloadStart, Math.min(40, payloadLen));
      if (matchBytesAt(bytes, payloadStart, EXIF_HEADER)) {
        removedSegments.push('APP1 (EXIF)');
      } else if (head.startsWith(XMP_HEADER) || head.startsWith(XMP_EXT_HEADER)) {
        removedSegments.push('APP1 (XMP)');
      } else {
        removedSegments.push('APP1 (Metadata)');
      }
    } else if (marker === 0xe2) {
      if (!hasIccProfileHeader(bytes, payloadStart)) {
        shouldStrip = true;
        removedSegments.push('APP2 (Metadata)');
      }
    } else if (marker >= 0xe3 && marker <= 0xef && marker !== 0xee) {
      shouldStrip = true;
      if (marker === 0xeb) {
        const probe = readAscii(bytes, payloadStart, Math.min(64, payloadLen));
        if (probe.includes('jumb') || probe.includes('c2pa') || probe.startsWith('JP')) {
          removedSegments.push('APP11 (C2PA / JUMBF)');
        } else {
          removedSegments.push('APP11');
        }
      } else if (marker === 0xed) {
        removedSegments.push('APP13 (IPTC / Photoshop)');
      } else {
        removedSegments.push(`APP${marker - 0xe0}`);
      }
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
    format: 'jpeg',
    lossless: true,
    removedBytes: Math.max(0, bytes.byteLength - out.byteLength),
    removedSegments: Array.from(new Set(removedSegments)),
  };
}

/**
 * Strips eXIf, tEXt, iTXt, zTXt, tIME, caBX (C2PA), dSIG, and post-IEND trailing data from PNG
 * while preserving all pixel IDAT, APNG, and ICC/color-space chunks bit-for-bit losslessly.
 */
export function stripPngMetadataLossless(bytes: Uint8Array): ScrubResult | null {
  if (bytes.length < 8 || !matchBytesAt(bytes, 0, PNG_SIG)) return null;

  const keptParts: Uint8Array[] = [bytes.subarray(0, 8)];
  const removedSegments: string[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let sawIend = false;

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
      removedSegments.push(type === 'caBX' || type === 'c2pa' ? `PNG ${type} (C2PA)` : `PNG ${type}`);
    } else {
      keptParts.push(bytes.subarray(offset, chunkEnd));
    }

    offset = chunkEnd;
    if (type === 'IEND') {
      sawIend = true;
      if (offset < bytes.length) {
        removedSegments.push('PNG Trailing Data');
      }
      break;
    }
  }

  if (!sawIend) return null;

  const totalLen = keptParts.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of keptParts) {
    out.set(part, pos);
    pos += part.byteLength;
  }

  return {
    blob: new Blob([out], { type: 'image/png' }),
    format: 'png',
    lossless: true,
    removedBytes: Math.max(0, bytes.byteLength - out.byteLength),
    removedSegments: Array.from(new Set(removedSegments)),
  };
}

/**
 * Strips EXIF, XMP, C2PA/JUMB, and unknown metadata chunks from WebP (RIFF container)
 * bit-for-bit losslessly while preserving VP8/VP8L pixel bitstreams, ALPH, ANIM/ANMF, and ICCP.
 * Automatically clears EXIF/XMP flags in VP8X and recalculates the RIFF container size.
 */
export function stripWebpMetadataLossless(bytes: Uint8Array): ScrubResult | null {
  if (
    bytes.length < 12 ||
    readAscii(bytes, 0, 4) !== 'RIFF' ||
    readAscii(bytes, 8, 4) !== 'WEBP'
  ) {
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const declaredRiffSize = view.getUint32(4, true);
  const riffEnd = Math.min(bytes.length, 8 + declaredRiffSize);

  const keptChunks: Array<{ type: string; data: Uint8Array }> = [];
  const removedSegments: string[] = [];
  let offset = 12;
  let hasImagePayload = false;
  let hasIccp = false;
  let hasAlpha = false;
  let hasAnim = false;
  let simpleBitstreamCount = 0;

  while (offset + 8 <= riffEnd) {
    const type = readAscii(bytes, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const paddedEnd = offset + 8 + chunkSize + (chunkSize & 1);
    if (paddedEnd > bytes.length) return null;

    if (KEEP_WEBP_CHUNKS.has(type)) {
      const slice = bytes.subarray(offset, paddedEnd);
      if (type === 'VP8X') {
        if (chunkSize < 10) return null;
        const cloned = new Uint8Array(slice);
        // Clear EXIF (bit 3 = 0x08) and XMP (bit 2 = 0x04) metadata flags in VP8X header
        cloned[8] = cloned[8] & ~(0x08 | 0x04);
        keptChunks.push({ type, data: cloned });
      } else {
        keptChunks.push({ type, data: slice });
      }
      if (type === 'VP8 ' || type === 'VP8L') {
        hasImagePayload = true;
        simpleBitstreamCount++;
      } else if (type === 'ANMF') {
        hasImagePayload = true;
        hasAnim = true;
      } else if (type === 'ANIM') {
        hasAnim = true;
      } else if (type === 'ICCP') {
        hasIccp = true;
      } else if (type === 'ALPH') {
        hasAlpha = true;
      }
    } else {
      if (type === 'EXIF') removedSegments.push('WebP EXIF');
      else if (type === 'XMP ') removedSegments.push('WebP XMP');
      else if (type === 'C2PA' || type === 'JUMB') removedSegments.push(`WebP ${type.trim()} (C2PA)`);
      else removedSegments.push(`WebP ${type.trim() || 'Metadata'}`);
    }

    offset = paddedEnd;
  }

  if (!hasImagePayload) return null;

  if (bytes.length > riffEnd) {
    removedSegments.push('WebP Trailing Data');
  }

  // If VP8X now has 0 flags and only a single VP8/VP8L bitstream remains (no ICCP/ALPH/ANIM),
  // omit the redundant VP8X chunk for maximum compatibility with legacy WebP decoders.
  const finalChunks = keptChunks.filter((chunk) => {
    if (
      chunk.type === 'VP8X' &&
      chunk.data[8] === 0 &&
      simpleBitstreamCount === 1 &&
      !hasIccp &&
      !hasAlpha &&
      !hasAnim
    ) {
      return false;
    }
    return true;
  });

  const payloadBytes = finalChunks.reduce((acc, c) => acc + c.data.byteLength, 0);
  const totalBytes = 12 + payloadBytes;
  const out = new Uint8Array(totalBytes);
  const outView = new DataView(out.buffer);

  // Write "RIFF" + uint32le(totalBytes - 8) + "WEBP"
  out[0] = 0x52;
  out[1] = 0x49;
  out[2] = 0x46;
  out[3] = 0x46;
  outView.setUint32(4, totalBytes - 8, true);
  out[8] = 0x57;
  out[9] = 0x45;
  out[10] = 0x42;
  out[11] = 0x50;

  let pos = 12;
  for (const chunk of finalChunks) {
    out.set(chunk.data, pos);
    pos += chunk.data.byteLength;
  }

  return {
    blob: new Blob([out], { type: 'image/webp' }),
    format: 'webp',
    lossless: true,
    removedBytes: Math.max(0, bytes.byteLength - out.byteLength),
    removedSegments: Array.from(new Set(removedSegments)),
  };
}

export async function scrubImageMetadata(file: File): Promise<ScrubResult> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const format = detectImageFormat(bytes, file.type, file.name);

  if (format === 'jpeg') {
    // Only do raw binary strip when EXIF Orientation === 1 (upright);
    // portrait/rotated smartphone JPEGs (orientation 2..8) must bake rotation into pixels before dropping EXIF!
    const orientation = readJpegExifOrientation(bytes);
    if (orientation === 1) {
      const jpegRes = stripJpegMetadataLossless(bytes);
      if (jpegRes) return jpegRes;
    }
  }

  if (format === 'png') {
    const pngRes = stripPngMetadataLossless(bytes);
    if (pngRes) return pngRes;
  }

  if (format === 'webp') {
    const webpRes = stripWebpMetadataLossless(bytes);
    if (webpRes) return webpRes;
  }

  // Fallback (Rotated JPEG / AVIF / BMP): clean Canvas re-encode bakes orientation & strips all container metadata
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas 2D context unavailable');
    }
    if (format === 'jpeg') {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(bitmap, 0, 0);

    const outMime =
      format === 'jpeg'
        ? 'image/jpeg'
        : format === 'webp'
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
      format: outMime === 'image/jpeg' ? 'jpeg' : outMime === 'image/webp' ? 'webp' : 'png',
      lossless: false,
      removedBytes: Math.max(0, file.size - blob.size),
      removedSegments:
        format === 'jpeg'
          ? ['EXIF/XMP/GPS (Orientation Baked)']
          : ['Container Metadata (Clean PNG Re-export)'],
    };
  } finally {
    bitmap.close();
    canvas.width = 0;
    canvas.height = 0;
  }
}
