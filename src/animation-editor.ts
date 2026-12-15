import { parseAnimationDocument } from "./animation.js";
import type { AnimationDocument, AnimationValue, VisualAnimation, VisualObject } from "./types.js";

export type AnimationEditOperation =
  | Readonly<{ op: "setKeyframe"; animation: string; target: string; id?: string; index?: number; time: number; values: Readonly<Record<string, AnimationValue>> }>
  | Readonly<{ op: "removeKeyframes"; animation: string; target: string; id?: string; indices: readonly number[] }>
  | Readonly<{ op: "moveKeyframes"; animation: string; target: string; id?: string; indices: readonly number[]; delta: number }>
  | Readonly<{ op: "createTrack"; animation: string; target: string; id?: string }>
  | Readonly<{ op: "removeTrack"; animation: string; target: string; id?: string }>
  | Readonly<{ op: "setObject"; kind: string; id?: string; values: Readonly<Record<string, AnimationValue>> }>
  | Readonly<{ op: "setAnimation"; animation: string; values: Readonly<{ loop?: boolean; pingPong?: boolean; playbackRate?: number }> }>;

const key = (target: string, id?: string) => `${target}:${id ?? ""}`;
const finiteTime = (value: number, name: string) => {
  if (!Number.isFinite(value) || value < 0 || value > 1_800) throw new Error(`RWMOD_VISUAL_ANIMATION_EDIT_INVALID：${name} 必须是 0..1800 的有限秒数`);
  return Math.round(value * 1000) / 1000;
};

function animationValue(document: AnimationDocument, name: string): VisualAnimation {
  const animation = document.animations.find((item) => item.name === name);
  if (!animation) throw new Error(`RWMOD_VISUAL_ANIMATION_UNKNOWN：找不到动画 ${name}`);
  return animation;
}

function trackValue(animation: VisualAnimation, target: string, id?: string) {
  const track = animation.tracks.find((item) => key(item.target, item.id) === key(target, id));
  if (!track) throw new Error(`RWMOD_VISUAL_ANIMATION_TRACK_UNKNOWN：找不到轨道 ${key(target, id)}`);
  return track;
}

function indices(value: readonly number[], length: number): number[] {
  const result = [...new Set(value)];
  if (result.some((item) => !Number.isInteger(item) || item < 0 || item >= length)) throw new Error("RWMOD_VISUAL_ANIMATION_KEYFRAME_UNKNOWN：关键帧索引超出范围");
  return result.sort((left, right) => left - right);
}

/** GUI、CLI 与 MCP 共用的有序动画编辑；只返回规范文档，不写文件。 */
export function editAnimationDocument(source: AnimationDocument, edits: readonly AnimationEditOperation[]): Readonly<{ document: AnimationDocument; edits: readonly AnimationEditOperation[] }> {
  let document = structuredClone(parseAnimationDocument(source)) as AnimationDocument;
  for (const edit of edits) {
    if (!edit || typeof edit !== "object" || typeof edit.op !== "string") throw new Error("RWMOD_VISUAL_ANIMATION_EDIT_INVALID：动画编辑必须是对象");
    if (edit.op === "setObject") {
      const objects = [...(document.objects ?? [])] as VisualObject[];
      const index = objects.findIndex((item) => key(item.kind, item.id) === key(edit.kind, edit.id));
      if (index < 0) throw new Error(`RWMOD_VISUAL_ANIMATION_OBJECT_UNKNOWN：找不到组件 ${key(edit.kind, edit.id)}`);
      objects[index] = { ...objects[index]!, ...edit.values } as VisualObject;
      document = { ...document, objects };
      continue;
    }
    const animationIndex = document.animations.findIndex((item) => item.name === edit.animation);
    const animation = animationValue(document, edit.animation);
    if (edit.op === "setAnimation") {
      if (edit.values.playbackRate !== undefined && (!Number.isFinite(edit.values.playbackRate) || edit.values.playbackRate < 0)) throw new Error("RWMOD_VISUAL_ANIMATION_EDIT_INVALID：playbackRate 必须是非负有限数字");
      document = { ...document, animations: document.animations.map((item, index) => index === animationIndex ? { ...item, ...edit.values } : item) };
      continue;
    }
    const tracks = [...animation.tracks];
    const trackIndex = tracks.findIndex((item) => key(item.target, item.id) === key(edit.target, edit.id));
    if (edit.op === "createTrack") {
      if (trackIndex >= 0) throw new Error(`RWMOD_VISUAL_ANIMATION_TRACK_EXISTS：轨道 ${key(edit.target, edit.id)} 已存在`);
      tracks.push({ target: edit.target, ...(edit.id === undefined ? {} : { id: edit.id }), keyframes: [] });
    } else if (edit.op === "removeTrack") {
      if (trackIndex < 0) throw new Error(`RWMOD_VISUAL_ANIMATION_TRACK_UNKNOWN：找不到轨道 ${key(edit.target, edit.id)}`);
      tracks.splice(trackIndex, 1);
    } else {
      const track = trackValue(animation, edit.target, edit.id);
      const keyframes = [...track.keyframes];
      if (edit.op === "setKeyframe") {
        const frame = { time: finiteTime(edit.time, "time"), values: edit.values };
        if (edit.index === undefined) keyframes.push(frame);
        else {
          if (!Number.isInteger(edit.index) || edit.index < 0 || edit.index >= keyframes.length) throw new Error("RWMOD_VISUAL_ANIMATION_KEYFRAME_UNKNOWN：关键帧索引超出范围");
          keyframes[edit.index] = { ...keyframes[edit.index]!, ...frame };
        }
      } else if (edit.op === "removeKeyframes") {
        for (const index of indices(edit.indices, keyframes.length).reverse()) keyframes.splice(index, 1);
      } else {
        const selected = indices(edit.indices, keyframes.length);
        if (!Number.isFinite(edit.delta)) throw new Error("RWMOD_VISUAL_ANIMATION_EDIT_INVALID：delta 必须是有限秒数");
        for (const index of selected) keyframes[index] = { ...keyframes[index]!, time: finiteTime(keyframes[index]!.time + edit.delta, "移动后的 time") };
      }
      keyframes.sort((left, right) => left.time - right.time);
      tracks[trackIndex] = { ...track, keyframes };
    }
    document = { ...document, animations: document.animations.map((item, index) => index === animationIndex ? { ...animation, tracks } : item) };
  }
  return { document: parseAnimationDocument(document), edits };
}
