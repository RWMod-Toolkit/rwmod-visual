import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { alphaStats, clearHiddenRgb, pngInfo } from "./alpha.js";
import { decodePngRgba } from "./codec.js";
import { VISUAL_LIMITS } from "./limits.js";
import { diagnostic } from "./result.js";
import type { RgbaImage, VisualDiagnostic } from "./types.js";

export { alphaStats };

interface ProcessOptions {
  readonly grid?: unknown;
  readonly signal?: AbortSignal;
  readonly tempRoot: string;
  readonly executable?: string;
}

type Grid = { kind: "detect"; mode: "full" | "fast" } | { kind: "target"; width: number; height: number };

function parseGrid(value: unknown, width: number, height: number): Grid {
  if (Math.min(width, height) < 16 || width * height > 4_000_000) {
    throw new Error("RWMOD_VISUAL_PIXELFIXER_LIMIT：修复输入短边至少 16 像素，总像素不超过 400 万");
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const grid = value as Record<string, unknown>;
    const keys = Object.keys(grid);
    if (grid["kind"] === "detect" && keys.every(k => k === "kind" || k === "mode")) {
      const mode = grid["mode"] === undefined ? "full" : grid["mode"];
      if (mode === "fast" || mode === "full") return { kind: "detect", mode };
    }
    if (grid["kind"] === "target" && keys.every(k => k === "kind" || k === "width" || k === "height")) {
      const w = grid["width"], h = grid["height"];
      if (typeof w === "number" && typeof h === "number" && Number.isInteger(w) && Number.isInteger(h)
        && w > 0 && h > 0 && w <= width && h <= height) {
        if (w * height !== h * width) throw new Error("RWMOD_VISUAL_PIXEL_GRID_ASPECT：目标比例与原图不同，请先补边或调整原稿");
        return { kind: "target", width: w, height: h };
      }
    }
  }
  throw new Error("RWMOD_VISUAL_PIXEL_GRID_INVALID：请指定 detect 模式，或给出不超过原图的 target 正整数宽高");
}

function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error("RWMOD_VISUAL_CANCELLED：像素处理已取消");
}

const execute = promisify(execFile);

async function reconstruct(input: Uint8Array, grid: Grid, source: RgbaImage, options: ProcessOptions) {
  const { executable, signal, tempRoot } = options;
  if (!executable?.trim()) throw new Error("RWMOD_VISUAL_PIXELFIXER_MISSING：未配置本地 pixelfixer 程序");
  const args = grid.kind === "detect" ? ["process", "input.png", "output.png", grid.mode]
    : ["recon", "input.png", String(source.width / grid.width), String(source.height / grid.height),
      String(grid.width), String(grid.height), "output.png"];
  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(tempRoot, "pixel-repair-"));
    await writeFile(join(directory, "input.png"), input, { flag: "wx", signal });
    checkAbort(signal);
    const { stdout } = await execute(executable, args, {
      cwd: directory, windowsHide: true, signal, timeout: VISUAL_LIMITS.syncTimeoutMs,
      killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 64 * 1024,
    });
    checkAbort(signal);
    const report = JSON.parse(stdout) as Record<string, unknown>;
    const cols = report["cols"], rows = report["rows"];
    const stepX = grid.kind === "detect" ? report["step_x"] : source.width / grid.width;
    const stepY = grid.kind === "detect" ? report["step_y"] : source.height / grid.height;
    const consensus = grid.kind === "detect" ? report["consensus"] : null;
    if (typeof cols !== "number" || typeof rows !== "number" || !Number.isInteger(cols) || !Number.isInteger(rows)
      || cols < 1 || rows < 1 || cols > source.width || rows > source.height
      || typeof stepX !== "number" || !Number.isFinite(stepX) || stepX <= 0
      || typeof stepY !== "number" || !Number.isFinite(stepY) || stepY <= 0
      || (grid.kind === "detect" && (typeof consensus !== "string" || !consensus.trim()))
      || (grid.kind === "target" && (cols !== grid.width || rows !== grid.height))) {
      throw new Error("修复程序的网格报告无效或与目标不符");
    }
    const path = join(directory, "output.png");
    const info = await lstat(path);
    if (!info.isFile() || info.size > VISUAL_LIMITS.requestBodyBytes) throw new Error("修复输出不是有效的 PNG 文件");
    const png = await readFile(path, { signal });
    const header = pngInfo(png);
    if (header.width !== cols || header.height !== rows) throw new Error("修复报告与 PNG 尺寸不符");
    const image = decodePngRgba(png).image;
    const reconstructed = alphaStats(image);
    return { image, png, data: { backend: "pixel-art-fixer", grid, cols, rows, stepX, stepY, consensus, reconstructed } };
  } catch (error) {
    checkAbort(signal);
    const failure = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
    if (failure.code === "ENOENT" && failure.syscall?.startsWith("spawn")) {
      throw new Error("RWMOD_VISUAL_PIXELFIXER_MISSING：找不到本地 pixelfixer 程序", { cause: error });
    }
    const message = failure.killed ? "程序超时或被终止" : failure.stderr?.trim().slice(0, 1000) || failure.message;
    throw new Error(`RWMOD_VISUAL_PIXELFIXER_FAILED：${message}`, { cause: error });
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

// 只统计已符合静态队伍色掩码格式的像素，避免把普通绿色涂装一并当成队伍色。
function teamMaskArea({ data, width, height }: RgbaImage) {
  let count = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] && data[i] === data[i + 2] && data[i + 1]! > data[i]!) count++;
  }
  return count / (width * height);
}

