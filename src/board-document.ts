import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { pngInfo } from "./alpha.js";
import { color, drawPixels, integer } from "./board-pixels.js";
import { decodePngRgba, encodePngRgba } from "./codec.js";
import { VISUAL_LIMITS } from "./limits.js";
import { compositeRgba, createRgbaImage } from "./pixels.js";
import type { RgbaImage } from "./types.js";
import type { boardReference } from "./art.js";

type Input = Record<string,unknown>;
type Cell = string | null;
interface Point { x: number; y: number }
export interface Layer { name: string; visible: boolean; opacity: number; anchor: Point }
interface Frame { durationMs: number; cells: Cell[] }
export interface Board {
  referenceSources?: Origin[];
  swatches?: Record<string,string>;
  paletteMode?: "warn" | "strict" | "free";
  width: number; height: number;
  layers: Layer[]; frames: Frame[];
}
export interface Selection { layer: number; frame: number }

export type Origin = Awaited<ReturnType<typeof boardReference>>["origin"];
export function retainSources(board: Board, sources: Origin[]) {
  for (const {source, path, contentHash, license} of sources) {
    const list = board.referenceSources ??= [];
    if (list.some(item => item.source === source && item.path === path && item.contentHash === contentHash &&
      JSON.stringify(item.license) === JSON.stringify(license))) continue;
    list.push({source, path, contentHash, license});
  }
}

export function fail(message: string): never {
  throw new Error("RWMOD_VISUAL_BOARD_INVALID：" + message);
}

function finite(value: unknown, min: number, max: number) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) fail(`需要 ${min} 至 ${max} 范围内的数值`);
  return value;
}

// 画布不限定宽高比。按全项目图层与帧的像素总量限制一次编辑的内存开销。
export function checkSize(width: number, height: number, layers = 1, frames = 1) {
  integer(width,1,VISUAL_LIMITS.maxSide);
  integer(height,1,VISUAL_LIMITS.maxSide);
  integer(layers,1,64);
  integer(frames,1,256);
  if (width * height * layers * frames > 16_777_216) fail("画布面积 × 图层 × 帧数不能超过 16777216 像素");
}

function newLayer(width: number, height: number, name: string): Layer {
  return { name, visible:true, opacity:1, anchor:{ x:width/2, y:height/2 } };
}

export function newBoard(width: number, height: number, first: Cell): Board {
  checkSize(width,height);
  return { width,height, layers:[newLayer(width,height,"图层 1")], frames:[{durationMs:100,cells:[first]}] };
}

// 历史和复制帧只引用不可变的 PNG；修改后仅存入发生变化的单元。
// 模板用画板名不允许的控制字符分区，原画板历史清理不会回收模板像素。
function templateKey(name: unknown) {
  if (typeof name !== "string" || !name.trim() || name.trim() !== name || name.length > 80 || /[\u0000-\u001f]/u.test(name)) fail("需要 1 至 80 字符的模板名称");
  return "\x01"+name;
}

export function saveTemplate(db: DatabaseSync, source: string, revision: number, board: Board, name: unknown, layer: unknown) {
  const key = templateKey(name);
  const part = structuredClone(board);
  if (layer !== undefined) {
    const i = integer(layer,0,board.layers.length-1);
    part.layers = [part.layers[i]!];
    for (const frame of part.frames) frame.cells = [frame.cells[i]!];
  }
  const title = key.slice(1);
  if (db.prepare("SELECT 1 FROM templates WHERE name=?").get(title)) fail("同名模板已存在，请更换名称");
  db.prepare("INSERT INTO templates VALUES(?,?,?,?)").run(title,source,revision,JSON.stringify(part));
  copyCells(db,source,key,part);
  return {template:title,source,revision,width:part.width,height:part.height,layerCount:part.layers.length,frameCount:part.frames.length};
}

function copyCells(db: DatabaseSync, source: string, target: string, part: Board) {
  const sql = db.prepare("INSERT OR IGNORE INTO board_cells SELECT ?,hash,png FROM board_cells WHERE name=? AND hash=?");
  for (const key of new Set(part.frames.flatMap(f=>f.cells))) {
    if (key && !sql.run(target,source,key).changes) fail("模板像素缺失或目标已有同名数据");
  }
}

