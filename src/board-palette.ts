import { inspectPng, libraryInput, safeProjectFile } from "./art.js";
import { boardCells, fail, type Board } from "./board-document.js";
import { color, hex, integer, regionOf } from "./board-pixels.js";
import { decodeRasterFile, encodePngRgba } from "./codec.js";
import { cropRgba, createRgbaImage } from "./pixels.js";
import type { Rect, RgbaImage } from "./types.js";

type Input = Record<string, unknown>;
type Sample = { pixels: number; x: number; y: number; layer: number };
const limit = 256;

// 保留精确 RGBA。透明区的隐藏颜色不会进入色板。
function tally(image: RgbaImage, counts: Map<number,Sample>, layer: number) {
  const { data, width } = image;
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  let overflow = false;
  for (let i = 0; i < bytes.length; i += 4) {
    if (!bytes[i+3]) continue;
    const c = bytes.readUInt32BE(i);
    const sample = counts.get(c);
    if (sample) sample.pixels++;
    else if (counts.size < 65536) counts.set(c,{pixels:1, x:(i/4)%width, y:Math.floor(i/4/width), layer});
    else overflow = true;
  }
  return overflow;
}

const families = {
  neutral:"中性灰", coolGray:"冷灰", warm:"暖色", green:"绿色", cool:"冷色", translucent:"半透明", team:"队伍色候选",
};
function family(rgba: number, team: boolean): keyof typeof families {
  const r = rgba>>>24, g = (rgba>>>16)&255, b = (rgba>>>8)&255;
  if (team) return "team";
  if ((rgba & 255) < 128) return "translucent";
  if (Math.max(r,g,b)-Math.min(r,g,b) <= 6) return "neutral";
  if (b>r && b>=g && g>=r && b-r<=26) return "coolGray";
  if (g>r && g>b) return "green";
  return r>=b ? "warm" : "cool";
}

// 先隔离静态队伍色候选，再按加权方差拆分。每组只选参考图里真实存在的颜色。
function clusterColors(colors: [number,number][], count: number, weights: Map<number,number>) {
  const points = colors.map(([rgba,pixels])=>{
    const r = rgba>>>24, g = (rgba>>>16)&255, b = (rgba>>>8)&255, a = rgba&255;
    const light = 0.299*r + 0.587*g + 0.114*b;
    const team = r===b && g>r;
    return {rgba,pixels,team,light,weight:weights.get(rgba)! * a/255,
      values:[light,(r-g)*(team ? 0.3 : 0.9),(b-g)*(team ? 0.3 : 0.9),a*0.45]};
  });
  type Point = typeof points[number];
  function group(items: Point[]) {
    const weight = items.reduce((sum,p)=>sum+p.weight,0);
    const center = [0,1,2,3].map(i=>items.reduce((sum,p)=>sum+p.values[i]!*p.weight,0)/weight);
    const variance = center.map((mean,i)=>items.reduce((sum,p)=>sum+(p.values[i]!-mean)**2*p.weight,0));
    const score = Math.max(...variance);
    return {items,center,score:items.length===1 ? -1 : score,axis:variance.indexOf(score)};
  }
  const groups = [false,true].map(team=>points.filter(p=>p.team===team)).filter(items=>items.length).map(group);
  while (groups.length < Math.min(count,points.length)) {
    const target = groups.reduce((a,b)=>a.score>=b.score?a:b);
    const {items,axis,center} = target;
    items.sort((a,b)=>a.values[axis]!-b.values[axis]! || a.rgba-b.rgba);
    const split = Math.max(1,items.findIndex(p=>p.values[axis]!>=center[axis]!));
    groups.splice(groups.indexOf(target),1,group(items.slice(0,split)),group(items.slice(split)));
  }
  return groups.map(({items,center})=>{
    const distance = (p: Point)=>center.reduce((sum,v,i)=>sum+(p.values[i]!-v)**2,0);
    const pick = items.reduce((a,b)=>distance(a)<=distance(b)?a:b);
    const role = pick.team ? "team" : (pick.rgba&255)<128 ? "translucent" :
      pick.light < 64 ? "shadow" : pick.light > 155 ? "highlight" : "midtone";
    return {pick,info:{group:family(pick.rgba,pick.team),role,members:items.length,pixels:items.reduce((s,p)=>s+p.pixels,0)}};
  }).sort((a,b)=>Object.keys(families).indexOf(a.info.group)-Object.keys(families).indexOf(b.info.group) || a.pick.light-b.pick.light);
}

