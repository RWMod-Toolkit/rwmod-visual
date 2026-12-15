import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { decodeRasterBuffer, decodeRasterFile } from "./codec.js";
import { VISUAL_LIMITS } from "./limits.js";
import { getNativeVisualKernel, type NativeTextureInput } from "./native.js";
import { createRgbaImage, flipRgba, rotateRgba } from "./pixels.js";
import { diagnostic } from "./result.js";
import type { RgbaImage, VisualDiagnostic } from "./types.js";

export type Pseudo3dAxis = "x" | "y" | "z";
export type Pseudo3dRotation = 0 | 90 | 180 | 270;
export type Pseudo3dColor = readonly [number, number, number, number];

export interface Pseudo3dFileInput {
  readonly fileName: string;
  readonly data: Uint8Array | readonly number[] | string;
}

export interface Pseudo3dInput {
  readonly project?: string;
  readonly path?: string;
  readonly modelPath?: string;
  readonly model?: Pseudo3dFileInput;
  readonly modelFileName?: string;
  readonly modelData?: Uint8Array | readonly number[] | string;
  readonly texturePath?: string;
  readonly texture?: Pseudo3dFileInput;
  readonly textureFileName?: string;
  readonly textureData?: Uint8Array | readonly number[] | string;
  readonly resolution?: number;
  readonly axis?: Pseudo3dAxis;
  readonly rotation?: Pseudo3dRotation;
  readonly flipHorizontal?: boolean;
  readonly flipVertical?: boolean;
  readonly reverse?: boolean;
  readonly spriteName?: string;
  readonly outputName?: string;
  readonly name?: string;
  readonly options?: Readonly<Record<string, unknown>>;
}

export interface Pseudo3dVoxelPreview {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly color: Pseudo3dColor;
}

export interface Pseudo3dFrame {
  readonly index: number;
  readonly axis: Pseudo3dAxis;
  readonly layer: number;
  readonly image: RgbaImage;
}

export interface Pseudo3dResult {
  readonly sprite: RgbaImage;
  readonly frames: readonly Pseudo3dFrame[];
  readonly layers: readonly number[];
  readonly voxelCount: number;
  readonly previewVoxels: readonly Pseudo3dVoxelPreview[];
  readonly frameWidth: number;
  readonly frameHeight: number;
  readonly columns: number;
  readonly rows: number;
  readonly axis: Pseudo3dAxis;
  readonly resolution: number;
  readonly triangleCount: number;
  readonly sampleCount: number;
  readonly decalCode: string;
  readonly warnings: readonly string[];
  readonly diagnostics: readonly VisualDiagnostic[];
}

type Vec2 = readonly [number, number];
type Vec3 = readonly [number, number, number];
type Mat4 = readonly number[];

interface Vertex {
  readonly position: Vec3;
  readonly uv?: Vec2;
  readonly color?: Pseudo3dColor;
}

interface Material {
  readonly color: Pseudo3dColor;
  readonly texture?: RgbaImage;
}

interface Triangle {
  readonly vertices: readonly [Vertex, Vertex, Vertex];
  readonly material: Material;
}

interface Model {
  readonly triangles: readonly Triangle[];
}

interface LoadedFile {
  readonly fileName: string;
  readonly bytes: Uint8Array;
  readonly root?: string;
  readonly baseDir?: string;
}

interface Resource {
  readonly bytes: Uint8Array;
  readonly baseDir?: string;
}

type ResourceLoader = (uri: string, baseDir?: string) => Promise<Resource>;

const WHITE: Pseudo3dColor = [255, 255, 255, 255];
const PREVIEW_LIMIT = 100_000;
const GLB_JSON_CHUNK = 0x4e4f534a;
const GLB_BIN_CHUNK = 0x004e4942;

function fail(code: string, message: string): never {
  throw new Error(`${code}：${message}`);
}

function record(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("RWMOD_VISUAL_PSEUDO3D_INPUT", message);
  return value as Record<string, unknown>;
}

function option(input: Record<string, unknown>, nested: Record<string, unknown>, key: string): unknown {
  return input[key] ?? nested[key];
}

function finite(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function integer(value: unknown, fallback: number, minimum: number, maximum: number, name: string): number {
  const result = value === undefined ? fallback : value;
  if (typeof result !== "number" || !Number.isInteger(result) || result < minimum || result > maximum) {
    fail("RWMOD_VISUAL_PSEUDO3D_RESOLUTION", `${name} 必须是 ${minimum}..${maximum} 的整数`);
  }
  return result;
}

function boolean(value: unknown, fallback = false): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") fail("RWMOD_VISUAL_PSEUDO3D_INPUT", "布尔选项类型无效");
  return value;
}

function bytes(value: unknown, fileName: string): Uint8Array {
  let result: Uint8Array;
  if (value instanceof Uint8Array) result = new Uint8Array(value);
  else if (Array.isArray(value) && value.every((item) => typeof item === "number" && Number.isInteger(item) && item >= 0 && item <= 255)) result = Uint8Array.from(value as number[]);
  else if (typeof value === "string") {
    if (/\.(?:obj|gltf)$/iu.test(fileName) && !value.startsWith("data:")) result = new TextEncoder().encode(value);
    else {
      const encoded = value.startsWith("data:") ? value.slice(value.indexOf(",") + 1) : value;
      result = new Uint8Array(Buffer.from(encoded, "base64"));
    }
  } else fail("RWMOD_VISUAL_PSEUDO3D_INPUT", `文件 ${fileName} 缺少有效 data`);
  if (result.byteLength === 0) fail("RWMOD_VISUAL_PSEUDO3D_MODEL_EMPTY", `文件 ${fileName} 为空`);
  if (result.byteLength > VISUAL_LIMITS.requestBodyBytes) fail("RWMOD_VISUAL_PSEUDO3D_MODEL_SIZE_LIMIT", `文件 ${fileName} 超过 256MiB`);
  return result;
}

function inside(root: string, candidate: string): boolean {
  const escaped = relative(root, candidate);
  return escaped === "" || (escaped !== ".." && !escaped.startsWith("../") && !escaped.startsWith("..\\") && !isAbsolute(escaped));
}

async function projectRoot(path: string): Promise<string> {
  const configured = await realpath(resolve(path));
  return (await stat(configured)).isFile() ? dirname(configured) : configured;
}

