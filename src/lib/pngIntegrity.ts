// UPNG may exhaust its fixed output buffer on small, high-entropy images.
// A truncated candidate must never win a size comparison against a valid PNG.
export function isCompletePng(buffer: ArrayBuffer, width: number, height: number): boolean {
  const end = buffer.byteLength;
  if (end < 57) return false;
  const data = new DataView(buffer);
  return data.getUint32(0) === 0x89504e47 && data.getUint32(4) === 0x0d0a1a0a &&
    data.getUint32(16) === width && data.getUint32(20) === height &&
    data.getUint32(end - 12) === 0 && data.getUint32(end - 8) === 0x49454e44 &&
    data.getUint32(end - 4) === 0xae426082; // IEND CRC
}
