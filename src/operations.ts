import { VISUAL_LIMITS } from "./limits.js";
import { EFFECT_FIELD_SPECS } from "./effect-fields.js";
import { EFFECT_PREVIEW_SCENARIOS } from "./effects.js";

export type JSONSchema = Readonly<Record<string, unknown>>;

export interface VisualOperationContract {
  readonly graphqlField: string;
  readonly graphqlAliases?: readonly string[];
  readonly worker: boolean;
  readonly inputSchema: JSONSchema;
  readonly sessionInputSchema?: JSONSchema;
}

export const EFFECT_SESSION_ACTIONS = ["read", "preview", "commit", "undo", "redo", "reload", "close"] as const;
export const ANIMATION_SESSION_ACTIONS = EFFECT_SESSION_ACTIONS;

function object(properties: Readonly<Record<string, JSONSchema>>, required: readonly string[] = [], constraints: JSONSchema = {}): JSONSchema {
  return { type: "object", properties, additionalProperties: true, ...(required.length === 0 ? {} : { required }), ...constraints };
}

const text: JSONSchema = { type: "string" };
const identifier: JSONSchema = { type: "string", minLength: 1 };
const number: JSONSchema = { type: "number" };
const boolean: JSONSchema = { type: "boolean" };
const nonnegative: JSONSchema = { type: "number", minimum: 0 };
const motionTime = { ...nonnegative, maximum: VISUAL_LIMITS.maxDurationSeconds };
export const MOTION_FIELDS = {
  originX: { ...number, description: "初始原版世界坐标 X，用于复现引擎浮点位移。" },
  originY: { ...number, description: "初始原版世界坐标 Y，用于复现引擎浮点位移。" },
  turn: { ...number, description: "朝画布上方为 0，顺时针转角，单位度。" },
  accelerate: boolean,
  stopTime: { ...motionTime, description: "松开移动开始减速的时间，单位秒。" },
  water: { ...boolean, description: "不指定边界时，true 表示全水面。" },
  waterFrom: { ...number, description: "水域起点，沿世界坐标负 Y 的距离，含起点。" },
  waterUntil: { ...number, description: "水域终点，沿世界坐标负 Y 的距离，不含终点，须大于起点。" },
};
const motion = object(MOTION_FIELDS, [], { additionalProperties: false });
const integer: JSONSchema = { type: "integer", minimum: 0 };
const dimension: JSONSchema = { type: "integer", minimum: 1 };
const scalar: JSONSchema = { type: ["string", "number", "boolean", "null"] };
const bytes: JSONSchema = { anyOf: [{ type: "string", contentEncoding: "base64" }, { type: "array", items: { type: "integer", minimum: 0, maximum: 255 } }] };
const projectFile = { project: identifier, path: identifier };
const referenceSource = { type: "string", enum: ["project", "library"] };
const referenceHash = { type: "string", pattern: "^[0-9a-fA-F]{64}$", description: "已预览参考图片的 SHA-256，内容变化时停止读取。" };
const grid = { oneOf: [
  object({ kind: { const: "detect" }, mode: { type: "string", enum: ["full", "fast"] } }, ["kind"], { additionalProperties: false }),
  object({ kind: { const: "target" }, width: dimension, height: dimension }, ["kind", "width", "height"], { additionalProperties: false }),
] };
const sourceOrFile: JSONSchema = { anyOf: [{ required: ["source"] }, { required: ["project", "path"] }] };
const rgbaProperties = { width: dimension, height: dimension, data: bytes };
const rgba = object(rgbaProperties, ["width", "height", "data"]);
const imageProperties = { ...projectFile, ...rgbaProperties, image: rgba, input: rgba };
const imageSource: JSONSchema = { anyOf: [{ required: ["image"] }, { required: ["width", "height", "data"] }, { required: ["project", "path"] }, { required: ["input"] }] };
const palette = { type: "object", additionalProperties: { type: "string", pattern: "^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$" } };
const rect = object({ x: integer, y: integer, width: dimension, height: dimension }, ["x", "y", "width", "height"]);
const logicBooleanOverrides = object({}, [], { additionalProperties: boolean, propertyNames: { minLength: 1 }, description: "仅用于本次预览的假设；键为完整 LogicBoolean 表达式，不代表真实引擎状态。" });
const scenario: JSONSchema = { type: "string", enum: EFFECT_PREVIEW_SCENARIOS.map((item) => item.id) };
const mode: JSONSchema = { type: "string", enum: ["play", "replay", "loop", "chain"] };
const seed: JSONSchema = { type: ["number", "string"] };
const hiddenDecals: JSONSchema = { anyOf: [{ const: true }, { type: "array", items: identifier }], description: "true 隐藏全部贴花，数组按贴花 ID 隐藏指定层，仅本次预览有效。" };
const renderProperties = {
  hiddenDecals,
  animation: text,
  playTime: { ...nonnegative, description: "播放时间，单位秒；受 playbackRate、loop 与 pingPong 影响。" },
  sourceTime: { ...nonnegative, description: "关键帧源码时间，单位秒；与 playTime/time 互斥。" },
  time: { ...nonnegative, description: "播放时间别名，单位秒；与 sourceTime/playTime 互斥。" },
  width: dimension, height: dimension, logicBooleanOverrides,
};