async function safeFile(root: string, path: string, baseDir = root): Promise<string> {
  if (/^[A-Za-z][A-Za-z\d+.-]*:/u.test(path) || path.startsWith("//") || path.startsWith("\\\\")) {
    fail("RWMOD_VISUAL_PSEUDO3D_EXTERNAL_URI", `不允许外部资源地址：${path}`);
  }
  let decoded: string;
  try { decoded = decodeURIComponent(path.split(/[?#]/u, 1)[0] ?? path); }
  catch { fail("RWMOD_VISUAL_PSEUDO3D_PATH_INVALID", `资源路径编码无效：${path}`); }
  const candidate = resolve(baseDir, decoded);
  if (!inside(root, candidate)) fail("RWMOD_VISUAL_PATH_ESCAPE", `资源路径超出 project 根目录：${path}`);
  const real = await realpath(candidate);
  if (!inside(root, real)) fail("RWMOD_VISUAL_SYMLINK_ESCAPE", `资源符号链接超出 project 根目录：${path}`);
  if (!(await stat(real)).isFile()) fail("RWMOD_VISUAL_PSEUDO3D_FILE_REQUIRED", `资源不是文件：${path}`);
  return real;
}

function dataUri(uri: string): Uint8Array | undefined {
  const match = /^data:([^,]*?),(.*)$/su.exec(uri);
  if (match === null) return undefined;
  const metadata = match[1] ?? "";
  const payload = match[2] ?? "";
  try {
    return metadata.toLocaleLowerCase("en").includes(";base64")
      ? new Uint8Array(Buffer.from(payload, "base64"))
      : new TextEncoder().encode(decodeURIComponent(payload));
  } catch {
    fail("RWMOD_VISUAL_PSEUDO3D_DATA_URI", "模型包含无效 data URI");
  }
}

function resourceLoader(root: string | undefined): ResourceLoader {
  return async (uri, baseDir) => {
    const embedded = dataUri(uri);
    if (embedded !== undefined) return { bytes: embedded };
    if (root === undefined || baseDir === undefined) fail("RWMOD_VISUAL_PSEUDO3D_EXTERNAL_RESOURCE", `内存模型无法读取外部资源：${uri}`);
    const file = await safeFile(root, uri, baseDir);
    return { bytes: new Uint8Array(await readFile(file)), baseDir: dirname(file) };
  };
}

function fileInput(value: unknown, fileNameValue: unknown, dataValue: unknown, label: string): Pseudo3dFileInput | undefined {
  if (value !== undefined) {
    const item = record(value, `${label} 必须是 {fileName,data}`);
    if (typeof item["fileName"] !== "string" || item["fileName"].length === 0) fail("RWMOD_VISUAL_PSEUDO3D_INPUT", `${label}.fileName 无效`);
    return { fileName: item["fileName"], data: item["data"] as Uint8Array | readonly number[] | string };
  }
  if (fileNameValue === undefined && dataValue === undefined) return undefined;
  if (typeof fileNameValue !== "string" || fileNameValue.length === 0) fail("RWMOD_VISUAL_PSEUDO3D_INPUT", `${label}FileName 无效`);
  return { fileName: fileNameValue, data: dataValue as Uint8Array | readonly number[] | string };
}

async function loadInputs(input: Record<string, unknown>, nested: Record<string, unknown>): Promise<{ readonly model: LoadedFile; readonly texture?: RgbaImage }> {
  const projectValue = option(input, nested, "project");
  const root = typeof projectValue === "string" ? await projectRoot(projectValue) : undefined;
  const pathValue = option(input, nested, "path") ?? option(input, nested, "modelPath");
  let model: LoadedFile;
  if (typeof pathValue === "string") {
    if (root === undefined) fail("RWMOD_VISUAL_PROJECT_REQUIRED", "path 输入必须同时提供 project");
    const file = await safeFile(root, pathValue);
    model = { fileName: file, bytes: new Uint8Array(await readFile(file)), root, baseDir: dirname(file) };
  } else {
    const uploaded = fileInput(option(input, nested, "model"), option(input, nested, "modelFileName"), option(input, nested, "modelData"), "model");
    if (uploaded === undefined) fail("RWMOD_VISUAL_PSEUDO3D_MODEL_REQUIRED", "需要 project/path 或 model 上传数据");
    let baseDir: string | undefined;
    if (root !== undefined) {
      const proposed = resolve(root, dirname(uploaded.fileName));
      baseDir = inside(root, proposed) ? proposed : root;
    }
    model = { fileName: uploaded.fileName, bytes: bytes(uploaded.data, uploaded.fileName), ...(root === undefined ? {} : { root }), ...(baseDir === undefined ? {} : { baseDir }) };
  }
  if (model.bytes.byteLength > VISUAL_LIMITS.requestBodyBytes) fail("RWMOD_VISUAL_PSEUDO3D_MODEL_SIZE_LIMIT", "模型文件超过 256MiB");

  const texturePath = option(input, nested, "texturePath");
  if (typeof texturePath === "string") {
    if (root === undefined) fail("RWMOD_VISUAL_PROJECT_REQUIRED", "texturePath 输入必须同时提供 project");
    return { model, texture: (await decodeRasterFile(await safeFile(root, texturePath))).image };
  }
  const uploadedTexture = fileInput(option(input, nested, "texture"), option(input, nested, "textureFileName"), option(input, nested, "textureData"), "texture");
  if (uploadedTexture !== undefined) return { model, texture: (await decodeRasterBuffer(bytes(uploadedTexture.data, uploadedTexture.fileName))).image };
  return { model };
}

function colorChannel(value: number): number {
  const expanded = value >= 0 && value <= 1 ? value * 255 : value;
  return Math.max(0, Math.min(255, Math.round(expanded)));
}

function color(values: readonly number[], alpha = 1): Pseudo3dColor {
  return [colorChannel(values[0] ?? 1), colorChannel(values[1] ?? 1), colorChannel(values[2] ?? 1), colorChannel(values[3] ?? alpha)];
}

interface ObjMaterialSource {
  readonly name: string;
  readonly color: Pseudo3dColor;
  readonly textureUri?: string;
  readonly baseDir?: string;
}

function parseMtl(source: string, baseDir: string | undefined): readonly ObjMaterialSource[] {
  const result: ObjMaterialSource[] = [];
  let current: { name: string; values: number[]; alpha: number; textureUri?: string } | undefined;
  const push = (): void => {
    if (current === undefined) return;
    result.push({ name: current.name, color: color(current.values, current.alpha), ...(current.textureUri === undefined ? {} : { textureUri: current.textureUri }), ...(baseDir === undefined ? {} : { baseDir }) });
  };
  for (const rawLine of source.replace(/\\\r?\n/gu, "").split(/\r?\n/u)) {
    const line = rawLine.replace(/\s+#.*$/u, "").trim();
    if (line.length === 0) continue;
    const separator = line.search(/\s/u);
    const key = (separator < 0 ? line : line.slice(0, separator)).toLocaleLowerCase("en");
    const raw = separator < 0 ? "" : line.slice(separator).trim();
    if (key === "newmtl") { push(); current = { name: raw, values: [1, 1, 1], alpha: 1 }; }
    else if (current !== undefined && key === "kd") current.values = raw.split(/\s+/u).map(Number);
    else if (current !== undefined && key === "d") current.alpha = finite(Number(raw), 1);
    else if (current !== undefined && key === "tr") current.alpha = 1 - finite(Number(raw), 0);
    else if (current !== undefined && key === "map_kd") current.textureUri = raw;
  }
  push();
  return result;
}

function objIndex(raw: string | undefined, length: number, label: string): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed === 0) fail("RWMOD_VISUAL_PSEUDO3D_OBJ_INVALID", `${label} 索引无效`);
  const index = parsed > 0 ? parsed - 1 : length + parsed;
  if (index < 0 || index >= length) fail("RWMOD_VISUAL_PSEUDO3D_OBJ_INVALID", `${label} 索引越界`);
  return index;
}

async function parseObj(source: string, loader: ResourceLoader, baseDir: string | undefined, textureOverride: RgbaImage | undefined): Promise<Model> {
  const positions: Vec3[] = [];
  const colors: (Pseudo3dColor | undefined)[] = [];
  const uvs: Vec2[] = [];
  const faces: { readonly vertices: readonly { readonly position: number; readonly uv?: number }[]; readonly material?: string }[] = [];
  const libraries: string[] = [];
  let currentMaterial: string | undefined;
  for (const rawLine of source.replace(/\\\r?\n/gu, "").split(/\r?\n/u)) {
    const line = rawLine.replace(/\s+#.*$/u, "").trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const parts = line.split(/\s+/u);
    const key = parts.shift()?.toLocaleLowerCase("en");
    if (key === "v") {
      const values = parts.map(Number);
      if (values.length < 3 || values.slice(0, 3).some((item) => !Number.isFinite(item))) fail("RWMOD_VISUAL_PSEUDO3D_OBJ_INVALID", "OBJ 顶点无效");
      positions.push([values[0] ?? 0, values[1] ?? 0, values[2] ?? 0]);
      const start = values.length >= 7 ? values.length - 4 : values.length >= 6 ? 3 : -1;
      colors.push(start < 0 ? undefined : color(values.slice(start, start + (values.length - start))));
    } else if (key === "vt") {
      const values = parts.map(Number);
      if (values.length < 2 || !Number.isFinite(values[0]) || !Number.isFinite(values[1])) fail("RWMOD_VISUAL_PSEUDO3D_OBJ_INVALID", "OBJ UV 无效");
      uvs.push([values[0] ?? 0, values[1] ?? 0]);
    } else if (key === "usemtl") currentMaterial = parts.join(" ");
    else if (key === "mtllib") libraries.push(parts.join(" "));
    else if (key === "f") {
      if (parts.length < 3) fail("RWMOD_VISUAL_PSEUDO3D_OBJ_INVALID", "OBJ 面至少需要三个顶点");
      const vertices = parts.map((part) => {
        const indices = part.split("/");
        const position = objIndex(indices[0], positions.length, "顶点");
        const uv = indices[1] === undefined || indices[1] === "" ? undefined : objIndex(indices[1], uvs.length, "UV");
        return { position, ...(uv === undefined ? {} : { uv }) };
      });
      faces.push({ vertices, ...(currentMaterial === undefined ? {} : { material: currentMaterial }) });
    }
  }
  if (positions.length === 0 || faces.length === 0) fail("RWMOD_VISUAL_PSEUDO3D_MODEL_EMPTY", "OBJ 没有可体素化的三角面");

  const materials = new Map<string, Material>();
  for (const library of libraries) {
    const loaded = await loader(library, baseDir);
    for (const item of parseMtl(new TextDecoder().decode(loaded.bytes), loaded.baseDir ?? baseDir)) {
      let texture: RgbaImage | undefined = textureOverride;
      if (texture === undefined && item.textureUri !== undefined) texture = (await decodeRasterBuffer((await loader(item.textureUri, item.baseDir)).bytes)).image;
      materials.set(item.name, { color: item.color, ...(texture === undefined ? {} : { texture }) });
    }
  }
  const defaultMaterial: Material = { color: WHITE, ...(textureOverride === undefined ? {} : { texture: textureOverride }) };
  const triangles: Triangle[] = [];
  for (const face of faces) {
    for (let index = 1; index + 1 < face.vertices.length; index += 1) {
      const refs = [face.vertices[0], face.vertices[index], face.vertices[index + 1]] as const;
      const vertices = refs.map((item) => {
        if (item === undefined) fail("RWMOD_VISUAL_PSEUDO3D_OBJ_INVALID", "OBJ 三角面缺少顶点");
        const uv = item.uv === undefined ? undefined : uvs[item.uv];
        const vertexColor = colors[item.position];
        return { position: positions[item.position] as Vec3, ...(uv === undefined ? {} : { uv }), ...(vertexColor === undefined ? {} : { color: vertexColor }) };
      }) as unknown as readonly [Vertex, Vertex, Vertex];
      const selected = face.material === undefined ? undefined : materials.get(face.material);
      const material = selected === undefined
        ? defaultMaterial
        : textureOverride === undefined ? selected : { ...selected, texture: textureOverride };
      triangles.push({ vertices, material });
    }
  }
  return { triangles };
}

function jsonRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", `${label} 必须是对象`);
  return value as Record<string, unknown>;
}

function jsonArray(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", `${label} 必须是数组`);
  return value;
}

function glb(bytesValue: Uint8Array): { readonly json: Record<string, unknown>; readonly binary?: Uint8Array } {
  if (bytesValue.byteLength < 20) fail("RWMOD_VISUAL_PSEUDO3D_GLB_INVALID", "GLB 文件过短");
  const view = new DataView(bytesValue.buffer, bytesValue.byteOffset, bytesValue.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2 || view.getUint32(8, true) !== bytesValue.byteLength) {
    fail("RWMOD_VISUAL_PSEUDO3D_GLB_INVALID", "GLB 文件头无效或不是 2.0");
  }
  let offset = 12;
  let json: Record<string, unknown> | undefined;
  let binary: Uint8Array | undefined;
  while (offset + 8 <= bytesValue.byteLength) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + length;
    if (end > bytesValue.byteLength) fail("RWMOD_VISUAL_PSEUDO3D_GLB_INVALID", "GLB chunk 越界");
    if (type === GLB_JSON_CHUNK) {
      try { json = jsonRecord(JSON.parse(new TextDecoder().decode(bytesValue.subarray(start, end)).replace(/\0+$/u, "")), "GLB JSON"); }
      catch (error) { fail("RWMOD_VISUAL_PSEUDO3D_GLB_INVALID", `GLB JSON 无效：${error instanceof Error ? error.message : String(error)}`); }
    } else if (type === GLB_BIN_CHUNK && binary === undefined) binary = bytesValue.slice(start, end);
    offset = end;
  }
  if (json === undefined) fail("RWMOD_VISUAL_PSEUDO3D_GLB_INVALID", "GLB 缺少 JSON chunk");
  return { json, ...(binary === undefined ? {} : { binary }) };
}

function componentInfo(type: number): { readonly bytes: number; readonly read: (view: DataView, offset: number) => number; readonly signed: boolean; readonly maximum: number } {
  if (type === 5120) return { bytes: 1, read: (view, offset) => view.getInt8(offset), signed: true, maximum: 127 };
  if (type === 5121) return { bytes: 1, read: (view, offset) => view.getUint8(offset), signed: false, maximum: 255 };
  if (type === 5122) return { bytes: 2, read: (view, offset) => view.getInt16(offset, true), signed: true, maximum: 32767 };
  if (type === 5123) return { bytes: 2, read: (view, offset) => view.getUint16(offset, true), signed: false, maximum: 65535 };
  if (type === 5125) return { bytes: 4, read: (view, offset) => view.getUint32(offset, true), signed: false, maximum: 4294967295 };
  if (type === 5126) return { bytes: 4, read: (view, offset) => view.getFloat32(offset, true), signed: true, maximum: 1 };
  fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", `不支持 accessor componentType ${type}`);
}

function componentCount(type: unknown): number {
  if (type === "SCALAR") return 1;
  if (type === "VEC2") return 2;
  if (type === "VEC3") return 3;
  if (type === "VEC4") return 4;
  fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", `不支持 accessor type ${String(type)}`);
}

function normalized(value: number, info: ReturnType<typeof componentInfo>, enabled: boolean, componentType: number): number {
  if (!enabled || componentType === 5126) return value;
  return info.signed ? Math.max(-1, value / info.maximum) : value / info.maximum;
}

function accessorReader(json: Record<string, unknown>, buffers: readonly Uint8Array[]): (index: number) => readonly number[][] {
  const accessors = jsonArray(json["accessors"] ?? [], "accessors");
  const views = jsonArray(json["bufferViews"] ?? [], "bufferViews");
  const readView = (viewIndex: number, count: number, components: number, componentType: number, offset: number, normalizedValues: boolean, strideOverride?: number): number[][] => {
    const item = jsonRecord(views[viewIndex], `bufferView ${viewIndex}`);
    const bufferIndex = finite(item["buffer"], -1);
    const buffer = buffers[bufferIndex];
    if (buffer === undefined) fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", `bufferView ${viewIndex} 引用了不存在的 buffer`);
    const info = componentInfo(componentType);
    const viewOffset = finite(item["byteOffset"], 0) + offset;
    const stride = strideOverride ?? finite(item["byteStride"], info.bytes * components);
    if (!Number.isInteger(viewOffset) || !Number.isInteger(stride) || stride < info.bytes * components) fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", "bufferView offset/stride 无效");
    const end = count === 0 ? viewOffset : viewOffset + (count - 1) * stride + components * info.bytes;
    const declaredLength = finite(item["byteLength"], buffer.byteLength);
    const absoluteStart = viewOffset;
    if (absoluteStart < 0 || end > finite(item["byteOffset"], 0) + declaredLength || end > buffer.byteLength) fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", "accessor 数据越界");
    const data = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    return Array.from({ length: count }, (_, element) => Array.from({ length: components }, (_, component) => {
      const value = info.read(data, absoluteStart + element * stride + component * info.bytes);
      return normalized(value, info, normalizedValues, componentType);
    }));
  };
  return (index) => {
    const accessor = jsonRecord(accessors[index], `accessor ${index}`);
    const count = finite(accessor["count"], -1);
    const componentType = finite(accessor["componentType"], -1);
    const components = componentCount(accessor["type"]);
    if (!Number.isInteger(count) || count < 0 || !Number.isInteger(componentType)) fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", `accessor ${index} 元数据无效`);
    const viewIndex = accessor["bufferView"];
    const result = viewIndex === undefined
      ? Array.from({ length: count }, () => Array<number>(components).fill(0))
      : readView(finite(viewIndex, -1), count, components, componentType, finite(accessor["byteOffset"], 0), accessor["normalized"] === true);
    if (accessor["sparse"] !== undefined) {
      const sparse = jsonRecord(accessor["sparse"], `accessor ${index}.sparse`);
      const sparseCount = finite(sparse["count"], -1);
      const indices = jsonRecord(sparse["indices"], "sparse.indices");
      const values = jsonRecord(sparse["values"], "sparse.values");
      const indexType = finite(indices["componentType"], -1);
      if (!Number.isInteger(sparseCount) || sparseCount < 0) fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", "sparse.count 无效");
      const sparseIndices = readView(finite(indices["bufferView"], -1), sparseCount, 1, indexType, finite(indices["byteOffset"], 0), false, componentInfo(indexType).bytes);
      const sparseValues = readView(finite(values["bufferView"], -1), sparseCount, components, componentType, finite(values["byteOffset"], 0), accessor["normalized"] === true, componentInfo(componentType).bytes * components);
      for (let sparseIndex = 0; sparseIndex < sparseCount; sparseIndex += 1) {
        const target = sparseIndices[sparseIndex]?.[0];
        if (!Number.isInteger(target) || (target ?? -1) < 0 || (target ?? count) >= count) fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", "sparse 索引越界");
        result[target as number] = sparseValues[sparseIndex] ?? [];
      }
    }
    return result;
  };
}

function identity(): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function multiply(a: Mat4, b: Mat4): number[] {
  const result = Array<number>(16).fill(0);
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      for (let index = 0; index < 4; index += 1) result[column * 4 + row] = (result[column * 4 + row] ?? 0) + (a[index * 4 + row] ?? 0) * (b[column * 4 + index] ?? 0);
    }
  }
  return result;
}

