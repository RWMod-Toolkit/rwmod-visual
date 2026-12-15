import html2canvas from "/vendor/html2canvas.esm.js";
import { animationPlayTimes, animationSourceTime, animationTiming } from "/animation.js";
import { createPseudo3dController } from "./pseudo3d.js";
import { createSpriteWorkbench } from "./sprite-workbench.js";
import { AnimationHistory } from "/history.js";
import { effectRawRows, effectRawEdits, effectFieldIdentity, effectiveRawRow } from "./effect-raw-fields.js";
import { effectTimeLabel } from "/effect-time.js";
import { animationComponents, beginLatestRequest, effectDirectValues, effectSceneMetrics, effectSectionSource, effectSourceTime, isLatestRequest, mergeEffectSectionSource, previewEffectParticle, rebaseDocument, renderDiagnostics } from "./app-helpers.js";

const state = { tool: "inspect", image: null, project: null, previewPath: null, lastPlan: null, playing: false, startedAt: 0, playOffset: 0, timer: null, sampleTimer: null, animationSourcePath: null, animationDocument: null, animationPreviewDocument: null, animationLayers: [], selectedAnimation: "", selectedTrack: "", selectedKeyframe: -1, selectedKeyframes: new Set(), selectedComponent: "", currentTime: 0, animationDuration: 0, effectSourcePath: null, effectSource: null, effectOriginalSource: null, effectDefinitions: [], effectFieldSpecs: [], effectOperations: [], effectLogicBooleanExpressions: [], effectLogicBooleanOverrides: {}, effectPickingFile: false, effectUploadedImage: null, effectCatalog: [], selectedEffect: "", effectResult: null, effectImageCache: new Map(), effectSeed: null, effectTime: 0, effectPlaying: false, effectStartedAt: 0, effectOffset: 0, effectTimer: null, effectMode: "play", effectScenario: "land", effectManipulationMode: "position", effectDirectDraft: null, effectDrag: null, motionReview: null, zoom: 1, scan: null, pendingProjectChange: false, unsavedChanges: false, activities: [], mirroredActivityIds: new Set(), mirrorQueue: Promise.resolve(), attachments: [], planId: `visual-${Date.now().toString(36)}`, agentPaused: false };
let pseudo3dController = null;
const editorSessions = new Map();
let effectEditQueue = Promise.resolve();
let animationEditQueue = Promise.resolve();
let attachmentDirty = false;
let animationRenderPromise = null;
let animationSamplePending = false;
let scanPending = null;
let projectGeneration = 0;
const $ = (id) => document.getElementById(id);
const toolCopy = {
  inspect: ["INSPECT", "素材检查", "读取素材头信息、尺寸、格式和可用消费者。"],
  unit: ["UNIT", "单位预览", "从单位 INI 解析主体、腿脚、炮塔和效果，按引擎坐标合成完整二维视图。"],
  effects: ["EFFECT EDIT", "效果编辑", "读取单位 INI 的完整效果目录，结构化编辑并按引擎 tick 实时预览单个效果及其连锁。"],
  segment: ["SEGMENT", "精灵分割", "按透明像素连通区域拆分帧，并记录源矩形与锚点。"],
  extract: ["EXTRACT", "像素提取", "自动检测边缘或使用显式矩形提取像素区域。"],
  "team-color": ["TEAM COLOR", "队伍色", "按绿色优势阈值转换队伍色，保留透明度。"],
  transform: ["TRANSFORM", "变换管线", "按顺序执行裁剪、缩放、翻转、旋转与合成。"],
  "pseudo-3d": ["PSEUDO 3D", "一键伪 3D", "将 GLB、GLTF 或 OBJ 三轴切片为可直接用于 decal imageStack 的精灵图。"],
  animate: ["ANIMATE", "动画时间轴", "读取 `.rwanim.json` 或原版关键帧并采样预览。"],
  plan: ["PLAN", "计划审核", "检查产物哈希、引用警告和 ChangePlan 应用边界。"],
};
function renderEffectCode() {
  if (state.tool !== "effects") return;
  if (editorSession("effect")?.draftDirty) return;
  if (state.effectSource === null || !state.selectedEffect) { $("animationCode").value = ""; renderEffectDiff(); return; }
  const source = effectSectionSource(state.effectSource, state.selectedEffect);
  $("animationCode").value = source;
  refreshEditStatus();
  renderEffectDiff();
}
function renderEffectDiff() {
  const renamed = state.effectOperations.find((operation) => operation.kind === "renameSection" && operation.newSection.toLocaleLowerCase("en") === `effect_${state.selectedEffect}`.toLocaleLowerCase("en"));
  const original = state.effectOriginalSource === null ? "" : effectSectionSource(state.effectOriginalSource, renamed?.section ?? state.selectedEffect);
  const updated = state.effectSource === null ? "" : effectSectionSource(state.effectSource, state.selectedEffect);
  $("effectOriginalCode").textContent = original || "（原文中不存在）";
  $("effectUpdatedCode").textContent = updated || "（尚未生成）";
  $("effectPlanOperations").textContent = JSON.stringify(state.effectOperations, null, 2);
  $("effectDiffCount").textContent = `${state.effectOperations.length} 项`;
}
function renderLogicBooleanOverrides() {
  const container = $("effectLogicOverrides");
  const grouped = new Map();
  for (const item of state.effectLogicBooleanExpressions) {
    if (typeof item?.expression !== "string") continue;
    const labels = grouped.get(item.expression) ?? [];
    labels.push(`${item.effect}.${item.key}`);
    grouped.set(item.expression, labels);
  }
  container.replaceChildren();
  if (grouped.size === 0) { const empty = document.createElement("div"); empty.className = "diagnostic-empty"; empty.textContent = "当前 Effect 没有动态条件"; container.append(empty); return; }
  for (const [expression, labels] of grouped) {
    const row = document.createElement("label"); row.className = "effect-logic-row";
    const text = document.createElement("span"); text.textContent = `${labels.join("、")} · ${expression}`;
    const select = document.createElement("select");
    select.append(new Option("未假设", ""), new Option("假设为 true", "true"), new Option("假设为 false", "false"));
    if (state.effectLogicBooleanOverrides[expression] !== undefined) select.value = String(state.effectLogicBooleanOverrides[expression]);
    select.addEventListener("change", () => { if (select.value === "") delete state.effectLogicBooleanOverrides[expression]; else state.effectLogicBooleanOverrides[expression] = select.value === "true"; void runCurrent({ silent: true }); });
    row.append(text, select);
    container.append(row);
  }
}
function renderEffectScenarios(scenarios, selected) {
  const values = Array.isArray(scenarios) ? scenarios : [];
  const select = $("effectScenario");
  if (values.length > 0) { select.replaceChildren(...values.map((scenario) => new Option(String(scenario.label), String(scenario.id)))); }
  const active = selected?.id ?? state.effectScenario; state.effectScenario = active; select.value = active;
  const scenario = selected ?? values.find((item) => item.id === active); const assumptions = Array.isArray(scenario?.assumptions) ? scenario.assumptions.join(" · ") : "场景上下文尚未加载";
  $("effectScenarioAssumptions").textContent = `${assumptions}；不代表真实引擎状态`;
}
function renderEffectSceneMetadata(result) {
  const bounds = result?.bounds; const camera = result?.camera; const assumptions = Array.isArray(result?.unknownAssumptions) ? result.unknownAssumptions : [];
  $("effectSceneBounds").textContent = bounds ? `范围 x ${Number(bounds.minX).toFixed(1)}..${Number(bounds.maxX).toFixed(1)} · y ${Number(bounds.minY).toFixed(1)}..${Number(bounds.maxY).toFixed(1)}` : "范围未计算";
  $("effectSceneCamera").textContent = camera ? `镜头 ${Number(camera.x).toFixed(1)}, ${Number(camera.y).toFixed(1)}` : "镜头未计算";
  $("effectSceneAssumptions").textContent = `${assumptions.length} 项近似`;
  $("effectSceneAssumptions").title = assumptions.join("\n");
}
function setZoom(value) {
  state.zoom = Math.max(0.25, Math.min(8, Math.round(value * 100) / 100));
  $("zoomLabel").textContent = `${Math.round(state.zoom * 100)}%`;
  if (state.image) drawImage(state.image); else if (state.previewPath) void drawProjectPreview(state.previewPath);
}
function toast(message) { const node = $("toast"); node.textContent = message; node.classList.add("show"); setTimeout(() => node.classList.remove("show"), 2600); }
function setTool(tool) {
  if (tool === "sprites") { stopPlayback(); spriteWorkbench.open(); return false; }
  if (tool !== state.tool && !discardPendingDraft()) return false;
  if (tool !== state.tool || ((tool === "unit" || tool === "animate") && state.animationSourcePath !== $("assetPath").value.trim())) cancelAnimationSample();
  beginLatestRequest(state);
  if (tool !== "animate" && tool !== "unit" && state.playing) stopPlayback();
  if (tool !== "effects" && state.effectPlaying) stopEffectPlayback();
  state.tool = tool;
  $("decalControls").hidden = tool !== "unit" && tool !== "animate";
  document.querySelectorAll(".tool-button").forEach((node) => node.classList.toggle("active", node.dataset.tool === tool));
  const copy = toolCopy[tool] ?? toolCopy.inspect;
  $("activeToolEyebrow").textContent = copy[0];
  $("activeToolTitle").textContent = copy[1];
  $("operationDescription").textContent = copy[2];
  $("runOperation").textContent = tool === "pseudo-3d" ? "生成伪 3D  ↗" : `本地预览${copy[1]}  ↗`;
  $("operationStatus").textContent = "READY";
  const pseudoVisible = tool === "pseudo-3d";
  $("canvasFrame").hidden = pseudoVisible;
  $("pseudo3dWorkbench").hidden = !pseudoVisible;
  $("pseudo3dControls").hidden = !pseudoVisible;
  if (pseudoVisible) $("imageMeta").textContent = "模型 / 图集预览";
  document.querySelector(".inspector-column")?.scrollTo(0, 0);
  document.querySelector(".inspector-column")?.classList.toggle("effect-workbench", tool === "effects");
  $("parameterForm").closest(".inspector-section").hidden = pseudoVisible || tool === "effects";
  $("timelinePanel").style.display = tool === "animate" || tool === "unit" || tool === "effects" ? "block" : "none";
  $("timelinePanel").classList.toggle("effect-only", tool === "effects");
  $("effectPreviewPanel").hidden = tool !== "effects";
  $("effectCanvasTools").hidden = tool !== "effects" || !$("effectShowHandles").checked;
  $("effectEditor").hidden = tool !== "effects";
  $("effectDiffSection").hidden = tool !== "effects";
  $("keyframeEditor")?.style && ($("keyframeEditor").style.display = tool === "animate" || tool === "unit" ? "block" : "none");
  $("componentEditor").hidden = tool !== "animate" && tool !== "unit";
  const codeVisible = tool === "effects" || tool === "animate" || tool === "unit";
  $("codeSection").hidden = !codeVisible;
  if (tool === "effects") {
    $("codeSectionTitle").textContent = "INI 效果代码";
    $("applyCode").textContent = "预览 Effect 代码";
    $("animationCode").placeholder = "[effect_name]\nlife:200\nimage:effect.png";
    renderEffectCode();
  } else if (codeVisible) {
    $("codeSectionTitle").textContent = "动画代码";
    $("applyCode").textContent = "应用解析";
    $("animationCode").placeholder = '{\n  "schemaVersion": "1.0.0",\n  "animations": []\n}';
    if (state.animationDocument !== null) $("animationCode").value = `${JSON.stringify(state.animationDocument, null, 2)}\n`;
  }
  pseudo3dController?.setVisible(pseudoVisible);
  updateCliCommand();
  refreshEditStatus();
  return true;
}
function decodeWire(wire) { const raw = atob(wire.data); const bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0)); return { width: wire.width, height: wire.height, bytes }; }
function drawToCanvas(source, width, height) {
  if (!source || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
  const canvas = $("previewCanvas"); const ctx = canvas.getContext("2d"); const frame = canvas.parentElement.getBoundingClientRect(); const cssWidth = Math.max(1, Math.floor(frame.width)); const cssHeight = Math.max(1, Math.floor(frame.height)); const pixelRatio = Math.max(1, Math.min(3, window.devicePixelRatio || 1)); const effects = state.tool === "effects" && state.effectResult; const metrics = effects ? effectSceneMetrics(effects, cssWidth, cssHeight, state.zoom) : null;
  canvas.width = Math.max(1, Math.floor(cssWidth * pixelRatio)); canvas.height = Math.max(1, Math.floor(cssHeight * pixelRatio)); ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0); ctx.clearRect(0, 0, cssWidth, cssHeight);
  const scale = metrics?.scale ?? Math.max(0.0001, Math.min((cssWidth - 80) / width, (cssHeight - 80) / height)) * state.zoom; const drawWidth = Math.max(1, Math.round(width * scale)); const drawHeight = Math.max(1, Math.round(height * scale)); const x = Math.floor((metrics?.originX ?? cssWidth / 2) - drawWidth / 2); const y = Math.floor((metrics?.originY ?? cssHeight / 2) - drawHeight / 2);
  if (effects) drawEffectOverlay("under");
  if (state.tool !== "effects" || $("effectShowUnitImage").checked) { ctx.save(); ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0); ctx.imageSmoothingEnabled = false; ctx.drawImage(source, x, y, drawWidth, drawHeight); ctx.restore(); }
  if (!effects && (state.tool === "unit" || state.tool === "animate")) drawComponentOverlay(scale, x + drawWidth / 2, y + drawHeight / 2);
  if (effects) drawEffectOverlay("over"); $("canvasReadout").textContent = effects ? `${width} × ${height} px · 自动取景` : `${width} × ${height} px`; $("canvasEmpty").style.display = "none";
}
function drawComponentOverlay(scale, originX, originY) {
  const component = selectedComponentValue(); if (!component) return; const layer = state.animationLayers.find((item) => `${item.kind}:${item.id ?? ""}` === `${component.kind}:${component.objectId ?? ""}`); const values = layer ?? component.object; const canvas = $("previewCanvas"); const ctx = canvas.getContext("2d"); const x = originX + (Number(values.x) || 0) * scale; const y = originY - (Number(values.y) || 0) * scale;
  ctx.save(); ctx.setTransform(canvas.width / Math.max(1, canvas.clientWidth), 0, 0, canvas.width / Math.max(1, canvas.clientWidth), 0, 0); ctx.strokeStyle = "#3bd6c2"; ctx.fillStyle = "#0d1115"; ctx.lineWidth = 1.5; ctx.setLineDash([4, 3]); ctx.strokeRect(x - 13, y - 13, 26, 26); ctx.setLineDash([]); ctx.beginPath(); ctx.moveTo(x - 8, y); ctx.lineTo(x + 8, y); ctx.moveTo(x, y - 8); ctx.lineTo(x, y + 8); ctx.stroke(); ctx.fillRect(x + 11, y - 17, Math.max(24, component.id.length * 5.5), 14); ctx.fillStyle = "#bcece4"; ctx.font = "9px ui-monospace, monospace"; ctx.fillText(component.id, x + 14, y - 7); ctx.restore();
}
function drawImage(image) { if (!image) return; const pixels = new ImageData(new Uint8ClampedArray(image.bytes), image.width, image.height); const source = document.createElement("canvas"); source.width = image.width; source.height = image.height; source.getContext("2d").putImageData(pixels, 0, 0); drawToCanvas(source, image.width, image.height); }
function effectImageCanvas(effectName, kind = "image") { const cacheKey = `${effectName}:${kind}`; const uploaded = state.effectUploadedImage; if (kind === "image" && uploaded && effectFieldInput("image")?.value.trim() === uploaded.target && effectName.replace(/^BUILTIN:/iu, "") === state.selectedEffect.replace(/^BUILTIN:/iu, "")) return uploaded; const cached = state.effectImageCache.get(cacheKey); if (cached !== undefined) return cached; const entry = state.effectResult?.effectImages?.[effectName]; const wire = entry?.[kind]; if (!wire?.data) return null; const decoded = decodeWire(wire); const source = document.createElement("canvas"); source.width = decoded.width; source.height = decoded.height; source.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(decoded.bytes), decoded.width, decoded.height), 0, 0); const totalFrames = Math.max(1, Number(entry.totalFrames) || 1); const result = { source, frameWidth: Number(entry.frameWidth) || Math.max(1, Math.floor(decoded.width / totalFrames)), frameHeight: Number(entry.frameHeight) || decoded.height, totalFrames }; state.effectImageCache.set(cacheKey, result); return result; }
function effectParticlesAt(result, time) { const frames = Array.isArray(result?.frames) ? result.frames : []; if (frames.length === 0) return result?.particles ?? []; let low = 0; let high = frames.length - 1; while (low < high) { const middle = Math.ceil((low + high) / 2); if ((Number(frames[middle]?.time) || 0) <= time) low = middle; else high = middle - 1; } return frames[low]?.particles ?? []; }
function effectTimelineDuration(result) {
  const explicit = Number(result?.playDuration ?? result?.duration);
  if (Number.isFinite(explicit) && explicit >= 0) return Math.max(0.001, explicit);
  const fallback = 0.001;
  const eventTimes = (result?.events ?? []).map((event) => Number(event?.time)).filter((value) => Number.isFinite(value) && value >= 0);
  const particleEndTimes = (result?.particles ?? []).map((particle) => Number(particle?.endTime)).filter((value) => Number.isFinite(value) && value >= 0);
  const latest = Math.max(...eventTimes, ...particleEndTimes, 0);
  return Math.max(0.001, latest > 0 || eventTimes.length > 0 || particleEndTimes.length > 0 ? latest : fallback);
}
function effectColor(value) { if (typeof value === "string" && /^#[0-9a-f]{8}$/iu.test(value)) return { color: `#${value.slice(-6)}`, alpha: parseInt(value.slice(1, 3), 16) / 255 }; if (typeof value === "string" && /^#[0-9a-f]{6}$/iu.test(value)) return { color: value, alpha: 1 }; if (typeof value === "number" && Number.isInteger(value)) return { color: `#${(value & 0xffffff).toString(16).padStart(6, "0")}`, alpha: value > 0xffffff ? ((value >>> 24) & 0xff) / 255 : 1 }; return { color: "#e8b86a", alpha: 1 }; }
function effectSpriteRect(sprite, frame) { const columns = Math.max(1, Math.floor(sprite.source.width / sprite.frameWidth)); const rows = Math.max(1, Math.floor(sprite.source.height / sprite.frameHeight)); const index = Math.max(0, Math.min(Math.floor(Number(frame) || 0), Math.min(sprite.totalFrames, columns * rows) - 1)); const sx = (index % columns) * sprite.frameWidth; const sy = Math.floor(index / columns) * sprite.frameHeight; return { sx, sy, width: Math.max(1, Math.min(sprite.frameWidth, sprite.source.width - sx)), height: Math.max(1, Math.min(sprite.frameHeight, sprite.source.height - sy)) }; }
function drawEffectSprite(ctx, sprite, particle, scale, shadow = false) {
  const rect = effectSpriteRect(sprite, particle.frame); const width = Math.max(1, rect.width * scale * Number(particle.scaleX ?? particle.scale ?? 1)); const height = Math.max(1, rect.height * scale * Number(particle.scaleY ?? particle.scale ?? 1)); const anchorY = shadow ? 0.5 : Math.max(0, Math.min(1, Number(particle.imageAnchorY ?? 0.5)));
  if (shadow) { ctx.drawImage(sprite.source, rect.sx, rect.sy, rect.width, rect.height, -width / 2, -height * anchorY, width, height); return; }
  const tint = effectColor(particle.color); const teamRatio = Math.max(0, Math.min(1, Number(particle.teamColorRatio) || 0));
  if ((tint.color.toLocaleLowerCase("en") === "#ffffff" || particle.color === undefined) && teamRatio === 0) { ctx.globalAlpha *= tint.alpha; ctx.drawImage(sprite.source, rect.sx, rect.sy, rect.width, rect.height, -width / 2, -height * anchorY, width, height); return; }
  const frame = document.createElement("canvas"); frame.width = rect.width; frame.height = rect.height; const frameContext = frame.getContext("2d"); frameContext.drawImage(sprite.source, rect.sx, rect.sy, rect.width, rect.height, 0, 0, rect.width, rect.height);
  if (particle.color !== undefined && tint.color.toLocaleLowerCase("en") !== "#ffffff") { frameContext.globalCompositeOperation = "multiply"; frameContext.fillStyle = tint.color; frameContext.fillRect(0, 0, rect.width, rect.height); frameContext.globalCompositeOperation = "destination-in"; frameContext.drawImage(sprite.source, rect.sx, rect.sy, rect.width, rect.height, 0, 0, rect.width, rect.height); }
  if (teamRatio > 0) { frameContext.globalCompositeOperation = "source-atop"; frameContext.globalAlpha = teamRatio; frameContext.fillStyle = $("effectTeamColor")?.value || "#3fa9f5"; frameContext.fillRect(0, 0, rect.width, rect.height); }
  ctx.globalAlpha *= tint.alpha; ctx.drawImage(frame, -width / 2, -height * anchorY, width, height);
}
function drawEffectOverlay(layer = "over") {
  const result = state.effectResult;
  const image = state.image;
  if (!result || !image) return;
  const canvas = $("previewCanvas");
  const frame = canvas.parentElement.getBoundingClientRect();
  const cssWidth = Math.max(1, Math.floor(frame.width));
  const cssHeight = Math.max(1, Math.floor(frame.height));
  const metrics = effectSceneMetrics(result, cssWidth, cssHeight, state.zoom);
  if (!metrics) return;
  const { scale, originX, originY } = metrics;
  const ctx = canvas.getContext("2d");
  ctx.save();
  ctx.setTransform(canvas.width / cssWidth, 0, 0, canvas.width / cssWidth, 0, 0);
  for (const sourceParticle of effectParticlesAt(result, state.effectTime)) {
    const particle = effectPreviewParticleValue(sourceParticle);
    if ((layer === "under" ? 1 : 2) !== Number(particle.drawLayer ?? 2)) continue;
    if (particle.visible === false || Number(particle.alpha) <= 0) continue;
    const alpha = Math.max(0, Math.min(1, Number(particle.alpha ?? 1)));
    const x = originX + Number(particle.x ?? 0) * scale;
    const groundY = originY - Number(particle.y ?? 0) * scale;
    const y = groundY - Number(particle.height ?? 0) * scale;
    const sprite = typeof particle.effect === "string" ? effectImageCanvas(particle.effect) : null;
    const shadowSprite = particle.shadow && typeof particle.effect === "string" ? effectImageCanvas(particle.effect, "shadow") : null;
    if (shadowSprite) { ctx.save(); ctx.globalAlpha = alpha * 0.35; ctx.translate(x + 2 * scale, groundY + 2 * scale); ctx.rotate((Number(particle.rotation) || 0) * Math.PI / 180); drawEffectSprite(ctx, shadowSprite, particle, scale, true); ctx.restore(); }
    ctx.save();
    ctx.globalAlpha = alpha;
    if (String(particle.blendMode).toLocaleLowerCase("en") === "additive") ctx.globalCompositeOperation = "lighter";
    ctx.translate(x, y);
    ctx.rotate((Number(particle.rotation) || 0) * Math.PI / 180);
    if (sprite) {
      ctx.imageSmoothingEnabled = false;
      drawEffectSprite(ctx, sprite, particle, scale);
    } else {
      ctx.fillStyle = effectColor(particle.color).color;
      ctx.beginPath();
      ctx.arc(0, 0, Math.max(2, 3 * scale * Number(particle.scale ?? 1)), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
  ctx.restore();
  if (layer === "over") drawEffectHandles();
}
function effectCanvasMetrics() { const frame = $("canvasFrame").getBoundingClientRect(); return state.effectResult ? effectSceneMetrics(state.effectResult, frame.width, frame.height, state.zoom) : null; }
function selectedEffectParticleRaw() { const selected = state.selectedEffect.replace(/^(?:CUSTOM|BUILTIN):/iu, ""); return effectParticlesAt(state.effectResult, state.effectTime).find((particle) => String(particle.effect).replace(/^(?:CUSTOM|BUILTIN):/iu, "") === selected); }
function effectDefinitionNumber(definition, key, fallback) { const value = Number(definition?.[key]); return Number.isFinite(value) ? value : fallback; }
function effectDirectDefinitionValues(definition) { return { x: effectDefinitionNumber(definition, "xOffsetAbsolute", 0), y: effectDefinitionNumber(definition, "yOffsetAbsolute", 0), speedX: effectDefinitionNumber(definition, "xSpeedAbsolute", 0), speedY: effectDefinitionNumber(definition, "ySpeedAbsolute", 0), rotation: effectDefinitionNumber(definition, "dirOffset", 0), scaleFrom: effectDefinitionNumber(definition, "scaleFrom", 1), scaleTo: effectDefinitionNumber(definition, "scaleTo", effectDefinitionNumber(definition, "scaleFrom", 1)) }; }
function effectHandleNumber(definition, key, draftKey, fallback) { const draft = Number(state.effectDirectDraft?.[draftKey]); return Number.isFinite(draft) ? draft : effectDefinitionNumber(definition, key, fallback); }
const effectDirectInputIds = { x: "effectDirectX", y: "effectDirectY", speedX: "effectDirectSpeedX", speedY: "effectDirectSpeedY", rotation: "effectDirectRotation", scaleFrom: "effectDirectScaleFrom", scaleTo: "effectDirectScaleTo" };
function syncEffectDirectControls(definition, values = effectDirectDefinitionValues(definition)) { state.effectDirectDraft = definition ? { ...values } : null; for (const [key, id] of Object.entries(effectDirectInputIds)) { $(id).value = definition ? String(values[key]) : ""; $(id).disabled = !definition; } $("effectDirectApply").disabled = !definition; }
function readEffectDirectControls() { const values = {}; for (const [key, id] of Object.entries(effectDirectInputIds)) { const value = Number($(id).value); if (!Number.isFinite(value)) return null; values[key] = value; } return values; }
function effectPreviewParticleValue(particle) { const definition = selectedEditableEffect(); if (!particle || !definition || !state.effectDirectDraft || String(particle.effect).replace(/^(?:CUSTOM|BUILTIN):/iu, "") !== definition.name) return particle; return previewEffectParticle(particle, effectDirectDefinitionValues(definition), state.effectDirectDraft, definition.atmospheric === true); }
function selectedEffectParticle() { return effectPreviewParticleValue(selectedEffectParticleRaw()); }
function directDraftEdits(definition, draft = state.effectDirectDraft) { if (!definition || !draft) return []; const original = effectDirectDefinitionValues(definition); const mapping = { x: "xOffsetAbsolute", y: "yOffsetAbsolute", speedX: "xSpeedAbsolute", speedY: "ySpeedAbsolute", rotation: "dirOffset", scaleFrom: "scaleFrom", scaleTo: "scaleTo" }; return Object.entries(draft).filter(([key, value]) => value !== original[key]).map(([key, value]) => ({ op: "set", name: definition.name, key: mapping[key], value })); }
function effectDirectEdits(drag, point) {
  const values = effectDirectValues(drag, point); const mapping = { x: "xOffsetAbsolute", y: "yOffsetAbsolute", speedX: "xSpeedAbsolute", speedY: "ySpeedAbsolute", rotation: "dirOffset", scaleFrom: "scaleFrom", scaleTo: "scaleTo" };
  return Object.entries(values).map(([key, value]) => ({ op: "set", name: drag.name, key: mapping[key], value }));
}
function drawEffectHandles() {
  const definition = selectedEditableEffect(); const particle = selectedEffectParticle(); const metrics = effectCanvasMetrics();
  if (!$("effectShowHandles").checked || !definition || !particle || !metrics) return;
  const canvas = $("previewCanvas"); const ctx = canvas.getContext("2d"); const x = metrics.originX + Number(particle.x ?? 0) * metrics.scale; const y = metrics.originY - (Number(particle.y ?? 0) + Number(particle.height ?? 0)) * metrics.scale; const mode = state.effectManipulationMode;
  ctx.save(); ctx.setTransform(canvas.width / Math.max(1, canvas.clientWidth), 0, 0, canvas.width / Math.max(1, canvas.clientWidth), 0, 0); ctx.strokeStyle = "#3bd6c2"; ctx.fillStyle = "#0d1115"; ctx.lineWidth = 1.5;
  const sprite = effectImageCanvas(particle.effect); const rect = sprite ? effectSpriteRect(sprite, particle.frame) : null; const boxWidth = Math.max(16, (rect?.width ?? 12) * metrics.scale * Number(particle.scaleX ?? particle.scale ?? 1)); const boxHeight = Math.max(16, (rect?.height ?? 12) * metrics.scale * Number(particle.scaleY ?? particle.scale ?? 1)); const anchorY = Math.max(0, Math.min(1, Number(particle.imageAnchorY ?? 0.5))); ctx.setLineDash([5, 3]); ctx.strokeRect(x - boxWidth / 2, y - boxHeight * anchorY, boxWidth, boxHeight); ctx.setLineDash([]); ctx.beginPath(); ctx.moveTo(x - 8, y); ctx.lineTo(x + 8, y); ctx.moveTo(x, y - 8); ctx.lineTo(x, y + 8); ctx.stroke();
  if (mode === "velocity") { const vx = effectHandleNumber(definition, "xSpeedAbsolute", "speedX", 0) * metrics.scale * 30; const vy = -effectHandleNumber(definition, "ySpeedAbsolute", "speedY", 0) * metrics.scale * 30; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + vx, y + vy); ctx.stroke(); ctx.fillRect(x + vx - 4, y + vy - 4, 8, 8); ctx.strokeRect(x + vx - 4, y + vy - 4, 8, 8); }
  else if (mode === "rotation") { const radius = 34; const angle = effectHandleNumber(definition, "dirOffset", "rotation", 0) * Math.PI / 180; ctx.beginPath(); ctx.arc(x, y, radius, 0, Math.PI * 2); ctx.moveTo(x, y); ctx.lineTo(x + Math.cos(angle) * radius, y + Math.sin(angle) * radius); ctx.stroke(); ctx.beginPath(); ctx.arc(x + Math.cos(angle) * radius, y + Math.sin(angle) * radius, 4, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
  else if (mode === "scale") { const radius = Math.max(16, 24 * Number(particle.scale ?? 1)); ctx.strokeRect(x - radius, y - radius, radius * 2, radius * 2); ctx.fillRect(x + radius - 4, y + radius - 4, 8, 8); ctx.strokeRect(x + radius - 4, y + radius - 4, 8, 8); }
  else { ctx.fillRect(x - 5, y - 5, 10, 10); ctx.strokeRect(x - 5, y - 5, 10, 10); }
  ctx.restore();
}
function projectAssetUrl(path) { return `/project/${path.split("/").map((part) => encodeURIComponent(part)).join("/")}`; }
async function drawProjectPreview(path, stillCurrent = () => true) {
  const response = await fetch(projectAssetUrl(path), { cache: "no-store" });
  if (!response.ok) throw new Error(`素材读取失败（HTTP ${response.status}）`);
  const blob = await response.blob();
  if (!stillCurrent()) return;
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(blob);
    if (stillCurrent()) { state.previewPath = path; drawToCanvas(bitmap, bitmap.width, bitmap.height); }
    bitmap.close?.();
    return;
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = () => reject(new Error("浏览器无法解码素材")); image.src = url; });
    if (stillCurrent()) { state.previewPath = path; drawToCanvas(image, image.naturalWidth, image.naturalHeight); }
  } finally { URL.revokeObjectURL(url); }
}
function editorKind() { return state.tool === "effects" ? "effect" : state.tool === "animate" || state.tool === "unit" ? "animation" : null; }
function editorSession(kind = editorKind(), path = kind === "effect" ? state.effectSourcePath : state.animationSourcePath, project = state.project) { return editorSessions.get(JSON.stringify([project, kind, path])); }
function sessionText(kind, snapshot) { return kind === "effect" ? snapshot.updatedSource : JSON.stringify(snapshot); }
function startEditorSession(kind, path, snapshot, project = state.project) {
  const current = kind === "animation" && snapshot?.document ? snapshot.document : snapshot;
  const session = { kind, path, project, history: new AnimationHistory(current), shared: snapshot?.session ? snapshot : null, baseline: kind === "animation" ? JSON.stringify(snapshot?.originalDocument ?? current) : snapshot.originalSource ?? sessionText(kind, snapshot), draftDirty: false };
  editorSessions.set(JSON.stringify([project, kind, path]), session);
  return session;
}
function effectCandidate(session) { const snapshot = session?.history.current; return snapshot?.phase === "preview" ? snapshot : null; }
function effectSnapshot(session) { return effectCandidate(session) ?? session.shared; }
function sessionDirty(session) { return session.draftDirty || (session.kind === "effect" ? Boolean(effectCandidate(session)) || session.shared?.session?.dirty : session.shared?.session?.dirty ?? sessionText(session.kind, session.history.current) !== session.baseline); }
function refreshEditStatus() {
  state.unsavedChanges = attachmentDirty || [...editorSessions.values()].some(sessionDirty);
  const session = editorSession();
  const candidate = session?.kind === "effect" ? effectCandidate(session) : null;
  $("codeStatus").textContent = session?.draftDirty ? "DIRTY" : candidate ? "PREVIEW" : session && sessionDirty(session) ? "PENDING" : "SYNCED";
  if (state.tool === "effects") {
    $("effectEditStatus").textContent = session?.conflict ? "共享草稿已更新" : session?.draftDirty ? "有未预览输入" : candidate ? "预览待确认" : state.effectOperations.length > 0 ? `${state.effectOperations.length} 项待审核` : "SYNCED";
    $("effectRevision").textContent = session?.shared?.session ? `r${session.shared.session.revision}` : "未连接";
    $("confirmEffectEdit").disabled = !candidate || candidate.canCommit === false || session.draftDirty || Boolean(session.conflict);
    $("cancelEffectEdit").disabled = !candidate && !session?.draftDirty;
    $("retryEffectEdit").hidden = !session?.conflict;
    $("readSharedEffect").hidden = !session?.conflict;
    $("effectConflict").hidden = !session?.conflict;
    $("effectConflict").textContent = session?.conflict ?? "";
    $("addEffectPlan").disabled = Boolean(candidate) || session?.draftDirty || state.effectOperations.length === 0;
    $("reloadEffectSession").disabled = !session?.shared?.session;
    $("closeEffectSession").disabled = !session?.shared?.session;
  }
  if (state.tool === "animate" || state.tool === "unit") {
    $("animationRevision").textContent = session?.shared?.session ? `r${session.shared.session.revision}` : "未连接";
    $("animationSyncStatus").textContent = session?.conflict ? "冲突" : session?.draftDirty ? "同步中" : session?.shared?.session?.dirty ? "共享草稿" : "SYNCED";
    $("animationConflict").hidden = !session?.conflict;
    $("animationConflict").textContent = session?.conflict ?? "";
    $("retryAnimationEdit").hidden = !session?.conflict;
    $("readSharedAnimation").hidden = !session?.conflict;
  }
  const sharedUndo = session?.kind === "effect" ? !candidate && session.shared?.session?.canUndo : session?.kind === "animation" && session.shared?.session?.canUndo;
  const sharedRedo = session?.kind === "effect" ? !candidate && session.shared?.session?.canRedo : session?.kind === "animation" && session.shared?.session?.canRedo;
  $("undoButton").disabled = !(session?.history.canUndo || sharedUndo);
  $("redoButton").disabled = !(session?.history.canRedo || sharedRedo);
}
function setUnsaved(value) { const session = editorSession(); if (session) { session.draftDirty = Boolean(value); if (value) session.draftRevision = (session.draftRevision ?? 0) + 1; } refreshEditStatus(); }
function invalidatePlan() {
  state.lastPlan = null;
  renderPlanFiles();
  $("changedFiles").textContent = "0";
  $("artifactCount").textContent = "0";
}
function cancelAnimationSample() {
  if (state.sampleTimer !== null) clearTimeout(state.sampleTimer);
  state.sampleTimer = null;
  animationSamplePending = false;
  stopPlayback();
}
function invalidateProjectView() {
  projectGeneration++;
  beginLatestRequest(state);
  cancelAnimationSample();
  invalidatePlan();
  state.motionReview = state.unitFrame = null;
  $("motionReviewDialog").close();
  $("motionReviewStatus").textContent = "未生成";
  $("spriteWorkbench").close();
}
function markAttachmentsDirty() { attachmentDirty = state.attachments.length > 0; invalidatePlan(); refreshEditStatus(); }
function discardPendingDraft() {
  const session = editorSession();
  if (!session?.draftDirty) return true;
  if (!window.confirm("当前有未应用的输入，是否丢弃这些输入？已生成的源码修改仍保留。")) return false;
  session.draftDirty = false;
  delete session.draftDocument;
  return true;
}
function pushHistory(documentValue, dirty = true) {
  const path = $("assetPath").value.trim();
  let session = editorSession("animation", path);
  if (!session) session = startEditorSession("animation", path, documentValue);
  else if (!dirty && !session.shared?.session) session.history = new AnimationHistory(documentValue);
  session.draftDirty = dirty;
  if (dirty) { session.draftRevision = (session.draftRevision ?? 0) + 1; session.draftDocument = documentValue; }
  state.animationSourcePath = path;
  $("animationCode").value = `${JSON.stringify(documentValue, null, 2)}\n`;
  renderAnimationEditor(); refreshEditStatus();
  if (dirty) { beginLatestRequest(state); void enqueueAnimationTask(() => commitAnimationDocument(session, documentValue)); }
}
function applyEffectSnapshot(snapshot, session) {
  state.effectOriginalSource = snapshot.originalSource ?? session.baseline;
  state.effectSource = snapshot.updatedSource;
  state.effectDefinitions = snapshot.effects ?? [];
  state.effectFieldSpecs = snapshot.fieldSpecs ?? state.effectFieldSpecs;
  state.effectOperations = snapshot.operations ?? [];
  state.effectSourcePath = session.path;
  state.selectedEffect = snapshot.selectedEffect ?? state.selectedEffect;
  $("sourceHash").textContent = snapshot.updatedHash ?? snapshot.sourceHash ?? "";
}
function restoreHistory(direction) {
  const session = editorSession();
  if (!session) return;
  const task = async () => {
    const local = direction < 0 ? session.history.canUndo : session.history.canRedo;
    const shared = session.kind === "effect" && !effectCandidate(session) && (direction < 0 ? session.shared?.session?.canUndo : session.shared?.session?.canRedo) || session.kind === "animation" && (direction < 0 ? session.shared?.session?.canUndo : session.shared?.session?.canRedo);
    if (!local && !shared) return;
    const current = editorSession() === session;
    if (current && !discardPendingDraft()) return;
    if (session.kind === "effect" && !local) return applyEffectSessionAction(session, direction < 0 ? "undo" : "redo");
    if (session.kind === "animation" && session.shared?.session) return applyAnimationSessionAction(session, direction < 0 ? "undo" : "redo");
    let snapshot = direction < 0 ? session.history.undo() : session.history.redo();
    if (session.kind === "effect") snapshot = effectSnapshot(session);
    if (!current) { refreshEditStatus(); return; }
    beginLatestRequest(state);
    if (session.kind === "effect") {
      applyEffectSnapshot(snapshot, session); renderEffectCode(); renderEffectEditor();
      await runCurrent({ silent: true });
    } else {
      state.animationDocument = snapshot;
      $("animationCode").value = `${JSON.stringify(snapshot, null, 2)}\n`;
      renderAnimationEditor(); scheduleAnimationSample();
    }
    refreshEditStatus();
  };
  return session.kind === "effect" ? enqueueEffectTask(task) : session.kind === "animation" ? enqueueAnimationTask(task) : task();
}
function enqueueEffectTask(task) { const result = effectEditQueue.then(task, task); effectEditQueue = result.catch(() => {}); return result; }
function enqueueAnimationTask(task) { const result = animationEditQueue.then(task, task); animationEditQueue = result.catch(() => {}); return result; }
async function effectSessionCall(session, input) {
  const result = await call("effect-edit", { project: session.project, path: session.path, ...input });
  if (result?.ok === false) { const diagnostic = result.diagnostics?.[0]; throw Object.assign(new Error(diagnostic?.message ?? "共享草稿操作失败"), { code: diagnostic?.code, details: diagnostic?.details }); }
  if (!result?.data?.session) throw new Error("服务未返回共享草稿，请打开更新后的服务地址");
  return result.data;
}
function effectSessionError(session, error, step) {
  if (step) session.failedStep = { ...step, draftRevision: session.draftRevision };
  if (/REVISION_CONFLICT|SESSION_CHANGED|DISK_CHANGED|PREVIEW_EXPIRED/u.test(error.code ?? "")) session.conflict = error.message;
  refreshEditStatus();
  if (editorSession() === session) { $("effectEditStatus").textContent = session.conflict ? "共享草稿冲突" : "ERROR"; $("codeStatus").textContent = "ERROR"; toast(error.message); }
}
async function applyEffectSessionAction(session, action) {
  const candidate = effectCandidate(session);
  if (action === "commit" && (!candidate || session.draftDirty)) return false;
  const selected = state.selectedEffect;
  const draftRevision = session.draftRevision;
  const request = action === "commit" ? candidate.confirmation : { action, sessionId: session.shared.session.id, expectedRevision: session.shared.session.revision };
  const key = JSON.stringify(request);
  if (session.lastRequest?.key !== key) session.lastRequest = { key, input: { ...request, requestId: crypto.randomUUID() } };
  try {
    const data = await effectSessionCall(session, session.lastRequest.input);
    if (session.draftRevision !== draftRevision) {
      session.lastRequest = null; session.conflict = `服务已处理操作（r${data.session.revision}），随后输入的草稿已保留，请重新预览或载入共享版本。`;
      refreshEditStatus(); return true;
    }
    if (data.closed) {
      editorSessions.delete(JSON.stringify([session.project, session.kind, session.path]));
      if (state.project === session.project && state.effectSourcePath === session.path) {
        state.effectSourcePath = null; state.effectSource = null; state.effectOriginalSource = null; state.effectDefinitions = []; state.effectOperations = []; state.selectedEffect = ""; state.effectResult = null;
        $("sourceHash").textContent = "";
        stopEffectPlayback(); renderEffectCatalog([], ""); renderEffectCode();
        if (state.image) drawImage(state.image);
      }
      refreshEditStatus(); return true;
    }
    session.shared = { ...data, selectedEffect: selected };
    session.baseline = data.originalSource ?? session.baseline;
    session.lastRequest = null; session.conflict = null; session.failedStep = null;
    session.history = new AnimationHistory(session.shared);
    if (session.draftRevision === draftRevision) { session.draftDirty = false; delete session.draftDocument; }
    if (editorSession() === session) {
      applyEffectSnapshot({ ...session.shared, selectedEffect: state.selectedEffect }, session); renderEffectCode(); renderEffectEditor();
      await runCurrent({ silent: true });
    }
    refreshEditStatus(); return true;
  } catch (error) { effectSessionError(session, error); return false; }
}
async function readSharedEffect(session, discard = false) {
  if (discard && (session.draftDirty || effectCandidate(session)) && !window.confirm("丢弃当前候选和未预览输入，载入共享草稿？")) return false;
  const draftRevision = session.draftRevision;
  try {
    const data = await effectSessionCall(session, { action: "read" });
    if (session.draftRevision !== draftRevision) { session.conflict = "读取期间有新的输入，未覆盖本地草稿。"; refreshEditStatus(); return false; }
    session.shared = { ...data, selectedEffect: state.selectedEffect };
    session.baseline = data.originalSource;
    session.history = new AnimationHistory(session.shared);
    session.draftDirty = false; session.conflict = null; session.failedStep = null; session.lastRequest = null;
    if (editorSession() === session) { applyEffectSnapshot(session.shared, session); renderEffectCode(); renderEffectEditor(); await runCurrent({ silent: true }); }
    refreshEditStatus(); return true;
  } catch (error) { effectSessionError(session, error); return false; }
}
async function rebaseEffectPreview(session) {
  if (session.draftDirty && !session.failedStep) { toast("请先预览当前输入，再基于最新草稿重试"); return false; }
  if (session.failedStep && session.failedStep.draftRevision !== session.draftRevision) { toast("有新的未预览输入，请先再次预览这些输入"); return false; }
  const candidate = effectCandidate(session);
  const steps = [...(candidate?.previewSteps ?? []), ...(session.failedStep ? [session.failedStep] : [])];
  if (!steps.length) { toast("当前没有可重新预览的编辑"); return false; }
  const draftRevision = session.draftRevision;
  try {
    const shared = await effectSessionCall(session, { action: "read" });
    let data = shared;
    for (const step of steps) {
      const source = step.snippet === undefined ? data.updatedSource : mergeEffectSectionSource(data.updatedSource, step.selected, step.snippet);
      data = await effectSessionCall(session, { action: "preview", source, sessionId: shared.session.id, expectedRevision: shared.session.revision, ...effectEditRequest(step.edit ?? { edits: [] }) });
    }
    session.shared = shared; session.baseline = shared.originalSource;
    session.history = new AnimationHistory(shared);
    session.history.commit({ ...data, selectedEffect: state.selectedEffect, previewSteps: steps });
    session.conflict = null; session.failedStep = null;
    if (session.draftRevision === draftRevision) session.draftDirty = false;
    if (editorSession() === session) { applyEffectSnapshot(effectSnapshot(session), session); renderEffectCode(); renderEffectEditor(); await runCurrent({ silent: true }); }
    refreshEditStatus(); return true;
  } catch (error) { effectSessionError(session, error); return false; }
}
function applyAnimationSnapshot(snapshot, session) {
  state.animationDocument = snapshot.document;
  state.animationPreviewDocument = null;
  state.animationSourcePath = session.path;
  $("animationCode").value = `${JSON.stringify(snapshot.document, null, 2)}\n`;
  $("sourceHash").textContent = snapshot.updatedHash ?? snapshot.session?.documentHash ?? snapshot.sourceHash ?? "";
  renderAnimationEditor(); renderComponentEditor();
}
async function animationSessionCall(session, input) {
  const result = await call("animation-edit", { project: session.project, path: session.path, ...input });
  if (result?.ok === false) { const diagnostic = result.diagnostics?.[0]; throw Object.assign(new Error(diagnostic?.message ?? "共享动画草稿操作失败"), { code: diagnostic?.code, details: diagnostic?.details }); }
  if (!result?.data?.session) throw new Error("服务未返回共享动画草稿，请打开更新后的服务地址");
  return result.data;
}
function animationSessionError(session, error) {
  if (/REVISION_CONFLICT|SESSION_CHANGED|DISK_CHANGED|PREVIEW_EXPIRED|DOCUMENT_CHANGED/u.test(error.code ?? "")) session.conflict = error.message;
  if (editorSession() === session) { $("animationSyncStatus").textContent = session.conflict ? "冲突" : "ERROR"; $("codeStatus").textContent = "ERROR"; toast(error.message); }
  refreshEditStatus();
}
async function commitAnimationDocument(session, documentValue) {
  const draftRevision = session.draftRevision;
  const baseDocument = session.shared?.document ?? session.history.current;
  try {
    if (!session.shared?.session) session.shared = await animationSessionCall(session, { action: "read" });
    const preview = await animationSessionCall(session, { action: "preview", sessionId: session.shared.session.id, expectedRevision: session.shared.session.revision, requestId: crypto.randomUUID(), document: documentValue });
    const committed = await animationSessionCall(session, { ...preview.confirmation, requestId: crypto.randomUUID() });
    session.shared = committed; session.history = new AnimationHistory(committed.document); session.baseline = JSON.stringify(committed.originalDocument); session.conflict = null; delete session.failedBase; delete session.failedDocument;
    if (session.draftRevision === draftRevision) session.draftDirty = false;
    if (editorSession() === session && session.draftRevision === draftRevision) { applyAnimationSnapshot(committed, session); await runCurrent({ silent: true }); }
    refreshEditStatus(); return true;
  } catch (error) { session.failedBase = baseDocument; session.failedDocument = documentValue; animationSessionError(session, error); return false; }
}
async function applyAnimationSessionAction(session, action) {
  try {
    const data = await animationSessionCall(session, { action, sessionId: session.shared.session.id, expectedRevision: session.shared.session.revision, requestId: crypto.randomUUID() });
    session.shared = data; session.history = new AnimationHistory(data.document); session.baseline = JSON.stringify(data.originalDocument); session.draftDirty = false; delete session.draftDocument; session.conflict = null;
    if (editorSession() === session) { applyAnimationSnapshot(data, session); await runCurrent({ silent: true }); }
    refreshEditStatus(); return true;
  } catch (error) { animationSessionError(session, error); return false; }
}
async function readSharedAnimation(session, discard = false) {
  if (discard && session.draftDirty && !window.confirm("丢弃当前动画输入并载入共享草稿？")) return false;
  const draftRevision = session.draftRevision;
  try {
    const data = await animationSessionCall(session, { action: "read" });
    if (!discard && session.draftRevision !== draftRevision) { session.conflict = "读取期间有新的动画输入，未覆盖本地草稿。"; refreshEditStatus(); return false; }
    session.shared = data; session.history = new AnimationHistory(data.document); session.baseline = JSON.stringify(data.originalDocument); session.draftDirty = false; delete session.draftDocument; session.conflict = null;
    if (editorSession() === session) { applyAnimationSnapshot(data, session); await runCurrent({ silent: true }); }
    refreshEditStatus(); return true;
  } catch (error) { animationSessionError(session, error); return false; }
}
async function retryAnimationEdit(session) {
  const documentValue = session.failedDocument ?? session.draftDocument ?? state.animationDocument;
  if (!documentValue) return false;
  const data = await animationSessionCall(session, { action: "read" }).catch((error) => { animationSessionError(session, error); return null; });
  if (!data) return false;
  const rebased = rebaseDocument(session.failedBase ?? data.document, documentValue, data.document);
  session.shared = data; session.conflict = null; session.draftDirty = true; session.draftDocument = rebased; session.draftRevision = (session.draftRevision ?? 0) + 1;
  if (editorSession() === session) { state.animationDocument = rebased; $("animationCode").value = `${JSON.stringify(rebased, null, 2)}\n`; renderAnimationEditor(); }
  return commitAnimationDocument(session, rebased);
}
function currentAnimationDocument() { return state.animationPreviewDocument ?? state.animationDocument; }
function selectedComponentValue() { return animationComponents(currentAnimationDocument()).find((item) => item.id === state.selectedComponent); }
function componentDraftDocument() {
  const component = selectedComponentValue(); if (!component || $("componentCoordinateMode").value !== "local") return null;
  const values = { x: Number($("componentX").value), y: Number($("componentY").value), rotation: Number($("componentRotation").value), scaleX: Number($("componentScaleX").value), scaleY: Number($("componentScaleY").value) };
  if (Object.values(values).some((value) => !Number.isFinite(value))) return null;
  const documentValue = structuredClone(currentAnimationDocument()); documentValue.objects[component.index] = { ...documentValue.objects[component.index], ...values }; return documentValue;
}
function renderComponentEditor() {
  const list = $("componentList"); if (!list) return; const components = animationComponents(currentAnimationDocument()); $("componentCount").textContent = `${components.length} 项`; list.replaceChildren();
  if (components.length === 0) { const empty = document.createElement("div"); empty.className = "diagnostic-empty"; empty.textContent = "当前文档没有可编辑组件"; list.append(empty); state.selectedComponent = ""; return; }
  if (!components.some((item) => item.id === state.selectedComponent)) state.selectedComponent = components[0].id;
  for (const component of components) { const row = document.createElement("button"); row.type = "button"; row.className = `component-row${component.id === state.selectedComponent ? " active" : ""}`; const icon = document.createElement("i"); icon.textContent = component.kind.slice(0, 1).toLocaleUpperCase("en"); const name = document.createElement("strong"); name.textContent = component.objectId ?? component.kind; const detail = document.createElement("small"); detail.textContent = `${component.kind} · ${component.object.image ?? component.object.imagePath ?? "无独立贴图"}`; row.append(icon, name, detail); row.addEventListener("click", () => { state.selectedComponent = component.id; const matching = selectedAnimationValue()?.tracks.find((track) => trackKey(track) === `${component.kind}:${component.objectId ?? ""}`); if (matching) { state.selectedTrack = trackKey(matching); state.selectedKeyframe = -1; state.selectedKeyframes.clear(); } renderComponentEditor(); renderAnimationEditor(); scheduleAnimationSample(); }); list.append(row); }
  const selected = components.find((item) => item.id === state.selectedComponent); if (!selected) return; const world = $("componentCoordinateMode").value === "world"; const source = world ? selected.world : selected.object; const scale = Number(selected.object.scale) || 1;
  for (const [id, value] of [["componentX", source.x ?? 0], ["componentY", source.y ?? 0], ["componentRotation", source.rotation ?? source.dir ?? 0], ["componentScaleX", selected.object.scaleX ?? scale], ["componentScaleY", selected.object.scaleY ?? scale]]) { $(id).value = String(Number(value) || 0); $(id).disabled = world; }
  $("applyComponent").disabled = world; $("cancelComponent").disabled = state.animationPreviewDocument === null;
  $("componentWorldStatus").textContent = state.animationPreviewDocument ? "实时预览 · 尚未加入共享历史" : world ? `${selected.parent ? `父级 ${selected.parent}` : "根组件"}${selected.world.unknownParent ? " · 父级关系无法解析" : ""}` : `${selected.id}${selected.parent ? ` · 父级 ${selected.parent}` : " · 根组件"}`;
}
function previewComponentValues() { const draft = componentDraftDocument(); if (!draft) return; state.animationPreviewDocument = draft; $("cancelComponent").disabled = false; $("componentWorldStatus").textContent = "实时预览 · 尚未加入共享历史"; scheduleAnimationSample(); }
function applyComponentValues() { const draft = componentDraftDocument(); if (!draft) { toast("组件数值无效或当前为世界坐标只读模式"); return; } updateAnimationDocument(draft); scheduleAnimationSample(); }
const movementPresets = [
  ["直行", {}],
  ["起步与制动", { accelerate: true, stopTime: 0.9 }],
  ["向右转 90°", { accelerate: true, turn: 90 }],
  ["向左转 90°", { accelerate: true, turn: -90 }],
  ["水岸通行", { accelerate: true, waterFrom: 20, waterUntil: 60 }],
  ["水面移动", { accelerate: true, water: true }],
];
function previewingWalk() { return state.tool === "unit" && state.canMove && !state.selectedAnimation; }
function selectedMotion() { return movementPresets[state.motionIndex ?? 0][1]; }
function movementFlags() {
  return Object.entries(selectedMotion()).map(([key, value]) => {
    const flag = key.replace(/[A-Z]/g, c => "-" + c.toLowerCase());
    return ` --${flag}${value === true ? "" : " " + value}`;
  }).join("");
}
function selectedAnimationValue() { return state.animationDocument?.animations?.find((item) => item.name === state.selectedAnimation); }
function trackKey(track) { return `${track.target}:${track.id ?? ""}`; }
function selectedTrackValue() { return selectedAnimationValue()?.tracks?.find((track) => trackKey(track) === state.selectedTrack); }
function localPose(track, time) { const frames = [...(track?.keyframes ?? [])].sort((left, right) => left.time - right.time); if (frames.length === 0) return {}; let left = frames[0]; let right = frames.at(-1); for (const frame of frames) { if (frame.time <= time) left = frame; if (frame.time >= time) { right = frame; break; } } const span = right.time - left.time; const ratio = span <= 0 ? 0 : (time - left.time) / span; const values = {}; for (const key of new Set([...Object.keys(left.values ?? {}), ...Object.keys(right.values ?? {})])) { const a = left.values?.[key]; const b = right.values?.[key]; values[key] = typeof a === "number" && typeof b === "number" && !["frame", "visible", "event", "action"].includes(key.toLocaleLowerCase()) ? a + (b - a) * ratio : a ?? b ?? null; } return values; }
function timeLabel(value) { const seconds = Math.max(0, Number(value) || 0); const minutes = Math.floor(seconds / 60); const rest = (seconds - minutes * 60).toFixed(3).padStart(6, "0"); return `${String(minutes).padStart(2, "0")}:${rest}`; }
function timelineMarkerLabel(duration, index) { const precision = duration < 1 ? 2 : duration < 10 ? 1 : 0; return `${(duration * index / 6).toFixed(precision)}s`; }
function renderKeyframeTimeDomain(animation, sourceTime) { const node = $("keyframeTimeDomain"); if (!node || !animation) return; const timing = animationTiming(animation); const playTimes = animationPlayTimes(animation, sourceTime); node.textContent = timing.paused ? "播放已暂停在 0s" : `播放时间 ${playTimes.map((time) => `${time.toFixed(3)}s`).join(" / ")}`; }
function setCurrentTime(value) {
  const duration = state.animationDuration || state.effectResult?.playDuration || state.effectResult?.duration || 0.001; const numeric = Number(value); state.currentTime = Math.max(0, Math.min(duration, Number.isFinite(numeric) ? numeric : 0)); state.effectTime = state.currentTime; $("timelineScrubber").value = String(state.currentTime);
  const animation = selectedAnimationValue(); const selectedSourceTime = state.selectedKeyframe >= 0 ? Number($("keyframeTime").value) : NaN; const sourceTime = state.tool === "effects" ? effectSourceTime(state.effectResult, state.currentTime) : Number.isFinite(selectedSourceTime) ? selectedSourceTime : animation ? animationSourceTime(animation, state.currentTime) : state.currentTime;
  $("timelineTime").textContent = `P ${timeLabel(state.currentTime)} · S ${sourceTime.toFixed(3)}s`;
  const track = selectedTrackValue(); if (track && state.selectedKeyframe < 0) { $("keyframeTime").value = sourceTime.toFixed(3); $("keyframeValues").value = JSON.stringify(localPose(track, sourceTime), null, 2); renderKeyframeTimeDomain(animation, sourceTime); }
  if (state.image) drawImage(state.image); if (state.tool === "effects") drawEffectAtlas(selectedEffectParticle()?.frame);
}
function selectKeyframe(trackId, index, playTime) { state.selectedTrack = trackId; state.selectedKeyframe = index; const track = selectedTrackValue(); const frame = track?.keyframes?.[index]; if (frame) { const animation = selectedAnimationValue(); state.currentTime = playTime ?? animationPlayTimes(animation, frame.time)[0] ?? 0; $("keyframeTime").value = frame.time.toFixed(3); $("keyframeValues").value = JSON.stringify(frame.values, null, 2); $("keyframeStatus").textContent = `${track.target}${track.id ? ` · ${track.id}` : ""} #${index + 1}`; renderKeyframeTimeDomain(animation, frame.time); } renderAnimationEditor(); updateCliCommand(); }
function snapKeyframeTime(value) { if (!$("timelineSnap").checked) return Math.max(0, value); const step = Math.max(0.001, Number($("timelineSnapStep").value) || 0.05) * Math.max(0.01, Number($("timelinePrecision").value) || 1); return Math.max(0, Math.round(value / step) * step); }
function renderKeyframeBatch() {
  const list = $("keyframeBatchList"); const track = selectedTrackValue(); list.replaceChildren();
  for (const index of [...state.selectedKeyframes]) if (!track?.keyframes?.[index]) state.selectedKeyframes.delete(index);
  for (const [index, frame] of (track?.keyframes ?? []).entries()) { const row = document.createElement("label"); row.className = `keyframe-batch-row${state.selectedKeyframes.has(index) ? " active" : ""}`; const checked = document.createElement("input"); checked.type = "checkbox"; checked.checked = state.selectedKeyframes.has(index); checked.addEventListener("change", () => { if (checked.checked) state.selectedKeyframes.add(index); else state.selectedKeyframes.delete(index); renderKeyframeBatch(); }); const time = document.createElement("time"); time.textContent = `${frame.time.toFixed(3)}s`; const values = document.createElement("code"); values.textContent = Object.entries(frame.values).slice(0, 3).map(([key, value]) => `${key}:${String(value)}`).join(" · ") || "空值"; row.append(checked, time, values); list.append(row); }
  if (!track?.keyframes?.length) { const empty = document.createElement("div"); empty.className = "diagnostic-empty"; empty.textContent = "当前轨道没有关键帧"; list.append(empty); }
  $("keyframeBatchCount").textContent = `${state.selectedKeyframes.size} 项`;
}
function updateSelectedKeyframes(remove = false) {
  const animation = selectedAnimationValue(); const track = selectedTrackValue(); const indices = [...state.selectedKeyframes].sort((a, b) => a - b); if (!animation || !track || indices.length === 0) { toast("请先勾选关键帧"); return; }
  const documentValue = structuredClone(state.animationDocument); const target = documentValue.animations.find((item) => item.name === animation.name)?.tracks.find((item) => trackKey(item) === state.selectedTrack); if (!target) return;
  if (remove) for (const index of indices.reverse()) target.keyframes.splice(index, 1);
  else { const delta = Number($("keyframeBatchDelta").value); if (!Number.isFinite(delta)) { toast("批量偏移必须是有限秒数"); return; } for (const index of indices) target.keyframes[index].time = snapKeyframeTime(target.keyframes[index].time + delta); target.keyframes.sort((a, b) => a.time - b.time); }
  state.selectedKeyframes.clear(); state.selectedKeyframe = -1; updateAnimationDocument(documentValue); scheduleAnimationSample();
}
function createSelectedTrack() {
  const animation = selectedAnimationValue(); const component = selectedComponentValue(); if (!animation || !component) { toast("请先选择动画和组件"); return; }
  const targetKey = `${component.kind}:${component.objectId ?? ""}`; if (animation.tracks.some((track) => trackKey(track) === targetKey)) { state.selectedTrack = targetKey; renderAnimationEditor(); toast("该组件轨道已存在"); return; }
  const documentValue = structuredClone(state.animationDocument); const target = documentValue.animations.find((item) => item.name === animation.name); target.tracks.push({ target: component.kind, ...(component.objectId === undefined ? {} : { id: component.objectId }), keyframes: [] }); state.selectedTrack = targetKey; state.selectedKeyframes.clear(); updateAnimationDocument(documentValue); scheduleAnimationSample();
}
function removeSelectedTrack() {
  const animation = selectedAnimationValue(); if (!animation || !state.selectedTrack) return; if (!window.confirm(`删除轨道 ${state.selectedTrack}？`)) return; const documentValue = structuredClone(state.animationDocument); const target = documentValue.animations.find((item) => item.name === animation.name); target.tracks = target.tracks.filter((track) => trackKey(track) !== state.selectedTrack); state.selectedTrack = target.tracks[0] ? trackKey(target.tracks[0]) : ""; state.selectedKeyframe = -1; state.selectedKeyframes.clear(); updateAnimationDocument(documentValue); scheduleAnimationSample();
}
function bindKeyframeDrag(button, line, track, index, animation, timing, occurrence) {
  button.addEventListener("click", (event) => event.stopPropagation());
  button.addEventListener("pointerdown", (event) => {
    event.preventDefault(); event.stopPropagation(); button.setPointerCapture(event.pointerId); let moved = false; let sourceTime = track.keyframes[index].time;
    const update = (pointer) => { const rect = line.getBoundingClientRect(); const ratio = Math.max(0, Math.min(1, (pointer.clientX - rect.left) / Math.max(1, rect.width))); const rawPlay = ratio * (timing.paused ? timing.sourceDuration : timing.playDuration); sourceTime = snapKeyframeTime(timing.paused ? rawPlay : animationSourceTime(animation, rawPlay)); const markerPlay = timing.paused ? sourceTime : animationPlayTimes(animation, sourceTime)[occurrence] ?? animationPlayTimes(animation, sourceTime)[0] ?? 0; button.style.left = `${Math.min(100, Math.max(0, markerPlay / Math.max(0.001, timing.paused ? timing.sourceDuration : timing.playDuration) * 100))}%`; $("keyframeTime").value = sourceTime.toFixed(3); $("timelineTime").textContent = `P ${timeLabel(markerPlay)} · S ${sourceTime.toFixed(3)}s`; moved = true; };
    const finish = () => { button.removeEventListener("pointermove", update); button.removeEventListener("pointerup", finish); button.removeEventListener("pointercancel", cancel); if (!moved) { selectKeyframe(trackKey(track), index, timing.paused ? 0 : animationPlayTimes(animation, sourceTime)[occurrence]); return; } const documentValue = structuredClone(state.animationDocument); const target = documentValue.animations.find((item) => item.name === animation.name)?.tracks.find((item) => trackKey(item) === trackKey(track)); if (!target?.keyframes[index]) return; const values = target.keyframes[index].values; target.keyframes[index].time = sourceTime; target.keyframes.sort((left, right) => left.time - right.time); state.selectedTrack = trackKey(track); state.selectedKeyframe = target.keyframes.findIndex((item) => item.time === sourceTime && JSON.stringify(item.values) === JSON.stringify(values)); updateAnimationDocument(documentValue); scheduleAnimationSample(); };
    const cancel = () => { button.removeEventListener("pointermove", update); button.removeEventListener("pointerup", finish); button.removeEventListener("pointercancel", cancel); renderAnimationEditor(); };
    button.addEventListener("pointermove", update); button.addEventListener("pointerup", finish); button.addEventListener("pointercancel", cancel);
  });
}
function renderAnimationEditor() {
  const select = $("animationSelect"); const trackSelect = $("trackSelect"); const tracks = $("timelineTracks"); if (!select || !trackSelect || !tracks) return; const animations = state.animationDocument?.animations ?? []; select.replaceChildren();
  if (state.tool === "unit" && state.canMove) {
    for (const [index, [name]] of movementPresets.entries()) {
      const item = new Option("移动 · " + name, "");
      item.dataset.motion = String(index);
      select.append(item);
    }
    if (previewingWalk()) {
      for (const item of animations) select.append(new Option(item.name, item.name));
      select.selectedIndex = state.motionIndex ?? 0;
      trackSelect.replaceChildren(new Option("移动预览", ""));
      tracks.innerHTML = '<div class="diagnostic-empty"><span id="movementStatus">2 秒移动预览，镜头跟随机体</span></div>';
      $("timelineRuler")?.replaceChildren();
      $("keyframeStatus").textContent = "移动预览，无关键帧";
      state.selectedTrack = ""; state.selectedKeyframe = -1; state.animationDuration = 2;
      $("timelineScrubber").max = "2"; $("timelineScrubber").disabled = false;
      setCurrentTime(state.currentTime);
      return;
    }
  }
  if (animations.length === 0) { select.append(new Option("未加载动画", "")); trackSelect.replaceChildren(new Option("未选择", "")); tracks.innerHTML = '<div class="diagnostic-empty">加载动画后显示轨道</div>'; $("keyframeStatus").textContent = "未选择"; $("keyframeTime").value = "0.000"; $("keyframeValues").value = ""; $("keyframeTimeDomain").textContent = "源码时间"; state.selectedAnimation = ""; state.selectedTrack = ""; state.selectedKeyframe = -1; state.animationDuration = 0.001; state.currentTime = 0; $("timelineScrubber").max = "0.001"; $("timelineScrubber").value = "0"; return; }
  if (!animations.some((item) => item.name === state.selectedAnimation)) { state.selectedAnimation = animations[0].name; state.selectedTrack = ""; state.selectedKeyframe = -1; }
  for (const item of animations) select.append(new Option(item.name, item.name)); select.value = state.selectedAnimation; const animation = selectedAnimationValue(); const timing = animationTiming(animation); state.animationDuration = Math.max(0.001, timing.playDuration); if (timing.paused) state.currentTime = 0; $("timelineScrubber").max = String(state.animationDuration); $("timelineScrubber").disabled = timing.paused;
  const animationTracks = animation?.tracks ?? []; if (!animationTracks.some((track) => trackKey(track) === state.selectedTrack)) { state.selectedTrack = animationTracks[0] ? trackKey(animationTracks[0]) : ""; state.selectedKeyframe = -1; state.selectedKeyframes.clear(); } const activeTrack = animationTracks.find((track) => trackKey(track) === state.selectedTrack); if (state.selectedKeyframe >= (activeTrack?.keyframes?.length ?? 0)) state.selectedKeyframe = -1;
  trackSelect.replaceChildren(); for (const track of animationTracks) trackSelect.append(new Option(`${track.target}${track.id ? ` · ${track.id}` : ""}`, trackKey(track))); trackSelect.value = state.selectedTrack;
  const ruler = $("timelineRuler"); if (ruler) { ruler.replaceChildren(); const rulerDuration = timing.paused ? timing.sourceDuration : timing.playDuration; for (let index = 0; index <= 6; index += 1) { const marker = document.createElement("span"); marker.textContent = timelineMarkerLabel(rulerDuration, index); ruler.append(marker); } }
  tracks.replaceChildren(); for (const track of animationTracks) { const row = document.createElement("div"); row.className = "timeline-track"; const name = document.createElement("div"); name.className = "track-name"; name.textContent = `${track.target}${track.id ? ` · ${track.id}` : ""}`; const line = document.createElement("div"); line.className = "track-line"; line.title = timing.paused ? "播放已暂停；点击选择源码位置" : "点击轨道定位播放时间"; line.addEventListener("click", (event) => { const rect = line.getBoundingClientRect(); state.selectedTrack = trackKey(track); state.selectedKeyframe = -1; setCurrentTime(timing.paused ? 0 : ((event.clientX - rect.left) / Math.max(1, rect.width)) * state.animationDuration); renderAnimationEditor(); });
    for (const [index, frame] of (track.keyframes ?? []).entries()) { const playTimes = animationPlayTimes(animation, frame.time); const markerTimes = timing.paused ? [frame.time] : playTimes; for (const [occurrence, markerTime] of markerTimes.entries()) { const key = document.createElement("button"); key.type = "button"; key.className = `track-keyframe${occurrence > 0 ? " returning" : ""}${trackKey(track) === state.selectedTrack && index === state.selectedKeyframe ? " selected" : ""}`; const denominator = Math.max(0.001, timing.paused ? timing.sourceDuration : timing.playDuration); key.style.left = `${Math.min(100, Math.max(0, markerTime / denominator * 100))}%`; key.title = `源码 ${frame.time.toFixed(3)}s · ${timing.paused ? "播放暂停" : `播放 ${playTimes[occurrence]?.toFixed(3)}s`}`; key.setAttribute("aria-label", `${name.textContent} 源码 ${frame.time.toFixed(3)} 秒`); bindKeyframeDrag(key, line, track, index, animation, timing, occurrence); line.append(key); } }
    row.append(name, line); tracks.append(row); }
  setCurrentTime(state.currentTime); const selected = selectedTrackValue()?.keyframes?.[state.selectedKeyframe]; if (selected) { $("keyframeTime").value = selected.time.toFixed(3); $("keyframeValues").value = JSON.stringify(selected.values, null, 2); $("keyframeStatus").textContent = `${selectedTrackValue().target}${selectedTrackValue().id ? ` · ${selectedTrackValue().id}` : ""} #${state.selectedKeyframe + 1}`; renderKeyframeTimeDomain(animation, selected.time); } else { $("keyframeStatus").textContent = state.selectedTrack ? `${activeTrack?.target ?? "轨道"} · 未选择关键帧` : "未选择"; } renderKeyframeBatch();
}
function renderEffectReferences() {
  const item = state.effectCatalog.find((effect) => (effect.root ?? effect.name) === state.selectedEffect);
  const node = $("effectReferenceList");
  if (!item) { node.textContent = "没有可预览效果"; return; }
  const references = item.references ?? [];
  const sources = references.map((reference) => `${reference.section}.${reference.property}`).join(" · ");
  node.textContent = `${item.source === "builtin" ? "官方" : item.available ? "自定义" : "未解析"} · ${item.image ?? "无独立贴图"}${sources ? ` · ${sources}` : ""}`;
}
const effectGroupLabels = { lifecycle: "生命周期", image: "图像与绘制", motion: "位置与运动", chain: "生成链与声音", visibility: "可见性与附着", resource: "资源策略", extension: "扩展字段" };
const effectChainFields = [
  { key: "alsoEmitEffects", trigger: "create", label: "创建后" },
  { key: "alsoEmitEffectsOnDeath", trigger: "death", label: "死亡时" },
  { key: "ifSpawnFailsEmitEffects", trigger: "failure", label: "失败替代" },
  { key: "trailEffect", trigger: "trail", label: "尾迹" },
  { key: "spawn", trigger: "time", label: "旧式定时" },
];
const effectChainKeys = new Set(effectChainFields.map((field) => field.key));
function effectFieldInputs() { return [...document.querySelectorAll("[data-effect-key]")]; }
function effectFieldInput(key) { return effectFieldInputs().find((node) => node.dataset.effectKey === key) ?? null; }
function createEffectFieldControl(spec) {
  const label = document.createElement("label"); label.className = "effect-field"; label.dataset.fieldKey = spec.key;
  const name = document.createElement("span"); name.className = "effect-field-name"; const title = document.createElement("span"); title.textContent = spec.label; const code = document.createElement("code"); code.textContent = spec.key; const remove = document.createElement("button"); remove.type = "button"; remove.className = "effect-field-reset"; remove.textContent = "×"; remove.title = "恢复引擎默认值"; remove.setAttribute("aria-label", `移除 ${spec.label}`); name.append(title, code, remove);
  const stateLabel = document.createElement("small"); stateLabel.className = "effect-field-state";
  let input;
  if (spec.type === "boolean") {
    input = document.createElement("input"); input.type = "checkbox"; label.classList.add("effect-checkbox"); label.append(input, name, stateLabel);
  } else {
    input = spec.type === "enum" ? document.createElement("select") : document.createElement("input");
    if (spec.type === "enum") { input.append(new Option("使用引擎默认值", "")); for (const choice of spec.choices ?? []) input.append(new Option(choice, choice)); }
    else if (spec.type === "integer" || spec.type === "float") { input.type = "number"; input.step = String(spec.step ?? (spec.type === "integer" ? 1 : "any")); if (spec.min !== undefined) input.min = String(spec.min); if (spec.max !== undefined) input.max = String(spec.max); }
    else { input.type = "text"; if (spec.type === "time") input.placeholder = "tick、s 或 ms"; if (spec.type === "file") input.setAttribute("list", "effectAssetOptions"); }
    if (spec.type === "color") {
      const row = document.createElement("div"); row.className = "effect-color-row"; const swatch = document.createElement("input"); swatch.type = "color"; swatch.className = "effect-color-swatch"; swatch.tabIndex = -1; swatch.addEventListener("input", (event) => { input.value = swatch.value.toUpperCase(); if (event.isTrusted) setUnsaved(true); }); input.addEventListener("input", () => { const match = /^#(?:[0-9a-f]{2})?([0-9a-f]{6})$/iu.exec(input.value.trim()); if (match?.[1]) swatch.value = `#${match[1]}`; }); row.append(input, swatch); label.append(name, row, stateLabel);
    } else label.append(name, input, stateLabel);
  }
  input.dataset.effectKey = spec.key; input.dataset.effectType = spec.type; input.autocomplete = "off"; remove.dataset.effectRemove = spec.key;
  remove.addEventListener("click", (event) => { event.preventDefault(); input.dataset.remove = "true"; if (input.type === "checkbox") input.checked = Boolean(spec.default); else input.value = ""; label.classList.add("remove"); stateLabel.textContent = "将恢复引擎默认值"; setUnsaved(true); });
  const clearRemove = () => { if (input.dataset.remove === "true") { delete input.dataset.remove; label.classList.remove("remove"); stateLabel.textContent = "已修改"; } };
  input.addEventListener(input.type === "checkbox" ? "change" : "input", (event) => { clearRemove(); if (event.isTrusted) setUnsaved(true); });
  if (spec.type === "time") {
    const converted = document.createElement("output"); converted.className = "effect-time-value"; converted.setAttribute("aria-live", "polite");
    input.addEventListener("input", () => { converted.textContent = effectTimeLabel(input.value); });
    label.append(converted);
  }
  return label;
}
function renderEffectFieldControls() {
  const container = $("effectPropertyGroups");
  const signature = state.effectFieldSpecs.map((field) => field.key).join("\0");
  if (container.dataset.signature === signature) return;
  container.dataset.signature = signature; container.replaceChildren();
  const groups = new Map();
  for (const spec of state.effectFieldSpecs) { if (effectChainKeys.has(spec.key)) continue; const fields = groups.get(spec.group) ?? []; fields.push(spec); groups.set(spec.group, fields); }
  const groupOrder = ["motion", "image", "lifecycle", "visibility", "chain", "resource", "extension", ...groups.keys()];
  for (const group of [...new Set(groupOrder)]) {
    const specs = groups.get(group); if (!specs) continue;
    const details = document.createElement("details"); details.className = "effect-field-group"; details.open = group === "motion";
    const summary = document.createElement("summary"); const title = document.createElement("span"); title.textContent = effectGroupLabels[group] ?? group; const count = document.createElement("small"); count.textContent = `${specs.length} 项`; summary.append(title, count);
    const grid = document.createElement("div"); grid.className = "effect-property-grid"; for (const spec of specs) grid.append(createEffectFieldControl(spec)); details.append(summary, grid); container.append(details);
  }
  if (groups.size === 0) container.innerHTML = '<div class="diagnostic-empty">共享字段清单尚未加载</div>';
}
function selectedEditableEffect() {
  if (!state.selectedEffect || /^BUILTIN:/iu.test(state.selectedEffect)) return null;
  const name = state.selectedEffect.replace(/^CUSTOM:/iu, "");
  return state.effectDefinitions.find((effect) => effect.name === name) ?? null;
}
function setEffectField(node, spec, definition) {
  const entry = effectiveRawRow(definition?.rawEntries ?? [], spec, state.effectFieldSpecs);
  const raw = entry?.value; const label = node.closest(".effect-field"); const status = label?.querySelector(".effect-field-state"); label?.classList.remove("dynamic", "remove"); delete node.dataset.remove;
  if (entry) node.dataset.occurrence = String(entry.occurrence); else delete node.dataset.occurrence;
  if (node.type === "checkbox") {
    const parsed = raw === undefined ? undefined : /^(?:true|yes|1)$/iu.test(raw.trim()) ? true : /^(?:false|no|0)$/iu.test(raw.trim()) ? false : undefined;
    node.checked = parsed ?? Boolean(spec.default); node.dataset.original = String(node.checked); node.dataset.rawOriginal = raw ?? "";
    if (raw !== undefined && parsed === undefined) { label?.classList.add("dynamic"); if (status) status.textContent = `动态原文：${raw}`; }
    else if (status) status.textContent = raw === undefined ? `默认：${String(spec.default ?? false)}` : `RAW · ${entry.key} #${entry.occurrence}`;
    return;
  }
  const value = raw ?? spec.default ?? "";
  if ((spec.type === "integer" || spec.type === "float") && raw !== undefined && !Number.isFinite(Number(raw))) { node.type = "text"; label?.classList.add("dynamic"); }
  else if (spec.type === "integer" || spec.type === "float") node.type = "number";
  if (node.tagName === "SELECT" && value !== "" && ![...node.options].some((option) => option.value === String(value))) node.append(new Option(String(value), String(value)));
  node.value = String(value); node.dataset.original = node.value; node.dataset.rawOriginal = raw ?? "";
  if (status) status.textContent = raw === undefined ? spec.default === undefined ? "未设置" : `默认：${String(spec.default)}` : `${label?.classList.contains("dynamic") ? "动态原文" : "RAW"} · ${entry.key} #${entry.occurrence}`;
  node.dispatchEvent(new Event("input"));
}
function effectChainField(trigger) { return effectChainFields.find((field) => field.trigger === trigger) ?? effectChainFields[0]; }
function effectChainKey(row) { return effectChainField(row.querySelector('[data-chain-control="trigger"]').value).key; }
function effectChainOccurrence(row) { return Math.max(1, Math.floor(Number(row.querySelector('[data-chain-control="occurrence"]')?.value) || 1)); }
function updateEffectChainTitle(row) {
  const title = row.querySelector(".effect-chain-row-title"); if (!title) return;
  const field = effectChainField(row.querySelector('[data-chain-control="trigger"]').value);
  title.firstChild.textContent = `${field.label} · occurrence ${effectChainOccurrence(row)} `;
}
function compactEffectChainOccurrences() {
  const rows = [...$("effectChainList").querySelectorAll(".effect-chain-row")];
  for (const field of effectChainFields) {
    const matching = rows.filter((row) => effectChainKey(row) === field.key);
    const values = [...new Set(matching.map(effectChainOccurrence))].sort((left, right) => left - right);
    for (const row of matching) row.querySelector('[data-chain-control="occurrence"]').value = String(values.indexOf(effectChainOccurrence(row)) + 1);
  }
  rows.forEach(updateEffectChainTitle);
}
function nextEffectChainOccurrence(trigger, separate = false) {
  const rows = [...$("effectChainList").querySelectorAll(".effect-chain-row")].filter((row) => effectChainKey(row) === effectChainField(trigger).key);
  const last = Math.max(0, ...rows.map(effectChainOccurrence));
  return Math.max(1, separate ? last + 1 : last);
}
function compactEffectChainNumber(value) { return String(Math.round(Number(value) * 1_000_000) / 1_000_000); }
function effectChainRowValue(row) {
  const value = (name) => row.querySelector(`[data-chain-control="${name}"]`)?.value ?? "";
  const effect = value("effect").trim(); if (!effect) return "";
  const scope = value("scope"); const prefix = scope === "custom" ? "CUSTOM:" : scope === "builtin" ? "BUILTIN:" : "";
  const count = Math.max(1, Math.floor(Number(value("count")) || 1));
  const parameters = [];
  const at = Number(value("at")); if (Number.isFinite(at) && at > 0) parameters.push(`at=${compactEffectChainNumber(at)}s`);
  const chance = value("chance"); if (chance !== "") parameters.push(`spawnChance=${compactEffectChainNumber(chance)}`);
  const recursion = value("recursion"); if (recursion !== "") parameters.push(`recursionLimit=${Math.max(0, Math.floor(Number(recursion) || 0))}`);
  for (const [key, raw] of Object.entries(JSON.parse(row.dataset.rawParameters || "{}"))) parameters.push(raw === "" ? key : `${key}=${raw}`);
  return `${prefix}${effect}${count === 1 ? "" : `*${count}`}${parameters.length === 0 ? "" : `(${parameters.join(",")})`}`;
}
function effectChainSpawn(row) {
  const value = (name) => row.querySelector(`[data-chain-control="${name}"]`)?.value ?? "";
  const chance = value("chance"); const recursion = value("recursion");
  return { id: row.dataset.chainId, effect: value("effect").trim(), scope: value("scope"), trigger: value("trigger"), at: Number(value("at")) || 0, count: Math.max(1, Math.floor(Number(value("count")) || 1)), ...(chance === "" ? {} : { chance: Number(chance) }), ...(recursion === "" ? {} : { recursionLimit: Math.max(0, Math.floor(Number(recursion) || 0)) }), rawParameters: JSON.parse(row.dataset.rawParameters || "{}") };
}
function createEffectChainRow(spawn = { effect: "", scope: "auto", trigger: "create", at: 0, count: 1, fieldOccurrence: 1 }, disabled = false) {
  const row = document.createElement("div"); row.className = "effect-chain-row"; row.dataset.chainId = spawn.id ?? crypto.randomUUID(); row.dataset.rawParameters = JSON.stringify(spawn.rawParameters ?? {}); row.dataset.rawOnly = String(spawn.rawOnly === true); row.dataset.rawDirty = "false"; row.dataset.structuredDirty = "false";
  const header = document.createElement("div"); header.className = "effect-chain-row-head"; const title = document.createElement("strong"); title.className = "effect-chain-row-title"; title.append(document.createTextNode("链节点 ")); const nodeId = document.createElement("code"); nodeId.textContent = row.dataset.chainId.slice(0, 12); nodeId.title = row.dataset.chainId; title.append(nodeId); const actions = document.createElement("div"); actions.className = "effect-chain-row-actions";
  const selected = document.createElement("input"); selected.type = "checkbox"; selected.className = "effect-chain-select"; selected.disabled = disabled; selected.title = "选择批量删除"; selected.setAttribute("aria-label", "选择链节点");
  for (const [text, name, move] of [["↑", "上移", -1], ["↓", "下移", 1], ["⧉", "复制", 2], ["×", "删除", 0]]) { const button = document.createElement("button"); button.type = "button"; button.textContent = text; button.title = name; button.setAttribute("aria-label", name); button.disabled = disabled; button.addEventListener("click", () => { if (move === 0) row.remove(); else if (move === 2) { const duplicate = createEffectChainRow({ ...effectChainSpawn(row), id: undefined, fieldOccurrence: effectChainOccurrence(row), raw: row.querySelector('[data-chain-control="raw"]')?.value ?? "" }, disabled); row.after(duplicate); } else { const sibling = move < 0 ? row.previousElementSibling : row.nextElementSibling; if (sibling?.matches(".effect-chain-row")) sibling[move < 0 ? "before" : "after"](row); } compactEffectChainOccurrences(); setUnsaved(true); }); actions.append(button); }
  header.append(selected, title, actions);
  const grid = document.createElement("div"); grid.className = "effect-chain-grid";
  const control = (labelText, name, node) => { const label = document.createElement("label"); label.textContent = labelText; node.dataset.chainControl = name; node.disabled = disabled; label.append(node); grid.append(label); return node; };
  const trigger = control("触发", "trigger", document.createElement("select")); for (const field of effectChainFields) trigger.append(new Option(field.label, field.trigger)); trigger.value = spawn.trigger ?? "create";
  const occurrence = control("字段 occurrence", "occurrence", document.createElement("input")); occurrence.type = "number"; occurrence.min = "1"; occurrence.step = "1"; occurrence.value = String(spawn.fieldOccurrence ?? 1);
  const scope = control("范围", "scope", document.createElement("select")); for (const item of [["自动", "auto"], ["自定义", "custom"], ["内置", "builtin"]]) scope.append(new Option(item[0], item[1])); scope.value = spawn.scope ?? "auto";
  const effect = control("Effect", "effect", document.createElement("input")); effect.type = "text"; effect.value = spawn.effect ?? "";
  const count = control("数量", "count", document.createElement("input")); count.type = "number"; count.min = "1"; count.step = "1"; count.value = String(spawn.count ?? 1);
  const at = control("触发时间（秒）", "at", document.createElement("input")); at.type = "number"; at.min = "0"; at.step = "0.016667"; at.value = String(spawn.at ?? 0);
  const chance = control("概率", "chance", document.createElement("input")); chance.type = "number"; chance.min = "0"; chance.max = "1"; chance.step = "0.05"; chance.placeholder = "继承"; chance.value = spawn.chance === undefined ? "" : String(spawn.chance);
  const recursion = control("递归限制", "recursion", document.createElement("input")); recursion.type = "number"; recursion.min = "0"; recursion.step = "1"; recursion.placeholder = "全局"; recursion.value = spawn.recursionLimit === undefined ? "" : String(spawn.recursionLimit);
  const rawLabel = document.createElement("label"); rawLabel.className = "effect-chain-raw"; rawLabel.textContent = "原始字符串"; const raw = document.createElement("input"); raw.type = "text"; raw.dataset.chainControl = "raw"; raw.disabled = disabled; raw.value = spawn.raw ?? effectChainRowValue(row); rawLabel.append(raw); grid.append(rawLabel);
  const conflict = document.createElement("div"); conflict.className = "effect-chain-conflict"; conflict.hidden = true; const conflictText = document.createElement("small"); conflictText.textContent = "原文和结构化值都已修改，请选择保留一侧"; const useRaw = document.createElement("button"); useRaw.type = "button"; useRaw.textContent = "采用原文"; const useStructured = document.createElement("button"); useStructured.type = "button"; useStructured.textContent = "采用结构化"; for (const button of [useRaw, useStructured]) button.disabled = disabled; conflict.append(conflictText, useRaw, useStructured); grid.append(conflict);
  const setConflict = () => { row.dataset.chainConflict = "true"; row.classList.add("conflict"); conflict.hidden = false; };
  const clearConflict = () => { delete row.dataset.chainConflict; row.classList.remove("conflict"); conflict.hidden = true; };
  const syncRaw = () => { raw.value = effectChainRowValue(row); row.dataset.rawDirty = "false"; };
  for (const node of [trigger, occurrence, scope, effect, count, at, chance, recursion]) node.addEventListener("input", (event) => { if (!event.isTrusted) return; row.dataset.structuredDirty = "true"; if (effect.value.trim()) row.dataset.rawOnly = "false"; if (row.dataset.rawDirty === "true") setConflict(); else syncRaw(); if (node === trigger || node === occurrence) compactEffectChainOccurrences(); updateEffectChainTitle(row); setUnsaved(true); });
  raw.addEventListener("input", (event) => { if (!event.isTrusted) return; row.dataset.rawDirty = "true"; if (row.dataset.structuredDirty === "true") setConflict(); setUnsaved(true); });
  useRaw.addEventListener("click", () => { row.dataset.structuredDirty = "false"; clearConflict(); setUnsaved(true); });
  useStructured.addEventListener("click", () => { syncRaw(); clearConflict(); setUnsaved(true); });
  row.append(header, grid);
  if (!raw.value) syncRaw();
  updateEffectChainTitle(row);
  return row;
}
function renderEffectChainEditor(definition, enabled) {
  const list = $("effectChainList"); list.replaceChildren();
  const rawRows = effectRawRows(definition?.rawEntries ?? [], state.effectFieldSpecs);
  for (const field of effectChainFields) {
    const spawns = definition?.[field.key] ?? [];
    for (const spawn of spawns) list.append(createEffectChainRow({ ...spawn, trigger: spawn.trigger ?? field.trigger }, !enabled));
    const represented = new Set(spawns.map((spawn) => spawn.fieldOccurrence ?? 1));
    for (const entry of rawRows.filter((entry) => entry.identity === field.key.toLocaleLowerCase("en") && !represented.has(entry.occurrence))) {
      list.append(createEffectChainRow({ id: `raw_${field.key}_${entry.occurrence}`, effect: "", scope: "auto", trigger: field.trigger, at: 0, count: 1, fieldOccurrence: entry.occurrence, raw: entry.value.trim(), rawOnly: true }, !enabled));
    }
  }
  if (!list.querySelector(".effect-chain-row")) list.innerHTML = '<div class="diagnostic-empty">当前 Effect 没有生成链</div>';
  const original = Object.fromEntries(effectChainFields.map((field) => [field.key, []]));
  for (const row of list.querySelectorAll(".effect-chain-row")) { const groups = original[effectChainKey(row)]; const occurrence = effectChainOccurrence(row); (groups[occurrence - 1] ??= []).push(row.querySelector('[data-chain-control="raw"]').value.trim()); }
  list.dataset.original = JSON.stringify(Object.fromEntries(Object.entries(original).map(([key, groups]) => [key, groups.map((items) => (items ?? []).filter(Boolean).join(","))])));
  $("effectChainAdd").disabled = !enabled;
  $("effectChainAddOccurrence").disabled = !enabled;
  $("effectChainDeleteSelected").disabled = !enabled;
}
function effectChainEdits(name) {
  const list = $("effectChainList"); if (list.querySelector('[data-chain-conflict="true"]')) throw new Error("同一链节点的原文和结构化值都已修改，请先选择保留一侧"); compactEffectChainOccurrences();
  const original = JSON.parse(list.dataset.original || "{}"); const grouped = Object.fromEntries(effectChainFields.map((field) => [field.key, []]));
  for (const row of list.querySelectorAll(".effect-chain-row")) { const raw = row.querySelector('[data-chain-control="raw"]').value.trim(); if (!raw && row.dataset.rawOnly !== "true") continue; const groups = grouped[effectChainKey(row)]; (groups[effectChainOccurrence(row) - 1] ??= []).push(row); }
  const edits = [];
  for (const field of effectChainFields) {
    const before = original[field.key] ?? []; const after = (grouped[field.key] ?? []).map((rows) => rows ?? []); const common = Math.min(before.length, after.length);
    for (let index = 0; index < common; index += 1) {
      const rows = after[index]; const raw = rows.map((row) => row.querySelector('[data-chain-control="raw"]').value.trim()).join(","); if (raw === before[index]) continue;
      if (rows.some((row) => row.dataset.rawDirty === "true" || row.dataset.rawOnly === "true")) edits.push({ op: "set", name, key: field.key, occurrence: index + 1, value: raw });
      else edits.push({ op: "chain", name, key: field.key, occurrence: index + 1, spawns: rows.map(effectChainSpawn) });
    }
    for (let index = before.length - 1; index >= after.length; index -= 1) edits.push({ op: "remove", name, key: field.key, occurrence: index + 1 });
    for (let index = common; index < after.length; index += 1) {
      const rows = after[index]; const raw = rows.map((row) => row.querySelector('[data-chain-control="raw"]').value.trim()).join(",");
      if (rows.some((row) => row.dataset.rawDirty === "true" || row.dataset.rawOnly === "true")) edits.push({ op: "set", name, key: field.key, occurrence: index + 1, value: raw });
      else edits.push({ op: "chain", name, key: field.key, occurrence: index + 1, spawns: rows.map(effectChainSpawn) });
    }
  }
  return edits;
}
function drawEffectAtlas(frameOverride) {
  const sprite = effectImageCanvas(state.selectedEffect); const canvas = $("effectAtlasCanvas"); const ctx = canvas.getContext("2d");
  if (!sprite) { ctx.clearRect(0, 0, canvas.width, canvas.height); return; }
  const frameWidth = Math.max(1, Math.trunc(Number($("effectAtlasFrameWidth").value) || sprite.frameWidth)); const frameHeight = Math.max(1, Math.trunc(Number($("effectAtlasFrameHeight").value) || sprite.frameHeight)); const columns = Math.max(1, Math.floor(sprite.source.width / frameWidth)); const rows = Math.max(1, Math.floor(sprite.source.height / frameHeight)); const total = Math.max(1, Math.min(Math.trunc(Number($("effectAtlasTotalFrames").value) || sprite.totalFrames), columns * rows));
  const frame = Math.max(0, Math.min(total - 1, Math.trunc(Number(frameOverride ?? $("effectAtlasFrame").value) || 0))); $("effectAtlasFrame").max = String(total - 1); $("effectAtlasFrame").value = String(frame); $("effectAtlasFrameValue").value = String(frame);
  canvas.width = sprite.source.width; canvas.height = sprite.source.height; ctx.imageSmoothingEnabled = false; ctx.drawImage(sprite.source, 0, 0);
  ctx.save(); ctx.strokeStyle = "rgba(59,214,194,.65)"; ctx.lineWidth = Math.max(1, Math.min(frameWidth, frameHeight) / 64); for (let x = frameWidth; x < canvas.width; x += frameWidth) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, canvas.height); ctx.stroke(); } for (let y = frameHeight; y < canvas.height; y += frameHeight) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(canvas.width, y); ctx.stroke(); }
  const rect = effectSpriteRect({ source: sprite.source, frameWidth, frameHeight, totalFrames: total }, frame); ctx.strokeStyle = "#e8b86a"; ctx.lineWidth = Math.max(2, ctx.lineWidth * 2); ctx.strokeRect(rect.sx + 1, rect.sy + 1, Math.max(1, rect.width - 2), Math.max(1, rect.height - 2)); const anchorY = Math.max(0, Math.min(1, Number($("effectAtlasAnchorY").value) || 0)); const anchor = rect.sy + rect.height * anchorY; ctx.strokeStyle = "#ef7f78"; ctx.beginPath(); ctx.moveTo(rect.sx, anchor); ctx.lineTo(rect.sx + rect.width, anchor); ctx.stroke(); ctx.fillStyle = "#ef7f78"; ctx.beginPath(); ctx.arc(rect.sx + rect.width / 2, anchor, Math.max(2, ctx.lineWidth), 0, Math.PI * 2); ctx.fill(); ctx.restore();
}
function renderEffectAtlas(definition, editable) {
  const sprite = effectImageCanvas(state.selectedEffect); $("applyEffectAtlas").disabled = !editable || !sprite;
  if (!sprite || !definition) { $("effectAtlasInfo").textContent = "未加载贴图"; $("effectAtlasRandomRange").textContent = "随机起始范围 —"; drawEffectAtlas(); return; }
  const frameWidth = Math.max(1, Math.trunc(effectDefinitionNumber(definition, "frameWidth", sprite.frameWidth))); const frameHeight = Math.max(1, Math.trunc(effectDefinitionNumber(definition, "frameHeight", sprite.frameHeight))); const columns = Math.max(1, Math.floor(sprite.source.width / frameWidth)); const rows = Math.max(1, Math.floor(sprite.source.height / frameHeight)); const total = Math.max(1, Math.min(Math.trunc(effectDefinitionNumber(definition, "totalFrames", sprite.totalFrames)), columns * rows)); const base = Math.trunc(effectDefinitionNumber(definition, "animateFrameStart", effectDefinitionNumber(definition, "frameIndex", 0))); const random = Math.max(0, Math.trunc(effectDefinitionNumber(definition, "frameIndexRandom", 0))); const randomAdd = Math.max(0, Math.trunc(effectDefinitionNumber(definition, "animateFrameStartRandomAdd", 0)));
  $("effectAtlasFrameWidth").value = String(frameWidth); $("effectAtlasFrameHeight").value = String(frameHeight); $("effectAtlasTotalFrames").value = String(total); $("effectAtlasAnchorY").value = String(effectDefinitionNumber(definition, "imageAnchorY", 0.5)); $("effectAtlasInfo").textContent = `${sprite.source.width}×${sprite.source.height} · ${columns}×${rows}`; $("effectAtlasRandomRange").textContent = `随机起始范围 ${Math.max(0, base - random)}–${Math.min(total - 1, base + random + randomAdd)}`; drawEffectAtlas(selectedEffectParticle()?.frame ?? base);
}
function renderEffectEditor() {
  if (editorSession("effect")?.draftDirty) return;
  renderEffectFieldControls();
  const definition = selectedEditableEffect();
  syncEffectDirectControls(definition);
  const editable = definition !== null;
  renderEffectRawFields(definition, editable);
  const createMode = !state.selectedEffect;
  renderEffectAtlas(definition, editable);
  renderEffectChainEditor(definition, editable || createMode);
  for (const node of effectFieldInputs()) node.disabled = !editable && !createMode;
  document.querySelectorAll("[data-effect-remove]").forEach((node) => { node.disabled = !editable && !createMode; });
  $("applyEffectFields").disabled = !editable;
  if (!editable) {
    if (createMode && $("effectPropertyGroups").dataset.effectName !== "__new__") { const empty = { raw: {} }; for (const spec of state.effectFieldSpecs) { const node = effectFieldInput(spec.key); if (node) setEffectField(node, spec, empty); } $("effectPropertyGroups").dataset.effectName = "__new__"; }
    $("effectEditStatus").textContent = /^BUILTIN:/iu.test(state.selectedEffect) ? "官方只读" : "未选择";
    return;
  }
  for (const spec of state.effectFieldSpecs) { const node = effectFieldInput(spec.key); if (node) setEffectField(node, spec, definition); }
  $("effectPropertyGroups").dataset.effectName = definition.name;
  $("effectEditStatus").textContent = state.effectOperations.length > 0 ? `${state.effectOperations.length} 项待审核` : "SYNCED";
}
function renderEffectCatalog(catalog, selected) {
  state.effectCatalog = Array.isArray(catalog) ? catalog : [];
  const available = state.effectCatalog.filter((item) => item.available !== false);
  state.selectedEffect = available.some((item) => (item.root ?? item.name) === selected) ? selected : available[0]?.root ?? available[0]?.name ?? "";
  const select = $("effectSelect");
  select.replaceChildren();
  if (state.effectCatalog.length === 0) select.append(new Option("单位没有效果", ""));
  for (const item of state.effectCatalog) {
    const source = item.source === "builtin" ? "官方" : item.source === "official" ? "公共定义" : item.source === "unresolved" ? "未解析" : "自定义";
    const option = new Option(`${source} · ${item.name}${item.available === false ? "（不可预览）" : ""}`, item.root ?? item.name);
    option.disabled = item.available === false;
    select.append(option);
  }
  select.value = state.selectedEffect;
  renderEffectReferences();
  renderEffectEditor();
  if (!editorSession("effect")?.draftDirty) renderEffectCode();
}
function renderEffectTimeline(result) {
  renderEffectTrace(result);
  const duration = effectTimelineDuration(result);
  state.animationDuration = duration;
  $("timelineScrubber").max = String(duration);
  $("timelineScrubber").disabled = false;
  const ruler = $("timelineRuler");
  ruler.replaceChildren();
  for (let index = 0; index <= 6; index += 1) { const marker = document.createElement("span"); marker.textContent = timelineMarkerLabel(duration, index); ruler.append(marker); }
  const tracks = $("timelineTracks");
  tracks.replaceChildren();
  const groups = new Map();
  for (const event of result?.events ?? []) {
    const events = groups.get(event.effect) ?? [];
    events.push(event);
    groups.set(event.effect, events);
  }
  if (groups.size === 0) { tracks.innerHTML = '<div class="diagnostic-empty">当前效果没有生成事件</div>'; setCurrentTime(0); return; }
  for (const [effect, events] of groups) {
    const row = document.createElement("div"); row.className = "timeline-track";
    const name = document.createElement("div"); name.className = "track-name"; name.textContent = effect;
    const line = document.createElement("div"); line.className = "track-line";
    for (const event of events) { const marker = document.createElement("i"); marker.className = "track-keyframe"; marker.style.left = `${Math.min(100, Math.max(0, Number(event.time) / duration * 100))}%`; marker.title = `${event.kind}${event.trigger ? ` · ${event.trigger}` : ""} · ${Number(event.time).toFixed(3)}s`; marker.tabIndex = 0; marker.addEventListener("click", () => setCurrentTime(event.time)); marker.addEventListener("keydown", (keyEvent) => { if (keyEvent.key === "Enter" || keyEvent.key === " ") setCurrentTime(event.time); }); line.append(marker); }
    row.append(name, line); tracks.append(row);
  }
  setCurrentTime(0);
}
function renderEffectTrace(result) {
  const list = $("effectTraceList");
  const events = result?.events ?? [];
  $("effectTraceCount").textContent = `${events.length} 事件`;
  list.replaceChildren();
  if (events.length === 0) { const empty = document.createElement("div"); empty.className = "diagnostic-empty"; empty.textContent = "当前效果没有执行事件"; list.append(empty); return; }
  const labels = { spawn: "生成", despawn: "结束", chain: "判定", diagnostic: "截断" };
  for (const event of events) {
    const row = document.createElement("button"); row.type = "button"; row.className = `effect-trace-row ${event.kind}`; row.style.setProperty("--trace-depth", String(Math.max(0, Number(event.depth) || 0)));
    const time = document.createElement("time"); time.textContent = `${Number(event.time).toFixed(3)}s`;
    const title = document.createElement("strong"); title.textContent = `${labels[event.kind] ?? event.kind} · ${event.effect}${event.instance === undefined ? "" : ` #${event.instance}`}`;
    const detail = document.createElement("small");
    const probability = event.chance === undefined ? "" : ` · 概率 ${event.chance}${event.roll === undefined ? "" : ` / roll ${Number(event.roll).toFixed(4)}`}`;
    detail.textContent = `${event.trigger ? `触发 ${event.trigger}` : "根节点"}${event.parent ? ` · 父节点 ${event.parent}${event.parentInstance === undefined ? "" : ` #${event.parentInstance}`}` : ""}${probability}${event.reason ? ` · ${event.reason}` : ""}`;
    row.append(time, title, detail); row.addEventListener("click", () => setCurrentTime(event.time)); list.append(row);
  }
}
function updateAnimationDocument(next, dirty = true) { state.animationPreviewDocument = null; state.animationDocument = next; pushHistory(next, dirty); renderComponentEditor(); }
function effectFormValues() {
  const values = {};
  for (const node of effectFieldInputs()) {
    const serialized = node.type === "checkbox" ? String(node.checked) : node.value;
    if (serialized === node.dataset.original || (node.type !== "checkbox" && serialized.trim().length === 0)) continue;
    values[node.dataset.effectKey] = node.type === "checkbox" ? node.checked : node.type === "number" ? Number(node.value) : node.value.trim();
  }
  return values;
}
function effectFormEdits(name) {
  const edits = [];
  for (const node of effectFieldInputs()) {
    const serialized = node.type === "checkbox" ? String(node.checked) : node.value;
    const remove = node.dataset.remove === "true" || (node.type !== "checkbox" && serialized.trim().length === 0 && node.dataset.rawOriginal !== "");
    const target = { name, key: node.dataset.effectKey, ...(node.dataset.occurrence ? { occurrence: Number(node.dataset.occurrence) } : {}) };
    if (remove) { if (node.dataset.occurrence) edits.push({ op: "remove", ...target }); continue; }
    if (serialized === node.dataset.original || (node.type !== "checkbox" && serialized.trim().length === 0)) continue;
    edits.push({ op: "set", ...target, value: node.type === "checkbox" ? node.checked : node.type === "number" ? Number(node.value) : node.value.trim() });
  }
  return rawFieldEdits(name, [...edits, ...effectChainEdits(name)]);
}
function effectEditRequest(value) { if (value === undefined) return {}; if (Array.isArray(value?.edits) || value?.edit !== undefined) return value; return { edit: value }; }
function createEffectRawRow(entry = { key: "", value: "", comment: "", occurrence: 0 }, index = -1, disabled = false) {
  const row = document.createElement("div"); row.className = "effect-raw-row"; row.dataset.rawIndex = String(index);
  const title = document.createElement("strong");
  const spec = state.effectFieldSpecs.find((spec) => spec.key.toLocaleLowerCase("en") === effectFieldIdentity(entry.key, state.effectFieldSpecs));
  title.textContent = index < 0 ? "新增原文字段" : `${spec ? spec.label : "未知字段"} · occurrence ${entry.occurrence}`;
  const keyLabel = document.createElement("label"); keyLabel.textContent = "字段名";
  const key = document.createElement("input"); key.value = entry.key; key.dataset.rawControl = "key"; key.disabled = disabled; keyLabel.append(key);
  const valueLabel = document.createElement("label"); valueLabel.textContent = "原文值";
  const value = document.createElement("input"); value.value = entry.value; value.dataset.rawControl = "value"; value.disabled = disabled; valueLabel.append(value);
  const removeLabel = document.createElement("label"); removeLabel.className = "effect-raw-remove";
  const remove = document.createElement("input"); remove.type = "checkbox"; remove.dataset.rawControl = "remove"; remove.disabled = disabled; removeLabel.append(remove, document.createTextNode("删除此项"));
  const detail = document.createElement("small"); detail.textContent = `${entry.comment ? `保留注释：${entry.comment.trim()} · ` : ""}${spec ? "原始拼写保留；只编辑这一条" : "不在字段清单中，保留原文；静态预览不保证执行"}`;
  for (const control of [key, value, remove]) control.addEventListener("input", () => { row.classList.toggle("remove", remove.checked); setUnsaved(true); });
  row.append(title, keyLabel, valueLabel, removeLabel, detail);
  if (spec?.type === "time") { const converted = document.createElement("output"); converted.className = "effect-time-value"; converted.textContent = effectTimeLabel(value.value); value.addEventListener("input", () => { converted.textContent = effectTimeLabel(value.value); }); row.append(converted); }
  return row;
}
function renderEffectRawFields(definition, editable) {
  const rows = effectRawRows(definition?.rawEntries ?? [], state.effectFieldSpecs);
  const list = $("effectRawList"); list.dataset.original = JSON.stringify(rows); list.replaceChildren();
  $("effectRawCount").textContent = `${rows.length} 项`;
  rows.forEach((entry, index) => list.append(createEffectRawRow(entry, index, !editable)));
  $("addEffectRawField").disabled = !editable;
}
function rawFieldEdits(name, formEdits) {
  const original = JSON.parse($("effectRawList").dataset.original || "[]");
  const changed = []; const additions = [];
  for (const row of $("effectRawList").querySelectorAll(".effect-raw-row")) {
    const value = { key: row.querySelector('[data-raw-control="key"]').value, value: row.querySelector('[data-raw-control="value"]').value, remove: row.querySelector('[data-raw-control="remove"]').checked };
    if (Number(row.dataset.rawIndex) < 0) additions.push(value); else changed[Number(row.dataset.rawIndex)] = value;
  }
  return effectRawEdits(name, original, changed, additions, state.effectFieldSpecs, formEdits);
}
function requestedEffectName(value) { if (value?.name) return value.name; if (value?.edit?.name) return value.edit.name; const edits = value?.edits ?? []; const rename = [...edits].reverse().find((item) => item.op === "rename" && item.newName); if (rename?.newName) return rename.newName; return edits.find((item) => item.op === "create")?.name; }
function runEffectEdit(edit) {
  const project = state.project ?? projectPath();
  const path = $("assetPath").value.trim();
  const selected = state.selectedEffect;
  const snippet = edit === undefined ? $("animationCode").value : undefined;
  const draftRevision = editorSession("effect", path, project)?.draftRevision;
  const step = { edit, snippet, selected };
  const current = () => state.project === project && $("assetPath").value.trim() === path && state.tool === "effects";
  const task = async () => {
    const session = editorSession("effect", path, project);
    if (!session || !project || !/\.(?:ini|template)$/iu.test(path)) { toast("请先读取单位 INI"); return false; }
    if (current()) { beginLatestRequest(state); $("effectEditStatus").textContent = "PARSING"; }
    try {
      const previous = effectSnapshot(session).updatedSource;
      const source = snippet === undefined ? previous : mergeEffectSectionSource(previous, selected, snippet);
      const data = await effectSessionCall(session, { action: "preview", source, sessionId: session.shared.session.id, expectedRevision: effectCandidate(session)?.confirmation.expectedRevision ?? session.shared.session.revision, ...effectEditRequest(edit) });
      const requestedName = requestedEffectName(edit) ?? /^\s*\[effect_([^\]]+)\]/iu.exec(snippet ?? "")?.[1] ?? selected;
      const snapshot = { ...data, selectedEffect: String(requestedName).replace(/^effect_/iu, ""), previewSteps: [...(effectCandidate(session)?.previewSteps ?? []), step] };
      session.history.commit(snapshot); session.failedStep = null; session.lastRequest = null; session.conflict = null;
      if (session.draftRevision === draftRevision) session.draftDirty = false;
      if (!current()) { refreshEditStatus(); return true; }
      applyEffectSnapshot({ ...snapshot, selectedEffect: state.selectedEffect === selected ? snapshot.selectedEffect : state.selectedEffect }, session);
      renderEffectCode();
      await runCurrent({ silent: true });
      if (current()) { renderEffectEditor(); refreshEditStatus(); }
      return true;
    } catch (error) {
      effectSessionError(session, error, step);
      return false;
    }
  };
  return enqueueEffectTask(task);
}
function draftOperations() {
  const sessions = [...editorSessions.values()].filter((session) => session.project === state.project);
  if (sessions.some((session) => session.draftDirty || effectCandidate(session) || session.conflict)) throw new Error("请先处理未确认或冲突的草稿");
  return sessions.flatMap((session) => session.shared?.operations ?? []);
}
function renderPlanDiff() {
  const select = $("planDiffPath");
  const files = state.lastPlan?.plan.metadata?.preflight?.files ?? [];
  const file = files.find((entry) => entry.path === select.value);
  $("planDiffText").textContent = !file ? "" : !Array.isArray(file.diff) ? `变更前 ${file.beforeHash ?? "—"}\n变更后 ${file.afterHash ?? "—"}` : file.diff.map((hunk) => [
    `@@ -${hunk.oldStartLine},${hunk.removed.length} +${hunk.newStartLine},${hunk.added.length} @@`,
    ...hunk.removed.map((line) => `- ${line.replace(/\r?\n$|\r$/u, "")}`),
    ...hunk.added.map((line) => `+ ${line.replace(/\r?\n$|\r$/u, "")}`),
  ].join("\n")).join("\n\n");
}
function renderPlanFiles() {
  const files = state.lastPlan?.plan.metadata?.preflight?.files ?? [];
  $("planFileReview").hidden = files.length === 0;
  $("planDiffPath").replaceChildren(...files.map(({ path }) => new Option(path, path)));
  renderPlanDiff();
}
function planSignature() {
  const sessions = [...editorSessions.values()].filter((session) => session.project === state.project && sessionDirty(session));
  return JSON.stringify([state.project, projectGeneration, state.planId, $("operationJson").value, sessions.map((session) => [session.kind, session.path, session.shared?.session?.id, session.shared?.session?.revision, session.draftRevision, Boolean(effectCandidate(session)), session.conflict ?? null]), state.attachments.map(({ uploadId, artifact, sha256, target, overwrite, included, pinnedHash }) => ({ uploadId, artifact, sha256, target, overwrite, included, pinnedHash }))]);
}
async function addEffectChangesToPlan() {
  if (effectCandidate(editorSession()) || editorSession()?.draftDirty) { toast("请先确认当前候选修改"); return; }
  if (state.effectOperations.length === 0) { toast("当前 Effect 代码没有可计划的属性变化"); return; }
  $("operationJson").value = "";
  setTool("plan");
  await runCurrent();
}
function addKeyframe() { const animation = selectedAnimationValue(); const track = selectedTrackValue(); if (!animation || !track) { toast("请先加载动画并选择轨道"); return; } const time = Math.round(animationSourceTime(animation, state.currentTime) * 1000) / 1000; const documentValue = JSON.parse(JSON.stringify(state.animationDocument)); const targetTrack = documentValue.animations.find((item) => item.name === animation.name)?.tracks.find((item) => trackKey(item) === state.selectedTrack); if (!targetTrack) { toast("目标轨道不存在"); return; } const values = localPose(track, time); const existingIndex = targetTrack.keyframes.findIndex((item) => item.time === time); if (existingIndex >= 0) { targetTrack.keyframes[existingIndex] = { ...targetTrack.keyframes[existingIndex], values }; state.selectedKeyframe = existingIndex; } else { targetTrack.keyframes.push({ time, values }); targetTrack.keyframes.sort((left, right) => left.time - right.time); state.selectedKeyframe = targetTrack.keyframes.findIndex((item) => item.time === time); } updateAnimationDocument(documentValue); scheduleAnimationSample(); }
function deleteKeyframe() { const animation = selectedAnimationValue(); if (!animation || state.selectedKeyframe < 0) { toast("请先选择关键帧"); return; } const documentValue = JSON.parse(JSON.stringify(state.animationDocument)); const targetTrack = documentValue.animations.find((item) => item.name === animation.name)?.tracks.find((item) => trackKey(item) === state.selectedTrack); if (!targetTrack || state.selectedKeyframe >= targetTrack.keyframes.length) { toast("关键帧不存在"); return; } targetTrack.keyframes.splice(state.selectedKeyframe, 1); state.selectedKeyframe = -1; updateAnimationDocument(documentValue); scheduleAnimationSample(); }
function applyKeyframe() { const animation = selectedAnimationValue(); if (!animation || state.selectedKeyframe < 0) { toast("请先选择关键帧"); return; } let values; try { values = JSON.parse($("keyframeValues").value); } catch { toast("关键帧值不是有效 JSON"); return; } if (typeof values !== "object" || values === null || Array.isArray(values)) { toast("关键帧值必须是对象"); return; } const parsedTime = Number($("keyframeTime").value); if (!Number.isFinite(parsedTime) || parsedTime < 0 || parsedTime > 1800) { toast("关键帧源码时间必须在 0 到 1800 秒之间"); return; } const time = Math.round(parsedTime * 1000) / 1000; const documentValue = JSON.parse(JSON.stringify(state.animationDocument)); const targetTrack = documentValue.animations.find((item) => item.name === animation.name)?.tracks.find((item) => trackKey(item) === state.selectedTrack); if (!targetTrack?.keyframes[state.selectedKeyframe]) { toast("关键帧不存在"); return; } targetTrack.keyframes[state.selectedKeyframe] = { ...targetTrack.keyframes[state.selectedKeyframe], time, values }; targetTrack.keyframes.sort((left, right) => left.time - right.time); state.selectedKeyframe = targetTrack.keyframes.findIndex((item) => item.time === time && JSON.stringify(item.values) === JSON.stringify(values)); updateAnimationDocument(documentValue); scheduleAnimationSample(); }
function projectPath() { return new URLSearchParams(location.search).get("project") ?? ""; }
function shellQuote(value) { return `'${String(value).replaceAll("'", "''")}'`; }
function updateCliCommand() {
  const project = (state.project ?? projectPath()) || "<project>";
  const path = $("assetPath")?.value.trim();
  const pathOption = path ? ` --path ${shellQuote(path)}` : state.tool === "plan" ? "" : " --path '<asset>'";
  const definition = state.tool === "transform" || state.tool === "plan" ? " --operations '<json-file>'" : "";
  const animationOption = (state.tool === "animate" || state.tool === "unit") && state.selectedAnimation ? ` --animation ${shellQuote(state.selectedAnimation)}` : "";
  const selectedSourceTime = Number($("keyframeTime")?.value); const timeOption = previewingWalk() ? ` --walk-time ${state.currentTime.toFixed(3)}${movementFlags()}` : state.tool === "animate" || state.tool === "unit" ? state.selectedKeyframe >= 0 && Number.isFinite(selectedSourceTime) ? ` --source-time ${selectedSourceTime.toFixed(3)}` : ` --play-time ${state.currentTime.toFixed(3)}` : "";
  const effectOption = state.tool === "effects" ? `${state.selectedEffect ? ` --root ${shellQuote(state.selectedEffect)}` : ""} --mode ${state.effectMode} --duration auto --scenario ${state.effectScenario}` : "";
  const pseudoOptions = state.tool === "pseudo-3d" ? pseudo3dController?.cliArgs() ?? "" : "";
  const hidden = state.tool === "unit" ? decalPreview().hiddenDecals : undefined;
  const decalFlags = hidden === true ? " --hide-decals" : (hidden ?? []).map(id => ` --hide-decal ${shellQuote(id)}`).join("");
  $("cliCommand").textContent = `rwmod project visual ${state.tool === "effects" ? "effect-preview" : state.tool} --project ${shellQuote(project)}${pathOption}${decalFlags}${animationOption}${timeOption}${effectOption}${definition}${pseudoOptions} --json`;
}
function setAgentChannelStatus(text, error = false) { const node = $("agentChannelStatus"); if (!node) return; node.textContent = text; node.classList.toggle("error", error); }
function setAgentPaused(paused) { state.agentPaused = Boolean(paused); const button = $("pauseAgentButton"); if (!button) return; button.textContent = state.agentPaused ? "恢复 agent 操作" : "暂停 agent 操作"; button.classList.toggle("paused", state.agentPaused); button.setAttribute("aria-pressed", String(state.agentPaused)); setAgentChannelStatus(state.agentPaused ? "CLI 已暂停" : "CLI 活动已连接", false); }
async function loadAgentControl() { try { const body = await fetch("/agent-control", { cache: "no-store" }).then((response) => response.json()); if (body.data?.paused !== undefined) setAgentPaused(body.data.paused); } catch { setAgentChannelStatus("CLI 控制不可用", true); } }
async function toggleAgentControl() { const button = $("pauseAgentButton"); const action = state.agentPaused ? "resume" : "pause"; button.disabled = true; try { const health = await fetch("/health", { cache: "no-store" }).then((response) => response.json()); const body = await fetch("/agent-control", { method: "POST", headers: { "content-type": "application/json", "x-rwmod-client": "ui" }, body: JSON.stringify({ serviceId: health.serviceId, action }) }).then((response) => response.json()); if (body.errors?.length || body.ok === false) throw new Error(body.errors?.[0]?.message ?? "agent 控制失败"); setAgentPaused(body.data?.paused === true); toast(action === "pause" ? "agent 操作已暂停" : "agent 操作已恢复"); } catch (error) { toast(error.message); } finally { button.disabled = false; } }
async function captureGuiSnapshot({ requestId, serviceId, label = "用户主动发送" } = {}) {
  const status = $("snapshotStatus");
  status.textContent = requestId ? "agent 正在读取当前窗口…" : "正在生成窗口截图…";
  const health = serviceId ? { serviceId } : await fetch("/health", { cache: "no-store" }).then((response) => response.json());
  try {
    const nativeBody = await fetch("/gui-window-snapshot", { method: "POST", headers: { "content-type": "application/json", "x-rwmod-client": "ui" }, body: JSON.stringify({ serviceId: health.serviceId, label }) }).then((response) => response.json());
    const snapshot = nativeBody?.data?.snapshot;
    if (nativeBody?.ok === true && snapshot?.width > 0 && snapshot?.height > 0) {
      status.textContent = `${new Date().toLocaleTimeString()} 已追加 ${snapshot.width} × ${snapshot.height} Windows 窗口截图`;
      return nativeBody.data;
    }
  } catch { /* 非 Windows 平台继续使用浏览器截图。 */ }
  await document.fonts?.ready;
  await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  const shell = document.querySelector(".app-shell");
  if (!(shell instanceof HTMLElement)) throw new Error("GUI 截图缺少应用容器");
  const width = Math.max(1, shell.clientWidth);
  const height = Math.max(1, shell.clientHeight);
  const canvas = await html2canvas(shell, { backgroundColor: "#111417", logging: false, scale: 1, width, height, windowWidth: width, windowHeight: height, scrollX: window.scrollX, scrollY: window.scrollY, useCORS: true, imageTimeout: 5_000 });
  const blob = await new Promise((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error("浏览器无法编码窗口截图")), "image/png"));
  const body = await fetch("/gui-snapshot", { method: "POST", headers: { "content-type": "application/json", "x-rwmod-client": "ui" }, body: JSON.stringify({ serviceId: health.serviceId, ...(requestId ? { requestId } : {}), label, width: canvas.width, height: canvas.height, mime: "image/png", data: bytesToBase64(new Uint8Array(await blob.arrayBuffer())) }) }).then((response) => response.json());
  if (!body.ok) throw new Error(body.errors?.[0]?.message ?? "窗口截图发送失败");
  status.textContent = `${new Date().toLocaleTimeString()} 已追加 ${canvas.width} × ${canvas.height} 截图`;
  return body.data;
}
async function sendGuiSnapshot() {
  const button = $("sendSnapshotButton");
  button.disabled = true;
  try { await captureGuiSnapshot(); toast("窗口截图已追加发送给 agent"); }
  catch (error) { $("snapshotStatus").textContent = "截图发送失败"; toast(error instanceof Error ? error.message : String(error)); }
  finally { button.disabled = false; }
}
function resetDecalPreview() {
  $("hideDecals").checked = false;
  $("hiddenDecalIds").value = "";
  $("hiddenDecalIds").disabled = false;
  state.motionReview = null;
  $("motionReviewStatus").textContent = "未生成";
}
function decalPreview() {
  if ($("hideDecals").checked) return { hiddenDecals: true };
  const ids = $("hiddenDecalIds").value.split(/[,，]/u).map(id => id.trim()).filter(Boolean);
  return ids.length ? { hiddenDecals: ids } : {};
}
$("decalControls").addEventListener("change", () => {
  updateCliCommand();
  state.motionReview = null;
  $("motionReviewStatus").textContent = "未生成";
  $("hiddenDecalIds").disabled = $("hideDecals").checked;
  if (state.tool === "unit") void runCurrent({ silent: true });
});
function motionReviewInput() {
  const path = $("assetPath").value.trim();
  const activeAnimation = state.animationSourcePath === path ? currentAnimationDocument() : null;
  const activeEffect = state.effectSourcePath === path;
  const kind = state.tool === "effects" ? "effect" : activeAnimation && previewingWalk() ? "walk" : "animation";
  return {
    project: state.project ?? projectPath(), path, kind, quality: $("motionReviewQuality").value,
    ...(kind === "effect" ? {} : decalPreview()),
    ...(kind === "walk" ? { motion: selectedMotion() } : {}),
    ...(kind === "animation" && activeAnimation && state.selectedAnimation ? { animation: state.selectedAnimation } : {}),
    ...(kind !== "effect" && activeAnimation ? { document: activeAnimation } : {}),
    ...(kind === "effect" && activeEffect && state.selectedEffect ? { root: state.selectedEffect } : {}),
    ...(kind === "effect" && activeEffect && state.effectSource !== null ? { effectSource: state.effectSource } : {}),
    ...(kind === "effect" && activeEffect && state.effectSeed !== null ? { seed: state.effectSeed } : {}),
    ...(kind === "effect" ? { scenario: state.effectScenario } : {}),
    ...(activeEffect && Object.keys(state.effectLogicBooleanOverrides).length > 0 ? { logicBooleanOverrides: state.effectLogicBooleanOverrides } : {}),
  };
}
function showMotionReview(data) {
  const image = data?.image; if (!image?.data) throw new Error("故事板没有返回 PNG");
  $("motionReviewImage").src = `data:${image.mime ?? "image/png"};base64,${image.data}`;
  $("motionReviewInfo").textContent = `${data.kind === "effect" ? "Effect" : data.kind === "walk" ? "移动预览" : "动画"} · ${data.frames} 帧 · ${Number(data.duration ?? 0).toFixed(3)}s · ${data.quality}`;
  $("motionReviewStatus").textContent = `${data.frames} 帧 · ${image.width} × ${image.height}`;
  const dialog = $("motionReviewDialog"); if (!dialog.open) dialog.showModal();
}
async function sendMotionReview(data = state.motionReview) {
  const image = data?.image; if (!image?.data) throw new Error("请先生成故事板");
  const health = await fetch("/health", { cache: "no-store" }).then((response) => response.json());
  if (data !== state.motionReview || health.projectRoot !== state.project || state.motionSignature !== JSON.stringify(motionReviewInput())) throw new Error("项目或预览参数已变化，请重新生成故事板");
  const body = await fetch("/gui-snapshot", { method: "POST", headers: { "content-type": "application/json", "x-rwmod-client": "ui" }, body: JSON.stringify({ serviceId: health.serviceId, label: `${data.kind === "effect" ? "Effect" : data.kind === "walk" ? "移动预览" : "动画"}完整故事板 · ${data.quality}`, width: image.width, height: image.height, mime: image.mime ?? "image/png", data: image.data }) }).then((response) => response.json());
  if (!body.ok) throw new Error(body.errors?.[0]?.message ?? "故事板发送失败");
  $("snapshotStatus").textContent = `${new Date().toLocaleTimeString()} 已追加 ${data.frames} 帧故事板`;
  toast("完整故事板已发送给 Agent");
}
async function generateMotionReview(send = false) {
  const generation = projectGeneration;
  const tool = state.tool;
  const input = motionReviewInput();
  const signature = JSON.stringify(input);
  state.motionReview = null;
  const buttons = [$("motionReviewGenerate"), $("motionReviewSend"), $("motionReviewDialogSend")]; buttons.forEach((button) => button.disabled = true); $("motionReviewStatus").textContent = "生成中…";
  try {
    const envelope = await call("motion-review", input);
    if (generation !== projectGeneration) return;
    if (tool !== state.tool || signature !== JSON.stringify(motionReviewInput()) || $("spriteWorkbench").open) { $("motionReviewStatus").textContent = "预览已变化，请重新生成"; return; }
    if (envelope?.ok === false) throw new Error(envelope.diagnostics?.[0]?.message ?? "故事板生成失败");
    state.motionSignature = signature;
    state.motionReview = envelope.data ?? envelope; showMotionReview(state.motionReview); if (send) await sendMotionReview(state.motionReview);
  } catch (error) { if (generation === projectGeneration) { $("motionReviewStatus").textContent = "生成失败"; toast(error instanceof Error ? error.message : String(error)); } }
  finally { buttons.forEach((button) => button.disabled = false); }
}
function bytesToBase64(bytes) { let binary = ""; for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length))); return btoa(binary); }
function fileMime(file) { if (file.type) return file.type; if (/\.rwanim\.json$/iu.test(file.name) || /\.json$/iu.test(file.name)) return "application/json"; const extension = file.name.toLocaleLowerCase(); if (extension.endsWith(".jpg") || extension.endsWith(".jpeg")) return "image/jpeg"; if (extension.endsWith(".webp")) return "image/webp"; if (extension.endsWith(".bmp")) return "image/bmp"; if (extension.endsWith(".glb")) return "model/gltf-binary"; if (extension.endsWith(".gltf")) return "model/gltf+json"; if (extension.endsWith(".obj")) return "text/plain"; if (extension.endsWith(".ogg")) return "audio/ogg"; if (extension.endsWith(".wav")) return "audio/wav"; if (/\.(?:ini|template|txt|csv)$/u.test(extension)) return "text/plain"; return "application/octet-stream"; }
const MAX_UPLOAD_FILE_BYTES = 191 * 1024 * 1024;
const MAX_UPLOAD_CACHE_BYTES = 512 * 1024 * 1024;
function targetPath(value) { const normalized = String(value ?? "").trim().replaceAll("\\", "/"); const parts = normalized.split("/"); if (!normalized || /^[A-Za-z]:\//u.test(normalized) || normalized.startsWith("/") || parts.some((part) => part === ".." || part === "." || part.length === 0) || parts.some((part, index) => part.toLocaleLowerCase() === ".rwmod" && parts[index + 1]?.toLocaleLowerCase() === "history")) throw new Error("目标路径必须是项目内相对路径，且不能位于 .rwmod/history"); return normalized; }
async function uploadFile(file, signal) {
  if (file.size > MAX_UPLOAD_FILE_BYTES) throw new Error("文件超过 191MiB 上传上限");
  const pendingBytes = state.attachments.reduce((sum, item) => sum + Number(item.bytes || 0), 0);
  if (pendingBytes + file.size > MAX_UPLOAD_CACHE_BYTES) throw new Error("本次上传缓存超过 512MiB 上限，请先提交计划或移除文件");
  const generation = projectGeneration;
  const project = state.project;
  const data = bytesToBase64(new Uint8Array(await file.arrayBuffer()));
  if (generation !== projectGeneration) throw new Error("项目已变化，请重新上传");
  const response = await fetch("/upload", { signal, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project, fileName: file.name, mime: fileMime(file), data }) });
  const body = await response.json();
  if (generation !== projectGeneration || project !== state.project) throw new Error("项目已变化，请重新上传");
  if (!body.ok) throw new Error(body.errors?.[0]?.message ?? body.error?.message ?? "文件上传失败");
  return body.data;
}
function attachmentArtifactName(name, index) { const clean = String(name).replaceAll("\\", "/").split("/").at(-1)?.replace(/[^\p{L}\p{N}._-]+/gu, "_") || `asset-${index + 1}.bin`; return `${crypto.randomUUID()}-${clean}`; }
function renderAttachments() { const list = $("attachmentList"); $("attachmentCount").textContent = String(state.attachments.length); list.replaceChildren(); if (state.attachments.length === 0) { const empty = document.createElement("div"); empty.className = "diagnostic-empty"; empty.textContent = "尚未添加文件"; list.append(empty); return; } for (const [index, item] of state.attachments.entries()) { const row = document.createElement("div"); row.className = `attachment-item ${item.included ? "added" : "pending"}`; const meta = document.createElement("div"); meta.className = "attachment-meta"; const name = document.createElement("strong"); name.className = "attachment-name"; name.textContent = item.fileName; const info = document.createElement("small"); info.className = "attachment-info"; info.textContent = `${item.mime} · ${item.bytes} B · ${item.included ? "已加入计划" : "待加入"}`; meta.append(name, info); const remove = document.createElement("button"); remove.className = "icon-button tiny"; remove.type = "button"; remove.title = "移除本次修改素材"; remove.textContent = "×"; remove.addEventListener("click", () => { state.attachments.splice(index, 1); renderAttachments(); markAttachmentsDirty(); }); const target = document.createElement("div"); target.className = "attachment-target"; const targetInput = document.createElement("input"); targetInput.value = item.target; targetInput.readOnly = Boolean(item.pinnedHash); targetInput.placeholder = "项目内目标路径，例如 assets/unit.png"; targetInput.addEventListener("input", () => { const raw = targetInput.value.trim(); try { item.target = raw.length === 0 ? "" : targetPath(raw); targetInput.setCustomValidity(""); } catch (error) { item.target = raw; targetInput.setCustomValidity(error.message); } item.included = item.target.length > 0 && targetInput.checkValidity(); row.classList.toggle("added", item.included); row.classList.toggle("pending", !item.included); info.textContent = `${item.mime} · ${item.bytes} B · ${item.included ? "已加入计划" : "待加入"}`; markAttachmentsDirty(); }); const overwrite = document.createElement("label"); overwrite.className = "attachment-overwrite"; const overwriteInput = document.createElement("input"); overwriteInput.type = "checkbox"; overwriteInput.checked = item.overwrite; overwriteInput.disabled = Boolean(item.pinnedHash); overwriteInput.addEventListener("change", () => { item.overwrite = overwriteInput.checked; markAttachmentsDirty(); }); overwrite.append(overwriteInput, document.createTextNode("覆盖")); target.append(targetInput, overwrite); row.append(meta, remove, target); list.append(row); } }
function attachmentOperations(attachments) { return attachments.map((item) => ({ kind: "replaceAsset", target: item.target, artifact: item.artifact, expectedHash: item.expectedHash ?? null, artifactHash: item.sha256, bytes: item.bytes, mime: item.mime, overwrite: item.overwrite, recipe: item.recipe ?? { source: "gui-upload", fileName: item.fileName } })); }
async function preparedAttachmentOperations(attachments, signature) {
  const targets = new Set();
  for (const item of attachments) {
    item.target = targetPath(item.target);
    const key = item.target.normalize("NFC").toLowerCase();
    if (targets.has(key)) throw new Error(`目标 ${item.target} 有重复附件，请移除其中一项`);
    targets.add(key);
    const params = new URLSearchParams({ path: item.target, project: state.project });
    const body = await fetch(`/project-asset-info?${params}`, { cache: "no-store" }).then(response => response.json());
    if (signature !== planSignature()) throw new Error("附件或项目已变化，请重新审核");
    if (!body.ok) throw new Error(body.errors?.[0]?.message ?? "无法检查目标素材");
    if (item.pinnedHash && (!body.data?.exists || body.data.sha256 !== item.pinnedHash)) throw new Error(`原素材 ${item.target} 已更改，请移除该附件并重新读取`);
    item.expectedHash = body.data?.exists ? body.data.sha256 : null;
    if (body.data?.exists && !item.overwrite) throw new Error(`目标 ${item.target} 已存在，请勾选覆盖`);
  }
  return attachmentOperations(attachments);
}
async function handlePickedFiles(event) {
  const files = [...(event.target.files ?? [])];
  const generation = projectGeneration;
  event.target.value = "";
  let effectImageTarget = "";
  for (const file of files) {
    if (generation !== projectGeneration) return;
    try {
      const uploaded = await uploadFile(file);
      const index = state.attachments.length;
      const fileName = file.name.replaceAll("\\", "/").split("/").at(-1) || `asset-${index + 1}`;
      const relativeName = String(file.webkitRelativePath ?? "").replaceAll("\\", "/").split("/").filter(Boolean);
      const projectName = relativeName.length > 1 ? relativeName.slice(1).join("/") : fileName;
      const target = `assets/visual/${state.planId}/${projectName}`;
      state.attachments.push({ fileName: file.name, uploadId: uploaded.uploadId, mime: uploaded.mime, bytes: uploaded.bytes, sha256: uploaded.sha256, artifact: `.rwmod/plans/${state.planId}/assets/${attachmentArtifactName(file.name, index)}`, target, expectedHash: null, overwrite: false, included: true });
      if (state.effectPickingFile && /^image\//u.test(uploaded.mime) && effectImageTarget.length === 0) {
        effectImageTarget = target;
        const bitmap = await createImageBitmap(file);
        if (generation !== projectGeneration) { bitmap.close?.(); return; }
        const source = document.createElement("canvas");
        source.width = bitmap.width;
        source.height = bitmap.height;
        source.getContext("2d").drawImage(bitmap, 0, 0);
        bitmap.close?.();
        state.effectUploadedImage = { target, source, frameWidth: source.width, frameHeight: source.height, totalFrames: 1 };
      }
      renderAttachments();
      markAttachmentsDirty();
    } catch (error) { toast(`${file.name}：${error.message}`); }
  }
  if (effectImageTarget.length > 0 && effectFieldInput("image")) effectFieldInput("image").value = effectImageTarget;
  state.effectPickingFile = false;
  if (files.length > 0) toast(`已添加 ${state.attachments.length} 个本次修改素材`);
}
function activityKey(event) { return `${event.id}:${event.phase}:${event.at}`; }
function addActivity(event) { if (!event?.id) return; const key = activityKey(event); state.activities = [...state.activities.filter((item) => activityKey(item) !== key), event].slice(-80); $("activityCount").textContent = String(state.activities.length); const list = $("activityList"); list.replaceChildren(); for (const item of [...state.activities].reverse()) { const row = document.createElement("div"); row.className = `activity-item ${item.source ?? ""} ${item.kind === "scan" ? "scan" : ""} ${item.status === "error" || item.phase === "error" ? "error" : ""}`; const source = document.createElement("strong"); source.className = "activity-source"; source.textContent = item.source === "agent" ? "CLI AGENT" : String(item.source ?? "SYSTEM").toUpperCase(); const detail = document.createElement("span"); detail.textContent = `${item.operation} · ${item.phase}${item.message ? ` · ${item.message}` : ""}`; const meta = document.createElement("small"); meta.textContent = item.durationMs === undefined ? item.at : `${item.at} · ${item.durationMs}ms`; row.append(source, detail, meta); list.append(row); } }
async function mirrorAnimationActivity(event) {
  const metadata = event?.details?.animationSession;
  if (event?.phase !== "finished" || !metadata?.id || typeof event.path !== "string" || state.mirroredActivityIds.has(event.id)) return;
  const session = editorSession("animation", event.path);
  if (!session || event.details.phase === "preview") { state.mirroredActivityIds.add(event.id); return; }
  if (session.shared?.session?.id === metadata.id && session.shared.session.revision >= metadata.revision) { state.mirroredActivityIds.add(event.id); return; }
  if (session.draftDirty) { session.conflict = `共享动画草稿已更新（r${metadata.revision}），本地输入已保留。`; state.mirroredActivityIds.add(event.id); refreshEditStatus(); return; }
  try {
    const data = await animationSessionCall(session, { action: "read" });
    session.shared = data; session.history = new AnimationHistory(data.document); session.baseline = JSON.stringify(data.originalDocument); session.conflict = null;
    if (editorSession() === session) { applyAnimationSnapshot(data, session); await runCurrent({ silent: true }); }
    state.mirroredActivityIds.add(event.id); refreshEditStatus();
  } catch (error) { animationSessionError(session, error); }
}
function mirrorSharedActivity(event) { return event?.details?.animationSession ? mirrorAnimationActivity(event) : mirrorAgentActivity(event); }
async function mirrorAgentActivity(event) {
  if (event?.details?.animationSession) return mirrorAnimationActivity(event);
  if (event?.phase !== "finished" || typeof event.path !== "string" || state.mirroredActivityIds.has(event.id)) return;
  const metadata = event.details?.effectSession;
  if (metadata?.id) {
    if (event.details.phase === "preview" && event.source !== "agent") return;
    return enqueueEffectTask(async () => {
      let session = editorSession("effect", event.path);
      if (!session && event.source === "agent") {
        if (state.tool !== "inspect") { state.mirroredActivityIds.add(event.id); return; }
        if (!discardPendingDraft() || !setTool("effects")) return;
        $("assetPath").value = event.path; await runCurrent({ silent: true });
        session = editorSession("effect", event.path);
      }
      if (!session) return;
      if (event.details.phase === "close") { session.conflict = "共享草稿已关闭，当前源码仍保留；可导出或载入共享版本。"; state.mirroredActivityIds.add(event.id); refreshEditStatus(); return; }
      if (session.shared?.session?.id === metadata.id && (session.shared.session.revision > metadata.revision || event.details.phase !== "preview" && session.shared.session.revision === metadata.revision)) { state.mirroredActivityIds.add(event.id); return; }
      const candidate = effectCandidate(session);
      const confirmingCandidate = event.details.phase === "commit" && candidate?.previewId === event.details.previewId;
      if (session.draftDirty || candidate && !confirmingCandidate) {
        session.conflict = `共享草稿或 Agent 候选已更新（r${metadata.revision}），本地候选和输入已保留。`;
        state.mirroredActivityIds.add(event.id); refreshEditStatus(); return;
      }
      try {
        const draftRevision = session.draftRevision;
        const data = await effectSessionCall(session, { action: "read", ...(event.details.phase === "preview" && event.details.previewId ? { previewId: event.details.previewId } : {}) });
        if (session.draftRevision !== draftRevision) { session.conflict = `共享草稿已更新（r${data.session.revision}），读取期间的新输入已保留。`; state.mirroredActivityIds.add(event.id); refreshEditStatus(); return; }
        const selectedEffect = requestedEffectName({ edits: data.edits }) ?? state.selectedEffect;
        if (data.phase === "preview") session.history.commit({ ...data, selectedEffect, previewSteps: [{ edit: { edits: data.edits } }] });
        else { session.shared = { ...data, selectedEffect }; session.history = new AnimationHistory(session.shared); session.baseline = data.originalSource; }
        session.conflict = null;
        if (editorSession() === session && state.tool === "effects") { applyEffectSnapshot({ ...effectSnapshot(session), selectedEffect }, session); renderEffectCode(); renderEffectEditor(); await runCurrent({ silent: true }); }
        state.mirroredActivityIds.add(event.id); refreshEditStatus();
      } catch (error) { if (event.details.phase === "preview" && error.code === "RWMOD_VISUAL_EFFECT_PREVIEW_EXPIRED") { state.mirroredActivityIds.add(event.id); return; } effectSessionError(session, error); }
    });
  }
  if (event.source !== "agent" || event.operation === "effect-edit" || event.operation === "effect-atlas") return;
  const tool = event.operation === "effect-preview" || event.operation === "effect-edit" || event.operation === "effects" || event.operation === "effect"
    ? "effects"
    : ["inspect", "unit", "animate", "segment", "extract", "team-color"].includes(event.operation) ? event.operation : null;
  if (tool === null || ((tool === "unit" || tool === "effects") && !/\.(?:ini|template)$/iu.test(event.path))) return;
  if (!discardPendingDraft() || !setTool(tool)) return;
  const project = state.project;
  $("assetPath").value = event.path;
  await runCurrent({ silent: true });
  if (state.project !== project || state.tool !== tool || $("assetPath").value.trim() !== event.path || $("operationStatus").textContent === "ERROR") return;
  state.mirroredActivityIds.add(event.id);
  toast(`GUI 已同步 CLI ${event.operation}`);
}
function selectAsset(path) {
  if (!discardPendingDraft()) return;
  if (/\.(?:glb|gltf|obj)$/iu.test(path)) {
    $("assetPath").value = path;
    setTool("pseudo-3d");
    updateCliCommand();
    void pseudo3dController?.useProjectModel(path);
    return;
  }
  if (state.tool === "pseudo-3d" && /\.(?:png|jpe?g|webp|bmp)$/iu.test(path)) {
    void pseudo3dController?.useProjectTexture(path);
    return;
  }
  $("assetPath").value = path;
  if (/\.rwanim\.json$/iu.test(path)) setTool("animate");
  else if (/\.(?:ini|template)$/iu.test(path) && state.tool !== "effects") setTool("unit");
  updateCliCommand();
  void runCurrent();
}
function renderScan(summary) { const changed = state.scan !== summary; state.scan = summary; const counts = summary?.counts ?? {}; $("scanCounts").textContent = `${counts.files ?? 0} 文件 / ${counts.assets ?? 0} 素材`; $("scanStatus").textContent = summary?.truncated ? "扫描已截断" : `已扫描 ${summary?.elapsedMs ?? 0}ms`; if (changed) { const assetPaths = new Set((summary?.assets ?? []).map((item) => String(item.path))); const effectAssets = $("effectAssetOptions"); effectAssets.replaceChildren(...(summary?.assets ?? []).filter((item) => /^image\//u.test(String(item.mime))).map((item) => { const option = document.createElement("option"); option.value = String(item.path); return option; })); const effectUnits = $("effectUnitSelect"); const unitPaths = [...(summary?.files ?? [])].filter((path) => /\.(?:ini|template)$/iu.test(path)).sort((left, right) => left.localeCompare(right, "zh-CN")); effectUnits.replaceChildren(new Option(unitPaths.length > 0 ? "从扫描结果选择单位 INI" : "扫描结果没有 INI", ""), ...unitPaths.slice(0, 5000).map((path) => new Option(path, path))); const currentPath = $("assetPath").value.trim(); effectUnits.value = unitPaths.includes(currentPath) ? currentPath : ""; state.scanEntries = [...(summary?.assets ?? []).map((item) => ({ path: String(item.path), dir: false, asset: true })), ...(summary?.directories ?? []).map((path) => ({ path, dir: true, asset: false })), ...(summary?.files ?? []).filter((path) => !assetPaths.has(path)).map((path) => ({ path, dir: false, asset: false }))]; } const filter = $("scanFilter").value.trim().toLocaleLowerCase(); const entries = (state.scanEntries ?? []).filter((item) => filter.length === 0 || item.path.toLocaleLowerCase().includes(filter)).slice(0, 300); const list = $("scanList"); list.replaceChildren(); if (entries.length === 0) { const empty = document.createElement("div"); empty.className = "diagnostic-empty"; empty.textContent = "没有匹配路径"; list.append(empty); return; } for (const item of entries) { const row = document.createElement("div"); row.className = `scan-item ${item.dir ? "dir" : ""} ${item.asset ? "asset" : ""}`; row.textContent = `${item.dir ? "▸ " : item.asset ? "◆ " : "  "}${item.path}`; if (!item.dir) { row.title = "点击选择并加载素材"; row.tabIndex = 0; row.addEventListener("click", () => selectAsset(item.path)); row.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); selectAsset(item.path); } }); } list.append(row); } }
async function quickScan(force = false) {
  if (!state.project) return;
  const project = state.project;
  const generation = projectGeneration;
  if (scanPending?.project === project && scanPending.generation === generation) return scanPending.promise;
  const task = (async () => {
    $("scanStatus").textContent = "扫描中…";
    try {
      const response = await fetch(`/project-scan${force ? "?refresh=1" : ""}`, { cache: "no-store" });
      const body = await response.json();
      if (!body.ok) throw new Error(body.errors?.[0]?.message ?? "扫描失败");
      if (state.project !== project || generation !== projectGeneration) return;
      state.pendingProjectChange = false;
      renderScan(body.data);
      if (force && state.tool !== "plan" && $("assetPath").value.trim()) {
        const kind = editorKind();
        const session = editorSession();
        if (kind && session && !sessionDirty(session)) editorSessions.delete(JSON.stringify([project, kind, session.path]));
        if (!session || !sessionDirty(session)) {
          state.animationDocument = null; state.animationSourcePath = null; state.effectSourcePath = null; state.effectSource = null;
          await runCurrent({ silent: true });
        }
      }
    } catch (error) { if (state.project === project && generation === projectGeneration) { $("scanStatus").textContent = "扫描失败"; toast(error.message); } }
  })();
  scanPending = { project, generation, promise: task };
  try { await task; } finally { if (scanPending?.promise === task) scanPending = null; }
}
async function connectProject() {
  const input = $("projectFolder");
  if (input.disabled) return;
  const project = input.value.trim();
  if (!project) { toast("请输入项目绝对路径"); input.focus(); return; }
  if (project === state.project) return quickScan(true);
  if (!discardPendingDraft()) return;
  if (state.attachments.length && !window.confirm("切换项目会移除当前素材附件，是否继续？源码草稿仍按项目保留。")) return;
  input.disabled = true;
  try {
    const response = await fetch("/project-control", { method: "POST", headers: { "content-type": "application/json", "x-rwmod-client": "ui" }, body: JSON.stringify({ project }) });
    const body = await response.json();
    if (!body.ok) throw new Error(body.errors?.[0]?.message ?? "项目连接失败");
    invalidateProjectView();
    state.planId = `visual-${crypto.randomUUID()}`;
    $("operationJson").value = $("assetPath").value = $("animationCode").value = "";
    resetDecalPreview();
    state.projectId = body.data.projectId;
    state.project = body.data.projectRoot;
    state.image = state.previewPath = state.unitFrame = null;
    $("previewCanvas").width = $("previewCanvas").width;
    $("canvasEmpty").style.display = "";
    $("imageMeta").textContent = "未加载素材";
    state.animationSourcePath = state.animationDocument = state.animationPreviewDocument = null;
    state.animationLayers = [];
    state.selectedTrack = state.selectedAnimation = state.selectedComponent = "";
    state.selectedKeyframe = -1;
    state.selectedKeyframes.clear();
    state.currentTime = 0;
    state.canMove = false;
    state.effectPickingFile = false;
    state.effectSourcePath = state.effectSource = state.effectOriginalSource = state.effectResult = state.effectUploadedImage = null;
    state.effectDefinitions = []; state.effectOperations = []; state.selectedEffect = "";
    state.effectImageCache.clear();
    input.value = state.project;
    $("projectLabel").textContent = state.project;
    state.scan = null; state.attachments = []; attachmentDirty = false;
    renderAttachments(); renderAnimationEditor(); renderComponentEditor(); refreshEditStatus();
    renderScan({ counts: { files: 0, assets: 0 }, files: [], directories: [], assets: [], truncated: false, elapsedMs: 0 });
    updateCliCommand();
    await quickScan(true);
    toast("项目已连接并完成扫描");
  } catch (error) { toast(error.message); } finally { input.disabled = false; }
}
async function pickProjectFolder() { const button = $("openProject"); const current = $("projectFolder").value.trim(); button.disabled = true; try { const response = await fetch("/folder-picker", { method: "POST", headers: { "content-type": "application/json", "x-rwmod-client": "ui" }, body: JSON.stringify({ ...(current.length === 0 ? {} : { initialPath: current }) }) }); const body = await response.json(); const code = body.errors?.[0]?.extensions?.code; if (code === "RWMOD_VISUAL_FOLDER_PICKER_UNSUPPORTED") { toast("当前系统不支持原生文件夹选择，请在输入框输入路径"); return; } if (!body.ok) throw new Error(body.errors?.[0]?.message ?? "无法打开文件夹选择器"); const selected = body.data?.selected === true ? body.data.path : null; if (typeof selected !== "string" || selected.length === 0) return; $("projectFolder").value = selected; await connectProject(); } catch (error) { toast(error instanceof Error ? error.message : String(error)); } finally { button.disabled = false; } }
async function loadActivities() { try { const body = await fetch("/activity", { cache: "no-store" }).then((response) => response.json()); for (const event of body.data?.events ?? []) { addActivity(event); if (event.details?.effectSession || event.details?.animationSession) state.mirrorQueue = state.mirrorQueue.then(() => mirrorSharedActivity(event)).catch((error) => toast(error.message)); } for (const [kind, items] of [["effect", body.data?.effectSessions ?? []], ["animation", body.data?.animationSessions ?? []]]) for (const item of items) { const event = { id: `shared:${kind}:${item.session.id}:${item.session.revision}`, source: "system", phase: "finished", path: item.path, details: { [kind === "effect" ? "effectSession" : "animationSession"]: item.session, phase: "sync" } }; state.mirrorQueue = state.mirrorQueue.then(() => mirrorSharedActivity(event)).catch((error) => toast(error.message)); } if (state.mirroredActivityIds.size > 512) state.mirroredActivityIds.delete(state.mirroredActivityIds.values().next().value); setAgentChannelStatus("CLI 活动已连接"); } catch { setAgentChannelStatus("CLI 待连接", true); } }
async function loadCapabilities() { try { const body = await fetch("/capabilities", { cache: "no-store" }).then((response) => response.json()); const operations = body.operations?.length ?? 0; $("capabilityLabel").textContent = `${operations} 项能力 / ${body.sharp ? "sharp" : "纯 JS"}`; setAgentChannelStatus("CLI 活动已连接"); } catch { $("capabilityLabel").textContent = "能力握手失败"; setAgentChannelStatus("CLI 不可用", true); } }
async function callRaw(operation, input, signal) { const response = await fetch("/graphql", { signal, method: "POST", headers: { "content-type": "application/json", "x-rwmod-client": "ui" }, body: JSON.stringify({ operation, input }) }); const body = await response.json(); if (body.errors?.length && !body.data) throw Object.assign(new Error(body.errors[0].message), { code: body.errors[0].extensions?.code, details: body.errors[0].extensions?.details }); const data = body.data; if (data && typeof data === "object") { const key = Object.keys(data)[0]; return key ? data[key] : data; } return body; }
async function call(operation, input) {
  if (operation !== "plan") return callRaw(operation, input);
  const signature = planSignature();
  const attachments = state.attachments.filter(item => item.included && item.target).map(item => ({ ...item }));
  const prepared = await preparedAttachmentOperations(attachments, signature);
  if (signature !== planSignature()) throw new Error("项目或草稿已变化，请重新审核");
  const operations = [...input.operations, ...prepared];
  const metadata = { ...input.metadata };
  if (operations.some(item => item?.kind === "replaceAsset" && item.overwrite === true)) {
    const explicitActions = Array.isArray(metadata.explicitActions) ? metadata.explicitActions.filter(item => typeof item === "string") : [];
    if (!explicitActions.includes("binaryOverwrite")) explicitActions.push("binaryOverwrite");
    metadata.explicitActions = explicitActions;
  }
  return callRaw(operation, { ...input, planId: state.planId, operations, metadata, attachments });
}
function scheduleAnimationSample() {
  if ((state.tool !== "animate" && state.tool !== "unit") || !$("assetPath").value.trim()) return;
  animationSamplePending = true;
  if (animationRenderPromise || state.sampleTimer !== null) return;
  state.sampleTimer = window.setTimeout(() => {
    state.sampleTimer = null; void runCurrent({ silent: true });
  }, 120);
}
async function runCurrent(options = {}) {
  if (!["animate", "unit"].includes(state.tool)) return runCurrentImpl(options);
  if (animationRenderPromise) { animationSamplePending = true; return animationRenderPromise; }
  animationSamplePending = false;
  const task = runCurrentImpl(options);
  animationRenderPromise = task;
  try { return await task; }
  finally { if (animationRenderPromise === task) animationRenderPromise = null; if (animationSamplePending) scheduleAnimationSample(); }
}
async function runCurrentImpl({ silent = false } = {}) {
  const requestId = beginLatestRequest(state);
  const requestedTool = state.tool;
  if (requestedTool === "plan") invalidatePlan();
  const generation = projectGeneration;
  let reviewedSignature;
  let path = $("assetPath").value.trim();
  if (requestedTool === "unit") state.unitFrame = null;
  const project = state.project ?? projectPath();
  const previousPath = state.tool === "effects" ? state.effectSourcePath : state.animationSourcePath;
  if (editorKind() && previousPath && path !== previousPath && !discardPendingDraft()) { $("assetPath").value = previousPath; return; }
  if ((requestedTool === "unit" || requestedTool === "animate") && previousPath && path !== previousPath) resetDecalPreview();
  if (!project) { toast("缺少项目文件夹路径"); return; }
  if (state.tool !== "effects") { state.effectResult = null; state.effectImageCache.clear(); stopEffectPlayback(); }
  if (state.tool === "pseudo-3d") {
    state.project = project;
    $("projectLabel").textContent = project;
    await pseudo3dController?.run();
    return;
  }
  if (state.tool !== "plan" && !path) { toast("请输入项目内素材路径"); return; }
  state.project = project;
  $("projectLabel").textContent = project;
  $("operationStatus").textContent = "RUNNING";
  try {
    const options = {
      alphaThreshold: Number($("alphaInput").value),
      mergeDistance: Number($("mergeInput").value),
      threshold: Number($("thresholdInput").value),
    };
    const input = { project, options, ...(path ? { path } : {}) };
    if (state.tool === "effects") {
      if (state.effectSourcePath !== path) {
        state.selectedEffect = "";
        state.effectSource = null;
        state.effectOriginalSource = null;
        state.effectDefinitions = [];
        state.effectOperations = [];
        state.effectLogicBooleanExpressions = [];
        state.effectLogicBooleanOverrides = {};
        state.effectSeed = null;
        const session = editorSession("effect", path, project);
        if (session) applyEffectSnapshot(effectSnapshot(session), session);
      }
      if (state.selectedEffect) input.effectRoot = state.selectedEffect;
      if (state.effectSource !== null) input.effectSource = state.effectSource;
      input.effectMode = state.effectMode;
      input.effectScenario = state.effectScenario;
      input.effectDuration = "auto";
      input.includeEffects = true;
      if (state.effectSeed !== null) input.effectSeed = state.effectSeed;
      if (Object.keys(state.effectLogicBooleanOverrides).length > 0) input.logicBooleanOverrides = state.effectLogicBooleanOverrides;
    }
    if (state.tool === "transform" || state.tool === "plan") {
      if (state.tool === "plan") {
        await Promise.all([effectEditQueue, animationEditQueue]);
        if (!isLatestRequest(state, requestId) || generation !== projectGeneration) return;
        if (state.pendingProjectChange) throw new Error("项目已变化，请刷新后重新审核");
      }
      const rawDefinition = $("operationJson").value.trim();
      const definition = rawDefinition ? JSON.parse(rawDefinition) : [];
      const property = state.tool === "transform" ? "steps" : "operations";
      let values = Array.isArray(definition) ? definition : definition?.[property];
      if (!Array.isArray(values)) throw new Error(`请提供数组或包含 ${property} 数组的对象`);
      const hasAttachment = state.tool === "plan" && state.attachments.some(item => item.included && item.target);
      if (state.tool === "plan") {
        values = [...values, ...draftOperations()];
        reviewedSignature = planSignature();
        input.metadata = { visualDrafts: [...editorSessions.values()].filter((session) => session.project === state.project && session.shared?.operations?.length).map((session) => ({ path: session.path, id: session.shared.session.id, revision: session.shared.session.revision, sourceHash: session.kind === "effect" ? session.shared.projectHash : session.shared.sourceHash })) };
        if (!Array.isArray(definition)) { input.intent = definition.intent; input.metadata = { ...definition.metadata, ...input.metadata }; }
      }
      if (values.length === 0 && !hasAttachment) {
        throw new Error(state.tool === "transform" ? "变换定义必须是非空 steps 数组" : "计划需要 operations 或本次修改素材");
      }
      if (state.tool === "transform") input.steps = values;
      else input.operations = values;
    }
    if (state.tool === "animate" || state.tool === "unit") {
      if (state.animationSourcePath !== path) {
        const session = editorSession("animation", path, project);
        state.animationPreviewDocument = null;
        state.animationLayers = [];
        state.selectedKeyframes.clear();
        state.canMove = false;
        state.motionIndex = 0;
        state.animationDocument = session?.draftDocument ?? session?.history.current ?? null;
        state.selectedAnimation = state.animationDocument?.animations?.[0]?.name ?? "";
        state.selectedTrack = ""; state.selectedKeyframe = -1; state.currentTime = 0;
        if (session) { state.animationSourcePath = path; $("animationCode").value = `${JSON.stringify(state.animationDocument, null, 2)}\n`; renderAnimationEditor(); }
      }
      if (state.selectedAnimation) input.animation = state.selectedAnimation;
      const selectedSourceTime = Number($("keyframeTime").value); if (previewingWalk()) { input.walkTime = state.currentTime; input.motion = selectedMotion(); } else if (state.selectedKeyframe >= 0 && Number.isFinite(selectedSourceTime)) input.sourceTime = selectedSourceTime; else input.playTime = state.currentTime;
      const editing = editorSession("animation", path, project);
      if (state.animationSourcePath === path && (state.animationPreviewDocument || editing?.draftDirty)) input.document = state.animationPreviewDocument ?? state.animationDocument;
    }
    if (state.tool === "unit") Object.assign(input, decalPreview());
    const operation = state.tool === "effects" ? "unit" : state.tool === "team-color" ? "team-color" : state.tool;
    const result = await call(operation, input);
    if (!isLatestRequest(state, requestId) || state.tool !== requestedTool || generation !== projectGeneration) return;
    if (requestedTool !== "plan" && path !== $("assetPath").value.trim()) return;
    const envelope = result?.ok === true ? result : result?.data?.ok === true ? result.data : result;
    if (state.tool === "effects" && state.effectSource === null) {
      const editResult = await call("effect-edit", { project, path, action: "read" });
      if (!isLatestRequest(state, requestId) || state.tool !== requestedTool || generation !== projectGeneration || path !== $("assetPath").value.trim()) return;
      const editEnvelope = editResult?.ok === true ? editResult : editResult?.data?.ok === true ? editResult.data : editResult;
      if (editEnvelope?.ok !== false) {
        if (!editEnvelope.data?.session) throw new Error("服务未启用共享草稿，请打开更新后的服务地址");
        const canonicalPath = editEnvelope.data.path;
        if (typeof canonicalPath === "string" && canonicalPath !== path) {
          path = canonicalPath; $("assetPath").value = path;
          const cached = editorSession("effect", path, project);
          if (cached) { applyEffectSnapshot(effectSnapshot(cached), cached); return runCurrent({ silent }); }
        }
        state.effectOriginalSource = editEnvelope.data.source;
        state.effectSource = editEnvelope.data.updatedSource;
        state.effectDefinitions = editEnvelope.data.effects ?? [];
        state.effectFieldSpecs = editEnvelope.data.fieldSpecs ?? state.effectFieldSpecs;
        state.effectOperations = editEnvelope.data.operations ?? [];
        state.effectSourcePath = path;
        startEditorSession("effect", path, { ...editEnvelope.data, selectedEffect: state.selectedEffect || editEnvelope.data.effects?.[0]?.name || "" }, project);
        $("sourceHash").textContent = editEnvelope.data.updatedHash ?? editEnvelope.data.sourceHash ?? "—";
        renderEffectCode();
        renderLogicBooleanOverrides();
        $("codeStatus").textContent = "SYNCED";
      }
    }
    const diagnostics = envelope?.diagnostics ?? [];
    $("diagnosticCount").textContent = diagnostics.length;
    renderDiagnostics($("diagnosticList"), diagnostics);
    $("warningBadge").textContent = String(envelope?.warnings?.length ?? 0);
    if (state.tool === "plan") {
      if (!envelope?.ok || !envelope.data?.plan) throw Object.assign(new Error(diagnostics[0]?.message ?? "审核未返回有效计划"), { diagnostics });
      if (reviewedSignature !== planSignature()) throw new Error("审核期间附件或草稿已变化，请重新审核");
      state.lastPlan = { plan: envelope.data.plan, signature: reviewedSignature };
      renderPlanFiles();
      $("changedFiles").textContent = String(envelope.data.plan.metadata?.preflight?.changedPaths?.length ?? 0);
      $("artifactCount").textContent = String(envelope.artifacts?.length ?? envelope.data?.artifacts?.length ?? 0);
    }
    let rendered = false;
    const image = envelope?.data?.image;
    if (image?.data) {
      state.image = decodeWire(image);
      if (requestedTool === "unit") state.unitFrame = { generation, path, image: state.image };
      drawImage(state.image);
      $("imageMeta").textContent = `${state.image.width} × ${state.image.height} px / RGBA`;
      rendered = true;
    }
    const firstFrame = envelope?.data?.frames?.[0]?.image;
    if (!rendered && firstFrame?.data) {
      state.image = decodeWire(firstFrame);
      drawImage(state.image);
      $("imageMeta").textContent = `${state.image.width} × ${state.image.height} px / RGBA`;
      rendered = true;
    }
    if (!rendered && envelope?.ok !== false && /\.(?:png|jpe?g|webp|bmp)$/iu.test(path)) {
      await drawProjectPreview(path, () => isLatestRequest(state, requestId) && state.tool === requestedTool);
      if (!isLatestRequest(state, requestId) || state.tool !== requestedTool || generation !== projectGeneration) return;
      $("imageMeta").textContent = "项目原图 / 浏览器解码";
      rendered = true;
    }
    if (envelope?.data?.width && !rendered) $("imageMeta").textContent = `${envelope.data.width} × ${envelope.data.height} px / RGBA`;
    const effectResult = envelope?.data?.effectPreview ?? envelope?.data?.effects;
    if (state.tool === "effects" && effectResult && Array.isArray(effectResult.particles)) {
      state.effectResult = { ...effectResult, effectImages: envelope?.data?.effectImages ?? {} };
      state.effectLogicBooleanExpressions = envelope?.data?.logicBooleanExpressions ?? [];
      state.effectSeed = effectResult.seed ?? state.effectSeed;
      renderEffectScenarios(envelope?.data?.effectScenarios, effectResult.scenario);
      $("effectSeedLabel").textContent = `seed ${String(state.effectSeed ?? "—")}`;
      state.effectImageCache.clear();
      state.effectTime = 0;
      state.effectSourcePath = path;
      renderEffectCatalog(envelope?.data?.effectCatalog, envelope?.data?.selectedEffect);
      $("effectParticleCount").textContent = `${effectResult.particles.length} 粒子`;
      const chainCount = (effectResult.events ?? []).filter((event) => event.parent || event.trigger).length;
      $("effectChainInfo").textContent = chainCount > 0 ? `连锁 ${chainCount} 次` : "无连锁";
      renderEffectSceneMetadata(effectResult);
      $("effectPreviewPanel").hidden = false;
      renderEffectTimeline(effectResult);
      renderLogicBooleanOverrides();
      const effectStep = Math.max(1 / 60, Number(effectResult.timeStep) || 1 / 60);
      $("effectPreviewStatus").textContent = `P ${state.animationDuration.toFixed(3)}s · S ${Number(effectResult.sourceDuration ?? state.animationDuration).toFixed(3)}s / ${Math.ceil(state.animationDuration / effectStep)} tick`;
      if (state.image) drawImage(state.image);
    } else if (state.tool === "effects") {
      state.effectResult = null;
      state.effectLogicBooleanExpressions = [];
      state.effectImageCache.clear();
      renderEffectCatalog(envelope?.data?.effectCatalog ?? [], null);
      renderEffectTimeline(null);
      renderEffectScenarios(envelope?.data?.effectScenarios, null);
      renderLogicBooleanOverrides();
      $("effectParticleCount").textContent = "0 粒子";
      $("effectSeedLabel").textContent = "seed —";
      $("effectPreviewStatus").textContent = "未加载效果";
      renderEffectSceneMetadata(null);
    }
    if ((state.tool === "animate" || state.tool === "unit") && (envelope?.data?.animations || envelope?.data?.document?.animations)) {
      const documentValue = envelope.data.document?.animations ? envelope.data.document : envelope.data;
      const canMove = state.tool === "unit" && envelope.data.unit?.canMove === true;
      const walkChanged = state.canMove !== canMove;
      state.canMove = canMove;
      state.animationLayers = envelope.data.layers ?? [];
      const usingLocalDocument = input.document !== undefined;
      if (!usingLocalDocument && (state.animationDocument === null || state.animationSourcePath !== path)) {
        state.selectedAnimation = documentValue.animations?.[0]?.name ?? "";
        state.selectedTrack = "";
        state.selectedKeyframe = -1;
        if (envelope.data.animationSession && !editorSession("animation", path, project)?.shared?.session) {
          const snapshot = await call("animation-edit", { project, path, action: "read" });
          if (!isLatestRequest(state, requestId) || generation !== projectGeneration || path !== $("assetPath").value.trim()) return;
          if (snapshot?.ok && snapshot.data?.session) startEditorSession("animation", path, snapshot.data, project);
        }
        updateAnimationDocument(documentValue, false);
      }
      state.animationSourcePath = path;
      if (walkChanged) renderAnimationEditor();
      const movement = envelope.data.movement;
      if (movement && $("movementStatus")) {
        const wet = movement.feet.filter(foot => foot.inWater).length;
        $("movementStatus").textContent = `位移 (${movement.x.toFixed(1)}, ${movement.y.toFixed(1)}) · 朝向 ${movement.rotation.toFixed(1)}° · 速度 ${movement.speed.toFixed(2)}${movement.feet.length ? " · 触水 " + wet + "/" + movement.feet.length : ""}`;
      }
      renderComponentEditor();
      const returnedPlayTime = Number(envelope.data?.playTime); if (!animationSamplePending) setCurrentTime(Number.isFinite(returnedPlayTime) ? returnedPlayTime : typeof input.playTime === "number" ? input.playTime : state.currentTime);
      updateCliCommand();
    }
    $("operationStatus").textContent = envelope?.ok === false ? "ERROR" : "DONE";
    refreshEditStatus();
    if (!silent) toast(envelope?.ok === false ? "操作返回诊断" : state.tool === "effects" ? "效果目录已加载" : state.tool === "unit" && rendered ? "单位已加载" : rendered ? "素材已加载" : "操作完成");
  } catch (error) {
    if (!isLatestRequest(state, requestId) || state.tool !== requestedTool || generation !== projectGeneration) return;
    $("operationStatus").textContent = "ERROR";
    if (requestedTool === "plan") {
      invalidatePlan();
      const diagnostics = error.diagnostics?.length ? error.diagnostics : [{ severity: "error", code: error.code ?? "RWMOD_VISUAL_PLAN_REJECTED", message: error.message }];
      $("diagnosticCount").textContent = String(diagnostics.length);
      renderDiagnostics($("diagnosticList"), diagnostics);
    }
    toast(error.message);
  }
}
async function exportPlan() { try { if (!state.lastPlan || state.lastPlan.signature !== planSignature() || state.pendingProjectChange) throw new Error("请审核当前项目和草稿后再导出"); const reviewed = state.lastPlan; const result = await fetch("/project-review-state", { cache: "no-store" }).then((response) => response.json()); if (!result.ok || reviewed !== state.lastPlan || reviewed.signature !== planSignature() || result.data.projectHash !== reviewed.plan.baseProjectHash || result.data.projectId !== reviewed.plan.projectId) throw new Error("审核基线已变化，请重新审核"); const value = reviewed.plan; const blob = new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: "application/json" }); const url = URL.createObjectURL(blob); const anchor = document.createElement("a"); anchor.href = url; anchor.download = "rwmod-visual-plan.json"; anchor.click(); URL.revokeObjectURL(url); toast("计划已导出"); } catch (error) { toast(`无法导出计划：${error.message}`); } }
function stopEffectPlayback() { state.effectPlaying = false; cancelAnimationFrame(state.effectTimer); state.effectTimer = null; $("effectPlay").textContent = "▶"; }
function effectPlaybackTick() { if (!state.effectPlaying || !state.effectResult) return; const duration = effectTimelineDuration(state.effectResult); const elapsed = (performance.now() - state.effectStartedAt) / 1000; const requested = state.effectOffset + elapsed; const mode = state.effectMode; if (mode === "play" || mode === "replay") { if (requested >= duration) { state.effectTime = duration; state.currentTime = duration; drawImage(state.image); stopEffectPlayback(); return; } state.effectTime = requested; } else if (mode === "chain") { const chainDuration = Math.max(duration, Number(state.effectResult.chainDuration) || duration); state.effectTime = requested >= chainDuration ? (requested % chainDuration) : requested; } else { state.effectTime = requested % duration; } state.currentTime = Math.min(state.animationDuration || duration, state.effectTime); $("timelineScrubber").value = String(state.currentTime); $("timelineTime").textContent = timeLabel(state.currentTime); drawImage(state.image); state.effectTimer = requestAnimationFrame(effectPlaybackTick); }
function startEffectPlayback(mode = state.effectMode, reset = false) { if (!state.effectResult) { toast("请先选择 INI 并读取效果"); return; } state.effectMode = mode; $("effectMode").value = mode; if (reset) state.effectTime = 0; state.effectOffset = state.effectTime; state.effectStartedAt = performance.now(); state.effectPlaying = true; $("effectPlay").textContent = "Ⅱ"; cancelAnimationFrame(state.effectTimer); effectPlaybackTick(); updateCliCommand(); }
function stopPlayback() { state.playing = false; cancelAnimationFrame(state.timer); state.timer = null; stopEffectPlayback(); $("playButton").textContent = "▶"; $("playButton").setAttribute("aria-label", "播放"); }
function tick() { if (!state.playing) return; const elapsed = (performance.now() - state.startedAt) / 1000 * Math.max(0.01, Number($("speedRange").value) || 1); const duration = state.animationDuration; const animation = selectedAnimationValue(); if ((!previewingWalk() && (!animation || animationTiming(animation).paused)) || duration <= 0.001) { setCurrentTime(0); stopPlayback(); return; } const requested = state.playOffset + elapsed; const loop = animation?.loop !== false; if (!loop && requested >= duration) { setCurrentTime(duration); scheduleAnimationSample(); stopPlayback(); return; } setCurrentTime(loop ? requested % duration : requested); scheduleAnimationSample(); state.timer = requestAnimationFrame(tick); }
const spriteWorkbench = createSpriteWorkbench({
  call: callRaw, decodeWire, bytesToBase64, targetPath, toast, maxUploadBytes: MAX_UPLOAD_FILE_BYTES,
  context: () => ({
    project: state.project ?? projectPath(), generation: projectGeneration, path: $("assetPath").value.trim(),
    assets: state.scan?.assets ?? [],
    unit: state.tool === "unit" && state.unitFrame?.generation === projectGeneration &&
      state.unitFrame.path === $("assetPath").value.trim() && !animationRenderPromise && !animationSamplePending ? state.unitFrame : null,
  }),
  stage: async (file, target, recipe, pin) => {
    if (state.attachments.some(item => item.included && item.target.toLowerCase() === target.toLowerCase())) {
      throw new Error("此目标已有计划附件，请先移除旧附件再替换");
    }
    if (!discardPendingDraft()) return;
    await addGeneratedAttachment(file, target, recipe, pin);
    $("spriteWorkbench").close();
    if (setTool("plan")) await runCurrent();
  },
});
pseudo3dController = createPseudo3dController({
  call: callRaw,
  uploadFile,
  addAttachment: addGeneratedAttachment,
  assetUrl: projectAssetUrl,
  project: () => state.project ?? projectPath(),
  path: () => $("assetPath").value.trim(),
  planId: () => state.planId,
  toast,
  setOperationStatus: (value) => { $("operationStatus").textContent = value; },
  resetInspector: () => document.querySelector(".inspector-column")?.scrollTo(0, 0),
  updateCli: updateCliCommand,
});
document.querySelectorAll(".tool-button").forEach((node) => node.addEventListener("click", () => setTool(node.dataset.tool)));
$("loadAsset").addEventListener("click", runCurrent); $("runOperation").addEventListener("click", runCurrent); $("scanButton").addEventListener("click", () => quickScan(true)); $("scanFilter").addEventListener("input", () => state.scan && renderScan(state.scan)); $("refreshButton").addEventListener("click", () => quickScan(true)); $("zoomOut").addEventListener("click", () => setZoom(state.zoom / 1.25)); $("zoomIn").addEventListener("click", () => setZoom(state.zoom * 1.25)); $("fitButton").addEventListener("click", () => { if (state.tool === "pseudo-3d") pseudo3dController?.resetView(); else { setZoom(1); if (state.image) drawImage(state.image); else if (state.previewPath) void drawProjectPreview(state.previewPath); } }); $("openProject").addEventListener("click", () => { void pickProjectFolder(); }); $("projectFolder").addEventListener("keydown", (event) => { if (event.key === "Enter") void connectProject(); }); $("exportButton").addEventListener("click", exportPlan); $("planDiffPath").addEventListener("change", renderPlanDiff);
$("undoButton").addEventListener("click", () => { restoreHistory(-1); scheduleAnimationSample(); }); $("redoButton").addEventListener("click", () => { restoreHistory(1); scheduleAnimationSample(); }); $("applyCode").addEventListener("click", () => { if (state.tool === "effects") { void runEffectEdit(); return; } try { const value = JSON.parse($("animationCode").value); if (value.schemaVersion !== "1.0.0" || !Array.isArray(value.animations)) throw new Error("动画文档 schemaVersion/animations 无效"); state.selectedAnimation = value.animations[0]?.name ?? ""; state.selectedTrack = ""; state.selectedKeyframe = -1; updateAnimationDocument(value); updateCliCommand(); scheduleAnimationSample(); toast("动画代码已解析"); } catch (error) { $("codeStatus").textContent = "ERROR"; toast(error.message); } }); $("copyCode").addEventListener("click", async () => { try { await navigator.clipboard.writeText($("animationCode").value); toast("已复制代码"); } catch { toast("剪贴板不可用"); } }); $("animationCode").addEventListener("input", () => { setUnsaved(true); if (state.tool === "effects") { $("codeStatus").textContent = "DIRTY"; $("effectEditStatus").textContent = "代码待解析"; } });
$("animationSelect").addEventListener("change", () => { stopPlayback(); beginLatestRequest(state); state.motionIndex = Number($("animationSelect").selectedOptions[0]?.dataset.motion ?? 0); state.selectedAnimation = $("animationSelect").value; state.selectedTrack = ""; state.selectedKeyframe = -1; state.selectedKeyframes.clear(); state.currentTime = 0; renderAnimationEditor(); renderComponentEditor(); updateCliCommand(); scheduleAnimationSample(); });
$("trackSelect").addEventListener("change", () => { state.selectedTrack = $("trackSelect").value; state.selectedKeyframe = -1; state.selectedKeyframes.clear(); const track = selectedTrackValue(); const component = animationComponents(state.animationDocument).find((item) => `${item.kind}:${item.objectId ?? ""}` === trackKey(track ?? {})); if (component) state.selectedComponent = component.id; renderAnimationEditor(); renderComponentEditor(); updateCliCommand(); scheduleAnimationSample(); });
$("timelineScrubber").addEventListener("input", () => { stopPlayback(); beginLatestRequest(state); state.selectedKeyframe = -1; setCurrentTime($("timelineScrubber").value); updateCliCommand(); scheduleAnimationSample(); });
$("addKeyframe").addEventListener("click", addKeyframe); $("deleteKeyframe").addEventListener("click", deleteKeyframe); $("applyKeyframe").addEventListener("click", applyKeyframe);
$("addTrack").addEventListener("click", createSelectedTrack); $("removeTrack").addEventListener("click", removeSelectedTrack); $("moveKeyframes").addEventListener("click", () => updateSelectedKeyframes(false)); $("removeKeyframes").addEventListener("click", () => updateSelectedKeyframes(true));
$("keyframeTime").addEventListener("input", () => { const sourceTime = Number($("keyframeTime").value); const animation = selectedAnimationValue(); if (animation && Number.isFinite(sourceTime)) { renderKeyframeTimeDomain(animation, sourceTime); setCurrentTime(animationPlayTimes(animation, sourceTime)[0] ?? 0); updateCliCommand(); scheduleAnimationSample(); } });
$("retryAnimationEdit").addEventListener("click", () => { const session = editorSession("animation"); if (session) void enqueueAnimationTask(() => retryAnimationEdit(session)); });
$("readSharedAnimation").addEventListener("click", () => { const session = editorSession("animation"); if (session) void enqueueAnimationTask(() => readSharedAnimation(session, true)); });
for (const id of ["componentX", "componentY", "componentRotation", "componentScaleX", "componentScaleY"]) $(id).addEventListener("input", previewComponentValues);
$("componentCoordinateMode").addEventListener("change", () => { state.animationPreviewDocument = null; renderComponentEditor(); scheduleAnimationSample(); });
$("applyComponent").addEventListener("click", applyComponentValues);
$("cancelComponent").addEventListener("click", () => { state.animationPreviewDocument = null; renderComponentEditor(); void runCurrent({ silent: true }); });
$("playButton").addEventListener("click", () => { if (state.playing) { stopPlayback(); return; } state.playing = true; state.playOffset = state.currentTime; state.startedAt = performance.now(); $("playButton").textContent = "Ⅱ"; $("playButton").setAttribute("aria-label", "暂停"); cancelAnimationFrame(state.timer); tick(); }); $("stopButton").addEventListener("click", () => { stopPlayback(); state.playOffset = 0; setCurrentTime(0); scheduleAnimationSample(); updateCliCommand(); });
$("effectGenerate").addEventListener("click", () => { void runCurrent(); }); $("effectSelect").addEventListener("change", () => { if (!discardPendingDraft()) { $("effectSelect").value = state.selectedEffect; return; } stopEffectPlayback(); state.selectedEffect = $("effectSelect").value; state.effectTime = 0; state.currentTime = 0; renderEffectReferences(); renderEffectEditor(); renderEffectCode(); updateCliCommand(); void runCurrent({ silent: true }); }); $("effectMode").addEventListener("change", () => { state.effectMode = $("effectMode").value; updateCliCommand(); }); $("effectPlay").addEventListener("click", () => { if (state.effectPlaying) stopEffectPlayback(); else startEffectPlayback(state.effectMode); }); $("effectReplay").addEventListener("click", () => startEffectPlayback("replay", true)); $("effectLoop").addEventListener("click", () => startEffectPlayback("loop", true)); $("effectChain").addEventListener("click", () => startEffectPlayback("chain", true)); $("applyEffectFields").addEventListener("click", () => { const definition = selectedEditableEffect(); if (definition) { try { void runEffectEdit({ edits: effectFormEdits(definition.name) }); } catch (error) { toast(error.message); $("effectEditStatus").textContent = "字段输入冲突"; } } }); $("createEffect").addEventListener("click", () => { const name = $("newEffectName").value.trim(); if (!name) { toast("请输入新效果名称"); return; } void runEffectEdit({ edits: [{ op: "create", name, values: effectFormValues() }, ...effectChainEdits(name)] }); }); $("effectChainAdd").addEventListener("click", () => { $("effectChainList").querySelector(".diagnostic-empty")?.remove(); $("effectChainList").append(createEffectChainRow({ effect: "", scope: "auto", trigger: "create", at: 0, count: 1, fieldOccurrence: nextEffectChainOccurrence("create") })); setUnsaved(true); }); $("effectChainAddOccurrence").addEventListener("click", () => { $("effectChainList").querySelector(".diagnostic-empty")?.remove(); $("effectChainList").append(createEffectChainRow({ effect: "", scope: "auto", trigger: "create", at: 0, count: 1, fieldOccurrence: nextEffectChainOccurrence("create", true) })); setUnsaved(true); }); $("effectChainDeleteSelected").addEventListener("click", () => { const selectedRows = [...$("effectChainList").querySelectorAll(".effect-chain-row")].filter((row) => row.querySelector(".effect-chain-select")?.checked); if (selectedRows.length === 0) { toast("请先选择要删除的链节点"); return; } selectedRows.forEach((row) => row.remove()); compactEffectChainOccurrences(); if (!$("effectChainList").querySelector(".effect-chain-row")) $("effectChainList").innerHTML = '<div class="diagnostic-empty">当前 Effect 没有生成链</div>'; setUnsaved(true); }); $("effectAddFile").addEventListener("click", () => { state.effectPickingFile = true; $("filePicker").click(); }); $("addEffectPlan").addEventListener("click", () => { void addEffectChangesToPlan(); });
$("effectTeamColor").addEventListener("input", () => { if (state.image) drawImage(state.image); }); $("effectReseed").addEventListener("click", () => { state.effectSeed = crypto.getRandomValues(new Uint32Array(1))[0]; void runCurrent({ silent: true }); });
$("effectShowUnitImage").addEventListener("change", () => { if (state.image) drawImage(state.image); });
$("addEffectRawField").addEventListener("click", () => { $("effectRawList").append(createEffectRawRow()); setUnsaved(true); });
$("effectShowHandles").addEventListener("change", () => { $("effectCanvasTools").hidden = !$("effectShowHandles").checked || state.tool !== "effects"; if (state.image) drawImage(state.image); });
for (const id of Object.values(effectDirectInputIds)) $(id).addEventListener("input", () => { const values = readEffectDirectControls(); if (!values) return; state.effectDirectDraft = values; setUnsaved(true); $("effectCanvasReadout").textContent = "即时预览 · ✓ 应用到源码"; if (state.image) drawImage(state.image); });
$("effectDirectApply").addEventListener("click", () => { const definition = selectedEditableEffect(); const edits = directDraftEdits(definition); if (edits.length === 0) { toast("即时数值没有变化"); return; } void runEffectEdit({ edits }); });
$("confirmEffectEdit").addEventListener("click", () => { const session = editorSession("effect"); if (session) void enqueueEffectTask(() => applyEffectSessionAction(session, "commit")); });
$("cancelEffectEdit").addEventListener("click", () => { const session = editorSession("effect"); if (session) void enqueueEffectTask(() => readSharedEffect(session, true)); });
$("readSharedEffect").addEventListener("click", () => { const session = editorSession("effect"); if (session) void enqueueEffectTask(() => readSharedEffect(session, true)); });
$("retryEffectEdit").addEventListener("click", () => { const session = editorSession("effect"); if (session) void enqueueEffectTask(() => rebaseEffectPreview(session)); });
$("reloadEffectSession").addEventListener("click", () => { const session = editorSession("effect"); if (session && window.confirm("丢弃此文件的共享草稿并重新读取磁盘？其它客户端也会收到更新。")) void enqueueEffectTask(() => applyEffectSessionAction(session, "reload")); });
$("closeEffectSession").addEventListener("click", () => { const session = editorSession("effect"); if (session && window.confirm("关闭此文件的共享草稿？未导出的共享修改会被丢弃。")) void enqueueEffectTask(() => applyEffectSessionAction(session, "close")); });
$("effectScenario").addEventListener("change", () => { state.effectScenario = $("effectScenario").value; renderEffectScenarios([], { id: state.effectScenario, assumptions: [$("effectScenario").selectedOptions[0]?.textContent ?? state.effectScenario] }); updateCliCommand(); void runCurrent({ silent: true }); });
$("effectAtlasFrame").addEventListener("input", () => drawEffectAtlas());
for (const id of ["effectAtlasFrameWidth", "effectAtlasFrameHeight", "effectAtlasTotalFrames", "effectAtlasAnchorY"]) $(id).addEventListener("input", () => { drawEffectAtlas(); setUnsaved(true); });
$("applyEffectAtlas").addEventListener("click", () => { const definition = selectedEditableEffect(); if (!definition) return; void runEffectEdit({ edits: [{ op: "set", name: definition.name, key: "frameWidth", value: Math.max(1, Math.trunc(Number($("effectAtlasFrameWidth").value) || 1)) }, { op: "set", name: definition.name, key: "frameHeight", value: Math.max(1, Math.trunc(Number($("effectAtlasFrameHeight").value) || 1)) }, { op: "set", name: definition.name, key: "totalFrames", value: Math.max(1, Math.trunc(Number($("effectAtlasTotalFrames").value) || 1)) }, { op: "set", name: definition.name, key: "imageAnchorY", value: Math.max(0, Math.min(1, Number($("effectAtlasAnchorY").value) || 0)) }] }); });
document.querySelectorAll("[data-effect-manipulation]").forEach((button) => button.addEventListener("click", () => { state.effectManipulationMode = button.dataset.effectManipulation; document.querySelectorAll("[data-effect-manipulation]").forEach((item) => item.classList.toggle("active", item === button)); $("effectCanvasReadout").textContent = `${button.textContent}模式 · 拖动 Canvas 控点`; if (state.image) drawImage(state.image); }));
function effectPointerPoint(event) { const rect = $("previewCanvas").getBoundingClientRect(); return { x: event.clientX - rect.left, y: event.clientY - rect.top }; }
$("previewCanvas").addEventListener("pointerdown", (event) => {
  const definition = selectedEditableEffect(); const particle = selectedEffectParticle(); const metrics = effectCanvasMetrics(); if (state.tool !== "effects" || !$("effectShowHandles").checked || !definition || !particle || !metrics) return;
  const point = effectPointerPoint(event); const center = { x: metrics.originX + Number(particle.x ?? 0) * metrics.scale, y: metrics.originY - (Number(particle.y ?? 0) + Number(particle.height ?? 0)) * metrics.scale };
  state.effectDrag = { mode: state.effectManipulationMode, name: definition.name, start: point, center, distance: Math.max(1, Math.hypot(point.x - center.x, point.y - center.y)), scale: metrics.scale, values: { ...state.effectDirectDraft } };
  $("previewCanvas").setPointerCapture(event.pointerId); event.preventDefault();
});
$("previewCanvas").addEventListener("pointermove", (event) => { if (!state.effectDrag) return; const values = effectDirectValues(state.effectDrag, effectPointerPoint(event)); syncEffectDirectControls(selectedEditableEffect(), { ...state.effectDrag.values, ...values }); $("effectCanvasReadout").textContent = Object.entries(values).map(([key, value]) => `${key} ${value}`).join(" · "); if (state.image) drawImage(state.image); });
$("previewCanvas").addEventListener("pointerup", (event) => { const drag = state.effectDrag; if (!drag) return; const values = effectDirectValues(drag, effectPointerPoint(event)); syncEffectDirectControls(selectedEditableEffect(), { ...drag.values, ...values }); state.effectDrag = null; const edits = effectDirectEdits(drag, effectPointerPoint(event)); $("effectCanvasReadout").textContent = `${edits.length} 个结构化 set 待生成`; if (state.image) drawImage(state.image); void runEffectEdit({ edits }); });
$("previewCanvas").addEventListener("pointercancel", () => { state.effectDrag = null; syncEffectDirectControls(selectedEditableEffect()); $("effectCanvasReadout").textContent = "直接操控已取消"; if (state.image) drawImage(state.image); });
$("effectUnitSelect").addEventListener("change", () => { const path = $("effectUnitSelect").value; if (!path) return; if (!discardPendingDraft()) { $("effectUnitSelect").value = state.effectSourcePath ?? ""; return; } $("assetPath").value = path; state.selectedEffect = ""; state.effectSourcePath = null; setTool("effects"); updateCliCommand(); void runCurrent(); });
window.addEventListener("resize", () => { if (state.image) drawImage(state.image); else if (state.previewPath) void drawProjectPreview(state.previewPath); });
window.addEventListener("keydown", (event) => {
  const editingText = /^(?:input|textarea|select)$/iu.test(document.activeElement?.tagName ?? "") || document.activeElement?.isContentEditable === true;
  if ((event.metaKey || event.ctrlKey) && !editingText && event.key.toLocaleLowerCase("en") === "z") { event.preventDefault(); restoreHistory(event.shiftKey ? 1 : -1); scheduleAnimationSample(); return; }
  if ((event.metaKey || event.ctrlKey) && !editingText && event.key.toLocaleLowerCase("en") === "y") { event.preventDefault(); restoreHistory(1); scheduleAnimationSample(); return; }
  if (!event.metaKey && !event.ctrlKey && event.key.toLocaleLowerCase("en") === "e" && !editingText) { setTool("effects"); return; }
  const tools = ["inspect", "unit", "segment", "extract", "team-color", "transform", "pseudo-3d", "animate", "sprites"]; const index = Number(event.key) - 1; if (!event.metaKey && !event.ctrlKey && !editingText && index >= 0 && index < tools.length) setTool(tools[index]);
});
window.addEventListener("beforeunload", (event) => { if (!state.unsavedChanges) return; event.preventDefault(); event.returnValue = "当前存在尚未加入 ChangePlan 的修改"; });
$("assetPath").addEventListener("input", () => { cancelAnimationSample(); beginLatestRequest(state); state.unitFrame = null; updateCliCommand(); });
$("operationJson").addEventListener("input", invalidatePlan);
$("copyCliCommand").addEventListener("click", async () => { try { await navigator.clipboard.writeText($("cliCommand").textContent ?? ""); toast("CLI 命令已复制"); } catch { toast("剪贴板不可用"); } });
$("filePickerButton").addEventListener("click", () => $("filePicker").click()); $("filePicker").addEventListener("change", handlePickedFiles); $("sendSnapshotButton").addEventListener("click", sendGuiSnapshot); $("pauseAgentButton").addEventListener("click", toggleAgentControl);
$("motionReviewGenerate").addEventListener("click", () => { void generateMotionReview(); }); $("motionReviewSend").addEventListener("click", () => { void generateMotionReview(true); }); $("motionReviewDialogSend").addEventListener("click", () => { void sendMotionReview().catch((error) => toast(error instanceof Error ? error.message : String(error))); }); $("motionReviewClose").addEventListener("click", () => $("motionReviewDialog").close());
setTool("inspect");
async function initializeProject() {
  const serviceId = new URLSearchParams(location.search).get("serviceId");
  if (serviceId) document.title = `RWMod Visual / ${serviceId}`;
  state.project = projectPath();
  {
    try {
      const health = await fetch("/health", { cache: "no-store" }).then((response) => response.json());
      if (typeof health.projectRoot === "string") state.project = health.projectRoot; state.projectId = health.projectId;
    } catch { /* 服务能力状态由 loadCapabilities 单独显示。 */ }
  }
  $("projectFolder").value = state.project || "";
  $("projectLabel").textContent = state.project || "未选择项目";
  updateCliCommand();
  if (state.project) await quickScan();
}
renderAttachments(); void loadCapabilities(); void loadAgentControl(); void loadActivities(); void initializeProject(); window.setInterval(() => { void loadActivities(); void loadAgentControl(); }, 2000);
try { const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/graphql`); socket.addEventListener("open", () => { $("connectionStatus").textContent = "本地服务已连接"; socket.send(JSON.stringify({ type: "connection_init" })); setTimeout(() => socket.send(JSON.stringify({ type: "subscribe", id: "project", payload: { query: "subscription { projectChanged { path projectId } agentActivity { id operation phase } guiSnapshotRequested { requestId serviceId } }" } })), 20); }); socket.addEventListener("message", (event) => { try { const message = JSON.parse(event.data); const data = message.payload?.data; if (data?.agentActivity) { addActivity(data.agentActivity); if (data.agentActivity.operation === "pixel-board" && data.agentActivity.source === "agent" && data.agentActivity.phase === "finished") spriteWorkbench.refreshBoard(); state.mirrorQueue = state.mirrorQueue.then(() => mirrorAgentActivity(data.agentActivity)).catch((error) => { toast(`GUI 同步 CLI 失败：${error instanceof Error ? error.message : String(error)}`); }); } if (data?.guiSnapshotRequested?.requestId) void captureGuiSnapshot({ requestId: data.guiSnapshotRequested.requestId, serviceId: data.guiSnapshotRequested.serviceId, label: "agent 请求" }).catch((error) => { $("snapshotStatus").textContent = `截图响应失败：${error instanceof Error ? error.message : String(error)}`; }); if (data?.projectChanged && data.projectChanged.projectId === state.projectId) { invalidateProjectView(); state.pendingProjectChange = true; $("scanStatus").textContent = "项目已变化，请点击刷新"; for (const session of editorSessions.values()) if (session.project === state.project && session.path === data.projectChanged.path && sessionDirty(session)) session.conflict = "磁盘源码已变化，当前草稿已保留，请核对基线"; refreshEditStatus(); } } catch { /* 忽略非 JSON 事件 */ } }); socket.addEventListener("error", () => { $("connectionStatus").textContent = "本地服务已连接（watcher 未启用）"; }); } catch { /* 浏览器不支持 WebSocket 时仍可使用查询 */ }
// 监听实际预览容器而不只监听 window：侧栏折叠、滚动条出现和宿主窗口缩放都能触发等比重绘。
function redrawCurrentPreview() {
  if (state.image) drawImage(state.image);
  else if (state.previewPath) void drawProjectPreview(state.previewPath);
}
if (typeof ResizeObserver === "function") {
  const previewResizeObserver = new ResizeObserver(() => {
    window.requestAnimationFrame(redrawCurrentPreview);
  });
  previewResizeObserver.observe($("canvasFrame"));
}
async function addGeneratedAttachment(file, target, recipe, pin) {
  const generation = projectGeneration;
  const uploaded = await uploadFile(file, pin?.signal);
  pin?.assertCurrent();
  if (generation !== projectGeneration || (pin && (pin.generation !== projectGeneration || pin.sha256 !== uploaded.sha256))) {
    throw new Error("项目或候选已变化，请重新读取后提交审核");
  }
  if (state.attachments.some(item => item.included && item.target.toLowerCase() === target.toLowerCase())) {
    throw new Error("此目标已有计划附件，请先移除旧附件再替换");
  }
  const index = state.attachments.length;
  state.attachments.push({
    fileName: file.name,
    uploadId: uploaded.uploadId,
    mime: uploaded.mime,
    bytes: uploaded.bytes,
    sha256: uploaded.sha256,
    artifact: `.rwmod/plans/${state.planId}/assets/${attachmentArtifactName(file.name, index)}`,
    target: targetPath(target),
    expectedHash: pin?.expectedHash ?? null,
    ...(pin ? { pinnedHash: pin.expectedHash } : {}),
    overwrite: Boolean(pin),
    included: true,
    recipe,
  });
  renderAttachments();
  markAttachmentsDirty();
}
