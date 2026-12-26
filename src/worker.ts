import { createInterface } from "node:readline";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { encodePngRgba, hasSharp, decodeRasterFile } from "./codec.js";
import { animationPlayTimes, animationSourceTime, animationTiming, interpolateAnimation, interpolateAnimationAtSource, parseAnimationDocument, parseAnimationSource, serializeAnimationDocument } from "./animation.js";
import { renderVisualDocument } from "./renderer.js";
import { loadUnitDocument, loadUnitEffectDefinitions, renderUnitVisual, type EffectiveVisualConfig, type UnitDocumentLoad } from "./unit.js";
import { EFFECT_PREVIEW_SCENARIOS, effectLogicBooleanExpressions, parseEffectDefinitions, sampleEffectTimeline, simulateEffects, withEffectSceneMetadata, type EffectDefinition, type EffectImageMetrics } from "./effects.js";
import { diffEffectOperations, editEffectSource, effectEditInputFromRequest } from "./effect-editor.js";
import { editAnimationDocument, type AnimationEditOperation } from "./animation-editor.js";
import { EFFECT_FIELD_SPECS } from "./effect-fields.js";
import { pseudo3d } from "./pseudo3d.js";
import {
  extractPixels,
  rgbaFromWire,
  rgbaToWire,
  replaceGreenWithTeamColor,
  segmentSprites,
  transformRgba,
} from "./pixels.js";
import { artOperation, boardReference, compareFrame, inspectPng, libraryInput, references, safeProjectFile } from "./art.js";
import { pixelBoard } from "./pixel-board.js";
import { alphaStats } from "./alpha.js";
export { safeProjectFile } from "./art.js";
import { visualError, visualOk } from "./result.js";
import { VISUAL_LIMITS } from "./limits.js";
import { validateMotionOptions, type MotionOptions } from "./leg-motion.js";
import { MOTION_FIELDS, VISUAL_INTERFACE_OPERATIONS, VISUAL_WORKER_OPERATIONS, VISUAL_OPERATION_CONTRACTS } from "./operations.js";
import { renderMotionReview } from "./motion-review.js";
import type { AnimationDocument, EffectSimulationOptions, ExtractOptions, RgbaImage, SegmentOptions, TeamColorOptions, TransformStep, VisualCapabilities, VisualEnvelope } from "./types.js";

export const VISUAL_PROTOCOL_VERSION = "visual/1.0" as const;
export const VISUAL_SCHEMA_HASH = "rwmod-visual-schema-1.0.0";
export const VISUAL_BUILD_HASH = "rwmod-visual-dev";

export interface VisualRequest {
  readonly protocolVersion: string;
  readonly requestId: string;
  readonly type: "handshake" | "request";
  readonly payload?: unknown;
}

export interface VisualResponse {
  readonly protocolVersion: typeof VISUAL_PROTOCOL_VERSION;
  readonly requestId: string;
  readonly type: "handshake" | "response";
  readonly ok: boolean;
  readonly result?: unknown;
  readonly resultArtifact?: { readonly path: string; readonly bytes: number; readonly sha256: string };
  readonly error?: { readonly code: string; readonly message: string; readonly details?: Readonly<Record<string, unknown>> };
}

const MAX_INLINE_RESPONSE_BYTES = 6 * 1024 * 1024;

export function visualCapabilities(): VisualCapabilities {
  return {
    protocolVersion: VISUAL_PROTOCOL_VERSION,
    sharp: hasSharp(),
    pixelAlgorithms: ["segment", "atlas", "extract", "sobel", "team-color", "transform", "png-encode", "alpha-clean", "pixel-repair", "frame-compare", "pixel-board"],
    operations: VISUAL_WORKER_OPERATIONS,
    interfaceOperations: VISUAL_INTERFACE_OPERATIONS,
    limits: { ...VISUAL_LIMITS },
    interfaces: ["worker", "cli", "mcp", "graphql", "websocket", "ui"],
    effectFields: EFFECT_FIELD_SPECS,
    operationContracts: VISUAL_OPERATION_CONTRACTS,
    contractHash: createHash("sha256").update(JSON.stringify(VISUAL_OPERATION_CONTRACTS)).digest("hex"),
  };
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("请求 payload 必须是对象");
  return value as Record<string, unknown>;
}

function motionInput(value: unknown): MotionOptions | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).some(key => !Object.hasOwn(MOTION_FIELDS, key))) {
    throw new Error("RWMOD_VISUAL_MOTION_INVALID：motion 必须是仅包含已声明运动参数的对象");
  }
  const motion = value as MotionOptions;
  validateMotionOptions(motion);
  return motion;
}

function decalOptions(raw: unknown): { hiddenDecals?: true | string[] } {
  if (raw === undefined) return {};
  if (raw === true) return { hiddenDecals: true };
  if (!Array.isArray(raw) || raw.some(id => typeof id !== "string" || !id.trim())) throw new Error("RWMOD_VISUAL_DECALS_INVALID：hiddenDecals 必须是 true 或非空名称组成的数组");
  return { hiddenDecals: raw.map(id => id.trim()) };
}

function booleanOverrides(value: unknown): Readonly<Record<string, boolean>> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("RWMOD_VISUAL_LOGIC_BOOLEAN_OVERRIDES_INVALID：logicBooleanOverrides 必须是布尔值对象");
  const result: Record<string, boolean> = {};
  for (const [expression, override] of Object.entries(value)) {
    if (expression.trim().length === 0 || typeof override !== "boolean") throw new Error("RWMOD_VISUAL_LOGIC_BOOLEAN_OVERRIDES_INVALID：每个覆盖项必须是非空表达式和布尔值");
    result[expression] = override;
  }
  return result;
}

function operationPayload(payload: unknown): { readonly operation: string; readonly input: unknown } {
  const value = record(payload);
  const operation = value["operation"];
  if (typeof operation !== "string" || operation.length === 0) throw new Error("请求缺少 operation");
  return { operation, input: value["input"] ?? value };
}

function frameWire(frame: { readonly index: number; readonly sourceRect: unknown; readonly pivotOffset: unknown; readonly image: RgbaImage; readonly area: number }): Record<string, unknown> {
  return { index: frame.index, sourceRect: frame.sourceRect, pivotOffset: frame.pivotOffset, area: frame.area, image: rgbaToWire(frame.image) };
}

function imageInput(input: unknown): RgbaImage {
  const value = record(input);
  return rgbaFromWire(value["image"] ?? value);
}

