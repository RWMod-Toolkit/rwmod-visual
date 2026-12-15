import { describe, expect, it } from "vitest";
import { animationComponents, beginLatestRequest, effectDirectValues, effectEditFromActivity, effectSceneMetrics, effectSectionSource, effectSourceTime, isLatestRequest, mergeEffectSectionSource, previewEffectParticle, rebaseDocument, renderDiagnostics } from "./app-helpers.js";

function fakeDocument() {
  return { createElement: () => ({ className: "", textContent: "" }) };
}

describe("GUI Effect 辅助逻辑", () => {
  it("按旧名称替换 raw 小节并保留 CRLF 与相邻源码", () => {
    const source = "[core]\r\nname:demo\r\n\r\n[effect_old]\r\n# 保留\r\nlife:10\r\n\r\n[action_x]\r\na:1\r\n";
    const snippet = effectSectionSource(source, "old").replace("effect_old", "effect_new").replace("life:10", "life:20");
    const updated = mergeEffectSectionSource(source, "old", snippet);
    expect(updated).toBe("[core]\r\nname:demo\r\n\r\n[effect_new]\r\n# 保留\r\nlife:20\r\n\r\n[action_x]\r\na:1\r\n");
    expect(updated).not.toContain("effect_old");
  });

  it("用 textContent 渲染不可信诊断", () => {
    const container = { children: [], replaceChildren(...children) { this.children = children; } };
    renderDiagnostics(container, [{ severity: "error", code: "TEST", message: "<img onerror=blocked>" }], fakeDocument());
    expect(container.children).toEqual([{ className: "diagnostic-item error", textContent: "TEST: <img onerror=blocked>" }]);
  });

  it("优先镜像批量 edits 并兼容旧 edit", () => {
    const edits = [{ op: "remove", name: "smoke", key: "life" }];
    expect(effectEditFromActivity({ details: { edits, edit: { name: "legacy", values: {} } } })).toEqual({ edits });
    expect(effectEditFromActivity({ details: { edit: { name: "legacy", values: {} } } })).toEqual({ name: "legacy", values: {} });
  });

  it("只允许最后一次异步请求更新界面状态", async () => {
    const state = {};
    const applied = [];
    const finish = async (requestId, delay) => {
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (isLatestRequest(state, requestId)) applied.push(requestId);
    };
    const first = beginLatestRequest(state);
    const firstRun = finish(first, 10);
    const second = beginLatestRequest(state);
    await Promise.all([firstRun, finish(second, 0)]);
    expect(applied).toEqual([second]);
  });

  it("把 Canvas 拖动换算为位置、速度、旋转与等比缩放", () => {
    const base = { start: { x: 10, y: 10 }, center: { x: 10, y: 10 }, distance: 10, scale: 2, values: { x: 1, y: 2, speedX: 0, speedY: 0, scaleFrom: 1, scaleTo: 2 } };
    expect(effectDirectValues({ ...base, mode: "position" }, { x: 14, y: 6 })).toEqual({ x: 3, y: 4 });
    expect(effectDirectValues({ ...base, mode: "velocity" }, { x: 70, y: -50 })).toEqual({ speedX: 1, speedY: 1 });
    expect(effectDirectValues({ ...base, mode: "rotation" }, { x: 10, y: 20 })).toEqual({ rotation: 90 });
    expect(effectDirectValues({ ...base, mode: "scale" }, { x: 30, y: 10 })).toEqual({ scaleFrom: 2, scaleTo: 4 });
  });

  it("按共享 bounds/camera 取景并保留世界坐标原点", () => {
    const metrics = effectSceneMetrics({ bounds: { minX: 10, minY: -10, maxX: 110, maxY: 10 }, camera: { x: 60, y: 0, scale: 0.01 } }, 600, 400);
    expect(metrics).toEqual({ scale: 5.2, originX: -12, originY: 200 });
    expect(effectSceneMetrics({ camera: { x: 5, y: -2, scale: 0.1 } }, 180, 180)).toEqual({ scale: 10, originX: 40, originY: 70 });
  });

  it("Effect 循环播放时间映射回单次源码时间", () => {
    const result = { sourceDuration: 2, playDuration: 6, duration: 6 };
    expect(effectSourceTime(result, 2)).toBe(2);
    expect(effectSourceTime(result, 2.5)).toBe(0.5);
    expect(effectSourceTime(result, 6)).toBe(2);
  });

  it("动画冲突重试只重放本地变化并保留 Agent 的其它路径", () => {
    const base = { animations: [{ tracks: [{ keyframes: [{ time: 0, values: { x: 0 } }, { time: 1, values: { x: 10 } }] }] }] };
    const local = structuredClone(base); local.animations[0].tracks[0].keyframes[1].values.x = 12;
    const latest = structuredClone(base); latest.animations[0].tracks[0].keyframes[0].values.x = 3;
    expect(rebaseDocument(base, local, latest).animations[0].tracks[0].keyframes.map((item) => item.values.x)).toEqual([3, 12]);
  });

  it("组件树使用稳定 ID 并推导父子世界坐标", () => {
    const components = animationComponents({ objects: [{ kind: "body", id: "root", x: 10, y: 20, rotation: 90 }, { kind: "turret", id: "gun", parent: "root", x: 2, y: 0, rotation: 15 }] });
    expect(components.map((item) => item.id)).toEqual(["body:root", "turret:gun"]);
    expect(components[1].world).toMatchObject({ x: 10, y: 22, rotation: 105, unknownParent: false });
  });

  it("把直接操控草稿实时映射到当前粒子而不改写源码", () => {
    const particle = { x: 10, y: 20, rotation: 30, scale: 1.5, scaleX: 1.5, scaleY: 3, age: 0.5, life: 1 };
    const original = { x: 1, y: 2, speedX: 0, speedY: 0, rotation: 10 };
    const draft = { x: 4, y: 6, speedX: 1, speedY: -1, rotation: 40, scaleFrom: 2, scaleTo: 4 };
    expect(previewEffectParticle(particle, original, draft)).toMatchObject({ x: 43, y: -6, rotation: 60, scale: 3, scaleX: 3, scaleY: 6 });
  });
});
