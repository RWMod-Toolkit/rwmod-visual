import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { decodeRasterBuffer } from "./codec.js";
import { evaluateStaticLogicBoolean, interpolateAnimation, interpolateAnimationAtSource, parseAnimationIni } from "./animation.js";
import { builtinEffectDefinition, parseEffectDefinitions, parseEffectIdentifier, type EffectDefinition } from "./effects.js";
import { flipRgba, compositeRgba, createRgbaImage, cropRgba, rectFromBounds, resizeRgbaNearest, rotateRgba } from "./pixels.js";
import { isLimb, projectSprite, resolveLimbs } from "./limbs.js";
import { limbAngle, limbPoint, sampleMotion, type MotionOptions } from "./leg-motion.js";
import { decalNumber, decalScale, hiddenDecal, hiddenDecalDiagnostics } from "./renderer.js";
import { diagnostic } from "./result.js";
import type {
  AnimationDocument,
  AnimationValue,
  InterpolatedPose,
  RgbaImage,
  VisualObject,
  VisualRenderLayer,
  VisualRenderResult,
} from "./types.js";

/** 单位预览使用的安全边界；它也限制了误把大型目录当成素材的代价。 */
const MAX_UNIT_CONFIG_DEPTH = 16;
const MAX_UNIT_IMAGE_COUNT = 256;
const MAX_UNIT_CANVAS = 16_384;
const SHADOW_ALPHA = 128 / 255;

interface IniSection {
  readonly name: string;
  readonly values: Map<string, { readonly key: string; readonly value: string }>;
}

interface ParsedUnitConfig {
  readonly source: string;
  readonly sections: readonly IniSection[];
  readonly diagnostics?: readonly ReturnType<typeof diagnostic>[];
}

export interface EffectiveVisualConfig {
  readonly inheritanceOrder?: readonly string[];
  readonly properties: readonly { readonly section: string; readonly key: string; readonly value: string; readonly sourcePath: string }[];
  readonly imagePaths?: Readonly<Record<string, string>>;
  readonly diagnostics?: readonly ReturnType<typeof diagnostic>[];
}

function effectiveSections(effective: EffectiveVisualConfig): readonly IniSection[] {
  const sections = new Map<string, IniSection>();
  for (const property of effective.properties) {
    const section = sections.get(property.section) ?? { name: property.section, values: new Map() };
    section.values.set(property.key.toLowerCase(), { key: property.key, value: property.value });
    sections.set(property.section, section);
  }
  return [...sections.values()];
}

export interface UnitVisualOptions {
  /** 只替换本次装配的纹理，不修改名称解析、磁盘或共享缓存。 */
  readonly boardPreview?: { readonly images: ReadonlyMap<string,RgbaImage>; readonly frame: number; readonly turretOffset: number };
  readonly effectiveConfig?: EffectiveVisualConfig;
  readonly loaded?: UnitDocumentLoad;
  readonly document?: AnimationDocument;
  readonly animation?: string;
  readonly time?: number;
  readonly walkTime?: number;
  readonly motion?: MotionOptions;
  readonly sourceTime?: number;
  readonly width?: number;
  readonly height?: number;
  readonly padding?: number;
  /** 运动表以单位原点为公共镜头中心，不跟随每帧自身的外接矩形。 */
  readonly centerOnUnit?: boolean;
  readonly hiddenDecals?: true | readonly string[];
  readonly logicBooleanOverrides?: Readonly<Record<string, boolean>>;
  readonly imageCache?: Map<string, RgbaImage>;
  /** 可选覆盖官方素材根目录；未提供时从项目/工作目录祖先自动发现。 */
  readonly officialAssetsRoot?: string;
}

export interface UnitDocumentLoad {
  readonly document: AnimationDocument;
  readonly unitFile: string;
  readonly dependencies: readonly string[];
  readonly config: ReadonlyMap<string, IniSection>;
  readonly effectiveConfig?: EffectiveVisualConfig;
  readonly diagnostics: readonly ReturnType<typeof diagnostic>[];
}

export interface UnitVisualResult extends VisualRenderResult {
  readonly assembly: {
    readonly expectedLegs: number; readonly renderedLegs: number;
    readonly expectedFeet: number; readonly renderedFeet: number;
    readonly complete: boolean; readonly missing: readonly string[]; readonly clipped?: readonly string[];
  };
  readonly movement?: ReturnType<typeof sampleMotion>;
  readonly document: AnimationDocument;
  readonly unit: Readonly<{
    readonly path: string;
    readonly name: string | null;
    readonly bodyImage: string | null;
    readonly objectCount: number;
    readonly imageCount: number;
    readonly canWalk: boolean;
    readonly canMove: boolean;
    readonly bounds: Readonly<{ readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number }>;
  }>;
  readonly imagePaths: Readonly<Record<string, string>>;
  readonly effectiveSources?: EffectiveVisualConfig["properties"];
  /** 本次预览实际从公共官方素材目录读取的图像。 */
  readonly officialAssets: readonly string[];
  readonly effectReferences: readonly EffectReference[];
}

export interface EffectReference {
  readonly name: string;
  readonly scope: "auto" | "custom" | "builtin";
  readonly section: string;
  readonly property: string;
  readonly raw: string;
}

function parseSections(source: string): readonly IniSection[] {
  const sections: IniSection[] = [];
  let current: IniSection | undefined;
  for (const rawLine of source.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const section = /^\[([^\]]+)\]$/u.exec(line);
    if (section?.[1] !== undefined) {
      current = { name: section[1].trim(), values: new Map() };
      sections.push(current);
      continue;
    }
    if (current === undefined || line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
    const property = /^([^:=]+)\s*[:=]\s*(.*)$/u.exec(line);
    if (property?.[1] === undefined || property[2] === undefined) continue;
    const key = property[1].trim();
    if (key.length === 0) continue;
    current.values.set(key.toLocaleLowerCase("en"), { key, value: property[2].trim() });
  }
  return sections;
}

function sectionMap(sections: readonly IniSection[]): Map<string, IniSection> {
  const result = new Map<string, IniSection>();
  for (const section of sections) {
    const key = section.name.toLocaleLowerCase("en");
    const previous = result.get(key);
    if (previous === undefined) {
      result.set(key, { name: section.name, values: new Map(section.values) });
      continue;
    }
    const values = new Map(previous.values);
    for (const [property, value] of section.values) values.set(property, value);
    result.set(key, { name: previous.name, values });
  }
  return result;
}

