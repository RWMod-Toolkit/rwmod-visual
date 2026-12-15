import { createRequire } from "node:module";
import { deflateSync, inflateSync } from "node:zlib";
import { readFile } from "node:fs/promises";
import type { RgbaImage } from "./types.js";
import { assertRgbaImage, createRgbaImage } from "./pixels.js";
import { getNativeVisualKernel } from "./native.js";

const require = createRequire(import.meta.url);
let sharpAvailable: boolean | undefined;

/** sharp 是可选依赖；核心算法不因它缺席而无法启动。 */
export function hasSharp(): boolean {
  if (sharpAvailable !== undefined) return sharpAvailable;
  try {
    require("sharp");
    sharpAvailable = true;
  } catch {
    sharpAvailable = false;
  }
  return sharpAvailable;
}

export function requireSharp(): void {
  if (!hasSharp()) throw new Error("RWMOD_VISUAL_SHARP_UNAVAILABLE：当前安装未提供 sharp，无法解码 JPEG/WebP/BMP 文件");
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let bit = 0; bit < 8; bit += 1) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, payload: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const body = Buffer.concat([typeBytes, Buffer.from(payload)]);
  const result = Buffer.allocUnsafe(12 + payload.length);
  result.writeUInt32BE(payload.length, 0);
  body.copy(result, 4);
  result.writeUInt32BE(crc32(body), 8 + payload.length);
  return result;
}

/** 使用 Node 标准库编码无隔行 RGBA PNG，避免把 sharp 变成核心硬依赖。 */
export function encodePngRgba(image: RgbaImage, compressionLevel = 6): Uint8Array {
  assertRgbaImage(image);
  if (!Number.isInteger(compressionLevel) || compressionLevel < 0 || compressionLevel > 9) throw new Error("RWMOD_VISUAL_PNG_COMPRESSION_INVALID：PNG 压缩级别必须是 0..9 整数");
  const native = getNativeVisualKernel();
  if (native !== null) {
    return native.encodePngRgba(image.data, image.width, image.height, compressionLevel);
  }
  const scanlines = Buffer.alloc((image.width * 4 + 1) * image.height);
  const source = Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength);
  for (let y = 0; y < image.height; y += 1) {
    const row = y * (image.width * 4 + 1);
    scanlines[row] = 0;
    source.copy(scanlines, row + 1, y * image.width * 4, (y + 1) * image.width * 4);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(image.width, 0);
  header.writeUInt32BE(image.height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(scanlines, { level: compressionLevel })),
    pngChunk("IEND", new Uint8Array()),
  ]);
}

export interface RasterDecodeResult {
  readonly image: RgbaImage;
  readonly format: string;
}

/** 只有需要读取文件格式时才触发可选 sharp；错误码供桥接层稳定映射。 */
export async function decodeRasterFile(path: string): Promise<RasterDecodeResult> {
  const bytes = await readFile(path);
  if (!hasSharp() && isPng(bytes)) return decodePngRgba(bytes);
  requireSharp();
  return decodeRasterInput(path);
}

/** 从内存 Buffer 解码上传的 PNG/JPEG/WebP/BMP，避免把上传内容写入项目目录。 */
export async function decodeRasterBuffer(input: Uint8Array): Promise<RasterDecodeResult> {
  if (!hasSharp() && isPng(input)) return decodePngRgba(input);
  requireSharp();
  return decodeRasterInput(Buffer.from(input));
}

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function isPng(input: Uint8Array): boolean {
  return PNG_SIGNATURE.every((value, index) => input[index] === value);
}

