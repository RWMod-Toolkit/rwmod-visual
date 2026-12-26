export function createPixelBoard({ run, request:call, decodeWire, source, download, use, busy, importFile }) {
  const $ = id => document.getElementById(id);
  const canvas = $("boardCanvas"), paper = $("boardPaper"), list = $("boardList");
  const ctx = canvas.getContext("2d");
  let board, stroke, snapshot;
  const visible = () => $("spriteWorkbench").open && !$("spriteBoard").hidden;



  let link, ghost;
  const presented = () => ghost ?? snapshot;
  function request(operation,input) {
    if (!["list","sample","template","create","export","export-parts"].includes(input.action)) {
      if (link && !input.assembly && (link.parts ? link.parts.some(p=>p.board===input.name && p.role!=="asset") : Object.values(link.bindings).includes(input.name))) input.assembly=link;
      if (!input.sheet && !input.variants && $("boardOnion").checked) input.onion = true;
    }
    return call(operation,input);
  }
  function pixels(wire) {
    const {bytes,width,height} = decodeWire(wire);
    return new ImageData(new Uint8ClampedArray(bytes),width,height);
  }
  function showAssembly(data, image, frame = 0) {
    const info = data.assembly, panel = $("assemblyPanel");
    panel.hidden = !info;
    $("draftSource").hidden=!info?.ini;
    $("draftIni").value=info?.ini??"";
    if (!info) return;
    const canvas = $("assemblyCanvas");
    canvas.width = image.width;
    canvas.height = info.height;
    canvas.getContext("2d").putImageData(image,0,-frame*info.height);
    $("assemblyTitle").textContent = info.angles.map(a=>a+"°").join(" / ");
    const issues=[];
    if (info.unused.length) issues.push("未使用："+info.unused.join("、"));
    if (info.missing.length) issues.push("缺失："+info.missing.join("、"));
    if (info.clipped.length) issues.push("画面裁切："+info.clipped.join("、")+"，请调整预览尺寸或挂点");
    $("assemblyStatus").textContent = info.complete
      ? (info.unit??"临时分件")+" · 第 "+(info.frames[frame]+1)+" 帧 · "+Object.entries(info.revisions).map(([n,r])=>n+" v"+r).join(" / ")
      : issues.join(" · ") || "存在未能静态判定的部件，请检查配置";
  }
  let parts=[], linkedRevisions;
  const temporary=()=>$("assemblyMode").value==="parts";
  function boards() {
    $("partBoard").replaceChildren(...[...list.options].map(o=>new Option(o.text,o.value)));
    $("partBoard").value=list.value;
  }
  function disconnect() {
    stop();
    clearReview();
    link=null;
    linkedRevisions=undefined;
    $("assemblyPanel").hidden=$("draftSource").hidden=$("partsOutput").hidden=true;
    $("draftIni").value=$("partsJson").value="";
  }
  function mode() {
    $("assemblyExisting").hidden=temporary();
    $("assemblyDraft").hidden=$("partsExport").hidden=!temporary();
    boards();
  }
  function rows() {
    $("partRows").replaceChildren();
    let turrets=0;
    for (const [i,part] of parts.entries()) {
      const number=part.role==="turret"?++turrets:0;
      const row=document.createElement("div");
      row.className="sprite-row";
      const title=document.createElement("strong");
      title.textContent=({body:"本体",turret:"旋转",decal:"装饰",asset:"导图"})[part.role??"asset"]+(number?" "+number:"")+" · "+part.board;
      row.append(title);
      function field(label,key,type="number") {
        const wrap=document.createElement("label"),input=document.createElement("input");
        input.type=type;
        if (type==="number") input.step="any";
        else {wrap.className="sprite-wide";input.placeholder="自动命名 .png";}
        input.value=part[key]??"";
        input.oninput=()=>{
          disconnect();
          if (input.value==="") delete part[key];
          else part[key]=type==="number"?input.valueAsNumber:input.value;
        };
        wrap.append(label,input);row.append(wrap);
      }
      field("目标","target","text");
      field("帧","frame");
      field("图层","layer");
      if (part.role && part.role!=="asset") {
        field("X","x"); field("Y","y");
        if(part.role!=="body") field("角度","angle");
        if(part.role==="turret") field("父序号","attachedTo");
        const pivot=document.createElement("input");
        pivot.placeholder="锚点 x,y";pivot.size=9;pivot.setAttribute("aria-label","锚点 x,y");
        if(part.anchor) pivot.value=part.anchor.x+","+part.anchor.y;
        pivot.oninput=()=>{
          disconnect();
          if(!pivot.value.trim()) {delete part.anchor;return;}
          const pair=pivot.value.trim().split(/[,，\s]+/).map(Number);
          part.anchor={x:pair[0],y:pair.length===2?pair[1]:NaN};
        };
        row.append(pivot);
        if(part.role==="decal") {
          const depth=document.createElement("select");
          depth.setAttribute("aria-label","装饰层级");
          depth.add(new Option("本体下","beforeBody"));depth.add(new Option("本体上","afterBody"));depth.add(new Option("最上层","onTop"));
          depth.value=part.depth??"onTop";
          depth.onchange=()=>{disconnect();part.depth=depth.value;};
          row.append(depth);
        }
      }
      const remove=document.createElement("button");
      remove.className="quiet-button";remove.textContent="移除";
      remove.onclick=()=>{
        disconnect();
        parts.splice(i,1);
        // 删除父挂点不能把子部件悄悄挂到后一项。
        if (number) for (const child of parts) {
          if (child.attachedTo===number) delete child.attachedTo;
          else if (child.attachedTo>number) child.attachedTo--;
        }
        rows();
      };
      row.append(remove);$("partRows").append(row);
    }
  }
  $("assemblyMode").onchange=()=>{disconnect();mode();};
  for (const id of ["assemblyAngles","assemblyUnit","assemblyBindings","assemblySize","assemblyFrame"]) $(id).oninput=disconnect;
  $("partAdd").onclick=()=>{
    if (!$("partBoard").value) return;
    disconnect();
    const role=$("partRole").value;
    parts.push({role,board:$("partBoard").value});
    if(role==="body") $("partRole").value="turret";
    rows();
  };
  $("partsExport").onclick=()=>run("正在生成分件计划…",async()=>{
    stop();
    const selected=parts.map(p=>({...p,expectedRevision:p.expectedRevision??linkedRevisions?.[p.board]}));
    const {data}=await request("pixel-board",{action:"export-parts",assembly:{parts:selected}});
    $("partsJson").value=JSON.stringify(data.planInput,null,2);
    $("partsFiles").textContent=data.parts.map(p=>p.board+" → "+p.path+" · "+p.target+(p.changed?"":"（无变化）")).join("\n");
    $("partsOutput").hidden=false;
    $("draftIni").value=data.ini??"";
    $("draftSource").hidden=!data.ini;
    return "已导出 "+data.parts.length+" 张 PNG 到 .rwmod/plans/"+data.planInput.planId+"/assets/，正式素材未改变。";
  });
  function connect(useFile) {
    if (!board || stroke) return;
    stop();
    run("正在加载装配…",async()=>{
      let assembly = ".rwmod/pixel-boards/assembly.json";
      if (!useFile && temporary()) {
        assembly={parts,angles:$("assemblyAngles").value.trim().split(/[,，\s]+/u).map(Number)};
      } else if (!useFile) {
        const bindings = Object.create(null);
        for (const line of $("assemblyBindings").value.trim().split(/\r?\n/u)) {
          const sep = line.indexOf("="), ref = line.slice(0,sep).trim();
          if (sep < 1 || !ref || Object.hasOwn(bindings,ref)) throw new Error("每行填写一个不同的 图片引用=画板名称");
          bindings[ref] = line.slice(sep+1).trim();
        }
        assembly = {unit:$("assemblyUnit").value.trim(),bindings,angles:$("assemblyAngles").value.trim().split(/[,，\s]+/u).map(Number)};
      }
      if (!useFile) {
        if ($("assemblySize").value) assembly.size=value("assemblySize");
        if ($("assemblyFrame").value) assembly.frame=value("assemblyFrame");
      }
      const {data} = await request("pixel-board",{action:"read",...current(),assembly});
      const {unit,bindings,angles,size,requestedFrame} = data.assembly;
      $("assemblyMode").value=data.assembly.parts?"parts":"unit";
      mode();
      if(data.assembly.parts) {
        parts=data.assembly.parts;
        rows();
        link={parts,angles,size,frame:requestedFrame};
      } else {
        link={unit,bindings,angles,size,frame:requestedFrame};
        $("assemblyUnit").value=unit;
        $("assemblyBindings").value=Object.entries(bindings).map(([ref,name])=>ref+"="+name).join("\n");
      }
      $("assemblyAngles").value = angles.join(",");
      $("assemblySize").value = size ?? "";
      $("assemblyFrame").value = requestedFrame ?? "";
      render(data);
      if (!data.assembly.complete) return "装配不完整，请检查分件绑定";
      $("assemblyRules").open = false;
      return "已启用联动装配，切换已绑定的画板可继续编辑。";
    });
  }
  $("assemblyConnect").onclick = ()=>connect(false);
  $("assemblyLoad").onclick = ()=>connect(true);
  $("assemblyStop").onclick = ()=>{
    stop();
    disconnect();
    reload();
  };
  $("boardOnion").onchange = ()=>select();

  let timer;
  function stop() {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    ctx.putImageData(presented(),0,0);
    if (link && board.assemblyImage) showAssembly(board,pixels(board.assemblyImage));
    $("boardFrame").value = String(board.frame);
    $("framePlay").textContent = "播放";
  }
  function current() {
    return {name:board.name,layer:board.layer,frame:board.frame,view:board.view};
  }
  function pivot() {
    const marker = $("boardPivot");
    marker.hidden = !board || !($("boardOptions").open || $("boardTool").value === "anchor");
    if (!board) return;
    const {x,y} = board.layers[board.layer].anchor;
    marker.style.left = `${100*x/board.width}%`;
    marker.style.top = `${100*y/board.height}%`;
  }
  function inspector(data) {
    $("boardTimeline").hidden = false;
    $("boardWidth").value = data.width;
    $("boardHeight").value = data.height;
    $("boardLayer").replaceChildren(...data.layers.map((l,i)=>new Option(`${i} · ${l.name}${l.visible ? "" : "（隐藏）"}`,String(i))).reverse());
    $("boardFrame").replaceChildren(...data.frames.map((f,i)=>new Option(`${i+1} / ${data.frames.length} · ${f.durationMs} ms`,String(i))));
    $("boardFrame").value = String(data.frame);
    $("boardLayer").value = String(data.layer);
    $("boardSolo").checked = data.view === "layer";
    $("frameMs").value = data.frames[data.frame].durationMs;
    const layer = data.layers[data.layer];
    $("layerName").value = layer.name;
    $("layerVisible").checked = layer.visible;
    $("layerOpacity").value = Math.round(layer.opacity*100);
    $("pivotX").value = layer.anchor.x;
    $("pivotY").value = layer.anchor.y;
    pivot();
    $("layerUp").disabled = data.layer === data.layers.length-1;
    $("layerDown").disabled = data.layer === 0;
    $("frameLeft").disabled = data.frame === 0;
    $("frameRight").disabled = data.frame === data.frames.length-1;
    $("frameDelete").disabled = $("framePlay").disabled = data.frames.length === 1;
    $("layerDelete").disabled = data.layers.length === 1;
    const whole = $("boardWhole");
    const {width,height,bytes} = decodeWire(data.overview ?? data.image);
    whole.hidden = false;
    whole.width = width;
    whole.height = height;
    whole.style.width = `${Math.max(1, Math.round(width*96/Math.max(width,height)))}px`;
    whole.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(bytes),width,height),0,0);
    $("boardSize").textContent = `${data.layers.length} 层 · ${data.frames.length} 帧`;
  }
  function select() {
    if (!board || busy()) return;
    const input = {action:"read",name:board.name,frame:Number($("boardFrame").value),layer:Number($("boardLayer").value),
      view:$("boardSolo").checked ? "layer" : "composite"};
    stop();
    run("正在读取图层…", async () => {
      try { render((await request("pixel-board",input)).data); }
      catch(error) { inspector(board); throw error; }
    });
  }
  $("boardFrame").onchange = $("boardLayer").onchange = $("boardSolo").onchange = select;
  $("boardOptions").ontoggle = $("boardTool").onchange = pivot;
  const value = id => $(id).valueAsNumber;
  const edit = (op,extra={}) => apply("draw",[{op,...extra}]);
  const transform = () => ({allFrames:$("boardAll").checked,clip:$("boardClip").checked});
  $("layerNew").onclick = () => edit("addLayer");
  $("layerCopy").onclick = () => edit("addLayer",{duplicate:true});
  $("layerDelete").onclick = () => edit("deleteLayer");
  $("layerUp").onclick = () => edit("moveLayer",{to:board.layer+1});
  $("layerDown").onclick = () => edit("moveLayer",{to:board.layer-1});
  $("layerSet").onclick = () => edit("setLayer",{name:$("layerName").value,opacity:value("layerOpacity")/100,visible:$("layerVisible").checked});
  $("frameNew").onclick = () => edit("addFrame");
  $("frameCopy").onclick = () => edit("addFrame",{duplicate:true});
  $("frameDelete").onclick = () => edit("deleteFrame");
  $("frameLeft").onclick = () => edit("moveFrame",{to:board.frame-1});
  $("frameRight").onclick = () => edit("moveFrame",{to:board.frame+1});
  $("frameSet").onclick = () => edit("setFrame",{durationMs:value("frameMs")});
  $("pivotSet").onclick = () => edit("anchor",{x:value("pivotX"),y:value("pivotY")});
  $("boardMove").onclick = () => edit("move",{dx:value("boardDX"),dy:value("boardDY"),...transform()});
  $("boardRotate").onclick = () => edit("rotate",{degrees:value("boardDegrees"),...transform()});
  $("boardResize").onclick = () => edit("resize",{width:value("boardWidth"),height:value("boardHeight"),dx:value("boardDX"),dy:value("boardDY"),clip:$("boardClip").checked});
  $("framePlay").onclick = () => {
    if (timer !== undefined) { stop(); return; }
    run("正在准备播放…",async () => {
      const columns = Math.min(board.frames.length,Math.max(1,Math.floor(16384/board.width)));
      const {data} = await request("pixel-board",{action:"read",...current(),expectedRevision:board.revision,sheet:true,columns});
      const {width,height,bytes} = decodeWire(data.image);
      const sheet = document.createElement("canvas");
      sheet.width = width;
      sheet.height = height;
      sheet.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(bytes),width,height),0,0);
      const assembled = data.assemblyImage && pixels(data.assemblyImage);
      let i = board.frame;
      $("framePlay").textContent = "停止";
      function tick() {
        if (!visible()) { stop(); return; }
        $("boardFrame").value = String(i);
        if (assembled) showAssembly(data,assembled,Math.max(0,data.assembly.frames.indexOf(i)));
        ctx.clearRect(0,0,board.width,board.height);
        ctx.drawImage(sheet,(i%columns)*board.width,Math.floor(i/columns)*board.height,board.width,board.height,0,0,board.width,board.height);
        timer = setTimeout(tick,board.frames[i].durationMs);
        i = (i+1)%board.frames.length;
      }
      tick();
      return "按帧时长循环播放。停止后回到起始帧。";
    });
  };

  function zoom() {
    if (!visible() || !board) return;
    const stage = $("boardStage");
    const fit = Math.min(stage.clientWidth/board.width,stage.clientHeight/board.height);
    const scale = Number($("spriteZoom").value) || (fit < 1 ? fit : Math.floor(fit));
    paper.style.width = `${board.width*scale}px`;
    paper.style.height = `${board.height*scale}px`;
    paper.style.setProperty("--pixel", `${scale}px`);
    paper.classList.toggle("grid", $("boardGrid").checked && scale >= 5);
  }

  function pick(hex) {
    $("boardColor").value = hex.slice(0,7);
    $("boardAlpha").value = parseInt(hex.slice(7),16);
    markSwatch();
  }


  const penColor = () => ($("boardColor").value + value("boardAlpha").toString(16).padStart(2,"0")).toUpperCase();

  function markSwatch() {
    const color = penColor();
    for (const button of $("paletteKeys").children) button.setAttribute("aria-pressed",String(color === button.dataset.color));
    const saved = Object.values(board?.swatches ?? {}).includes(color);
    $("paletteRemove").disabled = !saved;
    $("paletteAdd").disabled = saved || !value("boardAlpha");
  }

  function palettePanel(data) {
    $("boardPalette").hidden = false;
    $("boardSpot").hidden = true;
    $("paletteMode").value = data.paletteMode;
    const entries = Object.entries(data.swatches);
    $("paletteCount").textContent = `色板 · ${entries.length}`;
    $("paletteKeys").replaceChildren(...entries.map(([key,color])=>{
      const button = document.createElement("button");
      button.dataset.color = color;
      button.title = `${key}  ${color}`;
      button.setAttribute("aria-label",button.title);
      button.style.backgroundColor = color;
      button.onclick = () => pick(color);
      return button;
    }));
    markSwatch();
    const audit = data.paletteAudit;
    const issues = $("paletteIssues");
    issues.replaceChildren();
    for (const sample of audit.samples) {
      const button = document.createElement("button");
      const {color,x,y,layer,frame} = sample;
      const reason = sample.reason === "outside" ? "色板外" : "低频对比色";
      button.textContent = `${reason} · ${color} · (${x}, ${y}) · ${sample.pixels} px`;
      button.title = `查看第 ${frame+1} 帧的 ${data.layers[layer].name}`;
      button.onclick = () => run("正在定位颜色…", async () => {
        stop();
        const result = await request("pixel-board",{action:"read",name:data.name,expectedRevision:data.revision,layer,frame,view:"layer"});
        render(result.data);
        pick(color);
        const spot = $("boardSpot");
        spot.style.left = `${100*(x+0.5)/data.width}%`;
        spot.style.top = `${100*(y+0.5)/data.height}%`;
        spot.hidden = false;
        spot.scrollIntoView({block:"nearest",inline:"nearest"});
        return `已定位到第 ${frame+1} 帧 · ${data.layers[layer].name}。白圈仅用于预览，不会写入图像。`;
      });
      issues.append(button);
    }
    if (audit.truncated) issues.append("仅列出部分颜色，请分帧核对。");
  }

  async function savePalette(params) {
    if (params.referenceImages && $("paletteClusters").value) params.clusters ??= value("paletteClusters");
    const {data,messages} = await request("pixel-board",{action:"palette",...current(),expectedRevision:board.revision,...params});
    render(data);
    const count = data.referenceColorCount ? `参考图合计 ${data.referenceColorCount} 色 · ${data.clusterCount ? "聚类 "+data.clusterCount+" 色 · " : ""}` : "";
    return count+`画板色板已保存，共 ${Object.keys(data.swatches).length} 个色键。`+messages.join(" ");
  }
  function changePalette(params) {
    if (!board || stroke) return;
    stop();
    run("正在更新色板…", async () => {
      try { return await savePalette(params); }
      finally { $("paletteMode").value = board?.paletteMode ?? "warn"; }
    });
  }
  $("boardColor").oninput = $("boardAlpha").oninput = markSwatch;
  $("paletteMode").onchange = () => changePalette({paletteMode:$("paletteMode").value});
  $("paletteAdd").onclick = () => {
    if (!$("boardAlpha").reportValidity()) return;
    let key = 1;
    while (Object.hasOwn(board.swatches,"C"+key)) key++;
    changePalette({palette:{["C"+key]:penColor()}});
  };
  $("paletteRemove").onclick = () => {
    const palette = Object.fromEntries(Object.entries(board.swatches).filter(([,c])=>c !== penColor()));
    changePalette({palette,replacePalette:true});
  };
  const referenceHashes = new Map();
  const paths = () => new Set($("palettePaths").value.split(/\r?\n/u).map(p=>p.trim()).filter(Boolean));
  function queueReference(path, hash) {
    const entries = paths().add(path);
    referenceHashes.set(path, hash);
    $("palettePaths").value = [...entries].join("\n");
    $("paletteSampleColors").replaceChildren();
    return entries.size;
  }
  function references() {
    return [...paths()].map(p => ({
      ...(p.startsWith("library:") ? {source:"library",path:p.slice(8).trim()} : {source:"project",path:p}),
      expectedHash: referenceHashes.get(p),
    }));
  }
  $("paletteMerge").onclick = () => changePalette({referenceImages:references()});
  $("palettePaths").oninput = () => {
    const remaining = paths();
    for (const path of referenceHashes.keys()) if (!remaining.has(path)) referenceHashes.delete(path);
    $("paletteSampleColors").replaceChildren();
  };
  $("paletteClusters").oninput = ()=>$("paletteSampleColors").replaceChildren();
  $("paletteSample").onclick = () => run("正在整理参考色…",async()=>{
    const clusters = $("paletteClusters").value ? value("paletteClusters") : undefined;
    const {data} = await request("pixel-board",{action:"sample",referenceImages:references(),clusters,limit:64,includeImage:false});
    const roles = {team:"队伍色候选",translucent:"半透明",shadow:"暗部",midtone:"中间色",highlight:"高光"};
    const sample = ({color,cluster,pixels})=>{
      const button = document.createElement("button");
      button.title = color+" · "+(cluster ? roles[cluster.role]+" · "+cluster.members+" 种原色" : pixels+" px");
      button.setAttribute("aria-label",button.title);
      button.style.backgroundColor = color;
      button.onclick = ()=>pick(color);
      return button;
    };
    const area = $("paletteSampleColors");
    area.replaceChildren();
    if (!data.groups) area.append(...data.colors.map(sample));
    else for (const group of data.groups) {
      const colors = data.colors.filter(c=>c.cluster.group===group.id);
      const row = document.createElement("div");
      row.className = "sprite-row sample-group";
      const label = document.createElement("strong");
      label.textContent = group.label+" · "+group.count;
      const add = document.createElement("button");
      add.className = "add-group";
      add.textContent = "加入本组";
      add.setAttribute("aria-label","加入"+group.label+"组");
      add.onclick = () => changePalette({
        referenceImages: data.images.map(({source,path,contentHash}) => ({source,path,expectedHash:contentHash})),
        clusters, colorGroups: [group.id],
      });
      const strip = document.createElement("div");
      strip.className = "sprite-row";
      strip.style.width = "100%";
      strip.append(...colors.map(sample));
      row.append(label,add,strip);
      area.append(row);
    }
    return "共 "+data.referenceColorCount+" 种原色，展示 "+data.colors.length+" 色。点击单色取色，或选择整组加入。";
  });
  $("paletteFiles").onclick = () => $("paletteUpload").click();
  $("paletteUpload").onchange = e => {
    const files = [...e.target.files];
    e.target.value = "";
    if (!files.length) return;
    stop();
    run("正在导入参考图…", async () => {
      if (files.length > 16) throw new Error("每次最多导入 16 张参考图");
      const referenceImages = [];
      for (const file of files) referenceImages.push({path:(await importFile(file)).path});
      return savePalette({referenceImages});
    });
  };


  let templates = [];
  function templateInfo() {
    const item=templates.find(t=>t.name===$("templateList").value);
    $("templateInsert").disabled=$("templateClone").disabled=!item;
    $("templateInfo").textContent=item ? `${item.width} × ${item.height} · ${item.frameCount} 帧 · ${item.layers.map(l=>l.name+" ("+l.anchor.x+", "+l.anchor.y+")").join(" / ")}` : "还没有模板";
  }
  function loadTemplates(items,selected=$("templateList").value) {
    templates=items;
    $("templateList").replaceChildren(...items.map(t=>new Option(t.name,t.name)));
    if (items.some(t=>t.name===selected)) $("templateList").value=selected;
    templateInfo();
  }
  $("templateList").onchange=templateInfo;
  $("templateSave").onclick=()=>run("正在保存分件…",async()=>{
    const template=$("templateName").value.trim();
    const layer=$("templateLayer").checked ? board.layer : undefined;
    await request("pixel-board",{name:board.name,action:"template",template,layer,expectedRevision:board.revision});
    loadTemplates((await request("pixel-board",{action:"list"})).data.templates,template);
    return "模板已独立保存，源画板不会随模板改变。";
  });
  $("templateClone").onclick=()=>run("正在复用模板…",async()=>{
    const name=$("boardName").value.trim();
    if (!name) throw new Error("请在上方填写新画板名称");
    const {data}=await request("pixel-board",{action:"create",name,template:$("templateList").value});
    render(data);
    $("boardName").value="";
    return "已从模板新建独立画板。";
  });
  $("templateInsert").onclick=()=>edit("insertTemplate",{template:$("templateList").value});
  function localRegion() {
    const text=$("diffRegion").value.trim();
    if (!text) return undefined;
    const numbers=text.split(/[,，\s]+/).map(Number);
    if (numbers.length!==4 || !numbers.every(Number.isInteger)) throw new Error("区域请填写 x,y,宽,高");
    const [x,y,width,height]=numbers;
    return {x,y,width,height};
  }
  function clearReview() {
    $("reviewOutput").hidden=true;
    $("reviewLabels").replaceChildren();
    $("reviewStrips").replaceChildren();
  }
  function reviewStrip(wire,label) {
    if (!wire) return;
    const block=document.createElement("div"),pic=document.createElement("canvas");
    pic.width=wire.width;
    pic.height=wire.height;
    pic.style.width=wire.width*Math.max(1,Math.min(18,Math.floor(500/wire.width),Math.floor(310/wire.height)))+"px";
    pic.getContext("2d").putImageData(pixels(wire),0,0);
    block.textContent=label;
    block.append(pic);
    $("reviewStrips").append(block);
    $("reviewOutput").hidden=false;
  }
  function showDiff(data) {
    const d=data.diff;
    if (!d) return;
    $("reviewRules").open=true;
    const area=d.bounds ? `(${d.bounds.x},${d.bounds.y}) · ${d.bounds.width} × ${d.bounds.height}` : "当前视图无变化";
    reviewStrip(data.diffImage,`${area} · 新增 ${d.added} / 移除 ${d.removed} / 改色 ${d.recolored}`);
  }
  $("diffLast").onclick=()=>run("正在比较…",async()=>{
    stop(); clearReview();
    const {data}=await request("pixel-board",{...current(),action:"read",expectedRevision:board.revision,diff:true,region:localRegion()});
    showDiff(data);
  });
  $("variantFill").onclick=()=>{
    clearReview();
    const from=penColor();
    const choices=[...new Set([...Object.values(board.swatches),...board.colors.map(c=>c.color),"#CCCCCCFF","#444444FF"])].filter(c=>c!==from).slice(0,2);
    $("variantCode").value=JSON.stringify(choices.map((color,i)=>({label:"方案 "+(i+1),operations:[{op:"replace",from,color}]})),null,2);
  };
  $("variantCode").oninput=$("diffRegion").oninput=clearReview;
  $("variantPreview").onclick=()=>run("正在并排试画…",async()=>{
    stop(); clearReview();
    const variants=JSON.parse($("variantCode").value);
    const base={...current(),expectedRevision:board.revision};
    const {data}=await request("pixel-board",{...base,action:"preview",variants,diff:true,region:localRegion()});
    const names=["原稿",...data.variants.map(v=>v.label)].join(" / ");
    reviewStrip(data.image,names);
    reviewStrip(data.diffImage,"逐行差异 · 每行依次为原稿、方案、变化");
    reviewStrip(data.assemblyImage,"装配逐行 · "+names);
    for (const [i,variant] of data.variants.entries()) {
      const button=document.createElement("button");
      button.className="quiet-button";
      button.textContent=`采用 ${variant.label} · ${variant.changedPixels} px`;
      button.onclick=()=>run("正在采纳方案…",async()=>{
        const {data,messages}=await request("pixel-board",{...base,action:"draw",operations:variants[i].operations,palette:variants[i].palette});
        render(data);
        return ["已保存 "+variant.label,...messages].join(" · ");
      });
      $("reviewLabels").append(button);
    }
    return "试画未保存。像素数只统计当前视图和选区。";
  });

  function render(data) {
    stop();
    clearReview();
    if (board?.name !== data.name) $("diffRegion").value=$("variantCode").value="";
    showDiff(data);
    $("diffLast").disabled=!data.canUndo;
    board = data;
    if (link?.parts && data.assembly?.parts) {
      linkedRevisions=data.assembly.revisions;
      for (const [i,part] of parts.entries()) {
        if(part.expectedRevision!==undefined) part.expectedRevision=data.assembly.parts[i].expectedRevision;
      }
    }
    inspector(data);
    palettePanel(data);
    const {bytes,width,height} = decodeWire(data.image);
    canvas.width = width;
    canvas.height = height;
    snapshot = new ImageData(new Uint8ClampedArray(bytes),width,height);
    ghost = data.onionImage && pixels(data.onionImage);
    $("onionLegend").hidden = !ghost;
    ctx.putImageData(presented(),0,0);
    showAssembly(data,data.assemblyImage && pixels(data.assemblyImage));
    paper.hidden = false;
    if (![...list.options].some(o=>o.value === data.name)) list.add(new Option(data.name,data.name));
    list.value = data.name;
    boards();
    $("partsOutput").hidden=true;
    $("boardTitle").textContent = `${data.name} · ${width} × ${height} · 版本 ${data.revision}`;
    const stats = data.layerCoverage[data.layer];
    $("boardStats").textContent = `${data.colorCount ?? "超过 65536"} 色 · ${data.blocks.length} 个非空块（${data.blockSize} px） · 当前层可见 ${stats.visible}/${stats.painted} px · 被遮挡 ${stats.occluded} px · 隐藏 ${stats.hidden} px · 右键取色`;
    $("boardMap").textContent = data.rows ? data.rows.join("\n") + "\n\n" +
      Object.entries(data.palette).map(([k,c])=>`${k}  ${c}`).join("\n") :
      data.blocks.map(b=>`(${b.x}, ${b.y})  ${b.pixels} px`).join("\n");
    $("boardSwatches").replaceChildren(...data.colors.map(({color,pixels})=>{
      const button = document.createElement("button");
      button.title = `${color} · ${pixels} px`;
      button.setAttribute("aria-label",button.title);
      button.style.backgroundColor = color;
      button.onclick = () => pick(color);
      return button;
    }));
    $("boardUndo").disabled = !data.canUndo;
    $("boardRedo").disabled = !data.canRedo;
    $("boardSave").disabled = $("boardUse").disabled = false;
    zoom();
  }

  async function refresh() {
    stop();
    const {data} = await request("pixel-board",{action:"list"});
    loadTemplates(data.templates);
    const name = list.value || board?.name || data.boards[0]?.name;
    list.replaceChildren(...data.boards.map(b=>new Option(b.name,b.name)));
    if (!name) return "暂时没有画板。可以新建透明画板，或先在贴图处理页读取 PNG。";
    list.value = name;
    const existing = data.boards.find(b=>b.name === name);
    const focus = board?.name === name && existing ? {
      layer:Math.min(board.layer,existing.layerCount-1),frame:Math.min(board.frame,existing.frameCount-1),view:board.view,
    } : {};
    render((await request("pixel-board",{name,action:"read",...focus})).data);
    return "已读取最新版本，编辑会自动保存到本地草稿。";
  }

  function reload() {
    if (!stroke && visible()) run("正在读取画板…", refresh);
  }
  list.onchange = $("boardRefresh").onclick = reload;
  $("boardGrid").onchange = zoom;

  function create(fromFile) {
    run("正在创建画板…", async () => {
      const name = $("boardName").value.trim();
      if (!name) throw new Error("请先填写新画板名称");
      const file = fromFile ? source() : null;
      if (fromFile && !file) throw new Error("请先在贴图处理页读取 PNG 或选择候选");
      const size = file ? {path:file.path, columns:value("boardCols"), frameCount:$("boardCount").value ? value("boardCount") : undefined}
        : {width:value("boardWidth"),height:value("boardHeight")};
      render((await request("pixel-board",{action:"create",name,...size})).data);
      $("boardName").value = "";
      return "已建立独立草稿。";
    });
  }
  $("boardNew").onclick = () => create(false);
  $("boardFrom").onclick = () => create(true);

  function apply(action, operations) {
    if (!board || stroke) return;
    stop();
    run("正在更新画板…", async () => {
      const {data,messages} = await request("pixel-board",{...(action==="draw"?current():{name:board.name}),action,expectedRevision:board.revision,operations,diff:action==="draw" && $("diffAuto").checked});
      render(data);
      return [action === "draw" ? `已保存 · 版本 ${data.revision}` : "已更新历史",...messages].join(" · ");
    });
  }
  $("boardUndo").onclick = () => apply("undo");
  $("boardRedo").onclick = () => apply("redo");
  function output(send) {
    if (!board || stroke) return;
    stop();
    run("正在导出原尺寸 PNG…",async () => {
      const {artifact} = await request("pixel-board",{...current(),action:"export",expectedRevision:board.revision,includeImage:false,sheet:$("boardSheet").checked});
      if (send) return use(artifact,board.name);
      await download(artifact,board.name+".png");
      return "已保存原尺寸候选并请求下载 PNG";
    });
  }
  $("boardUse").onclick = () => output(true);
  $("boardSave").onclick = () => output(false);

  function point(e) {
    const r = canvas.getBoundingClientRect();
    return [Math.max(0,Math.min(canvas.width-1,Math.floor((e.clientX-r.left)*canvas.width/r.width))),
      Math.max(0,Math.min(canvas.height-1,Math.floor((e.clientY-r.top)*canvas.height/r.height)))];
  }
  function sample([x,y]) {
    const i = (y*canvas.width+x)*4;
    return "#"+Array.from(snapshot.data.slice(i,i+4),n=>n.toString(16).padStart(2,"0")).join("").toUpperCase();
  }
  function cancel() {
    stop();
    if (stroke) ctx.putImageData(presented(),0,0);
    stroke = null;
  }
  canvas.oncontextmenu = e=>e.preventDefault();
  canvas.onpointerdown = e=>{
    if (!board || busy() || stroke || !e.isPrimary) return;
    if (timer !== undefined) { stop(); return; }
    $("boardSpot").hidden = true;
    const start = point(e), tool = $("boardTool").value;
    if (e.button === 2 || tool === "pick") { pick(sample(start)); return; }
    if (e.button !== 0 || !$("boardAlpha").reportValidity()) return;
    const color = tool === "erase" ? "#00000000" : $("boardColor").value + $("boardAlpha").valueAsNumber.toString(16).padStart(2,"0");
    canvas.setPointerCapture(e.pointerId);
    stroke = {id:e.pointerId, points:[start], color, tool};
  };
  canvas.onpointermove = e=>{
    if (!board) return;
    const p = point(e);
    $("boardCursor").textContent = `(${p.join(", ")}) · ${sample(p)}`;
    if (stroke?.id !== e.pointerId) return;
    const {points,tool,color} = stroke;
    const last = points.at(-1);
    if (p[0] === last[0] && p[1] === last[1]) return;
    const free = tool === "pen" || tool === "erase";
    if (!free) ctx.putImageData(presented(),0,0);
    ctx.fillStyle = color;
    if (free && points.length < 2047) {
      points.push(p);
      if (tool === "erase") ctx.clearRect(...p,1,1);
      else ctx.fillRect(...p,1,1);
    } else if (tool === "rect" || tool === "ellipse") {
      const [x,y] = points[0];
      const w = Math.abs(p[0]-x)+1, h = Math.abs(p[1]-y)+1;
      if (tool === "rect") ctx.fillRect(Math.min(x,p[0]),Math.min(y,p[1]),w,h);
      else { ctx.beginPath(); ctx.ellipse((x+p[0]+1)/2,(y+p[1]+1)/2,w/2,h/2,0,0,2*Math.PI); ctx.fill(); }
    } else if (tool === "line") {
      ctx.strokeStyle = color;
      ctx.beginPath(); ctx.moveTo(...points[0]); ctx.lineTo(...p); ctx.stroke();
    }
  };
  canvas.onpointerup = e=>{
    if (stroke?.id !== e.pointerId) return;
    const {points,tool,color} = stroke;
    const [x,y] = points[0], [x2,y2] = point(e);
    cancel();
    if (tool === "pen" || tool === "erase") {
      if (points.at(-1)[0] !== x2 || points.at(-1)[1] !== y2) points.push([x2,y2]);
      apply("draw",[points.length === 1 ? {op:"pixel",x,y,color} : {op:"polyline",points,color}]);
    } else if (tool === "anchor") edit("anchor",{x:x2+0.5,y:y2+0.5});
    else if (tool === "move") edit("move",{dx:x2-x,dy:y2-y,...transform()});
    else if (tool === "fill") apply("draw",[{op:tool,x,y,color}]);
    else if (tool === "line") apply("draw",[{op:tool,x,y,x2,y2,color}]);
    else apply("draw",[{op:tool,x:Math.min(x,x2),y:Math.min(y,y2),width:Math.abs(x2-x)+1,height:Math.abs(y2-y)+1,color}]);
  };
  canvas.onpointercancel = canvas.onlostpointercapture = cancel;
  $("spriteBoard").onkeydown = e=>{
    if (!(e.ctrlKey || e.metaKey) || ["INPUT","TEXTAREA"].includes(e.target.tagName)) return;
    if (!["z","y"].includes(e.key.toLowerCase())) return;
    e.preventDefault();
    $(e.shiftKey || e.key.toLowerCase() === "y" ? "boardRedo" : "boardUndo").click();
  };
  function reset() {
    cancel();
    board = snapshot = link = ghost = null;
    clearReview(); loadTemplates([]);
    $("templateName").value=$("diffRegion").value=$("variantCode").value="";
    $("diffAuto").checked=$("templateLayer").checked=false;
    $("assemblyPanel").hidden = $("onionLegend").hidden = true;
    $("boardOnion").checked = false;
    $("assemblyUnit").value = $("assemblyBindings").value = $("paletteClusters").value = "";
    $("assemblySize").value=$("assemblyFrame").value="";
    $("partsFiles").textContent="";
    $("assemblyAngles").value="0,45,90";
    $("paletteSampleColors").replaceChildren();
    paper.hidden = $("boardTimeline").hidden = $("boardWhole").hidden = true;
    $("boardSize").textContent = "";
    $("boardCount").value = "";
    $("boardCols").value = "1";
    $("boardSheet").checked = $("boardAll").checked = $("boardClip").checked = false;
    list.replaceChildren();
    parts=[];rows();disconnect();
    $("assemblyMode").value="unit";$("partRole").value="body";mode();
    $("boardSwatches").replaceChildren();
    $("boardPalette").hidden = $("boardSpot").hidden = true;
    $("palettePaths").value = "";
    referenceHashes.clear();
    $("paletteKeys").replaceChildren();
    $("paletteIssues").replaceChildren();
    for (const id of ["boardName","boardAlpha"]) $(id).value = id === "boardAlpha" ? "255" : "";
    for (const id of ["boardTitle","boardMap","boardStats","boardCursor"]) $(id).textContent = "";
    for (const id of ["boardUndo","boardRedo","boardSave","boardUse"]) $(id).disabled = true;
  }
  return {reload,reset,zoom,cancel,queueReference};
}
