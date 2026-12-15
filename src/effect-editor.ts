import { createHash } from "node:crypto";
import { effectFieldSpec, type EffectFieldSpec } from "./effect-fields.js";
import { parseEffectTicks } from "./effect-time.js";
import { formatEffectSpawnList, parseEffectDefinitions, type EffectParseResult } from "./effects.js";
import type { EffectSpawn, VisualDiagnostic } from "./types.js";

export type EffectEditValue = string | number | boolean;

/** 旧版单 Effect 更新格式，继续兼容 CLI、MCP 与 GUI。 */
export interface EffectEdit {
  readonly name: string;
  readonly values: Readonly<Record<string, EffectEditValue>>;
}

export type EffectEditOperation =
  | Readonly<{ op: "set"; name: string; key: string; value: EffectEditValue; occurrence?: number }>
  | Readonly<{ op: "remove"; name: string; key: string; occurrence?: number }>
  | Readonly<{ op: "rename"; name: string; newName: string }>
  | Readonly<{ op: "rename"; name: string; key: string; newKey: string; occurrence?: number }>
  | Readonly<{ op: "create"; name: string; values?: Readonly<Record<string, EffectEditValue>> }>
  | Readonly<{ op: "chain"; name: string; key: string; spawns: readonly EffectSpawn[]; occurrence?: number }>;

export interface EffectEditBatch {
  readonly edit?: EffectEdit;
  readonly edits?: readonly EffectEditOperation[];
  readonly expectedHash?: string;
  readonly rejectUnknown?: boolean;
}

export type EffectEditInput = EffectEdit | EffectEditBatch | readonly EffectEditOperation[];

/** 所有传输入口使用相同的批次形状，空输入也明确按只读批次解析。 */
export function effectEditInputFromRequest(value: Readonly<Record<string, unknown>>): EffectEditInput {
  return { edit: value["edit"], edits: value["edits"] === undefined && value["edit"] === undefined ? [] : value["edits"], expectedHash: value["expectedHash"], rejectUnknown: value["rejectUnknown"] } as EffectEditInput;
}

export interface EffectEditResult extends EffectParseResult {
  readonly source: string;
  readonly updatedSource: string;
  readonly sourceHash: string;
  readonly updatedHash: string;
  readonly edits: readonly EffectEditOperation[];
}

export type EffectChangeOperation =
  | Readonly<{ kind: "setProperty"; path: string; section: string; key: string; value: string; occurrence: number }>
  | Readonly<{ kind: "removeProperty"; path: string; section: string; key: string; occurrence: number }>
  | Readonly<{ kind: "createSection"; path: string; section: string }>
  | Readonly<{ kind: "renameSection"; path: string; section: string; newSection: string }>;

interface SourceLine {
  text: string;
  eol: string;
}

interface SectionRange {
  readonly header: number;
  readonly end: number;
  readonly name: string;
}

interface PropertyLine {
  readonly index: number;
  readonly key: string;
}

interface NormalizedInput {
  readonly edits: readonly EffectEditOperation[];
  readonly expectedHash?: string;
  readonly rejectUnknown: boolean;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function splitSourceLines(source: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let start = 0;
  for (const match of source.matchAll(/\r\n|\r|\n/gu)) {
    lines.push({ text: source.slice(start, match.index), eol: match[0] });
    start = match.index + match[0].length;
  }
  if (start < source.length) lines.push({ text: source.slice(start), eol: "" });
  return lines;
}

function sectionName(line: string): string | undefined {
  return /^\[([^\]]+)\]$/u.exec(line.trim())?.[1]?.trim();
}

function propertyMatch(line: string): RegExpExecArray | null {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("#") || trimmed.startsWith(";")) return null;
  return /^(\s*)([^:=]+?)(\s*[:=]\s*)(.*)$/u.exec(line);
}

function propertyName(line: string): string | undefined {
  return propertyMatch(line)?.[2]?.trim();
}

function effectSectionKey(name: string): string {
  return name.toLocaleLowerCase("en") === "effect" ? "effect" : `effect_${name}`.toLocaleLowerCase("en");
}

function normalizedEffectName(value: unknown, label = "Effect 名称"): string {
  if (typeof value !== "string") throw new Error(`RWMOD_VISUAL_EFFECT_EDIT_INVALID：${label}必须是字符串`);
  const name = value.trim().replace(/^effect_/iu, "");
  if (name.length === 0 || /[\[\]\r\n]/u.test(name)) throw new Error(`RWMOD_VISUAL_EFFECT_EDIT_INVALID：${label}无效`);
  return name;
}

