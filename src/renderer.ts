import { flipRgba, compositeRgba, createRgbaImage, rotateRgba, resizeRgbaNearest } from "./pixels.js";
import { evaluateStaticLogicBoolean, interpolateAnimation, interpolateAnimationAtSource } from "./animation.js";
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

function numberValue(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function hiddenDecal(object: VisualObject, hidden: RenderVisualOptions["hiddenDecals"]): boolean {
  return object.kind === "decal" && (hidden === true || (object.id !== undefined && !!hidden?.includes(object.id)));
}

export function hiddenDecalDiagnostics(objects: readonly VisualObject[], hidden: RenderVisualOptions["hiddenDecals"]) {
  if (!hidden || hidden === true) return [];
  const available = objects.flatMap(item => item.kind === "decal" && item.id ? [item.id] : []);
  const missing = hidden.filter(id => !available.includes(id));
  return missing.length ? [diagnostic("warning", "RWMOD_VISUAL_DECAL_NOT_FOUND", "未找到要隐藏的贴花：" + missing.join("、"), { missing, available })] : [];
}

// 仅处理宏展开后的常量四则运算，运行时表达式交给预览诊断。
export function decalNumber(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw !== "string" || raw.length > 256) return undefined;
  const text = raw.trim();
  const token = /\s*(\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+|[-+*/()])/uy;
  let at = 0;
  function expression(min: number): number {
    function next() {
      token.lastIndex = at;
      return token.exec(text)?.[1];
    }
    function take() { const value = next(); at = token.lastIndex; return value; }
    const first = take();
    let value = Number(first);
    if (first === "(") {
      value = expression(0);
      if (take() !== ")") return NaN;
    } else if (first === "-" || first === "+") value = (first === "-" ? -1 : 1) * expression(3);
    while (Number.isFinite(value)) {
      const op = next();
      const power = op === "+" || op === "-" ? 1 : op === "*" || op === "/" ? 2 : -1;
      if (power < min) break;
      take();
      const rhs = expression(power + 1);
      value = op === "+" ? value + rhs : op === "-" ? value - rhs : op === "*" ? value * rhs : value / rhs;
    }
    return value;
  }
  const result = expression(0);
  return at === text.length && Number.isFinite(result) ? result : undefined;
}

export function decalScale(values: Readonly<Record<string, unknown>>, unknown: string[]) {
  function factor(key: string) {
    const raw = values[key];
    if (raw === undefined) return 1;
    const n = decalNumber(raw);
    if (n === undefined) unknown.push(String(raw));
    return n ?? 1;
  }
  const both = factor("imageScale");
  return { x: both * factor("imageScaleX"), y: both * factor("imageScaleY") };
}

function layerFromObject(object: VisualObject, overrides: Readonly<Record<string, AnimationValue>> | undefined, logicBooleanOverrides: Readonly<Record<string, boolean>> | undefined): VisualRenderLayer {
  const rawVisible = overrides?.["visible"] ?? object.visible ?? (object.kind === "decal" ? object["isVisible"] : undefined) ?? true;
  const visibleResult = typeof rawVisible === "boolean"
    ? { known: true, value: rawVisible, raw: String(rawVisible) }
    : evaluateStaticLogicBoolean(rawVisible, typeof rawVisible === "string" ? logicBooleanOverrides?.[rawVisible] : undefined);
  const unknownLogicBooleans = visibleResult.known ? [] : [visibleResult.raw];
  const x = numberValue(overrides?.["x"] ?? object.x, 0);
  const y = numberValue(overrides?.["y"] ?? object.y, 0);
  const rotation = numberValue(overrides?.["dir"] ?? overrides?.["rotation"] ?? object.rotation, 0);
  const scale = numberValue(overrides?.["scale"] ?? object.scale, 1);
  const factor = object.kind === "decal" ? decalScale({ ...object, ...overrides }, unknownLogicBooleans) : { x: 1, y: 1 };
  const scaleX = factor.x * numberValue(overrides?.["scaleX"] ?? object.scaleX, scale);
  const scaleY = factor.y * numberValue(overrides?.["scaleY"] ?? object.scaleY, scale);
  const alpha = Math.max(0, Math.min(1, numberValue(overrides?.["alpha"] ?? object.alpha, 1)));
  const image = stringValue(overrides?.["image"] ?? object.image ?? object.imagePath);
  return {
    kind: object.kind,
    ...(object.id === undefined ? {} : { id: object.id }),
    ...(image === undefined ? {} : { image }),
    x,
    y,
    rotation,
    scaleX,
    scaleY,
    alpha,
    visible: (visibleResult.value ?? true) && scaleX !== 0 && scaleY !== 0,
    unknownLogicBooleans,
  };
}

