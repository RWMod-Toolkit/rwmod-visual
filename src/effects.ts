import { createHash } from "node:crypto";
import { diagnostic } from "./result.js";
import { VISUAL_LIMITS } from "./limits.js";
import { effectFieldSpec } from "./effect-fields.js";
import { EFFECT_TICKS_PER_SECOND, parseEffectTicks } from "./effect-time.js";
import type {
  EffectEvent,
  EffectFrame,
  EffectParticle,
  EffectSimulationOptions,
  EffectSimulationResult,
  EffectSpawn,
  VisualDiagnostic,
} from "./types.js";

/** Rusted Warfare 的逻辑帧：Effect 的 life、速度和 trailRate 都以 tick 为单位。 */
export { EFFECT_TICKS_PER_SECOND } from "./effect-time.js";
export const EFFECT_STEP_SECONDS = 1 / EFFECT_TICKS_PER_SECOND;

const DEFAULT_LIFE_TICKS = 200;
const DEFAULT_TRAIL_RATE_TICKS = 6;

type Scalar = number | string | boolean | null;

/**
 * 已知的 EffectTemplate 字段。life/lifeRandom/delayedStartTimer 等时间字段在
 * 归一化定义中使用秒；对应的 `*Ticks` 字段保留引擎原始值，便于诊断和回写。
 * `animateFrameSpeed` 是原版的“帧/tick”速度，不是秒数。
 */
export interface EffectDefinition {
  readonly name: string;
  /** 仅用于预览目录与名称解析，不属于 INI 字段。 */
  readonly source?: "custom" | "official" | "builtin";
  readonly drawType?: "normal" | "displacement" | string;
  readonly life?: number;
  readonly lifeTicks?: number;
  readonly lifeRandom?: number;
  readonly lifeRandomTicks?: number;
  readonly spawnChance?: number | string;
  readonly createWhenOffscreen?: boolean | string;
  readonly createWhenZoomedOut?: boolean | string;
  readonly createWhenOverLiquid?: boolean | string;
  readonly createWhenOverLand?: boolean | string;
  readonly showInFog?: boolean | string;
  readonly attachedToUnit?: boolean | string;
  readonly liveAfterAttachedDies?: boolean | string;
  readonly alwaysStartDirAtZero?: boolean | string;
  /** 原版拼写为 alwayStartDirAtZero，兼容两种写法。 */
  readonly alwayStartDirAtZero?: boolean | string;
  readonly atmospheric?: boolean | string;
  readonly physics?: boolean | string;
  readonly physicsGravity?: number;
  readonly priority?: string;
  readonly xOffsetRelative?: number;
  readonly yOffsetRelative?: number;
  readonly xOffsetRelativeRandom?: number;
  readonly yOffsetRelativeRandom?: number;
  readonly xOffsetAbsolute?: number;
  readonly yOffsetAbsolute?: number;
  readonly xOffsetAbsoluteRandom?: number;
  readonly yOffsetAbsoluteRandom?: number;
  readonly hOffset?: number;
  readonly hOffsetRandom?: number;
  readonly dirOffset?: number;
  readonly dirOffsetRandom?: number;
  readonly pivotOffset?: number;
  readonly pivotOffsetRandom?: number;
  readonly xSpeedRelative?: number;
  readonly ySpeedRelative?: number;
  readonly xSpeedRelativeRandom?: number;
  readonly ySpeedRelativeRandom?: number;
  readonly xSpeedAbsolute?: number;
  readonly ySpeedAbsolute?: number;
  readonly xSpeedAbsoluteRandom?: number;
  readonly ySpeedAbsoluteRandom?: number;
  readonly hSpeed?: number;
  readonly hSpeedRandom?: number;
  readonly dirSpeed?: number;
  readonly dirSpeedRandom?: number;
  readonly scaleFrom?: number;
  readonly scaleTo?: number;
  readonly scaleXFrom?: number;
  readonly scaleXTo?: number;
  readonly scaleYFrom?: number;
  readonly scaleYTo?: number;
  readonly alpha?: number;
  readonly color?: string | number;
  readonly teamColorRatio?: number;
  readonly shadow?: boolean | string;
  readonly blendMode?: "alpha" | "additive" | string;
  readonly imageAnchor?: "top" | "center" | "bottom" | string;
  readonly imageAnchorY?: number;
  readonly drawUnderUnits?: boolean | string;
  readonly fadeInTime?: number;
  readonly fadeInTimeTicks?: number;
  readonly fadeOut?: boolean | string;
  readonly delayedStartTimer?: number;
  readonly delayedStartTimerTicks?: number;
  readonly delayedStartTimerRandom?: number;
  readonly delayedStartTimerRandomTicks?: number;
  readonly frameIndex?: number;
  readonly frameIndexRandom?: number;
  readonly stripIndex?: string | number;
  readonly image?: string;
  readonly imageShadow?: string;
  readonly totalFrames?: number;
  readonly frameWidth?: number;
  readonly frameHeight?: number;
  readonly animateFrameStart?: number;
  readonly animateFrameEnd?: number;
  readonly animateFrameStartRandomAdd?: number;
  readonly animateFramePingPong?: boolean | string;
  readonly animateFrameLooping?: boolean | string;
  readonly animateFrameSpeed?: number;
  readonly animateFrameSpeedTicks?: number;
  readonly animateFrameSpeedRandom?: number;
  readonly animateFrameSpeedRandomTicks?: number;
  readonly trailEffectRate?: number;
  readonly trailEffectRateTicks?: number;
  readonly alsoPlaySound?: string;
  readonly renderExtensionId?: string;
  readonly renderExtensionVariant?: string;
  /** 生成链：spawn 是兼容旧调用的 create/time 链。 */
  readonly spawn?: readonly EffectSpawn[];
  readonly alsoEmitEffects?: readonly EffectSpawn[];
  readonly alsoEmitEffectsOnDeath?: readonly EffectSpawn[];
  readonly ifSpawnFailsEmitEffects?: readonly EffectSpawn[];
  readonly trailEffect?: readonly EffectSpawn[];
  /** 解析失败或尚未实现的字段原文，绝不静默丢弃。 */
  readonly raw?: Readonly<Record<string, string>>;
  /** 按原文顺序保留重复键及其 occurrence；effective 字段仍使用最后一项。 */
  readonly rawEntries?: readonly Readonly<{ key: string; value: string; occurrence: number }>[];
  readonly unknown?: Readonly<Record<string, Scalar>>;
}

export interface EffectSimulationInput {
  readonly effects: readonly EffectDefinition[];
  readonly root?: string;
}

export interface EffectParseResult {
  readonly effects: readonly EffectDefinition[];
  readonly diagnostics: readonly VisualDiagnostic[];
  readonly rawSections: readonly string[];
}

export interface EffectFrameOptions extends EffectSimulationOptions {
  readonly effect?: string;
}

export const EFFECT_PREVIEW_SCENARIOS = [
  { id: "land", label: "陆地", assumptions: ["位于陆地", "屏幕内", "无战争迷雾", "附着单位存活"] },
  { id: "water", label: "水面", assumptions: ["位于液体", "屏幕内", "无战争迷雾", "附着单位存活"] },
  { id: "fog", label: "雾中", assumptions: ["位于陆地", "处于战争迷雾", "屏幕内", "附着单位存活"] },
  { id: "offscreen", label: "屏幕外", assumptions: ["位于陆地", "屏幕外", "无战争迷雾", "附着单位存活"] },
  { id: "attached-alive", label: "附着单位存活", assumptions: ["位于陆地", "屏幕内", "附着单位存活"] },
  { id: "attached-dead", label: "附着单位死亡", assumptions: ["位于陆地", "屏幕内", "附着单位已死亡"] },
] as const;

type EffectScenarioId = NonNullable<EffectSimulationOptions["scenario"]>;

function scenarioDefinition(id: EffectSimulationOptions["scenario"]): typeof EFFECT_PREVIEW_SCENARIOS[number] {
  const scenario = EFFECT_PREVIEW_SCENARIOS.find((item) => item.id === (id ?? "land"));
  if (scenario === undefined) throw new Error(`Effect scenario 不支持：${String(id)}`);
  return scenario;
}

function scenarioBoolean(definition: EffectDefinition, key: keyof EffectDefinition, fallback: boolean): boolean | undefined {
  const value = definition[key];
  return typeof value === "boolean" ? value : typeof value === "string" ? undefined : fallback;
}

function scenarioBlockReason(definition: EffectDefinition, scenario: EffectScenarioId): string | undefined {
  if (scenario === "water" && scenarioBoolean(definition, "createWhenOverLiquid", true) === false) return "createWhenOverLiquid=false";
  if (scenario !== "water" && scenarioBoolean(definition, "createWhenOverLand", true) === false) return "createWhenOverLand=false";
  if (scenario === "fog" && scenarioBoolean(definition, "showInFog", false) === false) return "showInFog=false";
  if (scenario === "offscreen" && scenarioBoolean(definition, "createWhenOffscreen", false) === false) return "createWhenOffscreen=false";
  if (scenario === "attached-dead" && scenarioBoolean(definition, "attachedToUnit", true) === true && scenarioBoolean(definition, "liveAfterAttachedDies", true) === false) return "liveAfterAttachedDies=false";
  return undefined;
}

