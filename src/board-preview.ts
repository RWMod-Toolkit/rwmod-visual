import { readFile, stat } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { openProject, safeProjectFile } from "./art.js";
import { boardCells, checkSize, fail, renderBoard, type Board, type Selection } from "./board-document.js";
import { integer } from "./board-pixels.js";
import { compositeRgba, createRgbaImage } from "./pixels.js";
import { captureParts, linkedBoard } from "./board-parts.js";
import { draftUnitDocument, loadUnitDocument, renderUnitVisual, type UnitDocumentLoad } from "./unit.js";
import type { RgbaImage } from "./types.js";

type Input = Record<string,unknown>;

export function onionSkin(board: Board, cells: ReturnType<typeof boardCells>, selected: Selection, input: Input, current: RgbaImage) {
  const frame = selected.frame;
  const previous = frame > 0 ? frame-1 : null;
  const next = frame+1 < board.frames.length ? frame+1 : null;
  const neighbor = (index: number | null) => index === null ? undefined :
    renderBoard(board,cells,{...selected,frame:index},input).image.data;
  const left = neighbor(previous), right = neighbor(next);
  const {width,height,data} = current;
  const ghosts = createRgbaImage(width,height);
  let previousPixels = 0, nextPixels = 0;
  const diff = (other: Uint8Array | undefined, i: number) => other && other[i+3] &&
    (other[i] !== data[i] || other[i+1] !== data[i+1] || other[i+2] !== data[i+2] || other[i+3] !== data[i+3]) ? other[i+3]! : 0;
  for (let i=0;i<data.length;i+=4) {
    const a = diff(left,i), b = diff(right,i);
    if (!a && !b) continue;
    if (a) previousPixels++;
    if (b) nextPixels++;
    ghosts.data.set(a && b ? [192,136,255] : a ? [65,202,255] : [255,144,68],i);
    ghosts.data[i+3] = Math.round(Math.max(a,b) * (data[i+3] ? 0.36 : 0.64));
  }
  return {image:compositeRgba(current,ghosts),info:{previous,next,previousPixels,nextPixels}};
}

export async function prepareAssembly(root: string, descriptor: unknown, cached?: (root:string,path:string)=>Promise<UnitDocumentLoad>, imageCache = new Map<string, RgbaImage>()) {
  if (typeof descriptor === "string") {
    if (!/^\.rwmod\/pixel-boards\/[^\\/:]+\.json$/iu.test(descriptor)) fail("联动配置请使用 .rwmod/pixel-boards/ 下的 JSON 文件");
    const path = await safeProjectFile({project:root,path:descriptor});
    if ((await stat(path)).size > 65536) fail("联动配置超过 64 KiB");
    descriptor = JSON.parse((await readFile(path,"utf8")).replace(/^\uFEFF/u,""));
  }
  if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)) fail("请提供联动配置");
  const { unit, bindings, angles = [0], size, frame, parts } = descriptor as Input;
  const keys = parts === undefined ? ["unit","bindings","angles","size","frame"] : ["parts","angles","size","frame"];
  for (const key of Object.keys(descriptor)) if (!keys.includes(key)) fail("未知或不兼容的装配字段：" + key);
  if (!Array.isArray(angles) || !angles.length || angles.length > 8 || angles.some(a => typeof a !== "number" || !Number.isFinite(a) || Math.abs(a) > 3600)) fail("请指定 1 至 8 个有效的炮台偏转角度");
  const side = size === undefined ? undefined : integer(size, 1, 1024);
  if (parts !== undefined) {
    if (!Array.isArray(parts)) fail("parts 需要分件数组");
    return { root, imageCache, parts, angles: angles as number[], side, frame };
  }
  if (typeof unit !== "string" || !/\.ini$/iu.test(unit) || /(^|[\\/])\.|:|^[\\/]/u.test(unit)) fail("联动单位需要项目内的 INI 相对路径");
  if (!bindings || typeof bindings !== "object" || Array.isArray(bindings)) fail("bindings 需要将 INI 中的图片引用映射到画板名");
  const entries = Object.entries(bindings);
  if (!entries.length || entries.length > 32 || entries.some(([ref,name])=>!ref.trim() || typeof name !== "string" || !name.trim())) fail("需要 1 至 32 个有效的画板绑定");
  await safeProjectFile({project:root,path:unit});
  const loaded = cached ? await cached(root,unit) : await loadUnitDocument(root,unit,(await openProject(root)).unit(unit));
  const graphic = (key:string) => loaded.config.get("graphics")?.values.get(key)?.value;
  const body = graphic("image");
  const count = Number(graphic("total_frames") ?? 1);
  return { root, imageCache, unit, loaded, entries, angles: angles as number[], side, body, count, frame, parts: undefined };
}