const animationDocument = object({
  schemaVersion: { const: "1.0.0" }, sourcePath: text, graphics: { type: "object" }, rawIni: text,
  rawFragments: { type: "array", items: text }, metadata: { type: "object" },
  objects: { type: "array", items: { type: "object" } },
  ...Object.fromEntries(["arm", "body", "turret", "leg", "effect", "decal", "imageStack"].map((key) => [key, { anyOf: [{ type: "object" }, { type: "array", items: { type: "object" } }] }])),
  animations: { type: "array", items: object({
    name: text, onActions: { type: "array", items: text }, loop: boolean, pingPong: boolean,
    blendIn: nonnegative, blendOut: nonnegative, playbackRate: nonnegative,
    tracks: { type: "array", items: object({ target: text, id: text, keyframes: { type: "array", items: object({ time: nonnegative, values: object({}, [], { additionalProperties: scalar }), raw: text }, ["time", "values"]) } }, ["target", "keyframes"]) },
  }, ["name", "tracks"]) },
}, ["animations"]);
const animationSource: JSONSchema = { anyOf: [animationDocument, { type: "string", description: "序列化的动画 JSON 文档。" }] };
const animationValues = object({}, [], { additionalProperties: scalar });
const animationTrackSelector = { animation: identifier, target: identifier, id: text };
const animationIndices = { type: "array", minItems: 1, uniqueItems: true, items: integer };
const animationEdits: JSONSchema = { type: "array", items: { oneOf: [
  object({ op: { const: "setKeyframe" }, ...animationTrackSelector, index: integer, time: nonnegative, values: animationValues }, ["op", "animation", "target", "time", "values"]),
  object({ op: { const: "removeKeyframes" }, ...animationTrackSelector, indices: animationIndices }, ["op", "animation", "target", "indices"]),
  object({ op: { const: "moveKeyframes" }, ...animationTrackSelector, indices: animationIndices, delta: number }, ["op", "animation", "target", "indices", "delta"]),
  object({ op: { const: "createTrack" }, ...animationTrackSelector }, ["op", "animation", "target"]),
  object({ op: { const: "removeTrack" }, ...animationTrackSelector }, ["op", "animation", "target"]),
  object({ op: { const: "setObject" }, kind: identifier, id: text, values: animationValues }, ["op", "kind", "values"]),
  object({ op: { const: "setAnimation" }, animation: identifier, values: object({ loop: boolean, pingPong: boolean, playbackRate: nonnegative }) }, ["op", "animation", "values"]),
] } };
const animationEditProperties = { document: animationDocument, source: text, edits: animationEdits, expectedHash: { type: "string", pattern: "^[0-9a-fA-F]{64}$" } };
const animationEditConstraint: JSONSchema = { not: { required: ["document", "source"] } };
const animationSessionInputSchema = object({
  ...projectFile, ...animationEditProperties,
  action: { type: "string", enum: ANIMATION_SESSION_ACTIONS }, sessionId: identifier, expectedRevision: integer, previewId: identifier,
  requestId: { type: "string", minLength: 1, maxLength: 128 },
}, [], { ...animationEditConstraint, oneOf: [
  { properties: { action: { enum: ["read", "preview"] } }, required: ["action", "project", "path"] },
  { not: { required: ["action"] }, required: ["project", "path"] },
  { properties: { action: { const: "commit" } }, required: ["action", "sessionId", "expectedRevision", "previewId"] },
  { properties: { action: { enum: ["undo", "redo", "reload", "close"] } }, required: ["action", "sessionId", "expectedRevision"] },
], description: "共享动画草稿事务；只更新内存文档，不直接写回项目文件。" });

