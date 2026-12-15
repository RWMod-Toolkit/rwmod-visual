function effectRanges(source) {
  const matches = [...String(source).matchAll(/^[\t ]*\[([^\]\r\n]+)\][^\S\r\n]*(?:\r\n|\r|\n|$)/gmu)];
  return matches.map((match, index) => ({
    name: match[1],
    start: match.index,
    end: matches[index + 1]?.index ?? source.length,
  }));
}

function normalizedEffectName(name) {
  return String(name ?? "").replace(/^CUSTOM:/iu, "").replace(/^effect_/iu, "").toLocaleLowerCase("en");
}

export function effectSectionSource(source, name) {
  if (typeof source !== "string" || !name) return "";
  const range = effectRanges(source).find((item) => normalizedEffectName(item.name) === normalizedEffectName(name));
  return range === undefined ? "" : source.slice(range.start, range.end);
}

export function mergeEffectSectionSource(source, selectedName, snippet) {
  if (typeof source !== "string") return String(snippet ?? "");
  const input = String(snippet ?? "");
  if (input.trim().length === 0) return source;
  const range = effectRanges(source).find((item) => normalizedEffectName(item.name) === normalizedEffectName(selectedName));
  const eol = /\r\n|\r|\n/u.exec(range === undefined ? source : source.slice(range.start, range.end))?.[0] ?? "\n";
  let replacement = input.replace(/\r\n|\r|\n/gu, eol);
  if (!/(?:\r\n|\r|\n)$/u.test(replacement) && (range === undefined || range.end < source.length || /(?:\r\n|\r|\n)$/u.test(source.slice(range.start, range.end)))) replacement += eol;
  if (range === undefined) {
    const separator = source.length === 0 ? "" : `${/(?:\r\n|\r|\n)$/u.test(source) ? "" : eol}${eol}`;
    return `${source}${separator}${replacement}`;
  }
  return `${source.slice(0, range.start)}${replacement}${source.slice(range.end)}`;
}

export function renderDiagnostics(container, diagnostics, documentValue = document) {
  const items = Array.isArray(diagnostics) ? diagnostics : [];
  if (items.length === 0) {
    const empty = documentValue.createElement("div");
    empty.className = "diagnostic-empty";
    empty.textContent = "没有待处理诊断";
    container.replaceChildren(empty);
    return;
  }
  container.replaceChildren(...items.map((item) => {
    const row = documentValue.createElement("div");
    row.className = `diagnostic-item${item?.severity === "error" ? " error" : ""}`;
    row.textContent = `${String(item?.code ?? "RWMOD_VISUAL_DIAGNOSTIC")}: ${String(item?.message ?? "")}`;
    return row;
  }));
}

export function beginLatestRequest(state) {
  state.runRequestId = Number(state.runRequestId ?? 0) + 1;
  return state.runRequestId;
}

export function isLatestRequest(state, requestId) {
  return state.runRequestId === requestId;
}

export function effectEditFromActivity(event) {
  if (Array.isArray(event?.details?.edits)) return { edits: event.details.edits };
  return event?.details?.edit;
}

export function effectDirectValues(drag, point) {
  const round = (value) => Math.round(value * 1_000_000) / 1_000_000;
  const dx = point.x - drag.start.x; const dy = point.y - drag.start.y;
  if (drag.mode === "position") return { x: round(drag.values.x + dx / drag.scale), y: round(drag.values.y - dy / drag.scale) };
  if (drag.mode === "velocity") return { speedX: round(drag.values.speedX + dx / drag.scale / 30), speedY: round(drag.values.speedY - dy / drag.scale / 30) };
  if (drag.mode === "rotation") return { rotation: round(Math.atan2(point.y - drag.center.y, point.x - drag.center.x) * 180 / Math.PI) };
  const factor = Math.max(0, Math.hypot(point.x - drag.center.x, point.y - drag.center.y) / drag.distance);
  return { scaleFrom: round(drag.values.scaleFrom * factor), scaleTo: round(drag.values.scaleTo * factor) };
}

export function effectSceneMetrics(result, width, height, zoom = 1) {
  const camera = result?.camera;
  let bounds = result?.bounds;
  if (!bounds && Number(camera?.scale) > 0) {
    const span = 1 / Number(camera.scale);
    bounds = { minX: Number(camera.x) - span / 2, minY: Number(camera.y) - span / 2, maxX: Number(camera.x) + span / 2, maxY: Number(camera.y) + span / 2 };
  }
  if (!bounds) return null;
  const spanX = Math.max(0.001, Number(bounds.maxX) - Number(bounds.minX));
  const spanY = Math.max(0.001, Number(bounds.maxY) - Number(bounds.minY));
  const availableWidth = Math.max(1, Number(width) - 80);
  const availableHeight = Math.max(1, Number(height) - 80);
  const scale = Math.max(0.0001, Math.min(availableWidth / spanX, availableHeight / spanY)) * Math.max(0.01, Number(zoom) || 1);
  const centerX = Number.isFinite(Number(camera?.x)) ? Number(camera.x) : (Number(bounds.minX) + Number(bounds.maxX)) / 2;
  const centerY = Number.isFinite(Number(camera?.y)) ? Number(camera.y) : (Number(bounds.minY) + Number(bounds.maxY)) / 2;
  return { scale, originX: Number(width) / 2 - centerX * scale, originY: Number(height) / 2 + centerY * scale };
}