function normalizedFieldName(value: unknown, label = "Effect 字段名"): string {
  if (typeof value !== "string") throw new Error(`RWMOD_VISUAL_EFFECT_EDIT_INVALID：${label}必须是字符串`);
  const key = value.trim();
  if (key.length === 0 || /[:=\[\]\r\n]/u.test(key)) throw new Error(`RWMOD_VISUAL_EFFECT_EDIT_INVALID：${label}无效：${String(value)}`);
  return key;
}

function normalizedValue(value: unknown, key: string): EffectEditValue {
  if (typeof value === "string") {
    if (/[\r\n]/u.test(value)) throw new Error(`RWMOD_VISUAL_EFFECT_EDIT_INVALID：Effect 字段值不能包含换行：${key}`);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`RWMOD_VISUAL_EFFECT_EDIT_INVALID：Effect 数值必须有限：${key}`);
    return value;
  }
  if (typeof value === "boolean") return value;
  throw new Error(`RWMOD_VISUAL_EFFECT_EDIT_INVALID：Effect 字段值只支持字符串、数字或布尔值：${key}`);
}

function serializedValue(value: EffectEditValue): string {
  return String(value);
}

function normalizedOccurrence(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new Error("RWMOD_VISUAL_EFFECT_EDIT_INVALID：occurrence 必须是从 1 开始的整数");
  return value;
}

function normalizedValues(value: unknown): Readonly<Record<string, EffectEditValue>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("RWMOD_VISUAL_EFFECT_EDIT_INVALID：values 必须是对象");
  const result: Record<string, EffectEditValue> = {};
  const seen = new Set<string>();
  for (const [rawKey, rawValue] of Object.entries(value)) {
    const key = normalizedFieldName(rawKey);
    const normalizedKey = key.toLocaleLowerCase("en");
    if (seen.has(normalizedKey)) throw new Error(`RWMOD_VISUAL_EFFECT_EDIT_INVALID：Effect 字段重复：${key}`);
    seen.add(normalizedKey);
    result[key] = normalizedValue(rawValue, key);
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const CHAIN_TRIGGERS = new Map<string, NonNullable<EffectSpawn["trigger"]>>([
  ["alsoemiteffects", "create"], ["alsoemiteffectsondeath", "death"], ["ifspawnfailsemiteffects", "failure"], ["traileffect", "trail"], ["spawn", "time"], ["spawneffects", "time"],
]);

function normalizedSpawns(value: unknown, defaultTrigger: NonNullable<EffectSpawn["trigger"]>): readonly EffectSpawn[] {
  if (!Array.isArray(value)) throw new Error("RWMOD_VISUAL_EFFECT_EDIT_INVALID：chain.spawns 必须是数组");
  return value.map((item) => {
    if (!isRecord(item) || typeof item["effect"] !== "string" || item["effect"].trim().length === 0 || /[\r\n,()]/u.test(item["effect"])) throw new Error("RWMOD_VISUAL_EFFECT_EDIT_INVALID：chain effect 名称无效");
    const scope = item["scope"] ?? "auto";
    if (scope !== "auto" && scope !== "custom" && scope !== "builtin") throw new Error("RWMOD_VISUAL_EFFECT_EDIT_INVALID：chain scope 无效");
    const trigger = item["trigger"] ?? defaultTrigger;
    if (trigger !== "create" && trigger !== "death" && trigger !== "failure" && trigger !== "trail" && trigger !== "time") throw new Error("RWMOD_VISUAL_EFFECT_EDIT_INVALID：chain trigger 无效");
    const at = item["at"] ?? 0;
    const count = item["count"] ?? 1;
    const chance = item["chance"];
    const recursionLimit = item["recursionLimit"];
    if (typeof at !== "number" || !Number.isFinite(at) || at < 0) throw new Error("RWMOD_VISUAL_EFFECT_FIELD_RANGE：chain.at 不能小于 0");
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1) throw new Error("RWMOD_VISUAL_EFFECT_FIELD_RANGE：chain.count 必须是正整数");
    if (chance !== undefined && (typeof chance !== "number" || !Number.isFinite(chance) || chance < 0 || chance > 1)) throw new Error("RWMOD_VISUAL_EFFECT_FIELD_RANGE：chain.chance 必须在 0 到 1 之间");
    if (recursionLimit !== undefined && (typeof recursionLimit !== "number" || !Number.isInteger(recursionLimit) || recursionLimit < 0)) throw new Error("RWMOD_VISUAL_EFFECT_FIELD_RANGE：chain.recursionLimit 必须是非负整数");
    let rawParameters: Record<string, string> | undefined;
    if (item["rawParameters"] !== undefined) {
      if (!isRecord(item["rawParameters"])) throw new Error("RWMOD_VISUAL_EFFECT_EDIT_INVALID：chain.rawParameters 必须是对象");
      rawParameters = {};
      for (const [key, rawValue] of Object.entries(item["rawParameters"])) {
        const normalizedKey = normalizedFieldName(key, "链参数名");
        if (typeof rawValue !== "string" || /[\r\n,()]/u.test(rawValue)) throw new Error("RWMOD_VISUAL_EFFECT_EDIT_INVALID：链参数值无效");
        rawParameters[normalizedKey] = rawValue;
      }
    }
    const id = typeof item["id"] === "string" && item["id"].trim().length > 0 ? item["id"].trim() : undefined;
    return { ...(id === undefined ? {} : { id }), effect: item["effect"].trim(), scope, trigger, at, count, ...(chance === undefined ? {} : { chance }), ...(recursionLimit === undefined ? {} : { recursionLimit }), ...(rawParameters === undefined ? {} : { rawParameters }) };
  });
}