function optionsInput(value: Record<string, unknown>): Record<string, unknown> {
  const nested = value["options"];
  return typeof nested === "object" && nested !== null && !Array.isArray(nested) ? nested as Record<string, unknown> : {};
}

function animationTimeInput(document: AnimationDocument, name: string | undefined, input: Record<string, unknown>): Readonly<Record<string, unknown>> {
  if (name === undefined) return {};
  const animation = document.animations.find((item) => item.name === name);
  if (animation === undefined) throw new Error(`RWMOD_VISUAL_ANIMATION_UNKNOWN：找不到动画 ${name}`);
  const provided = ["sourceTime", "playTime", "time"].filter((key) => input[key] !== undefined);
  if (provided.length > 1) throw new Error("RWMOD_VISUAL_ANIMATION_TIME_CONFLICT：sourceTime、playTime 和 time 只能提供一项");
  const key = provided[0] ?? "playTime";
  const value = input[key] ?? 0;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`${key} 必须是非负有限数字`);
  const timing = animationTiming(animation);
  if (key === "sourceTime") {
    const sourceTime = Math.min(timing.sourceDuration, value);
    const playTimes = animationPlayTimes(animation, sourceTime);
    return { timing, sourceTime, playTime: playTimes[0] ?? 0, playTimes, timeDomain: "sourceTime" };
  }
  const playTime = value;
  return { timing, playTime, sourceTime: animationSourceTime(animation, playTime), timeDomain: "playTime" };
}

interface EffectReferenceRecord {
  readonly name: string;
  readonly scope: "auto" | "custom" | "builtin";
  readonly section: string;
  readonly property: string;
  readonly raw: string;
}

function effectCatalog(effects: readonly EffectDefinition[], references: readonly EffectReferenceRecord[]): readonly Readonly<Record<string, unknown>>[] {
  const byName = new Map<string, Readonly<Record<string, unknown>>>();
  const customNames = new Set(effects.filter((item) => item.source !== "builtin").map((item) => item.name.toLocaleLowerCase("en")));
  const matches = (effect: EffectDefinition, reference: EffectReferenceRecord): boolean => {
    if (effect.name.toLocaleLowerCase("en") !== reference.name.toLocaleLowerCase("en")) return false;
    if (effect.source === "builtin") return reference.scope === "builtin" || (reference.scope === "auto" && !customNames.has(reference.name.toLocaleLowerCase("en")));
    return reference.scope !== "builtin";
  };
  for (const effect of effects) {
    const source = effect.source ?? "custom";
    const root = source === "builtin" ? `BUILTIN:${effect.name}` : effect.name;
    const key = `${source}:${effect.name.toLocaleLowerCase("en")}`;
    const chain = [...(effect.spawn ?? []), ...(effect.alsoEmitEffects ?? []), ...(effect.alsoEmitEffectsOnDeath ?? []), ...(effect.trailEffect ?? []), ...(effect.ifSpawnFailsEmitEffects ?? [])]
      .map((item) => item.effect)
      .filter((name, index, items) => items.indexOf(name) === index);
    byName.set(key, { name: effect.name, root, available: true, source, image: effect.image ?? null, life: effect.life ?? null, chain, references: references.filter((item) => matches(effect, item)) });
  }
  for (const reference of references) {
    if ([...effects].some((effect) => matches(effect, reference))) continue;
    const key = `unresolved:${reference.scope}:${reference.name.toLocaleLowerCase("en")}`;
    const root = reference.scope === "builtin" ? `BUILTIN:${reference.name}` : reference.scope === "custom" ? `CUSTOM:${reference.name}` : reference.name;
    if (!byName.has(key)) byName.set(key, { name: reference.name, root, available: false, source: "unresolved", image: null, life: null, chain: [], references: references.filter((item) => item.name.toLocaleLowerCase("en") === reference.name.toLocaleLowerCase("en") && item.scope === reference.scope) });
  }
  return [...byName.values()];
}

function preferredEffectRoot(catalog: readonly Readonly<Record<string, unknown>>[]): string | undefined {
  const item = catalog.find((candidate) => candidate["available"] !== false && Array.isArray(candidate["references"]) && candidate["references"].some((reference) => {
    if (typeof reference !== "object" || reference === null) return false;
    const value = reference as Record<string, unknown>;
    return value["property"] !== "section" && (typeof value["section"] !== "string" || !/^effect(?:_|$)/iu.test(value["section"]));
  }));
  return typeof item?.["root"] === "string" ? item["root"] : undefined;
}

function reachableEffectDefinitions(effects: readonly EffectDefinition[], root: string | null): ReadonlySet<EffectDefinition> {
  if (root === null) return new Set();
  const custom = new Map(effects.filter((item) => item.source !== "builtin").map((item) => [item.name.toLocaleLowerCase("en"), item]));
  const builtin = new Map(effects.filter((item) => item.source === "builtin").map((item) => [item.name.toLocaleLowerCase("en"), item]));
  const resolveDefinition = (name: string, scope: "auto" | "custom" | "builtin" = "auto"): EffectDefinition | undefined => {
    const builtinPrefix = /^BUILTIN:/iu.test(name);
    const customPrefix = /^CUSTOM:/iu.test(name);
    const key = name.replace(/^(?:BUILTIN|CUSTOM):/iu, "").toLocaleLowerCase("en");
    if (scope === "builtin" || builtinPrefix) return builtin.get(key);
    if (scope === "custom" || customPrefix) return custom.get(key);
    return custom.get(key) ?? builtin.get(key);
  };
  const first = resolveDefinition(root);
  if (first === undefined) return new Set();
  const reached = new Set<EffectDefinition>();
  const queue = [first];
  while (queue.length > 0) {
    const definition = queue.shift()!;
    if (reached.has(definition)) continue;
    reached.add(definition);
    const spawns = [definition.spawn, definition.alsoEmitEffects, definition.alsoEmitEffectsOnDeath, definition.ifSpawnFailsEmitEffects, definition.trailEffect].flatMap((items) => items ?? []);
    for (const spawn of spawns) {
      const child = resolveDefinition(spawn.effect, spawn.scope);
      if (child !== undefined && !reached.has(child)) queue.push(child);
    }
  }
  return reached;
}

