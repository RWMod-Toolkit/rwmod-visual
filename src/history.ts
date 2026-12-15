import type { AnimationDocument } from "./types.js";

/** 动画与 Effect 共用的有限历史栈，快照使用可序列化的文档数据。 */
export class AnimationHistory<T = AnimationDocument> {
  readonly limit: number;
  #past: string[] = [];
  #future: string[] = [];

  constructor(initial: T, limit = 150) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("撤销步数上限必须是正整数");
    this.limit = limit;
    this.#past.push(JSON.stringify(initial));
  }

  get current(): T { return JSON.parse(this.#past.at(-1)!) as T; }
  get canUndo(): boolean { return this.#past.length > 1; }
  get canRedo(): boolean { return this.#future.length > 0; }

  commit(next: T): T {
    const serialized = JSON.stringify(next);
    if (serialized === this.#past.at(-1)) return this.current;
    this.#past.push(serialized);
    if (this.#past.length > this.limit + 1) this.#past.splice(0, this.#past.length - this.limit - 1);
    this.#future = [];
    return this.current;
  }

  undo(): T {
    if (this.#past.length <= 1) return this.current;
    const previous = this.#past.pop()!;
    this.#future.push(previous);
    return this.current;
  }

  redo(): T {
    const next = this.#future.pop();
    if (next === undefined) return this.current;
    this.#past.push(next);
    return this.current;
  }

  clear(): void {
    this.#past = [this.#past.at(-1)!];
    this.#future = [];
  }
}