function nodeMatrix(node: Record<string, unknown>): Mat4 {
  if (Array.isArray(node["matrix"]) && node["matrix"].length === 16 && node["matrix"].every((item) => typeof item === "number" && Number.isFinite(item))) return node["matrix"] as number[];
  const translation = Array.isArray(node["translation"]) ? node["translation"].map(Number) : [0, 0, 0];
  const rotation = Array.isArray(node["rotation"]) ? node["rotation"].map(Number) : [0, 0, 0, 1];
  const scale = Array.isArray(node["scale"]) ? node["scale"].map(Number) : [1, 1, 1];
  const [x, y, z, w] = [rotation[0] ?? 0, rotation[1] ?? 0, rotation[2] ?? 0, rotation[3] ?? 1];
  const [sx, sy, sz] = [scale[0] ?? 1, scale[1] ?? 1, scale[2] ?? 1];
  return [
    (1 - 2 * y * y - 2 * z * z) * sx, (2 * x * y + 2 * w * z) * sx, (2 * x * z - 2 * w * y) * sx, 0,
    (2 * x * y - 2 * w * z) * sy, (1 - 2 * x * x - 2 * z * z) * sy, (2 * y * z + 2 * w * x) * sy, 0,
    (2 * x * z + 2 * w * y) * sz, (2 * y * z - 2 * w * x) * sz, (1 - 2 * x * x - 2 * y * y) * sz, 0,
    translation[0] ?? 0, translation[1] ?? 0, translation[2] ?? 0, 1,
  ];
}