function templateBoard(db: DatabaseSync, key: string): Board {
  const row = db.prepare("SELECT document FROM templates WHERE name=?").get(key.slice(1));
  if (!row) fail("找不到该分件模板");
  const part = JSON.parse(String(row["document"])) as Board;
  checkSize(part.width,part.height,part.layers.length,part.frames.length);
  return part;
}

export function createFromTemplate(db: DatabaseSync, target: string, name: unknown) {
  const key = templateKey(name), board = templateBoard(db,key);
  copyCells(db,key,target,board);
  return board;
}

export function boardCells(db: DatabaseSync, name: string) {
  const read = db.prepare("SELECT png FROM board_cells WHERE name=? AND hash=?");
  const add = db.prepare("INSERT OR IGNORE INTO board_cells(name,hash,png) VALUES(?,?,?)");
  function insert(png: Uint8Array) {
    const hash = createHash("sha256").update(png).digest("hex");
    add.run(name,hash,png);
    return hash;
  }
  function load(board: Board, key: Cell): RgbaImage {
    if (!key) return createRgbaImage(board.width,board.height);
    const png = read.get(name,key)?.["png"];
    if (!(png instanceof Uint8Array)) fail("找不到图层数据");
    const header = pngInfo(png);
    if (header.width !== board.width || header.height !== board.height) fail("图层尺寸与画布不符");
    return decodePngRgba(png).image;
  }
  function insertTemplate(board: Board, after: number, op: Input, allowed?: ReadonlySet<number>) {
    const key = templateKey(op["template"]), part = templateBoard(db,key);
    retainSources(board, part.referenceSources ?? []);
    const dx = integer(op["dx"] ?? 0,-32768,32768), dy = integer(op["dy"] ?? 0,-32768,32768);
    if (part.frames.length !== 1 && part.frames.length !== board.frames.length) fail("模板需要单帧或与当前画板帧数一致");
    checkSize(board.width,board.height,board.layers.length+part.layers.length,board.frames.length);
    const source = boardCells(db,key);
    const converted = new Map<string,Cell>();
    for (const [i,f] of board.frames.entries()) {
      const row = part.frames[i % part.frames.length]!.cells.map((id,j)=>{
        if (!id) return null;
        if (converted.has(id)) return converted.get(id)!;
        const image = transform(source.load(part,id),part.layers[j]!.anchor,board.width,board.height,dx,dy,0,op["clip"] === true);
        if (allowed) {
          const bytes = Buffer.from(image.data.buffer,image.data.byteOffset,image.data.length);
          for (let k=0;k<bytes.length;k+=4) if (bytes[k+3] && !allowed.has(bytes.readUInt32BE(k))) {
            throw new Error("RWMOD_VISUAL_PALETTE_CONFLICT：模板包含色板外颜色，请先加色或试画");
          }
        }
        const saved = save(image);
        converted.set(id,saved);
        return saved;
      });
      f.cells.splice(after+1,0,...row);
    }
    for (const l of part.layers) { l.anchor.x += dx; l.anchor.y += dy; }
    board.layers.splice(after+1,0,...part.layers);
    return part.layers.length;
  }
  const save = (image: RgbaImage): Cell => image.data.some(n => n !== 0) ? insert(encodePngRgba(image)) : null;
  return { insert, load, insertTemplate, save };
}
type Cells = ReturnType<typeof boardCells>;

export function selection(board: Board, input: Input): Selection {
  return { layer:integer(input["layer"] ?? 0,0,board.layers.length-1), frame:integer(input["frame"] ?? 0,0,board.frames.length-1) };
}