// 在同一个读视图中捕获所有画板。试画的像素必须在回滚前取出，异步单位渲染在释放写锁后进行。
export function captureAssembly(plan: Awaited<ReturnType<typeof prepareAssembly>>, db: DatabaseSync, name: string, revision: number, board: Board, selected: Selection, sheet: boolean, copies = 1, baseRevision = revision) {
  const images = new Map<string,RgbaImage>();
  const revisions: Record<string,number> = Object.create(null);
  const active = { name, revision, board, baseRevision };
  let frame = 0, count: number, loaded: UnitDocumentLoad, ini: string | undefined;
  let resolvedParts: Input[] | undefined;
  if (plan.parts) {
    const snapshot = captureParts(db, plan.parts, active);
    const { body } = snapshot;
    if (!body || !snapshot.ini) fail("临时装配预览需要指定一个 body");
    ini = snapshot.ini;
    resolvedParts = snapshot.rows.map((r, i) => ({
      ...plan.parts![i], target: r.target, role: r.role,
      ...(plan.parts![i].expectedRevision === undefined ? {} : { expectedRevision: r.revision }),
    }));
    loaded = draftUnitDocument(plan.root, ini);
    count = body.frameCount;
    frame = integer(plan.frame ?? (body.board === name && body.frame === undefined ? selected.frame : 0), 0, count - 1);
    if (!snapshot.rows.some(r => r.role !== "asset" && r.board === name)) fail("联动配置没有绑定当前画板");
    for (const item of snapshot.rows) {
      revisions[item.board] = item.revision;
      if (item.role !== "asset") images.set(item.ref, item.image);
    }
  } else {
    loaded = plan.loaded;
    count = plan.count;
    let pixels = 0;
    for (const [ref, source] of plan.entries) {
      const { board: part, revision: version } = linkedBoard(db, source, active);
      checkSize(part.width, part.height, part.layers.length, part.frames.length);
      revisions[source] = version;
      const isBody = ref === plan.body;
      if (isBody && count !== part.frames.length) fail(`车体画板有 ${part.frames.length} 帧，INI total_frames 为 ${count}`);
      const index = source === name ? selected.frame : 0;
      if (isBody) frame = integer(plan.frame ?? index, 0, count - 1);
      pixels += part.width * part.height * (isBody ? part.frames.length : 1);
      if (pixels > 16_777_216) fail("联动素材总面积超过 16777216 像素");
      images.set(ref, renderBoard(part, boardCells(db, source), { frame: index, layer: 0 }, { sheet: isBody }).image);
    }
    if (!images.has(plan.body ?? "")) frame = integer(plan.frame ?? 0, 0, count - 1);
  }
  if (!Object.hasOwn(revisions, name)) fail("联动配置没有绑定当前画板");
  const frames = sheet && plan.frame === undefined && (plan.parts || images.has(plan.body ?? ""))
    ? Array.from({ length: count }, (_, i) => i) : [frame];
  if (frames.length * plan.angles.length * copies > 32) fail("一次最多预览 32 个装配姿态，请指定 frame 或减少角度");
  return async () => {
    const views: RgbaImage[] = [];
    const used = new Set<string>();
    const missing = new Set<string>();
    const clipped = new Set<string>();
    let complete = true;
    for (const index of frames) for (const turretOffset of plan.angles) {
      const result = await renderUnitVisual(plan.root, plan.unit ?? "draft.ini", {
        loaded, imageCache: plan.imageCache, centerOnUnit: true,
        ...(plan.side ? {width:plan.side,height:plan.side} : {}),boardPreview:{images,frame:index,turretOffset}});
      if (!result.image) fail("未生成联动图像");
      for (const ref of result.assembly.clipped ?? []) clipped.add(ref);
      for (const layer of result.layers) if (layer.image) used.add(layer.image);
      for (const ref of result.assembly.missing) missing.add(ref);
      complete &&= result.assembly.complete;
      views.push(result.image);
    }
    const unused = [...images.keys()].filter(key=>!used.has(key));
    const width = Math.max(...views.map(v=>v.width)), height = Math.max(...views.map(v=>v.height));
    const cols = plan.angles.length;
    const image = createRgbaImage(width*cols,height*frames.length);
    for (const [i,v] of views.entries()) {
      for (let y=0;y<v.height;y++) {
        const offset = (Math.floor(i/cols)*height+y+Math.floor((height-v.height)/2))*image.width+(i%cols)*width+Math.floor((width-v.width)/2);
        image.data.set(v.data.subarray(y*v.width*4,(y+1)*v.width*4),offset*4);
      }
    }
    return { image, info: { unit: plan.unit ?? null, ...(plan.parts ? { parts: resolvedParts, ini } : { bindings: Object.fromEntries(plan.entries) }), size: plan.side, requestedFrame: plan.frame, frame, frames, angles: plan.angles, width, height, revisions, complete: complete && !unused.length, unused, missing: [...missing], clipped: [...clipped] } };
  };
}