function transform(position: readonly number[], matrix: Mat4): Vec3 {
  const x = position[0] ?? 0, y = position[1] ?? 0, z = position[2] ?? 0;
  const w = (matrix[3] ?? 0) * x + (matrix[7] ?? 0) * y + (matrix[11] ?? 0) * z + (matrix[15] ?? 1);
  const divisor = w === 0 ? 1 : w;
  return [
    ((matrix[0] ?? 0) * x + (matrix[4] ?? 0) * y + (matrix[8] ?? 0) * z + (matrix[12] ?? 0)) / divisor,
    ((matrix[1] ?? 0) * x + (matrix[5] ?? 0) * y + (matrix[9] ?? 0) * z + (matrix[13] ?? 0)) / divisor,
    ((matrix[2] ?? 0) * x + (matrix[6] ?? 0) * y + (matrix[10] ?? 0) * z + (matrix[14] ?? 0)) / divisor,
  ];
}

function triangleIndices(mode: number, indices: readonly number[]): readonly (readonly [number, number, number])[] {
  const result: [number, number, number][] = [];
  if (mode === 4) {
    for (let index = 0; index + 2 < indices.length; index += 3) result.push([indices[index] ?? 0, indices[index + 1] ?? 0, indices[index + 2] ?? 0]);
  } else if (mode === 5) {
    for (let index = 0; index + 2 < indices.length; index += 1) result.push(index % 2 === 0 ? [indices[index] ?? 0, indices[index + 1] ?? 0, indices[index + 2] ?? 0] : [indices[index + 1] ?? 0, indices[index] ?? 0, indices[index + 2] ?? 0]);
  } else if (mode === 6) {
    for (let index = 1; index + 1 < indices.length; index += 1) result.push([indices[0] ?? 0, indices[index] ?? 0, indices[index + 1] ?? 0]);
  } else fail("RWMOD_VISUAL_PSEUDO3D_GLTF_PRIMITIVE_MODE", `仅支持 TRIANGLES/TRIANGLE_STRIP/TRIANGLE_FAN，收到 mode=${mode}`);
  return result;
}