export async function referenceColors(project: string, references: unknown, signal?: AbortSignal, sample = false, clusters?: unknown, filter?: unknown) {
  if (!Array.isArray(references) || !references.length || references.length > 16) fail("一次需要 1 至 16 张参考图");
  const totals = new Map<number,number>();
  const weights = new Map<number,number>();
  const images: {source:string; path:string; region:Rect; visiblePixels:number; colorCount:number}[] = [];
  const perImage: Map<number,Sample>[] = [];
  for (const ref of references as Input[]) {
    signal?.throwIfAborted();
    const path = ref?.["path"], source = ref?.["source"] ?? "project";
    if ((source !== "project" && source !== "library") || typeof path !== "string" ||
        /(?:^|[\\/])\.\.?([\\/]|$)|:|^[\\/]/u.test(path) || !/\.(png|jpe?g|webp|bmp)$/iu.test(path)) fail("参考图需要项目或图库内的图片相对路径");
    const input = source === "library" ? await libraryInput({source,path}) : {project,path};
    if (!input) throw new Error("RWMOD_VISUAL_REFERENCE_UNCONFIGURED：未配置本地参考素材目录，可改用项目图片");
    const image = /\.png$/iu.test(path) ? await inspectPng(input) : (await decodeRasterFile(await safeProjectFile(input))).image;
    const region = ref["region"] === undefined ? {x:0,y:0,width:image.width,height:image.height} : regionOf(image,ref["region"]);
    const part = ref["region"] === undefined ? image : cropRgba(image,region);
    const counts = new Map<number,Sample>();
    if (tally(part,counts,0)) fail("参考图颜色超过 65536 种，请用 region 选取有代表性的部分");
    let visiblePixels = 0;
    for (const [c,s] of counts) {
      totals.set(c,(totals.get(c) ?? 0)+s.pixels);
      visiblePixels += s.pixels;
    }
    // 每张参考图的权重相同，避免一张多帧图集淹没小分件的材质色。
    if (clusters !== undefined && visiblePixels) {
      const norm = [...counts.values()].reduce((sum,s)=>sum+Math.sqrt(s.pixels),0);
      for (const [c,s] of counts) weights.set(c,(weights.get(c) ?? 0)+Math.sqrt(s.pixels)/norm);
    }
    if (totals.size > 65536) fail("合并颜色超过 65536 种，请缩小取色范围");
    if (sample) {
      images.push({source,path,region,visiblePixels,colorCount:counts.size});
      perImage.push(counts);
    }
  }
  if (!totals.size) fail("参考区域完全透明，没有可提取的颜色");
  const all = clusters === undefined ? undefined : clusterColors([...totals],integer(clusters,2,64),weights);
  const groups = all && Object.entries(families).map(([id,label])=>({id,label,count:all.filter(c=>c.info.group===id).length})).filter(g=>g.count);
  if (filter !== undefined && (!groups || !Array.isArray(filter) || !filter.length ||
    filter.some(key=>!groups.some(g=>g.id===key)))) fail("请使用本次聚类结果 groups 中的色组名称");
  const grouped = Array.isArray(filter) ? all?.filter(c=>filter.includes(c.info.group)) : all;
  const sorted: [number,number][] = grouped ? grouped.map(({pick})=>[pick.rgba,pick.pixels])
    : [...totals].sort(([a,x],[b,y])=>y-x || a-b);
  return {total:totals.size, groups, colors:sorted.map(([rgba])=>hex(rgba)), images, page(offset:number, size:number) {
    const colors = sorted.slice(offset,offset+size).map(([rgba,pixels],i)=>({
      color:hex(rgba),pixels,...(grouped ? {cluster:grouped[offset+i]!.info} : {}),
      usage:perImage.flatMap((counts,image)=>{
        const hit = counts.get(rgba);
        if (!hit) return [];
        const source = images[image]!;
        return [{image,pixels:hit.pixels,share:hit.pixels/source.visiblePixels,x:source.region.x+hit.x,y:source.region.y+hit.y}];
      }),
    }));
    return {colors,offset,nextOffset:offset+size < sorted.length ? offset+size : null};
  }};
}

