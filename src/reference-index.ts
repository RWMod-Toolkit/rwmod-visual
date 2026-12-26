import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { alphaStats } from "./alpha.js";
import { decodeRasterBuffer } from "./codec.js";
import { VISUAL_LIMITS } from "./limits.js";
import { resizeRgbaNearest, rgbaToWire } from "./pixels.js";
import { diagnostic, visualOk } from "./result.js";
import type { RgbaImage, VisualDiagnostic } from "./types.js";

type Row = { path: string; name: string; width?: number; height?: number };
type Usage = {
  path: string; section: string | null; propertyKey: string; usage: string;
  frame: { count: number; widthPx: number; heightPx: number };
};
export interface ReferenceIndex {
  projectRoot: string;
  projectId: string;
  projectHash: string;
  references(kind: "unit" | "image", query: string, offset: number, limit: number): { items: Row[]; nextOffset: number | null };
  asset(path: string): {
    contentHash: string; visual: { frameCount: number } | null;
    references: Usage[]; referenceCount: number; truncated: boolean;
  };
}

type ResolveFile = (path: string) => Promise<string>;
type Input = Record<string, unknown>;
const licensePath = ".rwmod/art-licenses.json";

export async function licenses(root: string, file: ResolveFile): Promise<Input> {
  try {
    const actual = await file(licensePath);
    const info = await stat(actual);
    if (relative(resolve(root, licensePath), actual) || !info.isFile() || info.size > 1024 * 1024) throw new Error();
    const records = JSON.parse((await readFile(actual, "utf8")).replace(/^\uFEFF/u, ""));
    if (!records || typeof records !== "object" || Array.isArray(records)) throw new Error();
    return records;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error("RWMOD_VISUAL_LICENSE_INVALID：请检查 " + licensePath + "，应为 1 MiB 以内的普通 JSON 文件");
  }
}

export function licenseFor(value: unknown, contentHash: string) {
  const entry = value as Input | undefined;
  if (entry?.["sha256"] !== contentHash) return null;
  const license = entry["license"], source = entry["source"], attribution = entry["attribution"] ?? "";
  if (typeof license !== "string" || !license.trim() || typeof source !== "string" || !source.trim() ||
      typeof attribution !== "string" || license.length + source.length + attribution.length > 4096) return null;
  return { license, source, attribution, manifest: licensePath };
}

function colors(image: RgbaImage) {
  const counts = new Map<number, number>();
  const { data } = image;
  let teamColorPixels = 0, best = 0, max = 0, overflow = false;
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    const r = data[i]!, g = data[i + 1]!, b = data[i + 2]!;
    if (r === b && g > r) teamColorPixels++;
    if (overflow) continue;
    const color = (r << 16) | (g << 8) | b;
    const count = (counts.get(color) ?? 0) + 1;
    if (count === 1 && counts.size >= 65536) { overflow = true; continue; }
    counts.set(color, count);
    if (count > max || (count === max && color < best)) { best = color; max = count; }
  }
  return { teamColorPixels, dominantColor: max && !overflow ? "#" + best.toString(16).padStart(6, "0") : null };
}

async function analyze(project: ReferenceIndex, row: Row, hash: string, file: ResolveFile, thumbnail: boolean) {
  const path = await file(row.path);
  const info = await stat(path);
  if (!info.isFile() || relative(resolve(project.projectRoot, row.path), path) || info.size > VISUAL_LIMITS.requestBodyBytes ||
      !row.width || !row.height || Math.max(row.width, row.height) > VISUAL_LIMITS.maxSide ||
      row.width * row.height > VISUAL_LIMITS.totalPixels) throw new Error();
  const bytes = await readFile(path);
  if (createHash("sha256").update(bytes).digest("hex") !== hash) throw new Error();
  const { image } = await decodeRasterBuffer(bytes);
  const alpha = alphaStats(image), { width, height, bounds } = alpha;
  const scale = Math.min(1, 96 / Math.max(width, height));
  const preview = thumbnail && scale < 1
    ? resizeRgbaNearest(image, Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)), true)
    : image;
  return {
    ...colors(image), transparency: !bounds ? "empty" : alpha.partial ? "partial" : alpha.transparent ? "binary" : "opaque",
    margins: bounds && { left: bounds.x, top: bounds.y, right: width - bounds.x - bounds.width, bottom: height - bounds.y - bounds.height },
    ...(thumbnail ? { thumbnail: rgbaToWire(preview) } : {}),
  };
}

