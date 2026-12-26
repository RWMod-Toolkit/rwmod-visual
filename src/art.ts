import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { decodePngRgba, decodeRasterBuffer } from "./codec.js";
import { pngInfo } from "./alpha.js";
import { processPng } from "./pixel-repair.js";
import { createRgbaImage, rgbaToWire } from "./pixels.js";
import { diagnostic, visualOk } from "./result.js";
import type { VisualArtifact } from "./types.js";
import type { EffectiveVisualConfig } from "./unit.js";
import { VISUAL_LIMITS } from "./limits.js";
import { licenseFor, licenses, searchImages, type ReferenceIndex } from "./reference-index.js";

type Input = Record<string, unknown>;
type Project = ReferenceIndex & {
  unit(path: string): EffectiveVisualConfig;
  isSpriteSheet(path: string): boolean;
};

const localBridge = new URL("../../../packages/core/dist/visual-bridge.js", import.meta.url);
const hasBridge = () => process.env["RWMOD_VISUAL_CORE"] !== undefined || existsSync(localBridge);

export async function openProject(root: string, library = false): Promise<Project> {
  if (!hasBridge()) throw new Error("RWMOD_VISUAL_CORE_REQUIRED：请通过主工具包启动，以读取项目索引");
  const url = process.env["RWMOD_VISUAL_CORE"] ?? localBridge.href;
  const bridge = await import(url) as { openVisualProject(path: string, library: boolean): Promise<Project> };
  return bridge.openVisualProject(root, library);
}

// 只从宿主环境或安装目录的本地配置读取路径。项目和请求都不能指定程序或库根。
async function setting(name: "RWMOD_PIXELFIXER" | "RWMOD_ART_REFERENCES"): Promise<string | undefined> {
  let path: unknown = process.env[name];
  if (path === undefined) {
    const file = new URL("../.local/art.json", import.meta.url);
    const text = await readFile(file, "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (text !== undefined) {
      try {
        const local = JSON.parse(text.replace(/^\uFEFF/u, ""));
        if (!local || typeof local !== "object" || Array.isArray(local)) throw new Error();
        path = local[name];
      } catch {
        throw new Error("RWMOD_VISUAL_ART_CONFIG：请检查安装目录的 .local/art.json，需为有效 JSON 对象");
      }
    }
  }
  if (path === undefined || path === "") return undefined;
  if (typeof path !== "string" || !isAbsolute(path)) throw new Error(`RWMOD_VISUAL_ART_CONFIG：${name} 需要本机绝对路径`);
  return path;
}

export async function projectRoot(input: Input): Promise<string> {
  if (typeof input["project"] !== "string" || !input["project"].trim()) throw new Error("RWMOD_VISUAL_PROJECT_REQUIRED：需要项目目录");
  const path = await realpath(resolve(input["project"]));
  return (await stat(path)).isFile() ? dirname(path) : path;
}

export async function safeProjectFile(input: Input): Promise<string> {
  const root = await projectRoot(input);
  if (typeof input["path"] !== "string") throw new Error("RWMOD_VISUAL_PROJECT_REQUIRED：需要项目相对路径");
  const candidate = resolve(root, input["path"]);
  const outside = (file: string) => {
    const path = relative(root, file);
    return path === ".." || path.startsWith("../") || path.startsWith("..\\") || isAbsolute(path);
  };
  if (outside(candidate)) throw new Error("RWMOD_VISUAL_PATH_ESCAPE：资源路径超出项目");
  const file = await realpath(candidate);
  if (outside(file)) throw new Error("RWMOD_VISUAL_SYMLINK_ESCAPE：资源链接超出项目");
  return file;
}

async function referenceRoot(input: Input) {
  if (input["source"] !== "library") return projectRoot(input);
  const path = await setting("RWMOD_ART_REFERENCES");
  if (!path) return undefined;
  const root = await realpath(path).catch(() => undefined);
  if (!root || !(await stat(root)).isDirectory()) throw new Error("RWMOD_VISUAL_REFERENCE_UNAVAILABLE：本地参考目录不可用，请检查 RWMOD_ART_REFERENCES");
  return root;
}

