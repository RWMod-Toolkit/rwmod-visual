import { describe, expect, it } from "vitest";
import {
  compositeRgba,
  createRgbaImage,
  extractPixels,
  replaceGreenWithTeamColor,
  rgbaFromWire,
  rgbaToWire,
  rotateRgba,
  segmentSprites,
  transformRgba,
} from "./pixels.js";

function image(width: number, height: number, pixels: readonly [number, number, number, number][]): ReturnType<typeof createRgbaImage> {
  return createRgbaImage(width, height, Uint8Array.from(pixels.flat()));
}

describe("RGBA 视觉算法", () => {
  it("按 4 邻接分割并合并近邻区域", () => {
    const source = image(7, 3, [
      [255, 0, 0, 255], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 255, 0, 255], [0, 0, 0, 0],
      [255, 0, 0, 255], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 255, 0, 255], [0, 0, 0, 0],
      [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0],
    ]);
    const split = segmentSprites(source, { mergeDistance: 0 });
    expect(split.frames).toHaveLength(2);
    const merged = segmentSprites(source, { mergeDistance: 5 });
    expect(merged.frames).toHaveLength(1);
    expect(merged.frames[0]?.sourceRect).toEqual({ x: 0, y: 0, width: 6, height: 2 });
  });

  it("自动提取透明图像边界并保留 alpha", () => {
    const source = image(3, 2, [
      [0, 0, 0, 0], [1, 2, 3, 255], [0, 0, 0, 0],
      [0, 0, 0, 0], [4, 5, 6, 128], [0, 0, 0, 0],
    ]);
    const result = extractPixels(source);
    expect(result.autoDetected).toBe(true);
    expect(result.frames[0]?.sourceRect).toEqual({ x: 1, y: 0, width: 1, height: 2 });
    expect(result.frames[0]?.image.data[7]).toBe(128);
  });

  it("转换绿色像素时保留透明度", () => {
    const source = image(2, 1, [[50, 100, 10, 200], [80, 100, 80, 255]]);
    const result = replaceGreenWithTeamColor(source, { threshold: 50 });
    expect(result.changedPixels).toBe(1);
    expect(result.image.data[0]).toBe(result.image.data[2]);
    expect(result.image.data[3]).toBe(200);
  });

  it("不把已相同的队伍色像素计入变更", () => {
    const result = replaceGreenWithTeamColor(image(1, 1, [[10, 100, 10, 255]]), { threshold: 50 });
    expect(result.changedPixels).toBe(0);
  });

  it("画布外的合成坐标不会回绕，边缘部分重叠仍可绘制", () => {
    const base = image(1, 1, [[255, 0, 0, 255]]);
    const layer = image(2, 1, [[0, 255, 0, 255], [0, 0, 255, 255]]);
    for (const [x, y] of [[2 ** 32, 0], [-(2 ** 32), 0], [0, 2 ** 32], [0, -(2 ** 32)], [-2, 0], [0, -1]]) {
      const result = compositeRgba(base, layer, x, y);
      expect(result.data).toEqual(base.data);
      expect(result.data).not.toBe(base.data);
    }
    expect([...compositeRgba(base, layer, -1, 0).data]).toEqual([0, 0, 255, 255]);
  });

  it("按顺序执行变换并支持 PNG-safe wire 编解码", () => {
    const source = image(2, 1, [[255, 0, 0, 255], [0, 255, 0, 255]]);
    const transformed = transformRgba(source, [{ op: "rotate", degrees: 180 }]);
    expect([...transformed.image.data.slice(0, 4)]).toEqual([0, 255, 0, 255]);
    const wire = rgbaToWire(transformed.image);
    expect([...rgbaFromWire(wire).data]).toEqual([...transformed.image.data]);
  });

  it("拒绝越界 crop", () => {
    expect(() => transformRgba(image(1, 1, [[0, 0, 0, 0]]), [{ op: "crop", rect: { x: 1, y: 0, width: 1, height: 1 } }])).toThrow("超出");
  });
});
