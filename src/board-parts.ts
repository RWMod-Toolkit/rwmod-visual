import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { BOARD_PART_FIELDS } from "./operations.js";
import { managedDirectory, safeProjectFile } from "./art.js";
import { boardCells, checkSize, fail, renderBoard, type Board } from "./board-document.js";
import { integer } from "./board-pixels.js";
import { encodePngRgba } from "./codec.js";
import { visualOk } from "./result.js";

type Input = Record<string, unknown>;
type Active = { name: string; revision: number; board: Board; baseRevision?: number };

export function linkedBoard(db: DatabaseSync, name: string, active?: Active) {
  if (active?.name === name) return active;
  const row = db.prepare("SELECT b.revision,s.document FROM boards b JOIN snapshots s ON s.name=b.name AND s.pos=b.pos WHERE b.name=?").get(name);
  if (!row) fail("找不到联动画板：" + name);
  return { name, revision: Number(row["revision"]), board: JSON.parse(String(row["document"])) as Board };
}

function coordinate(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 16384) fail("坐标或角度超出范围");
  return value;
}

// 预览与导出使用相同的画板快照、贴图引用和支点换算。
export function captureParts(db: DatabaseSync, parts: unknown, active?: Active) {
  if (!Array.isArray(parts) || !parts.length || parts.length > 32) fail("请提供 1 至 32 项 parts");
  const targets = new Set<string>();
  let pixels = 0;
  const counts = { body: 0, turret: 0, decal: 0, asset: 0 };
  const rows = parts.map((p: Input) => {
    if (!p || typeof p !== "object" || Array.isArray(p)) fail("分件必须是对象");
    for (const key of Object.keys(p)) {
      if (!Object.hasOwn(BOARD_PART_FIELDS, key) || p[key] === null) fail("无效的分件字段：" + key);
    }
    const board = p["board"], role = p["role"] ?? "asset";
    if (typeof board !== "string" || !board.trim() || /[\u0000-\u001f]/u.test(board)) fail("需要有效的分件画板名");
    if (role !== "body" && role !== "turret" && role !== "decal" && role !== "asset") fail("未知分件类型");
    const index = ++counts[role];
    const target = p["target"] ?? (role === "body" ? "body.png" : role + "-" + index + ".png");
    if (typeof target !== "string" || !/\.png$/iu.test(target) || target.length > 512 ||
      target.split("/").some(s => !s || s.startsWith(".") || s !== s.trim() || s.endsWith(".") || /[\\:*?"<>|#;{}$\u0000-\u001f]/u.test(s))) fail("分件目标必须是项目相对 PNG 路径");
    if (target.split("/").some(s => /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(s))) fail("分件目标包含系统保留名：" + target);
    const key = target.normalize("NFC").toLowerCase();
    if ([...targets].some(other => key.startsWith(other + "/") || other.startsWith(key + "/"))) fail("分件目标不能同时作为目录：" + target);
    if (targets.has(key)) fail("分件目标重复：" + target);
    targets.add(key);
    const { board: doc, revision } = linkedBoard(db, board, active);
    if (p["expectedRevision"] !== undefined && p["expectedRevision"] !== ((active?.name === board ? active.baseRevision : undefined) ?? revision))
      throw new Error("RWMOD_VISUAL_BOARD_CONFLICT：" + board + " 当前版本为 " + revision);
    const { width, height, frames, layers } = doc;
    checkSize(width, height, layers.length, frames.length);
    const layer = p["layer"] === undefined ? undefined : integer(p["layer"], 0, layers.length - 1);
    const frame = p["frame"] === undefined ? undefined : integer(p["frame"], 0, frames.length - 1);
    if ((role === "turret" || role === "decal") && frames.length > 1 && frame === undefined) fail(board + " 有多帧，请选择分件 frame");
    const frameCount = frame === undefined ? frames.length : 1;
    pixels += width * height * frameCount;
    if (pixels > 16_777_216 || width * frameCount > 16384) fail("分件总面积或图集宽度过大，请分批导出");
    const image = renderBoard(doc, boardCells(db, board), { layer: layer ?? 0, frame: frame ?? 0 },
      { sheet: frameCount > 1, view: layer === undefined ? "composite" : "layer" }).image;
    const pivot = p["anchor"] ?? (layer === undefined ? { x: width / 2, y: height / 2 } : layers[layer]!.anchor);
    if (!pivot || typeof pivot !== "object" || Object.keys(pivot).some(k => k !== "x" && k !== "y")) fail("anchor 只接受 x 和 y");
    const anchor = { x: coordinate((pivot as Input)["x"]), y: coordinate((pivot as Input)["y"]) };
    const dx = width / 2 - anchor.x, dy = height / 2 - anchor.y;
    const x = coordinate(p["x"] ?? 0), y = coordinate(p["y"] ?? 0), angle = coordinate(p["angle"] ?? 0);
    const depth = p["depth"] ?? "onTop";
    if (depth !== "beforeBody" && depth !== "afterBody" && depth !== "onTop") fail("无效装饰层级");
    if (role !== "decal" && p["depth"] !== undefined) fail("depth 仅用于 decal");
    if (role === "body" && (angle || !Number.isInteger(x + dx) || !Number.isInteger(dy - y))) fail("本体朝上，贴图偏移应为整数");
    const parent = p["attachedTo"] === undefined ? undefined : integer(p["attachedTo"], 1, 32);
    if (parent && role !== "turret") fail("attachedTo 仅用于旋转部件");
    return { board, revision, role, target, ref: "ROOT:" + target, width, height, frameCount, layer, frame, anchor, x, y, angle, depth, parent, dx, dy, image, referenceSources:doc.referenceSources };
  });
  const bodies = rows.filter(r => r.role === "body"), body = bodies[0];
  if (bodies.length > 1 || (!body && rows.some(r => r.role !== "asset"))) fail("临时装配需要且只能有一个 body");
  const turrets = rows.filter(r => r.role === "turret");
  const lines: string[] = [];
  if (body) {
    lines.push("[graphics]", "image:" + body.ref, "total_frames:" + body.frameCount);
    // 原版默认把本体半宽高向下取整，奇数帧会损失一行或一列。
    if (body.width % 2 || body.height % 2) lines.push("image_floatingPointSize:true");
    if (body.x + body.dx) lines.push("image_offsetX:" + (body.x + body.dx));
    if (body.dy - body.y) lines.push("image_offsetY:" + (body.dy - body.y));
    if (turrets.length === 1) lines.push("image_turret:" + turrets[0]!.ref);
    for (const [i, t] of turrets.entries()) {
      lines.push("", "[turret_" + (i + 1) + "]", "x:" + t.x, "y:" + t.y, "idleDir:" + t.angle, "canShoot:false");
      if (turrets.length > 1) lines.push("image:" + t.ref);
      if (t.parent) {
        if (!turrets[t.parent - 1] || t.parent === i + 1 || turrets[t.parent - 1]!.parent) fail("父挂点须引用另一座未挂接的旋转部件序号");
        lines.push("attachedTo:" + t.parent);
      }
      if (t.dx) lines.push("image_drawOffsetX:" + (-t.dx));
      if (t.dy) lines.push("image_drawOffsetY:" + (-t.dy));
    }
    for (const [i, d] of rows.filter(r => r.role === "decal").entries()) {
      const rad = d.angle * Math.PI / 180;
      const x = d.x + d.dx * Math.cos(rad) - d.dy * Math.sin(rad);
      const y = d.y - d.dx * Math.sin(rad) - d.dy * Math.cos(rad);
      lines.push("", "[decal_part" + (i + 1) + "]", "layer:" + d.depth, "image:" + d.ref,
        "xOffsetRelative:" + Number(x.toFixed(6)), "yOffsetRelative:" + Number(y.toFixed(6)), "dirOffset:" + d.angle);
    }
  }
  return { rows, body, ini: lines.length ? lines.join("\n") + "\n" : undefined };
}

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function targetHash(root: string, target: string, signal?: AbortSignal) {
  let path = root;
  const parts = target.split("/");
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const info = await lstat(path).catch(e => { if (e.code !== "ENOENT") throw e; });
    if (!info) return null;
    if (info.isSymbolicLink() || (index === parts.length - 1 ? !info.isFile() : !info.isDirectory())) {
      fail("目标须是项目内无链接的普通文件：" + target);
    }
  }
  if (relative(path, await safeProjectFile({ project: root, path: target }))) fail("分件路径已变化：" + target);
  const hasher = createHash("sha256");
  for await (const chunk of createReadStream(path, {signal})) hasher.update(chunk);
  return hasher.digest("hex");
}

export async function exportParts(root: string, snapshot: ReturnType<typeof captureParts>, signal?: AbortSignal) {
  const planId = randomUUID();
  const dir = await managedDirectory(root, ".rwmod/plans");
  const stage = join(dir, ".parts-" + planId);
  const artifacts = [], operations = [], parts = [];
  await mkdir(stage);
  try {
    await mkdir(join(stage, "assets"));
    for (const [index, row] of snapshot.rows.entries()) {
      signal?.throwIfAborted();
      const { target, board, revision, frame, layer, width, height, frameCount, anchor, image } = row;
      const expectedHash = await targetHash(root, target, signal);
      const name = "part-" + (index + 1) + ".png", artifact = ".rwmod/plans/" + planId + "/assets/" + name;
      const data = encodePngRgba(image), sha256 = hash(data);
      await writeFile(join(stage, "assets", name), data, { flag: "wx", signal });
      const meta = { path: artifact, mime: "image/png", bytes: data.length, sha256 };
      artifacts.push(meta);
      const changed = sha256 !== expectedHash;
      parts.push({ board, revision, changed, role: row.role, reference: row.ref, layer, frame, target, anchor, width, height, frameCount, sheetWidth: image.width, sheetHeight: image.height, ...meta, referenceSources:row.referenceSources });
      if (changed) operations.push({ kind: "replaceAsset", target, artifact, expectedHash, artifactHash: sha256, bytes: data.length, mime: meta.mime, overwrite: expectedHash !== null });
    }
    signal?.throwIfAborted();
    await rename(stage, join(dir, planId));
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
  return visualOk({ parts, ini: snapshot.ini, planInput: { planId, intent: "导出画板分件", operations } }, { artifacts });
}
