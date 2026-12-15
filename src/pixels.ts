import { getNativeVisualKernel } from "./native.js";
import type {
  AtlasOptions,
  AtlasFrame,
  ExtractOptions,
  ExtractResult,
  RgbaImage,
  RgbaImageWire,
  Rect,
  SegmentOptions,
  SegmentResult,
  SpriteAtlas,
  SpriteFrame,
  TeamColorOptions,
  TeamColorResult,
  TransformResult,
  TransformStep,
} from "./types.js";

const CHANNELS = 4;
const MAX_PIXELS = 64_000_000;
const MAX_SIDE = 16_384;

function toUint8(buf: Buffer): Uint8Array {
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function integer(value: number, name: string, minimum = 0): number {
  if (!Number.isInteger(value) || value < minimum) throw new Error(`${name} 必须是大于等于 ${minimum} 的整数`);
  return value;
}

export function assertRgbaImage(image: RgbaImage): void {
  integer(image.width, "图像宽度", 1);
  integer(image.height, "图像高度", 1);
  if (image.width > MAX_SIDE || image.height > MAX_SIDE) throw new Error("RWMOD_VISUAL_DIMENSION_LIMIT：图像单边不能超过 16384px");
  if (image.width * image.height > MAX_PIXELS) throw new Error("RWMOD_VISUAL_PIXEL_LIMIT：图像像素不能超过 64M");
  if (image.data.length !== image.width * image.height * CHANNELS) {
    throw new Error("RWMOD_VISUAL_RGBA_LENGTH：RGBA 数据长度与尺寸不匹配");
  }
}

export function createRgbaImage(width: number, height: number, data?: Uint8Array): RgbaImage {
  integer(width, "图像宽度", 1);
  integer(height, "图像高度", 1);
  if (width > MAX_SIDE || height > MAX_SIDE) throw new Error("RWMOD_VISUAL_DIMENSION_LIMIT：图像单边不能超过 16384px");
  if (width * height > MAX_PIXELS) throw new Error("RWMOD_VISUAL_PIXEL_LIMIT：图像像素不能超过 64M");
  const expected = width * height * CHANNELS;
  if (data !== undefined && data.length !== expected) throw new Error("RGBA 数据长度与尺寸不匹配");
  return { width, height, data: data === undefined ? new Uint8Array(expected) : new Uint8Array(data) };
}

export function rgbaToWire(image: RgbaImage): RgbaImageWire {
  assertRgbaImage(image);
  return { width: image.width, height: image.height, data: Buffer.from(image.data).toString("base64") };
}

export function rgbaFromWire(value: unknown): RgbaImage {
  if (typeof value !== "object" || value === null) throw new Error("RWMOD_VISUAL_INVALID_IMAGE：缺少图像对象");
  const record = value as Record<string, unknown>;
  const width = record["width"];
  const height = record["height"];
  const raw = record["data"];
  if (typeof width !== "number" || typeof height !== "number") throw new Error("图像 width/height 必须是数字");
  let data: Uint8Array;
  if (typeof raw === "string") {
    if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(raw) || raw.length % 4 !== 0) throw new Error("RWMOD_VISUAL_INVALID_IMAGE：Base64 RGBA 无效");
    try {
      data = new Uint8Array(Buffer.from(raw, "base64"));
    } catch (error) {
      throw new Error("RWMOD_VISUAL_INVALID_IMAGE：Base64 RGBA 无效", { cause: error });
    }
  } else if (Array.isArray(raw) && raw.every((item) => typeof item === "number" && Number.isInteger(item) && item >= 0 && item <= 255)) {
    data = new Uint8Array(raw as number[]);
  } else {
    throw new Error("图像 data 必须是 Base64 或数字数组");
  }
  return createRgbaImage(width, height, data);
}

function rectChecked(rect: Rect, width: number, height: number): Rect {
  integer(rect.x, "矩形 x");
  integer(rect.y, "矩形 y");
  integer(rect.width, "矩形宽度", 1);
  integer(rect.height, "矩形高度", 1);
  if (rect.x + rect.width > width || rect.y + rect.height > height) {
    throw new Error("RWMOD_VISUAL_RECT_OUT_OF_BOUNDS：矩形超出图像范围");
  }
  return rect;
}

function offset(image: RgbaImage, x: number, y: number): number {
  return (y * image.width + x) * CHANNELS;
}