export function effectSourceTime(result, playTime) {
  const sourceDuration = Math.max(0, Number(result?.sourceDuration ?? result?.duration) || 0);
  const playDuration = Math.max(sourceDuration, Number(result?.playDuration ?? result?.duration) || 0);
  const play = Math.max(0, Math.min(playDuration, Number(playTime) || 0));
  if (sourceDuration <= 0 || play >= playDuration) return sourceDuration;
  const remainder = play % sourceDuration;
  return play > 0 && remainder < 1e-9 ? sourceDuration : remainder;
}

export function rebaseDocument(base, local, latest) {
  if (JSON.stringify(base) === JSON.stringify(local)) return structuredClone(latest);
  if (Array.isArray(base) && Array.isArray(local) && Array.isArray(latest) && base.length === local.length && local.length === latest.length) return local.map((item, index) => rebaseDocument(base[index], item, latest[index]));
  if (base && local && latest && typeof base === "object" && typeof local === "object" && typeof latest === "object" && !Array.isArray(base) && !Array.isArray(local) && !Array.isArray(latest)) {
    const result = structuredClone(latest);
    for (const key of new Set([...Object.keys(base), ...Object.keys(local)])) {
      if (!(key in local)) delete result[key];
      else result[key] = rebaseDocument(base[key], local[key], latest[key]);
    }
    return result;
  }
  return structuredClone(local);
}

export function animationComponents(document) {
  const objects = Array.isArray(document?.objects) ? document.objects : [];
  const components = objects.map((object, index) => ({
    id: `${String(object.kind ?? "object")}:${String(object.id ?? index)}`,
    kind: String(object.kind ?? "object"), objectId: object.id, index, object,
    parent: typeof object.parent === "string" ? object.parent : typeof object.attachedTo === "string" ? object.attachedTo : null,
  }));
  const byId = new Map(components.flatMap((item) => [[item.id, item], ...(item.objectId === undefined ? [] : [[String(item.objectId), item]])]));
  const world = (component, seen = new Set()) => {
    if (seen.has(component.id)) return { x: Number(component.object.x) || 0, y: Number(component.object.y) || 0, rotation: Number(component.object.rotation ?? component.object.dir) || 0, unknownParent: true };
    const local = { x: Number(component.object.x) || 0, y: Number(component.object.y) || 0, rotation: Number(component.object.rotation ?? component.object.dir) || 0 };
    const parent = component.parent === null ? null : byId.get(component.parent);
    if (!parent) return { ...local, unknownParent: component.parent !== null };
    const parentWorld = world(parent, new Set([...seen, component.id])); const radians = parentWorld.rotation * Math.PI / 180;
    return { x: parentWorld.x + local.x * Math.cos(radians) - local.y * Math.sin(radians), y: parentWorld.y + local.x * Math.sin(radians) + local.y * Math.cos(radians), rotation: parentWorld.rotation + local.rotation, unknownParent: parentWorld.unknownParent };
  };
  return components.map((component) => ({ ...component, world: world(component) }));
}

export function previewEffectParticle(particle, original, draft, atmospheric = false) {
  if (!particle || !draft) return particle;
  const ticks = Math.max(0, Number(particle.age) || 0) * 60;
  const travel = atmospheric ? (1 - Math.pow(0.97, ticks)) / 0.03 : ticks;
  const progress = Math.max(0, Math.min(1, (Number(particle.life) || 0) <= 0 ? 0 : (Number(particle.age) || 0) / Number(particle.life)));
  const scale = draft.scaleFrom + (draft.scaleTo - draft.scaleFrom) * progress;
  const previousScale = Number(particle.scale) || 1;
  const ratio = scale / previousScale;
  return {
    ...particle,
    x: Number(particle.x ?? 0) + draft.x - original.x + (draft.speedX - original.speedX) * travel,
    y: Number(particle.y ?? 0) + draft.y - original.y + (draft.speedY - original.speedY) * travel,
    rotation: Number(particle.rotation ?? 0) + draft.rotation - original.rotation,
    scale,
    scaleX: Number(particle.scaleX ?? previousScale) * ratio,
    scaleY: Number(particle.scaleY ?? previousScale) * ratio,
  };
}