function normalizedOperation(value: unknown): EffectEditOperation {
  if (!isRecord(value)) throw new Error("RWMOD_VISUAL_EFFECT_EDIT_INVALID：edits 每项必须是对象");
  const op = value["op"] ?? value["kind"];
  const name = normalizedEffectName(value["name"]);
  if (op === "set") {
    const key = normalizedFieldName(value["key"]);
    const occurrence = normalizedOccurrence(value["occurrence"]);
    return { op, name, key, value: normalizedValue(value["value"], key), ...(occurrence === undefined ? {} : { occurrence }) };
  }
  if (op === "remove") {
    const occurrence = normalizedOccurrence(value["occurrence"]);
    return { op, name, key: normalizedFieldName(value["key"]), ...(occurrence === undefined ? {} : { occurrence }) };
  }
  if (op === "create") return { op, name, ...(value["values"] === undefined ? {} : { values: normalizedValues(value["values"]) }) };
  if (op === "chain") {
    const key = normalizedFieldName(value["key"]);
    const trigger = CHAIN_TRIGGERS.get(key.toLocaleLowerCase("en"));
    if (trigger === undefined) throw new Error(`RWMOD_VISUAL_EFFECT_EDIT_INVALID：${key} 不是可编辑的 Effect 链字段`);
    const occurrence = normalizedOccurrence(value["occurrence"]);
    return { op, name, key, spawns: normalizedSpawns(value["spawns"], trigger), ...(occurrence === undefined ? {} : { occurrence }) };
  }
  if (op === "rename") {
    if (value["key"] !== undefined || value["newKey"] !== undefined) {
      const occurrence = normalizedOccurrence(value["occurrence"]);
      return { op, name, key: normalizedFieldName(value["key"]), newKey: normalizedFieldName(value["newKey"], "新字段名"), ...(occurrence === undefined ? {} : { occurrence }) };
    }
    return { op, name, newName: normalizedEffectName(value["newName"], "新 Effect 名称") };
  }
  throw new Error(`RWMOD_VISUAL_EFFECT_EDIT_INVALID：未知编辑操作：${String(op)}`);
}

function sectionRanges(lines: readonly SourceLine[]): readonly SectionRange[] {
  const headers = lines.flatMap((line, index) => {
    const name = sectionName(line.text);
    return name === undefined ? [] : [{ header: index, name }];
  });
  return headers.map((header, index) => ({ ...header, end: headers[index + 1]?.header ?? lines.length }));
}

function targetSection(lines: readonly SourceLine[], name: string): SectionRange | undefined {
  const target = effectSectionKey(name);
  return sectionRanges(lines).findLast((section) => section.name.toLocaleLowerCase("en") === target);
}

function hasEffectSection(lines: readonly SourceLine[], name: string): boolean {
  return targetSection(lines, name) !== undefined;
}

