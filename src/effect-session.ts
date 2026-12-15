import { createHash, randomUUID } from "node:crypto";
import { editEffectSource, diffEffectOperations, effectEditInputFromRequest, type EffectEditInput, type EffectEditResult } from "./effect-editor.js";
import { EFFECT_FIELD_SPECS } from "./effect-fields.js";
import { AnimationHistory } from "./history.js";
import { diagnostic, visualError, visualOk } from "./result.js";
import type { VisualEnvelope } from "./types.js";
import { EFFECT_SESSION_ACTIONS as ACTIONS } from "./operations.js";

const MAX_SESSIONS = 64;
const MAX_PREVIEWS = 32;
const PREVIEW_TTL = 30 * 60 * 1000;

interface Preview {
  readonly result: EffectEditResult;
  readonly revision: number;
  readonly at: number;
}
interface Receipt { readonly signature: string; readonly revision: number; readonly previewId?: string }
interface Session {
  readonly id: string;
  revision: number;
  original: string;
  history: AnimationHistory<string>;
  readonly previews: Map<string, Preview>;
  readonly receipts: Map<string, Receipt>;
}

const hash = (source: string) => createHash("sha256").update(source).digest("hex");
const hasEdits = (value: Record<string, unknown>) => value["source"] !== undefined || value["edit"] !== undefined || (Array.isArray(value["edits"]) ? value["edits"].length > 0 : value["edits"] !== undefined);

export function effectSessionHasEditIntent(input: unknown): boolean {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const value = input as Record<string, unknown>;
  return ["commit", "undo", "redo", "reload", "close"].includes(String(value["action"])) || hasEdits(value);
}

/** 每个文件一条短操作队列；草稿只在内存，正式文件仍由 ChangePlan 写入。 */
export class EffectEditSessions {
  #sessions = new Map<string, Session>();
  #queues = new Map<string, Promise<unknown>>();
  #opening = new Map<string, number>();
  #closed = new Map<string, Record<string, unknown>>();
  #generation = 0;