export function cropRgba(image: RgbaImage, rect: Rect): RgbaImage {
  assertRgbaImage(image);
  const checked = rectChecked(rect, image.width, image.height);
  const native = getNativeVisualKernel();
  if (native !== null) {
    return {
      width: checked.width,
      height: checked.height,
      data: toUint8(native.cropRgba(image.data, image.width, image.height, checked.x, checked.y, checked.width, checked.height)),
    };
  }
  const data = new Uint8Array(checked.width * checked.height * CHANNELS);
  for (let y = 0; y < checked.height; y += 1) {
    const sourceStart = offset(image, checked.x, checked.y + y);
    const targetStart = y * checked.width * CHANNELS;
    data.set(image.data.subarray(sourceStart, sourceStart + checked.width * CHANNELS), targetStart);
  }
  return { width: checked.width, height: checked.height, data };
}

export function resizeRgbaNearest(image: RgbaImage, width: number, height: number, centered = false): RgbaImage {
  assertRgbaImage(image);
  integer(width, "目标宽度", 1);
  integer(height, "目标高度", 1);
  if (width > MAX_SIDE || height > MAX_SIDE) throw new Error("RWMOD_VISUAL_DIMENSION_LIMIT：图像单边不能超过 16384px");
  if (width * height > MAX_PIXELS) throw new Error("RWMOD_VISUAL_PIXEL_LIMIT：图像像素不能超过 64M");
  const native = getNativeVisualKernel();
  if (!centered && native !== null) {
    return { width, height, data: toUint8(native.resizeRgbaNearest(image.data, image.width, image.height, width, height)) };
  }
  const result = createRgbaImage(width, height);
  const data = result.data;
  for (let y = 0; y < height; y += 1) {
    const sourceY = Math.min(image.height - 1, Math.floor(((y + (centered ? 0.5 : 0)) * image.height) / height));
    for (let x = 0; x < width; x += 1) {
      const sourceX = Math.min(image.width - 1, Math.floor(((x + (centered ? 0.5 : 0)) * image.width) / width));
      const source = offset(image, sourceX, sourceY);
      const target = (y * width + x) * CHANNELS;
      data[target] = image.data[source] ?? 0;
      data[target + 1] = image.data[source + 1] ?? 0;
      data[target + 2] = image.data[source + 2] ?? 0;
      data[target + 3] = image.data[source + 3] ?? 0;
    }
  }
  return result;
}

/** sRGB 空间的双线性缩放；透明像素仍按直通道插值，保持网页工具的可预测结果。 */
export function resizeRgbaSmooth(image: RgbaImage, width: number, height: number): RgbaImage {
  assertRgbaImage(image);
  integer(width, "目标宽度", 1);
  integer(height, "目标高度", 1);
  if (width > MAX_SIDE || height > MAX_SIDE) throw new Error("RWMOD_VISUAL_DIMENSION_LIMIT：图像单边不能超过 16384px");
  if (width * height > MAX_PIXELS) throw new Error("RWMOD_VISUAL_PIXEL_LIMIT：图像像素不能超过 64M");
  const native = getNativeVisualKernel();
  if (native !== null) {
    return { width, height, data: toUint8(native.resizeRgbaSmooth(image.data, image.width, image.height, width, height)) };
  }
  const result = createRgbaImage(width, height);
  for (let y = 0; y < height; y += 1) {
    const sourceY = height === 1 ? 0 : (y * (image.height - 1)) / (height - 1);
    const y0 = Math.floor(sourceY);
    const y1 = Math.min(image.height - 1, y0 + 1);
    const fy = sourceY - y0;
    for (let x = 0; x < width; x += 1) {
      const sourceX = width === 1 ? 0 : (x * (image.width - 1)) / (width - 1);
      const x0 = Math.floor(sourceX);
      const x1 = Math.min(image.width - 1, x0 + 1);
      const fx = sourceX - x0;
      const target = offset(result, x, y);
      const top = offset(image, x0, y0);
      const topRight = offset(image, x1, y0);
      const bottom = offset(image, x0, y1);
      const bottomRight = offset(image, x1, y1);
      for (let channel = 0; channel < CHANNELS; channel += 1) {
        const a = (image.data[top + channel] ?? 0) * (1 - fx) + (image.data[topRight + channel] ?? 0) * fx;
        const b = (image.data[bottom + channel] ?? 0) * (1 - fx) + (image.data[bottomRight + channel] ?? 0) * fx;
        result.data[target + channel] = Math.max(0, Math.min(255, Math.round(a * (1 - fy) + b * fy)));
      }
    }
  }
  return result;
}