function transform(image: RgbaImage, anchor: Point, width: number, height: number, dx: number, dy: number, degrees: number, clip: boolean) {
  const out = createRgbaImage(width,height);
  const angle = degrees * Math.PI / 180;
  const cos = Math.round(Math.cos(angle)*1e12)/1e12, sin = Math.round(Math.sin(angle)*1e12)/1e12;
  // 锚点使用画布边界坐标，像素中心位于 (x+0.5,y+0.5)。逆向取样避免旋转产生空洞。
  if (!clip) {
    for (let j = 0; j < image.height; j++) for (let i = 0; i < image.width; i++) {
      if (!image.data[4*(j*image.width+i)+3]) continue;
      const x = i+0.5-anchor.x, y = j+0.5-anchor.y;
      const u = x*cos-y*sin+anchor.x+dx, v = x*sin+y*cos+anchor.y+dy;
      if (u < 0 || v < 0 || u >= width || v >= height) fail("变换会裁掉可见像素，请扩大画布或显式设置 clip=true");
    }
  }
  for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
    const x = i+0.5-anchor.x-dx, y = j+0.5-anchor.y-dy;
    const u = Math.floor(x*cos+y*sin+anchor.x), v = Math.floor(-x*sin+y*cos+anchor.y);
    if (u < 0 || v < 0 || u >= image.width || v >= image.height) continue;
    const k = 4*(v*image.width+u);
    out.data.set(image.data.subarray(k,k+4),4*(j*width+i));
  }
  return out;
}

function setLayer(layer: Layer, op: Input) {
  const name = op["name"], visible = op["visible"];
  if (name !== undefined) {
    if (typeof name !== "string" || !name.trim() || name.length > 80) fail("图层名称需为 1 至 80 个字符");
    layer.name = name.trim();
  }
  if (visible !== undefined) {
    if (typeof visible !== "boolean") fail("visible 需要布尔值");
    layer.visible = visible;
  }
  if (op["opacity"] !== undefined) layer.opacity = finite(op["opacity"],0,1);
}

function reorder<T>(items: T[], from: number, to: number) {
  items.splice(to,0,items.splice(from,1)[0]!);
}

