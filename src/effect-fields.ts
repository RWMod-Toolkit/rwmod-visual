export type EffectFieldGroup = "lifecycle" | "image" | "motion" | "chain" | "visibility" | "resource" | "extension";
export type EffectFieldType = "boolean" | "integer" | "float" | "time" | "color" | "file" | "fileList" | "effectRef" | "enum" | "string";
export type EffectFieldUnit = "tick" | "second" | "degree" | "pixel" | "ratio" | "framePerTick";

export interface EffectFieldSpec {
  readonly key: string;
  readonly label: string;
  readonly aliases?: readonly string[];
  readonly group: EffectFieldGroup;
  readonly type: EffectFieldType;
  readonly unit?: EffectFieldUnit;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly choices?: readonly string[];
  readonly default?: string | number | boolean;
  readonly source: "knowledge" | "extension" | "legacy";
  readonly sourceSpecId: string;
}

type FieldOptions = Omit<EffectFieldSpec, "key" | "label" | "group" | "type" | "source" | "sourceSpecId">;

function knowledge(key: string, label: string, group: EffectFieldGroup, type: EffectFieldType, options: FieldOptions = {}): EffectFieldSpec {
  return { key, label, group, type, source: "knowledge", sourceSpecId: `rwmod:1.15:property:effect_*.${key}`, ...options };
}

function extension(key: string, label: string, group: EffectFieldGroup, type: EffectFieldType, options: FieldOptions = {}): EffectFieldSpec {
  return { key, label, group, type, source: "extension", sourceSpecId: `rwmod-visual:1.0:field:${key}`, ...options };
}