export function flipRgba(image: RgbaImage, axis: "x" | "y" | "both"): RgbaImage {
  assertRgbaImage(image);
  const native = getNativeVisualKernel();
  if (native !== null) {
    return { width: image.width, height: image.height, data: toUint8(native.flipRgba(image.data, image.width, image.height, axis)) };
  }
  const { width, height, data: src } = image;
  const data = new Uint8Array(src.length);
  const flipX = axis === "x" || axis === "both";
  const flipY = axis === "y" || axis === "both";
  for (let y = 0; y < height; y += 1) {
    const sourceY = flipY ? height - y - 1 : y;
    const targetRow = y * width * CHANNELS;
    const sourceRow = sourceY * width * CHANNELS;
    if (!flipX) {
      data.set(src.subarray(sourceRow, sourceRow + width * CHANNELS), targetRow);
      continue;
    }
    for (let x = 0; x < width; x += 1) {
      const source = sourceRow + (width - x - 1) * CHANNELS;
      const target = targetRow + x * CHANNELS;
      data[target] = src[source] ?? 0;
      data[target + 1] = src[source + 1] ?? 0;
      data[target + 2] = src[source + 2] ?? 0;
      data[target + 3] = src[source + 3] ?? 0;
    }
  }
  return { width, height, data };
}

export function rotateRgba(image: RgbaImage, degrees: 0 | 90 | 180 | 270): RgbaImage {
  assertRgbaImage(image);
  if (degrees !== 0 && degrees !== 90 && degrees !== 180 && degrees !== 270) throw new Error("rotate degrees 只能是 0/90/180/270");
  if (degrees === 0) return createRgbaImage(image.width, image.height, image.data);
  const width = degrees === 90 || degrees === 270 ? image.height : image.width;
  const height = degrees === 90 || degrees === 270 ? image.width : image.height;
  const native = getNativeVisualKernel();
  if (native !== null) {
    return { width, height, data: toUint8(native.rotateRgba(image.data, image.width, image.height, degrees)) };
  }
  const data = new Uint8Array(width * height * CHANNELS);
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const target = degrees === 90
        ? { x: image.height - y - 1, y: x }
        : degrees === 180
          ? { x: image.width - x - 1, y: image.height - y - 1 }
          : { x: y, y: image.width - x - 1 };
      const source = offset(image, x, y);
      const targetOffset = (target.y * width + target.x) * CHANNELS;
      data[targetOffset] = image.data[source] ?? 0;
      data[targetOffset + 1] = image.data[source + 1] ?? 0;
      data[targetOffset + 2] = image.data[source + 2] ?? 0;
      data[targetOffset + 3] = image.data[source + 3] ?? 0;
    }
  }
  return { width, height, data };
}

function blendChannel(source: number, destination: number, blend: string): number {
  if (blend === "multiply") return Math.round((source * destination) / 255);
  if (blend === "screen") return 255 - Math.round(((255 - source) * (255 - destination)) / 255);
  if (blend === "add") return Math.min(255, source + destination);
  return source;
}

