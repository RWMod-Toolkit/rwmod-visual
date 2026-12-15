import type { DatabaseSync } from "node:sqlite";
import { boardCells, editBoard, fail, renderBoard, type Board, type Selection } from "./board-document.js";
import { auditBoard } from "./board-palette.js";
import { captureAssembly, type prepareAssembly } from "./board-preview.js";
import { integer, regionOf } from "./board-pixels.js";
import { createRgbaImage, cropRgba, resizeRgbaNearest } from "./pixels.js";
import type { Rect, RgbaImage } from "./types.js";

type Input = Record<string,unknown>;

export function sideBySide(images: RgbaImage[], vertical=false) {
  const w = Math.max(...images.map(i=>i.width)), h = Math.max(...images.map(i=>i.height));
  const result = createRgbaImage(vertical ? w : w*images.length,vertical ? h*images.length : h);
  for (const [index,img] of images.entries()) {
    const x = vertical ? 0 : index*w + Math.floor((w-img.width)/2), y = vertical ? index*h : Math.floor((h-img.height)/2);
    for (let j=0;j<img.height;j++) result.data.set(img.data.subarray(j*img.width*4,(j+1)*img.width*4),((y+j)*result.width+x)*4);
  }
  return result;
}

export function difference(before: RgbaImage, after: RgbaImage, region?: Rect) {
  const width = Math.max(before.width,after.width), height = Math.max(before.height,after.height);
  const area = region ?? {x:0,y:0,width,height};
  let added=0, removed=0, recolored=0, x0=width, y0=height, x1=-1, y1=-1;
  const a = Buffer.from(before.data.buffer,before.data.byteOffset,before.data.byteLength);
  const b = Buffer.from(after.data.buffer,after.data.byteOffset,after.data.byteLength);
  const left = (x:number,y:number)=>x<before.width && y<before.height ? a.readUInt32BE((y*before.width+x)*4) : 0;
  const right = (x:number,y:number)=>x<after.width && y<after.height ? b.readUInt32BE((y*after.width+x)*4) : 0;
  if (area.width*area.height>64_000_000) fail("差异区域过大，请指定 region");
  for (let y=area.y;y<area.y+area.height;y++) for (let x=area.x;x<area.x+area.width;x++) {
    const from=left(x,y),to=right(x,y);
    if (from===to) continue;
    if (!(from&255) && (to&255)) added++;
    else if ((from&255) && !(to&255)) removed++;
    else recolored++;
    x0=Math.min(x0,x); y0=Math.min(y0,y); x1=Math.max(x1,x); y1=Math.max(y1,y);
  }
  const changedPixels = added+removed+recolored;
  const bounds = changedPixels ? {x:x0,y:y0,width:x1-x0+1,height:y1-y0+1} : null;
  const rect = region ?? (bounds ? {x:Math.max(0,x0-1),y:Math.max(0,y0-1),
    width:Math.min(width,x1+2)-Math.max(0,x0-1),height:Math.min(height,y1+2)-Math.max(0,y0-1)} : area);
  function strip(zoom: number) {
    const w=rect.width,h=rect.height;
    if (3*w*zoom>16384 || h*zoom>16384 || 3*w*h*zoom*zoom>64_000_000) fail("差异图过大，请缩小 region 或 zoom");
    const result=createRgbaImage(w*3,h);
    const buf=Buffer.from(result.data.buffer);
    for (let y=0;y<h;y++) for (let x=0;x<w;x++) {
      const from=left(x+rect.x,y+rect.y),to=right(x+rect.x,y+rect.y);
      const i=(y*w*3+x)*4;
      buf.writeUInt32BE(from,i);
      buf.writeUInt32BE(to,i+w*4);
      if (from!==to) buf.writeUInt32BE(!(from&255) && (to&255) ? 0x54e4a4ff : (from&255) && !(to&255) ? 0xff6478ff : 0xffc35cff,i+w*8);
    }
    return zoom===1 ? result : resizeRgbaNearest(result,result.width*zoom,h*zoom);
  }
  return {summary:{changedPixels,bounds,added,removed,recolored,region:rect},strip};
}

