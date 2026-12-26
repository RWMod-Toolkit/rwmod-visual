import { createPixelBoard } from "./pixel-board.js";

// 只在视觉服务的草稿目录创建候选。写入项目仍由原有的计划审核入口负责。
export function createSpriteWorkbench({ call, decodeWire, bytesToBase64, targetPath, stage, context, maxUploadBytes, toast }) {
  const $ = (id) => document.getElementById(id);
  const dialog = $("spriteWorkbench");
  const panels = ["spriteEdit", "spriteBoard", "spriteRefs", "spriteCheck"];
  const views = dialog.querySelectorAll("[data-sprite-view]");
  const frames = { engine: [], preview: [] };
  let project, generation, active, original, page, selected, candidates = [];

  function status(message, error = false) {
    $("spriteStatus").textContent = message;
    $("spriteStatus").classList.toggle("sprite-error", error);
  }

  function currentProject(token = active) {
    const current = context();
    if (!dialog.open || !token || token !== active) throw new Error("工作台已关闭");
    if (!current.project || current.project !== project || current.generation !== generation) throw new Error("项目已变化，请重新打开工作台");
    return current.project;
  }

  // 关闭后可以立即重开，旧请求的 finally 不得解锁新请求。
  function setActive(token) {
    active = token;
    $("spriteBody").disabled = Boolean(token);
    for (const button of views) button.disabled = Boolean(token);
  }

  async function checked(promise) {
    const token = active;
    const value = await promise;
    currentProject(token);
    return value;
  }

  async function run(label, action) {
    if (active || !dialog.open) return;
    const token = new AbortController();
    setActive(token);
    status(label);
    try {
      currentProject(token);
      const message = await action();
      if (active === token && dialog.open) status(message || "");
    } catch (error) {
      if (active === token && dialog.open) status(error.message, true);
    } finally {
      if (active === token) setActive(null);
    }
  }

  async function request(operation, input) {
    const result = await checked(call(operation, { project: currentProject(), ...input }, active.signal));
    const envelope = result?.ok !== undefined ? result : result?.data;
    const messages = [...(envelope?.diagnostics ?? []), ...(envelope?.warnings ?? [])]
      .map(item => item.message ?? String(item)).filter(Boolean);
    if (!envelope?.ok) throw new Error(messages.join(" · ") || "视觉服务未返回结果");
    return { data: envelope.data, artifact: envelope.artifacts?.[0], messages };
  }

  function view(id) {
    if (id !== "spriteBoard") board.cancel();
    for (const button of views) button.setAttribute("aria-pressed", String(button.dataset.spriteView === id));
    for (const panel of panels) $(panel).hidden = panel !== id;
    status("");
    zoom();
  }

  function zoom() {
    board.zoom();
    for (const canvas of dialog.querySelectorAll(".sprite-stage canvas:not(#boardCanvas)")) {
      const box = canvas.parentElement;
      if (!box.clientWidth || !box.clientHeight) continue;
      const fit = Math.min(box.clientWidth / canvas.width, box.clientHeight / canvas.height);
      const scale = Number($("spriteZoom").value) || (fit > 1 ? Math.floor(fit) : fit);
      canvas.style.width = `${Math.max(1, Math.round(canvas.width * scale))}px`;
      canvas.style.height = `${Math.max(1, Math.round(canvas.height * scale))}px`;
    }
  }

  function canvasOf({ bytes, width, height }) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, bytes.byteLength), width, height), 0, 0);
    return canvas;
  }

  function show(id, image) {
    if (!image?.data) throw new Error("没有可预览的图像");
    const canvas = canvasOf(decodeWire(image));
    $(id).replaceChildren(canvas);
    zoom();
  }

  const sizeText = (image) => `${image.width} × ${image.height} px`;
  const bytesText = (bytes) => `${Number(bytes).toLocaleString("zh-CN")} B`;
  function stats(alpha, bytes) {
    return [sizeText(alpha), bytesText(bytes), `全透明 ${alpha.transparent}`, `隐藏 RGB ${alpha.hiddenRgb}`,
      `半透明 ${alpha.partial}`, `不透明 ${alpha.opaque}`].join(" · ");
  }

  async function assetInfo(path) {
    const query = new URLSearchParams({ project: currentProject(), path });
    const result = await checked(fetch(`/project-asset-info?${query}`, { cache: "no-store", signal: active.signal }).then(res => res.json()));
    if (!result.ok || !result.data?.exists) throw new Error(result.errors?.[0]?.message ?? `当前项目找不到 ${path}`);
    return result.data;
  }

  async function importFile(file) {
    if (file.size > maxUploadBytes) throw new Error("PNG 超出本地服务上传上限");
    const png = bytesToBase64(new Uint8Array(await checked(file.arrayBuffer())));
    const { artifact } = await request("import-png", { png, fileName: file.name });
    if (!artifact?.path || !artifact.sha256) throw new Error("导入结果缺少原稿路径或哈希");
    return artifact;
  }

  function projectPng(value) {
    const path = targetPath(value);
    if (!/\.png$/iu.test(path) || /^\.rwmod\//iu.test(path)) throw new Error("请选择项目素材目录中的 PNG 文件");
    return path;
  }

  function clearOriginal() {
    original = selected = null;
    candidates = [];
    $("spriteOriginal").textContent = "读取或导入一张 PNG";
    $("spriteOriginalTitle").textContent = "原稿";
    $("spriteResult").textContent = "可生成多个候选并切换对比";
    $("spriteNotes").textContent = "清理只清零完全透明位置的 RGB，不会抠图、裁边或移动锚点。";
    $("spriteSelect").replaceChildren(new Option("还没有候选", ""));
    $("spriteTarget").value = "";
    $("spriteTarget").readOnly = true;
    $("spriteOriginalStats").textContent = $("spriteResultStats").textContent = "";
    for (const id of ["spriteClean", "spriteRepair", "spriteStage", "spriteSave", "spriteSelect"]) $(id).disabled = true;
  }

  async function loadOriginal(file, exported) {
    const asset = exported ?? (file ? await importFile(file) : await assetInfo(projectPng($("spritePath").value)));
    const { data, messages } = await request("inspect", { path: asset.path, alpha: true, includeImage: true });
    await verifyAsset(asset, "原稿");
    show("spriteOriginal", data.image);
    const label = file?.name ?? asset.path;
    original = { ...asset, imported: Boolean(file), label };
    $("spritePath").value = file ? "" : asset.path;
    $("spriteOriginalTitle").textContent = `原稿 · ${label}`;
    $("spriteOriginalStats").textContent = stats(data.alpha, asset.bytes);
    $("spriteTarget").value = file ? "" : asset.path;
    $("spriteTarget").readOnly = !file;
    $("spriteSelect").replaceChildren(file ? new Option("保留导入原稿", "-1") : new Option("还没有候选", ""));
    $("spriteSelect").disabled = true;
    $("spriteClean").disabled = $("spriteRepair").disabled = false;
    $("spriteResult").textContent = "可生成多个候选并切换对比";
    $("spriteResultStats").textContent = "";
    $("spriteSave").disabled = true;
    $("spriteStage").disabled = !file;
    $("spriteStage").textContent = file ? "使用导入原稿并审核" : "加入替换计划并审核";
    $("spriteNotes").textContent = messages.join(" · ") || "原稿保持不变。透明清理不裁边，仅清零完全透明像素的 RGB。";
    $("spriteW").value = $("spriteH").value = "";
    candidates = [];
    selected = null;
    return file ? "已导入到本地项目草稿，选择替换目标后可以直接审核原稿。" : "已读取原稿。处理法线贴图和透明边缘扩色素材时请保留隐藏颜色。";
  }

  function gridOptions() {
    const mode = $("spriteGrid").value;
    if (mode !== "target") return { kind: "detect", mode };
    const width = $("spriteW").valueAsNumber, height = $("spriteH").valueAsNumber;
    if (![width, height].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error("请填写正整数目标宽高");
    return { kind: "target", width, height };
  }

  function selectResult(item, image) {
    show("spriteResult", image);
    selected = item;
    $("spriteResultStats").textContent = stats(item.after, item.artifact.bytes);
    $("spriteNotes").textContent = item.notes.join(" · ") || "已保留原稿，选择此候选仅会生成待审核计划。";
    $("spriteSave").disabled = $("spriteStage").disabled = false;
    $("spriteStage").textContent = "加入替换计划并审核";
  }

  async function verifyAsset(asset, label) {
    if (!asset?.sha256 || (await assetInfo(asset.path)).sha256 !== asset.sha256) throw new Error(`${label}已变化，请重新读取`);
  }

  async function process(operation) {
    if (/(?:^|[\/_.-])(?:normal|normals|heightmap|roughness|metallic|occlusion|data)(?:[_.-]|$)/iu.test(original.label)) {
      throw new Error("数据贴图可能使用透明区的颜色，已保留原文件");
    }
    const grid = operation === "pixel-repair" ? gridOptions() : undefined;
    await verifyAsset(original, "原稿");
    const { data, artifact, messages } = await request(operation, { path: original.path, ...(grid ? { grid } : {}) });
    if (data.inputHash !== original.sha256) throw new Error("原稿已变化，请重新读取");
    await verifyAsset(original, "原稿");
    if (data.status === "unchanged") return [...messages, "处理结果与原稿一致，未生成新文件。"].join(" · ");
    if (!artifact?.path || !artifact.sha256 || !data.image) throw new Error("视觉服务没有返回完整候选");
    const label = !grid ? "透明清理" : grid.kind === "target" ? "指定尺寸" : grid.mode === "full" ? "自动检测" : "快速检测";
    const notes = [...messages];
    if (data.consensus) notes.push(`网格判定 ${data.consensus}`);
    if (data.changedPixels) notes.push(`清零 ${data.changedPixels} 个隐藏 RGB`);
    if (data.baselineBytes != null) notes.push(`同参数重编码基准 ${bytesText(data.baselineBytes)}`);
    if (data.after.width !== data.before.width || data.after.height !== data.before.height) notes.push("尺寸变化，请检查帧格、比例与锚点");
    const item = { artifact, after: data.after, operation, grid, notes: [...new Set(notes)] };
    const select = $("spriteSelect");
    if (!candidates.length && !original.imported) select.replaceChildren();
    select.append(new Option(`${candidates.length + 1} · ${label} · ${sizeText(data.after)}`, String(candidates.length)));
    candidates.push(item);
    select.disabled = false;
    select.value = String(candidates.length - 1);
    selectResult(item, data.image);
    return "已生成候选，可继续从同一原稿尝试其他处理方式。";
  }

  async function candidateBlob(artifact) {
    const query = new URLSearchParams({ project: currentProject(), path: artifact.path, sha256: artifact.sha256 });
    const response = await checked(fetch(`/visual-candidate?${query}`, { cache: "no-store", signal: active.signal }));
    if (!response.ok) throw new Error("候选已变化或无法读取，请重新生成");
    return checked(response.blob());
  }

  async function stageSelected() {
    const token = active;
    const target = projectPng($("spriteTarget").value);
    const info = await assetInfo(target);
    if (!original.imported && (target !== original.path || info.sha256 !== original.sha256)) throw new Error("项目原图已发生变化，请重新读取");
    if (original.imported) await verifyAsset(original, "导入原稿");
    const artifact = selected?.artifact ?? original;
    if (artifact.sha256 === info.sha256) throw new Error("所选 PNG 与目标内容完全相同");
    const blob = await candidateBlob(artifact);
    currentProject(token);
    const file = new File([blob], `sprite-${artifact.sha256.slice(0, 16)}.png`, { type: "image/png" });
    await stage(file, target, {
      operation: selected?.operation ?? "import-png", originalHash: original.sha256,
      ...(selected?.grid ? { grid: selected.grid } : {}),
    }, { generation, expectedHash: info.sha256, sha256: artifact.sha256, assertCurrent: () => currentProject(token), signal: token.signal });
  }


  async function reference(item) {
    const category = item.kind === "unit" ? "unit" : "inspect";
    $("paletteQueue").disabled = true;
    $("spriteRefTitle").textContent = item.path;
    $("spriteRefStats").textContent = "";
    $("spriteRefImage").textContent = "尚未加载参考图";
    for (const row of $("spriteItems").children) row.setAttribute("aria-pressed", "false");
    const { data, messages } = await request(category, {
      source: page.source, path: item.path, includeImage: true, expectedHash: item.contentHash,
    });
    if (item.contentHash && data.contentHash !== item.contentHash) throw new Error("参考图内容无法确认，请重新检索");
    show("spriteRefImage", data.image);
    $("paletteQueue").disabled = item.kind !== "image";
    const prefix = page.source === "library" ? "library:" : "";
    $("paletteQueue").onclick = () => {
      const count = board.queueReference(prefix + item.path, data.contentHash);
      $("paletteImport").open = true;
      status(`已选 ${count} 张图。切换到像素画板，点击「合并取色」。`);
    };
    const license = data.license;
    $("spriteRefStats").textContent = [item.name, sizeText(data.image), data.layers && `${data.layers.length} 个可见图层`,
      item.contentHash && (license ? [license.license, license.source, license.attribution].filter(Boolean).join(" · ") : "许可来源未确认"),
      ...((item.references ?? []).map(ref => `${ref.unit || ref.path} · ${ref.section ?? ""}.${ref.propertyKey}`)),
    ].filter(Boolean).join(" · ");
    for (const row of $("spriteItems").children) row.setAttribute("aria-pressed", String(row.dataset.path === item.path));
    return messages.join(" · ") || "只读参考，不会写入参考目录";
  }

  function clearReferences() {
    page = null;
    $("spriteItems").replaceChildren();
    $("spritePage").textContent = "—";
    $("spritePrev").disabled = $("spriteNext").disabled = true;
    $("paletteQueue").disabled = true;
    $("spriteRefTitle").textContent = "只读预览";
    $("spriteRefImage").textContent = "从列表选择参考";
    $("spriteRefStats").textContent = "";
  }

  async function search(offset = 0) {
    const source = $("spriteSource").value, kind = $("spriteKind").value;
    const query = $("spriteQuery").value.trim(), limit = 10;
    clearReferences();
    const filters = $("spriteFilters");
    filters.hidden = kind !== "image";
    const options = {};
    for (const field of filters.querySelectorAll("input,select")) {
      field.disabled = filters.hidden;
      if (!filters.hidden && field.value.trim()) options[field.name] = field.type === "number" ? field.valueAsNumber : field.value.trim();
    }
    if (!filters.hidden) options.thumbnail = true;
    const { data, messages } = await request("references", { source, kind, query, offset, limit, ...options });
    page = { source, offset, next: data.nextOffset };
    $("spriteItems").replaceChildren(...data.items.map(item => {
      const row = document.createElement("button");
      row.dataset.path = item.path;
      row.textContent = item.name || item.path.split("/").at(-1);
      if (item.thumbnail) row.prepend(canvasOf(decodeWire(item.thumbnail)));
      const subtitle = document.createElement("small");
      subtitle.textContent = [item.path, item.width && sizeText(item), item.dominantColor,
        item.frameCounts && `${item.frameCounts.join("/")} 帧`, item.teamColorPixels && "含队伍色候选"].filter(Boolean).join(" · ");
      row.append(subtitle);
      row.addEventListener("click", () => run("正在读取参考…", () => reference(item)));
      return row;
    }));
    $("spritePage").textContent = data.items.length ? `${offset + 1} – ${offset + data.items.length}` : "0 项";
    $("spritePrev").disabled = offset === 0;
    $("spriteNext").disabled = data.nextOffset == null;
    if (!data.items.length) {
      $("spriteRefImage").textContent = messages.join(" · ") || "未找到匹配的参考";
      return;
    }
    return reference(data.items[0]);
  }

  function resetDiff() {
    $("spriteDiff").textContent = "等待对照";
    $("spriteMetrics").textContent = "";
  }

  function setFrames(side, files) {
    if (files.length > 50) throw new Error("单侧最多导入 50 帧，请分段对照");
    if (files.some(file => !/\.png$/iu.test(file.name) || file.size > maxUploadBytes)) throw new Error("每帧必须是上传限额内的 PNG");
    const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true }));
    frames[side] = sorted.map(file => ({ file }));
    const count = Math.max(frames.engine.length, frames.preview.length);
    const select = $("spriteFrame");
    select.replaceChildren(...Array.from({ length: count }, (_, i) => new Option(`${i + 1} / ${count}`, String(i))));
    select.selectedIndex = count ? 0 : -1;
    select.disabled = count <= 1;
    $("spriteCompare").disabled = true;
    $("spriteCheckHint").textContent = `原版 ${frames.engine.length} 帧 · 预览 ${frames.preview.length} 帧 · 按文件名自然排序，请选择相同数量的帧。以原版引擎实测为准。`;
    resetDiff();
  }

  async function showPair(compare = false) {
    const i = $("spriteFrame").selectedIndex;
    const pair = [frames.engine[i], frames.preview[i]];
    resetDiff();
    $("spriteCompare").disabled = true;
    const ids = ["spriteEngine", "spritePreview"];
    for (const [n, id] of ids.entries()) {
      $(id).textContent = "尚未导入";
      $(id + "Title").textContent = n ? "视觉扩展" : "原版引擎";
    }
    for (const [n, entry] of pair.entries()) {
      if (!entry) continue;
      entry.artifact ??= await importFile(entry.file);
      const { data } = await request("inspect", { path: entry.artifact.path, includeImage: true });
      await verifyAsset(entry.artifact, "导入帧");
      show(ids[n], data.image);
      $(ids[n] + "Title").textContent = `${n ? "预览" : "原版"} · ${entry.file.name} · ${sizeText(data.image)}`;
    }
    $("spriteCompare").disabled = !pair.every(Boolean) || frames.engine.length !== frames.preview.length;
    if (compare && !$("spriteCompare").disabled) return comparePair();
    return "以原版引擎实测为准，按同一时间、视角和缩放比例选帧。";
  }

  async function comparePair() {
    const i = $("spriteFrame").selectedIndex;
    const engine = frames.engine[i]?.artifact, visual = frames.preview[i]?.artifact;
    if (!engine || !visual || frames.engine.length !== frames.preview.length) throw new Error("请先选取并读取相同数量的两组 PNG");
    resetDiff();
    const path = engine.path, preview = visual.path;
    await Promise.all([verifyAsset(engine, "原版帧"), verifyAsset(visual, "预览帧")]);
    const { data, messages } = await request("frame-compare", { path, preview });
    await Promise.all([verifyAsset(engine, "原版帧"), verifyAsset(visual, "预览帧")]);
    // 与后端采用相同的整数中心偏移，三列预览共享像素比例。
    for (const id of ["spriteEngine", "spritePreview"]) {
      const canvas = $(id).querySelector("canvas");
      if (!canvas || (canvas.width === data.width && canvas.height === data.height)) continue;
      const aligned = document.createElement("canvas");
      aligned.width = data.width;
      aligned.height = data.height;
      aligned.getContext("2d").drawImage(canvas, Math.floor((data.width - canvas.width) / 2), Math.floor((data.height - canvas.height) / 2));
      $(id).replaceChildren(aligned);
    }
    show("spriteDiff", data.image);
    $("spriteMetrics").textContent = `对齐画布 ${sizeText(data)} · ${data.differingPixels.toLocaleString()} 个差异像素 · 平均绝对误差 ${data.mae.toFixed(3)} / 255 · 非黑区域交并比 ${(data.iou * 100).toFixed(2)}%`;
    return [...messages, "按黑底逐像素比较，透明与不透明纯黑无法区分。差异图越亮表示差异越大。"].join(" · ");
  }

  function choose(button, input, action) {
    $(button).addEventListener("click", () => $(input).click());
    $(input).addEventListener("change", event => {
      const files = [...event.target.files];
      event.target.value = "";
      if (files.length) run("正在导入 PNG…", () => action(files));
    });
  }

  const board = createPixelBoard({
    run, request, decodeWire, download, importFile, source: () => selected?.artifact ?? original, busy: () => Boolean(active),
    use: async (asset,name) => {
      const message = await loadOriginal({name:name+".png"},asset);
      view("spriteEdit");
      return message;
    },
  });
  for (const button of views) button.addEventListener("click", () => {
    view(button.dataset.spriteView);
    if (button.dataset.spriteView === "spriteBoard") board.reload();
    if (button.dataset.spriteView === "spriteRefs" && !page) run("正在查找…", () => search());
  });
  $("spriteZoom").onchange = zoom;
  $("spriteBg").onchange = () => { dialog.dataset.bg = $("spriteBg").value; };
  $("spriteGrid").onchange = () => { $("spriteSize").hidden = $("spriteGrid").value !== "target"; };
  $("spriteLoad").onclick = () => run("正在读取原稿…", () => loadOriginal());
  $("spritePath").oninput = () => {
    if (original) clearOriginal();
    status("路径已变化，请读取原稿");
  };
  $("spritePath").onkeydown = event => { if (event.key === "Enter") $("spriteLoad").click(); };
  choose("spriteImport", "spriteFile", ([file]) => loadOriginal(file));
  $("spriteClean").onclick = () => run("正在清理隐藏颜色…", () => process("alpha-clean"));
  $("spriteRepair").onclick = () => run("正在重建像素网格…", () => process("pixel-repair"));
  $("spriteSelect").onchange = () => run("正在读取候选…", async () => {
    const token = active;
    const item = candidates[Number($("spriteSelect").value)];
    try {
      await verifyAsset(original, "原稿");
      if (!item && original.imported) {
        selected = null;
        $("spriteSave").disabled = true;
        $("spriteStage").textContent = "使用导入原稿并审核";
        $("spriteNotes").textContent = "已选原稿，尺寸和色彩保持不变";
        $("spriteResultStats").textContent = "";
        $("spriteResult").textContent = "保留左侧原稿";
        return "已选择未处理的原稿";
      }
      const { data } = await request("inspect", { path: item.artifact.path, includeImage: true });
      await verifyAsset(item.artifact, "候选");
      selectResult(item, data.image);
      return "已切换候选";
    } catch (error) {
      if (token === active) $("spriteSelect").value = String(candidates.indexOf(selected));
      throw error;
    }
  });
  async function download(artifact, name) {
    const blob = await candidateBlob(artifact);
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  }
  $("spriteSave").onclick = () => run("正在读取 PNG…", async () => {
    await download(selected.artifact, `${selected.operation}-${selected.after.width}x${selected.after.height}.png`);
    return "已请求下载原始候选 PNG";
  });
  $("spriteStage").onclick = () => run("正在核对目标和候选哈希…", stageSelected);

  $("spriteSearch").onsubmit = event => { event.preventDefault(); run("正在查找…", () => search()); };
  $("spriteSource").onchange = $("spriteKind").onchange = () => run("正在读取目录…", () => search());
  $("spriteQuery").oninput = clearReferences;
  $("spriteFilters").oninput = clearReferences;
  $("spritePrev").onclick = () => run("正在翻页…", () => search(Math.max(0, page.offset - 10)));
  $("spriteNext").onclick = () => run("正在翻页…", () => search(page.next));

  choose("spriteEngineButton", "spriteEngineFiles", files => { setFrames("engine", files); return showPair(); });
  choose("spritePreviewButton", "spritePreviewFiles", files => { setFrames("preview", files); return showPair(); });
  $("spriteCapture").onclick = () => run("正在获取当前帧…", async () => {
    const unit = context().unit;
    if (!unit) throw new Error("请先在单位预览中加载单位并选择所需时间");
    const blob = await checked(new Promise(resolve => canvasOf(unit.image).toBlob(resolve, "image/png")));
    if (!blob) throw new Error("当前单位帧无法编码成 PNG");
    setFrames("preview", [new File([blob], `${unit.path.split("/").at(-1)}.png`, { type: "image/png" })]);
    return showPair();
  });
  $("spriteFrame").onchange = () => run("正在切换帧…", () => showPair(true));
  $("spriteCompare").onclick = () => run("正在对照…", comparePair);
  function cancelPending() {
    board.cancel();
    if (active) {
      active.abort();
      setActive(null);
      $("spriteSelect").value = String(candidates.indexOf(selected));
      status("已停止接收上次操作的结果，可重新执行。");
    }
  }
  $("spriteClose").onclick = () => { cancelPending(); dialog.close(); };
  dialog.oncancel = cancelPending;
  dialog.onclose = () => { if (!dialog.open) cancelPending(); };
  dialog.onkeydown = event => event.stopPropagation();
  new ResizeObserver(zoom).observe(dialog);

  function reset() {
    board.reset();
    clearOriginal();
    $("spritePath").value = "";
    $("spriteSearch").reset();
    $("spriteFilters").hidden = true;
    clearReferences();
    setFrames("engine", []);
    setFrames("preview", []);
    $("spriteEngine").textContent = $("spritePreview").textContent = "尚未导入";
    $("spriteEngineTitle").textContent = "原版引擎";
    $("spritePreviewTitle").textContent = "视觉扩展";
    view("spriteEdit");
  }
  return {
    refreshBoard: board.reload,
    open() {
      const current = context();
      if (!current.project) { toast("请先连接项目"); return; }
      if (dialog.open) return;
      cancelPending();
      if (project !== current.project || generation !== current.generation) {
        project = current.project;
        generation = current.generation;
        reset();
      }
      const files = current.assets.map(asset => asset.path).filter(path => /\.png$/iu.test(path));
      $("spriteProjectFiles").replaceChildren(...files.map(path => new Option(path, path)));
      if (!original && /\.png$/iu.test(current.path)) $("spritePath").value = current.path;
      $("spriteCapture").title = current.unit?.path ?? "请先加载单位预览";
      dialog.showModal();
      zoom();
      board.reload();
    },
  };
}