  clear(): void { this.#generation += 1; this.#sessions.clear(); this.#queues.clear(); this.#opening.clear(); this.#closed.clear(); }

  invalidateClean(project: string, changedPath?: string): void {
    const target = changedPath?.toLowerCase();
    for (const [key, session] of this.#sessions) {
      const [owner, path] = JSON.parse(key) as [string, string];
      if (target !== undefined && path.toLowerCase() !== target) continue;
      if (owner === project && !this.#summary(session).dirty && session.previews.size === 0 && !this.#queues.has(key)) this.#sessions.delete(key);
    }
  }

  current(project: string, path: string) {
    const session = this.#sessions.get(JSON.stringify([project, path]));
    return session === undefined ? undefined : { source: session.history.current, session: this.#summary(session) };
  }

  locate(project: string, id: string): { project: string; path: string } | undefined {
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

  async execute(project: string, path: string, input: Record<string, unknown>, loadSource: () => Promise<string>, beforeEdit: () => void = () => {}): Promise<VisualEnvelope<unknown>> {
    const key = JSON.stringify([project, path]);
    const generation = this.#generation;
    const check = () => {
      if (generation !== this.#generation) throw new Error("RWMOD_VISUAL_EFFECT_SESSION_CLOSED：编辑服务已关闭，请重新读取草稿");
      if (effectSessionHasEditIntent(input)) beforeEdit();
    };
    const task = (this.#queues.get(key) ?? Promise.resolve()).then(async () => {
      try { return await this.#execute(key, project, path, input, loadSource, check); }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = /^RWMOD_[A-Z0-9_]+(?=：)/u.exec(message)?.[0] ?? (error instanceof Error && error.name === "AbortError" ? "RWMOD_OPERATION_ABORTED" : "RWMOD_VISUAL_OPERATION_FAILED");
        return visualError(code, message);
      }
    });
    this.#queues.set(key, task);
    try { return await task; } finally { if (this.#queues.get(key) === task) this.#queues.delete(key); }
  }

  #summary(session: Session) {
    const source = session.history.current;
    return { id: session.id, revision: session.revision, sourceHash: hash(source), dirty: source !== session.original, canUndo: session.history.canUndo, canRedo: session.history.canRedo };
  }

  #response(session: Session, project: string, path: string, phase: string, result = editEffectSource(session.history.current), extra: Record<string, unknown> = {}): VisualEnvelope<unknown> {
    const stale = phase === "preview" && (extra["confirmation"] as { expectedRevision: number } | undefined)?.expectedRevision !== session.revision;
    const diagnostics = stale ? [...result.diagnostics, diagnostic("warning", "RWMOD_VISUAL_EFFECT_PREVIEW_STALE", "候选基于旧revision，不能确认；原候选保留，可重新预览")] : result.diagnostics;
    return visualOk({ ...result, diagnostics, originalSource: session.original, project, path, projectHash: hash(session.original), operations: diffEffectOperations(session.original, result.updatedSource, path), fieldSpecs: EFFECT_FIELD_SPECS, phase, session: this.#summary(session), ...extra, ...(stale ? { stale: true, canCommit: false } : {}) }, { diagnostics });
  }

  #remember(session: Session, key: string, receipt: Receipt): void {
    // ponytail: 只保留小型回执到会话关闭，不能淘汰后把重试误当新编辑；超长会话可改用磁盘回执日志。
    session.receipts.set(key, receipt);
  }

  async #execute(key: string, project: string, path: string, input: Record<string, unknown>, loadSource: () => Promise<string>, check: () => void): Promise<VisualEnvelope<unknown>> {
    const action = input["action"] ?? (hasEdits(input) ? "preview" : "read");
    if (!ACTIONS.includes(action as typeof ACTIONS[number])) return visualError("RWMOD_VISUAL_EFFECT_ACTION_INVALID", "未知 Effect 事务动作");
    for (const name of ["sessionId", "requestId", "previewId"] as const) if (input[name] !== undefined && (typeof input[name] !== "string" || input[name].length === 0 || input[name].length > 128)) return visualError("RWMOD_VISUAL_EFFECT_SESSION_INPUT_INVALID", `${name} 必须是非空短字符串`);
    if (input["expectedRevision"] !== undefined && (!Number.isSafeInteger(input["expectedRevision"]) || Number(input["expectedRevision"]) < 0)) return visualError("RWMOD_VISUAL_EFFECT_SESSION_INPUT_INVALID", "expectedRevision 必须是非负整数");
    if (input["source"] !== undefined && typeof input["source"] !== "string") return visualError("RWMOD_VISUAL_EFFECT_SOURCE_INVALID", "source 必须是字符串");
    const mutation = action !== "read" && action !== "preview";
    if (mutation && (input["sessionId"] === undefined || input["expectedRevision"] === undefined)) return visualError("RWMOD_VISUAL_EFFECT_REVISION_REQUIRED", "确认、撤销、重做或丢弃需要 sessionId 与 expectedRevision");
    if (action !== "preview" && hasEdits(input)) return visualError("RWMOD_VISUAL_EFFECT_ACTION_INVALID", "source/edit/edits 只能用于 preview，请先检查候选差异再确认");
    check();
    const closedKey = `${key}\0${String(input["sessionId"])}`;
    if (action === "close" && this.#closed.has(closedKey)) return visualOk({ ...this.#closed.get(closedKey), receipt: { replayed: true } });
    let session = this.#sessions.get(key);
    if (!session) {
      // 只回收未编辑且没有待确认预览的读取缓存；不自动丢弃用户草稿或重做历史。
      if (this.#sessions.size + this.#opening.size >= MAX_SESSIONS) {
        for (const [otherKey, other] of this.#sessions) {
          for (const [id, preview] of other.previews) if (Date.now() - preview.at > PREVIEW_TTL) other.previews.delete(id);
          if (!other.history.canUndo && !other.history.canRedo && other.history.current === other.original && other.previews.size === 0 && !this.#queues.has(otherKey)) { this.#sessions.delete(otherKey); break; }
        }
      }
      if (this.#sessions.size + this.#opening.size >= MAX_SESSIONS) return visualError("RWMOD_VISUAL_EFFECT_SESSION_LIMIT", "同时编辑的文件已达上限，请先导出草稿并 close 不再编辑的文件");
      const generation = this.#generation;
      this.#opening.set(key, generation);
      try {
        const original = await loadSource(); check();
        session = { id: randomUUID(), revision: 0, original, history: new AnimationHistory(original), previews: new Map(), receipts: new Map() };
        this.#sessions.set(key, session);
      } finally { if (this.#opening.get(key) === generation) this.#opening.delete(key); }
    }
    for (const [id, preview] of session.previews) if (Date.now() - preview.at > PREVIEW_TTL) session.previews.delete(id);
    if (input["sessionId"] !== undefined && input["sessionId"] !== session.id) return visualError("RWMOD_VISUAL_EFFECT_SESSION_CHANGED", "编辑会话已变化，请 read 后重新预览", { session: this.#summary(session) });
    const signature = hash(JSON.stringify([action, input["previewId"], input["sessionId"], input["expectedRevision"], ...(action === "preview" ? [input["source"], input["edit"], input["edits"], input["expectedHash"], input["rejectUnknown"]] : [])], (_key, value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value));
    const receiptKey = action === "commit" ? `commit:${String(input["previewId"])}` : typeof input["requestId"] === "string" ? `request:${input["requestId"]}` : undefined;
    const previousReceipt = receiptKey === undefined ? undefined : session.receipts.get(receiptKey);
    if (previousReceipt) {
      if (previousReceipt.signature !== signature) return visualError("RWMOD_VISUAL_EFFECT_REQUEST_REUSED", "同一请求标识不能用于不同的编辑，请使用新的 requestId");
      if (previousReceipt.previewId) {
        const preview = session.previews.get(previousReceipt.previewId);
        if (!preview) return visualError("RWMOD_VISUAL_EFFECT_PREVIEW_EXPIRED", "原请求的候选已确认或过期，请读取共享草稿；新预览应使用新的 requestId");
        return this.#response(session, project, path, "preview", preview.result, { previewId: previousReceipt.previewId, canCommit: !preview.result.diagnostics.some((item) => item.severity === "error"), receipt: { replayed: true }, confirmation: { action: "commit", sessionId: session.id, expectedRevision: preview.revision, previewId: previousReceipt.previewId } });
      }
      return this.#response(session, project, path, String(action), undefined, { receipt: { replayed: true, appliedRevision: previousReceipt.revision } });
    }
    if (input["expectedRevision"] !== undefined && input["expectedRevision"] !== session.revision) return visualError("RWMOD_VISUAL_EFFECT_REVISION_CONFLICT", "共享草稿已更新，请 read 并重新预览；当前候选未应用", { session: this.#summary(session), expectedRevision: input["expectedRevision"], previewId: input["previewId"] ?? null });
    const current = session.history.current;
    if (input["expectedHash"] !== undefined) editEffectSource(current, { expectedHash: input["expectedHash"] } as EffectEditInput);
    if (action === "read") {
      if (typeof input["previewId"] === "string") {
        const preview = session.previews.get(input["previewId"]);
        if (!preview) return visualError("RWMOD_VISUAL_EFFECT_PREVIEW_EXPIRED", "候选预览不存在或已过期，请重新 preview");
        return this.#response(session, project, path, "preview", preview.result, { previewId: input["previewId"], canCommit: !preview.result.diagnostics.some((item) => item.severity === "error"), confirmation: { action: "commit", sessionId: session.id, expectedRevision: preview.revision, previewId: input["previewId"] } });
      }
      return this.#response(session, project, path, "read");
    }
    if (action === "preview") {
      const candidate = editEffectSource(typeof input["source"] === "string" ? input["source"] : current, effectEditInputFromRequest({ ...input, expectedHash: undefined }));
      const result = { ...candidate, source: current, sourceHash: hash(current) };
      const previewId = randomUUID();
      session.previews.set(previewId, { result, revision: session.revision, at: Date.now() });
      if (receiptKey !== undefined) this.#remember(session, receiptKey, { signature, revision: session.revision, previewId });
      while (session.previews.size > MAX_PREVIEWS) session.previews.delete(session.previews.keys().next().value!);
      return this.#response(session, project, path, "preview", result, { previewId, canCommit: !result.diagnostics.some((item) => item.severity === "error"), confirmation: { action: "commit", sessionId: session.id, expectedRevision: session.revision, previewId } });
    }
    if (action === "close") {
      const result = { project, path, phase: "close", closed: true, session: this.#summary(session) };
      this.#sessions.delete(key); this.#closed.set(closedKey, result);
      while (this.#closed.size > MAX_SESSIONS) this.#closed.delete(this.#closed.keys().next().value!);
      return visualOk(result);
    }
    const disk = await loadSource(); check();
    if (action !== "reload" && hash(disk) !== hash(session.original)) return visualError("RWMOD_VISUAL_EFFECT_DISK_CHANGED", "磁盘源码已改变；草稿未丢弃，请导出后 reload 或重新建立计划", { expectedHash: hash(session.original), actualHash: hash(disk), session: this.#summary(session) });
    if (action === "commit") {
      const preview = session.previews.get(String(input["previewId"]));
      if (!preview) return visualError("RWMOD_VISUAL_EFFECT_PREVIEW_EXPIRED", "候选预览不存在或已过期，请重新 preview");
      if (preview.revision !== session.revision) return visualError("RWMOD_VISUAL_EFFECT_REVISION_CONFLICT", "预览基于旧revision，未应用，请重新 preview", { session: this.#summary(session), expectedRevision: preview.revision });
      if (preview.result.diagnostics.some((item) => item.severity === "error")) return visualError("RWMOD_VISUAL_EFFECT_PREVIEW_INVALID", "候选存在字段错误，请修正后再确认", { diagnostics: preview.result.diagnostics });
      session.history.commit(preview.result.updatedSource);
      session.previews.delete(String(input["previewId"]));
    } else if (action === "undo") session.history.undo();
    else if (action === "redo") session.history.redo();
    else if (action === "reload") { session.original = disk; session.history = new AnimationHistory(disk); session.previews.clear(); }
    if (session.history.current !== current || action === "reload") session.revision += 1;
    if (receiptKey !== undefined) this.#remember(session, receiptKey, { signature, revision: session.revision });
    return this.#response(session, project, path, String(action), undefined, { receipt: { replayed: false, appliedRevision: session.revision } });
  }
}