const effectValue: JSONSchema = { type: ["string", "number", "boolean"] };
const effectFieldKeys = EFFECT_FIELD_SPECS.flatMap((field) => [field.key, ...(field.aliases ?? [])]);
const chainFieldKeys = EFFECT_FIELD_SPECS.filter((field) => field.type === "effectRef").flatMap((field) => [field.key, ...(field.aliases ?? [])]);
// 字段类型、范围、单位仅在共享清单定义；原文与表达式交由领域校验，不能被 schema 静默转换。
const effectFieldProperties = Object.fromEntries(EFFECT_FIELD_SPECS.flatMap((field) => [field.key, ...(field.aliases ?? [])].map((key) => [key, { ...effectValue, title: field.label, "x-effect-field": field }])));
const effectValues = object(effectFieldProperties, [], { additionalProperties: effectValue });
const fieldKey: JSONSchema = { ...identifier, pattern: "^[^:=\\[\\]\\r\\n]+$", "x-known-fields": effectFieldKeys };
const effectName: JSONSchema = { ...identifier, pattern: "^[^\\[\\]\\r\\n]+$" };
const occurrence: JSONSchema = { type: "integer", minimum: 1, description: "同名字段从 1 开始的 occurrence；省略时编辑最后一项。" };
const effectSpawn = object({
  id: { ...identifier, description: "GUI/Agent 节点 ID，不写入 SpawnList 原文。" }, effect: { ...identifier, pattern: "^[^\\r\\n,()]+$" },
  fieldOccurrence: occurrence,
  scope: { type: "string", enum: ["auto", "custom", "builtin"] },
  trigger: { type: "string", enum: ["create", "death", "trail", "failure", "time"] },
  at: { ...nonnegative, default: 0, description: "触发偏移时间，单位秒。" }, count: { ...dimension, default: 1 },
  chance: { type: "number", minimum: 0, maximum: 1 }, recursionLimit: integer, raw: text,
  rawParameters: object({}, [], { additionalProperties: text }),
}, ["effect"]);
const effectEdits: JSONSchema = { type: "array", items: { $ref: "#/$defs/effectEditOperation" } };
const effectEditDefinitions = {
  effectValues,
  effectSpawn,
  effectEdit: object({ name: effectName, values: { $ref: "#/$defs/effectValues" } }, ["name", "values"]),
  effectEditOperation: { oneOf: [
    object({ op: { const: "set" }, name: effectName, key: fieldKey, value: effectValue, occurrence }, ["op", "name", "key", "value"]),
    object({ op: { const: "remove" }, name: effectName, key: fieldKey, occurrence }, ["op", "name", "key"]),
    object({ op: { const: "rename" }, name: effectName, newName: effectName }, ["op", "name", "newName"], { not: { anyOf: [{ required: ["key"] }, { required: ["newKey"] }] } }),
    object({ op: { const: "rename" }, name: effectName, key: fieldKey, newKey: fieldKey, occurrence }, ["op", "name", "key", "newKey"]),
    object({ op: { const: "create" }, name: effectName, values: { $ref: "#/$defs/effectValues" } }, ["op", "name"]),
    object({ op: { const: "chain" }, name: effectName, key: { type: "string", enum: chainFieldKeys }, spawns: { type: "array", items: { $ref: "#/$defs/effectSpawn" } }, occurrence }, ["op", "name", "key", "spawns"]),
  ] },
};
const editProperties = {
  source: text, edit: { $ref: "#/$defs/effectEdit" }, edits: effectEdits,
  expectedHash: { type: "string", pattern: "^[0-9a-fA-F]{64}$", description: "本次编辑输入源码的 SHA-256。" }, rejectUnknown: boolean,
};
const editConstraint: JSONSchema = { not: { required: ["edit", "edits"] }, $defs: effectEditDefinitions };
const sessionInputSchema = object({
  ...projectFile, ...editProperties,
  action: { type: "string", enum: EFFECT_SESSION_ACTIONS, description: "省略时：带源码或编辑内容为 preview，否则为 read。" },
  sessionId: identifier, expectedRevision: integer, previewId: identifier,
  requestId: { type: "string", minLength: 1, maxLength: 128 },
}, [], { ...editConstraint, oneOf: [
  { properties: { action: { enum: ["read", "preview"] } }, required: ["action", "project", "path"] },
  { not: { required: ["action"] }, required: ["project", "path"] },
  { properties: { action: { const: "commit" } }, required: ["action", "sessionId", "expectedRevision", "previewId"], not: { anyOf: ["source", "edit", "edits"].map((key) => ({ required: [key] })) } },
  { properties: { action: { enum: ["undo", "redo", "reload", "close"] } }, required: ["action", "sessionId", "expectedRevision"] },
], description: "共享 Effect 草稿事务。preview 不改 revision；commit 仅确认对应 previewId；reload/close 显式丢弃草稿并校验 revision。不会写入模组文件。" });

