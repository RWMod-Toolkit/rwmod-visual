/** Effect 时间以逻辑帧计量；浏览器字段提示与服务端解析共用。 */
export const EFFECT_TICKS_PER_SECOND = 60;

/** 只解析已有的静态时间语法，不求值动态表达式，也不改写原文。 */
export function parseEffectTicks(input: unknown): number | undefined {
  if (typeof input === "number") return Number.isFinite(input) ? input : undefined;
  if (typeof input !== "string") return undefined;
  const value = input.trim().replace(/\s+[;#].*$/u, "").trim().toLocaleLowerCase("en");
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(ms|s|ticks?)?$/u.exec(value);
  if (match?.[1] === undefined) return undefined;
  const number = Number(match[1]);
  const ticks = match[2] === "s" ? number * EFFECT_TICKS_PER_SECOND : match[2] === "ms" ? number * (EFFECT_TICKS_PER_SECOND / 1_000) : number;
  return Number.isFinite(ticks) ? ticks : undefined;
}

export function effectTimeLabel(input: unknown): string {
  const ticks = parseEffectTicks(input);
  if (ticks === undefined) return "动态/未知（不换算）";
  const seconds = ticks / EFFECT_TICKS_PER_SECOND;
  const displaySeconds = Number(seconds.toPrecision(10));
  return `${ticks} tick · ${displaySeconds === seconds ? "" : "≈"}${displaySeconds} s`;
}
