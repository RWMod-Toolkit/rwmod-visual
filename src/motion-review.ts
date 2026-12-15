import { decodeRasterFile } from "./codec.js";
import { animationSourceTime, animationTiming } from "./animation.js";
import { sampleEffectTimeline, withEffectSceneMetadata, type EffectDefinition, type EffectImageMetrics } from "./effects.js";
import { compositeRgba, createRgbaImage, cropRgba, rectFromBounds, resizeRgbaNearest } from "./pixels.js";
import { diagnostic } from "./result.js";
import type { MotionOptions } from "./leg-motion.js";
import { VISUAL_LIMITS } from "./limits.js";
import { loadUnitDocument, loadUnitEffectDefinitions, renderUnitVisual, type EffectiveVisualConfig } from "./unit.js";
import type { AnimationDocument, EffectParticle, EffectSimulationResult, RgbaImage, VisualDiagnostic } from "./types.js";

export type MotionReviewQuality = "low" | "medium" | "high" | "extreme" | "max";

const QUALITY_PROFILES = {
  low: { frames: 6, cellSize: 160 },
  medium: { frames: 12, cellSize: 192 },
  high: { frames: 24, cellSize: 224 },
  extreme: { frames: 48, cellSize: 256 },
  max: { frames: 96, cellSize: 320 },
} as const;

export function motionReviewProfile(value: unknown): Readonly<{ quality: MotionReviewQuality; frames: number; cellSize: number }> {
  const quality = typeof value === "string" && Object.hasOwn(QUALITY_PROFILES, value) ? value as MotionReviewQuality : value === undefined ? "medium" : null;
  if (quality === null) throw new Error("RWMOD_VISUAL_MOTION_REVIEW_QUALITY_INVALID：quality 必须是 low/medium/high/extreme/max");
  return { quality, ...QUALITY_PROFILES[quality] };
}

export function motionReviewFrameTimes(duration: number, count: number): readonly number[] {
  const end = Number.isFinite(duration) ? Math.max(0, duration) : 0;
  const frameCount = Math.max(2, Math.trunc(count));
  return Array.from({ length: frameCount }, (_, index) => index === frameCount - 1 ? end : Number((end * index / (frameCount - 1)).toFixed(6)));
}

function solidImage(width: number, height: number, color: readonly [number, number, number, number]): RgbaImage {
  const image = createRgbaImage(width, height);
  for (let index = 0; index < image.data.length; index += 4) { image.data[index] = color[0]; image.data[index + 1] = color[1]; image.data[index + 2] = color[2]; image.data[index + 3] = color[3]; }
  return image;
}

function fitFrame(frame: RgbaImage, cellSize: number): RgbaImage {
  const scale = Math.min((cellSize - 16) / frame.width, (cellSize - 16) / frame.height);
  const width = Math.max(1, Math.round(frame.width * scale)); const height = Math.max(1, Math.round(frame.height * scale));
  // 按像素中心采样，避免暂停帧与动画共用镜头出现半像素偏移。
  return width === frame.width && height === frame.height ? frame : resizeRgbaNearest(frame, width, height, true);
}

/** 位移、缩放和步态共用原点与镜头。大图按需重绘，避免积压每一帧的原始画布。 */
async function alignedFrames(times: readonly number[], cellSize: number, render: (time: number) => Promise<RgbaImage>) {
  const retained: (RgbaImage | undefined)[] = [];
  let halfWidth = 1, halfHeight = 1;
  for (const time of times) {
    const image = await render(time);
    const bounds = rectFromBounds(image, 0, 0);
    if (bounds) {
      const cx = Math.floor(image.width / 2), cy = Math.floor(image.height / 2);
      halfWidth = Math.max(halfWidth, cx - bounds.x, bounds.x + bounds.width - cx);
      halfHeight = Math.max(halfHeight, cy - bounds.y, bounds.y + bounds.height - cy);
    }
    retained.push(image.width * image.height <= 4 * cellSize ** 2 ? image : undefined);
  }
  const camera = createRgbaImage(halfWidth * 2, halfHeight * 2);
  const frames: RgbaImage[] = [];
  for (const [index, time] of times.entries()) {
    const frame = retained[index] ?? await render(time);
    const x = halfWidth - Math.floor(frame.width / 2), y = halfHeight - Math.floor(frame.height / 2);
    frames.push(fitFrame(compositeRgba(camera, frame, x, y), cellSize));
  }
  return frames;
}