export async function references(input: Input, signal?: AbortSignal) {
  const source = input["source"] ?? "project", kind = input["kind"] ?? "image";
  const offset = input["offset"] ?? 0, limit = input["limit"] ?? 10, query = input["query"] ?? "";
  if ((source !== "library" && source !== "project") || (kind !== "image" && kind !== "unit") || typeof query !== "string" ||
      ["thumbnail", "details"].some(key => input[key] !== undefined && typeof input[key] !== "boolean") ||
      typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
      typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new Error("RWMOD_VISUAL_REFERENCE_INVALID：请检查来源、种类和分页参数");
  }
  const root = await referenceRoot(input);
  if (!root) return visualOk({ source, items: [], nextOffset: null }, { diagnostics: [
    diagnostic("info", "RWMOD_VISUAL_REFERENCE_UNCONFIGURED", "未配置本地参考素材目录，可设置 RWMOD_ART_REFERENCES，仍可使用当前模组或会话图片。"),
  ] });
  const project = await openProject(root, source === "library");
  if (input["thumbnail"] || input["details"] || ["width","height","frames","transparency","dominantColor","unit"].some(key => input[key] !== undefined)) {
    if (kind !== "image") throw new Error("RWMOD_VISUAL_REFERENCE_INVALID：图片筛选只适用于 kind=image");
    return searchImages(project, input, source, query.trim(), offset, limit, path => safeProjectFile({ project: project.projectRoot, path }), signal);
  }
  return visualOk({ source, ...project.references(kind, query.trim(), offset, limit) });
}

export async function libraryInput(input: Input): Promise<Input | undefined> {
  const root = await referenceRoot(input);
  if (!root) return undefined;
  const path = input["path"];
  if (typeof path !== "string" || /(?:^|[\\/])\.|:|^[\\/]/u.test(path) || !/\.(?:ini|template|png|jpe?g|webp|bmp|gif)$/iu.test(path)) {
    throw new Error("RWMOD_VISUAL_REFERENCE_INVALID：请使用参考库内的单位或图片相对路径");
  }
  const file = await safeProjectFile({ project: root, path });
  if (relative(resolve(root, path), file) || !(await stat(file)).isFile()) {
    throw new Error("RWMOD_VISUAL_REFERENCE_INVALID：参考素材必须是库内普通文件");
  }
  const value: Input = { ...input, project: root, path };
  for (const key of ["source", "document", "effectiveConfig", "officialAssetsRoot", "effectSource", "image", "input", "width", "height", "data"]) delete value[key];
  if (/\.(ini|template)$/iu.test(path)) value["effectiveConfig"] = (await openProject(root, true)).unit(path);
  return value;
}

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function assertOutsideLibrary(target: string) {
  const library = await setting("RWMOD_ART_REFERENCES");
  if (library) {
    const path = relative(await realpath(library).catch(() => resolve(library)), target);
    if (!isAbsolute(path) && path !== ".." && !/^[.][.][\\/]/u.test(path)) {
      throw new Error("RWMOD_VISUAL_LIBRARY_READONLY：参考库只读，请使用独立项目");
    }
  }
}

export async function managedDirectory(root: string, path: string): Promise<string> {
  await assertOutsideLibrary(join(root, path));
  let current = root;
  for (const segment of path.split("/")) {
    if (!segment || segment === "." || segment === "..") throw new Error("RWMOD_VISUAL_ARTIFACT_PATH：产物路径无效");
    current = join(current, segment);
    await mkdir(current).catch(error => { if (error.code !== "EEXIST") throw error; });
    if (!(await lstat(current)).isDirectory() || relative(current, await realpath(current))) {
      throw new Error("RWMOD_VISUAL_ARTIFACT_PATH：产物目录不能是链接或普通文件");
    }
  }
  return current;
}

const reviews = (root: string) => managedDirectory(root, ".rwmod/visual-reviews");
const candidate = /^\.rwmod\/visual-reviews\/[0-9a-f-]{36}\/(?:original|original-data|clean|clean-sheet|repair|board|board-sheet)\.png$/u;
const dataTexture = /(?:^|[\/_.-])(?:normal|normals|heightmap|roughness|metallic|occlusion|data)(?:[_.-]|$)/iu;