async function loadEffectImages(
  effects: readonly EffectDefinition[],
  root: string | null,
  imagePaths: Readonly<Record<string, string>>,
): Promise<Record<string, EffectImageMetrics>> {
  const result: Record<string, EffectImageMetrics> = {};
  const decoded = new Map<string, RgbaImage>();
  const image = async (reference: string | undefined): Promise<ReturnType<typeof rgbaToWire> | undefined> => {
    const path = reference === undefined ? undefined : imagePaths[reference];
    if (path === undefined) return undefined;
    try {
      if (!decoded.has(path)) decoded.set(path, (await decodeRasterFile(path)).image);
      return rgbaToWire(decoded.get(path)!);
    } catch {
      return undefined;
    }
  };
  for (const definition of reachableEffectDefinitions(effects, root)) {
    const key = definition.source === "builtin" ? `BUILTIN:${definition.name}` : definition.name;
    const [main, shadow] = await Promise.all([image(definition.image), image(definition.imageShadow)]);
    result[key] = {
      ...(main === undefined ? {} : { image: main }),
      ...(shadow === undefined ? {} : { shadow }),
      frameWidth: definition.frameWidth ?? null,
      frameHeight: definition.frameHeight ?? null,
      totalFrames: definition.totalFrames ?? (typeof definition.animateFrameEnd === "number" ? Math.max(1, definition.animateFrameEnd + 1) : null),
    };
  }
  return result;
}

function pseudo3dWire(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const result = { ...(value as Record<string, unknown>) };
  const wireImage = (candidate: unknown): unknown => {
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return candidate;
    const image = candidate as Record<string, unknown>;
    if (image["data"] instanceof Uint8Array && typeof image["width"] === "number" && typeof image["height"] === "number") {
      return rgbaToWire(image as unknown as RgbaImage);
    }
    return candidate;
  };
  if (result["sprite"] !== undefined) result["sprite"] = wireImage(result["sprite"]);
  if (Array.isArray(result["frames"])) {
    result["frames"] = result["frames"].map((frame) => {
      if (typeof frame !== "object" || frame === null || Array.isArray(frame)) return frame;
      const item = { ...(frame as Record<string, unknown>) };
      if (item["image"] !== undefined) item["image"] = wireImage(item["image"]);
      return item;
    });
  }
  return result;
}

async function imageInputAsync(input: unknown): Promise<RgbaImage> {
  const value = record(input);
  const nested = value["input"];
  if (value["image"] !== undefined || value["width"] !== undefined) return imageInput(value);
  if (typeof value["path"] !== "string") {
    if (nested !== undefined) return imageInput(nested);
    throw new Error("RWMOD_VISUAL_IMAGE_SOURCE_MISSING：需要 image 或 project/path");
  }
  return (await decodeRasterFile(await safeProjectFile(value))).image;
}

async function animationInput(value: Record<string, unknown>): Promise<unknown> {
  if (value["document"] !== undefined) return value["document"];
  if (typeof value["path"] !== "string") return value["document"] ?? value["operations"] ?? value;
  const file = await safeProjectFile(value);
  if (typeof value["project"] === "string" && value["effectiveConfig"] !== undefined && !file.toLowerCase().endsWith(".json")) return (await loadUnitDocument(value["project"], value["path"], value["effectiveConfig"] as EffectiveVisualConfig)).document;
  const text = await readFile(file, "utf8");
  return parseAnimationSource(text, file.toLocaleLowerCase("en").endsWith(".json") ? "json" : "ini");
}

