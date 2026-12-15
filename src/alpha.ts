import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { crc32 } from "node:zlib";
import { decodePngRgba, encodePngRgba, hasSharp } from "./codec.js";
import { VISUAL_LIMITS } from "./limits.js";
import { assertRgbaImage } from "./pixels.js";
import type { RgbaImage } from "./types.js";

export function alphaStats(image: RgbaImage) {
  assertRgbaImage(image);
  const { width, height, data } = image;
  let transparent = 0, hiddenRgb = 0, partial = 0, opaque = 0;
  let left = width, top = height, right = -1, bottom = -1;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3]!;
    if (alpha === 0) {
      transparent++;
      if (data[i] || data[i + 1] || data[i + 2]) hiddenRgb++;
      continue;
    }
    if (alpha === 255) opaque++;
    else partial++;
    const x = (i / 4) % width, y = Math.floor(i / 4 / width);
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  const bounds = right < 0 ? null : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
  return { width, height, transparent, hiddenRgb, partial, opaque, bounds };
}

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** 在解码器展开、降位或截取动画首帧之前验证原始输入，并单独比较附属块。 */
export function pngInfo(input: Uint8Array, requireRgba = true) {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(signature) || bytes.toString("latin1", 12, 16) !== "IHDR"
    || bytes.readUInt32BE(8) !== 13) throw new Error("RWMOD_VISUAL_PNG_INVALID：PNG 文件头无效");
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!width || !height || width > VISUAL_LIMITS.maxSide || height > VISUAL_LIMITS.maxSide || width * height > VISUAL_LIMITS.totalPixels
    || bytes.length > VISUAL_LIMITS.requestBodyBytes) throw new Error("RWMOD_VISUAL_PIXEL_LIMIT：PNG 尺寸或文件大小超出视觉扩展限制");
  if (bytes[24]! > 8) throw new Error("RWMOD_VISUAL_PNG_UNSUPPORTED：不支持高位深 PNG，请先无损核对原稿");
  const rgba = bytes[24] === 8 && bytes[25] === 6 && !bytes[26] && !bytes[27] && !bytes[28];
  if (requireRgba && !rgba) {
    throw new Error("RWMOD_VISUAL_PNG_UNSUPPORTED：清理与修复仅支持非隔行的静态 RGBA8 PNG");
  }
  const metadata = createHash("sha256");
  let hasData = false;
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(pos);
    const type = bytes.toString("latin1", pos + 4, pos + 8);
    const end = pos + size + 8;
    if (end + 4 > bytes.length || crc32(bytes.subarray(pos + 4, end)) !== bytes.readUInt32BE(end)) {
      throw new Error("RWMOD_VISUAL_PNG_INVALID：PNG 数据块长度或校验码错误");
    }
    if (type === "acTL" || type === "fcTL" || type === "fdAT") {
      throw new Error("RWMOD_VISUAL_PNG_UNSUPPORTED：不支持 APNG，请先逐帧导出");
    }
    if (type === "IEND") {
      if (size || !hasData || end + 4 !== bytes.length) break;
      return { width, height, rgba, metadata: metadata.digest("hex") };
    }
    if (type === "IDAT") hasData = true;
    else if (pos !== 8) {
      if (type === "IHDR") throw new Error("RWMOD_VISUAL_PNG_INVALID：重复的 PNG 文件头");
      metadata.update(bytes.subarray(pos, end + 4));
    }
    pos = end + 4;
  }
  throw new Error("RWMOD_VISUAL_PNG_INVALID：PNG 数据缺失或结束块无效");
}

const require = createRequire(import.meta.url);

async function encode(image: RgbaImage): Promise<Uint8Array> {
  if (!hasSharp()) return encodePngRgba(image, 9);
  const sharp = require("sharp") as (data: Uint8Array, options: { raw: { width: number; height: number; channels: 4 } }) => {
    png(settings: { compressionLevel: number; adaptiveFiltering: boolean; palette: boolean }): { toBuffer(): Promise<Buffer> };
  };
  const { width, height, data } = image;
  return sharp(data, { raw: { width, height, channels: 4 } }).png({ compressionLevel: 9, adaptiveFiltering: true, palette: false }).toBuffer();
}

/** 只修改解码所得的独立缓冲区。用相同编码器和参数建立基准，避免把转码收益计入清理。 */
export async function clearHiddenRgb(image: RgbaImage) {
  const baselineBytes = (await encode(image)).byteLength;
  const { data } = image;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) data[i] = data[i + 1] = data[i + 2] = 0;
  }
  const png = await encode(image);
  const decoded = decodePngRgba(png).image;
  if (decoded.width !== image.width || decoded.height !== image.height || Buffer.compare(decoded.data, data) !== 0) {
    throw new Error("RWMOD_VISUAL_ALPHA_CLEAN_FAILED：PNG 回读与清理后的 RGBA 数据不一致");
  }
  return { png, baselineBytes };
}