async function parseGltf(json: Record<string, unknown>, binary: Uint8Array | undefined, loader: ResourceLoader, baseDir: string | undefined, textureOverride: RgbaImage | undefined): Promise<Model> {
  const bufferDefs = jsonArray(json["buffers"] ?? [], "buffers");
  const buffers: Uint8Array[] = [];
  for (let index = 0; index < bufferDefs.length; index += 1) {
    const item = jsonRecord(bufferDefs[index], `buffer ${index}`);
    const uri = item["uri"];
    const data = typeof uri === "string" ? (await loader(uri, baseDir)).bytes : index === 0 ? binary : undefined;
    if (data === undefined) fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", `buffer ${index} 缺少 uri/BIN 数据`);
    const declared = finite(item["byteLength"], data.byteLength);
    if (!Number.isInteger(declared) || declared < 0 || declared > data.byteLength) fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", `buffer ${index} 长度无效`);
    buffers.push(data);
  }
  const readAccessor = accessorReader(json, buffers);
  const views = jsonArray(json["bufferViews"] ?? [], "bufferViews");
  const images = jsonArray(json["images"] ?? [], "images");
  const textures = jsonArray(json["textures"] ?? [], "textures");
  const imageCache = new Map<number, Promise<RgbaImage>>();
  const loadImage = (index: number): Promise<RgbaImage> => {
    const cached = imageCache.get(index);
    if (cached !== undefined) return cached;
    const promise = (async () => {
      const item = jsonRecord(images[index], `image ${index}`);
      if (typeof item["uri"] === "string") return (await decodeRasterBuffer((await loader(item["uri"], baseDir)).bytes)).image;
      const viewIndex = finite(item["bufferView"], -1);
      const view = jsonRecord(views[viewIndex], `image ${index}.bufferView`);
      const buffer = buffers[finite(view["buffer"], -1)];
      if (buffer === undefined) fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", `image ${index} 引用了不存在的 buffer`);
      const start = finite(view["byteOffset"], 0);
      const length = finite(view["byteLength"], -1);
      if (!Number.isInteger(start) || !Number.isInteger(length) || start < 0 || length < 0 || start + length > buffer.byteLength) fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", `image ${index} 数据越界`);
      return (await decodeRasterBuffer(buffer.subarray(start, start + length))).image;
    })();
    imageCache.set(index, promise);
    return promise;
  };

  const materialDefs = jsonArray(json["materials"] ?? [], "materials");
  const materials: Material[] = [];
  for (let index = 0; index < materialDefs.length; index += 1) {
    const item = jsonRecord(materialDefs[index], `material ${index}`);
    const pbr = item["pbrMetallicRoughness"] === undefined ? {} : jsonRecord(item["pbrMetallicRoughness"], `material ${index}.pbrMetallicRoughness`);
    const factor = Array.isArray(pbr["baseColorFactor"]) ? pbr["baseColorFactor"].map(Number) : [1, 1, 1, 1];
    let texture = textureOverride;
    if (texture === undefined && pbr["baseColorTexture"] !== undefined) {
      const textureInfo = jsonRecord(pbr["baseColorTexture"], "baseColorTexture");
      const textureDef = jsonRecord(textures[finite(textureInfo["index"], -1)], "texture");
      texture = await loadImage(finite(textureDef["source"], -1));
    }
    materials.push({ color: color(factor), ...(texture === undefined ? {} : { texture }) });
  }
  const defaultMaterial: Material = { color: WHITE, ...(textureOverride === undefined ? {} : { texture: textureOverride }) };
  const meshes = jsonArray(json["meshes"] ?? [], "meshes");
  const nodes = jsonArray(json["nodes"] ?? [], "nodes");
  const scenes = jsonArray(json["scenes"] ?? [], "scenes");
  const activeScene = finite(json["scene"], 0);
  let roots: readonly unknown[];
  if (scenes.length > 0) roots = jsonArray(jsonRecord(scenes[activeScene] ?? scenes[0], "scene")["nodes"] ?? [], "scene.nodes");
  else {
    const children = new Set<number>();
    for (const node of nodes) for (const child of (Array.isArray(jsonRecord(node, "node")["children"]) ? jsonRecord(node, "node")["children"] as unknown[] : [])) if (typeof child === "number") children.add(child);
    roots = nodes.map((_, index) => index).filter((index) => !children.has(index));
  }
  const triangles: Triangle[] = [];
  const visit = (nodeIndex: number, parent: Mat4, stack: ReadonlySet<number>): void => {
    if (stack.has(nodeIndex)) fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", "节点层级包含循环引用");
    const node = jsonRecord(nodes[nodeIndex], `node ${nodeIndex}`);
    const world = multiply(parent, nodeMatrix(node));
    const meshIndex = node["mesh"];
    if (typeof meshIndex === "number") {
      const mesh = jsonRecord(meshes[meshIndex], `mesh ${meshIndex}`);
      for (const primitiveValue of jsonArray(mesh["primitives"] ?? [], `mesh ${meshIndex}.primitives`)) {
        const primitive = jsonRecord(primitiveValue, "primitive");
        const attributes = jsonRecord(primitive["attributes"], "primitive.attributes");
        const positionIndex = finite(attributes["POSITION"], -1);
        const positions = readAccessor(positionIndex);
        if (positions.some((item) => item.length < 3)) fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", "POSITION 必须是 VEC3");
        const texcoords = typeof attributes["TEXCOORD_0"] === "number" ? readAccessor(attributes["TEXCOORD_0"]) : undefined;
        const vertexColors = typeof attributes["COLOR_0"] === "number" ? readAccessor(attributes["COLOR_0"]) : undefined;
        const indices = typeof primitive["indices"] === "number"
          ? readAccessor(primitive["indices"]).map((item) => item[0] ?? -1)
          : positions.map((_, index) => index);
        const materialIndex = finite(primitive["material"], -1);
        const material = materialIndex >= 0 ? materials[materialIndex] : defaultMaterial;
        if (material === undefined) fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", `material ${materialIndex} 不存在`);
        for (const indicesValue of triangleIndices(finite(primitive["mode"], 4), indices)) {
          if (indicesValue.some((item) => !Number.isInteger(item) || item < 0 || item >= positions.length)) fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", "primitive 索引越界");
          const vertices = indicesValue.map((vertexIndex) => {
            const uvValue = texcoords?.[vertexIndex];
            const colorValue = vertexColors?.[vertexIndex];
            return {
              position: transform(positions[vertexIndex] ?? [], world),
              ...(uvValue === undefined ? {} : { uv: [uvValue[0] ?? 0, uvValue[1] ?? 0] as Vec2 }),
              ...(colorValue === undefined ? {} : { color: color(colorValue) }),
            };
          }) as unknown as readonly [Vertex, Vertex, Vertex];
          triangles.push({ vertices, material });
        }
      }
    }
    const next = new Set(stack); next.add(nodeIndex);
    for (const child of (Array.isArray(node["children"]) ? node["children"] : [])) {
      if (typeof child !== "number" || !Number.isInteger(child) || child < 0 || child >= nodes.length) fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", "node.children 索引无效");
      visit(child, world, next);
    }
  };
  for (const rootValue of roots) {
    if (typeof rootValue !== "number" || !Number.isInteger(rootValue) || rootValue < 0 || rootValue >= nodes.length) fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", "scene.nodes 索引无效");
    visit(rootValue, identity(), new Set());
  }
  if (triangles.length === 0) fail("RWMOD_VISUAL_PSEUDO3D_MODEL_EMPTY", "GLTF/GLB 没有可体素化的三角面");
  return { triangles };
}

async function parseModel(file: LoadedFile, textureOverride: RgbaImage | undefined): Promise<Model> {
  const extension = extname(file.fileName).toLocaleLowerCase("en");
  const loader = resourceLoader(file.root);
  if (extension === ".obj") return parseObj(new TextDecoder().decode(file.bytes), loader, file.baseDir, textureOverride);
  if (extension === ".gltf") {
    let json: Record<string, unknown>;
    try { json = jsonRecord(JSON.parse(new TextDecoder().decode(file.bytes)), "GLTF"); }
    catch (error) { fail("RWMOD_VISUAL_PSEUDO3D_GLTF_INVALID", `GLTF JSON 无效：${error instanceof Error ? error.message : String(error)}`); }
    return parseGltf(json, undefined, loader, file.baseDir, textureOverride);
  }
  if (extension === ".glb") {
    const parsed = glb(file.bytes);
    return parseGltf(parsed.json, parsed.binary, loader, file.baseDir, textureOverride);
  }
  fail("RWMOD_VISUAL_PSEUDO3D_MODEL_FORMAT", "仅支持 OBJ、GLTF 和 GLB 模型");
}