function contactSheet(frames: readonly RgbaImage[], cellSize: number): Readonly<{ image: RgbaImage; columns: number; rows: number }> {
  const columns = Math.ceil(Math.sqrt(frames.length));
  const rows = Math.ceil(frames.length / columns);
  const gap = 2;
  const margin = 2;
  const image = solidImage(margin * 2 + columns * cellSize + (columns - 1) * gap, margin * 2 + rows * cellSize + (rows - 1) * gap, [41, 52, 61, 255]);
  for (const [index, frame] of frames.entries()) {
    const cell = solidImage(cellSize, cellSize, [13, 17, 21, 255]);
    const fitted = frame.width > cellSize - 16 || frame.height > cellSize - 16 ? fitFrame(frame, cellSize) : frame;
    const composed = compositeRgba(cell, fitted, Math.floor((cellSize - fitted.width) / 2), Math.floor((cellSize - fitted.height) / 2));
    const x = margin + (index % columns) * (cellSize + gap);
    const y = margin + Math.floor(index / columns) * (cellSize + gap);
    for (let row = 0; row < cellSize; row += 1) image.data.set(composed.data.subarray(row * cellSize * 4, (row + 1) * cellSize * 4), ((y + row) * image.width + x) * 4);
  }
  return { image, columns, rows };
}

function effectDefinition(definitions: readonly EffectDefinition[], particle: EffectParticle): EffectDefinition | undefined {
  const builtin = /^BUILTIN:/iu.test(particle.effect);
  const name = particle.effect.replace(/^BUILTIN:/iu, "").toLocaleLowerCase("en");
  return definitions.find((item) => item.name.toLocaleLowerCase("en") === name && (builtin ? item.source === "builtin" : item.source !== "builtin"))
    ?? definitions.find((item) => item.name.toLocaleLowerCase("en") === name);
}

function spriteFrame(image: RgbaImage, definition: EffectDefinition | undefined, frame: number | undefined): RgbaImage {
  const total = Math.max(1, Math.trunc(definition?.totalFrames ?? (typeof definition?.animateFrameEnd === "number" ? definition.animateFrameEnd + 1 : 1)));
  const width = Math.max(1, Math.min(image.width, Math.trunc(definition?.frameWidth ?? image.width / total)));
  const height = Math.max(1, Math.min(image.height, Math.trunc(definition?.frameHeight ?? image.height)));
  const columns = Math.max(1, Math.floor(image.width / width));
  const rows = Math.max(1, Math.floor(image.height / height));
  const index = Math.max(0, Math.min(Math.trunc(frame ?? 0), Math.min(total, columns * rows) - 1));
  return cropRgba(image, { x: index % columns * width, y: Math.floor(index / columns) * height, width, height });
}