export function compositeRgba(base: RgbaImage, layer: RgbaImage, x = 0, y = 0, blend = "source-over"): RgbaImage {
  assertRgbaImage(base);
  assertRgbaImage(layer);
  if (!Number.isInteger(x) || !Number.isInteger(y)) throw new Error("合成坐标必须是整数");
  if (!(blend === "source-over" || blend === "multiply" || blend === "screen" || blend === "add")) {
    throw new Error("RWMOD_VISUAL_BLEND_UNSUPPORTED：混合模式只能是 source-over/multiply/screen/add");
  }
  // 先裁掉全在画布外的图层，避免原生接口的整数转换让坐标回绕。
  if (x <= -layer.width || x >= base.width || y <= -layer.height || y >= base.height) return { ...base, data: new Uint8Array(base.data) };
  const native = getNativeVisualKernel();
  if (native !== null) {
    return {
      width: base.width,
      height: base.height,
      data: toUint8(native.compositeRgba(base.data, base.width, base.height, layer.data, layer.width, layer.height, x, y, blend)),
    };
  }
  const data = new Uint8Array(base.data);
  for (let ly = 0; ly < layer.height; ly += 1) {
    const by = y + ly;
    if (by < 0 || by >= base.height) continue;
    for (let lx = 0; lx < layer.width; lx += 1) {
      const bx = x + lx;
      if (bx < 0 || bx >= base.width) continue;
      const source = offset(layer, lx, ly);
      const target = (by * base.width + bx) * CHANNELS;
      const sa = (layer.data[source + 3] ?? 0) / 255;
      const da = (data[target + 3] ?? 0) / 255;
      const outA = sa + da * (1 - sa);
      if (outA === 0) {
        data[target] = 0;
        data[target + 1] = 0;
        data[target + 2] = 0;
        data[target + 3] = 0;
        continue;
      }
      for (let channel = 0; channel < 3; channel += 1) {
        const sourceChannel = blendChannel(layer.data[source + channel] ?? 0, data[target + channel] ?? 0, blend);
        const value = (sourceChannel * sa + (data[target + channel] ?? 0) * da * (1 - sa)) / outA;
        data[target + channel] = Math.max(0, Math.min(255, Math.round(value)));
      }
      data[target + 3] = Math.round(outA * 255);
    }
  }
  return { width: base.width, height: base.height, data };
}

export function transformRgba(image: RgbaImage, steps: readonly TransformStep[]): TransformResult {
  let current = createRgbaImage(image.width, image.height, image.data);
  const warnings: string[] = [];
  for (const step of steps) {
    switch (step.op) {
      case "crop":
        current = cropRgba(current, step.rect);
        break;
      case "resize":
        current = step.filter === "smooth"
          ? resizeRgbaSmooth(current, step.width, step.height)
          : resizeRgbaNearest(current, step.width, step.height);
        break;
      case "flip":
        current = flipRgba(current, step.axis);
        break;
      case "rotate":
        current = rotateRgba(current, step.degrees);
        break;
      case "composite":
        current = compositeRgba(current, step.image, step.x ?? 0, step.y ?? 0, step.blend ?? "source-over");
        break;
      default:
        throw new Error("RWMOD_VISUAL_TRANSFORM_UNSUPPORTED：不支持的变换操作");
    }
  }
  return { image: current, applied: steps, warnings };
}

interface Component {
  pixels: number[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function rectangleDistance(a: Component, b: Component): number {
  const dx = Math.max(0, a.minX - b.maxX, b.minX - a.maxX);
  const dy = Math.max(0, a.minY - b.maxY, b.minY - a.maxY);
  return Math.hypot(dx, dy);
}

function mergeComponents(components: Component[], distance: number): Component[] {
  const parent = components.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root]!;
    while (parent[index] !== index) {
      const next = parent[index]!;
      parent[index] = root;
      index = next;
    }
    return root;
  };
  const join = (left: number, right: number): void => {
    const a = find(left);
    const b = find(right);
    if (a !== b) parent[b] = a;
  };
  for (let left = 0; left < components.length; left += 1) {
    for (let right = left + 1; right < components.length; right += 1) {
      if (rectangleDistance(components[left]!, components[right]!) <= distance) join(left, right);
    }
  }
  const groups = new Map<number, Component>();
  components.forEach((component, index) => {
    const root = find(index);
    const existing = groups.get(root);
    if (existing === undefined) {
      groups.set(root, { ...component, pixels: [...component.pixels] });
      return;
    }
    existing.pixels.push(...component.pixels);
    existing.minX = Math.min(existing.minX, component.minX);
    existing.minY = Math.min(existing.minY, component.minY);
    existing.maxX = Math.max(existing.maxX, component.maxX);
    existing.maxY = Math.max(existing.maxY, component.maxY);
  });
  return [...groups.values()];
}

function frameForComponent(image: RgbaImage, component: Component, index: number, alphaThreshold: number): SpriteFrame {
  const sourceRect: Rect = {
    x: component.minX,
    y: component.minY,
    width: component.maxX - component.minX + 1,
    height: component.maxY - component.minY + 1,
  };
  const frame = cropRgba(image, sourceRect);
  let area = 0;
  for (let at = 3; at < frame.data.length; at += CHANNELS) if ((frame.data[at] ?? 0) > alphaThreshold) area += 1;
  return {
    index,
    sourceRect,
    // pivot 是相对于原图中心的组件中心，便于导出到引擎坐标。
    pivotOffset: {
      x: component.minX + sourceRect.width / 2 - image.width / 2,
      y: component.minY + sourceRect.height / 2 - image.height / 2,
    },
    image: frame,
    area,
  };
}