function normalizeInput(source: string, input: EffectEditInput | undefined): NormalizedInput {
  if (input === undefined) return { edits: [], rejectUnknown: false };
  const lines = splitSourceLines(source);
  if (Array.isArray(input)) return { edits: input.map(normalizedOperation), rejectUnknown: false };
  if (!isRecord(input)) throw new Error("RWMOD_VISUAL_EFFECT_EDIT_INVALID：edit 必须是对象或 edits 数组");
  if (Array.isArray(input["edits"]) || input["edit"] !== undefined || input["expectedHash"] !== undefined || input["rejectUnknown"] !== undefined) {
    if (input["edit"] !== undefined && input["edits"] !== undefined) throw new Error("RWMOD_VISUAL_EFFECT_EDIT_INVALID：edit 与 edits 不能同时提供");
    const expectedHash = input["expectedHash"];
    if (expectedHash !== undefined && (typeof expectedHash !== "string" || !/^[0-9a-f]{64}$/iu.test(expectedHash))) throw new Error("RWMOD_VISUAL_EFFECT_EDIT_INVALID：expectedHash 必须是 SHA-256");
    if (input["rejectUnknown"] !== undefined && typeof input["rejectUnknown"] !== "boolean") throw new Error("RWMOD_VISUAL_EFFECT_EDIT_INVALID：rejectUnknown 必须是布尔值");
    if (input["edits"] !== undefined && !Array.isArray(input["edits"])) throw new Error("RWMOD_VISUAL_EFFECT_EDIT_INVALID：edits 必须是数组");
    const nested = input["edit"];
    const edits = input["edits"] as unknown[] | undefined;
    const normalized = nested === undefined
      ? (edits ?? []).map(normalizedOperation)
      : legacyEdits(lines, nested);
    return { edits: normalized, ...(expectedHash === undefined ? {} : { expectedHash }), rejectUnknown: input["rejectUnknown"] === true };
  }
  return { edits: legacyEdits(lines, input), rejectUnknown: false };
}

function legacyEdits(lines: readonly SourceLine[], value: unknown): readonly EffectEditOperation[] {
  if (!isRecord(value)) throw new Error("RWMOD_VISUAL_EFFECT_EDIT_INVALID：edit 必须是对象");
  const name = normalizedEffectName(value["name"]);
  const values = normalizedValues(value["values"]);
  return hasEffectSection(lines, name)
    ? Object.entries(values).map(([key, item]) => ({ op: "set", name, key, value: item }))
    : [{ op: "create", name, values }];
}

function insertLines(lines: SourceLine[], index: number, texts: readonly string[], eol: string, keepFinalEol: boolean): void {
  if (texts.length === 0) return;
  if (index === lines.length && lines.at(-1)?.eol === "") lines.at(-1)!.eol = eol;
  const added = texts.map((text, itemIndex) => ({ text, eol: index < lines.length || itemIndex < texts.length - 1 || keepFinalEol ? eol : "" }));
  lines.splice(index, 0, ...added);
}

function sameField(left: string, right: string): boolean {
  const leftSpec = effectFieldSpec(left);
  const rightSpec = effectFieldSpec(right);
  if (leftSpec !== undefined && rightSpec !== undefined) return leftSpec.key.toLocaleLowerCase("en") === rightSpec.key.toLocaleLowerCase("en");
  return left.toLocaleLowerCase("en") === right.toLocaleLowerCase("en");
}

function matchingProperties(lines: readonly SourceLine[], section: SectionRange, key: string): readonly PropertyLine[] {
  const result: PropertyLine[] = [];
  for (const range of sectionRanges(lines)) {
    if (range.name.toLocaleLowerCase("en") !== section.name.toLocaleLowerCase("en")) continue;
    for (let index = range.header + 1; index < range.end; index += 1) {
      const existing = propertyName(lines[index]!.text);
      if (existing !== undefined && sameField(existing, key)) result.push({ index, key: existing });
    }
  }
  return result;
}

function requireSection(lines: readonly SourceLine[], name: string): SectionRange {
  const section = targetSection(lines, name);
  if (section === undefined) throw new Error(`RWMOD_VISUAL_EFFECT_SECTION_NOT_FOUND：Effect 不存在：${name}`);
  return section;
}

function selectedProperty(properties: readonly PropertyLine[], occurrence: number | undefined, key: string): PropertyLine {
  const selected = occurrence === undefined ? properties.at(-1) : properties[occurrence - 1];
  if (selected === undefined) throw new Error(`RWMOD_VISUAL_EFFECT_OCCURRENCE_NOT_FOUND：字段 ${key} 的 occurrence 不存在`);
  return selected;
}

function replacePropertyValue(line: string, value: string): string {
  const match = propertyMatch(line);
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined || match[4] === undefined) return line;
  const comment = /\s+[;#].*$/u.exec(match[4])?.[0] ?? (/^(?:;|#(?=\s))/u.test(match[4]) ? ` ${match[4]}` : "");
  return `${match[1]}${match[2]}${match[3]}${value}${comment}`;
}

function replacePropertyKey(line: string, key: string): string {
  const match = propertyMatch(line);
  if (match?.[1] === undefined || match[3] === undefined || match[4] === undefined) return line;
  return `${match[1]}${key}${match[3]}${match[4]}`;
}

function validationDiagnostic(severity: VisualDiagnostic["severity"], code: string, message: string, details?: Readonly<Record<string, unknown>>): VisualDiagnostic {
  return { severity, code, message, ...(details === undefined ? {} : { details }) };
}