function colorValue(value: string | number | undefined): Readonly<{ rgb: readonly [number, number, number]; alpha: number }> {
  if (typeof value === "string" && /^#[0-9a-f]{8}$/iu.test(value)) return { rgb: [Number.parseInt(value.slice(3, 5), 16), Number.parseInt(value.slice(5, 7), 16), Number.parseInt(value.slice(7, 9), 16)], alpha: Number.parseInt(value.slice(1, 3), 16) / 255 };
  if (typeof value === "string" && /^#[0-9a-f]{6}$/iu.test(value)) return { rgb: [Number.parseInt(value.slice(1, 3), 16), Number.parseInt(value.slice(3, 5), 16), Number.parseInt(value.slice(5, 7), 16)], alpha: 1 };
  if (typeof value === "number" && Number.isInteger(value)) return { rgb: [(value >>> 16) & 255, (value >>> 8) & 255, value & 255], alpha: value > 0xffffff ? ((value >>> 24) & 255) / 255 : 1 };
  return { rgb: [255, 255, 255], alpha: 1 };
}

function tintImage(image: RgbaImage, particle: EffectParticle, shadow = false): RgbaImage {
  const result = createRgbaImage(image.width, image.height, image.data);
  const color = shadow ? { rgb: [0, 0, 0] as const, alpha: 0.35 } : colorValue(particle.color);
  const teamRatio = shadow ? 0 : Math.max(0, Math.min(1, particle.teamColorRatio ?? 0));
  const alpha = Math.max(0, Math.min(1, particle.alpha * color.alpha));
  const team = [63, 169, 245] as const;
  for (let index = 0; index < result.data.length; index += 4) {
    for (let channel = 0; channel < 3; channel += 1) {
      const tinted = (result.data[index + channel] ?? 0) * (color.rgb[channel] ?? 255) / 255;
      result.data[index + channel] = Math.round(tinted * (1 - teamRatio) + (team[channel] ?? 0) * teamRatio);
    }
    result.data[index + 3] = Math.round((result.data[index + 3] ?? 0) * alpha);
  }
  return result;
}

function rotateNearest(image: RgbaImage, degrees: number): RgbaImage {
  const radians = ((degrees % 360) + 360) % 360 * Math.PI / 180;
  if (radians === 0) return image;
  const cos = Math.cos(radians); const sin = Math.sin(radians);
  const width = Math.max(1, Math.ceil(Math.abs(image.width * cos) + Math.abs(image.height * sin)));
  const height = Math.max(1, Math.ceil(Math.abs(image.width * sin) + Math.abs(image.height * cos)));
  const result = createRgbaImage(width, height);
  const sourceX = (image.width - 1) / 2; const sourceY = (image.height - 1) / 2; const targetX = (width - 1) / 2; const targetY = (height - 1) / 2;
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const dx = x - targetX; const dy = y - targetY; const sx = Math.round(dx * cos + dy * sin + sourceX); const sy = Math.round(-dx * sin + dy * cos + sourceY);
    if (sx < 0 || sy < 0 || sx >= image.width || sy >= image.height) continue;
    result.data.set(image.data.subarray((sy * image.width + sx) * 4, (sy * image.width + sx + 1) * 4), (y * width + x) * 4);
  }
  return result;
}

function effectReviewFrames(timeline: EffectSimulationResult, definitions: readonly EffectDefinition[], budget: number) {
  const frames = timeline.frames ?? [];
  const intervals = new Map<number, { start: number; end: number }>();
  for (const [index, frame] of frames.entries()) for (const particle of frame.particles) {
    if (particle.visible === false || particle.alpha <= 0) continue;
    const interval = intervals.get(particle.index);
    if (interval === undefined) intervals.set(particle.index, { start: index, end: index });
    else interval.end = index;
  }
  const selected = new Set(frames.length === 0 ? [] : [0, frames.length - 1]);
  let uncovered = [...intervals.values()].filter((interval) => ![...selected].some((index) => index >= interval.start && index <= interval.end)).sort((left, right) => left.end - right.end);
  // 先覆盖最早结束的可见区间；交集中心保留短促效果，同时减少同屏实例的重复帧。
  while (uncovered.length > 0 && selected.size < budget) {
    const end = uncovered[0]!.end;
    const start = uncovered.reduce((latest, interval) => interval.start <= end ? Math.max(latest, interval.start) : latest, 0);
    const index = Math.floor((start + end) / 2);
    selected.add(index);
    uncovered = uncovered.filter((interval) => index < interval.start || index > interval.end);
  }
  while (selected.size < Math.min(budget, frames.length)) {
    const sorted = [...selected].sort((left, right) => left - right);
    let start = 0; let gap = 0;
    for (let index = 1; index < sorted.length; index += 1) {
      const distance = sorted[index]! - sorted[index - 1]!;
      if (distance > gap) { start = sorted[index - 1]!; gap = distance; }
    }
    if (gap < 2) break;
    selected.add(start + Math.floor(gap / 2));
  }
  const chosen = [...selected].sort((left, right) => left - right).map((index) => frames[index]!);
  const covered = new Set(chosen.flatMap((frame) => frame.particles.filter((particle) => particle.visible !== false && particle.alpha > 0).map((particle) => particle.index)));
  const omitted = timeline.particles.filter((particle) => !covered.has(particle.index) && (particle.visible !== false || ((particle.life ?? 0) > 0 && effectDefinition(definitions, particle)?.alpha !== 0)));
  const sampling = { strategy: "visible-lifecycle", budget, representedInstances: covered.size, omittedInstances: omitted.length, omittedInstanceIds: omitted.slice(0, 12).map((particle) => particle.index) };
  const diagnostics = omitted.length === 0 ? [] : [diagnostic("warning", "RWMOD_VISUAL_MOTION_REVIEW_COVERAGE_LIMIT", `故事板未显示 ${omitted.length} 个实例；当前帧预算或上游时间轴采样不足，不代表完整视觉覆盖`, sampling)];
  return { frameTimes: chosen.map((frame) => frame.time), selected: chosen.map((frame) => frame.particles), sampling, diagnostics };
}

function uniqueDiagnostics(items: readonly VisualDiagnostic[]): VisualDiagnostic[] {
  return [...new Map(items.map((item) => [JSON.stringify(item), item])).values()];
}

function effectScene(bounds: NonNullable<EffectSimulationResult["bounds"]>, cellSize: number): Readonly<{ scale: number; originX: number; originY: number }> {
  const { minX, maxX, minY, maxY } = bounds;
  const scale = Math.max(0.01, Math.min(8, (cellSize - 16) / Math.max(1, maxX - minX), (cellSize - 16) / Math.max(1, maxY - minY)));
  return { scale, originX: (cellSize - (minX + maxX) * scale) / 2, originY: (cellSize + (minY + maxY) * scale) / 2 };
}

function effectFrameImage(particles: readonly EffectParticle[], definitions: readonly EffectDefinition[], images: ReadonlyMap<string, RgbaImage>, scene: Readonly<{ scale: number; originX: number; originY: number }>, cellSize: number): RgbaImage {
  const result = solidImage(cellSize, cellSize, [13, 17, 21, 255]);
  for (const particle of [...particles].sort((left, right) => (left.drawLayer ?? 2) - (right.drawLayer ?? 2) || left.index - right.index)) {
    if (particle.visible === false || particle.alpha <= 0) continue;
    const definition = effectDefinition(definitions, particle);
    const draw = (reference: string | undefined, shadow: boolean): boolean => {
      const source = reference === undefined ? undefined : images.get(reference); if (source === undefined) return false;
      const frame = tintImage(spriteFrame(source, definition, particle.frame), particle, shadow);
      const scaleX = Math.max(0.001, particle.scaleX ?? particle.scale ?? 1); const scaleY = Math.max(0.001, particle.scaleY ?? particle.scale ?? 1);
      const resized = resizeRgbaNearest(frame, Math.max(1, Math.round(frame.width * scaleX * scene.scale)), Math.max(1, Math.round(frame.height * scaleY * scene.scale)));
      const rotated = rotateNearest(resized, particle.rotation);
      const anchorY = shadow ? particle.y : particle.y + (particle.height ?? 0); const anchor = shadow ? 0.5 : Math.max(0, Math.min(1, particle.imageAnchorY ?? 0.5));
      const x = Math.round(scene.originX + (particle.x + (shadow ? 2 : 0)) * scene.scale - rotated.width / 2);
      const y = Math.round(scene.originY - (anchorY - (shadow ? 2 : 0)) * scene.scale - rotated.height * anchor);
      result.data.set(compositeRgba(result, rotated, x, y, !shadow && particle.blendMode?.toLocaleLowerCase("en") === "additive" ? "add" : "source-over").data);
      return true;
    };
    if (particle.shadow) draw(particle.imageShadow, true);
    if (!draw(particle.image, false)) {
      const marker = tintImage(solidImage(5, 5, [232, 184, 106, 255]), particle);
      result.data.set(compositeRgba(result, marker, Math.round(scene.originX + particle.x * scene.scale - 2), Math.round(scene.originY - (particle.y + (particle.height ?? 0)) * scene.scale - 2)).data);
    }
  }
  return result;
}

export interface MotionReviewOptions {
  readonly project: string;
  readonly path: string;
  readonly kind: "animation" | "walk" | "effect";
  readonly motion?: MotionOptions;
  readonly duration?: number;
  readonly quality?: MotionReviewQuality;
  readonly animation?: string;
  readonly document?: AnimationDocument;
  readonly root?: string;
  readonly effectSource?: string;
  readonly seed?: number | string;
  readonly scenario?: string;
  readonly hiddenDecals?: true | readonly string[];
  readonly logicBooleanOverrides?: Readonly<Record<string, boolean>>;
  readonly officialAssetsRoot?: string;
  readonly effectiveConfig?: EffectiveVisualConfig;
}

export async function renderMotionReview(options: MotionReviewOptions): Promise<Readonly<Record<string, unknown>> & { readonly image: RgbaImage; readonly diagnostics: readonly VisualDiagnostic[] }> {
  const profile = motionReviewProfile(options.quality);
  const hasMotionInput = options.motion !== undefined || options.duration !== undefined;
  if (options.kind === "effect" && hasMotionInput) throw new Error("RWMOD_VISUAL_MOTION_REVIEW_KIND_INVALID：motion 和 duration 仅用于移动预览");
  if (options.kind !== "effect") {
    const loaded = await loadUnitDocument(options.project, options.path, options.effectiveConfig);
    const document = options.document ?? loaded.document;
    const animation = options.animation ?? document.animations[0]?.name;
    const cache = new Map<string, RgbaImage>();
    const renderOptions = { loaded, document, imageCache: cache,
      ...(options.hiddenDecals === undefined ? {} : { hiddenDecals: options.hiddenDecals }),
      ...(options.logicBooleanOverrides === undefined ? {} : { logicBooleanOverrides: options.logicBooleanOverrides }),
      ...(options.officialAssetsRoot === undefined ? {} : { officialAssetsRoot: options.officialAssetsRoot }) };
    const collectedDiagnostics: VisualDiagnostic[] = [];
    if (options.kind === "walk" || (animation === undefined && document.objects?.some((item) => item["kind"] === "leg"))) {
      if (options.animation !== undefined) throw new Error("RWMOD_VISUAL_MOTION_REVIEW_KIND_INVALID：walk 不接受指定动画，请使用 kind=animation");
      const duration = options.duration ?? 2;
      if (!Number.isFinite(duration) || duration < 0 || duration > VISUAL_LIMITS.maxDurationSeconds) {
        throw new Error(`RWMOD_VISUAL_MOTION_DURATION_INVALID：duration 必须为 0 至 ${VISUAL_LIMITS.maxDurationSeconds} 秒`);
      }
      const frameTimes = duration === 0 ? [0] : motionReviewFrameTimes(duration, profile.frames);
      const movementSamples = new Map<number, { time: number; x: number; y: number; height: number; rotation: number; speed: number; wetFeet: number }>();
      const renderFrame = async (walkTime: number) => {
        const rendered = await renderUnitVisual(options.project, options.path, { ...renderOptions, walkTime, ...(options.motion === undefined ? {} : { motion: options.motion }) });
        if (!rendered.image) throw new Error("RWMOD_VISUAL_WALK_UNAVAILABLE：未生成移动图像");
        if (rendered.movement) {
          const { x, y, height, rotation, speed, feet } = rendered.movement;
          movementSamples.set(walkTime, { time: walkTime, x, y, height, rotation, speed, wetFeet: feet.filter(foot => foot.inWater).length });
        }
        collectedDiagnostics.push(...rendered.diagnostics);
        return rendered.image;
      };
      const frames = await alignedFrames(frameTimes, profile.cellSize, renderFrame);
      const diagnostics = uniqueDiagnostics(collectedDiagnostics);
      const sheet = contactSheet(frames, profile.cellSize);
      return { kind: "walk", motionSource: "movementPreview", movementSamples: [...movementSamples.values()], ...(options.motion === undefined ? {} : { motion: options.motion }),
        quality: profile.quality, frameTimes, frameTimeDomain: "walkTime", duration, frames: frames.length, cellSize: profile.cellSize, ...sheet, diagnostics,
        summary: { description: "按原版规则模拟单位移动，非引擎录制", diagnosticCodes: [...new Set(diagnostics.map((item) => item.code))] } };
    }
    if (hasMotionInput) throw new Error("RWMOD_VISUAL_MOTION_REVIEW_KIND_INVALID：请指定 kind=walk 预览单位移动");
    if (animation === undefined) throw new Error("RWMOD_VISUAL_ANIMATION_UNKNOWN：单位没有可读取动画");
    const selectedAnimation = document.animations.find((item) => item.name === animation);
    if (selectedAnimation === undefined) throw new Error(`RWMOD_VISUAL_ANIMATION_UNKNOWN：找不到动画 ${animation}`);
    const timing = animationTiming(selectedAnimation); const frameTimes = timing.duration === 0 ? [0] : [...motionReviewFrameTimes(timing.duration, profile.frames)];
    if (timing.pingPong && timing.duration > 0) { frameTimes[Math.floor((frameTimes.length - 1) / 2)] = timing.duration / 2; frameTimes.sort((left, right) => left - right); }
    const sourceFrameTimes = frameTimes.map(time => animationSourceTime(selectedAnimation, time));
    const dynamic = selectedAnimation["scale_start"] !== selectedAnimation["scale_end"] || selectedAnimation.tracks.some(track => track.keyframes.some(frame =>
      Object.entries(frame.values).some(([key, value]) => key !== "frame" && value !== track.keyframes[0]?.values[key])));
    const renderFrame = async (time: number) => {
      const rendered = await renderUnitVisual(options.project, options.path, { ...renderOptions, animation, time, centerOnUnit: dynamic });
      collectedDiagnostics.push(...rendered.diagnostics);
      if (!rendered.image) throw new Error("RWMOD_VISUAL_ANIMATION_UNKNOWN：未生成动画图像");
      return rendered.image;
    };
    const frames = dynamic ? await alignedFrames(frameTimes, profile.cellSize, renderFrame) : [];
    if (!dynamic) for (const time of frameTimes) frames.push(fitFrame(await renderFrame(time), profile.cellSize));
    if (timing.paused) collectedDiagnostics.push(diagnostic("info", "RWMOD_VISUAL_MOTION_REVIEW_PAUSED", "playbackRate=0，故事板只显示暂停在源码时间 0 的姿态"));
    const diagnostics = uniqueDiagnostics(collectedDiagnostics);
    const sheet = contactSheet(frames, profile.cellSize);
    return { kind: options.kind, quality: profile.quality, frameTimes, frameTimeDomain: "playTime", sourceFrameTimes, ...timing, frames: frames.length, columns: sheet.columns, rows: sheet.rows, cellSize: profile.cellSize, image: sheet.image, diagnostics, summary: { animation, ...timing, objectCount: document.objects?.length ?? 0, diagnosticCodes: [...new Set(diagnostics.map((item) => item.code))] } };
  }
  const loaded = await loadUnitEffectDefinitions(options.project, options.path, options.officialAssetsRoot, options.effectSource, options.effectiveConfig); const root = options.root ?? loaded.effects[0]?.name;
  if (root === undefined) throw new Error("RWMOD_VISUAL_EFFECT_UNKNOWN：单位没有可读取 Effect");
  const timeline = sampleEffectTimeline({ effects: loaded.effects, root }, { duration: "auto", includeFrames: true, ...(options.seed === undefined ? {} : { seed: options.seed }), ...(options.scenario === undefined ? {} : { scenario: options.scenario as never }), ...(options.logicBooleanOverrides === undefined ? {} : { logicBooleanOverrides: options.logicBooleanOverrides }) });
  const review = effectReviewFrames(timeline, loaded.effects, profile.frames); const { frameTimes, selected, sampling } = review; const images = new Map<string, RgbaImage>();
  const neededReferences = new Set(timeline.particles.flatMap((particle) => [particle.image, particle.imageShadow].filter((reference): reference is string => reference !== undefined)));
  for (const [reference, path] of Object.entries(loaded.imagePaths)) if (neededReferences.has(reference)) images.set(reference, (await decodeRasterFile(path)).image);
  const imageMetrics = Object.fromEntries(loaded.effects.map((definition): readonly [string, EffectImageMetrics] => [definition.source === "builtin" ? `BUILTIN:${definition.name}` : definition.name, { ...(definition.image === undefined || images.get(definition.image) === undefined ? {} : { image: images.get(definition.image)! }), ...(definition.imageShadow === undefined || images.get(definition.imageShadow) === undefined ? {} : { shadow: images.get(definition.imageShadow)! }), frameWidth: definition.frameWidth ?? null, frameHeight: definition.frameHeight ?? null, totalFrames: definition.totalFrames ?? null }]));
  const metadata = withEffectSceneMetadata(timeline, loaded.effects, imageMetrics);
  const scene = effectScene(metadata.bounds!, profile.cellSize); const frames = selected.map((particles) => effectFrameImage(particles, loaded.effects, images, scene, profile.cellSize)); const sheet = contactSheet(frames, profile.cellSize); const diagnostics = uniqueDiagnostics([...loaded.diagnostics, ...metadata.diagnostics, ...review.diagnostics]);
  const eventKinds = Object.fromEntries(["spawn", "chain", "despawn", "diagnostic"].map((kind) => [kind, (timeline.events ?? []).filter((event) => event.kind === kind).length]));
  return { kind: options.kind, quality: profile.quality, frameTimes, frameTimeDomain: "playTime", duration: timeline.duration, sampling, bounds: metadata.bounds, camera: metadata.camera, unknownAssumptions: metadata.unknownAssumptions, frames: frames.length, columns: sheet.columns, rows: sheet.rows, cellSize: profile.cellSize, image: sheet.image, diagnostics, summary: { effect: root, seed: timeline.seed, particleCount: timeline.particles.length, eventCount: timeline.events?.length ?? 0, eventKinds, diagnosticCodes: [...new Set(diagnostics.map((item) => item.code))] } };
}