export function segmentSprites(image: RgbaImage, options: SegmentOptions = {}): SegmentResult {
  assertRgbaImage(image);
  const alphaThreshold = options.alphaThreshold ?? 10;
  const mergeDistance = options.mergeDistance ?? 5;
  if (options.connectivity !== undefined && options.connectivity !== 4) throw new Error("connectivity 目前只支持 4 邻接");
  if (!Number.isFinite(alphaThreshold) || alphaThreshold < 0 || alphaThreshold > 255) throw new Error("alphaThreshold 必须在 0..255");
  if (!Number.isFinite(mergeDistance) || mergeDistance < 0) throw new Error("mergeDistance 必须是非负数");
  const native = getNativeVisualKernel();
  let merged: Component[];
  if (native !== null) {
    const flat = native.segmentSpriteBoxes(image.data, image.width, image.height, alphaThreshold, mergeDistance);
    merged = [];
    for (let i = 0; i + 3 < flat.length; i += 4) {
      merged.push({ pixels: [], minX: flat[i]!, minY: flat[i + 1]!, maxX: flat[i + 2]!, maxY: flat[i + 3]! });
    }
  } else {
    const visited = new Uint8Array(image.width * image.height);
    const components: Component[] = [];
    for (let y = 0; y < image.height; y += 1) {
      for (let x = 0; x < image.width; x += 1) {
        const seed = y * image.width + x;
        if (visited[seed] !== 0 || (image.data[seed * CHANNELS + 3] ?? 0) <= alphaThreshold) continue;
        const queue = [seed];
        visited[seed] = 1;
        const pixels: number[] = [];
        let minX = x;
        let maxX = x;
        let minY = y;
        let maxY = y;
        for (let cursor = 0; cursor < queue.length; cursor += 1) {
          const current = queue[cursor]!;
          const currentX = current % image.width;
          const currentY = Math.floor(current / image.width);
          pixels.push(current);
          minX = Math.min(minX, currentX);
          maxX = Math.max(maxX, currentX);
          minY = Math.min(minY, currentY);
          maxY = Math.max(maxY, currentY);
          const neighbors = [
            currentX > 0 ? current - 1 : -1,
            currentX + 1 < image.width ? current + 1 : -1,
            currentY > 0 ? current - image.width : -1,
            currentY + 1 < image.height ? current + image.width : -1,
          ];
          for (const neighbor of neighbors) {
            if (neighbor < 0 || visited[neighbor] !== 0 || (image.data[neighbor * CHANNELS + 3] ?? 0) <= alphaThreshold) continue;
            visited[neighbor] = 1;
            queue.push(neighbor);
          }
        }
        components.push({ pixels, minX, minY, maxX, maxY });
      }
    }
    merged = mergeComponents(components, mergeDistance);
    merged.sort((left, right) => left.minY - right.minY || left.minX - right.minX);
  }
  const frames = merged.map((component, index) => frameForComponent(image, component, index, alphaThreshold));
  const atlasOption = options.atlas;
  return {
    width: image.width,
    height: image.height,
    frames,
    ...(atlasOption === undefined || atlasOption === false ? {} : { atlas: buildSpriteAtlas(frames, atlasOption === true ? {} : atlasOption) }),
  };
}

