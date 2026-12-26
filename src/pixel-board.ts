import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { managedDirectory, projectRoot, boardReference, publish } from "./art.js";
import { boardCells, checkSize, createFromTemplate, saveTemplate, editBoard, fail, newBoard, renderBoard, retainSources, selection, type Board } from "./board-document.js";
import { captureParts, exportParts } from "./board-parts.js";
import { compareVariants, difference, sideBySide } from "./board-review.js";
import { captureAssembly, onionSkin, prepareAssembly } from "./board-preview.js";
import { auditBoard, paletteImage, referenceColors, updateSwatches } from "./board-palette.js";
import { describePixels, integer, regionOf } from "./board-pixels.js";
import { decodePngRgba, encodePngRgba } from "./codec.js";
import { cropRgba, resizeRgbaNearest, rgbaToWire } from "./pixels.js";
import { visualOk } from "./result.js";
import type { RgbaImage } from "./types.js";

const historyLimit = 32;
type Input = Record<string, unknown>;

// 在同一事务内迁移所有历史位置，保留版本号和重做分支。文件中已有的 PNG 按原字节入库。
function initialize(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS boards(name TEXT PRIMARY KEY, width INTEGER, height INTEGER, revision INTEGER, pos INTEGER, head INTEGER);
    CREATE TABLE IF NOT EXISTS snapshots(name TEXT, pos INTEGER, document TEXT NOT NULL, PRIMARY KEY(name,pos));
    CREATE TABLE IF NOT EXISTS board_cells(name TEXT, hash TEXT, png BLOB NOT NULL, PRIMARY KEY(name,hash));
  `);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='frames'").get()) {
    const add = db.prepare("INSERT INTO snapshots VALUES(?,?,?)");
    for (const row of db.prepare("SELECT name,pos,png FROM frames").iterate()) {
      if (typeof row["name"] !== "string" || !(row["png"] instanceof Uint8Array)) fail("旧画板历史损坏");
      const {width,height} = decodePngRgba(row["png"]).image;
      const cells = boardCells(db,row["name"]);
      const key = cells.insert(row["png"]);
      add.run(row["name"],Number(row["pos"]),JSON.stringify(newBoard(width,height,key)));
    }
    const missing = db.prepare(`SELECT 1 FROM frames f
      LEFT JOIN snapshots s ON f.name=s.name AND f.pos=s.pos
      LEFT JOIN board_cells c ON f.name=c.name AND c.hash=json_extract(s.document,'$.frames[0].cells[0]')
      WHERE c.png IS NULL OR c.png!=f.png LIMIT 1`).get();
    if (missing) fail("旧画板迁移校验失败");
    db.exec("DROP TABLE frames");
  }
  db.exec("CREATE TABLE IF NOT EXISTS templates(name TEXT PRIMARY KEY, source TEXT NOT NULL, revision INTEGER NOT NULL, document TEXT NOT NULL); PRAGMA user_version=2");
}

function changed(before: RgbaImage, after: RgbaImage) {
  if (before.width !== after.width || before.height !== after.height) return null;
  let count = 0;
  for (let i = 0; i < after.data.length; i += 4) {
    if (before.data[i] !== after.data[i] || before.data[i+1] !== after.data[i+1] ||
        before.data[i+2] !== after.data[i+2] || before.data[i+3] !== after.data[i+3]) count++;
  }
  return count;
}

function picture(image: RgbaImage, input: Input) {
  const {width,height} = image;
  if (input["includeImage"] === false) return {width,height};
  if (input["imageFormat"] !== "png") return rgbaToWire(image);
  const bytes = Buffer.from(encodePngRgba(image,1));
  return {width,height,mime:"image/png",bytes:bytes.length,data:bytes.toString("base64")};
}

export async function pixelBoard(input: Input, signal?: AbortSignal, cached?: Parameters<typeof prepareAssembly>[2], imageCache?: Map<string, RgbaImage>) {
  const action = input["action"], name = input["name"];
  if (typeof action !== "string" || !["list", "sample", "template", "create", "read", "preview", "palette", "draw", "undo", "redo", "export", "export-parts"].includes(action)) fail("请选择画板操作");
  if (input["template"] !== undefined && !["create","template"].includes(action)) fail("使用 create 从模板新建，或使用 insertTemplate 插入");
  if (action === "create" && input["template"] !== undefined && ["path","width","height"].some(k=>input[k]!==undefined)) fail("从模板新建时保留原尺寸，请不要同时指定图片或宽高");
  if (input["diff"]===true && !["read","preview","draw"].includes(action)) fail("差异图仅用于 read、preview 或 draw");
  if (input["variants"] !== undefined && (action!=="preview" || input["operations"]!==undefined || input["onion"]===true)) fail("variants 仅供 preview 使用，不能同时指定 operations 或 onion");
  if (input["colorGroups"] !== undefined && input["clusters"] === undefined) fail("按组取色需要指定 clusters");
  if (input["clusters"] !== undefined && input["referenceImages"] === undefined) fail("聚类需要指定参考图片");
  if ((input["assembly"] !== undefined || input["onion"] === true) && ["list","sample","template","export"].includes(action)) fail("联动与洋葱皮仅用于编辑或预览");
  if (input["onion"] === true && input["sheet"] === true) fail("洋葱皮请指定单帧，不能同时预览整张图集");
  if (action === "sample") {
    if (input["operations"] !== undefined || input["path"] !== undefined || input["palette"] !== undefined) fail("sample 使用 referenceImages 只读取色");
    const offset = integer(input["offset"] ?? 0,0,65535);
    const size = integer(input["limit"] ?? 32,1,64);
    const refs = await referenceColors(await projectRoot(input),input["referenceImages"],signal,true,input["clusters"],input["colorGroups"]);
    const page = refs.page(offset,size);
    const swatches = Object.fromEntries(page.colors.map(({color},i)=>["C"+(offset+i+1),color]));
    const image = input["includeImage"] !== false && paletteImage(swatches);
    const palette = Object.fromEntries(page.colors.map(({color},i)=>["abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"[i] ?? "C"+i,color]));
    return visualOk({referenceColorCount:refs.total,images:refs.images,...page,
      ...(input["clusters"] !== undefined ? {clusterCount:refs.colors.length,groups:refs.groups,palette} : {}),...(image ? {image} : {})});
  }
  if (input["offset"] !== undefined || input["limit"] !== undefined) fail("仅 sample 支持参考色分页");
  if (action === "export-parts" && (input["name"] !== undefined || input["expectedRevision"] !== undefined || input["layer"] !== undefined || input["frame"] !== undefined || input["onion"] === true)) fail("请在各分件上指定画板、版本、层和帧");
  if (action !== "list" && action !== "export-parts" && (typeof name !== "string" || !name.trim() || name.trim() !== name || name.length > 80 || /[\u0000-\u001f]/u.test(name))) fail("请指定 1 至 80 字符的画板名称");
  if (input["source"] !== undefined) fail("画板仅操作当前项目的本地草稿");
  if (action !== "create" && ["path","width","height"].some(k=>input[k] !== undefined)) fail("仅新建时指定原图或尺寸，调整画布请使用 resize");
  const trial = action === "preview";
  const paletteEdit = action === "palette" || input["referenceImages"] !== undefined || input["paletteMode"] !== undefined ||
    input["savePalette"] === true || input["replacePalette"] === true || ((action === "create" || (trial && !input["operations"])) && input["palette"] !== undefined);
  if (action !== "create" && action !== "draw" && !trial && input["operations"] !== undefined) fail("请使用 draw 或 preview 提交画笔指令");
  if ((paletteEdit || input["palette"] !== undefined) && !["create","palette","draw","preview"].includes(action)) fail("此操作不接受色板参数");
  if (input["replacePalette"] === true && !trial && !["create","palette"].includes(action) && input["savePalette"] !== true) fail("替换色板请使用 palette 或显式保存色板");
  if (action !== "read" && !trial && !(action==="draw" && input["diff"]===true) && (input["region"] !== undefined || input["zoom"] !== undefined)) fail("局部区域和缩放仅用于 read 或 preview");
  if (input["sheet"] === true && (!["read","preview","export"].includes(action) || input["region"] !== undefined)) fail("图集仅支持整图读取、试画或导出");
  const importing = action === "create" && input["path"] !== undefined;
  if (input["sheet"] !== true && !importing && input["columns"] !== undefined) fail("指定列数需要导入或导出图集");
  if (!importing && input["frameCount"] !== undefined) fail("只有从 PNG 新建时才可指定拆分帧数");
  const root = await projectRoot(input);
  const folder = ".rwmod/pixel-boards";
  const file = join(root, folder, "boards.sqlite");
  if (trial && input["replacePalette"] === true && input["operations"] !== undefined && input["savePalette"] !== true) fail("试画替换色板需要 savePalette=true");
  const writing = ["create","draw","palette","undo","redo"].includes(action);
  const references = input["referenceImages"] === undefined ? undefined : await referenceColors(root,input["referenceImages"],signal,false,input["clusters"],input["colorGroups"]);
  const extracted = references?.colors ?? [];
  const assemblyPlan = input["assembly"] === undefined ? undefined : await prepareAssembly(root,input["assembly"],cached,imageCache);
  if (action === "create" && input["path"] !== undefined && (input["width"] !== undefined || input["height"] !== undefined)) fail("导入 PNG 保留原尺寸，请勿同时指定宽高");
  const imported = importing ? await boardReference(input) : undefined;
  const initial = imported?.image;
  const info = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!info && action !== "create") {
    if (action === "list") return visualOk({boards:[],templates:[]});
    fail("画板不存在，请先创建");
  }
  await managedDirectory(root, folder);
  if (info && (!info.isFile() || info.nlink !== 1)) fail("画板数据库必须为独立普通文件");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF");
    const version = () => Number(db.prepare("PRAGMA user_version").get()?.["user_version"]);
    db.exec(writing || trial || action==="template" || version()<2 ? "BEGIN IMMEDIATE" : "BEGIN");
    if (version()<2) initialize(db);
    if (version() !== 2) fail("画板数据库版本不受支持");
    if (action === "export-parts") {
      if (!assemblyPlan?.parts) fail("批量导出需要 assembly.parts");
      const batch = captureParts(db, assemblyPlan.parts);
      db.exec("COMMIT");
      return await exportParts(root, batch, signal);
    }
    if (action === "list") {
      const boards = db.prepare(`SELECT b.name,b.width,b.height,b.revision,
        json_array_length(s.document,'$.layers') layerCount,json_array_length(s.document,'$.frames') frameCount
        FROM boards b JOIN snapshots s ON b.name=s.name AND b.pos=s.pos ORDER BY b.name`).all();
      const templates = db.prepare("SELECT name,source,revision,document FROM templates ORDER BY name").all().map(row=>{
        const {document,...meta}=row;
        const {width,height,layers,frames}=JSON.parse(String(document)) as Board;
        return {...meta,width,height,layers,layerCount:layers.length,frameCount:frames.length,durations:frames.map(f=>f.durationMs)};
      });
      db.exec("COMMIT");
      return visualOk({boards,templates});
    }
    if (typeof name !== "string") fail("缺少画板名");
    const row = db.prepare("SELECT revision,pos,head FROM boards WHERE name=?").get(name);
    const cells = boardCells(db,name);
    let pos = 0, head = 0, revision = 0;
    let board: Board;
    let original: string | undefined;
    if (action === "create") {
      if (row) fail("同名画板已存在，请读取现有画板或更换名称");
      if (input["template"] !== undefined) board = createFromTemplate(db,name,input["template"]);
      else if (initial) {
        const count = integer(input["frameCount"] ?? input["columns"] ?? 1,1,256);
        const cols = integer(input["columns"] ?? count,1,count);
        const w = initial.width / cols, h = initial.height / Math.ceil(count / cols);
        if (!Number.isInteger(w) || !Number.isInteger(h)) fail("图集尺寸无法按指定列数与帧数等分");
        checkSize(w,h,1,count);
        board = newBoard(w,h,null);
        board.frames = Array.from({length:count},(_,i) => ({
          durationMs:100,
          cells:[cells.save(count === 1 ? initial : cropRgba(initial,{x:i%cols*w,y:Math.floor(i/cols)*h,width:w,height:h}))],
        }));
      } else {
        board = newBoard(integer(input["width"],1,16384),integer(input["height"],1,16384),null);
      }
    } else {
      if (!row) fail("画板不存在，请先创建");
      revision = Number(row["revision"]);
      pos = Number(row["pos"]);
      head = Number(row["head"]);
      if ((writing || input["expectedRevision"] !== undefined) && input["expectedRevision"] !== revision) {
        throw new Error(`RWMOD_VISUAL_BOARD_CONFLICT：当前版本为 ${revision}，请重新读取再传 expectedRevision`);
      }
      if (action === "undo") pos--;
      if (action === "redo") pos++;
      const snapshot = db.prepare("SELECT document FROM snapshots WHERE name=? AND pos=?").get(name,pos);
      if (!snapshot) fail("没有可撤销或重做的历史");
      original = String(snapshot["document"]);
      board = JSON.parse(original) as Board;
      checkSize(board.width,board.height,board.layers.length,board.frames.length);
    }
    if (action==="template") {
      const saved = saveTemplate(db,name,revision,board,input["template"],input["layer"]);
      signal?.throwIfAborted();
      db.exec("COMMIT");
      return visualOk(saved);
    }
    const omitted = paletteEdit ? updateSwatches(board,input,extracted) : 0;
    if (imported) retainSources(board, [imported.origin]);
    if (references) retainSources(board, references.images);
    const selected = selection(board,input);
    if (input["variants"]!==undefined) {
      const batch=compareVariants(db,name,revision,board,selected,input,assemblyPlan);
      signal?.throwIfAborted();
      db.exec("ROLLBACK");
      const views = await batch.assemble();
      return visualOk({name,revision,preview:true,...selected,width:board.width,height:board.height,zoom:batch.zoom,
        region:batch.area,variants:batch.results,image:picture(batch.image,input),
        ...(batch.diffs.length ? {diffImage:picture(sideBySide(batch.diffs,true),input)} : {}),
        ...(views ? {assemblies:views.info,assemblyImage:picture(views.image,input)} : {})});
    }
    if (action === "draw" || input["operations"] !== undefined) editBoard(board,cells,selected,input);
    // 指令可切换帧或图层。比较同一位置的前后结果，避免把切换视图算成绘制。
    if (action==="read" && input["diff"]===true) {
      const last=db.prepare("SELECT document FROM snapshots WHERE name=? AND pos=?").get(name,pos-1);
      if (!last) fail("没有上一步历史可比较");
      original=String(last["document"]);
    }
    const prior = (action === "draw" || trial || input["diff"]===true) && original ? JSON.parse(original) as Board : undefined;
    const before = prior && prior.frames[selected.frame] && (input["view"] !== "layer" || prior.layers[selected.layer])
      ? renderBoard(prior,cells,selected,input).image : undefined;
    const {width,height,layers,frames} = board;
    const document = JSON.stringify(board);
    const modified = (action === "draw" || action === "palette") && document !== original;
    if (modified) {
      db.prepare("DELETE FROM snapshots WHERE name=? AND (pos>? OR pos<=?)").run(name,pos,pos-historyLimit);
      head = ++pos;
    }
    if (action === "create" || modified) {
      db.prepare("INSERT INTO snapshots VALUES(?,?,?)").run(name,pos,document);
    }
    if (action === "create" || modified) {
      db.prepare(`DELETE FROM board_cells WHERE name=? AND hash NOT IN (
        SELECT c.value FROM snapshots s, json_each(s.document,'$.frames') f, json_each(f.value,'$.cells') c
        WHERE s.name=? AND c.value IS NOT NULL)`).run(name,name);
    }
    if (action === "create") db.prepare("INSERT INTO boards VALUES(?,?,?,0,0,0)").run(name,width,height);
    if (modified || action === "undo" || action === "redo") {
      db.prepare("UPDATE boards SET width=?,height=?,pos=?,head=?,revision=? WHERE name=?").run(width,height,pos,head,++revision,name);
    }
    const canUndo = Boolean(db.prepare("SELECT 1 FROM snapshots WHERE name=? AND pos=?").get(name,pos-1));
    const {image,columns} = renderBoard(board,cells,selected,input);
    const region = input["region"] === undefined ? {x:0,y:0,width:image.width,height:image.height} : regionOf(image,input["region"]);
    const part = input["region"] === undefined ? image : cropRgba(image,region);
    const longest = Math.max(part.width,part.height);
    const size = integer(input["blockSize"] ?? Math.max(8,Math.ceil(longest/16)),1,16384);
    const detail = describePixels(part,region,size);
    const zoom = integer(input["zoom"] ?? 1,1,Math.max(1,Math.min(32,Math.floor(1024/longest))));
    if (input["diff"]===true && !before) fail("基线缺少所选图层或帧，无法比较");
    const delta = input["diff"]===true && before ? difference(before,image,input["region"]===undefined ? undefined : region) : undefined;
    const diffImage = delta && input["includeImage"]!==false ? picture(delta.strip(zoom),input) : undefined;
    const preview = zoom === 1 ? part : resizeRgbaNearest(part,part.width*zoom,part.height*zoom);
    const wire = picture(preview,input);
    const onion = input["onion"] === true ? onionSkin(board,cells,selected,input,image) : undefined;
    const ghost = onion && (input["region"] === undefined ? onion.image : cropRgba(onion.image,region));
    const sheet = input["sheet"] === true;
    const linked = assemblyPlan && captureAssembly(assemblyPlan, db, name, revision, board, selected, sheet, 1, Number(row?.["revision"] ?? revision));
    const whole = (input["region"] !== undefined || input["view"] === "layer") && input["includeImage"] !== false && !sheet
      ? input["view"] === "layer" ? renderBoard(board,cells,selected,{}).image : image
      : undefined;
    const overview = whole && (Math.max(width,height) <= 512 ? whole :
      resizeRgbaNearest(whole,Math.max(1,Math.round(512*width/Math.max(width,height))),Math.max(1,Math.round(512*height/Math.max(width,height)))));
    const {paletteAudit,layerCoverage} = auditBoard(board,cells,selected.frame,sheet || paletteEdit || action === "draw" || trial,sheet);
    const warnings: string[] = [];
    if (omitted) warnings.push(`色板已满，另有 ${omitted} 种参考色未加入。可缩小取色区域。`);
    if (paletteAudit.outside) warnings.push(`原层中有 ${paletteAudit.outside} 个像素的颜色未在色板中。`);
    if (paletteAudit.accents) warnings.push(`有 ${paletteAudit.accents} 个低频对比色像素，请结合整图判断是否保留。`);
    const card = (paletteEdit || (trial && input["compact"] !== true)) && input["includeImage"] !== false && board.swatches ? paletteImage(board.swatches) : undefined;
    signal?.throwIfAborted();
    db.exec(trial ? "ROLLBACK" : "COMMIT");
    const assembled = linked && await linked().catch((error:unknown)=>{
      if (!writing) throw error;
      warnings.push("画板编辑已保存，装配预览失败：" + (error instanceof Error ? error.message : String(error)));
      return undefined;
    });
    if (assembled && !assembled.info.complete) warnings.push(`装配不完整，请核对绑定：${[...assembled.info.unused,...assembled.info.missing].join("、")}`);
    const exported = action === "export" ? await publish(root,sheet && frames.length > 1 ? "board-sheet" : "board",encodePngRgba(image),signal) : undefined;
    const compact = input["compact"] === true;
    return visualOk({name,revision,width,height,canUndo,canRedo:pos<head,
      ...(compact ? {region,alpha:detail.alpha,colorCount:detail.colorCount} : detail),zoom,image:wire,...selected,layers,
      frames:frames.map(f=>({durationMs:f.durationMs})),view:input["view"] ?? "composite",sheet,columns,
      ...(compact && !paletteEdit ? {} : {swatches:board.swatches ?? {}}),paletteMode:board.paletteMode ?? "warn",paletteAudit,layerCoverage,
      ...(card ? {paletteImage:card} : {}),
      ...(trial ? {preview:true} : {}),
      ...(board.referenceSources && (!compact || references || exported) ? {referenceSources:board.referenceSources} : {}),
      ...(references ? {referenceColorCount:references.total,omittedColors:omitted,...(input["clusters"] ? {clusterCount:extracted.length,groups:references.groups} : {})} : {}),
      ...(overview ? {overview:picture(overview,input)} : {}),
      ...(onion && ghost ? {onion:onion.info,onionImage:picture(zoom === 1 ? ghost : resizeRgbaNearest(ghost,preview.width,preview.height),input)} : {}),
      ...(assembled ? {assembly:assembled.info,assemblyImage:picture(assembled.image,input)} : {}),
      ...(delta ? {diff:delta.summary,changedPixels:delta.summary.changedPixels,...(diffImage ? {diffImage} : {})} : before ? {changedPixels:changed(before,image)} : {}),
      ...(exported ? {status:"candidate"} : {}),
    }, {warnings,artifacts:exported ? [exported] : []});
  } finally {
    db.close();
  }
}
