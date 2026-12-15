import type { EffectFieldSpec } from "./effect-fields.js";
import type { VisualOperationContract } from "./operations.js";

/** 视觉扩展统一的诊断项。诊断内容不依赖主工具包的类型。 */
export interface VisualDiagnostic {
  readonly severity: "error" | "warning" | "info";
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface VisualArtifact {
  readonly path: string;
  readonly mime: string;
  readonly bytes: number;
  readonly sha256?: string;
}

export interface VisualEnvelope<T> {
  readonly ok: boolean;
  readonly data: T | null;
  readonly diagnostics: readonly VisualDiagnostic[];
  readonly warnings: readonly string[];
  readonly artifacts: readonly VisualArtifact[];
}

export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export interface RgbaImageWire {
  readonly width: number;
  readonly height: number;
  /** JSONL 中使用 Base64；本地调用也接受 number[]。 */
  readonly data: string | readonly number[];
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SpriteFrame {
  readonly index: number;
  readonly sourceRect: Rect;
  readonly pivotOffset: { readonly x: number; readonly y: number };
  readonly image: RgbaImage;
  readonly area: number;
}

/** 精灵图集的稳定排版参数。默认 8 列、2px 间距、透明边距 0。 */
export interface AtlasOptions {
  readonly columns?: number;
  readonly gap?: number;
  readonly margin?: number;
}

export interface AtlasFrame {
  readonly index: number;
  readonly sourceRect: Rect;
  readonly atlasRect: Rect;
  readonly pivotOffset: { readonly x: number; readonly y: number };
}

export interface SpriteAtlas {
  readonly image: RgbaImage;
  readonly columns: number;
  readonly rows: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly gap: number;
  readonly margin: number;
  readonly frames: readonly AtlasFrame[];
}

export interface SegmentOptions {
  readonly alphaThreshold?: number;
  readonly mergeDistance?: number;
  readonly connectivity?: 4;
  readonly atlas?: AtlasOptions | boolean;
}

export interface SegmentResult {
  readonly frames: readonly SpriteFrame[];
  readonly width: number;
  readonly height: number;
  readonly atlas?: SpriteAtlas;
}

export interface ExtractOptions {
  readonly rects?: readonly Rect[];
  readonly alphaThreshold?: number;
  readonly padding?: number;
  /** 自动检测时把最长边限制到该像素数，参考网页默认为 1000。 */
  readonly detectionScale?: number;
  /** 归一化 Sobel 梯度阈值，默认 0.18。 */
  readonly sobelThreshold?: number;
  /** 连通区域最小面积（检测缩放后的像素），默认 4。 */
  readonly minRegionArea?: number;
  /** 自动检测区域之间的合并距离，默认 2px。 */
  readonly mergeDistance?: number;
}

export interface ExtractResult {
  readonly frames: readonly SpriteFrame[];
  readonly autoDetected: boolean;
}

export interface TeamColorOptions {
  readonly threshold?: number;
  readonly greenBoost?: number;
  /** legacy 兼容网页；static 使用原版 R/B<G 规则；sample 使用 targetColor。 */
  readonly mode?: "legacy" | "static" | "original" | "green" | "sample";
  readonly targetColor?: { readonly r: number; readonly g: number; readonly b: number };
}

export interface TeamColorResult {
  readonly image: RgbaImage;
  readonly changedPixels: number;
  readonly threshold: number;
}

export type TransformStep =
  | { readonly op: "crop"; readonly rect: Rect }
  | { readonly op: "resize"; readonly width: number; readonly height: number; readonly filter?: "nearest" | "smooth" }
  | { readonly op: "flip"; readonly axis: "x" | "y" | "both" }
  | { readonly op: "rotate"; readonly degrees: 0 | 90 | 180 | 270 }
  | { readonly op: "composite"; readonly image: RgbaImage; readonly x?: number; readonly y?: number; readonly blend?: "source-over" | "multiply" | "screen" | "add" };

export interface TransformResult {
  readonly image: RgbaImage;
  readonly applied: readonly TransformStep[];
  readonly warnings: readonly string[];
}

export interface LogicBooleanResult {
  readonly known: boolean;
  readonly value?: boolean;
  readonly raw: string;
}

export interface VisualObject {
  readonly kind: "arm" | "body" | "turret" | "leg" | "effect" | "decal" | "imageStack" | string;
  readonly id?: string;
  readonly image?: string;
  readonly imagePath?: string;
  readonly x?: number | string;
  readonly y?: number | string;
  readonly rotation?: number | string;
  readonly scale?: number | string;
  readonly scaleX?: number | string;
  readonly scaleY?: number | string;
  readonly alpha?: number | string;
  readonly visible?: boolean | string;
  readonly [key: string]: unknown;
}

export interface VisualRenderLayer {
  readonly part?: "middle" | "foot" | "shadow";
  readonly kind: string;
  readonly id?: string;
  readonly image?: string;
  readonly x: number;
  readonly y: number;
  readonly rotation: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly alpha: number;
  readonly visible: boolean;
  readonly unknownLogicBooleans: readonly string[];
}

export interface VisualRenderResult {
  readonly layers: readonly VisualRenderLayer[];
  readonly poses: readonly InterpolatedPose[];
  readonly diagnostics: readonly VisualDiagnostic[];
  readonly image?: RgbaImage;
}

export interface EffectSpawn {
  /** GUI/Agent 之间的稳定节点标识，不写入原始 SpawnList。 */
  readonly id?: string;
  /** 节点来自同名链字段的第几个原文条目；不写入 SpawnList。 */
  readonly fieldOccurrence?: number;
  readonly effect: string;
  readonly at: number;
  readonly count?: number;
  /** 名称解析范围：裸名先查自定义，再回退内置。 */
  readonly scope?: "auto" | "custom" | "builtin";
  /** 生成链触发点；未提供时按 create 处理。 */
  readonly trigger?: "create" | "death" | "trail" | "failure" | "time";
  /** 引擎 spawnChance；只用于静态预览，不替代运行时 LogicBoolean。 */
  readonly chance?: number;
  /** 原版 SpawnList 的递归门槛（若存在）。 */
  readonly recursionLimit?: number;
  /** 未识别的原文，供 GUI/诊断回显。 */
  readonly raw?: string;
  /** 未识别的括号参数；结构化编辑后仍按原键和值写回。 */
  readonly rawParameters?: Readonly<Record<string, string>>;
}

export interface EffectSimulationOptions {
  /** 显式时长；auto 按根 Effect 及其生成链终点推导。 */
  readonly duration?: number | "auto";
  readonly timeStep?: number;
  readonly seed?: number | string;
  /** 仅影响本次静态预览，不会改写 Effect 原文。键为完整 LogicBoolean 表达式。 */
  readonly logicBooleanOverrides?: Readonly<Record<string, boolean>>;
  /** 仅用于本次预览的环境假设，不代表真实引擎状态。 */
  readonly scenario?: "land" | "water" | "fog" | "offscreen" | "attached-alive" | "attached-dead";
  readonly maxDepth?: number;
  readonly maxParticles?: number;
  /** play/replay/loop/chain 只影响时间轴输出，不改变配置。 */
  readonly mode?: "play" | "replay" | "loop" | "chain";
  readonly loop?: boolean;
  readonly cycles?: number;
  readonly startTime?: number;
  /** 返回每个固定步长的活动粒子快照。 */
  readonly includeFrames?: boolean;
  /** 默认 true；关闭后允许测试用自定义采样间隔。 */
  readonly fixedStep?: boolean;
}

export interface EffectParticle {
  readonly index: number;
  readonly time: number;
  readonly x: number;
  readonly y: number;
  readonly height?: number;
  readonly rotation: number;
  readonly alpha: number;
  readonly effect: string;
  readonly depth: number;
  /** 下列字段仅在生命周期时间轴采样时提供。 */
  readonly age?: number;
  readonly life?: number;
  readonly endTime?: number;
  readonly frame?: number;
  readonly scale?: number;
  readonly scaleX?: number;
  readonly scaleY?: number;
  readonly visible?: boolean;
  readonly image?: string;
  readonly imageShadow?: string;
  readonly shadow?: boolean;
  readonly imageAnchorY?: number;
  readonly drawLayer?: number;
  readonly drawType?: string;
  readonly blendMode?: string;
  readonly color?: string | number;
  readonly teamColorRatio?: number;
}

export interface EffectFrame {
  readonly time: number;
  readonly particles: readonly EffectParticle[];
}

export interface EffectEvent {
  readonly kind: "spawn" | "despawn" | "chain" | "diagnostic";
  readonly time: number;
  readonly effect: string;
  readonly depth: number;
  readonly instance?: number;
  readonly parent?: string;
  readonly parentInstance?: number;
  readonly trigger?: "create" | "death" | "trail" | "failure" | "time";
  readonly chance?: number;
  readonly roll?: number;
  readonly reason?: string;
}

export interface EffectSimulationResult {
  readonly particles: readonly EffectParticle[];
  readonly steps: number;
  /** 单次 Effect/生成链的源码时间范围。 */
  readonly sourceDuration?: number;
  /** loop/cycles 展开后的播放时间范围；与 duration 相同。 */
  readonly playDuration?: number;
  /** 完整生成链在当前 seed 下的自然终点。 */
  readonly chainDuration?: number;
  readonly duration: number;
  /** 未受显式 duration 截断前，按本次 seed 得到的自然终点。 */
  readonly naturalDuration?: number;
  readonly seed: number;
  readonly diagnostics: readonly VisualDiagnostic[];
  readonly timeStep?: number;
  readonly ticks?: number;
  readonly frames?: readonly EffectFrame[];
  readonly frameTimeDomain?: "playTime";
  readonly events?: readonly EffectEvent[];
  readonly scenario?: Readonly<{ readonly id: string; readonly label: string; readonly assumptions: readonly string[] }>;
  readonly bounds?: Readonly<{ readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number }>;
  readonly camera?: Readonly<{ readonly x: number; readonly y: number; readonly scale: number }>;
  readonly unknownAssumptions?: readonly string[];
}

export type AnimationValue = number | string | boolean | null;

export interface AnimationKeyframe {
  readonly time: number;
  readonly values: Readonly<Record<string, AnimationValue>>;
  readonly raw?: string;
}

export type AnimationTargetKind = "arm" | "body" | "turret" | "leg" | "effect" | "decal" | string;

export interface AnimationTrack {
  readonly target: AnimationTargetKind;
  readonly id?: string;
  readonly keyframes: readonly AnimationKeyframe[];
}

export interface VisualAnimation {
  readonly name: string;
  readonly onActions?: readonly string[];
  readonly loop?: boolean;
  readonly pingPong?: boolean;
  readonly blendIn?: number;
  readonly blendOut?: number;
  readonly playbackRate?: number;
  readonly tracks: readonly AnimationTrack[];
  readonly [key: string]: unknown;
}

export interface AnimationDocument {
  readonly schemaVersion: "1.0.0";
  readonly sourcePath?: string;
  readonly graphics?: Readonly<Record<string, AnimationValue>>;
  readonly arm?: readonly Readonly<Record<string, AnimationValue>>[] | Readonly<Record<string, AnimationValue>>;
  readonly body?: readonly Readonly<Record<string, AnimationValue>>[] | Readonly<Record<string, AnimationValue>>;
  readonly turret?: readonly Readonly<Record<string, AnimationValue>>[] | Readonly<Record<string, AnimationValue>>;
  readonly leg?: readonly Readonly<Record<string, AnimationValue>>[] | Readonly<Record<string, AnimationValue>>;
  readonly effect?: readonly Readonly<Record<string, AnimationValue>>[] | Readonly<Record<string, AnimationValue>>;
  readonly decal?: readonly Readonly<Record<string, AnimationValue>>[] | Readonly<Record<string, AnimationValue>>;
  readonly imageStack?: readonly Readonly<Record<string, AnimationValue>>[];
  readonly objects?: readonly (Readonly<Record<string, AnimationValue>> | VisualObject)[];
  readonly rawIni?: string;
  readonly rawFragments?: readonly string[];
  readonly coordinateSystem?: {
    readonly xAxis: "right";
    readonly yAxis: "up";
    readonly origin: "object-anchor";
    readonly angle: "counterclockwise";
  };
  readonly animations: readonly VisualAnimation[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

export interface InterpolatedPose {
  readonly target: AnimationTargetKind;
  readonly id?: string;
  readonly time: number;
  readonly values: Readonly<Record<string, AnimationValue>>;
}

export interface VisualCapabilities {
  readonly protocolVersion: "visual/1.0";
  readonly sharp: boolean;
  readonly pixelAlgorithms: readonly string[];
  readonly operations: readonly string[];
  readonly interfaceOperations?: Readonly<Record<string, readonly string[]>>;
  readonly limits?: Readonly<Record<string, number>>;
  readonly interfaces?: readonly ("worker" | "cli" | "mcp" | "graphql" | "websocket" | "ui")[];
  readonly effectFields?: readonly EffectFieldSpec[];
  readonly operationContracts?: Readonly<Record<string, VisualOperationContract>>;
  readonly contractHash?: string;
}