function asFinite(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  const match = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/u.exec(value.trim());
  if (match === null) return undefined;
  const number = Number(match[0]);
  return Number.isFinite(number) ? number : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().replace(/\s+[;#].*$/u, "").trim().toLocaleLowerCase("en");
  if (normalized === "true" || normalized === "yes" || normalized === "1") return true;
  if (normalized === "false" || normalized === "no" || normalized === "0") return false;
  return undefined;
}

function scalarValue(raw: string): Scalar {
  const value = raw.trim().replace(/^['"]|['"]$/gu, "");
  const boolean = asBoolean(value);
  if (boolean !== undefined) return boolean;
  const number = asFinite(value);
  if (number !== undefined && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u.test(value)) return number;
  if (value.toLocaleLowerCase("en") === "null") return null;
  return value;
}

function parseNumber(raw: unknown): number | undefined {
  return asFinite(typeof raw === "string" ? raw.replace(/\s+[;#].*$/u, "") : raw);
}

function seconds(ticks: number | undefined): number | undefined {
  return ticks === undefined ? undefined : Math.round((ticks / EFFECT_TICKS_PER_SECOND) * 1_000) / 1_000;
}

function normalizeTime(value: number): number {
  return Math.max(0, Math.round(value * 1_000) / 1_000);
}

function splitTopLevel(value: string, delimiter = ","): readonly string[] {
  const result: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | undefined;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (quote !== undefined) {
      if (character === quote && value[index - 1] !== "\\") quote = undefined;
      continue;
    }
    if (character === "'" || character === '"') quote = character;
    else if (character === "(" || character === "[" || character === "{") depth += 1;
    else if (character === ")" || character === "]" || character === "}") depth = Math.max(0, depth - 1);
    else if (character === delimiter && depth === 0) {
      const part = value.slice(start, index).trim();
      if (part.length > 0) result.push(part);
      start = index + 1;
    }
  }
  const tail = value.slice(start).trim();
  if (tail.length > 0) result.push(tail);
  return result;
}

export interface EffectIdentifier {
  readonly name: string;
  readonly scope: "auto" | "custom" | "builtin";
}

/** 原版允许 CUSTOM:/CUSTOM| 与 BUILTIN:/BUILTIN|，裸名先匹配自定义。 */
export function parseEffectIdentifier(value: string, fallbackScope: EffectIdentifier["scope"] = "auto"): EffectIdentifier {
  const trimmed = value.trim();
  const explicit = /^(CUSTOM|BUILTIN)[:|](.*)$/iu.exec(trimmed);
  if (explicit?.[1] !== undefined && explicit[2] !== undefined) {
    return { name: explicit[2].trim(), scope: explicit[1].toLocaleLowerCase("en") as "custom" | "builtin" };
  }
  return { name: trimmed, scope: fallbackScope };
}

function effectLookupKey(value: string, scope: EffectIdentifier["scope"] = "auto"): string {
  const parsed = parseEffectIdentifier(value, scope);
  return `${parsed.scope === "builtin" ? "builtin:" : ""}${parsed.name}`.toLocaleLowerCase("en");
}

/** 解析原版 `CUSTOM:foo*2,BUILTIN:small,bar` SpawnList。 */
export function parseEffectSpawnList(value: string | undefined, trigger: EffectSpawn["trigger"] = "create", at = 0): readonly EffectSpawn[] {
  if (value === undefined || value.trim().length === 0 || value.trim().toLocaleUpperCase("en") === "NONE") return [];
  if (/^(?:true|false)$/iu.test(value.trim())) return [];
  const result: EffectSpawn[] = [];
  for (const rawPart of splitTopLevel(value)) {
    let part = rawPart.trim();
    let parameterText: string | undefined;
    const parameterStart = part.indexOf("(");
    if (parameterStart >= 0 && part.endsWith(")")) {
      parameterText = part.slice(parameterStart + 1, -1);
      part = part.slice(0, parameterStart).trim();
    }
    let count = 1;
    const countMatch = /\*\s*(\d+)$/u.exec(part);
    if (countMatch?.[1] !== undefined) {
      count = Number(countMatch[1]);
      part = part.slice(0, countMatch.index).trim();
    }
    if (count <= 0) continue;
    const identifier = parseEffectIdentifier(part);
    if (identifier.name.length === 0) continue;
    let itemAt = normalizeTime(at);
    let chance: number | undefined;
    let recursionLimit: number | undefined;
    let itemTrigger = trigger;
    const rawParameters: Record<string, string> = {};
    for (const parameter of splitTopLevel(parameterText ?? "")) {
      const match = /^([^=]+?)\s*=\s*(.*)$/u.exec(parameter);
      if (match?.[1] === undefined || match[2] === undefined) { rawParameters[parameter] = ""; continue; }
      const key = match[1].trim();
      const rawValue = match[2].trim();
      const normalizedKey = key.toLocaleLowerCase("en");
      if (normalizedKey === "at" || normalizedKey === "offsettime") {
        const ticks = parseEffectTicks(rawValue);
        if (ticks === undefined) rawParameters[key] = rawValue;
        else itemAt = normalizeTime(at + (seconds(ticks) ?? 0));
      } else if (normalizedKey === "spawnchance" || normalizedKey === "chance") {
        const parsed = Number(rawValue);
        if (!Number.isFinite(parsed)) rawParameters[key] = rawValue;
        else chance = Math.max(0, Math.min(1, parsed));
      } else if (normalizedKey === "recursionlimit") {
        const parsed = Number(rawValue);
        if (!Number.isInteger(parsed) || parsed < 0) rawParameters[key] = rawValue;
        else recursionLimit = parsed;
      } else if (normalizedKey === "trigger" && ["create", "death", "trail", "failure", "time"].includes(rawValue.toLocaleLowerCase("en"))) {
        itemTrigger = rawValue.toLocaleLowerCase("en") as NonNullable<EffectSpawn["trigger"]>;
      } else rawParameters[key] = rawValue;
    }
    result.push({ effect: identifier.name, scope: identifier.scope, at: itemAt, count, trigger: itemTrigger, ...(chance === undefined ? {} : { chance }), ...(recursionLimit === undefined ? {} : { recursionLimit }), ...(Object.keys(rawParameters).length === 0 ? {} : { rawParameters }), raw: rawPart });
  }
  return result;
}

function compactNumber(value: number): string {
  return String(Math.round(value * 1_000_000) / 1_000_000);
}

/** 把结构化链写回 SpawnList；未知括号参数保持原键和值。 */
export function formatEffectSpawnList(spawns: readonly EffectSpawn[], defaultTrigger?: EffectSpawn["trigger"]): string {
  if (spawns.length === 0) return "NONE";
  return spawns.map((spawn) => {
    const scope = spawn.scope === "custom" ? "CUSTOM:" : spawn.scope === "builtin" ? "BUILTIN:" : "";
    const count = Math.max(1, Math.floor(spawn.count ?? 1));
    const parameters: string[] = [];
    if (Number.isFinite(spawn.at) && spawn.at > 0) parameters.push(`at=${compactNumber(spawn.at)}s`);
    if (spawn.chance !== undefined) parameters.push(`spawnChance=${compactNumber(Math.max(0, Math.min(1, spawn.chance)))}`);
    if (spawn.recursionLimit !== undefined) parameters.push(`recursionLimit=${Math.max(0, Math.floor(spawn.recursionLimit))}`);
    if (spawn.trigger !== undefined && defaultTrigger !== undefined && spawn.trigger !== defaultTrigger) parameters.push(`trigger=${spawn.trigger}`);
    for (const [key, value] of Object.entries(spawn.rawParameters ?? {})) parameters.push(value.length === 0 ? key : `${key}=${value}`);
    return `${scope}${spawn.effect}${count === 1 ? "" : `*${count}`}${parameters.length === 0 ? "" : `(${parameters.join(",")})`}`;
  }).join(",");
}

export const BUILTIN_EFFECT_NAMES = ["small", "medium", "large", "smoke", "shockwave", "largeExplosion", "smallExplosion", "resourcePoolSmoke", "none"] as const;

const BUILTIN_EFFECTS = new Map<string, EffectDefinition>([
  ["small", { name: "small", source: "builtin", lifeTicks: 20, life: 20 / EFFECT_TICKS_PER_SECOND, image: "flame.png", totalFrames: 5, frameWidth: 20, frameHeight: 25, animateFrameStart: 0, animateFrameEnd: 3, animateFrameSpeed: 0.5 }],
  ["medium", { name: "medium", source: "builtin", lifeTicks: 20, life: 20 / EFFECT_TICKS_PER_SECOND, image: "flame.png", totalFrames: 5, frameWidth: 20, frameHeight: 25, animateFrameStart: 1, animateFrameEnd: 4, animateFrameSpeed: 0.4, scaleFrom: 0.75, scaleTo: 0.75 }],
  ["large", { name: "large", source: "builtin", lifeTicks: 20, life: 20 / EFFECT_TICKS_PER_SECOND, image: "flame.png", totalFrames: 5, frameWidth: 20, frameHeight: 25, animateFrameStart: 1, animateFrameEnd: 4, animateFrameSpeed: 0.4 }],
  ["smoke", { name: "smoke", source: "builtin", lifeTicks: 30, life: 0.5, image: "dust.png", totalFrames: 3, frameWidth: 20, frameHeight: 25, frameIndexRandom: 2, scaleFrom: 0.8, scaleTo: 2.3, ySpeedRelative: 0.15 }],
  ["shockwave", { name: "shockwave", source: "builtin", lifeTicks: 30, life: 0.5, image: "shockwave.png", frameWidth: 50, frameHeight: 50, scaleFrom: 0.2, scaleTo: 1.3 }],
  ["largeexplosion", { name: "largeExplosion", source: "builtin", lifeTicks: 35, life: 35 / EFFECT_TICKS_PER_SECOND, lifeRandomTicks: 0, image: "explode_big.png", totalFrames: 13, frameWidth: 39, frameHeight: 40, animateFrameStart: 0, animateFrameEnd: 12, animateFrameSpeed: 0.3, animateFrameSpeedRandom: 5.7, alpha: 0.7, scaleFrom: 0.8, scaleTo: 1 }],
  ["smallexplosion", { name: "smallExplosion", source: "builtin", lifeTicks: 30, life: 0.5, image: "shockwave_large.png", frameWidth: 104, frameHeight: 104, scaleFrom: 0.2, scaleTo: 1.3 }],
  ["resourcepoolsmoke", { name: "resourcePoolSmoke", source: "builtin", lifeTicks: 30, life: 0.5, image: "shockwave_large.png", frameWidth: 104, frameHeight: 104, scaleFrom: 0.2, scaleTo: 1.3 }],
  ["none", { name: "none", source: "builtin", lifeTicks: 0, life: 0, spawnChance: 0, alpha: 0 }],
]);

export function builtinEffectDefinition(name: string): EffectDefinition | undefined {
  const definition = BUILTIN_EFFECTS.get(name.trim().toLocaleLowerCase("en"));
  return definition === undefined ? undefined : { ...definition };
}

interface IniSection {
  readonly name: string;
  readonly values: ReadonlyMap<string, { readonly key: string; readonly value: string }>;
  readonly entries: readonly { readonly key: string; readonly value: string }[];
}

function parseIniSections(source: string): readonly IniSection[] {
  const sections: IniSection[] = [];
  let current: { name: string; values: Map<string, { key: string; value: string }>; entries: { key: string; value: string }[] } | undefined;
  for (const rawLine of source.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const section = /^\[([^\]]+)\]$/u.exec(line);
    if (section?.[1] !== undefined) {
      current = { name: section[1].trim(), values: new Map(), entries: [] };
      sections.push(current);
      continue;
    }
    if (current === undefined || line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
    const property = /^([^:=]+?)\s*[:=]\s*(.*)$/u.exec(line);
    if (property?.[1] === undefined || property[2] === undefined) continue;
    const key = property[1].trim();
    if (key.length > 0) {
      const value = property[2].trim();
      current.entries.push({ key, value });
      current.values.set(key.toLocaleLowerCase("en"), { key, value });
    }
  }
  return sections;
}

function propertyValue(section: IniSection, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = section.values.get(key.toLocaleLowerCase("en"));
    if (value !== undefined) return value.value;
  }
  return undefined;
}

function boolOrRaw(value: string | undefined): boolean | string | undefined {
  if (value === undefined) return undefined;
  return asBoolean(value) ?? value.trim();
}

function numericOrRaw(value: string | undefined): number | string | undefined {
  if (value === undefined) return undefined;
  return parseNumber(value) ?? value.trim();
}

function parseColor(value: string | undefined): string | number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (/^#?[0-9a-f]{6,8}$/iu.test(trimmed)) return trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
  return parseNumber(trimmed) ?? trimmed;
}

function parseEffectSection(section: IniSection, diagnostics: VisualDiagnostic[]): EffectDefinition {
  const raw: Record<string, string> = {};
  const rawEntries: { key: string; value: string; occurrence: number }[] = [];
  const occurrences = new Map<string, number>();
  for (const item of section.entries) {
    raw[item.key] = item.value;
    const normalized = (effectFieldSpec(item.key)?.key ?? item.key).toLocaleLowerCase("en");
    const occurrence = (occurrences.get(normalized) ?? 0) + 1;
    occurrences.set(normalized, occurrence);
    rawEntries.push({ key: item.key, value: item.value, occurrence });
  }
  const unknown: Record<string, Scalar> = {};
  const known = new Set<string>();
  const mark = (...keys: string[]): void => keys.forEach((key) => known.add(key.toLocaleLowerCase("en")));
  const value = (key: string, ...aliases: string[]): string | undefined => {
    const all = [key, ...aliases];
    mark(...all);
    return propertyValue(section, ...all);
  };
  const bool = (key: string, ...aliases: string[]): boolean | string | undefined => boolOrRaw(value(key, ...aliases));
  const number = (key: string, ...aliases: string[]): number | string | undefined => numericOrRaw(value(key, ...aliases));
  const ticks = (key: string, ...aliases: string[]): { readonly value?: number; readonly raw?: string } => {
    const rawValue = value(key, ...aliases);
    if (rawValue === undefined) return {};
    const parsed = parseEffectTicks(rawValue);
    if (parsed === undefined) {
      diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_EFFECT_FIELD_UNKNOWN", `Effect ${section.name} 的 ${key} 不是静态时间`, { value: rawValue }));
      return { raw: rawValue };
    }
    return { value: parsed };
  };
  const lifeTicks = ticks("life");
  const lifeRandomTicks = ticks("lifeRandom", "life_random");
  const fadeInTicks = ticks("fadeInTime", "fade_in_time");
  const delayedTicks = ticks("delayedStartTimer", "delayed_start_timer");
  const delayedRandomTicks = ticks("delayedStartTimerRandom", "delayed_start_timer_random");
  const frameSpeedTicks = ticks("animateFrameSpeed", "animate_frame_speed");
  const frameSpeedRandomTicks = ticks("animateFrameSpeedRandom", "animate_frame_speed_random");
  const trailRateTicks = ticks("trailEffectRate", "trail_effect_rate");
  const spawnIdentities = new Map<string, number>();
  const chains = (key: string, trigger: EffectSpawn["trigger"], at = 0): readonly EffectSpawn[] => {
    const spec = effectFieldSpec(key);
    const canonical = (spec?.key ?? key).toLocaleLowerCase("en");
    mark(key, ...(spec?.aliases ?? []));
    let fieldOccurrence = 0;
    return section.entries.flatMap((entry) => {
      if ((effectFieldSpec(entry.key)?.key ?? entry.key).toLocaleLowerCase("en") !== canonical) return [];
      fieldOccurrence += 1;
      return parseEffectSpawnList(entry.value, trigger, at).map((spawn) => {
        const identity = `${spawn.scope ?? "auto"}\0${spawn.effect}`.toLocaleLowerCase("en");
        const identityOccurrence = (spawnIdentities.get(identity) ?? 0) + 1;
        spawnIdentities.set(identity, identityOccurrence);
        const id = `chain_${createHash("sha256").update(`${section.name.toLocaleLowerCase("en")}\0${identity}\0${identityOccurrence}`).digest("hex").slice(0, 20)}`;
        return { ...spawn, id, fieldOccurrence };
      });
    });
  };
  const spawn = chains("spawn", "time");
  const alsoEmitEffects = chains("alsoEmitEffects", "create");
  const alsoEmitEffectsOnDeath = chains("alsoEmitEffectsOnDeath", "death");
  const ifSpawnFailsEmitEffects = chains("ifSpawnFailsEmitEffects", "failure");
  const trailEffect = chains("trailEffect", "trail");
  const effect = ({
    name: section.name.replace(/^effect_/iu, ""),
    ...(value("drawType") === undefined ? {} : { drawType: value("drawType") }),
    ...(lifeTicks.value === undefined ? {} : { life: seconds(lifeTicks.value), lifeTicks: lifeTicks.value }),
    ...(lifeRandomTicks.value === undefined ? {} : { lifeRandom: seconds(Math.abs(lifeRandomTicks.value)), lifeRandomTicks: lifeRandomTicks.value }),
    ...(number("spawnChance") === undefined ? {} : { spawnChance: number("spawnChance") }),
    createWhenOffscreen: bool("createWhenOffscreen"),
    createWhenZoomedOut: bool("createWhenZoomedOut"),
    createWhenOverLiquid: bool("createWhenOverLiquid"),
    createWhenOverLand: bool("createWhenOverLand"),
    showInFog: bool("showInFog"),
    attachedToUnit: bool("attachedToUnit"),
    liveAfterAttachedDies: bool("liveAfterAttachedDies"),
    alwaysStartDirAtZero: bool("alwaysStartDirAtZero", "alwayStartDirAtZero"),
    alwayStartDirAtZero: bool("alwaysStartDirAtZero", "alwayStartDirAtZero"),
    atmospheric: bool("atmospheric"),
    physics: bool("physics"),
    physicsGravity: number("physicsGravity"),
    priority: value("priority"),
    xOffsetRelative: number("xOffsetRelative"), yOffsetRelative: number("yOffsetRelative"),
    xOffsetRelativeRandom: number("xOffsetRelativeRandom"), yOffsetRelativeRandom: number("yOffsetRelativeRandom"),
    xOffsetAbsolute: number("xOffsetAbsolute"), yOffsetAbsolute: number("yOffsetAbsolute"),
    xOffsetAbsoluteRandom: number("xOffsetAbsoluteRandom"), yOffsetAbsoluteRandom: number("yOffsetAbsoluteRandom"),
    hOffset: number("hOffset"), hOffsetRandom: number("hOffsetRandom"),
    dirOffset: number("dirOffset"), dirOffsetRandom: number("dirOffsetRandom"),
    pivotOffset: number("pivotOffset"), pivotOffsetRandom: number("pivotOffsetRandom"),
    xSpeedRelative: number("xSpeedRelative"), ySpeedRelative: number("ySpeedRelative"),
    xSpeedRelativeRandom: number("xSpeedRelativeRandom"), ySpeedRelativeRandom: number("ySpeedRelativeRandom"),
    xSpeedAbsolute: number("xSpeedAbsolute"), ySpeedAbsolute: number("ySpeedAbsolute"),
    xSpeedAbsoluteRandom: number("xSpeedAbsoluteRandom"), ySpeedAbsoluteRandom: number("ySpeedAbsoluteRandom"),
    hSpeed: number("hSpeed"), hSpeedRandom: number("hSpeedRandom"),
    dirSpeed: number("dirSpeed"), dirSpeedRandom: number("dirSpeedRandom"),
    scaleTo: number("scaleTo"), scaleFrom: number("scaleFrom"),
    scaleXTo: number("scaleXTo"), scaleXFrom: number("scaleXFrom"),
    scaleYTo: number("scaleYTo"), scaleYFrom: number("scaleYFrom"),
    alpha: number("alpha"), color: parseColor(value("color")), teamColorRatio: number("teamColorRatio"),
    shadow: bool("shadow"), blendMode: value("blendMode"), imageAnchor: value("imageAnchor"), imageAnchorY: number("imageAnchorY"),
    drawUnderUnits: bool("drawUnderUnits"), fadeOut: bool("fadeOut"),
    ...(fadeInTicks.value === undefined ? {} : { fadeInTime: seconds(fadeInTicks.value), fadeInTimeTicks: fadeInTicks.value }),
    ...(delayedTicks.value === undefined ? {} : { delayedStartTimer: seconds(delayedTicks.value), delayedStartTimerTicks: delayedTicks.value }),
    ...(delayedRandomTicks.value === undefined ? {} : { delayedStartTimerRandom: seconds(Math.abs(delayedRandomTicks.value)), delayedStartTimerRandomTicks: delayedRandomTicks.value }),
    frameIndex: number("frameIndex"), frameIndexRandom: number("frameIndexRandom"), stripIndex: value("stripIndex"),
    image: value("image"), imageShadow: value("imageShadow"),
    totalFrames: number("total_frames", "totalFrames"), frameWidth: number("frame_width", "frameWidth"), frameHeight: number("frame_height", "frameHeight"),
    animateFrameStart: number("animateFrameStart", "animate_frame_start"), animateFrameEnd: number("animateFrameEnd", "animate_frame_end"),
    animateFrameStartRandomAdd: number("animateFrameStartRandomAdd", "animate_frame_start_random_add"),
    animateFramePingPong: bool("animateFramePingPong", "animate_frame_ping_pong"), animateFrameLooping: bool("animateFrameLooping", "animate_frame_looping"),
    ...(frameSpeedTicks.value === undefined ? {} : { animateFrameSpeed: frameSpeedTicks.value, animateFrameSpeedTicks: frameSpeedTicks.value }),
    ...(frameSpeedRandomTicks.value === undefined ? {} : { animateFrameSpeedRandom: Math.abs(frameSpeedRandomTicks.value), animateFrameSpeedRandomTicks: frameSpeedRandomTicks.value }),
    ...(trailRateTicks.value === undefined ? {} : { trailEffectRate: seconds(trailRateTicks.value), trailEffectRateTicks: trailRateTicks.value }),
    alsoPlaySound: value("alsoPlaySound"), renderExtensionId: value("renderExtensionId", "render_extension_id"), renderExtensionVariant: value("renderExtensionVariant", "render_extension_variant"),
    spawn, alsoEmitEffects, alsoEmitEffectsOnDeath, ifSpawnFailsEmitEffects, trailEffect,
     raw,
     rawEntries,
  } as unknown) as { -readonly [Key in keyof EffectDefinition]: EffectDefinition[Key] };
  // `value()` marks aliases as known. Any remaining fields stay available to the caller.
  for (const item of section.values.values()) {
    const spec = effectFieldSpec(item.key);
    if (spec === undefined || !known.has(item.key.toLocaleLowerCase("en"))) unknown[item.key] = scalarValue(item.value);
    else if (spec.type === "boolean" && asBoolean(item.value) === undefined) diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_EFFECT_LOGICBOOLEAN_UNKNOWN", `Effect ${section.name} 的 ${item.key} 保留动态条件`, { expression: item.value }));
    else if ((spec.type === "integer" || spec.type === "float") && parseNumber(item.value) === undefined) diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_EFFECT_FIELD_UNKNOWN", `Effect ${section.name} 的 ${item.key} 不是静态数字`, { expression: item.value }));
  }
  if (Object.keys(unknown).length > 0) effect.unknown = unknown;
  // Engine defaults are materialized so a preview has the same baseline as EffectTemplate.
  if (effect.drawType === undefined) effect.drawType = "normal";
  if (effect.blendMode === undefined) effect.blendMode = "alpha";
  if (effect.imageAnchor === undefined) effect.imageAnchor = "center";
  if (effect.drawUnderUnits === undefined) effect.drawUnderUnits = false;
  if (effect.shadow === undefined) effect.shadow = false;
  if (effect.fadeInTime === undefined) { effect.fadeInTime = 0; effect.fadeInTimeTicks = 0; }
  if (effect.delayedStartTimer === undefined) { effect.delayedStartTimer = 0; effect.delayedStartTimerTicks = 0; }
  if (effect.animateFrameStart === undefined) effect.animateFrameStart = 0;
  if (effect.animateFrameEnd === undefined) effect.animateFrameEnd = effect.animateFrameStart;
  if (effect.animateFramePingPong === undefined) effect.animateFramePingPong = false;
  if (effect.animateFrameLooping === undefined) effect.animateFrameLooping = false;
  if (effect.animateFrameSpeed === undefined) effect.animateFrameSpeed = 0.5;
  if (effect.createWhenOffscreen === undefined) effect.createWhenOffscreen = false;
  if (effect.showInFog === undefined) effect.showInFog = false;
  if (effect.atmospheric === undefined) effect.atmospheric = false;
  if (effect.physics === undefined) effect.physics = false;
  if (effect.physicsGravity === undefined) effect.physicsGravity = 1;
  if (effect.teamColorRatio === undefined) effect.teamColorRatio = 0;
  if (effect.color === undefined) effect.color = "#FFFFFFFF";
  if (effect.life === undefined && lifeTicks.raw === undefined) { effect.life = DEFAULT_LIFE_TICKS / EFFECT_TICKS_PER_SECOND; effect.lifeTicks = DEFAULT_LIFE_TICKS; }
  if (effect.spawnChance === undefined) effect.spawnChance = 1;
  if (effect.createWhenZoomedOut === undefined) effect.createWhenZoomedOut = true;
  if (effect.createWhenOverLiquid === undefined) effect.createWhenOverLiquid = true;
  if (effect.createWhenOverLand === undefined) effect.createWhenOverLand = true;
  if (effect.attachedToUnit === undefined) effect.attachedToUnit = true;
  if (effect.liveAfterAttachedDies === undefined) effect.liveAfterAttachedDies = true;
  if (effect.fadeOut === undefined) effect.fadeOut = true;
  if (effect.scaleFrom === undefined) effect.scaleFrom = 1;
  if (effect.scaleTo === undefined) effect.scaleTo = 1;
  if (effect.scaleXFrom === undefined) effect.scaleXFrom = effect.scaleFrom;
  if (effect.scaleXTo === undefined) effect.scaleXTo = effect.scaleTo;
  if (effect.scaleYFrom === undefined) effect.scaleYFrom = effect.scaleFrom;
  if (effect.scaleYTo === undefined) effect.scaleYTo = effect.scaleTo;
  if (effect.alpha === undefined) effect.alpha = 1;
  if (effect.priority === undefined) effect.priority = "high";
  if (effect.imageAnchorY === undefined) {
    const anchor = typeof effect.imageAnchor === "string" ? effect.imageAnchor.toLocaleLowerCase("en") : "center";
    effect.imageAnchorY = anchor === "top" ? 0 : anchor === "bottom" ? 1 : 0.5;
    if (anchor !== "top" && anchor !== "center" && anchor !== "bottom") diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_EFFECT_ANCHOR_UNKNOWN", `Effect ${section.name} 的 imageAnchor 未知`, { value: effect.imageAnchor }));
  }
  if (typeof effect.blendMode === "string" && effect.blendMode.toLocaleLowerCase("en") !== "alpha" && effect.blendMode.toLocaleLowerCase("en") !== "additive") diagnostics.push(diagnostic("error", "RWMOD_VISUAL_EFFECT_BLEND_UNKNOWN", `Effect ${section.name} 的 blendMode 未知`, { value: effect.blendMode }));
  if (typeof effect.drawType === "string" && effect.drawType.toLocaleLowerCase("en") !== "normal" && effect.drawType.toLocaleLowerCase("en") !== "displacement") diagnostics.push(diagnostic("error", "RWMOD_VISUAL_EFFECT_DRAWTYPE_UNKNOWN", `Effect ${section.name} 的 drawType 未知`, { value: effect.drawType }));
  if (typeof effect.priority === "string" && !["verylow", "low", "high", "veryhigh", "critical"].includes(effect.priority.toLocaleLowerCase("en"))) diagnostics.push(diagnostic("error", "RWMOD_VISUAL_EFFECT_PRIORITY_UNKNOWN", `Effect ${section.name} 的 priority 未知`, { value: effect.priority }));
  if (effect.trailEffectRate === undefined && trailRateTicks.raw === undefined) { effect.trailEffectRate = DEFAULT_TRAIL_RATE_TICKS / EFFECT_TICKS_PER_SECOND; effect.trailEffectRateTicks = DEFAULT_TRAIL_RATE_TICKS; }
  const totalFrames = typeof effect.totalFrames === "number" ? effect.totalFrames : undefined;
  const frameEnd = typeof effect.animateFrameEnd === "number" ? effect.animateFrameEnd : undefined;
  if (totalFrames !== undefined && totalFrames < 1) diagnostics.push(diagnostic("error", "RWMOD_VISUAL_EFFECT_FRAME_COUNT_INVALID", `Effect ${section.name} 的 total_frames 必须至少为 1`, { totalFrames }));
  if (totalFrames !== undefined && frameEnd !== undefined && frameEnd >= totalFrames) diagnostics.push(diagnostic("error", "RWMOD_VISUAL_EFFECT_FRAME_RANGE_INVALID", `Effect ${section.name} 的 animateFrameEnd 超过 total_frames`, { frameEnd, totalFrames }));
  return effect as EffectDefinition;
}

/** 解析一个或多个 `[effect_NAME]` 小节；不抛弃未知字段。 */
export function parseEffectDefinitions(source: string): EffectParseResult {
  const diagnostics: VisualDiagnostic[] = [];
  const sections = parseIniSections(source).filter((section) => /^effect(?:_|$)/iu.test(section.name));
  const merged = new Map<string, IniSection>();
  for (const section of sections) {
    const key = section.name.toLocaleLowerCase("en");
    const previous = merged.get(key);
    if (previous === undefined) merged.set(key, section);
    else merged.set(key, { name: previous.name, values: new Map([...previous.values, ...section.values]), entries: [...previous.entries, ...section.entries] });
  }
  const effects = [...merged.values()].map((section) => parseEffectSection(section, diagnostics));
  return { effects, diagnostics, rawSections: [...merged.values()].map((section) => section.name) };
}

/** 兼容直觉 API：只返回 Effect 定义数组；需要诊断时调用 parseEffectDefinitions。 */
export function parseEffectIni(source: string): readonly EffectDefinition[] {
  return parseEffectDefinitions(source).effects;
}

function seedNumber(seed: number | string | undefined, source: unknown): number {
  if (typeof seed === "number" && Number.isFinite(seed)) return Math.trunc(seed) >>> 0;
  const text = typeof seed === "string" ? seed : JSON.stringify(source) ?? "visual-effect";
  return createHash("sha256").update(text).digest().readUInt32BE(0);
}

function random(state: { value: number }): number {
  state.value = (Math.imul(state.value, 1_664_525) + 1_013_904_223) >>> 0;
  return state.value / 0x1_0000_0000;
}

function randomSigned(state: { value: number }, amount: number | undefined): number {
  return amount === undefined || !Number.isFinite(amount) || amount === 0 ? 0 : (random(state) * 2 - 1) * amount;
}

function randomAdd(state: { value: number }, amount: number | undefined): number {
  if (amount === undefined || !Number.isFinite(amount) || amount <= 0) return 0;
  return Math.floor(random(state) * (Math.floor(amount) + 1));
}

function randomIntegerSigned(state: { value: number }, amount: number | undefined): number {
  if (amount === undefined || !Number.isFinite(amount) || amount <= 0) return 0;
  const range = Math.floor(amount);
  return Math.floor(random(state) * (range * 2 + 1)) - range;
}

function numberField(definition: EffectDefinition, key: keyof EffectDefinition, fallback = 0): number {
  const value = definition[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function boolField(definition: EffectDefinition, key: keyof EffectDefinition, fallback = false): boolean {
  const value = definition[key];
  return typeof value === "boolean" ? value : fallback;
}

function normalizedDefinition(value: EffectDefinition): EffectDefinition {
  const lifeTicks = typeof value.lifeTicks === "number" && Number.isFinite(value.lifeTicks)
    ? Math.max(0, value.lifeTicks)
    : Math.max(0, numberField(value, "life", DEFAULT_LIFE_TICKS / EFFECT_TICKS_PER_SECOND) * EFFECT_TICKS_PER_SECOND);
  const lifeRandomTicks = typeof value.lifeRandomTicks === "number" && Number.isFinite(value.lifeRandomTicks)
    ? Math.abs(value.lifeRandomTicks)
    : Math.abs(numberField(value, "lifeRandom", 0) * EFFECT_TICKS_PER_SECOND);
  const trailRateTicks = typeof value.trailEffectRateTicks === "number" && Number.isFinite(value.trailEffectRateTicks)
    ? Math.max(1, value.trailEffectRateTicks)
    : Math.max(1, numberField(value, "trailEffectRate", DEFAULT_TRAIL_RATE_TICKS / EFFECT_TICKS_PER_SECOND) * EFFECT_TICKS_PER_SECOND);
  return {
    ...value,
    life: lifeTicks / EFFECT_TICKS_PER_SECOND,
    lifeTicks,
    lifeRandom: lifeRandomTicks / EFFECT_TICKS_PER_SECOND,
    lifeRandomTicks,
    trailEffectRate: trailRateTicks / EFFECT_TICKS_PER_SECOND,
    trailEffectRateTicks: trailRateTicks,
    ...(value.spawn === undefined ? {} : { spawn: value.spawn.map((item) => ({ ...item, at: normalizeTime(typeof item.at === "number" && Number.isFinite(item.at) ? item.at : 0) })) }),
  };
}

const LOGIC_BOOLEAN_EFFECT_FIELDS = [
  "spawnChance",
  "createWhenOffscreen",
  "createWhenZoomedOut",
  "createWhenOverLiquid",
  "createWhenOverLand",
  "showInFog",
  "attachedToUnit",
  "liveAfterAttachedDies",
  "alwaysStartDirAtZero",
  "alwayStartDirAtZero",
  "atmospheric",
  "physics",
  "shadow",
  "drawUnderUnits",
  "fadeOut",
  "animateFramePingPong",
  "animateFrameLooping",
] as const satisfies readonly (keyof EffectDefinition)[];

export function effectLogicBooleanExpressions(effects: readonly EffectDefinition[]): readonly Readonly<{ effect: string; key: string; expression: string }>[] {
  return effects.flatMap((effect) => LOGIC_BOOLEAN_EFFECT_FIELDS.flatMap((key) => typeof effect[key] === "string" ? [{ effect: effect.name, key, expression: effect[key] }] : []));
}

function applyLogicBooleanOverrides(
  definition: EffectDefinition,
  overrides: Readonly<Record<string, boolean>> | undefined,
  diagnostics: VisualDiagnostic[],
): EffectDefinition {
  if (overrides === undefined) return definition;
  const result = { ...definition } as Record<string, unknown>;
  for (const key of LOGIC_BOOLEAN_EFFECT_FIELDS) {
    const expression = result[key];
    if (typeof expression !== "string" || overrides[expression] === undefined) continue;
    const value = overrides[expression];
    result[key] = key === "spawnChance" ? (value ? 1 : 0) : value;
    diagnostics.push(diagnostic("info", "RWMOD_VISUAL_EFFECT_LOGICBOOLEAN_OVERRIDE", `Effect ${definition.name} 的 ${key} 使用本次预览覆盖值`, { key, expression, value }));
  }
  return result as unknown as EffectDefinition;
}

function normalizedSpawn(value: readonly EffectSpawn[] | undefined, trigger: NonNullable<EffectSpawn["trigger"]>, at: number): readonly EffectSpawn[] {
  return (value ?? []).map((item) => {
    const itemAt = typeof item.at === "number" && Number.isFinite(item.at) ? item.at : 0;
    const identifier = parseEffectIdentifier(item.effect, item.scope ?? "auto");
    return { ...item, effect: identifier.name, scope: identifier.scope, at: normalizeTime(itemAt + at), ...(item.trigger === undefined ? { trigger } : { trigger: item.trigger }) };
  });
}

interface RuntimeInstance {
  readonly index: number;
  readonly definition: EffectDefinition;
  readonly depth: number;
  readonly name: string;
  readonly parent?: string;
  readonly parentIndex?: number;
  readonly trigger?: EffectSpawn["trigger"];
  readonly startTick: number;
  readonly activeStartTick: number;
  readonly endTick: number;
  readonly lifeTicks: number;
  readonly x: number;
  readonly y: number;
  readonly h: number;
  readonly velocityX: number;
  readonly velocityY: number;
  readonly velocityH: number;
  readonly rotation: number;
  readonly rotationSpeed: number;
  readonly alpha: number;
  readonly scaleFrom: number;
  readonly scaleTo: number;
  readonly scaleXFrom: number;
  readonly scaleXTo: number;
  readonly scaleYFrom: number;
  readonly scaleYTo: number;
  readonly frameStart: number;
  readonly frameEnd: number;
  readonly frameSpeed: number;
}

interface PendingInstance {
  readonly name: string;
  readonly depth: number;
  readonly startTick: number;
  readonly parent?: string;
  readonly parentIndex?: number;
  readonly trigger?: EffectSpawn["trigger"];
  readonly count: number;
  readonly chance?: number;
  readonly recursionLimit?: number;
}

function tickFromSeconds(value: number): number {
  return Math.max(0, Math.round(value * EFFECT_TICKS_PER_SECOND));
}

function usesFixedStep(options: EffectSimulationOptions): boolean {
  // 默认固定 1/60；显式传入旧版 timeStep 时仍保留其采样兼容性。
  return options.fixedStep ?? options.timeStep === undefined;
}

function spawnChance(definition: EffectDefinition, override: number | undefined): number | undefined {
  const value = override ?? definition.spawnChance;
  if (value === undefined) return 1;
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(1, value));
}

function chainSpawns(definition: EffectDefinition): readonly EffectSpawn[] {
  return [
    ...normalizedSpawn(definition.alsoEmitEffects, "create", 0),
    ...normalizedSpawn(definition.spawn, "time", 0),
  ];
}

function reportDynamicSpawnParameters(definition: EffectDefinition, diagnostics: VisualDiagnostic[]): void {
  const chains = [
    ...normalizedSpawn(definition.alsoEmitEffects, "create", 0),
    ...normalizedSpawn(definition.alsoEmitEffectsOnDeath, "death", 0),
    ...normalizedSpawn(definition.ifSpawnFailsEmitEffects, "failure", 0),
    ...normalizedSpawn(definition.trailEffect, "trail", 0),
    ...normalizedSpawn(definition.spawn, "time", 0),
  ];
  for (const spawn of chains) {
    for (const [key, value] of Object.entries(spawn.rawParameters ?? {})) {
      const normalized = key.toLocaleLowerCase("en");
      if (!(normalized === "at" || normalized === "offsettime" || normalized === "spawnchance" || normalized === "chance" || normalized === "trigger")) continue;
      diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_EFFECT_SPAWN_PARAMETER_UNKNOWN", `Effect ${definition.name} 的链参数 ${key} 无法静态求值，预览使用默认值`, { effect: definition.name, key, value, raw: spawn.raw }));
    }
  }
}

function frameAt(definition: EffectDefinition, ageSeconds: number, speedOverride?: number, startOverride?: number, endOverride?: number): number {
  const start = Math.trunc(startOverride ?? numberField(definition, "animateFrameStart", numberField(definition, "frameIndex", 0)));
  const end = Math.trunc(endOverride ?? numberField(definition, "animateFrameEnd", start));
  if (end <= start) return Math.max(0, startOverride === undefined ? Math.trunc(numberField(definition, "frameIndex", start)) : start);
  const speed = Math.max(0, speedOverride ?? numberField(definition, "animateFrameSpeed", numberField(definition, "animateFrameSpeedTicks", 0.5)));
  if (speed <= 0) return start;
  const span = end - start + 1;
  const index = Math.floor(ageSeconds * EFFECT_TICKS_PER_SECOND * speed);
  if (boolField(definition, "animateFramePingPong")) {
    const period = Math.max(1, span * 2 - 2);
    const phase = index % period;
    return start + (phase < span ? phase : period - phase);
  }
  if (boolField(definition, "animateFrameLooping")) return start + (index % span);
  return Math.min(end, start + index);
}

/** 计算单个 Effect 在给定秒数的静态姿态；不执行生成链。 */
export function effectFrameAt(definition: EffectDefinition, time: number): Readonly<{
  readonly time: number;
  readonly age: number;
  readonly active: boolean;
  readonly alpha: number;
  readonly scale: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly frame: number;
}> {
  const normalized = normalizedDefinition(definition);
  const target = Math.max(0, Number.isFinite(time) ? time : 0);
  const delay = numberField(normalized, "delayedStartTimer", 0);
  const life = numberField(normalized, "life", DEFAULT_LIFE_TICKS / EFFECT_TICKS_PER_SECOND);
  const age = target - delay;
  const active = age >= 0 && age <= life;
  const progress = life <= 0 ? 1 : Math.max(0, Math.min(1, age / life));
  const fadeIn = numberField(normalized, "fadeInTime", 0);
  const fadeInAlpha = fadeIn <= 0 ? 1 : Math.max(0, Math.min(1, age / fadeIn));
  const fadeOut = boolField(normalized, "fadeOut", true) ? Math.max(0, 1 - progress) : 1;
  const alpha = Math.max(0, Math.min(1, numberField(normalized, "alpha", 1) * fadeInAlpha * fadeOut));
  const scaleFrom = numberField(normalized, "scaleFrom", 1);
  const scaleTo = numberField(normalized, "scaleTo", scaleFrom);
  const scaleXFrom = numberField(normalized, "scaleXFrom", scaleFrom);
  const scaleXTo = numberField(normalized, "scaleXTo", scaleTo);
  const scaleYFrom = numberField(normalized, "scaleYFrom", scaleFrom);
  const scaleYTo = numberField(normalized, "scaleYTo", scaleTo);
  return {
    time: normalizeTime(target), age: normalizeTime(Math.max(0, age)), active,
    alpha: active ? alpha : 0,
    scale: scaleFrom + (scaleTo - scaleFrom) * progress,
    scaleX: scaleXFrom + (scaleXTo - scaleXFrom) * progress,
    scaleY: scaleYFrom + (scaleYTo - scaleYFrom) * progress,
    frame: frameAt(normalized, Math.max(0, age)),
  };
}

interface BuildResult {
  readonly instances: readonly RuntimeInstance[];
  readonly events: readonly EffectEvent[];
  readonly diagnostics: readonly VisualDiagnostic[];
  readonly seed: number;
  readonly duration: number;
  readonly naturalDuration: number;
  readonly ticks: number;
  readonly scenario: typeof EFFECT_PREVIEW_SCENARIOS[number];
}

function buildInstances(input: EffectSimulationInput, options: EffectSimulationOptions): BuildResult {
  const diagnostics: VisualDiagnostic[] = [];
  const scenario = scenarioDefinition(options.scenario);
  diagnostics.push(diagnostic("info", "RWMOD_VISUAL_EFFECT_SCENARIO_ASSUMPTION", `Effect 使用“${scenario.label}”预览假设；不代表真实引擎状态`, { scenario: scenario.id, assumptions: scenario.assumptions }));
  const autoDuration = options.duration === "auto";
  const requestedDuration = autoDuration ? VISUAL_LIMITS.maxDurationSeconds : options.duration ?? VISUAL_LIMITS.maxDurationSeconds;
  if (!(Number.isFinite(requestedDuration) && requestedDuration >= 0)) throw new Error("Effect duration 必须是非负有限数");
  const duration = Math.min(VISUAL_LIMITS.maxDurationSeconds, Math.max(0, requestedDuration));
  if (requestedDuration > VISUAL_LIMITS.maxDurationSeconds) diagnostics.push(diagnostic("error", "RWMOD_VISUAL_EFFECT_DURATION_LIMIT", `Effect 时长超过 ${VISUAL_LIMITS.maxDurationSeconds}s，已截断`));
  const requestedDepth = options.maxDepth ?? VISUAL_LIMITS.maxEffectDepth;
  const requestedParticles = options.maxParticles ?? VISUAL_LIMITS.maxParticles;
  if (!Number.isInteger(requestedDepth) || requestedDepth < 0) throw new Error("Effect maxDepth 必须是非负整数");
  if (!Number.isInteger(requestedParticles) || requestedParticles < 1) throw new Error("Effect maxParticles 必须是正整数");
  const maxDepth = Math.min(VISUAL_LIMITS.maxEffectDepth, requestedDepth);
  const maxParticles = Math.min(VISUAL_LIMITS.maxParticles, requestedParticles);
  if (requestedDepth > maxDepth) diagnostics.push(diagnostic("error", "RWMOD_VISUAL_EFFECT_DEPTH_LIMIT", `Effect 递归深度超过 ${maxDepth}，已截断`));
  if (requestedParticles > maxParticles) diagnostics.push(diagnostic("error", "RWMOD_VISUAL_EFFECT_PARTICLE_LIMIT", `粒子数上限为 ${maxParticles}，已截断`));
  const requestedStep = options.timeStep ?? EFFECT_STEP_SECONDS;
  if (!(Number.isFinite(requestedStep) && requestedStep > 0 && requestedStep <= 1)) throw new Error("Effect timeStep 必须在 (0,1] 秒");
  if (usesFixedStep(options) && Math.abs(requestedStep - EFFECT_STEP_SECONDS) > 1e-9) diagnostics.push(diagnostic("info", "RWMOD_VISUAL_EFFECT_STEP_FIXED", "Effect 生命周期按固定 1/60s 计算；timeStep 仅用于输出采样"));
  const byName = new Map<string, EffectDefinition>();
  const builtinAliases: { readonly key: string; readonly definition: EffectDefinition }[] = [];
  for (const raw of input.effects) {
    if (typeof raw?.name !== "string" || raw.name.trim().length === 0) {
      diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_EFFECT_NAME_INVALID", "忽略没有 name 的 Effect 定义"));
      continue;
    }
    const normalized = applyLogicBooleanOverrides(normalizedDefinition(raw), options.logicBooleanOverrides, diagnostics);
    reportDynamicSpawnParameters(normalized, diagnostics);
    if (typeof normalized.spawnChance === "string") diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_EFFECT_LOGICBOOLEAN_UNKNOWN", `Effect ${normalized.name} 的 spawnChance 无法静态求值`, { expression: normalized.spawnChance }));
    for (const key of ["attachedToUnit", "liveAfterAttachedDies", "fadeOut", "physics", "atmospheric"] as const) {
      if (typeof normalized[key] === "string") diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_EFFECT_LOGICBOOLEAN_UNKNOWN", `Effect ${normalized.name} 的 ${key} 保留动态条件`, { expression: normalized[key] }));
    }
    const rawKeys = new Set(Object.keys(normalized.raw ?? {}).map((key) => key.toLocaleLowerCase("en")));
    const runtimeFields = ["createwhenoffscreen", "createwhenzoomedout", "createwhenoverliquid", "createwhenoverland", "showinfog", "attachedtounit", "liveafterattacheddies", "priority"].filter((key) => rawKeys.has(key));
    if (runtimeFields.length > 0) diagnostics.push(diagnostic("info", "RWMOD_VISUAL_EFFECT_RUNTIME_CONTEXT_UNKNOWN", `Effect ${normalized.name} 的运行环境字段按“${scenario.label}”预览假设处理；动态表达式仍未知`, { fields: runtimeFields, scenario: scenario.id }));
    if (String(normalized.drawType).toLocaleLowerCase("en") === "displacement") diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_EFFECT_DISPLACEMENT_UNSUPPORTED", `Effect ${normalized.name} 的 displacement 仅显示普通图像，未复刻位移扭曲`));
    if (boolField(normalized, "atmospheric")) diagnostics.push(diagnostic("info", "RWMOD_VISUAL_EFFECT_ATMOSPHERIC_APPROXIMATED", `Effect ${normalized.name} 使用阻力近似，未复刻引擎随机扰动`));
    if (boolField(normalized, "physics")) diagnostics.push(diagnostic("info", "RWMOD_VISUAL_EFFECT_PHYSICS_APPROXIMATED", `Effect ${normalized.name} 使用闭式重力近似，未复刻地面碰撞与反弹`));
    if (typeof normalized.imageShadow === "string" || boolField(normalized, "shadow")) diagnostics.push(diagnostic("info", "RWMOD_VISUAL_EFFECT_SHADOW_APPROXIMATED", `Effect ${normalized.name} 的阴影按地面投影近似绘制`));
    if (numberField(normalized, "teamColorRatio", 0) > 0) diagnostics.push(diagnostic("info", "RWMOD_VISUAL_EFFECT_TEAM_COLOR_APPROXIMATED", `Effect ${normalized.name} 的队伍色使用可调预览色近似`));
    if (normalized.renderExtensionId !== undefined || normalized.renderExtensionVariant !== undefined) diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_EFFECT_RENDER_EXTENSION_UNSUPPORTED", `Effect ${normalized.name} 的渲染扩展未在静态预览中执行`));
    const identifier = parseEffectIdentifier(raw.name, raw.source === "builtin" ? "builtin" : "auto");
    const key = effectLookupKey(identifier.name, identifier.scope);
    byName.set(key, normalized);
    if (raw.source === "builtin") builtinAliases.push({ key: identifier.name.toLocaleLowerCase("en"), definition: normalized });
  }
  for (const alias of builtinAliases) if (!byName.has(alias.key)) byName.set(alias.key, alias.definition);
  const seed = seedNumber(options.seed, input);
  const state = { value: seed };
  const totalTicks = tickFromSeconds(duration);
  const root = input.root === undefined ? [...byName.keys()][0] : effectLookupKey(input.root);
  const queue: PendingInstance[] = root === undefined ? [] : [{ name: root, depth: 0, startTick: 0, count: 1 }];
  const instances: RuntimeInstance[] = [];
  const events: EffectEvent[] = [];
  let nextIndex = 0;
  const enqueue = (spawn: EffectSpawn, parent: RuntimeInstance | undefined, baseTick: number, depth: number): void => {
    const name = effectLookupKey(spawn.effect, spawn.scope ?? "auto");
    if (name.length === 0) return;
    const count = Math.max(1, Math.floor(spawn.count ?? 1));
    const startTick = baseTick + tickFromSeconds(Math.max(0, typeof spawn.at === "number" && Number.isFinite(spawn.at) ? spawn.at : 0));
    queue.push({ name, depth, startTick, count, ...(parent === undefined ? {} : { parent: parent.name, parentIndex: parent.index }), ...(spawn.trigger === undefined ? {} : { trigger: spawn.trigger }), ...(spawn.chance === undefined ? {} : { chance: spawn.chance }), ...(spawn.recursionLimit === undefined ? {} : { recursionLimit: spawn.recursionLimit }) });
  };
  while (queue.length > 0 && instances.length < maxParticles) {
    const pending = queue.shift()!;
    if (pending.startTick > totalTicks) {
      events.push({ kind: "diagnostic", time: normalizeTime(totalTicks / EFFECT_TICKS_PER_SECOND), effect: pending.name, depth: pending.depth, ...(pending.parent === undefined ? {} : { parent: pending.parent }), ...(pending.parentIndex === undefined ? {} : { parentInstance: pending.parentIndex }), ...(pending.trigger === undefined ? {} : { trigger: pending.trigger }), reason: "超过预览时长" });
      continue;
    }
    const definition = byName.get(pending.name);
    if (definition === undefined) {
      diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_EFFECT_UNKNOWN", `找不到 Effect：${pending.name}`, { effect: pending.name }));
      continue;
    }
    if (pending.depth > maxDepth || (pending.recursionLimit !== undefined && pending.depth > pending.recursionLimit)) {
      diagnostics.push(diagnostic("error", "RWMOD_VISUAL_EFFECT_DEPTH_LIMIT", `Effect 递归深度超过 ${maxDepth}`, { effect: pending.name, depth: pending.depth }));
      events.push({ kind: "diagnostic", time: normalizeTime(pending.startTick / EFFECT_TICKS_PER_SECOND), effect: pending.name, depth: pending.depth, ...(pending.parent === undefined ? {} : { parent: pending.parent }), ...(pending.parentIndex === undefined ? {} : { parentInstance: pending.parentIndex }), ...(pending.trigger === undefined ? {} : { trigger: pending.trigger }), reason: pending.recursionLimit !== undefined && pending.depth > pending.recursionLimit ? `超过递归限制 ${pending.recursionLimit}` : `超过最大深度 ${maxDepth}` });
      continue;
    }
    const scenarioReason = scenarioBlockReason(definition, scenario.id);
    if (scenarioReason !== undefined) {
      const reason = `场景假设阻止：${scenarioReason}`;
      diagnostics.push(diagnostic("info", "RWMOD_VISUAL_EFFECT_SCENARIO_BLOCKED", `Effect ${definition.name} 在“${scenario.label}”预览中不创建`, { effect: definition.name, scenario: scenario.id, reason: scenarioReason }));
      events.push({ kind: "diagnostic", time: normalizeTime(pending.startTick / EFFECT_TICKS_PER_SECOND), effect: pending.name, depth: pending.depth, ...(pending.parent === undefined ? {} : { parent: pending.parent }), ...(pending.parentIndex === undefined ? {} : { parentInstance: pending.parentIndex }), ...(pending.trigger === undefined ? {} : { trigger: pending.trigger }), reason });
      continue;
    }
    let countIndex = 0;
    for (; countIndex < pending.count && instances.length < maxParticles; countIndex += 1) {
      const chance = spawnChance(definition, pending.chance);
      const roll = chance !== undefined && chance < 1 ? random(state) : undefined;
      if (roll !== undefined && roll >= chance!) {
        events.push({ kind: "chain", time: normalizeTime(pending.startTick / EFFECT_TICKS_PER_SECOND), effect: pending.name, depth: pending.depth, ...(pending.parent === undefined ? {} : { parent: pending.parent }), ...(pending.parentIndex === undefined ? {} : { parentInstance: pending.parentIndex }), trigger: "failure", chance: chance!, roll, reason: "概率判定失败" });
        for (const fallback of normalizedSpawn(definition.ifSpawnFailsEmitEffects, "failure", 0)) {
          if (pending.depth + 1 <= maxDepth) {
            const name = effectLookupKey(fallback.effect, fallback.scope ?? "auto");
            queue.push({ name, depth: pending.depth + 1, startTick: pending.startTick + tickFromSeconds(Math.max(0, fallback.at)), count: Math.max(1, Math.floor(fallback.count ?? 1)), parent: pending.name, ...(pending.parentIndex === undefined ? {} : { parentIndex: pending.parentIndex }), trigger: "failure", ...(fallback.chance === undefined ? {} : { chance: fallback.chance }), ...(fallback.recursionLimit === undefined ? {} : { recursionLimit: fallback.recursionLimit }) });
          }
          else diagnostics.push(diagnostic("error", "RWMOD_VISUAL_EFFECT_DEPTH_LIMIT", `失败替代链超过 ${maxDepth}`, { effect: fallback.effect }));
        }
        continue;
      }
      let lifeTicks = Math.max(0, Math.round(numberField(definition, "lifeTicks", DEFAULT_LIFE_TICKS) + randomSigned(state, numberField(definition, "lifeRandomTicks", 0))));
      const animationStart = Math.trunc(numberField(definition, "animateFrameStart", numberField(definition, "frameIndex", 0)));
      const animationEnd = Math.trunc(numberField(definition, "animateFrameEnd", animationStart));
      const animationSpeedTicks = Math.max(0, numberField(definition, "animateFrameSpeedTicks", numberField(definition, "animateFrameSpeed", 0.5)));
      if (animationEnd > animationStart && animationSpeedTicks > 0 && !boolField(definition, "animateFrameLooping")) {
        const frameCount = boolField(definition, "animateFramePingPong") ? Math.max(1, (animationEnd - animationStart + 1) * 2 - 2) : animationEnd - animationStart + 1;
        lifeTicks = Math.min(lifeTicks, Math.max(1, Math.ceil(frameCount / animationSpeedTicks)));
      }
      const delayTicks = Math.max(0, Math.round(numberField(definition, "delayedStartTimerTicks", numberField(definition, "delayedStartTimer", 0) * EFFECT_TICKS_PER_SECOND) + randomSigned(state, numberField(definition, "delayedStartTimerRandomTicks", numberField(definition, "delayedStartTimerRandom", 0) * EFFECT_TICKS_PER_SECOND))));
      const baseAngle = numberField(definition, "dirOffset", 0) + randomSigned(state, numberField(definition, "dirOffsetRandom", 0)) + numberField(definition, "pivotOffset", 0) + randomSigned(state, numberField(definition, "pivotOffsetRandom", 0));
      const relativeX = numberField(definition, "xOffsetRelative", 0) + randomSigned(state, numberField(definition, "xOffsetRelativeRandom", 0));
      const relativeY = numberField(definition, "yOffsetRelative", 0) + randomSigned(state, numberField(definition, "yOffsetRelativeRandom", 0));
      const radians = baseAngle * Math.PI / 180;
      const x = numberField(definition, "xOffsetAbsolute", 0) + randomSigned(state, numberField(definition, "xOffsetAbsoluteRandom", 0)) + Math.cos(radians) * relativeY - Math.sin(radians) * relativeX;
      const y = numberField(definition, "yOffsetAbsolute", 0) + randomSigned(state, numberField(definition, "yOffsetAbsoluteRandom", 0)) + Math.sin(radians) * relativeY + Math.cos(radians) * relativeX;
      const relativeVelocityX = numberField(definition, "xSpeedRelative", 0) + randomSigned(state, numberField(definition, "xSpeedRelativeRandom", 0));
      const relativeVelocityY = numberField(definition, "ySpeedRelative", 0) + randomSigned(state, numberField(definition, "ySpeedRelativeRandom", 0));
      const velocityX = numberField(definition, "xSpeedAbsolute", 0) + randomSigned(state, numberField(definition, "xSpeedAbsoluteRandom", 0)) + Math.cos(radians) * relativeVelocityY - Math.sin(radians) * relativeVelocityX;
      const velocityY = numberField(definition, "ySpeedAbsolute", 0) + randomSigned(state, numberField(definition, "ySpeedAbsoluteRandom", 0)) + Math.sin(radians) * relativeVelocityY + Math.cos(radians) * relativeVelocityX;
      const frameBaseStart = Math.trunc(numberField(definition, "animateFrameStart", numberField(definition, "frameIndex", 0)));
      const frameBaseEnd = Math.trunc(numberField(definition, "animateFrameEnd", frameBaseStart));
      const frameStart = frameBaseStart
        + randomIntegerSigned(state, Math.abs(numberField(definition, "frameIndexRandom", 0)))
        + randomAdd(state, Math.abs(numberField(definition, "animateFrameStartRandomAdd", 0)));
      const instance: RuntimeInstance = {
        index: nextIndex++, definition, depth: pending.depth, name: definition.source === "builtin" ? `BUILTIN:${definition.name}` : definition.name, ...(pending.parent === undefined ? {} : { parent: pending.parent }), ...(pending.parentIndex === undefined ? {} : { parentIndex: pending.parentIndex }), ...(pending.trigger === undefined ? {} : { trigger: pending.trigger }),
        startTick: pending.startTick, activeStartTick: pending.startTick + delayTicks, endTick: pending.startTick + delayTicks + lifeTicks, lifeTicks,
        x, y, h: numberField(definition, "hOffset", 0) + randomSigned(state, numberField(definition, "hOffsetRandom", 0)), velocityX, velocityY,
        velocityH: numberField(definition, "hSpeed", 0) + randomSigned(state, numberField(definition, "hSpeedRandom", 0)), rotation: boolField(definition, "alwayStartDirAtZero") || boolField(definition, "alwaysStartDirAtZero") ? 0 : baseAngle,
        rotationSpeed: numberField(definition, "dirSpeed", 0) + randomSigned(state, numberField(definition, "dirSpeedRandom", 0)), alpha: Math.max(0, numberField(definition, "alpha", 1)),
        scaleFrom: numberField(definition, "scaleFrom", 1), scaleTo: numberField(definition, "scaleTo", numberField(definition, "scaleFrom", 1)), scaleXFrom: numberField(definition, "scaleXFrom", numberField(definition, "scaleFrom", 1)), scaleXTo: numberField(definition, "scaleXTo", numberField(definition, "scaleTo", 1)), scaleYFrom: numberField(definition, "scaleYFrom", numberField(definition, "scaleFrom", 1)), scaleYTo: numberField(definition, "scaleYTo", numberField(definition, "scaleTo", 1)),
        frameStart: Math.max(0, frameStart), frameEnd: Math.max(Math.max(0, frameStart), frameBaseEnd), frameSpeed: Math.max(0, numberField(definition, "animateFrameSpeed", 0.5) + randomSigned(state, numberField(definition, "animateFrameSpeedRandom", 0))),
      };
      instances.push(instance);
      events.push({ kind: "spawn", time: normalizeTime(instance.startTick / EFFECT_TICKS_PER_SECOND), effect: instance.name, depth: instance.depth, instance: instance.index, ...(instance.parent === undefined ? {} : { parent: instance.parent }), ...(instance.parentIndex === undefined ? {} : { parentInstance: instance.parentIndex }), ...(instance.trigger === undefined ? {} : { trigger: instance.trigger }), ...(chance === undefined ? {} : { chance }), ...(roll === undefined ? {} : { roll }) });
      if (pending.startTick <= totalTicks) {
        for (const child of chainSpawns(definition)) {
          if (pending.depth + 1 <= maxDepth) enqueue(child, instance, instance.startTick, pending.depth + 1);
          else diagnostics.push(diagnostic("error", "RWMOD_VISUAL_EFFECT_DEPTH_LIMIT", `Effect 生成链超过 ${maxDepth}`, { effect: child.effect, parent: instance.name }));
        }
        for (const child of normalizedSpawn(definition.alsoEmitEffectsOnDeath, "death", 0)) {
          if (pending.depth + 1 <= maxDepth) enqueue(child, instance, instance.endTick, pending.depth + 1);
          else diagnostics.push(diagnostic("error", "RWMOD_VISUAL_EFFECT_DEPTH_LIMIT", `Effect 死亡链超过 ${maxDepth}`, { effect: child.effect, parent: instance.name }));
        }
        const trailRate = Math.max(1, Math.round(numberField(definition, "trailEffectRateTicks", numberField(definition, "trailEffectRate", DEFAULT_TRAIL_RATE_TICKS / EFFECT_TICKS_PER_SECOND) * EFFECT_TICKS_PER_SECOND)));
        if ((definition.trailEffect?.length ?? 0) > 0) {
          for (let tick = instance.activeStartTick + trailRate; tick < instance.endTick && tick <= totalTicks; tick += trailRate) {
            for (const child of normalizedSpawn(definition.trailEffect, "trail", 0)) {
              if (pending.depth + 1 <= maxDepth) enqueue(child, instance, tick, pending.depth + 1);
              else diagnostics.push(diagnostic("error", "RWMOD_VISUAL_EFFECT_DEPTH_LIMIT", `Effect trail 链超过 ${maxDepth}`, { effect: child.effect, parent: instance.name }));
            }
          }
        }
      }
    }
    if (countIndex < pending.count) queue.unshift({ ...pending, count: pending.count - countIndex });
  }
  if (instances.length >= maxParticles && queue.length > 0) {
    diagnostics.push(diagnostic("error", "RWMOD_VISUAL_EFFECT_PARTICLE_LIMIT", `粒子数超过 ${maxParticles}`, { queued: queue.length }));
    const pending = queue[0]!;
    events.push({ kind: "diagnostic", time: normalizeTime(Math.min(totalTicks, pending.startTick) / EFFECT_TICKS_PER_SECOND), effect: pending.name, depth: pending.depth, ...(pending.parent === undefined ? {} : { parent: pending.parent }), ...(pending.parentIndex === undefined ? {} : { parentInstance: pending.parentIndex }), ...(pending.trigger === undefined ? {} : { trigger: pending.trigger }), reason: `达到粒子上限 ${maxParticles}，另有 ${queue.length} 项被截断` });
  }
  for (const instance of instances) if (instance.endTick <= totalTicks) events.push({ kind: "despawn", time: normalizeTime(instance.endTick / EFFECT_TICKS_PER_SECOND), effect: instance.name, depth: instance.depth, instance: instance.index, ...(instance.parent === undefined ? {} : { parent: instance.parent }), ...(instance.parentIndex === undefined ? {} : { parentInstance: instance.parentIndex }) });
  const eventRank = { spawn: 0, chain: 1, diagnostic: 2, despawn: 3 } as const;
  events.sort((left, right) => left.time - right.time || eventRank[left.kind] - eventRank[right.kind]);
  const naturalTicks = Math.min(totalTicks, instances.reduce((latest, instance) => Math.max(latest, instance.endTick), 0));
  const naturalDuration = normalizeTime(naturalTicks / EFFECT_TICKS_PER_SECOND);
  return { instances, events, diagnostics, seed, duration: autoDuration ? naturalDuration : duration, naturalDuration, ticks: autoDuration ? naturalTicks : totalTicks, scenario };
}

function particleAt(instance: RuntimeInstance, tick: number): EffectParticle | undefined {
  if (tick < instance.activeStartTick || tick > instance.endTick) return undefined;
  const ageTicks = Math.max(0, tick - instance.activeStartTick);
  const age = ageTicks / EFFECT_TICKS_PER_SECOND;
  const life = instance.lifeTicks / EFFECT_TICKS_PER_SECOND;
  const progress = instance.lifeTicks <= 0 ? 1 : Math.max(0, Math.min(1, ageTicks / instance.lifeTicks));
  const fadeInTicks = Math.max(0, Math.round(numberField(instance.definition, "fadeInTimeTicks", numberField(instance.definition, "fadeInTime", 0) * EFFECT_TICKS_PER_SECOND)));
  const fadeIn = fadeInTicks <= 0 ? 1 : Math.min(1, ageTicks / fadeInTicks);
  const fadeOut = boolField(instance.definition, "fadeOut", true) ? 1 - progress : 1;
  const alpha = Math.max(0, Math.min(1, instance.alpha * fadeIn * fadeOut));
  const scale = instance.scaleFrom + (instance.scaleTo - instance.scaleFrom) * progress;
  const scaleX = instance.scaleXFrom + (instance.scaleXTo - instance.scaleXFrom) * progress;
  const scaleY = instance.scaleYFrom + (instance.scaleYTo - instance.scaleYFrom) * progress;
  const frame = frameAt(instance.definition, age, instance.frameSpeed, instance.frameStart, instance.frameEnd);
  const gravity = Math.max(0, numberField(instance.definition, "physicsGravity", 1));
  // ponytail: 2D 预览用闭式重力近似；需要逐 tick 碰撞/反弹时再接入引擎高度积分器。
  const height = boolField(instance.definition, "physics")
    ? Math.max(0, instance.h + instance.velocityH * ageTicks - gravity * ageTicks * Math.max(0, ageTicks - 1) / 2)
    : instance.h + instance.velocityH * ageTicks;
  const travelTicks = boolField(instance.definition, "atmospheric") ? (1 - Math.pow(0.97, ageTicks)) / 0.03 : ageTicks;
  return {
    index: instance.index, time: normalizeTime(tick / EFFECT_TICKS_PER_SECOND), x: instance.x + instance.velocityX * travelTicks, y: instance.y + instance.velocityY * travelTicks,
    height,
    rotation: instance.rotation + instance.rotationSpeed * ageTicks, alpha, effect: instance.name, depth: instance.depth,
    age: normalizeTime(age), life: normalizeTime(life), endTime: normalizeTime(instance.endTick / EFFECT_TICKS_PER_SECOND), frame,
    scale, scaleX, scaleY, visible: alpha > 0, ...(typeof instance.definition.image === "string" ? { image: instance.definition.image } : {}), ...(typeof instance.definition.imageShadow === "string" ? { imageShadow: instance.definition.imageShadow } : {}), shadow: boolField(instance.definition, "shadow") || typeof instance.definition.imageShadow === "string", imageAnchorY: numberField(instance.definition, "imageAnchorY", 0.5), drawLayer: boolField(instance.definition, "drawUnderUnits") ? 1 : 2,
    ...(typeof instance.definition.drawType === "string" ? { drawType: instance.definition.drawType } : {}),
    ...(typeof instance.definition.blendMode === "string" ? { blendMode: instance.definition.blendMode } : {}),
    ...(typeof instance.definition.color === "string" || typeof instance.definition.color === "number" ? { color: instance.definition.color } : {}),
    ...(typeof instance.definition.teamColorRatio === "number" ? { teamColorRatio: instance.definition.teamColorRatio } : {}),
  };
}

function trajectoryBounds(build: BuildResult): NonNullable<EffectSimulationResult["bounds"]> {
  return build.instances.reduce((bounds, instance) => {
    if (instance.activeStartTick > build.ticks) return bounds;
    const ageTicks = Math.max(0, Math.min(instance.endTick, build.ticks) - instance.activeStartTick);
    const travel = boolField(instance.definition, "atmospheric") ? (1 - Math.pow(0.97, ageTicks)) / 0.03 : ageTicks;
    const endX = instance.x + instance.velocityX * travel;
    const endY = instance.y + instance.velocityY * travel;
    const gravity = Math.max(0, numberField(instance.definition, "physicsGravity", 1));
    const heightAt = (tick: number): number => boolField(instance.definition, "physics")
      ? Math.max(0, instance.h + instance.velocityH * tick - gravity * tick * Math.max(0, tick - 1) / 2)
      : instance.h + instance.velocityH * tick;
    const heightTicks = [0, ageTicks];
    if (boolField(instance.definition, "physics") && gravity > 0) {
      const peak = instance.velocityH / gravity + 0.5;
      heightTicks.push(Math.max(0, Math.min(ageTicks, Math.floor(peak))), Math.max(0, Math.min(ageTicks, Math.ceil(peak))));
    }
    const heights = heightTicks.map(heightAt);
    const minGroundY = Math.min(instance.y, endY);
    const maxGroundY = Math.max(instance.y, endY);
    return {
      minX: Math.min(bounds.minX, instance.x, endX),
      minY: Math.min(bounds.minY, minGroundY, minGroundY + Math.min(...heights)),
      maxX: Math.max(bounds.maxX, instance.x, endX),
      maxY: Math.max(bounds.maxY, maxGroundY, maxGroundY + Math.max(...heights)),
    };
  }, { minX: 0, minY: 0, maxX: 0, maxY: 0 });
}

export interface EffectImageMetrics {
  readonly image?: Readonly<{ readonly width: number; readonly height: number }>;
  readonly shadow?: Readonly<{ readonly width: number; readonly height: number }>;
  readonly frameWidth?: number | null;
  readonly frameHeight?: number | null;
  readonly totalFrames?: number | null;
}

/** 用同一份轨迹和贴图尺寸为 GUI、CLI、MCP 与故事板生成取景元数据。 */
export function withEffectSceneMetadata(
  result: EffectSimulationResult,
  definitions: readonly EffectDefinition[],
  images: Readonly<Record<string, EffectImageMetrics>> = {},
): EffectSimulationResult {
  const definitionByName = new Map(definitions.map((item) => [`${item.source === "builtin" ? "builtin:" : ""}${item.name}`.toLocaleLowerCase("en"), item]));
  const imageByName = new Map(Object.entries(images).map(([name, value]) => [name.toLocaleLowerCase("en"), value]));
  const assumptions = new Set(result.unknownAssumptions ?? []);
  let radius = 3;
  let shadowRadius = 0;
  for (const particle of result.particles) {
    const key = particle.effect.toLocaleLowerCase("en");
    const plainKey = key.replace(/^(?:custom|builtin):/u, "");
    const definition = definitionByName.get(key) ?? definitionByName.get(plainKey);
    const metrics = imageByName.get(key) ?? imageByName.get(plainKey);
    const totalFrames = Math.max(1, Math.trunc(metrics?.totalFrames ?? definition?.totalFrames ?? (typeof definition?.animateFrameEnd === "number" ? definition.animateFrameEnd + 1 : 1)));
    const dimensions = (kind: "image" | "shadow"): readonly [number, number, boolean] => {
      const source = metrics?.[kind];
      const width = metrics?.frameWidth ?? definition?.frameWidth ?? (source === undefined ? undefined : source.width / totalFrames);
      const height = metrics?.frameHeight ?? definition?.frameHeight ?? source?.height;
      return [typeof width === "number" && width > 0 ? width : 6, typeof height === "number" && height > 0 ? height : 6, width !== undefined && height !== undefined];
    };
    const scale = Math.max(Math.abs(definition?.scaleFrom ?? particle.scale ?? 1), Math.abs(definition?.scaleTo ?? particle.scale ?? 1));
    const scaleX = Math.max(Math.abs(definition?.scaleXFrom ?? scale), Math.abs(definition?.scaleXTo ?? scale));
    const scaleY = Math.max(Math.abs(definition?.scaleYFrom ?? scale), Math.abs(definition?.scaleYTo ?? scale));
    const [width, height, knownImageSize] = dimensions("image");
    radius = Math.max(radius, Math.hypot(width * scaleX, height * scaleY) / 2);
    if (particle.image !== undefined && !knownImageSize) assumptions.add(`Effect ${particle.effect} 的贴图尺寸不可用，bounds 使用 6×6 预览标记`);
    if (particle.shadow && particle.imageShadow !== undefined) {
      const [shadowWidth, shadowHeight, knownShadowSize] = dimensions("shadow");
      shadowRadius = Math.max(shadowRadius, Math.hypot(shadowWidth * scaleX, shadowHeight * scaleY) / 2);
      if (!knownShadowSize) assumptions.add(`Effect ${particle.effect} 的阴影贴图尺寸不可用，bounds 使用 6×6 预览标记`);
    }
  }
  const source = result.bounds ?? { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  const bounds = {
    minX: Math.min(source.minX - radius, source.minX + 2 - shadowRadius),
    minY: Math.min(source.minY - radius, source.minY - 2 - shadowRadius),
    maxX: Math.max(source.maxX + radius, source.maxX + 2 + shadowRadius),
    maxY: Math.max(source.maxY + radius, source.maxY - 2 + shadowRadius),
  };
  const span = Math.max(1, bounds.maxX - bounds.minX, bounds.maxY - bounds.minY);
  return {
    ...result,
    bounds,
    camera: { x: (bounds.minX + bounds.maxX) / 2, y: (bounds.minY + bounds.maxY) / 2, scale: 1 / span },
    unknownAssumptions: [...assumptions],
  };
}

function framesFor(build: BuildResult, options: EffectSimulationOptions): { readonly frames: readonly EffectFrame[]; readonly timeStep: number; readonly downsampled: boolean } {
  const step = usesFixedStep(options) ? EFFECT_STEP_SECONDS : (options.timeStep ?? EFFECT_STEP_SECONDS);
  const requestedStart = Math.min(build.duration, Math.max(0, options.startTime ?? 0));
  const duration = build.duration;
  const count = Math.max(0, Math.ceil((duration - requestedStart) / step));
  const maxFrames = Math.max(2, Math.floor(VISUAL_LIMITS.maxEffectFrameSnapshots / Math.max(1, build.instances.length)));
  const stride = count + 1 > maxFrames ? Math.max(1, Math.ceil(count / (maxFrames - 1))) : 1;
  const frames: EffectFrame[] = [];
  for (let index = 0; index < count; index += stride) {
    const time = Math.min(duration, requestedStart + index * step);
    const tick = Math.min(build.ticks, tickFromSeconds(time));
    const particles = build.instances.map((instance) => particleAt(instance, tick)).filter((item): item is EffectParticle => item !== undefined);
    frames.push({ time: normalizeTime(time), particles });
  }
  const finalTick = Math.min(build.ticks, tickFromSeconds(duration));
  frames.push({ time: normalizeTime(duration), particles: build.instances.map((instance) => particleAt(instance, finalTick)).filter((item): item is EffectParticle => item !== undefined) });
  return { frames, timeStep: step * stride, downsampled: stride > 1 };
}

/**
 * 固定 1/60s 的可重复 Effect 生命周期采样。默认只返回生成事件；
 * `includeFrames` 用于 GUI 播放，返回每个 tick 的活动粒子快照。
 */
export function simulateEffects(input: EffectSimulationInput, options: EffectSimulationOptions = {}): EffectSimulationResult {
  const build = buildInstances(input, options);
  let naturalDuration = build.naturalDuration;
  const diagnostics = [...build.diagnostics];
  if (typeof options.duration === "number") {
    const natural = buildInstances(input, { ...options, duration: "auto" });
    naturalDuration = natural.naturalDuration;
    if (naturalDuration > build.duration + 1e-9) {
      diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_EFFECT_DURATION_TRUNCATED", `显式 Effect 时长 ${build.duration}s 截断了自然时长 ${naturalDuration}s`, { requestedDuration: build.duration, naturalDuration }));
    }
  }
  const particles = build.instances.map((instance): EffectParticle => particleAt(instance, instance.activeStartTick)!).filter((item): item is EffectParticle => item !== undefined);
  const bounds = trajectoryBounds(build);
  const unknownAssumptions = [...new Set(diagnostics.filter((item) => item.code.includes("UNKNOWN") || item.code.includes("APPROXIMATED") || item.code.includes("ASSUMPTION")).map((item) => item.message))];
  const result: EffectSimulationResult = {
    particles,
    steps: Math.ceil(build.duration / (usesFixedStep(options) ? EFFECT_STEP_SECONDS : (options.timeStep ?? EFFECT_STEP_SECONDS))),
    sourceDuration: build.duration,
    playDuration: build.duration,
    chainDuration: naturalDuration,
    duration: build.duration,
    naturalDuration,
    seed: build.seed,
    diagnostics,
    timeStep: usesFixedStep(options) ? EFFECT_STEP_SECONDS : (options.timeStep ?? EFFECT_STEP_SECONDS),
    ticks: build.ticks,
    frameTimeDomain: "playTime",
    events: build.events,
    scenario: build.scenario,
    bounds,
    camera: { x: (bounds.minX + bounds.maxX) / 2, y: (bounds.minY + bounds.maxY) / 2, scale: 1 / Math.max(1, bounds.maxX - bounds.minX, bounds.maxY - bounds.minY) },
    unknownAssumptions,
  };
  if (options.includeFrames === true) {
    const sampled = framesFor(build, options);
    if (sampled.downsampled) diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_EFFECT_FRAME_BUDGET", `Effect 时间轴已按资源预算降采样为 ${sampled.frames.length} 帧`, { maxSnapshots: VISUAL_LIMITS.maxEffectFrameSnapshots }));
    return { ...result, diagnostics, timeStep: sampled.timeStep, frames: sampled.frames };
  }
  return result;
}

/** 生成可直接交给 Canvas/GUI 播放的时间轴；loop/cycles 支持重播和循环。 */
export function sampleEffectTimeline(input: EffectSimulationInput, options: EffectFrameOptions = {}): EffectSimulationResult {
  const simulationInput = options.effect === undefined ? input : { ...input, root: options.effect };
  const base = simulateEffects(simulationInput, { ...options, includeFrames: options.includeFrames !== false });
  const frames = base.frames ?? [];
  const cycles = options.loop === true || options.mode === "loop" ? Math.max(1, Math.min(120, Math.floor(options.cycles ?? 2))) : 1;
  if (cycles <= 1) return base;
  const cycleDuration = base.duration;
  const repeated: EffectFrame[] = [];
  const snapshotCount = frames.reduce((total, frame) => total + frame.particles.length, 0) * cycles;
  const repeatStride = Math.max(1, Math.ceil(snapshotCount / VISUAL_LIMITS.maxEffectFrameSnapshots));
  let candidateIndex = 0;
  let repeatedSnapshots = 0;
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    for (const [index, frame] of frames.entries()) {
      if (cycle > 0 && index === 0) continue;
      const selected = candidateIndex % repeatStride === 0 && repeatedSnapshots + frame.particles.length <= VISUAL_LIMITS.maxEffectFrameSnapshots;
      candidateIndex += 1;
      if (!selected) continue;
      repeatedSnapshots += frame.particles.length;
      repeated.push({ time: normalizeTime(frame.time + cycle * cycleDuration), particles: frame.particles.map((particle) => ({ ...particle, time: normalizeTime(particle.time + cycle * cycleDuration), ...(particle.endTime === undefined ? {} : { endTime: normalizeTime(particle.endTime + cycle * cycleDuration) }) })) });
    }
  }
  const events = base.events === undefined ? undefined : Array.from({ length: cycles }, (_, cycle) => base.events!.map((event) => ({ ...event, time: normalizeTime(event.time + cycle * cycleDuration) }))).flat();
  const frameBudgetDiagnostic = repeatStride > 1 ? [diagnostic("warning", "RWMOD_VISUAL_EFFECT_FRAME_BUDGET", `循环时间轴已按资源预算降采样为 ${repeated.length} 帧`, { maxSnapshots: VISUAL_LIMITS.maxEffectFrameSnapshots })] : [];
  return { ...base, sourceDuration: cycleDuration, playDuration: cycleDuration * cycles, duration: cycleDuration * cycles, ...(base.frames === undefined ? {} : { frames: repeated, timeStep: (base.timeStep ?? EFFECT_STEP_SECONDS) * repeatStride }), ...(events === undefined ? {} : { events }), diagnostics: [...base.diagnostics, diagnostic("info", "RWMOD_VISUAL_EFFECT_LOOP", `Effect 已循环 ${cycles} 次`), ...frameBudgetDiagnostic] };
}

/** 别名供 worker/CLI 使用。 */
export const previewEffects = sampleEffectTimeline;

/** 直接从单位/模板 INI 解析并采样 Effect，供 worker 避免重复拼装解析诊断。 */
export function simulateEffectIni(source: string, options: EffectFrameOptions & { readonly root?: string } = {}): EffectSimulationResult & { readonly definitions: readonly EffectDefinition[] } {
  const parsed = parseEffectDefinitions(source);
  const result = sampleEffectTimeline({ effects: parsed.effects, ...(options.root === undefined ? {} : { root: options.root }) }, options);
  return { ...result, definitions: parsed.effects, diagnostics: [...parsed.diagnostics, ...result.diagnostics] };
}
