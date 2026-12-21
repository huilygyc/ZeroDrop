declare module 'upng-js' {
  export interface DecodedPNG {
    width: number;
    height: number;
    depth: number;
    ctype: number;
    frames: Array<{ delay: number }>;
    data: Uint8Array;
  }

  export function decode(buffer: ArrayBuffer): DecodedPNG;
  export function toRGBA8(img: DecodedPNG): ArrayBuffer[];
  export function encode(
    imgs: ArrayBuffer[],
    w: number,
    h: number,
    cnum: number,
    dels?: number[],
    forbidPlte?: boolean
  ): ArrayBuffer;
}