/** 按稳定的 y/x 帧索引生成透明图集。所有帧使用统一 cell 尺寸，避免导出时布局漂移。 */
export function buildSpriteAtlas(frames: readonly SpriteFrame[], options: AtlasOptions = {}): SpriteAtlas {
  const columns = options.columns ?? 8;
  const gap = options.gap ?? 2;
  const margin = options.margin ?? 0;
  if (!Number.isInteger(columns) || columns < 1 || columns > 256) throw new Error("图集 columns 必须是 1..256 的整数");
  if (!Number.isInteger(gap) || gap < 0 || !Number.isInteger(margin) || margin < 0) throw new Error("图集 gap/margin 必须是非负整数");
  if (frames.length === 0) {
    const image = createRgbaImage(Math.max(1, margin * 2), Math.max(1, margin * 2));
    return { image, columns, rows: 0, cellWidth: 0, cellHeight: 0, gap, margin, frames: [] };
  }
  const cellWidth = Math.max(...frames.map((frame) => frame.image.width));
  const cellHeight = Math.max(...frames.map((frame) => frame.image.height));
  const rows = Math.ceil(frames.length / columns);
  const width = margin * 2 + columns * cellWidth + Math.max(0, columns - 1) * gap;
  const height = margin * 2 + rows * cellHeight + Math.max(0, rows - 1) * gap;
  const image = createRgbaImage(width, height);
  const atlasFrames: AtlasFrame[] = [];
  frames.forEach((frame, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    const x = margin + column * (cellWidth + gap);
    const y = margin + row * (cellHeight + gap);
    for (let fy = 0; fy < frame.image.height; fy += 1) {
      const sourceStart = fy * frame.image.width * CHANNELS;
      const targetStart = offset(image, x, y + fy);
      image.data.set(frame.image.data.subarray(sourceStart, sourceStart + frame.image.width * CHANNELS), targetStart);
    }
    atlasFrames.push({ index, sourceRect: frame.sourceRect, atlasRect: { x, y, width: frame.image.width, height: frame.image.height }, pivotOffset: frame.pivotOffset });
  });
  return { image, columns, rows, cellWidth, cellHeight, gap, margin, frames: atlasFrames };
}

export function rectFromBounds(image: RgbaImage, alphaThreshold: number, padding: number): Rect | undefined {
  let minX = image.width;
  let minY = image.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      if ((image.data[offset(image, x, y) + 3] ?? 0) <= alphaThreshold) continue;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  }
  if (maxX < minX || maxY < minY) return undefined;
  const x = Math.max(0, minX - padding);
  const y = Math.max(0, minY - padding);
  const right = Math.min(image.width - 1, maxX + padding);
  const bottom = Math.min(image.height - 1, maxY + padding);
  return { x, y, width: right - x + 1, height: bottom - y + 1 };
}

interface DetectionComponent {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly area: number;
}

function luminance(data: Uint8Array, index: number): number {
  return (0.2126 * (data[index] ?? 0) + 0.7152 * (data[index + 1] ?? 0) + 0.0722 * (data[index + 2] ?? 0)) / 255;
}

