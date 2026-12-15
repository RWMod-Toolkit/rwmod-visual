import { EFFECT_TICKS_PER_SECOND } from "./effect-time.js";
import type {
  AnimationDocument,
  AnimationKeyframe,
  AnimationTargetKind,
  AnimationTrack,
  AnimationValue,
  InterpolatedPose,
  LogicBooleanResult,
  VisualObject,
  VisualAnimation,
} from "./types.js";

const DISCRETE_KEYS = new Set(["frame", "name", "event", "action", "visible", "loop", "pingpong", "enabled", "active"]);
const MAX_KEYFRAMES = 50_000;
const MAX_ANIMATION_DURATION = 1_800;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${label} 必须是有限数字`);
  return value;
}

function normalizeTime(value: number): number {
  return Math.max(0, Math.round(value * 1000) / 1000);
}

function normalizedKey(value: string): string {
  return value.toLocaleLowerCase("en");
}

export interface AnimationTiming {
  readonly sourceDuration: number;
  readonly playDuration: number;
  /** 兼容通用媒体 envelope；与 playDuration 相同。 */
  readonly duration: number;
  readonly playbackRate: number;
  readonly pingPong: boolean;
  readonly paused: boolean;
}

// 保留旧式参数原文，采样时才派生姿态，避免编辑器写回额外的 body 关键帧。
function legacyBody(animation: VisualAnimation) {
  if (animation.tracks.length || (animation["end"] === undefined && animation["scale_start"] === undefined && animation["scale_end"] === undefined)) return undefined;
  const start = Number(animation["start"] ?? 0), end = Number(animation["end"] ?? -1);
  const from = Number(animation["scale_start"] ?? 1), to = Number(animation["scale_end"] ?? 1);
  const duration = (end < 0 ? 1 : end - start + 1) * Number(animation["speed"] ?? 40) * Number(animation["KeyframeTimeScale"] ?? 1) / EFFECT_TICKS_PER_SECOND;
  if (![start, end, from, to, duration].every(Number.isFinite) || duration < 0 || duration > MAX_ANIMATION_DURATION) throw new Error("旧式动画帧、缩放或时长无效");
  return { start, end, from, to, duration };
}

export function animationTiming(animation: VisualAnimation): AnimationTiming {
  const sourceDuration = legacyBody(animation)?.duration ?? animation.tracks.reduce((latest, track) => track.keyframes.reduce((max, frame) => Math.max(max, frame.time), latest), 0);
  const playbackRate = animation.playbackRate ?? 1;
  if (!Number.isFinite(playbackRate) || playbackRate < 0) throw new Error("playbackRate 必须是非负有限数字");
  const pingPong = animation.pingPong === true;
  const paused = playbackRate === 0;
  const playDuration = paused ? 0 : sourceDuration / playbackRate * (pingPong ? 2 : 1);
  return { sourceDuration, playDuration, duration: playDuration, playbackRate, pingPong, paused };
}

/** 将播放时间映射到关键帧使用的源码时间。 */
export function animationSourceTime(animation: VisualAnimation, playTime: number): number {
  const timing = animationTiming(animation);
  if (timing.paused || timing.sourceDuration <= 0) return 0;
  const requested = Math.max(0, finiteNumber(playTime, "播放时间")) * timing.playbackRate;
  if (timing.pingPong) {
    const period = timing.sourceDuration * 2;
    const phase = requested % period;
    return phase <= timing.sourceDuration ? phase : period - phase;
  }
  return animation.loop === true ? requested % timing.sourceDuration : Math.min(timing.sourceDuration, requested);
}

/** 一个源码关键帧在单次播放周期中的全部播放时间；ping-pong 中间帧会返回两项。 */
export function animationPlayTimes(animation: VisualAnimation, sourceTime: number): readonly number[] {
  const timing = animationTiming(animation);
  if (timing.paused || timing.sourceDuration <= 0) return [0];
  const source = Math.max(0, Math.min(timing.sourceDuration, finiteNumber(sourceTime, "源码时间")));
  const outward = source / timing.playbackRate;
  if (!timing.pingPong) return [outward];
  const returning = timing.playDuration - outward;
  return Math.abs(returning - outward) < 1e-9 ? [outward] : [outward, returning];
}

function animationValue(value: unknown, label: string): AnimationValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw new Error(`${label} 只能是数字、字符串、布尔值或 null`);
}

function keyframeFromUnknown(value: unknown, index: number): AnimationKeyframe {
  if (!isRecord(value)) throw new Error(`关键帧 ${index} 必须是对象`);
  const time = normalizeTime(finiteNumber(value["time"], `关键帧 ${index} time`));
  const rawValues = value["values"];
  if (!isRecord(rawValues)) throw new Error(`关键帧 ${index} values 必须是对象`);
  const values: Record<string, AnimationValue> = {};
  for (const [key, item] of Object.entries(rawValues)) values[key] = animationValue(item, `关键帧 ${index}.${key}`);
  const result: AnimationKeyframe = { time, values };
  if (typeof value["raw"] === "string") return { ...result, raw: value["raw"] };
  return result;
}

function trackFromUnknown(value: unknown, index: number): AnimationTrack {
  if (!isRecord(value) || typeof value["target"] !== "string") throw new Error(`轨道 ${index} 缺少 target`);
  if (!Array.isArray(value["keyframes"])) throw new Error(`轨道 ${index} 缺少 keyframes`);
  const keyframes = value["keyframes"].map((item, keyframeIndex) => keyframeFromUnknown(item, keyframeIndex));
  keyframes.sort((left, right) => left.time - right.time);
  const result: AnimationTrack = { target: value["target"], keyframes };
  if (typeof value["id"] === "string") return { ...result, id: value["id"] };
  return result;
}

function animationFromUnknown(value: unknown, index: number): VisualAnimation {
  if (!isRecord(value) || typeof value["name"] !== "string" || !Array.isArray(value["tracks"])) {
    throw new Error(`动画 ${index} 必须包含 name 与 tracks`);
  }
  const tracks = value["tracks"].map((item, trackIndex) => trackFromUnknown(item, trackIndex));
  const keyframeCount = tracks.reduce((count, track) => count + track.keyframes.length, 0);
  if (keyframeCount > MAX_KEYFRAMES) throw new Error(`动画 ${index} 关键帧超过 ${MAX_KEYFRAMES} 上限`);
  const duration = tracks.reduce((latest, track) => track.keyframes.reduce((max, frame) => Math.max(max, frame.time), latest), 0);
  if (duration > MAX_ANIMATION_DURATION) throw new Error(`动画 ${index} 时长超过 ${MAX_ANIMATION_DURATION}s 上限`);
  const result: VisualAnimation = {
    ...value,
    name: value["name"],
    tracks,
    ...(value["onActions"] === undefined ? {} : { onActions: value["onActions"] as readonly string[] }),
  };
  if (value["onActions"] !== undefined) {
    if (!Array.isArray(value["onActions"]) || !value["onActions"].every((item) => typeof item === "string")) {
      throw new Error(`动画 ${index} onActions 必须是字符串数组`);
    }
  }
  for (const key of ["blendIn", "blendOut", "playbackRate"]) {
    if (value[key] !== undefined) finiteNumber(value[key], `动画 ${index}.${key}`);
  }
  return result;
}

/** 校验并规范单位视觉 JSON；未知顶层字段通过对象展开保留。 */
export function parseAnimationDocument(input: unknown): AnimationDocument {
  const value = typeof input === "string"
    ? (() => {
        try {
          return JSON.parse(input) as unknown;
        } catch (error) {
          throw new Error("RWMOD_VISUAL_INVALID_JSON：动画 JSON 无效", { cause: error });
        }
      })()
    : input;
  if (!isRecord(value)) throw new Error("动画文档必须是对象");
  if (value["schemaVersion"] !== undefined && value["schemaVersion"] !== "1.0.0") {
    throw new Error("RWMOD_VISUAL_SCHEMA_UNSUPPORTED：只支持 schemaVersion=1.0.0");
  }
  if (!Array.isArray(value["animations"])) throw new Error("动画文档缺少 animations 数组");
  const animations = value["animations"].map((item, index) => animationFromUnknown(item, index));
  const result: AnimationDocument = {
    ...value,
    schemaVersion: "1.0.0",
    animations,
    ...(value["coordinateSystem"] === undefined
      ? { coordinateSystem: { xAxis: "right", yAxis: "up", origin: "object-anchor", angle: "counterclockwise" } as const }
      : {}),
  };
  if (value["graphics"] !== undefined && !isRecord(value["graphics"])) throw new Error("graphics 必须是对象");
  if (value["objects"] !== undefined && (!Array.isArray(value["objects"]) || !value["objects"].every(isRecord))) {
    throw new Error("objects 必须是对象数组");
  }
  for (const key of ["arm", "body", "turret", "leg", "effect", "decal", "imageStack"] as const) {
    const item = value[key];
    if (item !== undefined && !isRecord(item) && !(Array.isArray(item) && item.every(isRecord))) throw new Error(`${key} 必须是对象或对象数组`);
  }
  return result;
}

function splitComma(input: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | undefined;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;
    if (quote !== undefined) {
      if (char === quote && input[index - 1] !== "\\") quote = undefined;
      continue;
    }
    if (char === "\"" || char === "'") {
      quote = char;
    } else if (char === "{" || char === "[") {
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
    } else if (char === "," && depth === 0) {
      parts.push(input.slice(start, index).trim());
      start = index + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

function parseLegacyValue(raw: string): AnimationValue {
  const trimmed = raw.trim().replace(/^['"]|['"]$/gu, "");
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  const number = Number(trimmed);
  return trimmed.length > 0 && Number.isFinite(number) ? number : trimmed;
}

function parseLegacySeconds(raw: string, label: string): number {
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*(ms|s)?$/iu.exec(raw.trim());
  if (match?.[1] === undefined) throw new Error(`${label} 必须是自然时长（s/ms）`);
  return normalizeTime(Number(match[1]) * (match[2]?.toLocaleLowerCase("en") === "ms" ? 0.001 : 1));
}

/** 解析原版 `{x:0,y:1,dir:-5}` 关键帧对象，未知属性保留为字符串。 */
export function parseLegacyKeyframeValues(source: string): Readonly<Record<string, AnimationValue>> {
  const body = source.trim().replace(/^\{|\}$/gu, "");
  const values: Record<string, AnimationValue> = {};
  for (const part of splitComma(body)) {
    const colon = part.indexOf(":");
    const equal = part.indexOf("=");
    const separator = colon < 0 ? equal : equal < 0 ? colon : Math.min(colon, equal);
    if (separator <= 0) continue;
    const key = part.slice(0, separator).trim();
    if (key.length > 0) values[key] = parseLegacyValue(part.slice(separator + 1));
  }
  return values;
}

interface MutableLegacyAnimation {
  name: string;
  onActions?: string[];
  loop?: boolean;
  pingPong?: boolean;
  tracks: Map<string, AnimationKeyframe[]>;
  extras: Record<string, unknown>;
}

/** 读取原版 `[animation_name]`、对象小节和旧式 `=`/`:` 关键帧语法。 */
export function parseAnimationIni(source: string): AnimationDocument {
  const animations = new Map<string, MutableLegacyAnimation>();
  const inline = new Map<string, MutableLegacyAnimation>();
  let graphics = false;
  let current: MutableLegacyAnimation | undefined;
  let currentObject: VisualObject | undefined;
  const objects: VisualObject[] = [];
  const rawLines: string[] = [];
  for (const rawLine of source.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) {
      if (line.length === 0) rawLines.push(rawLine);
      continue;
    }
    if (line.startsWith("[")) graphics = line.toLowerCase() === "[graphics]";
    const section = /^\[animation_(.+)\]$/iu.exec(line);
    if (section?.[1] !== undefined) {
      const name = section[1];
      current = animations.get(name) ?? { name, tracks: new Map(), extras: {} };
      animations.set(name, current);
      currentObject = undefined;
      continue;
    }
    const objectSection = /^\[(arm|body|turret|leg|effect|decal|imageStack)(?:_(.+))?\]$/iu.exec(line);
    if (objectSection?.[1] !== undefined) {
      current = undefined;
      currentObject = {
        kind: objectSection[1].toLocaleLowerCase("en") as VisualObject["kind"],
        ...(objectSection[2] === undefined ? {} : { id: objectSection[2] }),
      };
      objects.push(currentObject);
      continue;
    }
    if (line.startsWith("[")) {
      current = undefined;
      currentObject = undefined;
      rawLines.push(rawLine);
      continue;
    }
    const property = line.match(/^([^:=]+)\s*[:=]\s*(.+)$/u);
    if (property?.[1] === undefined || property[2] === undefined) {
      rawLines.push(rawLine);
      continue;
    }
    const key = property[1].trim();
    const value = property[2].trim();
    if (currentObject !== undefined && current === undefined) {
      currentObject = { ...currentObject, [key]: parseLegacyValue(value) };
      objects[objects.length - 1] = currentObject;
      continue;
    }
    if (graphics) {
      const field = /^animation_(moving|idle|attack)_(start|end|speed|scale_start|scale_end|pingpong|keyframetimescale|playbackrate)$/iu.exec(key);
      if (field) {
        const name = field[1]!.toLowerCase(), part = field[2]!.toLowerCase();
        const anim: MutableLegacyAnimation = inline.get(name) ?? { name, tracks: new Map(), onActions: [name === "moving" ? "move" : name], extras: { graphicsAnimation: true } };
        if (part === "pingpong") anim.pingPong = value.toLowerCase() === "true";
        else anim.extras[part === "keyframetimescale" ? "KeyframeTimeScale" : part === "playbackrate" ? "playbackRate" : part] = parseLegacyValue(value);
        inline.set(name, anim);
      }
    }
    if (current === undefined) {
      rawLines.push(rawLine);
      continue;
    }
    const lowerKey = key.toLocaleLowerCase("en");
    if (lowerKey === "onactions") {
      current.onActions = value.split(",").map((item) => item.trim()).filter((item) => item.length > 0);
      continue;
    }
    if (lowerKey === "pingpong") {
      current.pingPong = value.toLocaleLowerCase("en") === "true";
      continue;
    }
    if (lowerKey === "loop") {
      current.loop = value.toLocaleLowerCase("en") === "true";
      continue;
    }
    if (lowerKey === "blendintime" || lowerKey === "blendin") {
      current.extras["blendIn"] = parseLegacySeconds(value, key);
      continue;
    }
    if (lowerKey === "blendouttime" || lowerKey === "blendout") {
      current.extras["blendOut"] = parseLegacySeconds(value, key);
      continue;
    }
    if (["start", "end", "speed", "scale_start", "scale_end", "keyframetimescale"].includes(lowerKey)) {
      current.extras[lowerKey === "keyframetimescale" ? "KeyframeTimeScale" : lowerKey] = parseLegacyValue(value);
      continue;
    }
    if (lowerKey === "playbackrate") {
      current.extras["playbackRate"] = parseLegacyValue(value);
      continue;
    }
    const frame = /^(.+)_([+-]?(?:\d+(?:\.\d*)?|\.\d+))s?$/iu.exec(key);
    if (frame?.[1] === undefined || frame[2] === undefined) {
      current.extras[key] = value;
      continue;
    }
    const track = frame[1];
    const time = normalizeTime(Number(frame[2]));
    const frames = current.tracks.get(track) ?? [];
    frames.push({ time, values: parseLegacyKeyframeValues(value), raw: value });
    current.tracks.set(track, frames);
  }
  for (const name of ["idle", "moving", "attack"]) {
    const anim = inline.get(name);
    if (anim && !animations.has(name) && ["end", "scale_start", "scale_end"].some(k => anim.extras[k] !== undefined)) animations.set(name, anim);
  }
  const normalized = [...animations.values()].map((animation): VisualAnimation => {
    const normalizedTarget = (target: string): { readonly target: AnimationTargetKind; readonly id?: string } => {
      const match = /^(arm|body|turret|leg|effect|decal|imageStack)_?(.*)$/iu.exec(target);
      if (match?.[1] === undefined) return { target };
      const suffix = match[2]?.trim();
      return {
        target: match[1].toLocaleLowerCase("en") as AnimationTargetKind,
        ...(suffix === undefined || suffix.length === 0 ? {} : { id: suffix }),
      };
    };
    return {
      ...animation.extras,
      name: animation.name,
      tracks: [...animation.tracks.entries()].map(([target, keyframes]): AnimationTrack => ({
        ...normalizedTarget(target),
        keyframes: keyframes.sort((left, right) => left.time - right.time),
      })),
      ...(animation.onActions === undefined ? {} : { onActions: animation.onActions }),
      ...(animation.loop === undefined ? {} : { loop: animation.loop }),
      ...(animation.pingPong === undefined ? {} : { pingPong: animation.pingPong }),
    };
  });
  const keyframeCount = normalized.reduce((count, animation) => count + animation.tracks.reduce((sum, track) => sum + track.keyframes.length, 0), 0);
  if (keyframeCount > MAX_KEYFRAMES) throw new Error(`动画关键帧超过 ${MAX_KEYFRAMES} 上限`);
  const duration = normalized.reduce((latest, animation) => animation.tracks.reduce((inner, track) => track.keyframes.reduce((max, frame) => Math.max(max, frame.time), inner), latest), 0);
  if (duration > MAX_ANIMATION_DURATION) throw new Error(`动画时长超过 ${MAX_ANIMATION_DURATION}s 上限`);
  return {
    schemaVersion: "1.0.0",
    animations: normalized,
    ...(objects.length === 0 ? {} : { objects }),
    rawIni: source,
    rawFragments: rawLines,
    metadata: { rawLines },
    coordinateSystem: { xAxis: "right", yAxis: "up", origin: "object-anchor", angle: "counterclockwise" },
  };
}

function valueAt(left: AnimationValue | undefined, right: AnimationValue | undefined, ratio: number, key: string): AnimationValue {
  if (typeof left === "number" && typeof right === "number" && !DISCRETE_KEYS.has(normalizedKey(key))) return left + (right - left) * ratio;
  return left ?? right ?? null;
}

export function interpolateTrack(track: AnimationTrack, time: number): InterpolatedPose {
  const targetTime = Math.max(0, finiteNumber(time, "采样时间"));
  const keyframes = [...track.keyframes].sort((left, right) => left.time - right.time);
  if (keyframes.length === 0) return { target: track.target, ...(track.id === undefined ? {} : { id: track.id }), time: targetTime, values: {} };
  let left = keyframes[0]!;
  let right = left;
  for (const keyframe of keyframes) {
    if (keyframe.time <= targetTime) left = keyframe;
    if (keyframe.time >= targetTime) {
      right = keyframe;
      break;
    }
    right = keyframe;
  }
  const span = right.time - left.time;
  const ratio = span <= 0 ? 0 : Math.max(0, Math.min(1, (targetTime - left.time) / span));
  const keys = new Set([...Object.keys(left.values), ...Object.keys(right.values)]);
  const values: Record<string, AnimationValue> = {};
  for (const key of keys) values[key] = valueAt(left.values[key], right.values[key], ratio, key);
  return { target: track.target, ...(track.id === undefined ? {} : { id: track.id }), time: targetTime, values };
}

export function interpolateAnimation(document: AnimationDocument, animationName: string, time: number): readonly InterpolatedPose[] {
  const animation = document.animations.find((item) => item.name === animationName);
  if (animation === undefined) throw new Error(`不存在动画：${animationName}`);
  const sourceTime = animationSourceTime(animation, time);
  return sampleTracks(animation, sourceTime);
}

export function interpolateAnimationAtSource(document: AnimationDocument, animationName: string, sourceTime: number): readonly InterpolatedPose[] {
  const animation = document.animations.find((item) => item.name === animationName);
  if (animation === undefined) throw new Error(`不存在动画：${animationName}`);
  const time = Math.max(0, Math.min(animationTiming(animation).sourceDuration, finiteNumber(sourceTime, "源码时间")));
  return sampleTracks(animation, time);
}

function sampleTracks(animation: VisualAnimation, time: number): readonly InterpolatedPose[] {
  const legacy = legacyBody(animation);
  if (!legacy) return animation.tracks.map(track => interpolateTrack(track, time));
  const { start, end, duration, from, to } = legacy;
  const fraction = duration === 0 ? 0 : time / duration;
  return [{ target: "body", time, values: {
    ...(end < 0 ? {} : { frame: Math.trunc(start + (end + 0.99 - start) * fraction) }),
    scale: from + (to - from) * fraction,
  } }];
}

export function serializeAnimationDocument(document: AnimationDocument): string {
  return `${JSON.stringify(parseAnimationDocument(document), null, 2)}\n`;
}

export const inlineAnimationKeys = ["speed", "start", "end", "scale_start", "scale_end", "KeyframeTimeScale", "pingPong", "playbackRate"] as const;

/** 将视觉文档写回兼容原版的 INI，未识别原文片段追加保留。 */
export function serializeAnimationIni(document: AnimationDocument): string {
  const normalized = parseAnimationDocument(document);
  const lines: string[] = [];
  for (const animation of normalized.animations) {
    // graphics 内联动画已由原始图形属性保存，不能再生成同名动画段。
    if (animation["graphicsAnimation"] === true) continue;
    lines.push(`[animation_${animation.name}]`);
    if (animation.onActions !== undefined) lines.push(`onActions: ${animation.onActions.join(",")}`);
    if (animation.loop !== undefined) lines.push(`loop: ${animation.loop}`);
    if (animation.pingPong !== undefined) lines.push(`pingPong: ${animation.pingPong}`);
    if (animation.blendIn !== undefined) lines.push(`blendIn: ${animation.blendIn}s`);
    if (animation.blendOut !== undefined) lines.push(`blendOut: ${animation.blendOut}s`);
    if (animation.playbackRate !== undefined) lines.push(`playbackRate: ${animation.playbackRate}`);
    for (const track of animation.tracks) {
      for (const keyframe of [...track.keyframes].sort((left, right) => left.time - right.time)) {
        const values = Object.entries(keyframe.values).map(([key, value]) => `${key}:${value === null ? "null" : String(value)}`).join(",");
        const time = keyframe.time.toFixed(3).replace(/0+$/u, "").replace(/\.$/u, "");
        lines.push(`${track.target}${track.id ?? ""}_${time}s: {${values}}`);
      }
    }
    for (const [key, value] of Object.entries(animation)) {
      if (["name", "tracks", "onActions", "loop", "pingPong", "blendIn", "blendOut", "playbackRate"].includes(key)) continue;
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") lines.push(`${key}: ${String(value)}`);
    }
    lines.push("");
  }
  for (const object of normalized.objects ?? []) {
    const record = object as Readonly<Record<string, unknown>>;
    const kind = typeof record["kind"] === "string" ? record["kind"] : "object";
    const id = typeof record["id"] === "string" ? `_${record["id"]}` : "";
    lines.push(`[${kind}${id}]`);
    for (const [key, value] of Object.entries(record)) {
      if (key === "kind" || key === "id" || value === undefined) continue;
      lines.push(`${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
    }
    lines.push("");
  }
  const rawFragments = [...(normalized.rawFragments ?? [])];
  const graphics = rawFragments.findIndex(line => /^\s*\[graphics\]\s*$/iu.test(line));
  if (graphics >= 0) {
    const positions = new Map<string, number>();
    for (let i = graphics + 1; i < rawFragments.length && !/^\s*\[/u.test(rawFragments[i]!); i++) {
      const key = /^\s*(animation_\w+)\s*[:=]/iu.exec(rawFragments[i]!)?.[1];
      if (key) positions.set(key.toLowerCase(), i);
    }
    const added = [];
    for (const animation of normalized.animations) {
      if (animation["graphicsAnimation"] !== true) continue;
      for (const field of inlineAnimationKeys) {
        const value = animation[field];
        if (value === undefined) continue;
        const key = "animation_" + animation.name + "_" + field;
        const index = positions.get(key.toLowerCase());
        if (index === undefined) added.push(key + ": " + value);
        else rawFragments[index] = rawFragments[index]!.replace(/([:=]\s*).*$/u, (_, prefix) => prefix + value);
      }
    }
    rawFragments.splice(graphics + 1, 0, ...added);
  }
  if (rawFragments.length > 0) lines.push("; rwmod-visual 未改写的原文片段", ...rawFragments);
  return `${lines.join("\n").replace(/\n{3,}/gu, "\n\n").trimEnd()}\n`;
}