export async function searchImages(project: ReferenceIndex, input: Input, source: string, query: string,
  offset: number, limit: number, file: ResolveFile, signal?: AbortSignal) {
  const { width, height, frames, unit, transparency, dominantColor, thumbnail } = input;
  if ([width,height,frames].some(n => n !== undefined && (!Number.isSafeInteger(n) || Number(n) < 1)) ||
      (unit !== undefined && (typeof unit !== "string" || !unit.trim())) ||
      (transparency !== undefined && (typeof transparency !== "string" || !["opaque","binary","partial","empty"].includes(transparency))) ||
      (dominantColor !== undefined && (typeof dominantColor !== "string" || !/^#[0-9a-f]{6}$/iu.test(dominantColor)))) {
    throw new Error("RWMOD_VISUAL_REFERENCE_INVALID：请检查尺寸、帧数、引用单位、透明类型及 #RRGGBB 主色");
  }
  if (!project.asset) throw new Error("RWMOD_VISUAL_CORE_REQUIRED：请更新主工具包以查询素材引用");
  const table = await licenses(project.projectRoot, file);
  const names = new Map(project.references("unit", "", 0, Number.MAX_SAFE_INTEGER).items.map(item => [item.path, item.name]));
  const wanted = unit?.trim().toLowerCase();
  const diagnostics: VisualDiagnostic[] = [], items = [];
  let skipped = 0, nextOffset = null;
  for (const row of project.references("image", query, 0, Number.MAX_SAFE_INTEGER).items) {
    signal?.throwIfAborted();
    if ((width && width !== row.width) || (height && height !== row.height)) continue;
    const asset = project.asset(row.path);
    const containerFrames = asset.visual?.frameCount ?? 1;
    if (asset.truncated) diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_USAGE_LIMIT", row.path + " 仅核对前 1000 个引用"));
    const uses = asset.references.filter(ref => !wanted || ref.path.toLowerCase() === wanted || names.get(ref.path)?.toLowerCase() === wanted);
    if (wanted && !uses.length) continue;
    const frameCounts = [...new Set(uses.map(ref => ref.frame.count))];
    if (!uses.length || containerFrames > 1 && !frameCounts.includes(containerFrames)) frameCounts.push(containerFrames);
    if (frames !== undefined && !frameCounts.includes(Number(frames))) continue;
    let metadata;
    try {
      metadata = await analyze(project, row, asset.contentHash, file, thumbnail === true);
    } catch {
      diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_REFERENCE_SKIPPED", row.path + " 已变化、超出限制或无法解码，请重新检索或检查图片"));
      continue;
    }
    if (!metadata.dominantColor && metadata.transparency !== "empty") {
      diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_COLOR_LIMIT", row.path + " 超过 65536 种颜色，未计算主色"));
    }
    if ((transparency && transparency !== metadata.transparency) ||
        (dominantColor && dominantColor.toLowerCase() !== metadata.dominantColor)) continue;
    if (skipped++ < offset) continue;
    if (items.length === limit) { nextOffset = offset + limit; break; }
    const license = licenseFor(table[row.path], asset.contentHash);
    if (!license && Object.hasOwn(table, row.path)) {
      diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_LICENSE_STALE", row.path + " 的授权记录不完整或哈希已变化"));
    }
    const examples = frames && frames !== containerFrames ? uses.filter(ref => ref.frame.count === frames) : uses;
    items.push({ ...row, ...metadata, source, contentHash: asset.contentHash, license,
      containerFrames, frameCounts, referenceCount: asset.referenceCount, referencesTruncated: asset.truncated || examples.length > 5,
      references: examples.slice(0,5).map(({path, section, propertyKey, usage, frame}) => ({
        path, unit: names.get(path) ?? null, section, propertyKey, usage, frame,
      })),
    });
  }
  return visualOk({ source, projectId: project.projectId, projectHash: project.projectHash, items, nextOffset }, { diagnostics });
}
