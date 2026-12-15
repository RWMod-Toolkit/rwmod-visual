import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface TeamColorNativeResult {
  readonly data: Buffer;
  readonly changedPixels: number;
}

export interface DecodedPngNative {
  readonly width: number;
  readonly height: number;
  readonly data: Buffer;
}

export interface NativeTextureInput {
  readonly width: number;
  readonly height: number;
  readonly data: Buffer;
}

export interface Pseudo3dNativeResult {
  readonly keys: Buffer;
  readonly values: Buffer;
  readonly sampleCount: number;
  readonly voxelCount: number;
  readonly framesRgba: Buffer;
  readonly atlasRgba: Buffer;
  readonly columns: number;
  readonly rows: number;
}

export interface NativeVisualKernel {
  cropRgba(data: Uint8Array, width: number, height: number, rx: number, ry: number, rw: number, rh: number): Buffer;
  resizeRgbaNearest(data: Uint8Array, width: number, height: number, outWidth: number, outHeight: number): Buffer;
  resizeRgbaSmooth(data: Uint8Array, width: number, height: number, outWidth: number, outHeight: number): Buffer;
  flipRgba(data: Uint8Array, width: number, height: number, axis: string): Buffer;
  rotateRgba(data: Uint8Array, width: number, height: number, degrees: number): Buffer;
  compositeRgba(
    base: Uint8Array,
    bw: number,
    bh: number,
    layer: Uint8Array,
    lw: number,
    lh: number,
    ox: number,
    oy: number,
    blend: string,
  ): Buffer;
  replaceGreenWithTeamColor(
    data: Uint8Array,
    threshold: number,
    greenBoost: number,
    mode: string,
    hasTarget: boolean,
    tr: number,
    tg: number,
    tb: number,
  ): TeamColorNativeResult;
  segmentSpriteBoxes(
    data: Uint8Array,
    width: number,
    height: number,
    alphaThreshold: number,
    mergeDistance: number,
  ): number[];
  detectSobelRegions(
    data: Uint8Array,
    width: number,
    height: number,
    maxDimension: number,
    sobelThreshold: number,
    minArea: number,
    mergeDistance: number,
    alphaThreshold: number,
  ): number[];
  encodePngRgba(data: Uint8Array, width: number, height: number, compressionLevel: number): Buffer;
  decodePngRgba(input: Uint8Array): DecodedPngNative;
  voxelizeAndRenderPseudo3D(
    positions: Float64Array,
    uvs: Float64Array,
    hasUv: Uint8Array,
    vcolors: Uint8Array,
    mcolors: Uint8Array,
    mtex: Int32Array,
    textures: NativeTextureInput[],
    resolution: number,
    axis: string,
    rotation: number,
    flipHorizontal: boolean,
    flipVertical: boolean,
    reverse: boolean,
    maxSamples: number,
  ): Pseudo3dNativeResult;
}

const require = createRequire(import.meta.url);
let cached: NativeVisualKernel | null | undefined;

export function getNativeVisualKernel(): NativeVisualKernel | null {
  if (process.env["RWMOD_VISUAL_NATIVE"] === "0") return null;
  if (cached !== undefined) return cached;
  const here = dirname(fileURLToPath(import.meta.url));
  const fileName = `rwmod-visual-native.${process.platform}-${process.arch}.node`;
  const candidates = [
    process.env["RWMOD_VISUAL_NATIVE_PATH"],
    resolve(here, "../native", fileName),
    resolve(here, "../../native", fileName),
  ].filter((item): item is string => typeof item === "string" && item.length > 0);

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      cached = require(candidate) as NativeVisualKernel;
      return cached;
    } catch {
      // 回退到 JS 实现
    }
  }
  cached = null;
  return null;
}