export async function processPng(input: Uint8Array, options: ProcessOptions): Promise<{
  data: Record<string, unknown>; png?: Uint8Array; image: RgbaImage; diagnostics: VisualDiagnostic[];
}> {
  const { signal } = options;
  checkAbort(signal);
  const header = pngInfo(input);
  const grid = options.grid === undefined ? undefined : parseGrid(options.grid, header.width, header.height);
  let source: RgbaImage;
  try {
    source = decodePngRgba(input).image;
  } catch (cause) {
    throw new Error("RWMOD_VISUAL_PNG_INVALID：无法无损解码输入 PNG", { cause });
  }
  const before = alphaStats(source);
  const repair = grid && await reconstruct(input, grid, source, options);
  const image = repair?.image ?? source;
  const current = repair?.data.reconstructed ?? before;
  const diagnostics: VisualDiagnostic[] = [];
  const warn = (code: string, message: string) => diagnostics.push(diagnostic("warning", code, message));
  if (repair) {
    if (repair.data.consensus === "fastmode:lowconf") warn("RWMOD_VISUAL_PIXEL_GRID_UNCERTAIN", "快速检测结果可信度低，请对照原图或尝试 full");
    if (image.width * source.height !== image.height * source.width) warn("RWMOD_VISUAL_PIXEL_GRID_ASPECT", "自动重建改变了画布宽高比，请检查主体比例");
    if (before.partial && !current.partial) warn("RWMOD_VISUAL_ALPHA_BINARY", "重建后半透明像素全部消失，请检查边缘与阴影");
    if (teamMaskArea(source) !== teamMaskArea(image)) warn("RWMOD_VISUAL_TEAM_MASK_CHANGED", "静态队伍色候选区域占比发生变化，请检查换色效果");
  }
  if (!current.bounds) warn("RWMOD_VISUAL_EMPTY_SPRITE", "图片完全透明，无法作为可见贴图");
  else if (!current.transparent) warn("RWMOD_VISUAL_BACKGROUND_OPAQUE", "没有完全透明的背景像素，清理隐藏颜色不能替代抠图");
  else if (current.bounds.x === 0 || current.bounds.y === 0 || current.bounds.x + current.bounds.width === image.width
    || current.bounds.y + current.bounds.height === image.height) warn("RWMOD_VISUAL_SPRITE_EDGE", "可见像素接触画布边缘，请检查是否截断");

  checkAbort(signal);
  const cleaned = current.hiddenRgb ? await clearHiddenRgb(image).catch((cause: unknown) => {
    throw new Error("RWMOD_VISUAL_ALPHA_CLEAN_FAILED：清理后的 PNG 编码或回读校验失败", { cause });
  }) : undefined;
  checkAbort(signal);
  const changed = !!cleaned || (!!repair && (source.width !== image.width || source.height !== image.height || Buffer.compare(source.data, image.data) !== 0));
  const png = changed ? cleaned?.png ?? repair?.png : undefined;
  const data = {
    ...repair?.data, before, after: cleaned ? alphaStats(image) : current, changedPixels: current.hiddenRgb,
    inputBytes: input.byteLength, baselineBytes: cleaned?.baselineBytes ?? null, outputBytes: png?.byteLength ?? input.byteLength,
    metadataChanged: !!png && pngInfo(png).metadata !== header.metadata, status: png ? "candidate" : "unchanged",
  };
  if (data.metadataChanged) warn("RWMOD_VISUAL_PNG_METADATA_CHANGED", "候选图的附属数据有变化，请保留原始 PNG 及其来源记录");
  if (data.outputBytes > data.inputBytes) warn("RWMOD_VISUAL_PNG_SIZE_INCREASED", "候选 PNG 大于原文件");
  return { data, image, ...(png ? { png } : {}), diagnostics };
}