const effectDefinition = object({
  ...Object.fromEntries(EFFECT_FIELD_SPECS.flatMap((field) => [field.key, ...(field.aliases ?? [])].map((key) => [key, field.type === "effectRef" ? { type: "array", items: effectSpawn } : field.type === "time" ? { ...number, description: "归一化定义中的时间，单位秒；INI 编辑值则使用字段清单声明的 tick。" } : effectValue]))),
  name: identifier, source: { type: "string", enum: ["custom", "official", "builtin"] },
  raw: object({}, [], { additionalProperties: text }), unknown: object({}, [], { additionalProperties: scalar }),
  rawEntries: { type: "array", items: object({ key: fieldKey, value: text, occurrence }, ["key", "value", "occurrence"]) },
}, ["name"]);
const simulationProperties = {
  effects: { type: "array", items: effectDefinition }, root: text, duration: { anyOf: [nonnegative, { const: "auto" }] },
  timeStep: { type: "number", exclusiveMinimum: 0, maximum: 1 }, seed, scenario, logicBooleanOverrides,
  maxDepth: integer, maxParticles: dimension, mode, loop: boolean, cycles: dimension, includeFrames: boolean,
};
const effectPreviewSchema = object({ ...projectFile, ...simulationProperties, source: text, effectSource: text, officialAssetsRoot: text }, [], {
  anyOf: [{ required: ["effects"] }, { required: ["source"] }, { required: ["project", "path"] }],
});
const modelBytes: JSONSchema = { anyOf: [text, { type: "array", items: { type: "integer", minimum: 0, maximum: 255 } }], description: "OBJ/GLTF 文件可传 UTF-8 原文；二进制文件传 Base64、data URI 或字节数组。" };
const pseudo3dFile = object({ fileName: identifier, data: modelBytes }, ["fileName", "data"]);
const pseudo3dProperties = {
  modelPath: text, model: pseudo3dFile, modelFileName: text, modelData: modelBytes,
  texturePath: text, texture: pseudo3dFile, textureFileName: text, textureData: modelBytes,
  resolution: { type: "integer", minimum: 1, maximum: 1000, default: 128 },
  axis: { type: "string", enum: ["x", "y", "z"] }, rotation: { type: "integer", enum: [0, 90, 180, 270] },
  flipHorizontal: boolean, flipVertical: boolean, reverse: boolean, spriteName: text, outputName: text, name: text,
};
const modelInputRequirements = Object.fromEntries(["project", "path", "modelPath", "model", "modelFileName", "modelData"].map((key) => [key, {
  anyOf: [{ required: [key] }, { required: ["options"], properties: { options: { required: [key] } } }],
}]));
export const BOARD_PART_FIELDS = {
  board: identifier, role: { enum: ["body", "turret", "decal", "asset"] }, target: identifier, expectedRevision: integer,
  layer: integer, frame: integer, x: number, y: number, angle: number, anchor: object({ x: number, y: number }, ["x", "y"], {additionalProperties:false}),
  depth: { enum: ["beforeBody", "afterBody", "onTop"] }, attachedTo: dimension,
};
const boardOperations = {type:"array",minItems:1,maxItems:1024,items:object({
      op: {type:"string",enum:["pixel","line","polyline","polygon","rect","ellipse","fill","replace","copy","stamp","insertTemplate",
        "addLayer","setLayer","moveLayer","deleteLayer","addFrame","setFrame","moveFrame","deleteFrame","anchor","move","rotate","resize"]},
      template:identifier,name:identifier, layer:integer, frame:integer, to:integer, visible:boolean, opacity:{...number,minimum:0,maximum:1},
      durationMs:{...dimension,maximum:60000}, duplicate:boolean, dx:{type:"integer"}, dy:{type:"integer"}, degrees:number, clip:boolean, allFrames:boolean,
      x:number, y:number, x2:integer, y2:integer, width:dimension, height:dimension, color:identifier, from:identifier,
      fill:boolean, points:{type:"array",items:{type:"array",items:integer,minItems:2,maxItems:2}},
      source:rect, flip:{enum:["x","y","both"]}, palette, rows:{type:"array",items:text},
    },["op"],{additionalProperties:false})};