function serializeSections(sections: ReadonlyMap<string, IniSection>): string {
  const lines: string[] = [];
  for (const section of sections.values()) {
    lines.push(`[${section.name}]`);
    for (const value of section.values.values()) lines.push(`${value.key}:${value.value}`);
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function rawValue(section: IniSection | undefined, key: string): string | undefined {
  return section?.values.get(key.toLocaleLowerCase("en"))?.value;
}

function numberValue(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return fallback;
  const match = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/u.exec(value.trim());
  if (match === null) return fallback;
  const parsed = Number(match[0]);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function valueOrString(value: string): AnimationValue {
  const trimmed = value.trim().replace(/^['"]|['"]$/gu, "");
  if (trimmed.toLocaleLowerCase("en") === "true") return true;
  if (trimmed.toLocaleLowerCase("en") === "false") return false;
  if (trimmed.toLocaleLowerCase("en") === "null") return null;
  const numeric = Number(trimmed);
  return trimmed.length > 0 && Number.isFinite(numeric) ? numeric : trimmed;
}

function objectFromSection(section: IniSection, kind: string, id?: string): VisualObject {
  const object: Record<string, unknown> = { kind, ...(id === undefined ? {} : { id }) };
  for (const property of section.values.values()) object[property.key] = valueOrString(property.value);
  const image = section.values.get("image")?.value;
  if (image !== undefined) object["image"] = image;
  return object as VisualObject;
}

function kindAndId(sectionName: string): { readonly kind: string; readonly id?: string } | undefined {
  const match = /^(arm|body|turret|leg|effect|decal|imageStack|attachment)(?:_(.*))?$/iu.exec(sectionName);
  if (match?.[1] === undefined) return undefined;
  const suffix = match[2]?.trim();
  return { kind: match[1].toLocaleLowerCase("en"), ...(suffix === undefined || suffix.length === 0 ? {} : { id: suffix }) };
}

function mergeConfig(parent: ReadonlyMap<string, IniSection>, child: readonly IniSection[]): Map<string, IniSection> {
  const result = new Map(parent);
  for (const section of child) {
    const key = section.name.toLocaleLowerCase("en");
    const previous = result.get(key);
    if (previous === undefined) result.set(key, { name: section.name, values: new Map(section.values) });
    else {
      const values = new Map(previous.values);
      for (const [property, value] of section.values) values.set(property, value);
      result.set(key, { name: section.name, values });
    }
  }
  return result;
}

async function existingConfigPath(value: string, fromFile: string, root: string, dependencies?: Set<string>): Promise<string | undefined> {
  const trimmed = value.trim().replace(/^['"]|['"]$/gu, "");
  const rooted = /^(?:ROOT|MOD):/iu.test(trimmed);
  const withoutPrefix = trimmed.replace(/^(?:ROOT|MOD):[\\/]*/iu, "");
  const base = rooted ? root : dirname(fromFile);
  const candidates = [resolve(base, withoutPrefix), resolve(base, `${withoutPrefix}.ini`), resolve(base, `${withoutPrefix}.template`)];
  for (const candidate of candidates) {
    if (isInside(root, candidate)) dependencies?.add(relative(root, candidate).replaceAll("\\", "/"));
    try {
      const real = await realpath(candidate);
      const info = await stat(real);
      if (info.isFile() && isInside(root, real)) {
        dependencies?.add(relative(root, real).replaceAll("\\", "/"));
        return real;
      }
    } catch {
      // 继续尝试下一个候选路径。
    }
  }
  return undefined;
}

function isInside(root: string, candidate: string): boolean {
  const escaped = relative(root, candidate);
  return escaped === "" || (escaped !== ".." && !escaped.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !/^[A-Za-z]:[\\/]/u.test(escaped));
}

async function readMergedConfig(file: string, root: string, stack: readonly string[] = [], sourceOverride?: string, dependencies?: Set<string>): Promise<ParsedUnitConfig> {
  if (stack.includes(file)) {
    const source = sourceOverride ?? await readFile(file, "utf8");
    return { source, sections: parseSections(source), diagnostics: [diagnostic("error", "RWMOD_VISUAL_UNIT_INHERITANCE_CYCLE", `单位继承出现循环：${file}`, { file, stack })] };
  }
  if (stack.length >= MAX_UNIT_CONFIG_DEPTH) {
    const source = sourceOverride ?? await readFile(file, "utf8");
    return { source, sections: parseSections(source), diagnostics: [diagnostic("error", "RWMOD_VISUAL_UNIT_INHERITANCE_DEPTH", `单位继承超过 ${MAX_UNIT_CONFIG_DEPTH} 层：${file}`, { file, depth: stack.length })] };
  }
  const source = sourceOverride ?? await readFile(file, "utf8");
  const sections = parseSections(source);
  const current = sectionMap(sections);
  const copyFrom = rawValue(current.get("core"), "copyFrom") ?? rawValue(current.get("core"), "copyfrom");
  let merged = new Map<string, IniSection>();
  const diagnostics: ReturnType<typeof diagnostic>[] = [];
  if (copyFrom !== undefined) {
    for (const parent of copyFrom.split(",").map((item) => item.trim()).filter((item) => item.length > 0)) {
      const parentPath = await existingConfigPath(parent, file, root, dependencies);
      if (parentPath === undefined) {
        diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_UNIT_INHERITANCE_MISSING", `找不到单位继承来源：${parent}`, { file, parent }));
        continue;
      }
      const inherited = await readMergedConfig(parentPath, root, [...stack, file], undefined, dependencies);
      merged = mergeConfig(merged, inherited.sections);
      diagnostics.push(...(inherited.diagnostics ?? []));
    }
  }
  merged = mergeConfig(merged, sections);
  return { source, sections: [...merged.values()], diagnostics };
}

function imageReference(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim().replace(/^['"]|['"]$/gu, "");
  if (value.length === 0 || value.toLocaleUpperCase("en") === "NONE" || value.toLocaleUpperCase("en") === "AUTO") return undefined;
  return value;
}

function objectName(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

// 炮塔可按名称前向引用。只继承原版可复制的视觉属性，位置、高度及纵向比例由当前段指定。
function resolveTurrets(objects: readonly VisualObject[], diagnostics: ReturnType<typeof diagnostic>[]) {
  const source = new Map(objects.filter(o => o.kind === "turret").map(o => [objectName(o.id), o]));
  const resolved = new Map<string, VisualObject>();
  const visiting = new Set<string>();
  function resolveOne(object: VisualObject): VisualObject {
    const id = objectName(object.id);
    const ready = resolved.get(id);
    if (ready) return ready;
    const name = objectName(object["copyFrom"]);
    const inherited: Record<string, unknown> = {};
    if (name) {
      visiting.add(id);
      const parent = source.get(name);
      if (!parent || visiting.has(name)) {
        diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_TURRET_REFERENCE", `turret_${id} 的 copyFrom 引用不存在或循环：${name}`));
      } else {
        const values = resolveOne(parent);
        for (const key of ["image", "attachedTo", "idleDir", "invisible", "image_drawOffsetX", "image_drawOffsetY"]) {
          if (values[key] !== undefined) inherited[key] = values[key];
        }
      }
      visiting.delete(id);
    }
    const result = { ...inherited, ...object };
    resolved.set(id, result);
    return result;
  }
  return objects.map(o => o.kind === "turret" ? resolveOne(o) : o);
}

async function resolveImageReference(raw: string, unitFile: string, root: string, officialAssetsRoot?: string, effect = false): Promise<string | undefined> {
  const prefix = /^(ROOT|MOD|SHARED|CORE|COMMON):/iu.exec(raw);
  const scope = prefix?.[1]?.toUpperCase();
  const name = raw.slice(prefix?.[0].length ?? 0).replace(/^[\\/]+/u, "");
  // 原版 loadOrGetTexture 按前缀确定基目录。跨目录按同名文件回退会掩盖缺层。
  if (scope === "SHARED" || scope === "CORE" || scope === "COMMON") {
    return resolveOfficialImage(scope === "SHARED" ? ["game-units/shared", "shared"] : ["game-units", ""], name, root, officialAssetsRoot);
  }
  const candidate = resolve(scope ? root : dirname(unitFile), name);
  try {
    const real = await realpath(candidate);
    if (isInside(root, real) && (await stat(real)).isFile()) return real;
  } catch {
    // 缺失素材由调用方转成诊断。
  }
  return effect && !scope ? resolveOfficialImage(["drawable", "bitmaps"], name, root, officialAssetsRoot) : undefined;
}

function officialRootCandidates(projectRoot: string, override?: string): readonly string[] {
  const result: string[] = [];
  if (override !== undefined && override.trim().length > 0) result.push(resolve(override));
  const configured = process.env["RWMOD_OFFICIAL_ASSETS"];
  if (configured !== undefined && configured.trim().length > 0) result.push(resolve(configured));
  let current = resolve(projectRoot);
  for (let depth = 0; depth < 10; depth += 1) {
    result.push(join(current, "公共素材", "铁锈官方素材"));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  current = resolve(process.cwd());
  for (let depth = 0; depth < 10; depth += 1) {
    result.push(join(current, "公共素材", "铁锈官方素材"));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return [...new Set(result)];
}

async function resolveOfficialImage(folders: string[], name: string, projectRoot: string, override?: string): Promise<string | undefined> {
  for (const root of officialRootCandidates(projectRoot, override)) {
    for (const folder of folders) {
      try {
        const real = await realpath(join(root, folder, name));
        if (isInside(root, real) && (await stat(real)).isFile()) return real;
      } catch { /* 尝试下一个官方素材目录。 */ }
    }
  }
  return undefined;
}

function generatedObjects(config: ReadonlyMap<string, IniSection>): readonly VisualObject[] {
  const objects: VisualObject[] = [];
  const graphics = config.get("graphics");
  if (graphics !== undefined) {
    objects.push(objectFromSection(graphics, "body"));
    for (const [key, kind] of [["image_turret", "turret"], ["image_leg", "leg"], ["image_arm", "arm"]] as const) {
      const image = rawValue(graphics, key);
      const hasExplicitObject = [...config.values()].some((section) => kindAndId(section.name)?.kind === kind && kindAndId(section.name)?.id !== undefined);
      if (!hasExplicitObject && image !== undefined && imageReference(image) !== undefined) objects.push({ kind, id: "graphics", image });
    }
  }
  for (const section of config.values()) {
    const identity = kindAndId(section.name);
    if (identity === undefined || identity.kind === "body") continue;
    objects.push(objectFromSection(section, identity.kind, identity.id));
  }
  return objects;
}

function effectReferences(config: ReadonlyMap<string, IniSection>): readonly EffectReference[] {
  const result: EffectReference[] = [];
  const seen = new Set<string>();
  const add = (name: string, section: string, property: string, raw: string, fallbackScope: EffectReference["scope"] = "auto"): void => {
    const parsed = parseEffectIdentifier(name.trim().replace(/^\{+|\}+$/gu, ""), fallbackScope);
    const normalized = parsed.name;
    if (normalized.length === 0 || /^(?:NONE|AUTO|FALSE|TRUE|0|1)$/iu.test(normalized)) return;
    const key = `${parsed.scope}\0${normalized.toLocaleLowerCase("en")}\0${section.toLocaleLowerCase("en")}\0${property.toLocaleLowerCase("en")}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push({ name: normalized, scope: parsed.scope, section, property, raw });
  };
  for (const section of config.values()) {
    if (/^effect(?:_|$)/iu.test(section.name)) add(section.name.replace(/^effect_?/iu, ""), section.name, "section", section.name, "custom");
    for (const value of section.values.values()) {
      const key = value.key.toLocaleLowerCase("en");
      if (/^animation(?:_|$)/iu.test(section.name) || /^(?:effect|animation)_[-+\d.]+s?$/iu.test(value.key)) continue;
      if (/effectimage$/iu.test(key)) continue;
      if (!/(?:effect|trail|splast|dust|smoke|flame|explosion|spawn.*end)/iu.test(key)) continue;
      if (/rate|duration|time|offset|count|speed/iu.test(key) && !/(?:spawn|effect)\s*$/iu.test(key)) continue;
      for (const item of value.value.split(",")) {
        if (item.trim().startsWith("{")) continue;
        const candidate = item.trim().replace(/^(?:EFFECT|SHARED)[:|]/iu, "").split("(", 1)[0]?.replace(/\*\s*\d+$/u, "").trim() ?? "";
        add(candidate, section.name, value.key, value.value);
      }
    }
  }
  return result;
}

async function officialIniFiles(root: string): Promise<readonly string[]> {
  const files: string[] = [];
  const pending = [root];
  while (pending.length > 0 && files.length < 10_000) {
    const directory = pending.pop()!;
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile() && /\.(?:ini|template)$/iu.test(entry.name)) files.push(path);
    }
  }
  return files;
}

export interface UnitEffectDefinitions {
  readonly effects: readonly EffectDefinition[];
  readonly references: readonly EffectReference[];
  readonly diagnostics: readonly ReturnType<typeof diagnostic>[];
  readonly officialSources: readonly string[];
  readonly imagePaths: Readonly<Record<string, string>>;
}

/** 从单位合并后的 INI 及公共官方素材中解析 Effect 定义，供 CLI/MCP/GUI 共用。 */
export async function loadUnitEffectDefinitions(projectRoot: string, unitPath: string, officialAssetsRoot?: string, sourceOverride?: string, effectiveConfig?: EffectiveVisualConfig): Promise<UnitEffectDefinitions> {
  const root = await realpath(resolve(projectRoot));
  const candidate = resolve(root, unitPath);
  const unitFile = await realpath(candidate);
  if (!isInside(root, unitFile)) throw new Error("RWMOD_VISUAL_SYMLINK_ESCAPE：单位文件超出项目根目录");
  const hasDraft = sourceOverride !== undefined && sourceOverride !== await readFile(unitFile, "utf8");
  const merged = effectiveConfig === undefined || hasDraft ? await readMergedConfig(unitFile, root, [], sourceOverride) : { sections: effectiveSections(effectiveConfig), diagnostics: effectiveConfig.diagnostics };
  const config = sectionMap(merged.sections);
  const references = effectReferences(config);
  const local = parseEffectDefinitions(serializeSections(config));
  const effects: EffectDefinition[] = local.effects.map((item) => ({ ...item, source: "custom" }));
  const knownCustom = new Set(effects.map((item) => item.name.toLocaleLowerCase("en")));
  const knownBuiltin = new Set<string>();
  for (const reference of references) {
    const key = reference.name.toLocaleLowerCase("en");
    if (reference.scope === "custom" || (reference.scope === "auto" && knownCustom.has(key)) || knownBuiltin.has(key)) continue;
    const builtin = builtinEffectDefinition(reference.name);
    if (builtin !== undefined) {
      effects.push(builtin);
      knownBuiltin.add(key);
    }
  }
  const wanted = new Set(references
    .filter((item) => item.scope !== "builtin" && !knownCustom.has(item.name.toLocaleLowerCase("en")) && !(item.scope === "auto" && knownBuiltin.has(item.name.toLocaleLowerCase("en"))))
    .map((item) => item.name.toLocaleLowerCase("en")));
  const known = new Set([...knownCustom, ...knownBuiltin]);
  const officialSources: string[] = [];
  const diagnostics = [...(merged.diagnostics ?? []), ...local.diagnostics];
  if (wanted.size > 0) {
    for (const root of officialRootCandidates(resolve(projectRoot), officialAssetsRoot)) {
      for (const file of await officialIniFiles(root)) {
        if ([...wanted].every((name) => known.has(name))) break;
        let source: string;
        try { source = await readFile(file, "utf8"); } catch { continue; }
        const parsed = parseEffectDefinitions(source);
        const additions = parsed.effects.filter((item) => wanted.has(item.name.toLocaleLowerCase("en")) && !known.has(item.name.toLocaleLowerCase("en"))).map((item) => ({ ...item, source: "official" as const }));
        if (additions.length === 0) continue;
        effects.push(...additions);
        for (const item of additions) known.add(item.name.toLocaleLowerCase("en"));
        officialSources.push(file);
        diagnostics.push(...parsed.diagnostics);
      }
    }
  }
  const imagePaths: Record<string, string> = {};
  for (const effect of effects) {
    for (const reference of [effect.image, effect.imageShadow]) {
      if (typeof reference !== "string" || imagePaths[reference] !== undefined) continue;
      const indexed = effectiveConfig?.imagePaths?.[reference];
      const path = indexed === undefined ? await resolveImageReference(reference, unitFile, root, officialAssetsRoot, true) : await realpath(resolve(root, indexed)).then((path) => isInside(root, path) ? path : undefined).catch(() => undefined);
      if (path !== undefined) imagePaths[reference] = path;
      else diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_EFFECT_IMAGE_UNKNOWN", `找不到 Effect 图像：${reference}`, { effect: effect.name }));
    }
  }
  return { effects, references, diagnostics, officialSources, imagePaths };
}

function mergeDocumentObjects(document: AnimationDocument, config: ReadonlyMap<string, IniSection>, sourcePath: string): AnimationDocument {
  const parsedObjects = generatedObjects(config);
  const existing = (document.objects ?? []).filter((item): item is VisualObject => typeof item === "object" && item !== null && typeof (item as Record<string, unknown>)["kind"] === "string");
  const byKey = new Map<string, VisualObject>();
  for (const object of [...existing, ...parsedObjects]) byKey.set(`${object.kind}:${object.id ?? ""}`, object);
  const graphics = config.get("graphics");
  return {
    ...document,
    sourcePath,
    ...(graphics === undefined ? {} : { graphics: Object.fromEntries([...graphics.values].map(([key, value]) => [value.key, valueOrString(value.value)])) }),
    objects: [...byKey.values()],
  };
}

function poseMap(document: AnimationDocument, animation: string | undefined, time: number, sourceTime?: number): { readonly poses: readonly InterpolatedPose[]; readonly values: ReadonlyMap<string, Readonly<Record<string, AnimationValue>>> } {
  if (animation === undefined || document.animations.length === 0) return { poses: [], values: new Map() };
  const poses = sourceTime === undefined ? interpolateAnimation(document, animation, time) : interpolateAnimationAtSource(document, animation, sourceTime);
  const values = new Map<string, Readonly<Record<string, AnimationValue>>>();
  for (const pose of poses) {
    values.set(`${pose.target}:${pose.id ?? ""}`, pose.values);
  }
  return { poses, values };
}

function objectValue(object: VisualObject, poses: ReadonlyMap<string, Readonly<Record<string, AnimationValue>>>): Readonly<Record<string, unknown>> {
  const base = object as Readonly<Record<string, unknown>>;
  const pose = poses.get(`${object.kind}:${object.id ?? ""}`) ?? poses.get(`${object.kind}:${object.kind}`) ?? {};
  return { ...base, ...pose };
}

function objectImage(object: Readonly<Record<string, unknown>>): string | undefined {
  return imageReference(object["image"] ?? object["image_leg"] ?? object["image_end"]);
}

function frameFor(image: RgbaImage, object: Readonly<Record<string, unknown>>, values: Readonly<Record<string, unknown>>, offsetX = 0, offsetY = 0): RgbaImage {
  const count = Math.max(1, Math.trunc(numberValue(object["total_frames"], 1)));
  const width = numberValue(object["frame_width"], -1), height = numberValue(object["frame_height"], -1);
  const frameWidth = Math.min(image.width, Math.max(1, Math.trunc(width > 0 ? width : image.width / count)));
  const frameHeight = Math.min(image.height, Math.max(1, Math.trunc(height > 0 ? height : image.height)));
  const frame = Math.max(0, Math.trunc(numberValue(values["frame"] ?? object["default_frame"], 0)) + offsetX);
  const columns = Math.max(1, Math.floor(image.width / frameWidth));
  const x = (frame % columns) * frameWidth;
  const y = Math.min(Math.floor(image.height / frameHeight) - 1, Math.floor(frame / columns) + offsetY) * frameHeight;
  return cropRgba(image, { x, y, width: frameWidth, height: frameHeight });
}

function rotateNearest(image: RgbaImage, degrees: number): RgbaImage {
  const normalized = ((degrees % 360) + 360) % 360;
  if (normalized === 0) return image;
  if (normalized === 90 || normalized === 180 || normalized === 270) return rotateRgba(image, normalized);
  const radians = normalized * Math.PI / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const width = Math.max(1, Math.ceil(Math.abs(image.width * cos) + Math.abs(image.height * sin)));
  const height = Math.max(1, Math.ceil(Math.abs(image.width * sin) + Math.abs(image.height * cos)));
  const result = createRgbaImage(width, height);
  const sourceCenterX = (image.width - 1) / 2;
  const sourceCenterY = (image.height - 1) / 2;
  const targetCenterX = (width - 1) / 2;
  const targetCenterY = (height - 1) / 2;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dx = x - targetCenterX;
      const dy = y - targetCenterY;
      const sx = Math.round(dx * cos + dy * sin + sourceCenterX);
      const sy = Math.round(-dx * sin + dy * cos + sourceCenterY);
      if (sx < 0 || sy < 0 || sx >= image.width || sy >= image.height) continue;
      const source = (sy * image.width + sx) * 4;
      const target = (y * width + x) * 4;
      result.data[target] = image.data[source] ?? 0;
      result.data[target + 1] = image.data[source + 1] ?? 0;
      result.data[target + 2] = image.data[source + 2] ?? 0;
      result.data[target + 3] = image.data[source + 3] ?? 0;
    }
  }
  return result;
}

function depthAlpha(height: number): number {
  return height < Math.fround(-0.3) ? Math.max(45, Math.trunc(175 + height * 13)) : 255;
}

function alphaImage(image: RgbaImage, alpha: number): RgbaImage {
  if (alpha >= 1) return image;
  const data = new Uint8Array(image.data);
  for (let index = 3; index < data.length; index += 4) data[index] = Math.round((data[index] ?? 0) * Math.max(0, alpha));
  return { ...image, data };
}

function drawOrder(object: Readonly<Record<string, unknown>>): number {
  if (object["drawUnderAllUnits"] === true || String(object["drawUnderAllUnits"] ?? "").toLocaleLowerCase("en") === "true") return 0;
  if (object["drawUnderBody"] === true || String(object["drawUnderBody"] ?? "").toLocaleLowerCase("en") === "true") return 10;
  if (object["kind"] === "decal") {
    if (object["layer"] === "beforeBody") return 19;
    if (object["layer"] === "afterBody") return 30;
  }
  if (object["kind"] === "body") return 20;
  if (object["drawOverBody"] === true || String(object["drawOverBody"] ?? "").toLocaleLowerCase("en") === "true") return 30;
  if (object["kind"] === "leg" || object["kind"] === "arm") return 15;
  if (object["kind"] === "turret") return 45;
  return 50;
}

/** 解析一个单位 INI 及其可解析的本地继承，返回可供 GUI/CLI 共用的单位视觉文档。 */
export async function loadUnitDocument(projectRoot: string, unitPath: string, effectiveConfig?: EffectiveVisualConfig): Promise<UnitDocumentLoad> {
  const root = await realpath(resolve(projectRoot));
  const candidate = resolve(root, unitPath);
  const unitFile = await realpath(candidate);
  if (!isInside(root, unitFile)) throw new Error("RWMOD_VISUAL_SYMLINK_ESCAPE：单位文件超出项目根目录");
  const dependencies = new Set(effectiveConfig?.inheritanceOrder ?? effectiveConfig?.properties.map(({ sourcePath }) => sourcePath));
  const merged = effectiveConfig === undefined ? await readMergedConfig(unitFile, root, [], undefined, dependencies) : { sections: effectiveSections(effectiveConfig), diagnostics: effectiveConfig.diagnostics ?? [] };
  return buildUnitDocument(unitPath, unitFile, await readFile(unitFile, "utf8"), merged, [...dependencies], effectiveConfig);
}

/** 仅供画板使用。配置由分件清单生成，所有图像直接取自同一画板快照。 */
export function draftUnitDocument(root: string, source: string): UnitDocumentLoad {
  return buildUnitDocument("draft.ini", join(root, "draft.ini"), source, { sections: parseSections(source) }, []);
}

function buildUnitDocument(unitPath: string, unitFile: string, source: string, merged: Pick<ParsedUnitConfig, "sections" | "diagnostics">,
  dependencies: string[], effectiveConfig?: EffectiveVisualConfig): UnitDocumentLoad {
  const config = sectionMap(merged.sections);
  const mergedDocument = mergeDocumentObjects(parseAnimationIni(serializeSections(config)), config, unitPath.replaceAll("\\", "/"));
  const document: AnimationDocument = { ...mergedDocument, rawIni: source };
  const diagnostics: ReturnType<typeof diagnostic>[] = [...(merged.diagnostics ?? [])];
  if (document.animations.length === 0) {
    diagnostics.push(diagnostic("info", "RWMOD_VISUAL_UNIT_NO_ANIMATION", "单位没有定义动画，使用静态姿态"));
  }
  return { document, unitFile, dependencies, config, diagnostics, ...(effectiveConfig === undefined ? {} : { effectiveConfig }) };
}

/** 读取、解码并按引擎坐标合成完整单位（body/legs/arms/turrets/effects）。 */
export async function renderUnitVisual(projectRoot: string, unitPath: string, options: UnitVisualOptions = {}): Promise<UnitVisualResult> {
  const loaded = options.loaded ?? await loadUnitDocument(projectRoot, unitPath, options.effectiveConfig);
  const root = await realpath(resolve(projectRoot));
  const document: AnimationDocument = options.document === undefined ? loaded.document : { ...loaded.document, ...options.document };
  const { unitFile, config } = loaded;
  const walking = options.walkTime !== undefined || options.motion !== undefined;
  const movingAnimation = walking && !options.animation ? document.animations.find(item => item.onActions?.some(a => a.toLowerCase() === "move")) : undefined;
  // 画板按指定帧装配，建筑不需要行走能力，也不要自动播放首个动画。
  const animation = options.animation ?? (walking ? movingAnimation?.name : options.boardPreview ? undefined : document.animations[0]?.name);
  const time = movingAnimation ? options.walkTime ?? 0 : Math.max(0, options.time ?? 0);
  const sourceTime = Number.isFinite(options.sourceTime) ? Math.max(0, options.sourceTime ?? 0) : undefined;
  let sampled = poseMap(movingAnimation ? { ...document, animations: [{ ...movingAnimation, loop: true }] } : document, animation, time, sourceTime);
  const diagnostics = loaded.diagnostics.filter(item => !walking || item.code !== "RWMOD_VISUAL_UNIT_NO_ANIMATION");
  const relatedEffects = effectReferences(loaded.config);
  const images: Record<string, RgbaImage> = Object.create(null);
  const imagePaths: Record<string, string> = Object.create(null);
  const allObjects = (document.objects ?? []).filter((item): item is VisualObject => typeof item === "object" && item !== null && typeof (item as Record<string, unknown>)["kind"] === "string");
  diagnostics.push(...hiddenDecalDiagnostics(allObjects, options.hiddenDecals));
  const objects = allObjects.filter(item => !hiddenDecal(item, options.hiddenDecals));
  if (objects.length > MAX_UNIT_IMAGE_COUNT) diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_UNIT_OBJECT_LIMIT", `单位对象超过 ${MAX_UNIT_IMAGE_COUNT}，仅处理前 ${MAX_UNIT_IMAGE_COUNT} 个`));
  const prepared: { readonly unknown?: readonly string[]; readonly part?: "middle" | "foot" | "shadow"; readonly object: VisualObject; readonly image: RgbaImage; readonly imageKey: string; readonly values: Readonly<Record<string, unknown>>; readonly x: number; readonly y: number; readonly rotation: number; readonly scaleX: number; readonly scaleY: number; readonly alpha: number; readonly order: number }[] = [];
  const graphics = config.get("graphics");
  const core = config.get("core");
  const officialAssets = new Set<string>();
  const notedOfficialAssets = new Set<string>();
  const officialRoots = officialRootCandidates(root, options.officialAssetsRoot);
  const isOfficialPath = (path: string): boolean => officialRoots.some((candidate) => isInside(resolve(candidate), resolve(path)));
  const resolveUnitImage = async (raw: string): Promise<string | undefined> => {
    const indexed = loaded.effectiveConfig?.imagePaths?.[raw];
    if (indexed !== undefined) {
      const path = await realpath(resolve(root, indexed)).catch(() => undefined);
      if (path !== undefined && isInside(root, path)) return path;
    }
    return resolveImageReference(raw, unitFile, root, options.officialAssetsRoot);
  };
  const bodyImageRaw = imageReference(rawValue(graphics, "image"));
  const missing = new Set<string>();
  const coreGlobalScale = numberValue(rawValue(core, "globalScale") ?? rawValue(core, "global_scale"), 1);
  const scaleImagesTo = numberValue(rawValue(graphics, "scaleImagesTo") ?? rawValue(graphics, "scale_images_to"), 0);
  const imageScale = numberValue(rawValue(graphics, "imageScale") ?? rawValue(graphics, "image_scale"), 1);
  const scaleTurretImagesTo = numberValue(rawValue(graphics, "scaleTurretImagesTo") ?? rawValue(graphics, "scale_turret_images_to"), 0);
  const turretImageScale = numberValue(rawValue(graphics, "turretImageScale") ?? rawValue(graphics, "turret_image_scale"), 1);
  const loadImage = async (rawImage: string, object: VisualObject): Promise<RgbaImage | undefined> => {
    if (images[rawImage]) return images[rawImage];
    const replacement = options.boardPreview?.images.get(rawImage);
    if (replacement) return images[rawImage] = replacement;
    const path = imagePaths[rawImage] ?? await resolveUnitImage(rawImage);
    if (path === undefined) {
      diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_IMAGE_UNKNOWN", `找不到对象图像：${rawImage}`, { object: `${object.kind}:${object.id ?? ""}` }));
      return undefined;
    }
    imagePaths[rawImage] = path;
    if (isOfficialPath(path)) {
      officialAssets.add(path);
      if (!notedOfficialAssets.has(path)) {
        notedOfficialAssets.add(path);
        diagnostics.push(diagnostic("info", "RWMOD_VISUAL_OFFICIAL_ASSET_FALLBACK", `对象图像使用官方素材：${rawImage}`, { object: `${object.kind}:${object.id ?? ""}` }));
      }
    }
    try {
      // 编辑器可能保留文件大小和时间戳。摘要与解码使用同一份字节，防止并发替换后键与像素错配。
      const bytes = await readFile(path);
      const cache = options.imageCache;
      if (!cache) return images[rawImage] = (await decodeRasterBuffer(bytes)).image;
      const prefix = path + "\0";
      const key = prefix + createHash("sha256").update(bytes).digest("hex");
      const hit = cache.get(key);
      if (hit) return images[rawImage] = hit;
      const { image } = await decodeRasterBuffer(bytes);
      for (const old of cache.keys()) if (old.startsWith(prefix)) cache.delete(old);
      cache.set(key, image);
      if (cache.size > MAX_UNIT_IMAGE_COUNT * 4) cache.delete(cache.keys().next().value!);
      return images[rawImage] = image;
    } catch (error) {
      diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_IMAGE_DECODE_FAILED", `无法解码对象图像：${rawImage}`, { message: error instanceof Error ? error.message : String(error) }));
      return undefined;
    }
  };
  const limitedObjects = resolveTurrets(objects.slice(0, MAX_UNIT_IMAGE_COUNT), diagnostics);
  const limbs = resolveLimbs(limitedObjects, diagnostics);
  const movement = config.get("movement");
  const movementValues = Object.fromEntries([...(movement?.values ?? [])].map(([key, item]) => [key, item.value]));
  const canMove = numberValue(rawValue(movement, "moveSpeed"), 1) * coreGlobalScale > 0
    && rawValue(movement, "movementType")?.toUpperCase() !== "NONE" && !evaluateStaticLogicBoolean(rawValue(core, "isBuilding")).value;
  const canWalk = canMove && limbs.some(limb => !limb["lockMovement"]
    && !evaluateStaticLogicBoolean(limb["hidden"], options.logicBooleanOverrides?.[String(limb["hidden"])]).value
    && (imageReference(limb["image_middle"]) || imageReference(limb["image_end"])));
  if (walking && !canMove) throw new Error("RWMOD_VISUAL_WALK_UNAVAILABLE：此单位不能移动");
  const turrets = limitedObjects.filter(o => o.kind === "turret");
  const byName = new Map(turrets.map(o => [objectName(o.id), objectValue(o, sampled.values)]));
  const parentOf = new Map<string, Readonly<Record<string, unknown>>>();
  for (const [id, values] of byName) {
    const name = objectName(values["attachedTo"]);
    if (!name) continue;
    const parent = byName.get(name);
    if (parent && !objectName(parent["attachedTo"])) parentOf.set(id, parent);
    else diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_TURRET_REFERENCE", `turret_${id} 的 attachedTo 引用不存在或嵌套超过一层：${name}`));
  }
  const attack = config.get("attack");
  const rotateTurrets = evaluateStaticLogicBoolean(rawValue(attack, "turretRotateWithBody")).value !== false;
  const mainId = objectName(rawValue(attack, "setMainTurretAs") ?? "1");
  const main = byName.get(mainId) ?? byName.get(objectName(turrets[0]?.id));
  const localDir = (values: Readonly<Record<string, unknown>>) => numberValue(values["rotation"] ?? values["dir"] ?? values["idleDir"], 0);
  const turretAngle = (values: Readonly<Record<string, unknown>>, facing: number) => {
    const parent = parentOf.get(objectName(values["id"]));
    return (rotateTurrets ? facing : 0) + (parent ? localDir(parent) : 0) + localDir(values) + (options.boardPreview?.turretOffset ?? 0);
  };
  const mainAt = (facing: number) => main ? turretAngle(main, facing) : facing;
  const lockLegs = evaluateStaticLogicBoolean(rawValue(graphics, "lock_leg_rotation_with_main_turret")).value;
  const motion = sampleMotion(limbs, movementValues, options.walkTime ?? 0, options.motion ?? {}, coreGlobalScale, lockLegs ? mainAt : undefined);
  if (movingAnimation && motion.speed <= 0) sampled = { poses: [], values: new Map() };
  const heading = motion.rotation;
  const hullHeight = motion.height;
  const hullAlpha = depthAlpha(hullHeight) / 255;
  const mainAngle = mainAt(heading);
  const rotateBody = evaluateStaticLogicBoolean(rawValue(graphics, "rotate_with_direction")).value !== false;
  const bodyAngle = !rotateBody ? 0 : evaluateStaticLogicBoolean(rawValue(graphics, "lock_body_rotation_with_main_turret")).value ? mainAngle : heading;
  const shadowAngle = rotateBody && evaluateStaticLogicBoolean(rawValue(graphics, "lock_shadow_rotation_with_main_turret")).value ? mainAngle : bodyAngle;
  // 原版以公用炮塔纹理宽度确定全单位的缩放系数，即使单个炮塔换用了更大的贴图。
  const defaultTurretImage = imageReference(rawValue(graphics, "image_turret"));
  const turretWidth = scaleTurretImagesTo > 0 && defaultTurretImage && turrets[0]
    ? (await loadImage(defaultTurretImage, turrets[0]))?.width : undefined;
  const graphicsValues = Object.fromEntries([...(graphics?.values ?? [])].map(([key, value]) => [key, value.value]));
  const moving = options.boardPreview?.frame;
  const currentAnimation = document.animations.find(item => item.name === animation);
  const direction = numberValue(currentAnimation?.["direction_units"], 0) ? currentAnimation : undefined;
  const directionValue = (key: string) => direction ? direction[`direction_${key}`] : graphicsValues[`animation_direction_${key.toLowerCase()}`];
  const units = numberValue(directionValue("units"), 0);
  const count = Math.trunc(360 / Math.abs(units));
  const orientation = (evaluateStaticLogicBoolean(directionValue("useMainTurret")).value ? mainAngle : heading) - 90;
  const sector = units && count > 0 ? Math.trunc((Math.sign(units) * orientation - numberValue(directionValue("starting"), 0)) / Math.abs(units) - 0.5) : 0;
  const directionFrame = units && count > 0 ? ((sector % count) + count) % count : 0;
  const stride = (axis: string) => directionFrame * Math.max(0, Math.trunc(numberValue(directionValue(axis), 0)));
  let turnRadius = 0;
  const turning = walking && !!options.motion?.turn;
  let renderScale = imageScale * numberValue(sampled.values.get("body:")?.["scale"], 1);
  for (const object of limitedObjects) {
    // Effect 由固定 tick 时间轴按事件加载，缺失特效贴图不应污染静态装配结果。
    if (isLimb(object) || object.kind === "effect") continue;
    const rawObject = object as Readonly<Record<string, unknown>>;
    const values = objectValue(object, sampled.values);
    const objectValues = object.kind === "body" && moving !== undefined ? {...values,frame:moving} : values;
    const rawImage = objectImage(rawObject)
      ?? (object.kind === "body" ? bodyImageRaw : undefined)
      ?? (object.kind === "turret" ? defaultTurretImage : undefined);
    if (rawImage === undefined) continue;
    if (object.kind === "turret") {
      const invisible = objectValues["invisible"];
      const test = evaluateStaticLogicBoolean(invisible ?? false, typeof invisible === "string" ? options.logicBooleanOverrides?.[invisible] : undefined);
      if (test.value) continue;
      if (!test.known) diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_LOGICBOOLEAN_UNKNOWN", `对象 turret:${object.id} 的 invisible 条件无法静态求值`, { expression: test.raw }));
    }
    const decal = object.kind === "decal";
    const rawVisible = objectValues["visible"] ?? (decal ? objectValues["isVisible"] : undefined);
    const visibleResult = evaluateStaticLogicBoolean(rawVisible ?? true, typeof rawVisible === "string" ? options.logicBooleanOverrides?.[rawVisible] : undefined);
    if (!visibleResult.known) {
      diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_LOGICBOOLEAN_UNKNOWN", `对象 ${object.kind}:${object.id ?? ""} 的 visible 条件无法静态求值`, { expression: visibleResult.raw }));
    }
    if (visibleResult.value === false || numberValue(objectValues["alpha"], 1) <= 0) continue;
    let image = await loadImage(rawImage, object);
    if (!image) {
      missing.add(object.id === undefined ? object.kind : `${object.kind}:${object.id}`);
      continue;
    }
    const sheet = image;
    const layout = { ...rawObject, ...(object.kind === "body" ? graphicsValues : {}) };
    const frameX = object.kind === "body" ? stride("strideX") : 0, frameY = object.kind === "body" ? stride("strideY") : 0;
    image = frameFor(sheet, layout, objectValues, frameX, frameY);
    const targetSize = object.kind === "body" ? scaleImagesTo : object.kind === "turret" ? scaleTurretImagesTo : 0;
    const baseScale = object.kind === "body" ? imageScale : object.kind === "turret" ? turretImageScale : 1;
    const referenceWidth = object.kind === "turret" ? turretWidth ?? image.width : image.width;
    const uniform = targetSize > 0 ? (targetSize * coreGlobalScale / referenceWidth) * baseScale : baseScale;
    const scale = uniform * numberValue(objectValues["scale"], 1);
    if (object.kind === "body") {
      renderScale = scale;
      const backdrop = imageReference(rawValue(graphics, "image_back"));
      const shadow = rawValue(graphics, "image_shadow");
      const autoShadow = /^AUTO(?:_ANIMATED)?$/iu.test(shadow ?? "");
      for (const [kind, key] of [["background", backdrop], ["shadow", autoShadow ? rawImage : imageReference(shadow)]] as const) {
        if (!key) continue;
        const isShadow = kind === "shadow";
        if (isShadow && hullHeight < -1) continue;
        const resource = await loadImage(key, object);
        if (!resource) { missing.add(kind); continue; }
        let layer = resource;
        if (isShadow) {
          if (shadow?.toUpperCase() === "AUTO_ANIMATED" || rawValue(graphics, "image_shadow_frames") === "true") {
            layer = frameFor(resource, layout, objectValues, frameX, frameY);
          } else if (autoShadow) layer = frameFor(resource, layout, { frame: 0 });
          if (autoShadow) {
            const data = new Uint8Array(layer.data.length);
            for (let i = 3; i < data.length; i += 4) data[i] = layer.data[i]!;
            layer = { ...layer, data };
          }
          layer = alphaImage(layer, SHADOW_ALPHA);
        } else if (rawValue(graphics, "image_back_always_use_full_image") !== "true") {
          layer = cropRgba(resource, { x: 0, y: 0, width: Math.min(image.width, resource.width), height: Math.min(image.height, resource.height) });
        }
        if (!isShadow) layer = alphaImage(layer, hullAlpha);
        const w = isShadow ? layer.width : 2 * Math.floor(layer.width / 2);
        const h = isShadow ? layer.height : 2 * Math.floor(layer.height / 2);
        const width = Math.max(1, Math.round(w * scale)), height = Math.max(1, Math.round(h * scale));
        if (width !== layer.width || height !== layer.height) layer = resizeRgbaNearest(layer, width, height);
        const rotation = isShadow ? shadowAngle
          + numberValue(objectValues["rotation"] ?? objectValues["dir"], 0) : 0;
        prepared.push({ object: { kind }, image: rotateNearest(layer, rotation), imageKey: key, values: objectValues,
          x: isShadow ? numberValue(rawValue(graphics, "shadowOffsetX"), 0) : 0,
          y: isShadow ? -numberValue(rawValue(graphics, "shadowOffsetY"), 0) : hullHeight,
          rotation, scaleX: scale, scaleY: scale, alpha: isShadow ? SHADOW_ALPHA : hullAlpha, order: isShadow ? 18 : -1 });
      }
    }
    const unknown: string[] = [];
    const factor = decal ? decalScale(objectValues, unknown) : { x: 1, y: 1 };
    if (unknown.length) diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_LOGICBOOLEAN_UNKNOWN", `贴花 ${object.id} 缩放依赖运行时，未知倍率按 1 预览`, { expressions: unknown }));
    if (visibleResult.known === false) unknown.push(visibleResult.raw);
    const scaleX = factor.x * numberValue(objectValues["scaleX"], numberValue(objectValues["scale_x"], scale));
    const scaleY = factor.y * numberValue(objectValues["scaleY"], numberValue(objectValues["scale_y"], scale));
    if (scaleX === 0 || scaleY === 0) continue;
    if (scaleX < 0 || scaleY < 0) image = flipRgba(image, scaleX < 0 ? scaleY < 0 ? "both" : "x" : "y");
    if (scaleX !== 1 || scaleY !== 1) image = resizeRgbaNearest(image, Math.max(1, Math.round(image.width * Math.abs(scaleX))), Math.max(1, Math.round(image.height * Math.abs(scaleY))), decal);
    const rotation = object.kind === "turret" ? turretAngle(objectValues, heading)
      : (object.kind === "body" ? bodyAngle : decal && !(objectValues["alwaysStartDirAtZero"] ?? objectValues["alwayStartDirAtZero"]) ? heading : 0)
      + numberValue(objectValues["rotation"] ?? objectValues["dir"] ?? objectValues["idleDir"] ?? objectValues["dirOffset"], 0);
    const alpha = Math.max(0, Math.min(1, numberValue(objectValues["alpha"], 1))) * hullAlpha;
    image = alphaImage(image, alpha);
    const xFallback = object.kind === "body" ? numberValue(objectValues["image_offsetX"] ?? objectValues["imageOffsetX"] ?? objectValues["image_offset_x"], 0) : 0;
    const yFallback = object.kind === "body" ? numberValue(objectValues["image_offsetH"], 0) - numberValue(objectValues["image_offsetY"] ?? objectValues["imageOffsetY"] ?? objectValues["image_offset_y"], 0) : 0;
    let x = numberValue(objectValues["x"], xFallback), y = numberValue(objectValues["y"], yFallback);
    if (object.kind === "decal") {
      const local = limbPoint(numberValue(objectValues["xOffsetRelative"], 0), numberValue(objectValues["yOffsetRelative"], 0), heading);
      x += local.x + (decalNumber(objectValues["xOffsetAbsolute"]) ?? 0);
      y += (decalNumber(objectValues["hOffset"]) ?? 0) - local.y - (decalNumber(objectValues["yOffsetAbsolute"]) ?? 0);
    }
    if (object.kind === "turret") {
      // 父挂点绕机体旋转，子挂点绕父层旋转，贴图绘制偏移不传给子层。
      const base = parentOf.get(objectName(object.id));
      const anchor = base ? limbPoint(numberValue(base["x"], 0) * coreGlobalScale, numberValue(base["y"], 0) * coreGlobalScale, heading) : { x: 0, y: 0 };
      const localAngle = base ? turretAngle(base, heading) : heading;
      const local = localAngle === 0 ? { x: x * coreGlobalScale, y: -y * coreGlobalScale } : limbPoint(x * coreGlobalScale, y * coreGlobalScale, localAngle);
      const offset = limbPoint(-numberValue(objectValues["image_drawOffsetX"], 0) * scaleX, numberValue(objectValues["image_drawOffsetY"], 0) * scaleY, rotation);
      x = anchor.x + local.x + offset.x;
      y = -anchor.y * numberValue(base?.["yAxisScaling"], 1) - local.y * numberValue(objectValues["yAxisScaling"], 1)
        - offset.y + numberValue(base?.["height"], 0) + numberValue(objectValues["height"], 0);
    }
    y += hullHeight;
    if (turning) {
      turnRadius = Math.max(turnRadius, Math.hypot(image.width, image.height) / 2 + Math.hypot(x, y) + 2);
    }
    // 原版默认用整数半宽和半高建立本体目标矩形，源帧仍用完整像素。
    const integerBody = object.kind === "body" && rawValue(graphics, "image_floatingPointSize") !== "true";
    // 直角且无需缩小奇数本体时直接置换像素，防止三角函数取样使边缘错行。
    image = (object.kind === "turret" || object.kind === "body") && (integerBody || rotation % 90 !== 0)
      ? projectSprite(image, rotation, 1, x, -y, integerBody ? "integerBody" : undefined)! : rotateNearest(image, rotation);
    prepared.push({ object, unknown, image, imageKey: rawImage, values: objectValues, x, y, rotation, scaleX, scaleY, alpha, order: drawOrder(objectValues) });
  }
  let walkHalfWidth = Math.ceil(turnRadius);
  let walkHalfHeight = walkHalfWidth;
  const feet = motion.feet;
  const expectedLegs = new Set<string>(), expectedFeet = new Set<string>();
  for (const [index, object] of limbs.entries()) {
    const key = `${object.kind}:${object.id}`;
    const pose = sampled.values.get(key) ?? {};
    const hidden = evaluateStaticLogicBoolean(object["hidden"], options.logicBooleanOverrides?.[String(object["hidden"])]);
    if (!hidden.known) diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_LOGICBOOLEAN_UNKNOWN", `部件 ${key} 的 hidden 条件无法静态求值`, { expression: hidden.raw }));
    const visible = pose["visible"] ?? object.visible ?? true;
    const shown = evaluateStaticLogicBoolean(visible, options.logicBooleanOverrides?.[String(visible)]);
    if (hidden.value || shown.value === false) continue;
    if (!shown.known) diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_LOGICBOOLEAN_UNKNOWN", `部件 ${key} 的 visible 条件无法静态求值`, { expression: shown.raw }));
    const foot = feet[index]!;
    // 动画 x/y 是相对原脚位的增量，绘制前将屏幕 Y 换回单位坐标。
    const x = foot.x + numberValue(pose["x"], 0);
    const y = -foot.y + numberValue(pose["y"], 0);
    const height = hullHeight + numberValue(pose["height"], foot.height);
    const submerged = depthAlpha(height);
    const alpha = Math.min(hullAlpha, Math.floor(submerged * Math.min(1, numberValue(pose["alpha"] ?? object.alpha, 1))) / 255);
    if (alpha <= 0) continue;
    const attach = limbPoint(numberValue(object["attach_x"], 0), numberValue(object["attach_y"], 0), lockLegs ? mainAngle : heading);
    const dx = attach.x - x;
    const dy = attach.y + y;
    const direction = foot.dir + 90 + numberValue(object["drawDirOffset"], 0) + numberValue(pose["dir"], walking ? 0 : numberValue(object["spinRate"], 0) * (sourceTime ?? time) * 60);
    const order = object["drawUnderAllUnits"] ? 0 : object["drawOverBody"] ? 46 : 15;
    const draw = async (part: "middle" | "foot" | "shadow", raw: unknown) => {
      const imageKey = imageReference(raw);
      if (!imageKey) return;
      const sprite = await loadImage(imageKey, object);
      const expected = object.kind === "leg" ? (part === "middle" ? expectedLegs : part === "foot" ? expectedFeet : undefined) : undefined;
      const slot = part === "middle" ? key : object.kind === "leg" ? `${part}:${object.id}` : `${key}:${part}`;
      if (!sprite) {
        expected?.add(slot);
        missing.add(slot);
        return;
      }
      if (walking) {
        // 整个步态共用同一取景范围，避免抬腿时画布跟着伸缩。
        const radius = Math.hypot(sprite.width, sprite.height) * renderScale / 2;
        const reach = object["lockMovement"] ? 0 : Math.min(300, Math.abs(numberValue(object["hardLimit"], 50))) + 15 * Math.abs(numberValue(object["estimatingPositionMultiplier"], 1));
        const lift = Math.abs(numberValue(object["targetHeight"], 0)) + Math.abs(numberValue(object["liftingHeightOffset"], 2)) + Math.abs(numberValue(object["heightSpeed"], 0.3));
        const xRange = Math.abs(numberValue(object.x, 0)), yRange = Math.abs(numberValue(object.y, 0));
        const sweep = Math.hypot(xRange, yRange) + reach;
        walkHalfWidth = Math.max(walkHalfWidth, (turning ? sweep : xRange) + radius + 1);
        walkHalfHeight = Math.max(walkHalfHeight, (turning ? sweep : yRange + reach) + radius + lift + 1);
      }
      const rotation = part === "middle" ? limbAngle(dx, dy) + 90 : direction;
      const image = projectSprite(sprite, rotation, renderScale, x, part === "shadow" ? -y : -y - height, part, part === "middle" ? dx * dx + dy * dy : undefined);
      // 脚和连接点重合时，原版的腿段采样矩形为空，贴图仍已正确解析。
      if (!image) return;
      expected?.add(slot);
      const shadow = part === "shadow";
      prepared.push({ object, part, image: alphaImage(image, shadow ? SHADOW_ALPHA : alpha), imageKey, values: object, x,
        y: shadow ? y : y + height, rotation, scaleX: renderScale, scaleY: renderScale, alpha: shadow ? SHADOW_ALPHA : alpha,
        order: shadow ? Math.min(order, 15) : order });
    };
    if (height > 0) await draw("shadow", object["image_end_shadow"]);
    if (!object["draw_foot_on_top"]) await draw("foot", object["image_end"]);
    await draw("middle", object["image_middle"]);
    if (object["draw_foot_on_top"]) await draw("foot", object["image_end"]);
  }
  prepared.sort((left, right) => left.order - right.order || numberValue(left.values["order"], 0) - numberValue(right.values["order"], 0));
  const padding = Math.max(0, Math.trunc(options.padding ?? 12));
  const initialBounds = prepared.reduce((bounds, layer) => ({ minX: Math.min(bounds.minX, layer.x - layer.image.width / 2), minY: Math.min(bounds.minY, layer.y - layer.image.height / 2), maxX: Math.max(bounds.maxX, layer.x + layer.image.width / 2), maxY: Math.max(bounds.maxY, layer.y + layer.image.height / 2) }), { minX: 0, minY: 0, maxX: 1, maxY: 1 });
  if (walking || options.centerOnUnit) {
    initialBounds.maxX = Math.ceil(Math.max(walkHalfWidth, -initialBounds.minX, initialBounds.maxX));
    initialBounds.maxY = Math.ceil(Math.max(walkHalfHeight, -initialBounds.minY, initialBounds.maxY));
    initialBounds.minX = -initialBounds.maxX;
    initialBounds.minY = -initialBounds.maxY;
  }
  const requestedWidth = options.width ?? Math.ceil(initialBounds.maxX - initialBounds.minX + padding * 2);
  const requestedHeight = options.height ?? Math.ceil(initialBounds.maxY - initialBounds.minY + padding * 2);
  const width = Math.max(1, Math.min(MAX_UNIT_CANVAS, Math.trunc(requestedWidth)));
  const height = Math.max(1, Math.min(MAX_UNIT_CANVAS, Math.trunc(requestedHeight)));
  if (options.boardPreview && (width > 1024 || height > 1024)) throw new Error("单个装配预览超过 1024 像素，请指定 size 或检查挂点");
  const image = createRgbaImage(width, height);
  const clipped = new Set<string>();
  for (const layer of prepared) {
    const x = Math.round(layer.x - initialBounds.minX + padding - layer.image.width / 2 + (width - (initialBounds.maxX - initialBounds.minX + padding * 2)) / 2);
    const y = Math.round(initialBounds.maxY - layer.y + padding - layer.image.height / 2 + (height - (initialBounds.maxY - initialBounds.minY + padding * 2)) / 2);
    if (x < 0 || y < 0 || x + layer.image.width > width || y + layer.image.height > height) {
      const bounds = rectFromBounds(layer.image, 0, 0);
      if (bounds && (x + bounds.x < 0 || y + bounds.y < 0 || x + bounds.x + bounds.width > width || y + bounds.y + bounds.height > height)) {
        clipped.add(layer.imageKey);
      }
    }
    const composed = compositeRgba(image, layer.image, x, y, "source-over");
    image.data.set(composed.data);
  }
  const layers: VisualRenderLayer[] = prepared.map((layer) => {
    return { kind: layer.object.kind, ...(layer.part ? { part: layer.part } : {}), ...(layer.object.id === undefined ? {} : { id: layer.object.id }), image: layer.imageKey, x: layer.x, y: layer.y, rotation: layer.rotation, scaleX: layer.scaleX, scaleY: layer.scaleY, alpha: layer.alpha, visible: true, unknownLogicBooleans: layer.unknown ?? [] };
  });
  const empty = !layers.some(l => l.kind !== "shadow" && l.part !== "shadow");
  if (empty) diagnostics.push(diagnostic("info", "RWMOD_VISUAL_NO_VISIBLE_LAYER", "当前姿态没有可绘制的单位图层"));
  const uncertain = diagnostics.some(d => d.severity === "error" || d.code.startsWith("RWMOD_VISUAL_UNIT_INHERITANCE_")
    || ["RWMOD_VISUAL_LOGICBOOLEAN_UNKNOWN", "RWMOD_VISUAL_LIMB_REFERENCE", "RWMOD_VISUAL_LIMB_ORDER", "RWMOD_VISUAL_TURRET_REFERENCE",
      "RWMOD_VISUAL_IMAGE_UNKNOWN", "RWMOD_VISUAL_IMAGE_DECODE_FAILED", "RWMOD_VISUAL_UNIT_OBJECT_LIMIT"].includes(d.code));
  const assembly = {
    expectedLegs: expectedLegs.size, renderedLegs: [...expectedLegs].filter(key => !missing.has(key)).length,
    expectedFeet: expectedFeet.size, renderedFeet: [...expectedFeet].filter(key => !missing.has(key)).length,
    complete: !empty && !uncertain && !missing.size && !clipped.size, missing: [...missing],
    ...(clipped.size ? { clipped: [...clipped] } : {}),
  };
  const bodyName = rawValue(config.get("core"), "name") ?? null;
  return {
    document,
    assembly,
    ...(walking ? { movement: motion } : {}),
    unit: { path: unitPath.replaceAll("\\", "/"), name: bodyName, bodyImage: bodyImageRaw ?? null, canWalk, canMove, objectCount: objects.length, imageCount: Object.keys(images).length, bounds: initialBounds },
    imagePaths,
    ...(loaded.effectiveConfig === undefined ? {} : { effectiveSources: loaded.effectiveConfig.properties }),
    officialAssets: [...officialAssets],
    effectReferences: relatedEffects,
    layers,
    poses: sampled.poses,
    diagnostics,
    image,
  };
}