export async function publish(root: string, name: string, bytes: Uint8Array, signal?: AbortSignal): Promise<VisualArtifact> {
  const dir = join(await reviews(root), randomUUID());
  await mkdir(dir);
  const target = join(dir, name + ".png"), temp = target + ".tmp";
  try {
    await writeFile(temp, bytes, { flag: "wx", signal });
    signal?.throwIfAborted();
    await rename(temp, target);
  } finally {
    await unlink(temp).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
  return { path: relative(root, target).replaceAll("\\", "/"), mime: "image/png", bytes: bytes.length, sha256: hash(bytes) };
}

export async function candidateBytes(project: string, path: string, sha256: string) {
  if (!candidate.test(path)) throw new Error("无效候选路径");
  const data = await readFile(await safeProjectFile({ project, path }));
  if (hash(data) !== sha256) throw new Error("候选哈希已变化，请重新预览");
  return data;
}

async function decodeStaticPng(bytes: Buffer) {
  return (pngInfo(bytes, false).rgba ? decodePngRgba(bytes) : await decodeRasterBuffer(bytes)).image;
}

export async function inspectPng(input: Input) {
  return decodeStaticPng((await readPng(input)).bytes);
}

export async function boardReference(input: Input, source?: "project" | "library", expectedHash?: unknown, staticPng = true) {
  if (expectedHash !== undefined && (typeof expectedHash !== "string" || !/^[0-9a-f]{64}$/iu.test(expectedHash))) {
    throw new Error("RWMOD_VISUAL_REFERENCE_INVALID：expectedHash 必须是图片的 SHA-256");
  }
  const root = await projectRoot(input);
  const file = await safeProjectFile(input);
  const path = relative(root, file).replaceAll("\\", "/");
  if (!source && !/\.png$/iu.test(path)) throw new Error("RWMOD_VISUAL_PNG_INVALID：需要有效的 PNG 文件");
  const bytes = await readImageBytes(file);
  const contentHash = hash(bytes);
  if (expectedHash !== undefined && contentHash !== expectedHash.toLowerCase()) {
    throw new Error("RWMOD_VISUAL_SOURCE_CHANGED：参考图已变化，请重新检索和取色：" + path);
  }
  const table = await licenses(root, path => safeProjectFile({ project: root, path }));
  const image = staticPng && /\.png$/iu.test(path) ? await decodeStaticPng(bytes) : (await decodeRasterBuffer(bytes)).image;
  return { image, origin: { source: source ?? "project" as const, path, contentHash, license: licenseFor(table[path], contentHash) } };
}

async function readImageBytes(file: string) {
  const info = await stat(file);
  if (!info.isFile() || info.size > VISUAL_LIMITS.requestBodyBytes) throw new Error("RWMOD_VISUAL_IMAGE_INVALID：图片需要是限额内的普通文件");
  return readFile(file);
}

async function readPng(input: Input) {
  const file = await safeProjectFile(input);
  if (!/\.png$/iu.test(file)) throw new Error("RWMOD_VISUAL_PNG_INVALID：需要有效的 PNG 文件");
  const bytes = await readImageBytes(file);
  return { file, bytes };
}

export async function artOperation(operation: string, input: Input, signal?: AbortSignal) {
  if (input["source"] !== undefined && input["source"] !== "project") throw new Error("RWMOD_VISUAL_LIBRARY_READONLY：请在目标项目处理素材");
  const root = await projectRoot(input);
  if (operation === "import-png") {
    if (typeof input["png"] !== "string") throw new Error("RWMOD_VISUAL_PNG_INVALID：需要 PNG 文件内容");
    const data = Buffer.from(input["png"], "base64");
    if (data.toString("base64") !== input["png"]) throw new Error("RWMOD_VISUAL_PNG_INVALID：需要有效的 Base64 编码");
    const image = await decodeStaticPng(data);
    const name = dataTexture.test(String(input["fileName"] ?? "")) ? "original-data" : "original";
    return visualOk({ width: image.width, height: image.height }, { artifacts: [await publish(root, name, data, signal)] });
  }
  const { file, bytes } = await readPng(input);
  const path = relative(root, file).replaceAll("\\", "/");
  const managed = candidate.test(path);
  if (/^\.rwmod\//iu.test(path) && !managed) throw new Error("RWMOD_VISUAL_ARTIFACT_PATH：请选择项目贴图或受管候选");
  if (dataTexture.test(path)) {
    throw new Error("RWMOD_VISUAL_DATA_TEXTURE：数据贴图可能使用透明区颜色，已跳过处理");
  }
  const repair = operation === "pixel-repair";
  if (repair) {
    if ((input["totalFrames"] ?? 1) !== 1 || (managed ? path.endsWith("-sheet.png") : hasBridge() && (await openProject(root)).isSpriteSheet(path))) {
      throw new Error("RWMOD_VISUAL_SPRITE_SHEET：多帧素材请先按有效帧格拆分，再统一像素网格与锚点");
    }
  }
  const executable = repair ? await setting("RWMOD_PIXELFIXER") : undefined;
  const result = await processPng(bytes, {
    tempRoot: repair ? await reviews(root) : root, ...(signal ? { signal } : {}),
    ...(repair ? { grid: input["grid"] ?? { kind: "detect" }, ...(executable ? { executable } : {}) } : {}),
  });
  const data = { ...result.data, inputHash: hash(bytes) };
  const sheet = result.png && !repair && (managed ? path.endsWith("-sheet.png") : hasBridge() && (await openProject(root)).isSpriteSheet(path));
  if (hash(await readFile(file)) !== data.inputHash) throw new Error("RWMOD_VISUAL_SOURCE_CHANGED：输入已更改，请重新处理");
  if (!result.png) return visualOk(data, { diagnostics: result.diagnostics });
  const image = input["includeImage"] === false
    ? { width: result.image.width, height: result.image.height }
    : rgbaToWire(result.image);
  const artifact = await publish(root, repair ? "repair" : sheet ? "clean-sheet" : "clean", result.png, signal);
  return visualOk({ ...data, image }, { artifacts: [artifact], diagnostics: result.diagnostics });
}

export async function compareFrame(input: Input) {
  const decode = (path: unknown) => inspectPng({ ...input, path });
  const engine = await decode(input["path"]), preview = await decode(input["preview"]);
  const width = Math.max(engine.width, preview.width), height = Math.max(engine.height, preview.height);
  const difference = createRgbaImage(width, height);
  let differingPixels = 0, union = 0, intersection = 0, error = 0;
  const sample = (image: typeof engine, x: number, y: number, channel: number) => {
    x -= Math.floor((width - image.width) / 2);
    y -= Math.floor((height - image.height) / 2);
    if (x < 0 || y < 0 || x >= image.width || y >= image.height) return 0;
    const i = (y * image.width + x) * 4;
    return Math.round(image.data[i + channel]! * image.data[i + 3]! / 255);
  };
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const offset = (y * width + x) * 4;
    let a = 0, b = 0, delta = 0;
    for (let c = 0; c < 3; c++) {
      const left = sample(engine, x, y, c), right = sample(preview, x, y, c);
      a |= left; b |= right;
      const d = Math.abs(left - right);
      difference.data[offset + c] = d;
      delta += d;
    }
    difference.data[offset + 3] = 255;
    if (a || b) union++;
    if (a && b) intersection++;
    if (delta) differingPixels++;
    error += delta;
  }
  const aligned = engine.width !== preview.width || engine.height !== preview.height;
  return visualOk({ width, height, differingPixels, union, intersection, mae: union ? error / (union * 3) : 0,
    iou: union ? intersection / union : 1, image: rgbaToWire(difference) },
    { warnings: [
      ...(aligned ? ["画布尺寸不同，按中心补透明边距后在黑底对比，未缩放。"] : []),
      ...(!union ? ["两帧在黑底均无可见区域，无法据此确认轮廓或透明度一致。"] : []),
    ] });
}