export function updateSwatches(board: Board, input: Input, extracted: string[]) {
  const mode = input["paletteMode"] ?? board.paletteMode ?? "warn";
  if (mode !== "warn" && mode !== "strict" && mode !== "free") fail("色板模式应为 warn、strict 或 free");
  const entries = input["palette"] ?? {};
  if (typeof entries !== "object" || Array.isArray(entries)) fail("palette 需要键名到颜色的映射");
  const next = input["replacePalette"] === true ? {} : {...board.swatches};
  if (input["action"] === "palette" || input["action"] === "create" || (input["action"] === "preview" && !input["operations"]) || input["savePalette"] === true) {
    for (const [key,value] of Object.entries(entries)) {
      if (!key.trim() || key.length > 48 || [".","transparent","__proto__"].includes(key) || key.startsWith("#")) fail("色板键无效或与颜色字面量冲突");
      const c = color(value,{});
      if (c) next[key] = hex(c);
    }
  }
  const used = new Set(Object.values(next));
  let count = Object.keys(next).length, omitted = 0, serial = 1;
  const letters = [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"].filter(k=>!Object.hasOwn(next,k));
  if (count > limit) fail("色板最多保留 256 个色键");
  for (const c of extracted) {
    if (used.has(c)) continue;
    if (count === limit) { omitted++; continue; }
    while (Object.hasOwn(next,"C"+serial)) serial++;
    next[letters.shift() ?? "C"+serial++] = c;
    used.add(c);
    count++;
  }
  if (mode === "strict" && !count) fail("严格模式需要至少一个可见颜色");
  board.paletteMode = mode;
  board.swatches = next;
  return omitted;
}

// 色卡与 swatches 保持同一顺序，方格间留透明间距。
export function paletteImage(swatches: Record<string,string>) {
  const colors = Object.values(swatches);
  if (!colors.length) return undefined;
  const cols = Math.min(16,colors.length);
  const image = createRgbaImage(cols*22,Math.ceil(colors.length/cols)*22);
  const raw = Buffer.from(image.data.buffer);
  for (const [i,c] of colors.entries()) {
    const rgba = color(c,{});
    const left = i%cols*22, top = Math.floor(i/cols)*22;
    for (let y=top+1;y<top+21;y++) for (let x=left+1;x<left+21;x++) raw.writeUInt32BE(rgba,4*(y*image.width+x));
  }
  const png = encodePngRgba(image);
  return {width:image.width,height:image.height,mime:"image/png",bytes:png.length,data:Buffer.from(png).toString("base64")};
}

function different(a: number,b: number) {
  return [24,16,8].some(shift=>Math.abs(((a>>>shift)&255)-((b>>>shift)&255)) >= 48);
}

// 检查未混合的原层，避免图层透明度和叠色产生虚假的越界颜色。
export function auditBoard(board: Board, cells: ReturnType<typeof boardCells>, frame: number, all: boolean, sheet: boolean) {
  const allowed = new Set(Object.values(board.swatches ?? {}).map(c=>color(c,{})));
  const samples: Array<Sample & { frame:number; color:string; reason:string }> = [];
  let outside = 0, accents = 0, truncated = false;
  const stats = board.layers.map((_,layer)=>({layer,painted:0,visible:0,occluded:0,hidden:0}));
  const mask = new Uint8Array(board.width*board.height);
  for (const [index,f] of board.frames.entries()) {
    const measure = sheet || index === frame;
    const checkColors = board.paletteMode !== "free" && (all || index === frame);
    if (!measure && !checkColors) continue;
    const counts = new Map<number,Sample>();
    if (measure) mask.fill(0);
    // 自上而下扫描。半透明覆盖时下层仍有贡献，只有完全不透明才记为遮挡。
    for (let layer=f.cells.length-1; layer>=0; layer--) {
      const key = f.cells[layer];
      if (!key) continue;
      const image = cells.load(board,key);
      if (checkColors && tally(image,counts,layer)) truncated = true;
      if (!measure) continue;
      const item = board.layers[layer]!, stat = stats[layer]!;
      for (let i=0; i<mask.length; i++) {
        const a = image.data[i*4+3]!;
        if (!a) continue;
        stat.painted++;
        const opacity = Math.round(a*item.opacity);
        if (!item.visible || !opacity) stat.hidden++;
        else if (mask[i]) stat.occluded++;
        else {
          stat.visible++;
          if (opacity === 255) mask[i] = 1;
        }
      }
    }
    const common = [...counts].filter(([,s])=>s.pixels >= 3).sort((a,b)=>b[1].pixels-a[1].pixels).slice(0,32);
    for (const [c,sample] of counts) {
      const unlisted = allowed.size > 0 && !allowed.has(c);
      const accent = sample.pixels <= 2 && common.length > 0 && common.every(([other])=>different(c,other));
      if (!unlisted && !accent) continue;
      if (unlisted) outside += sample.pixels;
      if (accent) accents += sample.pixels;
      if (samples.length < 24) samples.push({...sample,frame:index,color:hex(c),reason:unlisted ? "outside" : "accent"});
      else truncated = true;
    }
  }
  const layerCoverage = stats.map(s=>({...s,occludedRatio:s.occluded / Math.max(1,s.visible+s.occluded)}));
  return {paletteAudit:{outside,accents,samples,truncated},layerCoverage};
}