// 所有候选都从同一份未编辑的快照出发。装配用到的像素必须在回滚前捕获。
export function compareVariants(db: DatabaseSync, name: string, revision: number, board: Board, selected: Selection,
  input: Input, plan: Awaited<ReturnType<typeof prepareAssembly>> | undefined) {
  const variants=input["variants"];
  if (!Array.isArray(variants) || variants.length<2 || variants.length>6) fail("并排试画需要 2 至 6 个方案");
  const cells=boardCells(db,name);
  const base=renderBoard(board,cells,selected,input).image;
  const area=input["region"] === undefined ? undefined : regionOf(base,input["region"]);
  const panel=(img:RgbaImage)=>area ? cropRgba(img,area) : img;
  const images=[panel(base)], diffs:RgbaImage[]=[];
  const zoom=integer(input["zoom"] ?? 1,1,32);
  const width=images[0]!.width*zoom* (variants.length+1),height=images[0]!.height*zoom;
  if (width>16384 || height>16384 || width*height>16_777_216 || base.width*base.height*variants.length>32_000_000) fail("并排预览过大，请缩小画布、区域或方案数");
  if (input["diff"]===true && input["includeImage"]!==false && (3*width*height>32_000_000 || variants.length*height>16384 || 3*images[0]!.width*zoom>16384)) fail("多方案差异图过大，请指定更小的 region 或 zoom");
  const capture = (doc: Board) => plan && captureAssembly(plan, db, name, revision, doc, selected, input["sheet"] === true, variants.length + 1);
  const renders=[capture(board)];
  const labels=new Set<string>();
  const results=variants.map((variant:Input,index:number)=>{
    const label=variant?.["label"];
    if (typeof label!=="string" || !label.trim() || label.length>80 || labels.has(label.trim())) fail(`第 ${index+1} 项方案名称为空、过长或重复`);
    labels.add(label.trim());
    const doc=structuredClone(board);
    try {
      const colors = variant["palette"];
      if (colors !== undefined && (!colors || Array.isArray(colors) || typeof colors !== "object")) fail("方案色板需要颜色映射");
      editBoard(doc,cells,{...selected},{action:"preview",operations:variant["operations"],
        palette:{...(input["palette"] as Input),...(colors as Input)}});
      if (doc.width!==board.width || doc.height!==board.height || doc.frames.length!==board.frames.length || !doc.layers[selected.layer]) fail("并排比较需保留画布尺寸、帧数和所选层");
      const image=renderBoard(doc,cells,selected,input).image;
      const diff=difference(base,image,area ?? {x:0,y:0,width:base.width,height:base.height});
      images.push(panel(image));
      if (input["diff"]===true && input["includeImage"]!==false) diffs.push(diff.strip(zoom));
      renders.push(capture(doc));
      const {paletteAudit}=auditBoard(doc,cells,selected.frame,true,input["sheet"]===true);
      const panelWidth = images[0]!.width*zoom;
      return {label:label.trim(),panel:{x:(index+1)*panelWidth,y:0,width:panelWidth,height},...diff.summary,paletteAudit};
    } catch(error) {
      fail(`方案「${label}」：${error instanceof Error ? error.message : String(error)}`);
    }
  });
  const strip=sideBySide(images);
  const image=zoom===1 ? strip : resizeRgbaNearest(strip,width,height);
  return {image,results,diffs,area,zoom,async assemble(){
    const assembled=[];
    for (const render of renders) if (render) assembled.push(await render());
    if (!assembled.length) return undefined;
    const stacked=sideBySide(assembled.map(a=>a.image),true);
    const step=stacked.height/assembled.length;
    return {image:stacked,info:assembled.map(({info,image},i)=>({...info,label:i ? results[i-1]!.label : "原稿",
      panel:{x:0,y:i*step,width:image.width,height:image.height}}))};
  }};
}