export function editBoard(board: Board, cells: Cells, selected: Selection, input: Input) {
  const ops = input["operations"];
  if (!Array.isArray(ops) || !ops.length || ops.length > 1024) fail("需要 1 至 1024 条画板指令");
  const { layers, frames } = board;
  const allowed = board.paletteMode === "strict" && input["action"] !== "preview"
    ? new Set(Object.values(board.swatches ?? {}).map(c=>color(c,{}))) : undefined;
  const batch = input["palette"];
  if (batch !== undefined && (!batch || typeof batch !== "object" || Array.isArray(batch))) fail("palette 应为颜色映射");
  const palette = {...board.swatches,...(batch as Input | undefined)};
  let pending: Input[] = [];
  let budget = 64_000_000;
  function charge(count: number) {
    if ((budget -= count) < 0) fail("变换像素过多，请分批提交");
  }
  function flush() {
    if (!pending.length) return;
    const row = frames[selected.frame]!.cells;
    charge(board.width*board.height);
    const image = cells.load(board,row[selected.layer]!);
    drawPixels(image,{palette, operations:pending}, allowed);
    row[selected.layer] = cells.save(image);
    pending = [];
  }
  for (const op of ops as Input[]) {
    if (!op || typeof op !== "object") fail("需要绘图指令对象");
    const kind = op["op"];
    if (op["layer"] !== undefined || op["frame"] !== undefined) {
      const next = selection(board,{...selected,...op});
      if (selected.layer !== next.layer || selected.frame !== next.frame) flush();
      Object.assign(selected,next);
    }
    if (!["insertTemplate","addLayer","deleteLayer","setLayer","moveLayer","addFrame","deleteFrame","moveFrame","setFrame","anchor","move","rotate","resize"].includes(String(kind))) {
      pending.push(op);
      continue;
    }
    flush();
    const {layer,frame} = selected, current = layers[layer]!;
    const duplicate = op["duplicate"] === true;
    switch (kind) {
      case "insertTemplate":
        selected.layer += cells.insertTemplate(board,layer,op,allowed);
        charge(board.width*board.height*layers.length*frames.length);
        break;
      case "addLayer": {
        checkSize(board.width,board.height,layers.length+1,frames.length);
        const name = `图层 ${layers.length+1}`;
        const added = duplicate ? {...structuredClone(current),name} : newLayer(board.width,board.height,name);
        setLayer(added,op);
        layers.splice(layer+1,0,added);
        for (const f of frames) f.cells.splice(layer+1,0,duplicate ? f.cells[layer]! : null);
        selected.layer++;
        break;
      }
      case "deleteLayer":
        if (layers.length === 1) fail("至少保留一层");
        layers.splice(layer,1);
        for (const f of frames) f.cells.splice(layer,1);
        selected.layer = Math.min(layer,layers.length-1);
        break;
      case "moveLayer":
        selected.layer = integer(op["to"],0,layers.length-1);
        reorder(layers,layer,selected.layer);
        for (const f of frames) reorder(f.cells,layer,selected.layer);
        break;
      case "setLayer": setLayer(current,op); break;
      case "addFrame":
        checkSize(board.width,board.height,layers.length,frames.length+1);
        frames.splice(frame+1,0,{
          durationMs:integer(op["durationMs"] ?? frames[frame]!.durationMs,1,60000),
          cells:duplicate ? [...frames[frame]!.cells] : layers.map(()=>null),
        });
        selected.frame++;
        break;
      case "deleteFrame":
        if (frames.length === 1) fail("至少保留一帧");
        frames.splice(frame,1);
        selected.frame = Math.min(frame,frames.length-1);
        break;
      case "moveFrame":
        selected.frame = integer(op["to"],0,frames.length-1);
        reorder(frames,frame,selected.frame);
        break;
      case "setFrame": frames[frame]!.durationMs = integer(op["durationMs"],1,60000); break;
      case "anchor":
        current.anchor = { x:finite(op["x"],-32768,32768),y:finite(op["y"],-32768,32768) };
        break;
      case "move":
      case "rotate":
      case "resize": {
        const resize = kind === "resize";
        const width = resize ? integer(op["width"],1,VISUAL_LIMITS.maxSide) : board.width;
        const height = resize ? integer(op["height"],1,VISUAL_LIMITS.maxSide) : board.height;
        checkSize(width,height,layers.length,frames.length);
        const dx = integer(op["dx"] ?? 0,-32768,32768), dy = integer(op["dy"] ?? 0,-32768,32768);
        const angle = kind === "rotate" ? finite(op["degrees"],-36000,36000) % 360 : 0;
        for (const [j,f] of frames.entries()) {
          if (!resize && j !== frame && op["allFrames"] !== true) continue;
          for (const [i,key] of f.cells.entries()) {
            if ((!resize && i !== layer) || !key) continue;
            charge(Math.max(width*height,board.width*board.height));
            f.cells[i] = cells.save(transform(cells.load(board,key),layers[i]!.anchor,width,height,dx,dy,angle,op["clip"] === true));
          }
        }
        if (resize) {
          board.width = width;
          board.height = height;
          for (const l of layers) { l.anchor.x += dx; l.anchor.y += dy; }
        }
        break;
      }
    }
  }
  flush();
}

export function renderBoard(board: Board, cells: Cells, selected: Selection, input: Input) {
  if (input["view"] !== undefined && !["layer","composite"].includes(String(input["view"]))) fail("view 应为 layer 或 composite");
  const {width,height} = board;
  function render(frame: Frame) {
    if (input["view"] === "layer") return cells.load(board,frame.cells[selected.layer]!);
    let result: RgbaImage | undefined;
    for (const [i,layer] of board.layers.entries()) {
      const key = frame.cells[i];
      if (!key || !layer.visible || layer.opacity === 0) continue;
      const image = cells.load(board,key);
      if (layer.opacity < 1) for (let j=3;j<image.data.length;j+=4) image.data[j] = Math.round(image.data[j]!*layer.opacity);
      result = result ? compositeRgba(result,image) : image;
    }
    return result ?? createRgbaImage(width,height);
  }
  if (input["sheet"] !== true) return { image:render(board.frames[selected.frame]!), columns:1 };
  const columns = integer(input["columns"] ?? board.frames.length,1,board.frames.length);
  const image = createRgbaImage(width*columns,height*Math.ceil(board.frames.length/columns));
  for (const [i,frame] of board.frames.entries()) {
    const row = render(frame).data;
    for (let y=0; y<height; y++) {
      const start = (Math.floor(i/columns)*height+y)*image.width + i%columns*width;
      image.data.set(row.subarray(y*width*4,(y+1)*width*4),start*4);
    }
  }
  return {image, columns};
}
