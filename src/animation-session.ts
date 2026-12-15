import { createHash, randomUUID } from "node:crypto";
import { inlineAnimationKeys, parseAnimationDocument, parseAnimationSource, serializeAnimationDocument, serializeAnimationIni } from "./animation.js";
import { editAnimationDocument, type AnimationEditOperation } from "./animation-editor.js";
import { AnimationHistory } from "./history.js";
import { visualError, visualOk } from "./result.js";
import type { AnimationDocument, VisualEnvelope } from "./types.js";
import { ANIMATION_SESSION_ACTIONS as ACTIONS } from "./operations.js";

const MAX_SESSIONS = 64;
const MAX_PREVIEWS = 32;
const PREVIEW_TTL = 30 * 60 * 1000;

interface LoadedAnimation {
  readonly source: string;
  readonly document: AnimationDocument;
  readonly dependencies?: readonly string[];
}

interface Preview {
  readonly document: AnimationDocument;
  readonly edits: readonly AnimationEditOperation[];
  readonly revision: number;
  readonly at: number;
}

interface Receipt {
  readonly signature: string;
  readonly revision: number;
  readonly previewId?: string;
}

interface Session {
  readonly id: string;
  revision: number;
  originalSource: string;
  dependencies: readonly string[] | undefined;
  invalidateAfterQueue?: boolean;
  originalDocument: AnimationDocument;
  history: AnimationHistory<AnimationDocument>;
  readonly previews: Map<string, Preview>;
  readonly receipts: Map<string, Receipt>;
}