const planProperties = { operations: { type: "array", minItems: 1, items: { type: "object" } }, intent: text, metadata: { type: "object" } };

/** 各入口共用的操作契约；能力列表与 GraphQL 双向映射仅从此处派生。 */
export const VISUAL_OPERATION_CONTRACTS: Readonly<Record<string, VisualOperationContract>> = {
  capabilities: { graphqlField: "visualCapabilities", worker: true, inputSchema: object({ project: identifier }) },
  assets: { graphqlField: "visualAssets", worker: false, inputSchema: object({ project: identifier }) },
  references: { graphqlField: "visualReferences", worker: true, inputSchema: object({
    project: identifier, source: referenceSource, kind: { type: "string", enum: ["unit", "image"] }, query: text,
    width: dimension, height: dimension, frames: dimension,
    transparency: { enum: ["opaque", "binary", "partial", "empty"] },
    dominantColor: { type: "string", pattern: "^#[a-fA-F0-9]{6}$" },
    unit: identifier, details: boolean, thumbnail: boolean,
    offset: integer, limit: { ...dimension, maximum: 50 },
  }) },
  inspect: { graphqlField: "visualInspect", worker: true, inputSchema: object({ ...imageProperties, source: referenceSource, alpha: boolean, includeImage: boolean, expectedHash: referenceHash }, [], imageSource) },
  "pixel-board": { graphqlField: "visualPixelBoard", worker: true, inputSchema: object({
      ...projectFile, name: identifier, action: { type: "string", enum: ["list", "sample", "template", "create", "read", "preview", "palette", "draw", "undo", "redo", "export", "export-parts"] },
    expectedRevision: integer, width: {...dimension,maximum:VISUAL_LIMITS.maxSide}, height: {...dimension,maximum:VISUAL_LIMITS.maxSide},
    layer:integer, frame:integer, view:{enum:["layer","composite"]}, sheet:boolean, columns:dimension, frameCount:{...dimension,maximum:256},
    offset:integer, limit:{...dimension,maximum:64}, compact:boolean, onion:boolean,
    clusters:{type:"integer",minimum:2,maximum:64}, colorGroups:{type:"array",minItems:1,items:identifier},
    assembly:{anyOf:[identifier,object({
          parts: { type: "array", minItems: 1, maxItems: 32, items: object(BOARD_PART_FIELDS, ["board"], { additionalProperties: false }) },
          angles: { type: "array", minItems: 1, maxItems: 8, items: number }, frame: integer, size: { ...dimension, maximum: 1024 },
        }, ["parts"], { additionalProperties: false }), object({
      unit:identifier, bindings:{type:"object",minProperties:1,maxProperties:32,additionalProperties:identifier},
      angles:{type:"array",minItems:1,maxItems:8,items:number}, frame:integer, size:{...dimension,maximum:1024},
    },["unit","bindings"],{additionalProperties:false})]},
    paletteMode:{enum:["warn","strict","free"]}, replacePalette:boolean, savePalette:boolean,
    referenceImages:{type:"array", minItems:1, maxItems:16, items:object({source:referenceSource,path:identifier,region:rect,expectedHash:referenceHash},["path"],{additionalProperties:false})},
    region: rect, zoom: {...dimension,maximum:32}, blockSize: dimension, palette, includeImage: boolean,
    operations:boardOperations, template:identifier, diff:boolean,
    variants:{type:"array",minItems:2,maxItems:6,items:object({label:identifier,operations:boardOperations,palette},["label","operations"],{additionalProperties:false})},
  },["project","action"]) },
  "import-png": { graphqlField: "visualImportPng", worker: true, inputSchema: object({ project: identifier, fileName: identifier, png: { type: "string", contentEncoding: "base64" } }, ["project", "png"]) },
  "alpha-clean": { graphqlField: "visualAlphaClean", worker: true, inputSchema: object({ ...projectFile, includeImage: boolean }, ["project", "path"]) },
  "pixel-repair": { graphqlField: "visualPixelRepair", worker: true, inputSchema: object({ ...projectFile, includeImage: boolean, grid, totalFrames: dimension }, ["project", "path"]) },
  "frame-compare": { graphqlField: "visualFrameCompare", worker: true, inputSchema: object({ ...projectFile, preview: identifier }, ["project", "path", "preview"]) },
  unit: { graphqlField: "visualUnit", worker: true, inputSchema: object({
    ...projectFile, source: referenceSource, ...renderProperties, document: animationDocument, officialAssetsRoot: text,
    walkTime: motionTime, motion,
    includeEffects: boolean, effectSource: text, effectRoot: text, effectDuration: simulationProperties.duration, effectMode: mode, effectSeed: seed, effectScenario: scenario,
  }, ["project", "path"]) },
  segment: { graphqlField: "visualSegment", worker: true, inputSchema: object({ ...imageProperties, options: object({
    alphaThreshold: { type: "number", minimum: 0, maximum: 255 }, mergeDistance: nonnegative, connectivity: { const: 4 },
    atlas: { anyOf: [boolean, object({ columns: { ...dimension, maximum: 256 }, gap: integer, margin: integer })] },
  }) }, [], imageSource) },
  extract: { graphqlField: "visualExtract", worker: true, inputSchema: object({ ...imageProperties, options: object({
    rects: { type: "array", items: rect }, alphaThreshold: { type: "number", minimum: 0, maximum: 255 }, padding: integer,
    detectionScale: dimension, sobelThreshold: { type: "number", minimum: 0, maximum: 1 }, minRegionArea: dimension, mergeDistance: nonnegative,
  }) }, [], imageSource) },
  "team-color": { graphqlField: "visualTeamColor", worker: true, inputSchema: object({ ...imageProperties, options: object({
    mode: { type: "string", enum: ["legacy", "static", "original", "green", "sample"] }, threshold: number, greenBoost: number,
    targetColor: object({ r: { type: "number", minimum: 0, maximum: 255 }, g: { type: "number", minimum: 0, maximum: 255 }, b: { type: "number", minimum: 0, maximum: 255 } }, ["r", "g", "b"]),
  }) }, [], imageSource) },
  transform: { graphqlField: "visualTransform", worker: true, inputSchema: object({ ...imageProperties, steps: { type: "array", items: { oneOf: [
    object({ op: { const: "crop" }, rect }, ["op", "rect"]),
    object({ op: { const: "resize" }, width: dimension, height: dimension, filter: { type: "string", enum: ["nearest", "smooth"] } }, ["op", "width", "height"]),
    object({ op: { const: "flip" }, axis: { type: "string", enum: ["x", "y", "both"] } }, ["op", "axis"]),
    object({ op: { const: "rotate" }, degrees: { type: "integer", enum: [0, 90, 180, 270] } }, ["op", "degrees"]),
    object({ op: { const: "composite" }, image: rgba, x: number, y: number, blend: { type: "string", enum: ["source-over", "multiply", "screen", "add"] } }, ["op", "image"]),
  ] } } }, ["steps"], imageSource) },
  animate: { graphqlField: "visualAnimate", graphqlAliases: ["animationDocument"], worker: true, inputSchema: object({
    ...projectFile, document: animationSource, operations: animationSource, animation: text, playTime: nonnegative, sourceTime: nonnegative, time: nonnegative,
    animations: (animationDocument["properties"] as Readonly<Record<string, JSONSchema>>)["animations"]!,
  }, [], { anyOf: [{ required: ["document"] }, { required: ["operations"] }, { required: ["animations"] }, { required: ["project", "path"] }] }) },
  "animation-edit": { graphqlField: "visualAnimationEdit", graphqlAliases: ["animationEdit"], worker: true, inputSchema: object({ ...projectFile, ...animationEditProperties }, ["project", "path"], animationEditConstraint), sessionInputSchema: animationSessionInputSchema },
  render: { graphqlField: "visualRender", worker: true, inputSchema: object({
    ...renderProperties, document: animationSource, options: object(renderProperties),
    animations: (animationDocument["properties"] as Readonly<Record<string, JSONSchema>>)["animations"]!,
  }, [], { anyOf: [{ required: ["document"] }, { required: ["animations"] }] }) },
  effects: { graphqlField: "visualEffects", worker: true, inputSchema: object({ ...simulationProperties, options: object(simulationProperties) }, [], {
    anyOf: [{ required: ["effects"] }, { required: ["options"], properties: { options: { required: ["effects"] } } }],
  }) },
  "effect-preview": { graphqlField: "visualEffectPreview", graphqlAliases: ["effectPreview"], worker: true, inputSchema: effectPreviewSchema },
  "effect-trace": { graphqlField: "visualEffectTrace", graphqlAliases: ["effectTrace"], worker: true, inputSchema: effectPreviewSchema },
  "effect-scenario": { graphqlField: "visualEffectScenario", graphqlAliases: ["effectScenario"], worker: true, inputSchema: effectPreviewSchema },
  "effect-atlas": { graphqlField: "visualEffectAtlas", graphqlAliases: ["effectAtlas"], worker: true, inputSchema: object({
    ...projectFile, ...editProperties, officialAssetsRoot: text, root: text, name: text, frame: integer,
  }, ["project", "path"], editConstraint) },
  "effect-edit": { graphqlField: "visualEffectEdit", worker: true, inputSchema: object({ ...projectFile, ...editProperties }, [], { ...sourceOrFile, ...editConstraint }), sessionInputSchema },
  "motion-review": { graphqlField: "visualMotionReview", worker: true, inputSchema: object({
    ...projectFile, source: referenceSource, kind: { type: "string", enum: ["animation", "walk", "effect"], default: "animation" }, quality: { type: "string", enum: ["low", "medium", "high", "extreme", "max"], default: "medium" },
    animation: text, document: animationDocument, root: text, effectSource: text, seed, scenario, logicBooleanOverrides, hiddenDecals, officialAssetsRoot: text,
    motion, duration: { ...motionTime, description: "移动预览时长，默认 2 秒。" },
  }, ["project", "path"]) },
  "pseudo-3d": { graphqlField: "visualPseudo3d", worker: true, inputSchema: object({ ...projectFile, ...pseudo3dProperties, options: object({ ...projectFile, ...pseudo3dProperties }) }, [], {
    anyOf: [modelInputRequirements["model"],
      { allOf: [modelInputRequirements["modelFileName"], modelInputRequirements["modelData"]] },
      { allOf: [modelInputRequirements["project"], { anyOf: [modelInputRequirements["path"], modelInputRequirements["modelPath"]] }] },
    ],
  }) },
  "encode-png": { graphqlField: "visualEncodePng", worker: true, inputSchema: object(imageProperties, [], imageSource) },
  "decode-file": { graphqlField: "visualDecodeFile", worker: true, inputSchema: object(projectFile, ["path"]) },
  plan: { graphqlField: "visualCreatePlan", worker: true, inputSchema: object({
    project: identifier, planId: identifier, ...planProperties, options: object(planProperties), attachments: { type: "array", items: { type: "object" } },
  }, [], { anyOf: [{ required: ["operations"] }, { required: ["options"], properties: { options: { required: ["operations"] } } }] }) },
  serve: { graphqlField: "visualServerControl", graphqlAliases: ["visualServer"], worker: false, inputSchema: object({
    project: identifier, action: { type: "string", enum: ["start", "status", "stop"], default: "status" }, options: { type: "object" },
  }) },
  screenshot: { graphqlField: "visualScreenshot", worker: false, inputSchema: object({
    project: identifier, action: { type: "string", enum: ["capture", "inbox"], default: "capture" }, mode: { type: "string", enum: ["capture", "inbox"] }, limit: { type: "integer", minimum: 1, maximum: 8 },
  }) },
};

export const VISUAL_WORKER_OPERATIONS = Object.entries(VISUAL_OPERATION_CONTRACTS).filter(([, contract]) => contract.worker).map(([operation]) => operation);
export const GRAPHQL_FIELD_OPERATIONS: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(VISUAL_OPERATION_CONTRACTS).flatMap(([operation, contract]) => [contract.graphqlField, ...(contract.graphqlAliases ?? [])].map((field) => [field, operation])));
export const GRAPHQL_OPERATION_FIELDS: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(VISUAL_OPERATION_CONTRACTS).map(([operation, contract]) => [operation, contract.graphqlField]));

export const VISUAL_INTERFACE_OPERATIONS = {
  worker: VISUAL_WORKER_OPERATIONS,
  graphql: Object.keys(VISUAL_OPERATION_CONTRACTS),
} as const;