function normalizedModel(model: Model, resolution: number): Model {
  const positions = model.triangles.flatMap((triangle) => triangle.vertices.map((vertex) => vertex.position));
  const minimum: number[] = [Infinity, Infinity, Infinity];
  const maximum: number[] = [-Infinity, -Infinity, -Infinity];
  for (const position of positions) for (let axis = 0; axis < 3; axis += 1) {
    minimum[axis] = Math.min(minimum[axis] ?? Infinity, position[axis] ?? 0);
    maximum[axis] = Math.max(maximum[axis] ?? -Infinity, position[axis] ?? 0);
  }
  const spans = maximum.map((value, axis) => value - (minimum[axis] ?? 0));
  const longest = Math.max(...spans);
  if (!(longest > 0) || !Number.isFinite(longest)) fail("RWMOD_VISUAL_PSEUDO3D_MODEL_EMPTY", "模型包围盒为空");
  const scale = resolution === 1 ? 0 : (resolution - 1) / longest;
  const padding = spans.map((span) => ((resolution - 1) - span * scale) / 2);
  return {
    triangles: model.triangles.map((triangle) => ({
      material: triangle.material,
      vertices: triangle.vertices.map((vertex) => ({
        ...vertex,
        position: [0, 1, 2].map((axis) => ((vertex.position[axis] ?? 0) - (minimum[axis] ?? 0)) * scale + (padding[axis] ?? 0)) as unknown as Vec3,
      })) as unknown as readonly [Vertex, Vertex, Vertex],
    })),
  };
}

function projection(position: Vec3, axis: Pseudo3dAxis): readonly [number, number, number] {
  if (axis === "x") return [position[1], position[2], position[0]];
  if (axis === "y") return [position[0], position[2], position[1]];
  return [position[0], position[1], position[2]];
}

function textureColor(image: RgbaImage, uv: Vec2): Pseudo3dColor {
  const wrap = (value: number): number => ((value % 1) + 1) % 1;
  const x = Math.min(image.width - 1, Math.floor(wrap(uv[0]) * image.width));
  const y = Math.min(image.height - 1, Math.floor((1 - wrap(uv[1])) * image.height));
  const offset = (y * image.width + x) * 4;
  return [image.data[offset] ?? 0, image.data[offset + 1] ?? 0, image.data[offset + 2] ?? 0, image.data[offset + 3] ?? 0];
}

function shaded(triangle: Triangle, weights: readonly [number, number, number]): Pseudo3dColor {
  const vertexColors = triangle.vertices.map((vertex) => vertex.color ?? WHITE);
  const interpolated = [0, 1, 2, 3].map((channel) => Math.round(vertexColors.reduce((sum, item, index) => sum + (item[channel] ?? 255) * (weights[index] ?? 0), 0)));
  let sampled = WHITE;
  if (triangle.material.texture !== undefined && triangle.vertices.every((vertex) => vertex.uv !== undefined)) {
    const uv: Vec2 = [
      triangle.vertices.reduce((sum, vertex, index) => sum + (vertex.uv?.[0] ?? 0) * (weights[index] ?? 0), 0),
      triangle.vertices.reduce((sum, vertex, index) => sum + (vertex.uv?.[1] ?? 0) * (weights[index] ?? 0), 0),
    ];
    sampled = textureColor(triangle.material.texture, uv);
  }
  return [0, 1, 2, 3].map((channel) => Math.round((triangle.material.color[channel] ?? 255) * (interpolated[channel] ?? 255) * (sampled[channel] ?? 255) / (255 * 255))) as unknown as Pseudo3dColor;
}

function pack(value: Pseudo3dColor): number {
  return (((value[0] & 255) << 24) | ((value[1] & 255) << 16) | ((value[2] & 255) << 8) | (value[3] & 255)) >>> 0;
}

function unpack(value: number): Pseudo3dColor {
  return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
}

function voxelize(model: Model, resolution: number): { readonly entries: readonly (readonly [number, number])[]; readonly sampleCount: number } {
  let sampleCount = 0;
  for (const triangle of model.triangles) for (const axis of ["x", "y", "z"] as const) {
    const points = triangle.vertices.map((vertex) => projection(vertex.position, axis));
    const denominator = ((points[1]?.[1] ?? 0) - (points[2]?.[1] ?? 0)) * ((points[0]?.[0] ?? 0) - (points[2]?.[0] ?? 0)) + ((points[2]?.[0] ?? 0) - (points[1]?.[0] ?? 0)) * ((points[0]?.[1] ?? 0) - (points[2]?.[1] ?? 0));
    if (Math.abs(denominator) < 1e-9) continue;
    const minU = Math.max(0, Math.floor(Math.min(...points.map((point) => point[0]))));
    const maxU = Math.min(resolution - 1, Math.ceil(Math.max(...points.map((point) => point[0]))));
    const minV = Math.max(0, Math.floor(Math.min(...points.map((point) => point[1]))));
    const maxV = Math.min(resolution - 1, Math.ceil(Math.max(...points.map((point) => point[1]))));
    sampleCount += Math.max(0, maxU - minU + 1) * Math.max(0, maxV - minV + 1);
    if (sampleCount > VISUAL_LIMITS.totalPixels) fail("RWMOD_VISUAL_PSEUDO3D_SAMPLE_LIMIT", "三轴体素采样不能超过 64M");
  }

  const volume = resolution ** 3;
  // 稀疏表面不分配整个体素立方体；投影足够密集时 TypedArray 才更省内存。
  const dense = volume <= VISUAL_LIMITS.totalPixels && sampleCount * 8 >= volume ? new Uint32Array(volume) : undefined;
  const sparse = dense === undefined ? new Map<number, number>() : undefined;
  const setVoxel = (xValue: number, yValue: number, zValue: number, rgba: Pseudo3dColor): void => {
    if (rgba[3] === 0) return;
    const x = Math.max(0, Math.min(resolution - 1, Math.round(xValue)));
    const y = Math.max(0, Math.min(resolution - 1, Math.round(yValue)));
    const z = Math.max(0, Math.min(resolution - 1, Math.round(zValue)));
    const key = x + resolution * (y + resolution * z);
    const value = pack(rgba);
    if (dense !== undefined) {
      const current = dense[key] ?? 0;
      if ((value & 255) >= (current & 255)) dense[key] = value;
    } else {
      const current = sparse?.get(key);
      if (current === undefined || (value & 255) >= (current & 255)) sparse?.set(key, value);
    }
  };
  for (const triangle of model.triangles) {
    triangle.vertices.forEach((vertex, index) => setVoxel(vertex.position[0], vertex.position[1], vertex.position[2], shaded(triangle, [index === 0 ? 1 : 0, index === 1 ? 1 : 0, index === 2 ? 1 : 0])));
    for (const axis of ["x", "y", "z"] as const) {
      const points = triangle.vertices.map((vertex) => projection(vertex.position, axis));
      const a = points[0] as readonly [number, number, number], b = points[1] as readonly [number, number, number], c = points[2] as readonly [number, number, number];
      const denominator = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
      if (Math.abs(denominator) < 1e-9) continue;
      const minU = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]))), maxU = Math.min(resolution - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
      const minV = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]))), maxV = Math.min(resolution - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
      for (let v = minV; v <= maxV; v += 1) for (let u = minU; u <= maxU; u += 1) {
        const w0 = ((b[1] - c[1]) * (u - c[0]) + (c[0] - b[0]) * (v - c[1])) / denominator;
        const w1 = ((c[1] - a[1]) * (u - c[0]) + (a[0] - c[0]) * (v - c[1])) / denominator;
        const w2 = 1 - w0 - w1;
        if (w0 < -1e-7 || w1 < -1e-7 || w2 < -1e-7) continue;
        const depth = w0 * a[2] + w1 * b[2] + w2 * c[2];
        const rgba = shaded(triangle, [w0, w1, w2]);
        if (axis === "x") setVoxel(depth, u, v, rgba);
        else if (axis === "y") setVoxel(u, depth, v, rgba);
        else setVoxel(u, v, depth, rgba);
      }
    }
  }
  const entries: [number, number][] = [];
  if (dense !== undefined) {
    for (let key = 0; key < dense.length; key += 1) {
      const value = dense[key] ?? 0;
      if (value !== 0) entries.push([key, value]);
    }
  } else entries.push(...[...(sparse ?? new Map()).entries()].sort((left, right) => left[0] - right[0]));
  if (entries.length === 0) fail("RWMOD_VISUAL_PSEUDO3D_MODEL_EMPTY", "模型没有可见体素");
  return { entries, sampleCount };
}

