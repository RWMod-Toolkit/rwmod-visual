import { alphaStats } from "./alpha.js";
import { cropRgba, flipRgba } from "./pixels.js";
import type { Rect, RgbaImage } from "./types.js";

type Fields = Record<string, unknown>;
const symbols = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function invalid(message: string): never {
  throw new Error("RWMOD_VISUAL_BOARD_INVALID：" + message);
}

function fields(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("需要参数对象");
  return value as Fields;
}

export function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) invalid(`需要 ${min} 到 ${max} 的整数，收到 ${String(value)}`);
  return value;
}

export function regionOf(image: RgbaImage, value: unknown): Rect {
  const r = fields(value);
  const x = integer(r["x"], 0, image.width - 1), y = integer(r["y"], 0, image.height - 1);
  return { x, y, width: integer(r["width"], 1, image.width - x), height: integer(r["height"], 1, image.height - y) };
}

export function color(value: unknown, palette: Fields): number {
  if (value === "." || value === "transparent") return 0;
  const hex = typeof value === "string" && Object.hasOwn(palette, value) ? palette[value] : value;
  if (typeof hex !== "string" || !/^#[\da-f]{6}(?:[\da-f]{2})?$/iu.test(hex)) invalid("颜色需要 #RRGGBB、#RRGGBBAA、透明点号或调色板键");
  const rgba = parseInt(hex.slice(1) + (hex.length === 7 ? "ff" : ""), 16);
  return (rgba & 255) === 0 ? 0 : rgba;
}

export const hex = (value: number) => "#" + value.toString(16).padStart(8, "0").toUpperCase();

export function drawPixels(image: RgbaImage, input: Fields, allowed?: ReadonlySet<number>): void {
  const ops = input["operations"];
  if (!Array.isArray(ops) || !ops.length || ops.length > 1024) invalid("一次绘制需要 1 至 1024 条指令");
  const { width: w, height: h, data } = image;
  const raw = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  // 全透明区域的隐藏 RGB 不应将一次填充切成多个孤块。
  const get = (i: number) => raw[i * 4 + 3] === 0 ? 0 : raw.readUInt32BE(i * 4);
  const put = (x: number, y: number, c: number) => raw.writeUInt32BE(c, (y * w + x) * 4);
  const X = (x: unknown) => integer(x, 0, w - 1), Y = (y: unknown) => integer(y, 0, h - 1);
  const palette = fields(input["palette"] ?? {});
  function paint(value: unknown, colors = palette) {
    const c = color(value,colors);
    if (c && allowed && !allowed.has(c)) throw new Error(`RWMOD_VISUAL_PALETTE_CONFLICT：${hex(c)} 未加入画板色板，请先加色或使用 preview 试画`);
    return c;
  }
  let budget = 32_000_000;
  function charge(cost: number) {
    if ((budget -= cost) < 0) invalid("绘制量过大，请拆成多批");
  }
  function line(x: number, y: number, endX: number, endY: number, c: number) {
    const dx = Math.abs(endX - x), dy = -Math.abs(endY - y);
    const sx = x < endX ? 1 : -1, sy = y < endY ? 1 : -1;
    let err = dx + dy;
    for (;;) {
      put(x, y, c);
      if (x === endX && y === endY) break;
      const e = 2 * err;
      if (e >= dy) { err += dy; x += sx; }
      if (e <= dx) { err += dx; y += sy; }
    }
  }
  for (const item of ops) {
    const op = fields(item), kind = op["op"];
    if (op["fill"] !== undefined && (typeof op["fill"] !== "boolean" || !["polygon","rect","ellipse"].includes(String(kind)))) invalid("只有矩形、椭圆或多边形可以指定布尔值 fill");
    const filled = op["fill"] !== false;
    if (kind === "replace") {
      const from = color(op["from"],palette), to = paint(op["color"]);
      charge(w * h);
      for (let i = 0; i < w * h; i++) if (get(i) === from) raw.writeUInt32BE(to, i * 4);
      continue;
    }
    if (kind === "polygon" || kind === "polyline") {
      const points = op["points"], closed = kind === "polygon";
      if (!Array.isArray(points) || points.length < (closed ? 3 : 2) || points.length > 2048) invalid("折线至少需要两点，多边形至少三点，最多 2048 点");
      const p = points.map(pair => {
        if (!Array.isArray(pair) || pair.length !== 2) invalid("顶点格式为 [x,y]");
        return { x: X(pair[0]), y: Y(pair[1]) };
      });
      const c = paint(op["color"]);
      charge(p.length * Math.max(w,h) + (closed && filled ? w * h : 0));
      if (closed && filled) {
        for (let y = 0; y < h; y++) {
          const cuts: number[] = [];
          for (const [i,a] of p.entries()) {
            const b = p[(i+1) % p.length]!;
            if ((a.y > y) !== (b.y > y)) cuts.push(a.x + (y-a.y)*(b.x-a.x)/(b.y-a.y));
          }
          cuts.sort((a,b) => a-b);
          for (let i = 0; i+1 < cuts.length; i += 2) {
            for (let x = Math.ceil(cuts[i]!); x <= cuts[i+1]!; x++) put(x,y,c);
          }
        }
      }
      for (let i = closed ? 0 : 1; i < p.length; i++) {
        const a = p[(i+p.length-1)%p.length]!, b = p[i]!;
        line(a.x,a.y,b.x,b.y,c);
      }
      continue;
    }
    const x = X(op["x"]), y = Y(op["y"]);
    if (kind === "stamp") {
      const rows = op["rows"];
      const colors = op["palette"] === undefined ? palette : fields(op["palette"]);
      if (!Array.isArray(rows) || !rows.length || y + rows.length > h) invalid("字符图行数无效或超出画布");
      for (const [j,row] of rows.entries()) {
        if (typeof row !== "string" || !row.length || row.length !== rows[0].length || x + row.length > w) invalid("字符图应等宽且在画布内");
        charge(row.length);
        for (let i = 0; i < row.length; i++) if (row[i] !== " ") put(x+i,y+j,paint(row[i],colors));
      }
      continue;
    }
    if (kind === "copy") {
      const source = regionOf(image, op["source"]);
      const flip = op["flip"];
      if (x + source.width > w || y + source.height > h) invalid("复制目标超出画布");
      if (flip !== undefined && flip !== "x" && flip !== "y" && flip !== "both") invalid("翻转轴应为 x、y 或 both");
      charge(source.width * source.height);
      let block = cropRgba(image, source);
      if (flip) block = flipRgba(block, flip);
      for (let j = 0; j < block.height; j++) {
        data.set(block.data.subarray(j*block.width*4,(j+1)*block.width*4), ((y+j)*w+x)*4);
      }
      continue;
    }
    const c = paint(op["color"]);
    if (kind === "pixel") put(x,y,c);
    else if (kind === "line") line(x,y,X(op["x2"]),Y(op["y2"]),c);
    else if (kind === "rect" || kind === "ellipse") {
      const {width, height} = regionOf(image,op);
      charge(width*height);
      const inside = (i: number,j: number) => i >= 0 && j >= 0 && i < width && j < height &&
        (kind === "rect" || ((2*i+1-width)/width)**2 + ((2*j+1-height)/height)**2 <= 1);
      for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
        if (inside(i,j) && (filled || !inside(i-1,j) || !inside(i+1,j) || !inside(i,j-1) || !inside(i,j+1))) put(x+i,y+j,c);
      }
    } else if (kind === "fill") {
      const start = y*w+x, from = get(start);
      if (from === c) continue;
      charge(w*h);
      const stack: number[] = [];
      function visit(i: number) {
        if (get(i) !== from) return;
        raw.writeUInt32BE(c,i*4);
        stack.push(i);
      }
      visit(start);
      while (stack.length) {
        const i = stack.pop()!;
        if (i%w) visit(i-1);
        if (i%w !== w-1) visit(i+1);
        if (i >= w) visit(i-w);
        if (i+w < w*h) visit(i+w);
      }
    } else invalid("未知绘图指令");
  }
}