export async function dispatchVisualOperation(operation: string, input: unknown, context?: { readonly signal?: AbortSignal; readonly cachedUnit?: (root:string,path:string)=>Promise<UnitDocumentLoad>; readonly loaded?: UnitDocumentLoad; readonly imageCache?: Map<string, RgbaImage>; readonly document?: AnimationDocument }): Promise<VisualEnvelope<unknown>> {
  try {
    if (operation === "references") return await references(record(input), context?.signal);
    if (operation === "inspect" && record(input)["expectedHash"] !== undefined) {
      const value = record(input);
      if (typeof value["path"] !== "string" || !/\.(?:png|jpe?g|webp|bmp|gif)$/iu.test(value["path"]) ||
          ["image","data","width","height","input","uploadId"].some(key => value[key] !== undefined)) {
        throw new Error("RWMOD_VISUAL_REFERENCE_INVALID：expectedHash 仅用于按路径读取参考图片");
      }
    }
    const library = ["inspect", "unit", "motion-review"].includes(operation) && record(input)["source"] === "library";
    if (library) {
      input = await libraryInput(record(input));
      if (!input) return await references({ source: "library" });
      context = undefined;
    }
    switch (operation) {
      case "pixel-board": return await pixelBoard(record(input), context?.signal, context?.cachedUnit, context?.imageCache);
      case "import-png":
      case "alpha-clean":
      case "pixel-repair":
        return await artOperation(operation, record(input), context?.signal);
      case "frame-compare":
        return await compareFrame(record(input));
      case "capabilities":
        return visualOk(visualCapabilities());
      case "inspect": {
        const value = record(input);
        if (typeof value["path"] === "string" && /\.(?:ini|template|rwanim\.json)$/iu.test(value["path"])) {
          const document = await animationInput(value);
          return visualOk({ kind: "animation", document });
        }
        const ref = value["expectedHash"] === undefined ? undefined :
          await boardReference(value, library ? "library" : "project", value["expectedHash"], value["alpha"] === true);
        const image = ref?.image ?? (value["alpha"] === true && typeof value["path"] === "string" && /\.png$/iu.test(value["path"])
          ? await inspectPng(value) : await imageInputAsync(value));
        const alpha = value["alpha"] === true ? alphaStats(image) : undefined;
        const diagnostics = alpha === undefined ? [] : !alpha.bounds
          ? [{ severity: "warning" as const, code: "RWMOD_VISUAL_EMPTY_SPRITE", message: "图片完全透明" }]
          : !alpha.transparent ? [{ severity: "warning" as const, code: "RWMOD_VISUAL_BACKGROUND_OPAQUE", message: "没有完全透明背景" }] : [];
        return visualOk({ kind: "image", width: image.width, height: image.height, bytes: image.data.length, format: "rgba",
          ...ref?.origin,
          ...(alpha ? { alpha } : {}), ...(value["includeImage"] === true ? { image: rgbaToWire(image) } : {}) }, { diagnostics });
      }
      case "segment": {
        const value = record(input);
        const result = segmentSprites(await imageInputAsync(value), optionsInput(value) as SegmentOptions);
        return visualOk({ width: result.width, height: result.height, frames: result.frames.map(frameWire), ...(result.atlas === undefined ? {} : { atlas: { ...result.atlas, image: rgbaToWire(result.atlas.image) } }) });
      }
      case "extract": {
        const value = record(input);
        const result = extractPixels(await imageInputAsync(value), optionsInput(value) as ExtractOptions);
        return visualOk({ autoDetected: result.autoDetected, frames: result.frames.map(frameWire) });
      }
      case "team-color": {
        const value = record(input);
        const result = replaceGreenWithTeamColor(await imageInputAsync(value), optionsInput(value) as TeamColorOptions);
        return visualOk({ ...result, image: rgbaToWire(result.image) });
      }
      case "transform": {
        const value = record(input);
        const rawSteps = value["steps"];
        if (!Array.isArray(rawSteps)) throw new Error("transform.steps 必须是数组");
        const steps: TransformStep[] = rawSteps.map((raw) => {
          const step = record(raw);
          if (step["op"] === "composite" && step["image"] !== undefined) return { ...step, image: rgbaFromWire(step["image"]) } as TransformStep;
          return step as unknown as TransformStep;
        });
        const result = transformRgba(await imageInputAsync(value), steps);
        return visualOk({ image: rgbaToWire(result.image), applied: result.applied, warnings: result.warnings }, { warnings: result.warnings });
      }
      case "animate": {
        const value = record(input);
        const document = value["document"] === undefined && (context?.document ?? context?.loaded?.document) !== undefined
          ? (context?.document ?? context?.loaded?.document)! : parseAnimationDocument(await animationInput(value));
        const animation = typeof value["animation"] === "string" ? value["animation"] : document.animations[0]?.name;
        const time = animationTimeInput(document, animation, value);
        const poses = animation === undefined ? [] : time["timeDomain"] === "sourceTime"
          ? interpolateAnimationAtSource(document, animation, time["sourceTime"] as number)
          : interpolateAnimation(document, animation, time["playTime"] as number);
        return visualOk({ document, ...(animation === undefined ? {} : { animation, poses, ...time }) });
      }
      case "animation-edit": {
        const value = record(input);
        const candidate = parseAnimationDocument(value["document"] ?? await animationInput(value));
        if (value["edits"] !== undefined && !Array.isArray(value["edits"])) throw new Error("RWMOD_VISUAL_ANIMATION_EDIT_INVALID：edits 必须是数组");
        const document = editAnimationDocument(candidate, (value["edits"] ?? []) as AnimationEditOperation[]).document;
        const updatedSource = serializeAnimationDocument(document);
        return visualOk({ phase: "stateless", document, updatedSource, updatedHash: createHash("sha256").update(updatedSource).digest("hex") });
      }
      case "unit": {
        const value = record(input);
        if (typeof value["project"] !== "string" || typeof value["path"] !== "string") throw new Error("RWMOD_VISUAL_PROJECT_REQUIRED：unit 操作需要 project/path");
        const documentOverride = typeof value["document"] === "object" && value["document"] !== null && !Array.isArray(value["document"])
          ? parseAnimationDocument(value["document"])
          : context?.document;
        const logicBooleanOverrides = booleanOverrides(value["logicBooleanOverrides"]);
        const motion = motionInput(value["motion"]);
        const walkTime = value["walkTime"] === undefined && motion !== undefined ? 0 : value["walkTime"];
        if (walkTime !== undefined && (typeof walkTime !== "number" || !Number.isFinite(walkTime) || walkTime < 0 || walkTime > VISUAL_LIMITS.maxDurationSeconds)) {
          throw new Error(`RWMOD_VISUAL_WALK_TIME_INVALID：walkTime 必须为 0 至 ${VISUAL_LIMITS.maxDurationSeconds} 秒`);
        }
        const sourceTime = typeof value["sourceTime"] === "number" ? value["sourceTime"] : undefined;
        const playTime = typeof value["playTime"] === "number" ? value["playTime"] : typeof value["time"] === "number" ? value["time"] : undefined;
        const result = await renderUnitVisual(value["project"], value["path"], {
          ...decalOptions(value["hiddenDecals"]),
          ...(context?.loaded === undefined ? {} : { loaded: context.loaded }),
          ...(context?.imageCache === undefined ? {} : { imageCache: context.imageCache }),
          ...(value["effectiveConfig"] === undefined ? {} : { effectiveConfig: value["effectiveConfig"] as EffectiveVisualConfig }),
          ...(documentOverride === undefined ? {} : { document: documentOverride }),
          ...(typeof value["animation"] === "string" ? { animation: value["animation"] } : {}),
          ...(playTime === undefined ? {} : { time: playTime }),
          ...(walkTime === undefined ? {} : { walkTime }),
          ...(motion === undefined ? {} : { motion }),
          ...(sourceTime === undefined ? {} : { sourceTime }),
          ...(typeof value["width"] === "number" ? { width: value["width"] } : {}),
          ...(typeof value["height"] === "number" ? { height: value["height"] } : {}),
          ...(logicBooleanOverrides === undefined ? {} : { logicBooleanOverrides }),
          ...(typeof value["officialAssetsRoot"] === "string" ? { officialAssetsRoot: value["officialAssetsRoot"] } : {}),
        });
        const selectedAnimation = typeof value["animation"] === "string" ? value["animation"] : walkTime === undefined ? result.document.animations[0]?.name : undefined;
        const timeMetadata = animationTimeInput(result.document, selectedAnimation, value);
        const includeEffects = value["includeEffects"] === true;
        let effectPreview: ReturnType<typeof sampleEffectTimeline> | undefined;
        let effectDiagnostics: readonly import("./types.js").VisualDiagnostic[] = [];
        let effectReferences: readonly EffectReferenceRecord[] = [];
        let effectCatalogValue: readonly Readonly<Record<string, unknown>>[] = [];
        let effectDefinitionsValue: readonly EffectDefinition[] = [];
        let selectedEffect: string | null = null;
        let officialEffectSources: readonly string[] = [];
        let effectImages: Record<string, EffectImageMetrics> = {};
        if (includeEffects) try {
          const loadedEffects = await loadUnitEffectDefinitions(value["project"], value["path"], typeof value["officialAssetsRoot"] === "string" ? value["officialAssetsRoot"] : undefined, typeof value["effectSource"] === "string" ? value["effectSource"] : undefined, context?.loaded?.effectiveConfig ?? value["effectiveConfig"] as EffectiveVisualConfig | undefined);
          effectDefinitionsValue = loadedEffects.effects;
          effectReferences = loadedEffects.references;
          officialEffectSources = library ? [] : loadedEffects.officialSources;
          effectDiagnostics = loadedEffects.diagnostics;
          effectCatalogValue = effectCatalog(loadedEffects.effects, loadedEffects.references);
          const inferredRoot = preferredEffectRoot(effectCatalogValue);
          selectedEffect = typeof value["effectRoot"] === "string" ? value["effectRoot"] : inferredRoot ?? (typeof effectCatalogValue[0]?.["root"] === "string" ? effectCatalogValue[0]["root"] as string : null);
          effectImages = await loadEffectImages(loadedEffects.effects, selectedEffect, { ...result.imagePaths, ...loadedEffects.imagePaths });
          if (loadedEffects.effects.length > 0 && selectedEffect !== null) effectPreview = withEffectSceneMetadata(sampleEffectTimeline({ effects: loadedEffects.effects, root: selectedEffect }, { duration: typeof value["effectDuration"] === "number" ? value["effectDuration"] : "auto", mode: value["effectMode"] === "loop" || value["effectMode"] === "chain" || value["effectMode"] === "replay" ? value["effectMode"] : "play", ...(typeof value["effectSeed"] === "number" || typeof value["effectSeed"] === "string" ? { seed: value["effectSeed"] } : {}), ...(typeof value["effectScenario"] === "string" ? { scenario: value["effectScenario"] as NonNullable<EffectSimulationOptions["scenario"]> } : {}), ...(logicBooleanOverrides === undefined ? {} : { logicBooleanOverrides }), includeFrames: true }), loadedEffects.effects, effectImages);
        } catch (error) {
          effectDiagnostics = [{ severity: "warning", code: "RWMOD_VISUAL_EFFECT_PARSE_FAILED", message: error instanceof Error ? error.message : String(error) }];
        }
        const paths = library ? Object.fromEntries(Object.entries(result.imagePaths).map(([ref, file]) => {
          const local = relative(String(value["project"]), file);
          return [ref, isAbsolute(local) || local.startsWith("..") ? ref : local.replaceAll("\\", "/")];
        })) : result.imagePaths;
        return visualOk({ ...result, ...(library ? { imagePaths: paths, officialAssets: [] } : {}), image: rgbaToWire(result.image!), ...(walkTime === undefined ? {} : { walkTime, motionSource: "movementPreview", ...(motion === undefined ? {} : { motion }) }), ...(selectedAnimation === undefined ? {} : { animation: selectedAnimation, ...timeMetadata }), ...(includeEffects ? { ...(effectPreview === undefined ? {} : { effects: effectPreview, effectPreview }), effectCatalog: effectCatalogValue, selectedEffect, effectImages, effectReferences, officialEffectSources, logicBooleanExpressions: effectLogicBooleanExpressions(effectDefinitionsValue), effectScenarios: EFFECT_PREVIEW_SCENARIOS } : {}) }, { diagnostics: [...result.diagnostics, ...effectDiagnostics, ...(effectPreview?.diagnostics ?? [])] });
      }
      case "render": {
        const value = record(input);
        const options = optionsInput(value);
        const document = parseAnimationDocument(value["document"] ?? value);
        const effectiveTime = { ...options, ...value };
        const selectedAnimation = typeof effectiveTime["animation"] === "string" ? effectiveTime["animation"] : document.animations[0]?.name;
        const timeMetadata = animationTimeInput(document, selectedAnimation, effectiveTime);
        const logicBooleanOverrides = booleanOverrides(value["logicBooleanOverrides"] ?? options["logicBooleanOverrides"]);
        const result = renderVisualDocument(document, {
          ...decalOptions(effectiveTime["hiddenDecals"]),
          ...(selectedAnimation === undefined ? {} : { animation: selectedAnimation }),
          ...(timeMetadata["timeDomain"] === "playTime" ? { time: timeMetadata["playTime"] as number } : {}),
          ...(timeMetadata["timeDomain"] === "sourceTime" ? { sourceTime: timeMetadata["sourceTime"] as number } : {}),
          ...(typeof (value["width"] ?? options["width"]) === "number" ? { width: (value["width"] ?? options["width"]) as number } : {}),
          ...(typeof (value["height"] ?? options["height"]) === "number" ? { height: (value["height"] ?? options["height"]) as number } : {}),
          ...(logicBooleanOverrides === undefined ? {} : { logicBooleanOverrides }),
        });
        return visualOk({ ...result, ...(selectedAnimation === undefined ? {} : { animation: selectedAnimation, ...timeMetadata }), ...(result.image === undefined ? {} : { image: rgbaToWire(result.image) }) }, { diagnostics: result.diagnostics });
      }
      case "effect-trace":
      case "effect-scenario":
      case "effect-preview": {
        const value = record(input);
        const logicBooleanOverrides = booleanOverrides(value["logicBooleanOverrides"]);
        let effects: readonly EffectDefinition[] = [];
        let sourcePath: string | undefined;
        let references: readonly EffectReferenceRecord[] = [];
        let officialSources: readonly string[] = [];
        let imagePaths: Readonly<Record<string, string>> = {};
        const diagnostics: import("./types.js").VisualDiagnostic[] = [];
        if (Array.isArray(value["effects"])) {
          effects = value["effects"] as EffectDefinition[];
        } else if (typeof value["project"] === "string" && typeof value["path"] === "string") {
          const sourceOverride = typeof value["effectSource"] === "string" ? value["effectSource"] : typeof value["source"] === "string" ? value["source"] : undefined;
          const loaded = await loadUnitEffectDefinitions(value["project"], value["path"], typeof value["officialAssetsRoot"] === "string" ? value["officialAssetsRoot"] : undefined, sourceOverride, value["effectiveConfig"] as EffectiveVisualConfig | undefined);
          effects = loaded.effects;
          references = loaded.references;
          officialSources = loaded.officialSources;
          imagePaths = loaded.imagePaths;
          sourcePath = value["path"];
          diagnostics.push(...loaded.diagnostics);
        } else if (typeof value["source"] === "string") {
          const parsed = parseEffectDefinitions(value["source"]);
          effects = parsed.effects;
          diagnostics.push(...parsed.diagnostics);
        } else {
          throw new Error("effect-preview 需要 effects/source 或 project/path");
        }
        const effectMode = value["mode"] === "play" || value["mode"] === "replay" || value["mode"] === "loop" || value["mode"] === "chain"
          ? value["mode"] as "play" | "replay" | "loop" | "chain"
          : undefined;
        const options = {
          duration: typeof value["duration"] === "number" ? value["duration"] : "auto",
          ...(typeof value["timeStep"] === "number" ? { timeStep: value["timeStep"] } : {}),
          ...(typeof value["seed"] === "number" || typeof value["seed"] === "string" ? { seed: value["seed"] } : {}),
          ...(logicBooleanOverrides === undefined ? {} : { logicBooleanOverrides }),
          ...(typeof value["scenario"] === "string" ? { scenario: value["scenario"] as NonNullable<EffectSimulationOptions["scenario"]> } : {}),
          ...(typeof value["maxDepth"] === "number" ? { maxDepth: value["maxDepth"] } : {}),
          ...(typeof value["maxParticles"] === "number" ? { maxParticles: value["maxParticles"] } : {}),
          ...(effectMode === undefined ? {} : { mode: effectMode }),
          ...(typeof value["cycles"] === "number" ? { cycles: value["cycles"] } : {}),
          ...(value["loop"] === true ? { loop: true } : {}),
          includeFrames: value["includeFrames"] !== false && (typeof value["duration"] !== "number" || value["duration"] <= 30),
        } as const;
        const catalog = effectCatalog(effects, references);
        const inferredRoot = preferredEffectRoot(catalog);
        const selectedEffect = typeof value["root"] === "string" ? value["root"] : inferredRoot ?? (typeof catalog[0]?.["root"] === "string" ? catalog[0]["root"] as string : null);
        const effectImages = await loadEffectImages(effects, selectedEffect, imagePaths);
        const result = withEffectSceneMetadata(sampleEffectTimeline({ effects, ...(selectedEffect === null ? {} : { root: selectedEffect }) }, options), effects, effectImages);
        return visualOk({ ...result, ...(sourcePath === undefined ? {} : { sourcePath }), effectCatalog: catalog, selectedEffect, references, officialSources, fieldSpecs: EFFECT_FIELD_SPECS, logicBooleanExpressions: effectLogicBooleanExpressions(effects), effectScenarios: EFFECT_PREVIEW_SCENARIOS }, { diagnostics: [...diagnostics, ...result.diagnostics] });
      }
      case "effect-atlas": {
        const value = record(input);
        if (typeof value["project"] !== "string" || typeof value["path"] !== "string") throw new Error("RWMOD_VISUAL_PROJECT_REQUIRED：effect-atlas 需要 project/path");
        const projectSource = await readFile(await safeProjectFile(value), "utf8");
        let source = typeof value["source"] === "string" ? value["source"] : projectSource;
        let editResult: ReturnType<typeof editEffectSource> | undefined;
        let operations: ReturnType<typeof diffEffectOperations> = [];
        if (value["edits"] !== undefined || value["edit"] !== undefined || value["expectedHash"] !== undefined || value["rejectUnknown"] !== undefined) {
          editResult = editEffectSource(source, effectEditInputFromRequest(value));
          source = editResult.updatedSource;
          operations = diffEffectOperations(projectSource, source, value["path"]);
        }
        const loaded = await loadUnitEffectDefinitions(value["project"], value["path"], typeof value["officialAssetsRoot"] === "string" ? value["officialAssetsRoot"] : undefined, source === projectSource ? undefined : source, value["effectiveConfig"] as EffectiveVisualConfig | undefined);
        const requested = typeof value["root"] === "string" ? value["root"] : typeof value["name"] === "string" ? value["name"] : "";
        const normalized = requested.replace(/^(?:CUSTOM|BUILTIN):/iu, "").toLocaleLowerCase("en");
        const definition = loaded.effects.find((item) => item.name.toLocaleLowerCase("en") === normalized) ?? loaded.effects[0];
        if (definition === undefined) throw new Error("RWMOD_VISUAL_EFFECT_UNKNOWN：effect-atlas 找不到 Effect");
        const imagePath = typeof definition.image === "string" ? loaded.imagePaths[definition.image] : undefined;
        if (imagePath === undefined) throw new Error(`RWMOD_VISUAL_EFFECT_IMAGE_UNKNOWN：Effect ${definition.name} 没有可读取的 image`);
        const image = (await decodeRasterFile(imagePath)).image;
        const inferredFrames = Math.max(1, Math.trunc(definition.totalFrames ?? (typeof definition.animateFrameEnd === "number" ? definition.animateFrameEnd + 1 : 1)));
        const frameWidth = Math.max(1, Math.trunc(definition.frameWidth ?? image.width / inferredFrames));
        const frameHeight = Math.max(1, Math.trunc(definition.frameHeight ?? image.height));
        const columns = Math.max(1, Math.floor(image.width / frameWidth));
        const rows = Math.max(1, Math.floor(image.height / frameHeight));
        const totalFrames = Math.max(1, Math.min(inferredFrames, columns * rows));
        const frames = Array.from({ length: totalFrames }, (_, index) => ({ index, x: index % columns * frameWidth, y: Math.floor(index / columns) * frameHeight, width: frameWidth, height: frameHeight }));
        const requestedFrame = typeof value["frame"] === "number" ? Math.trunc(value["frame"]) : Math.trunc(definition.frameIndex ?? definition.animateFrameStart ?? 0);
        const currentFrame = Math.max(0, Math.min(totalFrames - 1, requestedFrame));
        const baseStart = Math.trunc(definition.animateFrameStart ?? definition.frameIndex ?? 0);
        const random = Math.max(0, Math.trunc(definition.frameIndexRandom ?? 0));
        const randomAdd = Math.max(0, Math.trunc(definition.animateFrameStartRandomAdd ?? 0));
        return visualOk({ ...(editResult === undefined ? {} : { ...editResult, operations }), atlas: { effect: definition.name, image: rgbaToWire(image), frameWidth, frameHeight, totalFrames, frames, currentFrame, imageAnchorY: definition.imageAnchorY ?? 0.5, randomStart: { min: Math.max(0, baseStart - random), max: Math.min(totalFrames - 1, baseStart + random + randomAdd) } } }, { diagnostics: [...loaded.diagnostics, ...(editResult?.diagnostics ?? [])] });
      }
      case "effect-edit": {
        const value = record(input);
        if (value["source"] !== undefined && typeof value["source"] !== "string") throw new Error("RWMOD_VISUAL_EFFECT_SOURCE_INVALID：effect-edit.source 必须是字符串");
        const projectSource = typeof value["project"] === "string" && typeof value["path"] === "string"
          ? await readFile(await safeProjectFile(value), "utf8")
          : undefined;
        const source = typeof value["source"] === "string"
          ? value["source"]
          : projectSource;
        if (source === undefined) throw new Error("RWMOD_VISUAL_EFFECT_SOURCE_MISSING：effect-edit 需要 source 或 project/path");
        const result = editEffectSource(source, effectEditInputFromRequest(value));
        const operations = projectSource === undefined || typeof value["path"] !== "string" ? [] : diffEffectOperations(projectSource, result.updatedSource, value["path"]);
        return visualOk({ ...result, operations, fieldSpecs: EFFECT_FIELD_SPECS }, { diagnostics: result.diagnostics });
      }
      case "motion-review": {
        const value = record(input);
        if (typeof value["project"] !== "string" || typeof value["path"] !== "string") throw new Error("RWMOD_VISUAL_PROJECT_REQUIRED：motion-review 需要 project/path");
        const motion = motionInput(value["motion"]);
        const duration = value["duration"];
        if (duration !== undefined && (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0 || duration > VISUAL_LIMITS.maxDurationSeconds)) {
          throw new Error(`RWMOD_VISUAL_MOTION_DURATION_INVALID：duration 必须为 0 至 ${VISUAL_LIMITS.maxDurationSeconds} 秒`);
        }
        const kind = value["kind"] === undefined ? "animation" : value["kind"];
        if (kind !== "animation" && kind !== "walk" && kind !== "effect") throw new Error("RWMOD_VISUAL_MOTION_REVIEW_KIND_INVALID：kind 必须是 animation/walk/effect");
        const logicBooleanOverrides = booleanOverrides(value["logicBooleanOverrides"]);
        const document = typeof value["document"] === "object" && value["document"] !== null && !Array.isArray(value["document"]) ? parseAnimationDocument(value["document"]) : undefined;
        const result = await renderMotionReview({ ...decalOptions(value["hiddenDecals"]), project: value["project"], path: value["path"], kind,
          ...(motion === undefined ? {} : { motion }), ...(duration === undefined ? {} : { duration }),
          ...(value["effectiveConfig"] === undefined ? {} : { effectiveConfig: value["effectiveConfig"] as EffectiveVisualConfig }), ...(typeof value["quality"] === "string" ? { quality: value["quality"] as never } : {}), ...(typeof value["animation"] === "string" ? { animation: value["animation"] } : {}), ...(document === undefined ? {} : { document }), ...(typeof value["root"] === "string" ? { root: value["root"] } : {}), ...(typeof value["effectSource"] === "string" ? { effectSource: value["effectSource"] } : {}), ...(typeof value["seed"] === "string" || typeof value["seed"] === "number" ? { seed: value["seed"] } : {}), ...(typeof value["scenario"] === "string" ? { scenario: value["scenario"] } : {}), ...(logicBooleanOverrides === undefined ? {} : { logicBooleanOverrides }), ...(typeof value["officialAssetsRoot"] === "string" ? { officialAssetsRoot: value["officialAssetsRoot"] } : {}) });
        const png = encodePngRgba(result.image, 1);
        const { image: _image, diagnostics, ...data } = result;
        return visualOk({ ...data, image: { data: Buffer.from(png).toString("base64"), mime: "image/png", width: result.image.width, height: result.image.height, bytes: png.length } }, { diagnostics });
      }
      case "effects":
      case "effect": {
        const value = record(input);
        const optionsRecord = optionsInput(value);
        const effective = { ...optionsRecord, ...value };
        let definitions: readonly EffectDefinition[] = [];
        const loadDiagnostics: import("./types.js").VisualDiagnostic[] = [];
        if (Array.isArray(effective["effects"])) {
          definitions = effective["effects"] as EffectDefinition[];
        } else if (typeof effective["project"] === "string" && typeof effective["path"] === "string") {
          const sourceOverride = typeof effective["effectSource"] === "string"
            ? effective["effectSource"]
            : typeof effective["source"] === "string"
              ? effective["source"]
              : undefined;
          const loaded = await loadUnitEffectDefinitions(
            effective["project"],
            effective["path"],
            typeof effective["officialAssetsRoot"] === "string" ? effective["officialAssetsRoot"] : undefined,
            sourceOverride,
            effective["effectiveConfig"] as EffectiveVisualConfig | undefined,
          );
          definitions = loaded.effects;
          loadDiagnostics.push(...loaded.diagnostics);
        } else if (typeof effective["source"] === "string") {
          const parsed = parseEffectDefinitions(effective["source"]);
          definitions = parsed.effects;
          loadDiagnostics.push(...parsed.diagnostics);
        } else {
          throw new Error("effects 必须是数组，或提供 project/path 或 source");
        }
        const logicBooleanOverrides = booleanOverrides(effective["logicBooleanOverrides"]);
        const mode = effective["mode"] === "play" || effective["mode"] === "replay" || effective["mode"] === "loop" || effective["mode"] === "chain" ? effective["mode"] as EffectSimulationOptions["mode"] : undefined;
        const result = withEffectSceneMetadata(sampleEffectTimeline({ effects: definitions, ...(typeof effective["root"] === "string" ? { root: effective["root"] as string } : {}) }, {
          duration: effective["duration"] === "auto" || effective["duration"] === undefined ? "auto" : typeof effective["duration"] === "number" ? effective["duration"] : "auto",
          ...(typeof effective["timeStep"] === "number" ? { timeStep: effective["timeStep"] } : {}),
          ...(typeof effective["seed"] === "number" || typeof effective["seed"] === "string" ? { seed: effective["seed"] } : {}),
          ...(typeof effective["scenario"] === "string" ? { scenario: effective["scenario"] as NonNullable<EffectSimulationOptions["scenario"]> } : {}),
          ...(typeof effective["maxDepth"] === "number" ? { maxDepth: effective["maxDepth"] } : {}),
          ...(typeof effective["maxParticles"] === "number" ? { maxParticles: effective["maxParticles"] } : {}),
          ...(logicBooleanOverrides === undefined ? {} : { logicBooleanOverrides }),
          ...(mode === undefined ? {} : { mode }),
          ...(typeof effective["cycles"] === "number" ? { cycles: effective["cycles"] } : {}),
          ...(effective["loop"] === true ? { loop: true } : {}),
          includeFrames: effective["includeFrames"] === true,
        }), definitions);
        return visualOk(result, { diagnostics: [...loadDiagnostics, ...result.diagnostics] });
      }
      case "pseudo-3d": {
        const value = record(input);
        const normalized = value["name"] !== undefined && value["spriteName"] === undefined
          ? { ...value, spriteName: value["name"] }
          : value;
        const result = await pseudo3d(normalized);
        return visualOk(pseudo3dWire(result), {
          warnings: Array.isArray(result.warnings) ? result.warnings.filter((item): item is string => typeof item === "string") : [],
          diagnostics: result.diagnostics,
        });
      }
      case "plan":
        return visualError("RWMOD_VISUAL_CORE_REQUIRED", "ChangePlan 审核需要通过主工具包的核心预检");
      case "serve":
        return visualOk({ status: "available", protocolVersion: VISUAL_PROTOCOL_VERSION, note: "请使用 dist/server.js 启动长生命周期服务" });
      case "encode-png": {
        const png = encodePngRgba(await imageInputAsync(input));
        return visualOk({ data: Buffer.from(png).toString("base64"), mime: "image/png", bytes: png.length });
      }
      case "decode-file": {
        const value = record(input);
        const path = typeof value["project"] === "string" ? await safeProjectFile(value) : value["path"];
        if (typeof path !== "string") throw new Error("decode-file.path 必须是字符串");
        const decoded = await decodeRasterFile(path);
        return visualOk({ format: decoded.format, image: rgbaToWire(decoded.image) });
      }
      default:
        return visualError("RWMOD_VISUAL_OPERATION_UNSUPPORTED", `不支持视觉操作：${operation}`, { operation });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const separator = message.indexOf("：");
    const code = separator > 0 && /^RWMOD_[A-Z0-9_]+$/u.test(message.slice(0, separator)) ? message.slice(0, separator) : "RWMOD_VISUAL_OPERATION_FAILED";
    return visualError(code, message);
  }
}

function requestFrom(value: unknown): VisualRequest {
  const request = record(value);
  if (typeof request["protocolVersion"] !== "string" || typeof request["requestId"] !== "string" || (request["type"] !== "handshake" && request["type"] !== "request")) {
    throw new Error("RWMOD_VISUAL_PROTOCOL_INVALID：请求缺少 protocolVersion/requestId/type");
  }
  return { protocolVersion: request["protocolVersion"], requestId: request["requestId"], type: request["type"], payload: request["payload"] };
}

export async function handleVisualRequest(request: VisualRequest, signal?: AbortSignal): Promise<VisualResponse> {
  if (request.protocolVersion !== VISUAL_PROTOCOL_VERSION) {
    return { protocolVersion: VISUAL_PROTOCOL_VERSION, requestId: request.requestId, type: "response", ok: false, error: { code: "RWMOD_VISUAL_PROTOCOL_MISMATCH", message: `不支持协议：${request.protocolVersion}` } };
  }
  if (request.type === "handshake") {
    return { protocolVersion: VISUAL_PROTOCOL_VERSION, requestId: request.requestId, type: "handshake", ok: true, result: { protocolVersion: VISUAL_PROTOCOL_VERSION, schemaHash: VISUAL_SCHEMA_HASH, buildHash: VISUAL_BUILD_HASH, capabilities: visualCapabilities() } };
  }
  try {
    const { operation, input } = operationPayload(request.payload);
    const envelope = await dispatchVisualOperation(operation, input, signal ? { signal } : undefined);
    return envelope.ok
      ? { protocolVersion: VISUAL_PROTOCOL_VERSION, requestId: request.requestId, type: "response", ok: true, result: envelope }
      : { protocolVersion: VISUAL_PROTOCOL_VERSION, requestId: request.requestId, type: "response", ok: false, result: envelope, error: envelope.diagnostics[0] === undefined ? { code: "RWMOD_VISUAL_OPERATION_FAILED", message: "视觉操作失败" } : { code: envelope.diagnostics[0].code, message: envelope.diagnostics[0].message, ...(envelope.diagnostics[0].details === undefined ? {} : { details: envelope.diagnostics[0].details }) } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { protocolVersion: VISUAL_PROTOCOL_VERSION, requestId: request.requestId, type: "response", ok: false, error: { code: "RWMOD_VISUAL_PROTOCOL_INVALID", message } };
  }
}

/** 大结果写入受控临时文件，避免单行 JSONL 传输截断。 */
export async function serializeVisualResponse(response: VisualResponse, inlineLimit = MAX_INLINE_RESPONSE_BYTES): Promise<string> {
  const inline = JSON.stringify(response);
  if (Buffer.byteLength(inline) <= inlineLimit || response.result === undefined) return inline;
  const directory = await mkdtemp(join(tmpdir(), "rwmod-visual-result-"));
  const path = join(directory, `${randomUUID()}.json`);
  try {
    const content = Buffer.from(JSON.stringify(response.result), "utf8");
    await writeFile(path, content, { flag: "wx" });
    const { result: _result, ...rest } = response;
    return JSON.stringify({ ...rest, resultArtifact: { path, bytes: content.length, sha256: createHash("sha256").update(content).digest("hex") } });
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

/** 在任意 Node 流上运行 JSONL worker，便于测试与主 CLI 复用。 */
export function runVisualWorker(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): void {
  const lines = createInterface({ input, crlfDelay: Infinity });
  let chain = Promise.resolve();
  let controller = new AbortController();
  lines.on("line", (line) => {
    if (line === '{"type":"cancel"}') { controller.abort(); controller = new AbortController(); return; }
    if (line.trim().length === 0) return;
    const signal = controller.signal;
    chain = chain.then(async () => {
      let response: VisualResponse;
      try {
        response = await handleVisualRequest(requestFrom(JSON.parse(line) as unknown), signal);
      } catch (error) {
        response = { protocolVersion: VISUAL_PROTOCOL_VERSION, requestId: "unknown", type: "response", ok: false, error: { code: "RWMOD_VISUAL_PROTOCOL_INVALID", message: error instanceof Error ? error.message : String(error) } };
      }
      try {
        output.write(`${await serializeVisualResponse(response)}\n`);
      } catch (error) {
        output.write(`${JSON.stringify({ protocolVersion: VISUAL_PROTOCOL_VERSION, requestId: response.requestId, type: "response", ok: false, error: { code: "RWMOD_VISUAL_RESULT_ARTIFACT_FAILED", message: error instanceof Error ? error.message : String(error) } })}\n`);
      }
    });
  });
}

if (process.argv[1]?.endsWith("/worker.js") === true || process.argv[1]?.endsWith("\\worker.js") === true) runVisualWorker();