function xyz(key: number, resolution: number): readonly [number, number, number] {
  const x = key % resolution;
  const yz = Math.floor(key / resolution);
  return [x, yz % resolution, Math.floor(yz / resolution)];
}

function assertFrameOutputLimit(resolution: number): void {
  const columns = Math.ceil(Math.sqrt(resolution));
  const rows = Math.ceil(resolution / columns);
  const atlasWidth = columns * resolution, atlasHeight = rows * resolution;
  if (atlasWidth > VISUAL_LIMITS.maxSide || atlasHeight > VISUAL_LIMITS.maxSide) fail("RWMOD_VISUAL_PSEUDO3D_DIMENSION_LIMIT", "伪3D 图集单边不能超过 16384px");
  if (resolution ** 3 + atlasWidth * atlasHeight > VISUAL_LIMITS.totalPixels) fail("RWMOD_VISUAL_PSEUDO3D_PIXEL_LIMIT", "切片与图集总像素不能超过 64M");
}

function renderFrames(entries: readonly (readonly [number, number])[], resolution: number, axis: Pseudo3dAxis, rotation: Pseudo3dRotation, flipHorizontal: boolean, flipVertical: boolean, reverse: boolean): { readonly frames: readonly Pseudo3dFrame[]; readonly layers: readonly number[] } {
  // 空层也保留，保证 imageStack 的索引始终等于模型分辨率。
  const orderedLayers = Array.from({ length: resolution }, (_, index) => index);
  const occupied = new Map<number, RgbaImage>();
  if (reverse) orderedLayers.reverse();
  const columns = Math.ceil(Math.sqrt(orderedLayers.length));
  const rows = Math.ceil(orderedLayers.length / columns);
  const atlasWidth = columns * resolution, atlasHeight = rows * resolution;
  if (atlasWidth > VISUAL_LIMITS.maxSide || atlasHeight > VISUAL_LIMITS.maxSide) fail("RWMOD_VISUAL_PSEUDO3D_DIMENSION_LIMIT", "伪3D 图集单边不能超过 16384px");
  const framePixels = orderedLayers.length * resolution * resolution;
  if (framePixels + atlasWidth * atlasHeight > VISUAL_LIMITS.totalPixels) fail("RWMOD_VISUAL_PSEUDO3D_PIXEL_LIMIT", "切片与图集总像素不能超过 64M");
  for (const [key, packed] of entries) {
    const [x, y, z] = xyz(key, resolution);
    const layer = axis === "x" ? x : axis === "y" ? y : z;
    const horizontal = axis === "x" ? y : x;
    const vertical = axis === "z" ? y : z;
    let image = occupied.get(layer);
    if (image === undefined) { image = createRgbaImage(resolution, resolution); occupied.set(layer, image); }
    const offset = ((resolution - 1 - vertical) * resolution + horizontal) * 4;
    const rgba = unpack(packed);
    image.data[offset] = rgba[0]; image.data[offset + 1] = rgba[1]; image.data[offset + 2] = rgba[2]; image.data[offset + 3] = rgba[3];
  }
  const frames = orderedLayers.map((layer, index) => {
    let image = occupied.get(layer) ?? createRgbaImage(resolution, resolution);
    if (rotation !== 0) image = rotateRgba(image, rotation);
    if (flipHorizontal) image = flipRgba(image, "x");
    if (flipVertical) image = flipRgba(image, "y");
    return { index, axis, layer, image };
  });
  return { frames, layers: orderedLayers };
}

function atlas(frames: readonly Pseudo3dFrame[], resolution: number): { readonly sprite: RgbaImage; readonly columns: number; readonly rows: number } {
  const columns = Math.ceil(Math.sqrt(frames.length));
  const rows = Math.ceil(frames.length / columns);
  const width = columns * resolution, height = rows * resolution;
  if (width > VISUAL_LIMITS.maxSide || height > VISUAL_LIMITS.maxSide) fail("RWMOD_VISUAL_PSEUDO3D_DIMENSION_LIMIT", "伪3D 图集单边不能超过 16384px");
  if (width * height > VISUAL_LIMITS.totalPixels) fail("RWMOD_VISUAL_PSEUDO3D_PIXEL_LIMIT", "伪3D 图集像素不能超过 64M");
  const sprite = createRgbaImage(width, height);
  frames.forEach((frame, index) => {
    const originX = (index % columns) * resolution;
    const originY = Math.floor(index / columns) * resolution;
    for (let y = 0; y < resolution; y += 1) {
      const source = y * resolution * 4;
      const target = ((originY + y) * width + originX) * 4;
      sprite.data.set(frame.image.data.subarray(source, source + resolution * 4), target);
    }
  });
  return { sprite, columns, rows };
}

function preview(entries: readonly (readonly [number, number])[], resolution: number): readonly Pseudo3dVoxelPreview[] {
  const count = Math.min(PREVIEW_LIMIT, entries.length);
  return Array.from({ length: count }, (_, index) => {
    const sourceIndex = entries.length <= PREVIEW_LIMIT ? index : Math.floor(index * (entries.length - 1) / (PREVIEW_LIMIT - 1));
    const [key, packed] = entries[sourceIndex] as readonly [number, number];
    const [x, y, z] = xyz(key, resolution);
    return { x, y, z, color: unpack(packed) };
  });
}

function decal(spriteName: string, frameCount: number, frameWidth: number, frameHeight: number): string {
  if (spriteName.length === 0 || /[\r\n,*()]/u.test(spriteName)) fail("RWMOD_VISUAL_PSEUDO3D_SPRITE_NAME", "spriteName 不能包含换行、逗号、星号或括号");
  const imageName = /\.png$/iu.test(spriteName) ? spriteName : `${spriteName}.png`;
  return `[decal_伪3D]\nimageStack:${imageName}*${frameCount}\nstack_hOffset:1\nstack_frameOffset:1\nstack_indexStart:0\nstack_indexCount:${frameCount}\nstack_drawInReverseOrder:1\nframe_width:${frameWidth}\nframe_height:${frameHeight}\n`;
}