// 小区域返回可直接交给 stamp 的字符图，大图只列非空块，避免撑满模型上下文。
export function describePixels(image: RgbaImage, region: Rect, blockSize: number) {
  const {width, height, data} = image;
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const columns = Math.ceil(width/blockSize);
  if (columns * Math.ceil(height/blockSize) > 1024) invalid("块数超过 1024，请增大 blockSize 或缩小 region");
  const counts = new Map<number, number>();
  const blocks = new Map<number, { x:number; y:number; pixels:number }>();
  const palette: Record<string,string> = {};
  const rows: string[] = [];
  const compact = width*height <= 4096;
  let manyColors = false;
  const keys = new Map<number,string>();
  for (let y = 0; y < height; y++) {
    let row = "";
    for (let x = 0; x < width; x++) {
      const c = bytes.readUInt32BE((y*width+x)*4);
      if (!(c & 255)) { if (compact) row += "."; continue; }
      const index = Math.floor(y/blockSize)*columns + Math.floor(x/blockSize);
      let block = blocks.get(index);
      if (!block) {
        block = { x: region.x+x-x%blockSize, y: region.y+y-y%blockSize, pixels: 0 };
        blocks.set(index,block);
      }
      block.pixels++;
      if (counts.size < 65536 || counts.has(c)) counts.set(c,(counts.get(c) ?? 0)+1);
      else manyColors = true;
      if (!compact) continue;
      if (!keys.has(c) && keys.size < symbols.length) {
        const key = symbols[keys.size]!;
        keys.set(c,key);
        palette[key] = hex(c);
      }
      row += keys.get(c) ?? "";
    }
    if (compact) rows.push(row);
  }
  return { region, alpha:alphaStats(image), blockSize, blocks:[...blocks.values()].sort((a,b) => a.y-b.y || a.x-b.x), colorCount:manyColors ? null : counts.size, colorsTruncated:manyColors,
    colors:[...counts].sort((a,b)=>b[1]-a[1]).slice(0,16).map(([rgba,pixels])=>({color:hex(rgba),pixels})),
    ...(compact && counts.size <= symbols.length ? {rows,palette} : {rows:null, hint:"缩小 region 可读取字符图，最多 4096 像素和 62 种可见颜色。"}),
  };
}