export function decodePngRgba(input: Uint8Array): RasterDecodeResult {
  if (!isPng(input)) throw new Error("RWMOD_VISUAL_PNG_INVALID：PNG 签名无效");
  const native = getNativeVisualKernel();
  if (native !== null) {
    const decoded = native.decodePngRgba(input);
    return {
      image: {
        width: decoded.width,
        height: decoded.height,
        data: new Uint8Array(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength),
      },
      format: "png",
    };
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat: Buffer[] = [];
  while (offset + 12 <= input.length) {
    const length = new DataView(input.buffer, input.byteOffset + offset, 4).getUint32(0);
    const type = Buffer.from(input.subarray(offset + 4, offset + 8)).toString("ascii");
    const payloadStart = offset + 8;
    const payloadEnd = payloadStart + length;
    if (payloadEnd + 4 > input.length) throw new Error("RWMOD_VISUAL_PNG_INVALID：PNG chunk 越界");
    const payload = input.subarray(payloadStart, payloadEnd);
    if (type === "IHDR") {
      if (length !== 13) throw new Error("RWMOD_VISUAL_PNG_INVALID：IHDR 长度无效");
      const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      width = view.getUint32(0); height = view.getUint32(4); bitDepth = payload[8] ?? 0; colorType = payload[9] ?? 0; interlace = payload[12] ?? 0;
    } else if (type === "IDAT") idat.push(Buffer.from(payload));
    else if (type === "IEND") break;
    offset = payloadEnd + 4;
  }
  if (width < 1 || height < 1 || bitDepth !== 8 || interlace !== 0 || ![0, 2, 4, 6].includes(colorType)) throw new Error("RWMOD_VISUAL_PNG_UNSUPPORTED：仅支持非隔行 8-bit 灰度/RGB/RGBA PNG");
  const channels = colorType === 6 ? 4 : colorType === 4 ? 2 : colorType === 2 ? 3 : 1;
  const rowBytes = width * channels;
  const raw = inflateSync(Buffer.concat(idat));
  if (raw.length !== height * (rowBytes + 1)) throw new Error("RWMOD_VISUAL_PNG_INVALID：扫描线长度不匹配");
  const rows = new Uint8Array(height * rowBytes);
  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (rowBytes + 1)] ?? 0;
    const sourceStart = y * (rowBytes + 1) + 1;
    const targetStart = y * rowBytes;
    const previousStart = (y - 1) * rowBytes;
    for (let x = 0; x < rowBytes; x += 1) {
      const left = x >= channels ? rows[targetStart + x - channels] ?? 0 : 0;
      const up = y > 0 ? rows[previousStart + x] ?? 0 : 0;
      const upLeft = y > 0 && x >= channels ? rows[previousStart + x - channels] ?? 0 : 0;
      const value = raw[sourceStart + x] ?? 0;
      rows[targetStart + x] = filter === 0 ? value : filter === 1 ? (value + left) & 255 : filter === 2 ? (value + up) & 255 : filter === 3 ? (value + Math.floor((left + up) / 2)) & 255 : (value + paeth(left, up, upLeft)) & 255;
    }
  }
  const image = createRgbaImage(width, height);
  for (let index = 0; index < width * height; index += 1) {
    const source = index * channels;
    const target = index * 4;
    if (colorType === 6) { image.data[target] = rows[source] ?? 0; image.data[target + 1] = rows[source + 1] ?? 0; image.data[target + 2] = rows[source + 2] ?? 0; image.data[target + 3] = rows[source + 3] ?? 0; }
    else if (colorType === 4) { const value = rows[source] ?? 0; image.data[target] = value; image.data[target + 1] = value; image.data[target + 2] = value; image.data[target + 3] = rows[source + 1] ?? 0; }
    else if (colorType === 2) { image.data[target] = rows[source] ?? 0; image.data[target + 1] = rows[source + 1] ?? 0; image.data[target + 2] = rows[source + 2] ?? 0; image.data[target + 3] = 255; }
    else { const value = rows[source] ?? 0; image.data[target] = value; image.data[target + 1] = value; image.data[target + 2] = value; image.data[target + 3] = 255; }
  }
  return { image, format: "png" };
}

async function decodeRasterInput(input: string | Buffer): Promise<RasterDecodeResult> {
  const moduleValue = require("sharp") as ((input: string | Buffer) => {
    ensureAlpha(): { raw(): { toBuffer(options: { resolveWithObject: true }): Promise<{ data: Buffer; info: { width: number; height: number; channels: number } }> } };
    metadata(): Promise<{ format?: string }>;
  });
  const pipeline = moduleValue(input).ensureAlpha().raw();
  const decoded = await pipeline.toBuffer({ resolveWithObject: true });
  const channels = decoded.info.channels;
  if (channels !== 4) throw new Error(`RWMOD_VISUAL_CODEC_CHANNELS：sharp 返回 ${channels} 通道而非 RGBA`);
  const metadata = await moduleValue(input).metadata();
  return {
    image: { width: decoded.info.width, height: decoded.info.height, data: new Uint8Array(decoded.data) },
    format: metadata.format ?? "unknown",
  };
}