function detectSobelRegions(image: RgbaImage, options: ExtractOptions): Rect[] {
  const maxDimension = options.detectionScale ?? 1000;
  const sobelThreshold = options.sobelThreshold ?? 0.18;
  const minArea = options.minRegionArea ?? 4;
  const mergeDistance = options.mergeDistance ?? 2;
  if (!Number.isFinite(maxDimension) || maxDimension < 1) throw new Error("detectionScale 必须是正数");
  if (!Number.isFinite(sobelThreshold) || sobelThreshold < 0 || sobelThreshold > 1) throw new Error("sobelThreshold 必须在 0..1");
  if (!Number.isInteger(minArea) || minArea < 1) throw new Error("minRegionArea 必须是正整数");
  const native = getNativeVisualKernel();
  if (native !== null) {
    const flat = native.detectSobelRegions(
      image.data,
      image.width,
      image.height,
      maxDimension,
      sobelThreshold,
      minArea,
      mergeDistance,
      options.alphaThreshold ?? 10,
    );
    const rects: Rect[] = [];
    for (let i = 0; i + 3 < flat.length; i += 4) {
      rects.push({ x: flat[i]!, y: flat[i + 1]!, width: flat[i + 2]!, height: flat[i + 3]! });
    }
    return rects;
  }
  const scale = Math.min(1, maxDimension / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const gray = new Float32Array(width * height);
  const alpha = new Uint8Array(width * height);
  const colorMask = new Uint8Array(width * height);
  let hasTransparency = false;
  const cornerPixels = [
    offset(image, 0, 0),
    offset(image, image.width - 1, 0),
    offset(image, 0, image.height - 1),
    offset(image, image.width - 1, image.height - 1),
  ];
  const background = [0, 0, 0].map((_, channel) => cornerPixels.reduce((sum, index) => sum + (image.data[index + channel] ?? 0), 0) / cornerPixels.length);
  for (let y = 0; y < height; y += 1) {
    const sourceY = Math.min(image.height - 1, Math.floor(y / scale));
    for (let x = 0; x < width; x += 1) {
      const sourceX = Math.min(image.width - 1, Math.floor(x / scale));
      const source = offset(image, sourceX, sourceY);
      const target = y * width + x;
      gray[target] = luminance(image.data, source);
      alpha[target] = image.data[source + 3] ?? 0;
      if ((alpha[target] ?? 0) <= (options.alphaThreshold ?? 10)) hasTransparency = true;
      const colorDistance = Math.hypot(
        (image.data[source] ?? 0) - (background[0] ?? 0),
        (image.data[source + 1] ?? 0) - (background[1] ?? 0),
        (image.data[source + 2] ?? 0) - (background[2] ?? 0),
      ) / 441.67295593;
      if (colorDistance >= Math.max(0.04, sobelThreshold * 0.35)) colorMask[target] = 1;
    }
  }
  const colorCount = colorMask.reduce((count, value) => count + value, 0);
  const useColorMask = !hasTransparency && colorCount > 0 && colorCount < width * height * 0.8;
  const mask = new Uint8Array(width * height);
  const sample = (x: number, y: number): number => gray[Math.max(0, Math.min(height - 1, y)) * width + Math.max(0, Math.min(width - 1, x))] ?? 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const gx = -sample(x - 1, y - 1) + sample(x + 1, y - 1) - 2 * sample(x - 1, y) + 2 * sample(x + 1, y) - sample(x - 1, y + 1) + sample(x + 1, y + 1);
      const gy = -sample(x - 1, y - 1) - 2 * sample(x, y - 1) - sample(x + 1, y - 1) + sample(x - 1, y + 1) + 2 * sample(x, y + 1) + sample(x + 1, y + 1);
      const edge = Math.hypot(gx, gy) / 8;
      const index = y * width + x;
      if (hasTransparency) {
        if ((alpha[index] ?? 0) > (options.alphaThreshold ?? 10)) mask[index] = 1;
      } else {
        const sourceX = Math.min(image.width - 1, Math.floor(x / scale));
        const sourceY = Math.min(image.height - 1, Math.floor(y / scale));
        const source = offset(image, sourceX, sourceY);
        if ((useColorMask && colorMask[index] !== 0) || (!useColorMask && edge >= sobelThreshold)) mask[index] = 1;
      }
    }
  }
  // 区域掩码已经包含实体像素；不做额外膨胀，避免把透明边缘扩大到相邻帧。
  const dilated = mask;
  const visited = new Uint8Array(width * height);
  const components: DetectionComponent[] = [];
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const seed = y * width + x;
    if (visited[seed] !== 0 || dilated[seed] === 0) continue;
    const queue = [seed];
    visited[seed] = 1;
    let minX = x, maxX = x, minY = y, maxY = y, area = 0;
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const current = queue[cursor]!;
      const currentX = current % width;
      const currentY = Math.floor(current / width);
      area += 1;
      minX = Math.min(minX, currentX); maxX = Math.max(maxX, currentX);
      minY = Math.min(minY, currentY); maxY = Math.max(maxY, currentY);
      for (const neighbor of [currentX > 0 ? current - 1 : -1, currentX + 1 < width ? current + 1 : -1, currentY > 0 ? current - width : -1, currentY + 1 < height ? current + width : -1]) {
        if (neighbor >= 0 && visited[neighbor] === 0 && dilated[neighbor] !== 0) { visited[neighbor] = 1; queue.push(neighbor); }
      }
    }
    if (area >= minArea) components.push({ minX, minY, maxX, maxY, area });
  }
  components.sort((a, b) => a.minY - b.minY || a.minX - b.minX);
  const merged: DetectionComponent[] = [];
  for (const component of components) {
    const previous = merged.find((item) => Math.max(0, item.minX - component.maxX, component.minX - item.maxX) <= mergeDistance && Math.max(0, item.minY - component.maxY, component.minY - item.maxY) <= mergeDistance);
    if (previous === undefined) merged.push(component);
    else {
      const index = merged.indexOf(previous);
      merged[index] = { minX: Math.min(previous.minX, component.minX), minY: Math.min(previous.minY, component.minY), maxX: Math.max(previous.maxX, component.maxX), maxY: Math.max(previous.maxY, component.maxY), area: previous.area + component.area };
    }
  }
  return merged.map((component) => {
    const x = Math.max(0, Math.floor(component.minX / scale));
    const y = Math.max(0, Math.floor(component.minY / scale));
    const right = Math.min(image.width - 1, Math.ceil((component.maxX + 1) / scale) - 1);
    const bottom = Math.min(image.height - 1, Math.ceil((component.maxY + 1) / scale) - 1);
    return { x, y, width: Math.max(1, right - x + 1), height: Math.max(1, bottom - y + 1) };
  });
}

