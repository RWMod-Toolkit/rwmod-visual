import { vector } from "./leg-motion.js";
import { createRgbaImage } from "./pixels.js";
import { diagnostic } from "./result.js";
import type { RgbaImage, VisualDiagnostic, VisualObject } from "./types.js";

export function isLimb(object: VisualObject): boolean {
  return (object.kind === "leg" || object.kind === "arm") && object.id !== "graphics";
}

// 原版按编号分别装载腿、臂；部件 copyFrom 在文件和段继承完成后才生效。
export function resolveLimbs(objects: readonly VisualObject[], diagnostics: VisualDiagnostic[]): VisualObject[] {
  const result: VisualObject[] = [];
  for (const kind of ["leg", "arm"]) {
    const byId = new Map<number, VisualObject>();
    for (const item of objects.filter(o => o.kind === kind && isLimb(o)).sort((a, b) => Number(a.id) - Number(b.id))) {
      const id = Number(item.id);
      const parentId = Number(item["copyFrom"] ?? 0);
      const parent = byId.get(parentId);
      if (!Number.isInteger(id) || id < 1 || id > 20 || (parentId !== 0 && !parent)) {
        diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_LIMB_REFERENCE", `${kind}_${item.id} 编号或 copyFrom 无效，无法解析此部件`));
        continue;
      }
      const limb: VisualObject = {
        lockMovement: kind === "arm", ...parent, ...item,
        x: item.x ?? 0, y: item.y ?? 0, endDirOffset: item["endDirOffset"] ?? 0, hidden: item["hidden"] ?? false,
        image_middle: item["image_middle"] ?? item["image_leg"] ?? item.image ?? parent?.["image_middle"],
        image_end: item["image_end"] ?? item["image_foot"] ?? parent?.["image_end"],
        image_end_shadow: item["image_end_shadow"] ?? item["image_foot_shadow"] ?? parent?.["image_end_shadow"],
      };
      if (limb["drawUnderAllUnits"] && limb["drawOverBody"]) {
        diagnostics.push(diagnostic("warning", "RWMOD_VISUAL_LIMB_ORDER", `${kind}_${id} 不能同时在全部单位下方和本体上方绘制`));
        continue;
      }
      byId.set(id, limb);
      result.push(limb);
    }
  }
  return result;
}

/** 原版以脚为轴，按脚到连接点的距离对称截取腿段；脚和脚影使用完整贴图。 */
export function projectSprite(source: RgbaImage, degrees: number, scale: number, worldX: number, worldY: number, part?: "middle" | "foot" | "shadow" | "integerBody", distanceSquared?: number): RgbaImage | undefined {
  const middle = distanceSquared !== undefined;
  const half = source.height / 2;
  const extent = middle && distanceSquared < (half - 2) ** 2 ? Math.round(Math.sqrt(Math.trunc(distanceSquared))) : half;
  if (extent === 0 || scale <= 0) return undefined;
  const top = Math.trunc(half - extent);
  const rows = Math.trunc(half + extent) - top;
  const integerBody = part === "integerBody";
  const w = middle || (integerBody && source.width > 1) ? 2 * Math.floor(source.width / 2) : source.width;
  const h = middle ? 2 * extent : integerBody && source.height > 1 ? 2 * Math.floor(half) : source.height;
  const left = part && !integerBody ? Math.floor(w / 2) : w / 2;
  if (!w || !rows) return undefined;
  const pivotY = middle ? extent : part && !integerBody ? Math.floor(half) : h / 2;
  const quadrant = ((degrees % 360) + 360) % 360;
  const { x: cos, y: sin } = quadrant === 0 ? { x: 1, y: 0 }
    : part === "integerBody" && quadrant % 90 === 0
      ? { x: quadrant === 180 ? -1 : 0, y: quadrant === 90 ? 1 : quadrant === 270 ? -1 : 0 }
      : vector(degrees);
  // 组合时锚点取整，采样时保留余数，否则斜向走动会出现一像素跳动。
  const fracX = worldX - Math.round(worldX);
  const fracY = worldY - Math.round(worldY);
  // 在目标像素中心逆采样，一次完成原版矩形映射、缩放和绕轴旋转。
  const rx = Math.max(left, w - left);
  const ry = Math.max(pivotY, h - pivotY);
  const cx = Math.ceil((Math.abs(rx * cos) + Math.abs(ry * sin)) * scale + Math.abs(fracX) - 1e-9);
  const cy = Math.ceil((Math.abs(rx * sin) + Math.abs(ry * cos)) * scale + Math.abs(fracY) - 1e-9);
  const out = createRgbaImage(Math.max(1, cx * 2), Math.max(1, cy * 2));
  for (let y = 0; y < out.height; y++) {
    const dy = (y + 0.5 - cy - fracY) / scale;
    for (let x = 0; x < out.width; x++) {
      const dx = (x + 0.5 - cx - fracX) / scale;
      const u = dx * cos + dy * sin + left;
      const v = -dx * sin + dy * cos + pivotY;
      if (u < 0 || u >= w || v < 0 || v >= h) continue;
      const offset = ((top + Math.floor(v * rows / h)) * source.width + Math.floor(u * source.width / w)) * 4;
      out.data.set(source.data.subarray(offset, offset + 4), (y * out.width + x) * 4);
    }
  }
  return out;
}