function staticNumber(value: EffectEditValue, spec: EffectFieldSpec): number | undefined {
  if (spec.type === "time") return parseEffectTicks(value);
  if (typeof value === "number") return value;
  if (typeof value !== "string") return undefined;
  const raw = value.trim().toLocaleLowerCase("en");
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(ms|s|ticks?)?$/u.exec(raw);
  if (match?.[1] === undefined) return undefined;
  const number = Number(match[1]);
  if (!Number.isFinite(number)) return undefined;
  return match[2] === undefined ? number : undefined;
}

function validateFieldValue(key: string, value: EffectEditValue, rejectUnknown: boolean, diagnostics: VisualDiagnostic[]): void {
  const spec = effectFieldSpec(key);
  if (spec === undefined) {
    if (rejectUnknown) throw new Error(`RWMOD_VISUAL_EFFECT_FIELD_UNKNOWN：未知 Effect 字段：${key}`);
    diagnostics.push(validationDiagnostic("warning", "RWMOD_VISUAL_EFFECT_FIELD_UNKNOWN", `未知 Effect 字段 ${key} 将保留原文`, { key }));
    return;
  }
  if (spec.type === "enum") {
    const normalized = String(value).trim().toLocaleLowerCase("en");
    if (!(spec.choices ?? []).some((choice) => choice.toLocaleLowerCase("en") === normalized)) throw new Error(`RWMOD_VISUAL_EFFECT_FIELD_INVALID：${key} 必须是 ${(spec.choices ?? []).join("、")}`);
    return;
  }
  if (spec.type === "boolean") {
    if (typeof value === "boolean" || /^(?:true|false|yes|no|0|1)$/iu.test(String(value).trim())) return;
    diagnostics.push(validationDiagnostic("warning", "RWMOD_VISUAL_EFFECT_LOGICBOOLEAN_UNKNOWN", `${key} 保留动态条件`, { expression: String(value) }));
    return;
  }
  if (spec.type !== "integer" && spec.type !== "float" && spec.type !== "time") return;
  const number = staticNumber(value, spec);
  if (number === undefined) {
    diagnostics.push(validationDiagnostic("warning", "RWMOD_VISUAL_EFFECT_FIELD_UNKNOWN", `${key} 不是静态数值，已保留原文`, { expression: String(value) }));
    return;
  }
  if (spec.type === "integer" && !Number.isInteger(number)) throw new Error(`RWMOD_VISUAL_EFFECT_FIELD_INVALID：${key} 必须是整数`);
  if (spec.min !== undefined && number < spec.min) throw new Error(`RWMOD_VISUAL_EFFECT_FIELD_RANGE：${key} 不能小于 ${spec.min}`);
  if (spec.max !== undefined && number > spec.max) throw new Error(`RWMOD_VISUAL_EFFECT_FIELD_RANGE：${key} 不能大于 ${spec.max}`);
}

function validateOperation(operation: EffectEditOperation, rejectUnknown: boolean, diagnostics: VisualDiagnostic[]): void {
  if (operation.op === "set") validateFieldValue(operation.key, operation.value, rejectUnknown, diagnostics);
  else if (operation.op === "create") for (const [key, value] of Object.entries(operation.values ?? {})) validateFieldValue(key, value, rejectUnknown, diagnostics);
  else if (operation.op === "rename" && "newKey" in operation) {
    const spec = effectFieldSpec(operation.newKey);
    if (spec === undefined) {
      if (rejectUnknown) throw new Error(`RWMOD_VISUAL_EFFECT_FIELD_UNKNOWN：未知 Effect 字段：${operation.newKey}`);
      diagnostics.push(validationDiagnostic("warning", "RWMOD_VISUAL_EFFECT_FIELD_UNKNOWN", `字段将重命名为未知键 ${operation.newKey}`, { key: operation.newKey }));
    }
  }
}