export interface RenderVisualOptions {
  readonly animation?: string;
  readonly time?: number;
  readonly sourceTime?: number;
  readonly images?: Readonly<Record<string, RgbaImage>>;
  readonly width?: number;
  readonly height?: number;
  readonly hiddenDecals?: true | readonly string[];
  readonly logicBooleanOverrides?: Readonly<Record<string, boolean>>;
}

/**
 * 生成静态可解释的二维层列表；无法静态求值的 LogicBoolean 只进入诊断，
 * 不会被猜测为配置写回值。提供 images 时额外合成一张 RGBA 预览。
 */
export function renderVisualDocument(document: AnimationDocument, options: RenderVisualOptions = {}): VisualRenderResult {
  const animationName = options.animation ?? document.animations[0]?.name;
  const time = options.time ?? 0;
  let poses: readonly InterpolatedPose[] = [];
  if (animationName !== undefined) poses = options.sourceTime === undefined ? interpolateAnimation(document, animationName, time) : interpolateAnimationAtSource(document, animationName, options.sourceTime);
  const poseMap = new Map<string, Readonly<Record<string, AnimationValue>>>();
  for (const pose of poses) poseMap.set(`${pose.target}:${pose.id ?? ""}`, pose.values);
  const objects = (document.objects ?? []).filter((value): value is VisualObject => typeof value === "object" && value !== null && typeof (value as Record<string, unknown>)["kind"] === "string");
  const diagnostics = hiddenDecalDiagnostics(objects, options.hiddenDecals);
  const layers = objects.filter(object => !hiddenDecal(object, options.hiddenDecals)).map((object) => {
    const values = poseMap.get(`${object.kind}:${object.id ?? ""}`) ?? poseMap.get(`${object.kind}:`);
    const layer = layerFromObject(object, values, options.logicBooleanOverrides);
    const unknown = layer.unknownLogicBooleans.map((raw) => options.logicBooleanOverrides?.[raw] === undefined ? raw : undefined).filter((item): item is string => item !== undefined);
    if (unknown.length > 0) diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_LOGICBOOLEAN_UNKNOWN", `对象 ${object.id ?? object.kind} 的 LogicBoolean 未静态求值`, { expressions: unknown }));
    return unknown.length === 0 ? layer : { ...layer, unknownLogicBooleans: unknown };
  });
  let image: RgbaImage | undefined;
  const width = options.width ?? 256;
  const height = options.height ?? 256;
  if (options.images !== undefined) {
    image = createRgbaImage(width, height);
    for (const layer of layers) {
      if (!layer.visible || layer.image === undefined) continue;
      const source = options.images[layer.image];
      if (source === undefined) {
        diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_IMAGE_UNKNOWN", `找不到对象图像：${layer.image}`));
        continue;
      }
      let rendered = layer.scaleX < 0 || layer.scaleY < 0 ? flipRgba(source, layer.scaleX < 0 ? layer.scaleY < 0 ? "both" : "x" : "y") : source;
      if (layer.scaleX !== 1 || layer.scaleY !== 1) rendered = resizeRgbaNearest(rendered, Math.max(1, Math.round(rendered.width * Math.abs(layer.scaleX))), Math.max(1, Math.round(rendered.height * Math.abs(layer.scaleY))), layer.kind === "decal");
      const degrees = ((Math.round(layer.rotation) % 360) + 360) % 360;
      if (degrees === 90 || degrees === 180 || degrees === 270) rendered = rotateRgba(rendered, degrees as 90 | 180 | 270);
      const x = Math.round(width / 2 + layer.x - rendered.width / 2);
      const y = Math.round(height / 2 - layer.y - rendered.height / 2);
      if (layer.alpha < 1) {
        const adjusted = new Uint8Array(rendered.data);
        for (let index = 3; index < adjusted.length; index += 4) adjusted[index] = Math.round((adjusted[index] ?? 0) * layer.alpha);
        rendered = { ...rendered, data: adjusted };
      }
      image = compositeRgba(image, rendered, x, y, "source-over");
    }
  }
  return { layers, poses, diagnostics, ...(image === undefined ? {} : { image }) };
}