/** 将项目内或上传的 OBJ/GLTF/GLB 转为 RWMod imageStack 可用的透明切片图集。 */
export async function pseudo3d(rawInput: unknown): Promise<Pseudo3dResult> {
  const input = record(rawInput, "pseudo-3d 输入必须是对象");
  const nested = typeof input["options"] === "object" && input["options"] !== null && !Array.isArray(input["options"])
    ? input["options"] as Record<string, unknown>
    : {};
  const resolution = integer(option(input, nested, "resolution"), 128, 1, 1000, "resolution");
  assertFrameOutputLimit(resolution);
  const axisValue = option(input, nested, "axis") ?? "y";
  if (axisValue !== "x" && axisValue !== "y" && axisValue !== "z") fail("RWMOD_VISUAL_PSEUDO3D_AXIS", "axis 只能是 x/y/z");
  const rotationValue = option(input, nested, "rotation") ?? 0;
  if (rotationValue !== 0 && rotationValue !== 90 && rotationValue !== 180 && rotationValue !== 270) fail("RWMOD_VISUAL_PSEUDO3D_ROTATION", "rotation 只能是 0/90/180/270");
  const loaded = await loadInputs(input, nested);
  const parsed = await parseModel(loaded.model, loaded.texture);
  const model = normalizedModel(parsed, resolution);
  const flipH = boolean(option(input, nested, "flipHorizontal"));
  const flipV = boolean(option(input, nested, "flipVertical"));
  const rev = boolean(option(input, nested, "reverse"));

  const native = getNativeVisualKernel();
  let voxelCount: number;
  let sampleCount: number;
  let renderedFrames: readonly Pseudo3dFrame[];
  let renderedLayers: readonly number[];
  let packedSprite: RgbaImage;
  let packedColumns: number;
  let packedRows: number;
  let previewVoxels: readonly Pseudo3dVoxelPreview[];

  if (native !== null) {
    const triCount = model.triangles.length;
    const positions = new Float64Array(triCount * 9);
    const uvs = new Float64Array(triCount * 6);
    const hasUv = new Uint8Array(triCount);
    const vcolors = new Uint8Array(triCount * 12);
    const mcolors = new Uint8Array(triCount * 4);
    const mtex = new Int32Array(triCount);
    const texMap = new Map<RgbaImage, number>();
    const textures: NativeTextureInput[] = [];

    for (let t = 0; t < triCount; t += 1) {
      const tri = model.triangles[t]!;
      const pBase = t * 9;
      const uvBase = t * 6;
      const vcBase = t * 12;
      let allUv = tri.material.texture !== undefined;
      for (let vi = 0; vi < 3; vi += 1) {
        const vtx = tri.vertices[vi]!;
        positions[pBase + vi * 3] = vtx.position[0];
        positions[pBase + vi * 3 + 1] = vtx.position[1];
        positions[pBase + vi * 3 + 2] = vtx.position[2];
        if (vtx.uv !== undefined) {
          uvs[uvBase + vi * 2] = vtx.uv[0];
          uvs[uvBase + vi * 2 + 1] = vtx.uv[1];
        } else {
          allUv = false;
        }
        const vc = vtx.color ?? WHITE;
        vcolors[vcBase + vi * 4] = vc[0];
        vcolors[vcBase + vi * 4 + 1] = vc[1];
        vcolors[vcBase + vi * 4 + 2] = vc[2];
        vcolors[vcBase + vi * 4 + 3] = vc[3];
      }
      hasUv[t] = allUv ? 1 : 0;
      mcolors[t * 4] = tri.material.color[0];
      mcolors[t * 4 + 1] = tri.material.color[1];
      mcolors[t * 4 + 2] = tri.material.color[2];
      mcolors[t * 4 + 3] = tri.material.color[3];
      if (allUv && tri.material.texture !== undefined) {
        let idx = texMap.get(tri.material.texture);
        if (idx === undefined) {
          idx = textures.length;
          texMap.set(tri.material.texture, idx);
          const td = tri.material.texture.data;
          textures.push({
            width: tri.material.texture.width,
            height: tri.material.texture.height,
            data: Buffer.from(td.buffer, td.byteOffset, td.byteLength),
          });
        }
        mtex[t] = idx;
      } else {
        mtex[t] = -1;
      }
    }

    const res = native.voxelizeAndRenderPseudo3D(
      positions,
      uvs,
      hasUv,
      vcolors,
      mcolors,
      mtex,
      textures,
      resolution,
      axisValue,
      rotationValue,
      flipH,
      flipV,
      rev,
      VISUAL_LIMITS.totalPixels,
    );
    voxelCount = res.voxelCount;
    sampleCount = res.sampleCount;
    packedColumns = res.columns;
    packedRows = res.rows;
    const orderedLayers = Array.from({ length: resolution }, (_, i) => (rev ? resolution - 1 - i : i));
    renderedLayers = orderedLayers;
    const frameBytes = resolution * resolution * 4;
    const allFrames = new Uint8Array(res.framesRgba.buffer, res.framesRgba.byteOffset, res.framesRgba.byteLength);
    renderedFrames = orderedLayers.map((layer, index) => ({
      index,
      axis: axisValue,
      layer,
      image: {
        width: resolution,
        height: resolution,
        data: allFrames.subarray(index * frameBytes, (index + 1) * frameBytes),
      },
    }));
    packedSprite = {
      width: packedColumns * resolution,
      height: packedRows * resolution,
      data: new Uint8Array(res.atlasRgba.buffer, res.atlasRgba.byteOffset, res.atlasRgba.byteLength),
    };
    const keysView = new DataView(res.keys.buffer, res.keys.byteOffset, res.keys.byteLength);
    const valsView = new DataView(res.values.buffer, res.values.byteOffset, res.values.byteLength);
    const count = Math.min(PREVIEW_LIMIT, voxelCount);
    previewVoxels = Array.from({ length: count }, (_, index) => {
      const sourceIndex = voxelCount <= PREVIEW_LIMIT ? index : Math.floor(index * (voxelCount - 1) / (PREVIEW_LIMIT - 1));
      const key = keysView.getUint32(sourceIndex * 4, true);
      const packedVal = valsView.getUint32(sourceIndex * 4, true);
      const [x, y, z] = xyz(key, resolution);
      return { x, y, z, color: unpack(packedVal) };
    });
  } else {
    const voxelized = voxelize(model, resolution);
    const rendered = renderFrames(voxelized.entries, resolution, axisValue, rotationValue, flipH, flipV, rev);
    const packed = atlas(rendered.frames, resolution);
    voxelCount = voxelized.entries.length;
    sampleCount = voxelized.sampleCount;
    renderedFrames = rendered.frames;
    renderedLayers = rendered.layers;
    packedSprite = packed.sprite;
    packedColumns = packed.columns;
    packedRows = packed.rows;
    previewVoxels = preview(voxelized.entries, resolution);
  }

  const warnings: string[] = [];
  const diagnostics: VisualDiagnostic[] = [];
  if (voxelCount > PREVIEW_LIMIT) {
    const message = `体素预览已从 ${voxelCount} 个稳定均匀抽样为 ${PREVIEW_LIMIT} 个`;
    warnings.push(message);
    diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_PSEUDO3D_PREVIEW_SAMPLED", message, { voxelCount, previewCount: PREVIEW_LIMIT }));
  }
  const requestedName = option(input, nested, "spriteName") ?? option(input, nested, "outputName") ?? option(input, nested, "name");
  const defaultName = `${basename(loaded.model.fileName, extname(loaded.model.fileName)) || "model"}_pseudo3d.png`;
  const spriteName = requestedName === undefined ? defaultName : requestedName;
  if (typeof spriteName !== "string") fail("RWMOD_VISUAL_PSEUDO3D_SPRITE_NAME", "spriteName 必须是字符串");
  return {
    sprite: packedSprite,
    frames: renderedFrames,
    layers: renderedLayers,
    voxelCount,
    previewVoxels,
    frameWidth: resolution,
    frameHeight: resolution,
    columns: packedColumns,
    rows: packedRows,
    axis: axisValue,
    resolution,
    triangleCount: model.triangles.length,
    sampleCount,
    decalCode: decal(spriteName.replaceAll("\\", "/"), renderedFrames.length, resolution, resolution),
    warnings,
    diagnostics,
  };
}

/** 兼容直接从核心代码调用的项目路径入口；不会写入项目。 */
export async function generatePseudo3d(project: string, path: string, options: Omit<Pseudo3dInput, "project" | "path" | "modelPath" | "model"> = {}): Promise<Pseudo3dResult> {
  return pseudo3d({ ...options, project, path });
}