/** 随扩展发布的 Effect 字段清单；前 74 项与知识库 effect 代码表一一对应。 */
export const EFFECT_FIELD_SPECS: readonly EffectFieldSpec[] = [
  knowledge("life", "生命周期", "lifecycle", "time", { unit: "tick", min: 0, default: 200 }),
  knowledge("lifeRandom", "生命周期随机偏差", "lifecycle", "time", { aliases: ["life_random"], unit: "tick", min: 0, default: 0 }),
  knowledge("delayedStartTimer", "延迟创建", "lifecycle", "time", { aliases: ["delayed_start_timer"], unit: "tick", min: 0, default: 0 }),
  knowledge("delayedStartTimerRandom", "延迟随机偏差", "lifecycle", "time", { aliases: ["delayed_start_timer_random"], unit: "tick", min: 0, default: 0 }),
  knowledge("fadeInTime", "淡入时间", "lifecycle", "time", { aliases: ["fade_in_time"], unit: "tick", min: 0, default: 0 }),
  knowledge("fadeOut", "生命周期淡出", "lifecycle", "boolean", { default: true }),

  knowledge("attachedToUnit", "附着到来源", "visibility", "boolean", { default: true }),
  knowledge("liveAfterAttachedDies", "附着目标死亡后保留", "visibility", "boolean", { default: true }),
  knowledge("createWhenOffscreen", "允许画面外创建", "visibility", "boolean", { default: false }),
  knowledge("createWhenZoomedOut", "允许缩放时创建", "visibility", "boolean", { default: true }),
  knowledge("createWhenOverLiquid", "允许液体上创建", "visibility", "boolean", { default: true }),
  knowledge("createWhenOverLand", "允许陆地上创建", "visibility", "boolean", { default: true }),
  knowledge("showInFog", "在战争迷雾中显示", "visibility", "boolean", { default: false }),

  knowledge("image", "主体图像", "image", "file"),
  knowledge("imageShadow", "阴影图像", "image", "file"),
  knowledge("stripIndex", "内置图集", "image", "string"),
  knowledge("total_frames", "总帧数", "image", "integer", { aliases: ["totalFrames"], min: 1, step: 1, default: 1 }),
  knowledge("frame_width", "单帧宽度", "image", "integer", { aliases: ["frameWidth"], unit: "pixel", min: 1, step: 1 }),
  knowledge("frame_height", "单帧高度", "image", "integer", { aliases: ["frameHeight"], unit: "pixel", min: 1, step: 1 }),
  knowledge("frameIndex", "初始帧", "image", "integer", { min: 0, step: 1, default: 0 }),
  knowledge("frameIndexRandom", "初始帧随机偏差", "image", "integer", { min: 0, step: 1, default: 0 }),
  knowledge("animateFrameStart", "动画开始帧", "image", "integer", { aliases: ["animate_frame_start"], min: 0, step: 1, default: 0 }),
  knowledge("animateFrameStartRandomAdd", "动画随机起始增量", "image", "integer", { aliases: ["animate_frame_start_random_add"], min: 0, step: 1, default: 0 }),
  knowledge("animateFrameEnd", "动画结束帧", "image", "integer", { aliases: ["animate_frame_end"], min: 0, step: 1, default: 0 }),
  knowledge("animateFramePingPong", "动画往返", "image", "boolean", { aliases: ["animate_frame_ping_pong"], default: false }),
  knowledge("animateFrameLooping", "动画循环", "image", "boolean", { aliases: ["animate_frame_looping"], default: false }),
  knowledge("animateFrameSpeed", "动画帧速度", "image", "float", { aliases: ["animate_frame_speed"], unit: "framePerTick", min: 0, default: 0.5 }),
  knowledge("animateFrameSpeedRandom", "动画帧速度随机偏差", "image", "float", { aliases: ["animate_frame_speed_random"], unit: "framePerTick", min: 0, default: 0 }),
  knowledge("drawType", "绘制类型", "image", "enum", { choices: ["normal", "displacement"], default: "normal" }),
  knowledge("drawUnderUnits", "绘制在单位下方", "image", "boolean", { default: false }),
  knowledge("shadow", "绘制阴影", "image", "boolean", { default: false }),
  knowledge("color", "叠加颜色", "image", "color", { default: "#FFFFFFFF" }),
  knowledge("teamColorRatio", "队伍色比例", "image", "float", { unit: "ratio", min: 0, max: 1, step: 0.05, default: 0 }),
  knowledge("alpha", "不透明度", "image", "float", { min: 0, step: 0.05, default: 1 }),

  knowledge("xOffsetRelative", "相对 X 偏移", "motion", "float", { unit: "pixel", default: 0 }),
  knowledge("xOffsetRelativeRandom", "相对 X 随机偏差", "motion", "float", { unit: "pixel", min: 0, default: 0 }),
  knowledge("yOffsetRelative", "相对 Y 偏移", "motion", "float", { unit: "pixel", default: 0 }),
  knowledge("yOffsetRelativeRandom", "相对 Y 随机偏差", "motion", "float", { unit: "pixel", min: 0, default: 0 }),
  knowledge("xOffsetAbsolute", "世界 X 偏移", "motion", "float", { unit: "pixel", default: 0 }),
  knowledge("xOffsetAbsoluteRandom", "世界 X 随机偏差", "motion", "float", { unit: "pixel", min: 0, default: 0 }),
  knowledge("yOffsetAbsolute", "世界 Y 偏移", "motion", "float", { unit: "pixel", default: 0 }),
  knowledge("yOffsetAbsoluteRandom", "世界 Y 随机偏差", "motion", "float", { unit: "pixel", min: 0, default: 0 }),
  knowledge("hOffset", "高度偏移", "motion", "float", { unit: "pixel", default: 0 }),
  knowledge("hOffsetRandom", "高度随机偏差", "motion", "float", { unit: "pixel", min: 0, default: 0 }),
  knowledge("dirOffset", "初始角度偏移", "motion", "float", { unit: "degree", default: 0 }),
  knowledge("dirOffsetRandom", "初始角度随机偏差", "motion", "float", { unit: "degree", min: 0, default: 0 }),
  knowledge("pivotOffset", "局部坐标轴角度", "motion", "float", { unit: "degree", default: 0 }),
  knowledge("pivotOffsetRandom", "局部坐标轴随机偏差", "motion", "float", { unit: "degree", min: 0, default: 0 }),
  knowledge("xSpeedRelative", "相对 X 速度", "motion", "float", { default: 0 }),
  knowledge("xSpeedRelativeRandom", "相对 X 速度随机偏差", "motion", "float", { min: 0, default: 0 }),
  knowledge("ySpeedRelative", "相对 Y 速度", "motion", "float", { default: 0 }),
  knowledge("ySpeedRelativeRandom", "相对 Y 速度随机偏差", "motion", "float", { min: 0, default: 0 }),
  knowledge("xSpeedAbsolute", "世界 X 速度", "motion", "float", { default: 0 }),
  knowledge("xSpeedAbsoluteRandom", "世界 X 速度随机偏差", "motion", "float", { min: 0, default: 0 }),
  knowledge("ySpeedAbsolute", "世界 Y 速度", "motion", "float", { default: 0 }),
  knowledge("ySpeedAbsoluteRandom", "世界 Y 速度随机偏差", "motion", "float", { min: 0, default: 0 }),
  knowledge("hSpeed", "高度速度", "motion", "float", { default: 0 }),
  knowledge("hSpeedRandom", "高度速度随机偏差", "motion", "float", { min: 0, default: 0 }),
  knowledge("dirSpeed", "旋转速度", "motion", "float", { unit: "degree", default: 0 }),
  knowledge("dirSpeedRandom", "旋转速度随机偏差", "motion", "float", { unit: "degree", min: 0, default: 0 }),
  knowledge("scaleFrom", "起始缩放", "motion", "float", { min: 0, default: 1 }),
  knowledge("scaleTo", "结束缩放", "motion", "float", { min: 0, default: 1 }),
  knowledge("alwaysStartDirAtZero", "固定世界初始角度", "motion", "boolean", { aliases: ["alwayStartDirAtZero"], default: false }),
  knowledge("atmospheric", "空气阻力与扰动", "motion", "boolean", { default: false }),
  knowledge("physics", "启用物理", "motion", "boolean", { default: false }),
  knowledge("physicsGravity", "物理重力", "motion", "float", { min: 0, default: 1 }),

  knowledge("alsoEmitEffects", "创建后生成", "chain", "effectRef"),
  knowledge("alsoEmitEffectsOnDeath", "死亡时生成", "chain", "effectRef"),
  knowledge("ifSpawnFailsEmitEffects", "失败替代效果", "chain", "effectRef"),
  knowledge("trailEffect", "尾迹效果", "chain", "effectRef"),
  knowledge("trailEffectRate", "尾迹间隔", "chain", "time", { aliases: ["trail_effect_rate"], unit: "tick", min: 0, default: 6 }),
  knowledge("alsoPlaySound", "创建时音效", "chain", "fileList"),
  knowledge("spawnChance", "生成概率", "chain", "float", { unit: "ratio", min: 0, max: 1, step: 0.05, default: 1 }),

  knowledge("priority", "资源优先级", "resource", "enum", { choices: ["verylow", "low", "high", "veryhigh", "critical"], default: "high" }),

  extension("scaleXFrom", "起始 X 缩放", "extension", "float", { min: 0 }),
  extension("scaleXTo", "结束 X 缩放", "extension", "float", { min: 0 }),
  extension("scaleYFrom", "起始 Y 缩放", "extension", "float", { min: 0 }),
  extension("scaleYTo", "结束 Y 缩放", "extension", "float", { min: 0 }),
  extension("blendMode", "混合模式", "extension", "enum", { choices: ["alpha", "additive"], default: "alpha" }),
  extension("imageAnchor", "图像锚点", "extension", "enum", { choices: ["top", "center", "bottom"], default: "center" }),
  extension("imageAnchorY", "图像纵向锚点", "extension", "float", { unit: "ratio", min: 0, max: 1, step: 0.05 }),
  extension("renderExtensionId", "渲染扩展 ID", "extension", "string", { aliases: ["render_extension_id"] }),
  extension("renderExtensionVariant", "渲染扩展变体", "extension", "string", { aliases: ["render_extension_variant"] }),
  { key: "spawn", label: "旧式定时生成", group: "chain", type: "effectRef", aliases: ["spawnEffects"], source: "legacy", sourceSpecId: "rwmod-visual:1.0:legacy:spawn" },
];

export const EFFECT_FIELD_GROUP_LABELS: Readonly<Record<EffectFieldGroup, string>> = {
  lifecycle: "生命周期",
  image: "图像与绘制",
  motion: "位置与运动",
  chain: "生成链与声音",
  visibility: "可见性与附着",
  resource: "资源策略",
  extension: "扩展字段",
};

const FIELD_BY_KEY = new Map<string, EffectFieldSpec>();
for (const field of EFFECT_FIELD_SPECS) {
  FIELD_BY_KEY.set(field.key.toLocaleLowerCase("en"), field);
  for (const alias of field.aliases ?? []) FIELD_BY_KEY.set(alias.toLocaleLowerCase("en"), field);
}

export function effectFieldSpec(key: string): EffectFieldSpec | undefined {
  return FIELD_BY_KEY.get(key.trim().toLocaleLowerCase("en"));
}