/** 根据内容格式解析 JSON 单位视觉文档或原版 INI。 */
export function parseAnimationSource(source: string, format?: "ini" | "json"): AnimationDocument {
  const selected = format ?? (source.trimStart().startsWith("{") ? "json" : "ini");
  return selected === "json" ? parseAnimationDocument(source) : parseAnimationIni(source);
}

/** 只求值无副作用的静态 LogicBoolean，动态表达式保留原文并标记未知。 */
export function evaluateStaticLogicBoolean(input: unknown, override?: boolean): LogicBooleanResult {
  const raw = typeof input === "string" ? input : String(input ?? "");
  if (override !== undefined) return { known: true, value: override, raw };
  const normalized = raw.trim().toLocaleLowerCase("en");
  if (normalized === "true" || normalized === "false") return { known: true, value: normalized === "true", raw };
  if (/^(?:0|1)(?:\.0+)?$/u.test(normalized)) return { known: true, value: normalized.startsWith("1"), raw };
  const comparison = /^(-?(?:\d+(?:\.\d*)?|\.\d+))\s*(==|!=|>=|<=|>|<)\s*(-?(?:\d+(?:\.\d*)?|\.\d+))$/u.exec(normalized);
  if (comparison?.[1] !== undefined && comparison[2] !== undefined && comparison[3] !== undefined) {
    const left = Number(comparison[1]);
    const right = Number(comparison[3]);
    const value = comparison[2] === "==" ? left === right : comparison[2] === "!=" ? left !== right : comparison[2] === ">=" ? left >= right : comparison[2] === "<=" ? left <= right : comparison[2] === ">" ? left > right : left < right;
    return { known: true, value, raw };
  }
  return { known: false, raw };
}