function crossFieldDiagnostics(lines: readonly SourceLine[]): readonly VisualDiagnostic[] {
  const diagnostics: VisualDiagnostic[] = [];
  for (const section of sectionRanges(lines).filter((item) => /^effect(?:_|$)/iu.test(item.name))) {
    const fields = new Map<string, { readonly keys: Set<string>; value: string }>();
    for (let index = section.header + 1; index < section.end; index += 1) {
      const match = propertyMatch(lines[index]!.text);
      if (match?.[2] === undefined || match[4] === undefined) continue;
      const key = match[2].trim();
      const spec = effectFieldSpec(key);
      if (spec === undefined) continue;
      const canonical = spec.key.toLocaleLowerCase("en");
      const previous = fields.get(canonical);
      const keys = previous?.keys ?? new Set<string>();
      keys.add(key.toLocaleLowerCase("en"));
      fields.set(canonical, { keys, value: match[4].replace(/\s+[;#].*$/u, "").trim() });
    }
    for (const [key, field] of fields) {
      if (field.keys.size > 1) diagnostics.push(validationDiagnostic("error", "RWMOD_VISUAL_EFFECT_ALIAS_CONFLICT", `${section.name} 同时使用 ${[...field.keys].join("、")} 表达 ${key}`, { section: section.name, key, aliases: [...field.keys] }));
    }
    const image = fields.get("image")?.value;
    const imageShadow = fields.get("imageshadow")?.value;
    const shadow = fields.get("shadow")?.value;
    const stripIndex = fields.get("stripindex")?.value;
    if (imageShadow !== undefined && image === undefined) diagnostics.push(validationDiagnostic("error", "RWMOD_VISUAL_EFFECT_SHADOW_IMAGE_REQUIRES_IMAGE", `${section.name} 的 imageShadow 需要同时设置 image`, { section: section.name }));
    if (/^(?:true|yes|1)$/iu.test(shadow ?? "") && image !== undefined && imageShadow === undefined) diagnostics.push(validationDiagnostic("error", "RWMOD_VISUAL_EFFECT_SHADOW_IMAGE_MISSING", `${section.name} 的自定义 image 启用 shadow 时需要 imageShadow`, { section: section.name }));
    if (image !== undefined && stripIndex !== undefined) diagnostics.push(validationDiagnostic("info", "RWMOD_VISUAL_EFFECT_IMAGE_OVERRIDES_STRIP", `${section.name} 的 image 会覆盖 stripIndex 图集`, { section: section.name }));
    if (fields.has("total_frames") && fields.has("frame_width")) diagnostics.push(validationDiagnostic("info", "RWMOD_VISUAL_EFFECT_FRAME_LAYOUT_EXPLICIT", `${section.name} 同时设置 total_frames 与 frame_width：Effect 按显式帧宽裁切，两者兼容`, { section: section.name }));
  }
  return diagnostics;
}

function applyOperation(lines: SourceLine[], operation: EffectEditOperation, defaultEol: string, keepFinalEol: boolean): void {
  if (operation.op === "create") {
    if (hasEffectSection(lines, operation.name)) throw new Error(`RWMOD_VISUAL_EFFECT_SECTION_EXISTS：Effect 已存在：${operation.name}`);
    const additions = [`[effect_${operation.name}]`, ...Object.entries(operation.values ?? {}).map(([key, value]) => `${key}:${serializedValue(value)}`)];
    if (lines.length > 0 && lines.at(-1)?.text.trim().length !== 0) additions.unshift("");
    insertLines(lines, lines.length, additions, defaultEol, keepFinalEol);
    return;
  }
  const section = requireSection(lines, operation.name);
  if (operation.op === "chain") {
    const trigger = CHAIN_TRIGGERS.get(operation.key.toLocaleLowerCase("en"))!;
    const properties = matchingProperties(lines, section, operation.key);
    if (operation.spawns.length === 0) {
      if (properties.length > 0) lines.splice(selectedProperty(properties, operation.occurrence, operation.key).index, 1);
      else if (operation.occurrence !== undefined) selectedProperty(properties, operation.occurrence, operation.key);
      return;
    }
    const value = formatEffectSpawnList(operation.spawns, trigger);
    const append = operation.occurrence === properties.length + 1;
    if (properties.length > 0 && !append) {
      const property = selectedProperty(properties, operation.occurrence, operation.key);
      lines[property.index]!.text = replacePropertyValue(lines[property.index]!.text, value);
    }
    else {
      if (operation.occurrence !== undefined && !append) throw new Error(`RWMOD_VISUAL_EFFECT_OCCURRENCE_NOT_FOUND：字段 ${operation.key} 的 occurrence 不连续`);
      let insertion = properties.at(-1)?.index === undefined ? section.end : properties.at(-1)!.index + 1;
      while (insertion > section.header + 1 && lines[insertion - 1]!.text.trim().length === 0) insertion -= 1;
      insertLines(lines, insertion, [`${operation.key}:${value}`], lines[section.header]!.eol || defaultEol, keepFinalEol);
    }
    return;
  }
  if (operation.op === "set") {
    const properties = matchingProperties(lines, section, operation.key);
    if (properties.length === 0 || operation.occurrence === properties.length + 1) {
      if (operation.occurrence !== undefined && operation.occurrence !== properties.length + 1) throw new Error(`RWMOD_VISUAL_EFFECT_OCCURRENCE_NOT_FOUND：字段 ${operation.key} 的 occurrence 不连续`);
      let insertion = section.end;
      while (insertion > section.header + 1 && lines[insertion - 1]!.text.trim().length === 0) insertion -= 1;
      insertLines(lines, insertion, [`${operation.key}:${serializedValue(operation.value)}`], lines[section.header]!.eol || defaultEol, keepFinalEol);
    } else {
      const property = selectedProperty(properties, operation.occurrence, operation.key);
      lines[property.index]!.text = replacePropertyValue(lines[property.index]!.text, serializedValue(operation.value));
    }
    return;
  }
  if (operation.op === "remove") {
    const property = selectedProperty(matchingProperties(lines, section, operation.key), operation.occurrence, operation.key);
    lines.splice(property.index, 1);
    return;
  }
  if ("newKey" in operation) {
    const property = selectedProperty(matchingProperties(lines, section, operation.key), operation.occurrence, operation.key);
    lines[property.index]!.text = replacePropertyKey(lines[property.index]!.text, operation.newKey);
    return;
  }
  if (operation.newName.toLocaleLowerCase("en") !== operation.name.toLocaleLowerCase("en") && hasEffectSection(lines, operation.newName)) throw new Error(`RWMOD_VISUAL_EFFECT_SECTION_EXISTS：Effect 已存在：${operation.newName}`);
  const target = effectSectionKey(operation.name);
  for (const range of sectionRanges(lines).filter((item) => item.name.toLocaleLowerCase("en") === target)) {
    const match = /^(\s*)\[[^\]]+\](\s*)$/u.exec(lines[range.header]!.text);
    lines[range.header]!.text = match === null ? `[effect_${operation.newName}]` : `${match[1]}[effect_${operation.newName}]${match[2]}`;
  }
}

interface EffectPropertyValue {
  readonly section: string;
  readonly key: string;
  readonly value: string;
  readonly occurrence: number;
}

function effectPropertyValues(source: string, renamedSections: ReadonlyMap<string, string> = new Map()): ReadonlyMap<string, EffectPropertyValue> {
  const result = new Map<string, EffectPropertyValue>();
  const occurrences = new Map<string, number>();
  let section: string | undefined;
  for (const line of source.split(/\r\n|\r|\n/gu)) {
    const header = sectionName(line);
    if (header !== undefined) {
      section = /^effect(?:_|$)/iu.test(header) ? header : undefined;
      continue;
    }
    if (section === undefined) continue;
    const match = propertyMatch(line);
    if (match?.[2] === undefined || match[4] === undefined) continue;
    const key = match[2].trim();
    const outputSection = renamedSections.get(section.toLocaleLowerCase("en")) ?? section;
    const base = `${outputSection.toLocaleLowerCase("en")}\0${key.toLocaleLowerCase("en")}`;
    const occurrence = (occurrences.get(base) ?? 0) + 1;
    occurrences.set(base, occurrence);
    result.set(`${base}\0${occurrence}`, { section: outputSection, key, value: match[4].trim(), occurrence });
  }
  return result;
}

function effectSectionNames(source: string): readonly string[] {
  return source.split(/\r\n|\r|\n/gu).flatMap((line) => {
    const name = sectionName(line);
    return name !== undefined && /^effect(?:_|$)/iu.test(name) ? [name] : [];
  });
}

function effectSectionBodies(source: string): readonly ReadonlySet<string>[] {
  const sections: Set<string>[] = [];
  let current: Set<string> | undefined;
  for (const line of source.split(/\r\n|\r|\n/gu)) {
    const header = sectionName(line);
    if (header !== undefined) {
      current = /^effect(?:_|$)/iu.test(header) ? new Set<string>() : undefined;
      if (current !== undefined) sections.push(current);
      continue;
    }
    const key = current === undefined ? undefined : propertyName(line);
    if (key !== undefined && current !== undefined) current.add(key.toLocaleLowerCase("en"));
  }
  return sections;
}

function matchEffectSections(before: string, after: string): ReadonlyMap<number, number> {
  const beforeSections = effectSectionNames(before);
  const afterSections = effectSectionNames(after);
  const matches = new Map<number, number>();
  const usedAfter = new Set<number>();
  const byName = new Map<string, number[]>();
  for (const [index, section] of afterSections.entries()) {
    const key = section.toLocaleLowerCase("en");
    const queue = byName.get(key) ?? [];
    queue.push(index);
    byName.set(key, queue);
  }
  for (const [index, section] of beforeSections.entries()) {
    const candidate = byName.get(section.toLocaleLowerCase("en"))?.find((value) => !usedAfter.has(value));
    if (candidate !== undefined) { matches.set(index, candidate); usedAfter.add(candidate); }
  }
  const beforeBodies = effectSectionBodies(before);
  const afterBodies = effectSectionBodies(after);
  const unmatchedBefore = beforeSections.map((_, index) => index).filter((index) => !matches.has(index));
  const unmatchedAfter = afterSections.map((_, index) => index).filter((index) => !usedAfter.has(index));
  for (const beforeIndex of unmatchedBefore) {
    let best: { index: number; score: number } | undefined;
    for (const afterIndex of unmatchedAfter) {
      if (usedAfter.has(afterIndex)) continue;
      const left = beforeBodies[beforeIndex] ?? new Set<string>();
      const right = afterBodies[afterIndex] ?? new Set<string>();
      const overlap = [...left].filter((key) => right.has(key)).length;
      const union = new Set([...left, ...right]).size;
      const score = union === 0 ? 0.5 : overlap / union;
      if (score > (best?.score ?? 0) && score >= 0.5) best = { index: afterIndex, score };
    }
    if (best !== undefined) { matches.set(beforeIndex, best.index); usedAfter.add(best.index); }
  }
  return matches;
}

/** 把 Effect 原文差异收敛为现有 ChangePlan 能原子应用的属性操作。 */
export function diffEffectOperations(before: string, after: string, path: string): readonly EffectChangeOperation[] {
  const beforeSections = effectSectionNames(before);
  const afterSections = effectSectionNames(after);
  if (afterSections.length < beforeSections.length) throw new Error("RWMOD_VISUAL_EFFECT_SECTION_REMOVED：ChangePlan 不支持删除 Effect 小节");
  const sectionMatches = matchEffectSections(before, after);
  const renamedSections = new Map<string, string>();
  const renameOperations = new Set<string>();
  const operations: EffectChangeOperation[] = [];
  for (const [index, section] of beforeSections.entries()) {
    const nextSection = sectionMatches.get(index);
    if (nextSection === undefined) continue;
    const nextName = afterSections[nextSection];
    if (nextName === undefined || section.toLocaleLowerCase("en") === nextName.toLocaleLowerCase("en")) continue;
    renamedSections.set(section.toLocaleLowerCase("en"), nextName);
    const identity = `${section.toLocaleLowerCase("en")}\0${nextName.toLocaleLowerCase("en")}`;
    if (!renameOperations.has(identity)) {
      renameOperations.add(identity);
      operations.push({ kind: "renameSection", path, section, newSection: nextName });
    }
  }
  const matchedAfter = new Set(sectionMatches.values());
  for (const [index, section] of afterSections.entries()) if (!matchedAfter.has(index)) operations.push({ kind: "createSection", path, section });
  const previous = effectPropertyValues(before, renamedSections);
  const next = effectPropertyValues(after);
  for (const [identity, item] of previous) {
    if (!next.has(identity)) operations.push({ kind: "removeProperty", path, section: item.section, key: item.key, occurrence: item.occurrence });
  }
  for (const [identity, item] of next) {
    if (previous.get(identity)?.value !== item.value) operations.push({ kind: "setProperty", path, section: item.section, key: item.key, value: item.value, occurrence: item.occurrence });
  }
  return operations;
}

/** 有序编辑 Effect 小节；只返回内存源码与 ChangePlan 所需差异，不写入项目文件。 */
export function editEffectSource(source: string, input?: EffectEditInput): EffectEditResult {
  if (typeof source !== "string") throw new Error("RWMOD_VISUAL_EFFECT_SOURCE_INVALID：Effect source 必须是字符串");
  const sourceHash = sha256(source);
  const normalized = normalizeInput(source, input);
  if (normalized.expectedHash !== undefined && normalized.expectedHash.toLocaleLowerCase("en") !== sourceHash) throw new Error("RWMOD_VISUAL_EFFECT_SOURCE_CHANGED：Effect source hash 已变化");
  const lines = splitSourceLines(source);
  const keepFinalEol = /(?:\r\n|\r|\n)$/u.test(source);
  const defaultEol = lines.find((line) => line.eol.length > 0)?.eol ?? "\n";
  const editDiagnostics: VisualDiagnostic[] = [];
  for (const operation of normalized.edits) {
    validateOperation(operation, normalized.rejectUnknown, editDiagnostics);
    applyOperation(lines, operation, defaultEol, keepFinalEol);
  }
  const updatedSource = lines.map((line) => `${line.text}${line.eol}`).join("");
  const parsed = parseEffectDefinitions(updatedSource);
  return {
    source,
    updatedSource,
    sourceHash,
    updatedHash: sha256(updatedSource),
    edits: normalized.edits,
    ...parsed,
    diagnostics: [...editDiagnostics, ...crossFieldDiagnostics(lines), ...parsed.diagnostics],
  };
}