function animationProperties(source: string): Map<string, { section: string; key: string; value: string; occurrence: number }> {
  const result = new Map<string, { section: string; key: string; value: string; occurrence: number }>();
  const counts = new Map<string, number>();
  let section = "";
  for (const line of source.split(/\r?\n/u)) {
    const trimmed = line.trim();
    const header = /^\[([^\]]+)\]$/u.exec(trimmed);
    if (header) { section = header[1]!; continue; }
    if (!section || /^[#;]/u.test(trimmed)) continue;
    const property = /^([^:=]+)[:=](.*)$/u.exec(trimmed);
    if (!property) continue;
    const key = property[1]!.trim();
    const frame = /^(.+)_([+-]?(?:\d+(?:\.\d*)?|\.\d+))s?$/iu.exec(key);
    const identityKey = frame && /^animation_/iu.test(section) ? `${frame[1]!.replace(/^(arm|body|turret|leg|decal|effect)_/iu, "$1")}_${Number(frame[2])}s` : ({ blendintime: "blendIn", blendouttime: "blendOut" } as Record<string, string>)[key.toLowerCase()] ?? key;
    const identity = `${section.toLowerCase()}\0${identityKey.toLowerCase()}`;
    const occurrence = (counts.get(identity) ?? 0) + 1;
    counts.set(identity, occurrence);
    result.set(identity, { section, key, value: property[2]!.trim(), occurrence });
  }
  return result;
}

/** 只为实际改变的动画属性生成相对原 INI 的局部操作。 */
export function diffAnimationOperations(source: string, original: AnimationDocument, document: AnimationDocument, path: string): readonly Record<string, unknown>[] {
  if (path.toLowerCase().endsWith(".json")) return [];
  // 内联动画在原始 graphics 中有对应属性，不能把编辑后的值静默丢弃。
  const graphics = original.animations.filter(item => item["graphicsAnimation"] === true);
  const inlineChanges = new Map<string, string>();
  for (const item of graphics) {
    const next = document.animations.find(candidate => candidate.name === item.name && candidate["graphicsAnimation"] === true);
    if (!next || next.tracks.length || next.loop !== item.loop || JSON.stringify(next.onActions) !== JSON.stringify(item.onActions)) {
      throw new Error("graphics 内联动画只能编辑原版参数，不能直接改名、添加轨道或修改绑定");
    }
    for (const key of inlineAnimationKeys) {
      if (item[key] === next[key]) continue;
      if (typeof next[key] !== "number" && typeof next[key] !== "boolean") throw new Error("内联动画参数需要数值或布尔值");
      inlineChanges.set(`animation_${item.name}_${key}`, String(next[key]));
    }
  }
  const serialize = (value: AnimationDocument) => serializeAnimationIni({ ...value, rawFragments: [] }).replace(/^\[body\]$/gmu, "[graphics]");
  const before = animationProperties(serialize(original));
  const after = animationProperties(serialize(document));
  const local = animationProperties(source);
  for (const [key, value] of inlineChanges) {
    const id = "graphics\0" + key.toLowerCase();
    const mirror = after.get(id)?.value;
    if (mirror !== before.get(id)?.value && mirror !== value) {
      throw new Error("RWMOD_VISUAL_ANIMATION_CONFLICT：内联动画与 graphics 为同一属性指定了不同值：" + key);
    }
    after.set(id, { section: "graphics", key, value, occurrence: 1 });
  }
  const sections = new Set([...source.matchAll(/^\s*\[([^\]]+)\]\s*$/gmu)].map((match) => match[1]!.toLowerCase()));
  const operations: Record<string, unknown>[] = [];
  for (const [identity, previous] of before) {
    if (after.has(identity)) continue;
    const property = local.get(identity);
    if (!property) throw new Error(`不能移除继承的动画属性：${previous.section}.${previous.key}`);
    operations.push({ kind: "removeProperty", path, section: property.section, key: property.key, occurrence: property.occurrence });
  }
  for (const [identity, next] of after) {
    if (before.get(identity)?.value === next.value) continue;
    const property = local.get(identity);
    if (!sections.has(next.section.toLowerCase())) { sections.add(next.section.toLowerCase()); operations.push({ kind: "createSection", path, section: next.section }); }
    operations.push({ kind: "setProperty", path, section: property?.section ?? next.section, key: property?.key ?? next.key, value: next.value, occurrence: property?.occurrence ?? 1 });
  }
  return operations;
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const documentHash = (value: AnimationDocument) => hash(serializeAnimationDocument(value));
const hasCandidate = (input: Record<string, unknown>) => input["document"] !== undefined || input["source"] !== undefined || input["edits"] !== undefined;

export function animationSessionHasEditIntent(input: unknown): boolean {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const value = input as Record<string, unknown>;
  return ["commit", "undo", "redo", "reload", "close"].includes(String(value["action"])) || hasCandidate(value);
}

/** 动画草稿的权威内存会话；从不直接写回项目文件。 */
export class AnimationEditSessions {
  #sessions = new Map<string, Session>();
  #queues = new Map<string, Promise<unknown>>();
  #closed = new Map<string, Record<string, unknown>>();
  #generation = 0;

  clear(): void { this.#generation += 1; this.#sessions.clear(); this.#queues.clear(); this.#closed.clear(); }

  invalidateClean(project: string, changedPath?: string): void {
    const target = changedPath?.toLowerCase();
    const templateDirectory = target !== undefined && /(?:^|\/)all-units\.template$/u.test(target) ? target.slice(0, -"all-units.template".length) : undefined;
    for (const [key, session] of this.#sessions) {
      const [owner, path] = JSON.parse(key) as [string, string];
      if (owner !== project) continue;
      const unitPath = path.toLowerCase();
      const changed = target === undefined || [unitPath, ...(session.dependencies ?? [])].some((dependency) => {
        const normalized = dependency.toLowerCase();
        return normalized === target || normalized.startsWith(`${target}/`);
      }) || session.dependencies !== undefined && (target === "rwmod.config.json" || templateDirectory !== undefined && unitPath.startsWith(templateDirectory));
      if (!changed || this.#summary(session).dirty || session.previews.size > 0) continue;
      if (this.#queues.has(key)) session.invalidateAfterQueue = true;
      else this.#sessions.delete(key);
    }
  }

  current(project: string, path: string) {
    const session = this.#sessions.get(JSON.stringify([project, path]));
    return session === undefined ? undefined : { document: session.history.current, session: this.#summary(session) };
  }

  locate(project: string, id: string): { readonly project: string; readonly path: string } | undefined {
    for (const [key, session] of this.#sessions) if (session.id === id) {
      const [owner, path] = JSON.parse(key) as [string, string];
      if (owner === project) return { project, path };
    }
    for (const closed of this.#closed.values()) if (closed["project"] === project && (closed["session"] as { id: string }).id === id) return { project, path: closed["path"] as string };
    return undefined;
  }

  summaries(project: string | undefined) {
    return [...this.#sessions].flatMap(([key, session]) => {
      const [owner, path] = JSON.parse(key) as [string, string];
      return owner === project ? [{ path, session: this.#summary(session) }] : [];
    });
  }

  async execute(project: string, path: string, input: Record<string, unknown>, load: () => Promise<LoadedAnimation>, beforeEdit: () => void = () => {}): Promise<VisualEnvelope<unknown>> {
    const key = JSON.stringify([project, path]);
    const generation = this.#generation;
    const check = () => {
      if (generation !== this.#generation) throw new Error("RWMOD_VISUAL_ANIMATION_SESSION_CLOSED：编辑服务已关闭，请重新读取草稿");
      if (animationSessionHasEditIntent(input)) beforeEdit();
    };
    const task = (this.#queues.get(key) ?? Promise.resolve()).then(async () => {
      try { return await this.#execute(key, project, path, input, load, check); }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = /^RWMOD_[A-Z0-9_]+(?=：)/u.exec(message)?.[0] ?? "RWMOD_VISUAL_OPERATION_FAILED";
        return visualError(code, message);
      }
    });
    this.#queues.set(key, task);
    try { return await task; } finally {
      if (this.#queues.get(key) === task) {
        this.#queues.delete(key);
        const session = this.#sessions.get(key);
        if (session?.invalidateAfterQueue) {
          delete session.invalidateAfterQueue;
          if (!this.#summary(session).dirty && session.previews.size === 0) this.#sessions.delete(key);
        }
      }
    }
  }

  #summary(session: Session) {
    const document = session.history.current;
    return { id: session.id, revision: session.revision, sourceHash: hash(session.originalSource), documentHash: documentHash(document), dirty: documentHash(document) !== documentHash(session.originalDocument), canUndo: session.history.canUndo, canRedo: session.history.canRedo };
  }

  #response(session: Session, project: string, path: string, phase: string, document = session.history.current, extra: Record<string, unknown> = {}): VisualEnvelope<unknown> {
    const stale = phase === "preview" && (extra["confirmation"] as { expectedRevision: number } | undefined)?.expectedRevision !== session.revision;
    return visualOk({ project, path, phase, source: session.originalSource, sourceHash: hash(session.originalSource), originalDocument: session.originalDocument, document, updatedSource: serializeAnimationDocument(document), operations: diffAnimationOperations(session.originalSource, session.originalDocument, document, path), updatedHash: documentHash(document), session: this.#summary(session), ...extra, ...(stale ? { stale: true, canCommit: false } : {}) });
  }

  async #execute(key: string, project: string, path: string, input: Record<string, unknown>, load: () => Promise<LoadedAnimation>, check: () => void): Promise<VisualEnvelope<unknown>> {
    const action = input["action"] ?? (hasCandidate(input) ? "preview" : "read");
    if (!ACTIONS.includes(action as typeof ACTIONS[number])) return visualError("RWMOD_VISUAL_ANIMATION_ACTION_INVALID", "未知动画事务动作");
    for (const name of ["sessionId", "requestId", "previewId"] as const) if (input[name] !== undefined && (typeof input[name] !== "string" || input[name].length === 0 || input[name].length > 128)) return visualError("RWMOD_VISUAL_ANIMATION_SESSION_INPUT_INVALID", `${name} 必须是非空短字符串`);
    if (input["expectedRevision"] !== undefined && (!Number.isSafeInteger(input["expectedRevision"]) || Number(input["expectedRevision"]) < 0)) return visualError("RWMOD_VISUAL_ANIMATION_SESSION_INPUT_INVALID", "expectedRevision 必须是非负整数");
    const mutation = action !== "read" && action !== "preview";
    if (mutation && (input["sessionId"] === undefined || input["expectedRevision"] === undefined)) return visualError("RWMOD_VISUAL_ANIMATION_REVISION_REQUIRED", "确认、撤销、重做或丢弃需要 sessionId 与 expectedRevision");
    if (action !== "preview" && hasCandidate(input)) return visualError("RWMOD_VISUAL_ANIMATION_ACTION_INVALID", "document/source/edits 只能用于 preview");
    if (input["document"] !== undefined && input["source"] !== undefined) return visualError("RWMOD_VISUAL_ANIMATION_INPUT_CONFLICT", "document 与 source 只能提供一项");
    check();
    const closedKey = `${key}\0${String(input["sessionId"])}`;
    if (action === "close" && this.#closed.has(closedKey)) return visualOk({ ...this.#closed.get(closedKey), receipt: { replayed: true } });
    let session = this.#sessions.get(key);
    if (!session) {
      if (this.#sessions.size >= MAX_SESSIONS) return visualError("RWMOD_VISUAL_ANIMATION_SESSION_LIMIT", "同时编辑的动画文件已达上限，请先 close 不再编辑的文件");
      const loaded = await load(); check();
      const document = parseAnimationDocument(loaded.document);
      session = { id: randomUUID(), revision: 0, originalSource: loaded.source, dependencies: loaded.dependencies, originalDocument: document, history: new AnimationHistory(document), previews: new Map(), receipts: new Map() };
      this.#sessions.set(key, session);
    }
    for (const [id, preview] of session.previews) if (Date.now() - preview.at > PREVIEW_TTL) session.previews.delete(id);
    if (input["sessionId"] !== undefined && input["sessionId"] !== session.id) return visualError("RWMOD_VISUAL_ANIMATION_SESSION_CHANGED", "动画编辑会话已变化，请重新 read", { session: this.#summary(session) });
    const signature = hash(JSON.stringify([action, input["previewId"], input["sessionId"], input["expectedRevision"], input["document"], input["source"], input["edits"]]));
    const receiptKey = action === "commit" ? `commit:${String(input["previewId"])}` : typeof input["requestId"] === "string" ? `request:${input["requestId"]}` : undefined;
    const receipt = receiptKey === undefined ? undefined : session.receipts.get(receiptKey);
    if (receipt) {
      if (receipt.signature !== signature) return visualError("RWMOD_VISUAL_ANIMATION_REQUEST_REUSED", "同一请求标识不能用于不同编辑");
      if (receipt.previewId) {
        const preview = session.previews.get(receipt.previewId);
        if (!preview) return visualError("RWMOD_VISUAL_ANIMATION_PREVIEW_EXPIRED", "动画候选已确认或过期");
        return this.#response(session, project, path, "preview", preview.document, { edits: preview.edits, previewId: receipt.previewId, canCommit: preview.revision === session.revision, receipt: { replayed: true }, confirmation: { action: "commit", sessionId: session.id, expectedRevision: preview.revision, previewId: receipt.previewId } });
      }
      return this.#response(session, project, path, String(action), undefined, { receipt: { replayed: true, appliedRevision: receipt.revision } });
    }
    if (input["expectedRevision"] !== undefined && input["expectedRevision"] !== session.revision) return visualError("RWMOD_VISUAL_ANIMATION_REVISION_CONFLICT", "共享动画草稿已更新，请 read 后重新预览", { session: this.#summary(session), expectedRevision: input["expectedRevision"] });
    if (input["expectedHash"] !== undefined && input["expectedHash"] !== documentHash(session.history.current)) return visualError("RWMOD_VISUAL_ANIMATION_DOCUMENT_CHANGED", "动画文档哈希不匹配", { expectedHash: input["expectedHash"], actualHash: documentHash(session.history.current) });
    if (action === "read") {
      if (typeof input["previewId"] === "string") {
        const preview = session.previews.get(input["previewId"]);
        if (!preview) return visualError("RWMOD_VISUAL_ANIMATION_PREVIEW_EXPIRED", "动画候选不存在或已过期");
        return this.#response(session, project, path, "preview", preview.document, { edits: preview.edits, previewId: input["previewId"], canCommit: preview.revision === session.revision, confirmation: { action: "commit", sessionId: session.id, expectedRevision: preview.revision, previewId: input["previewId"] } });
      }
      return this.#response(session, project, path, "read");
    }
    if (action === "preview") {
      let document: AnimationDocument;
      const edits = input["edits"] === undefined ? [] : input["edits"];
      if (!Array.isArray(edits)) return visualError("RWMOD_VISUAL_ANIMATION_EDIT_INVALID", "edits 必须是数组");
      try {
        const candidate = input["document"] !== undefined ? parseAnimationDocument(input["document"])
          : input["source"] !== undefined ? parseAnimationSource(String(input["source"]), path.toLocaleLowerCase("en").endsWith(".json") ? "json" : "ini")
            : session.history.current;
        document = editAnimationDocument(candidate, edits as AnimationEditOperation[]).document;
      }
      catch (error) { return visualError("RWMOD_VISUAL_ANIMATION_DOCUMENT_INVALID", error instanceof Error ? error.message : String(error)); }
      const previewId = randomUUID();
      const response = this.#response(session, project, path, "preview", document, { edits, previewId, canCommit: true, confirmation: { action: "commit", sessionId: session.id, expectedRevision: session.revision, previewId } });
      session.previews.set(previewId, { document, edits: edits as AnimationEditOperation[], revision: session.revision, at: Date.now() });
      if (receiptKey) session.receipts.set(receiptKey, { signature, revision: session.revision, previewId });
      while (session.previews.size > MAX_PREVIEWS) session.previews.delete(session.previews.keys().next().value!);
      return response;
    }
    if (action === "close") {
      const result = { project, path, phase: "close", closed: true, session: this.#summary(session) };
      this.#sessions.delete(key); this.#closed.set(closedKey, result);
      while (this.#closed.size > MAX_SESSIONS) this.#closed.delete(this.#closed.keys().next().value!);
      return visualOk(result);
    }
    const loaded = await load(); check();
    if (action !== "reload" && hash(loaded.source) !== hash(session.originalSource)) return visualError("RWMOD_VISUAL_ANIMATION_DISK_CHANGED", "磁盘动画源码已改变；共享草稿未丢弃", { expectedHash: hash(session.originalSource), actualHash: hash(loaded.source), session: this.#summary(session) });
    const current = session.history.current;
    if (action === "commit") {
      const preview = session.previews.get(String(input["previewId"]));
      if (!preview) return visualError("RWMOD_VISUAL_ANIMATION_PREVIEW_EXPIRED", "动画候选不存在或已过期");
      if (preview.revision !== session.revision) return visualError("RWMOD_VISUAL_ANIMATION_REVISION_CONFLICT", "动画候选基于旧 revision，未应用", { session: this.#summary(session) });
      session.history.commit(preview.document); session.previews.delete(String(input["previewId"]));
    } else if (action === "undo") session.history.undo();
    else if (action === "redo") session.history.redo();
    else if (action === "reload") { delete session.invalidateAfterQueue; session.originalSource = loaded.source; session.dependencies = loaded.dependencies; session.originalDocument = loaded.document; session.history = new AnimationHistory(loaded.document); session.previews.clear(); }
    if (documentHash(current) !== documentHash(session.history.current) || action === "reload") session.revision += 1;
    if (receiptKey) session.receipts.set(receiptKey, { signature, revision: session.revision });
    return this.#response(session, project, path, String(action), undefined, { receipt: { replayed: false, appliedRevision: session.revision } });
  }
}