export function extractPixels(image: RgbaImage, options: ExtractOptions = {}): ExtractResult {
  assertRgbaImage(image);
  const alphaThreshold = options.alphaThreshold ?? 10;
  const padding = options.padding ?? 0;
  if (!Number.isInteger(padding) || padding < 0) throw new Error("padding 必须是非负整数");
  const detected = options.rects === undefined ? detectSobelRegions(image, options) : [];
  const rects = options.rects === undefined
    ? (detected.length > 0 ? detected : (() => {
        const rect = rectFromBounds(image, alphaThreshold, padding);
        return rect === undefined ? [] : [rect];
      })())
    : options.rects;
  return {
    autoDetected: options.rects === undefined,
    frames: rects.map((rect, index) => {
      const checked = rectChecked(rect, image.width, image.height);
      const padded = options.rects === undefined && padding > 0
        ? { x: Math.max(0, checked.x - padding), y: Math.max(0, checked.y - padding), width: Math.min(image.width - Math.max(0, checked.x - padding), checked.width + padding * 2), height: Math.min(image.height - Math.max(0, checked.y - padding), checked.height + padding * 2) }
        : checked;
      const cropped = cropRgba(image, padded);
      let area = 0;
      for (let at = 3; at < cropped.data.length; at += CHANNELS) if ((cropped.data[at] ?? 0) > alphaThreshold) area += 1;
      return {
        index,
        sourceRect: padded,
        pivotOffset: { x: padded.x + padded.width / 2 - image.width / 2, y: padded.y + padded.height / 2 - image.height / 2 },
        image: cropped,
        area,
      };
    }),
  };
}

export function replaceGreenWithTeamColor(image: RgbaImage, options: TeamColorOptions = {}): TeamColorResult {
  assertRgbaImage(image);
  const threshold = options.threshold ?? 50;
  const greenBoost = options.greenBoost ?? 0;
  const mode = options.mode ?? "legacy";
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 255) throw new Error("队伍色 threshold 必须在 0..255");
  if (!Number.isFinite(greenBoost)) throw new Error("greenBoost 必须是有限数字");
  if (!(mode === "legacy" || mode === "green" || mode === "static" || mode === "original" || mode === "sample")) throw new Error("队伍色 mode 无效");
  if (mode === "sample" && options.targetColor === undefined) throw new Error("sample 队伍色模式必须提供 targetColor");
  const native = getNativeVisualKernel();
  if (native !== null) {
    const target = options.targetColor;
    const res = native.replaceGreenWithTeamColor(
      image.data,
      threshold,
      greenBoost,
      mode,
      target !== undefined,
      target?.r ?? 0,
      target?.g ?? 0,
      target?.b ?? 0,
    );
    return {
      image: { width: image.width, height: image.height, data: toUint8(res.data) },
      changedPixels: res.changedPixels,
      threshold,
    };
  }
  const data = new Uint8Array(image.data);
  let changedPixels = 0;
  for (let index = 0; index < data.length; index += CHANNELS) {
    const red = data[index] ?? 0;
    const green = Math.max(0, Math.min(255, Math.round((data[index + 1] ?? 0) + greenBoost)));
    const blue = data[index + 2] ?? 0;
    const average = Math.round((red + blue) / 2);
    const target = options.targetColor;
    const matches = mode === "sample"
      ? Math.abs(red - (target?.r ?? 0)) <= threshold && Math.abs(green - (target?.g ?? 0)) <= threshold && Math.abs(blue - (target?.b ?? 0)) <= threshold
      : mode === "static" || mode === "original"
        ? green > red && green > blue
        : green - Math.max(red, blue) >= threshold;
    if (!matches) continue;
    const neutral = Math.max(0, Math.min(green - 1, average));
    const changed = data[index] !== neutral || data[index + 1] !== green || data[index + 2] !== neutral;
    data[index] = neutral;
    data[index + 1] = green;
    data[index + 2] = neutral;
    if (changed) changedPixels += 1;
  }
  return { image: { width: image.width, height: image.height, data }, changedPixels, threshold };
}
