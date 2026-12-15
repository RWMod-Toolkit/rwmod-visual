import { EFFECT_TICKS_PER_SECOND, parseEffectTicks } from "./effect-time.js";
import { VISUAL_LIMITS } from "./limits.js";

const f32 = Math.fround;

// 原版先把斜率量化到 1/1024，再按 8192 个角度格的中心点取正余弦。
export function limbAngle(dx: number, dy: number): number {
  const ax = Math.abs(dx), ay = Math.abs(dy);
  const slope = Math.min(ax, ay) / (Math.max(ax, ay) || 1);
  let angle = Math.atan(Math.round(slope * 1024) / 1024);
  if (ay > ax) angle = Math.PI / 2 - angle;
  if (dx < 0) angle = Math.PI - angle;
  if (dy < 0) angle = -angle;
  return f32(f32(angle) * f32(180 / Math.PI));
}

export function vector(angle: number, distance = 1) {
  const index = Math.trunc(f32(angle * f32(8192 / 360))) & 8191;
  const radians = f32((index + 0.5) / 8192 * f32(2 * Math.PI));
  return { x: f32(f32(Math.cos(radians)) * distance), y: f32(f32(Math.sin(radians)) * distance) };
}

function stepVector(dx: number, dy: number, distance: number) {
  return vector(limbAngle(dx, dy), distance);
}

function relativePoint(x: number, y: number, forward: { x: number; y: number }) {
  return {
    x: f32(f32(forward.x * y) - f32(forward.y * x)),
    y: f32(f32(forward.y * y) + f32(forward.x * x)),
  };
}

export function limbPoint(x: number, y: number, rotation = 0) {
  return relativePoint(x, y, vector(rotation - 90));
}

function properties(input: Readonly<Record<string, unknown>>) {
  const values = new Map(Object.entries(input).map(([key, value]) => [key.toLowerCase(), value]));
  const number = (key: string, fallback = 0) => {
    const value = Number(values.get(key));
    return f32(Number.isFinite(value) ? value : fallback);
  };
  const flag = (key: string, fallback = false) => /^(true|1)$/iu.test(String(values.get(key) ?? fallback));
  return { values, number, flag };
}

function setup(input: Readonly<Record<string, unknown>>, rotation: number) {
  const { values, number, flag } = properties(input);
  const x = number("x"), y = number("y");
  const locked = flag("lockmovement", values.get("kind") === "arm");
  const dir = number("enddiroffset") - 90;
  const { x: footX, y: footY } = limbPoint(x, y, rotation);
  const ground = number("targetheight");
  return {
    x, y, locked, hidden: flag("hidden"), spin: number("spinrate"),
    goalX: footX, goalY: footY, lead: locked ? 0 : number("estimatingpositionmultiplier", 1),
    dir, turnSpeed: number("rotatespeed", 3),
    ground, relative: flag("targetheightrelative", true), lift: number("liftingheightoffset", 2),
    speed: number("movespeed", 1), heightSpeed: number("heightspeed", 0.3),
    warmup: parseEffectTicks(values.get("movewarmup")) ?? 0,
    limit: number("hardlimit", 50), maxMoving: number("holddismin_maxmovinglegs", 3),
    furthestOnly: flag("hold_moveonlyiffurthest", true),
    checkNeighbours: flag("holddismin_checkneighbours", true),
    xWeight: flag("favouroppositesideneighbours") ? 0.1 : 1,
    hold: number("holddismin", 7), busyHold: number("holddismax", 16),
    // 初始化腿实例时先重置水平位置，高度从 0.1 开始随逻辑帧落地。
    foot: { x: footX, y: footY, height: f32(0.1), dir: dir + rotation, inWater: false },
    moving: false, elapsed: 0, error: 0,
  };
}

type Limb = ReturnType<typeof setup>;

function neighbours(leg: Limb, all: readonly Limb[]) {
  if (!leg.checkNeighbours) return [];
  const candidates = all.filter(other => other !== leg && !other.locked);
  const distance = (other: Limb) => Math.hypot((leg.x - other.x) * leg.xWeight, leg.y - other.y);
  const radius = Math.min(...candidates.map(distance)) + 2;
  return candidates.filter(other => distance(other) <= radius);
}

export interface MotionOptions {
  readonly turn?: number;
  readonly originX?: number;
  readonly originY?: number;
  readonly accelerate?: boolean;
  readonly stopTime?: number;
  readonly water?: boolean;
  readonly waterFrom?: number;
  readonly waterUntil?: number;
}

export function validateMotionOptions(options: MotionOptions): void {
  const { turn, accelerate, stopTime, water, waterFrom, waterUntil } = options;
  if ([turn, stopTime, waterFrom, waterUntil, options.originX, options.originY].some(value => value !== undefined && (typeof value !== "number" || !Number.isFinite(f32(value))))
    || (stopTime !== undefined && (stopTime < 0 || stopTime > VISUAL_LIMITS.maxDurationSeconds))
    || (waterFrom !== undefined && waterUntil !== undefined && waterFrom >= waterUntil)
    || (water !== undefined && typeof water !== "boolean") || (accelerate !== undefined && typeof accelerate !== "boolean")) {
    throw new Error("RWMOD_VISUAL_MOTION_INVALID：转向、起停或水域参数无效");
  }
}

function approach(current: number, target: number, step: number) {
  return f32(current + Math.max(-step, Math.min(step, target - current)));
}

function angleDelta(degrees: number) {
  const delta = degrees % 360;
  return delta > 180 ? delta - 360 : delta < -180 ? delta + 360 : delta;
}

// 普通地图碰撞点朝可通行格内退 0.01 格，每格 20 世界单位。水带沿 X 展开，保留沿岸位移。
const shoreGap = 20 * 0.01;

function shorePosition(previous: number, next: number, type: string, from: number, until: number) {
  if (type === "LAND" || type === "OVER_CLIFF" || type === "BUILDING") {
    if (previous < from && next >= from) return from - shoreGap;
    if (previous >= until && next < until) return until + shoreGap;
  } else if (type === "WATER" && previous >= from && previous < until) {
    if (next < from) return Math.min(from + shoreGap, (from + until) / 2);
    if (next >= until) return Math.max(until - shoreGap, (from + until) / 2);
  }
  return next;
}

/** 远距离移动指令。机身角度从朝上顺时针计，速度以逻辑帧为单位。 */
function movementState(movement: Readonly<Record<string, unknown>>, options: MotionOptions, scale: number) {
  const { number, flag, values } = properties(movement);
  const type = String(values.get("movementtype") ?? "").trim().toUpperCase();
  const water = options.water ?? (options.waterFrom !== undefined || options.waterUntil !== undefined);
  const from = options.waterFrom ?? -Infinity, until = options.waterUntil ?? Infinity;
  let recovery = 0;
  const speed = f32(number("movespeed", 1) * scale);
  const accel = f32(number("moveaccelerationspeed", 1) * scale);
  const brake = f32(number("movedecelerationspeed", 1) * scale);
  const turnSpeed = number("maxturnspeed", 1);
  const turnAccel = number("turnacceleration", 1);
  const yScale = number("moveyaxisscaling", 1);
  const sliding = flag("moveslidingmode");
  const independent = flag("moveignoringbody");
  const target = angleDelta(options.turn ?? 0);
  let throttle = options.accelerate ? 0 : 1;
  let angularSpeed = 0;
  let velocity = vector(-90, speed * throttle);
  // 原版先累加单精度世界坐标，再做差。近似等距的腿可能因差值舍入改变抬脚顺序。
  const originX = f32(options.originX ?? 0), originY = f32(options.originY ?? 0);
  let worldX = originX, worldY = originY;
  const targetHeight = number("targetheight"), drift = number("targetheightdrift");
  const heightRate = number("heightchangerate", -1), gravity = number("fallingacceleration", 0.03);
  let phase = 0, falling = 0;
  const body = { x: 0, y: 0, speed: Math.abs(speed * throttle), rotation: 0, height: number("startingheightoffset") };

  // 水上、悬浮及水下单位使用非飞行高度更新。下潜时还会叠加受限的下落速度。
  function advanceHeight(dt: number) {
    if (type === "AIR") return;
    if (body.height < targetHeight - drift) body.height = f32(Math.min(targetHeight - drift, body.height + 0.2 * dt));
    if (!targetHeight && !drift && body.height <= 0) return;
    phase = (phase + dt * 2) % 360;
    const goal = f32(targetHeight + vector(phase).y * drift);
    const rate = heightRate < 0 ? Math.abs(body.height - 2) * 0.02 + 0.2 : heightRate;
    body.height = approach(body.height, goal, Math.min(rate, Math.abs(body.height - goal) * 0.015 + 0.1) * dt);
    const top = targetHeight + drift;
    if (body.height > top + 1) {
      falling = f32(falling + gravity * dt);
      if (body.height < 0) falling = Math.min(falling, f32(0.2));
      body.height = f32(Math.max(top, body.height - falling * dt));
    }
    if (body.height <= top + 1) falling = 0;
  }

  function advance(dt: number, stopped: boolean) {
    const remaining = target - body.rotation;
    if (!stopped && Math.abs(remaining) >= 0.01) {
      if (turnAccel > 0) {
        const slow = Math.abs(remaining) < Math.abs(angularSpeed) / turnAccel;
        angularSpeed = approach(angularSpeed, Math.sign(remaining) * (slow ? turnAccel : turnSpeed), turnAccel * dt);
      } else angularSpeed = Math.sign(remaining) * turnSpeed;
      body.rotation = approach(body.rotation, target, Math.abs(angularSpeed) * dt);
    }
    // 远目标起步时需先对准方向，已有巡航速度或允许侧滑转身的单位例外。
    let tolerance = turnSpeed < 1.4 ? 44.5 : 89;
    if (speed > 5 && throttle < 0.01) tolerance = 1;
    if (turnSpeed < 1.1) tolerance *= 0.7;
    const drive = !stopped && (independent || throttle > 0.4 || Math.abs(remaining) <= tolerance);
    const rate = drive ? accel : brake;
    throttle = sliding ? Number(drive) : approach(throttle, Number(drive), rate * dt);
    const desired = vector((independent ? target : body.rotation) - 90, speed * throttle);
    // 普通移动对油门插值；滑行在世界速度向量上加减速，转向时仍保留惯性。
    const error = (desired.x - velocity.x) ** 2 + (desired.y - velocity.y) ** 2;
    const step = rate * 1.41 * dt;
    if (!sliding || error < step * step || error === 0) velocity = desired;
    else {
      const drag = error > speed * speed ? 1 - 0.05 * dt : 1;
      const x = velocity.x * drag, y = velocity.y * drag;
      const change = stepVector(desired.x - x, desired.y - y, step);
      velocity = { x: f32(x + change.x), y: f32(y + change.y) };
    }
    body.speed = f32(Math.hypot(velocity.x, velocity.y));
    const previousX = worldX, previousY = worldY;
    const desiredY = f32(previousY + f32(velocity.y * dt * yScale));
    worldX = f32(previousX + f32(velocity.x * dt));
    worldY = water ? f32(originY - shorePosition(originY - previousY, originY - desiredY, type, from, until)) : desiredY;
    body.x = f32(worldX - originX);
    body.y = f32(worldY - originY);
    const dx = f32(worldX - previousX), dy = f32(worldY - previousY);
    // 脚按实际位移补偿。预测使用运动速度，碰撞后连续三次未受阻才重新启用。
    if (worldY !== desiredY) recovery = 3;
    else if (recovery > 0 && body.speed > 0) recovery--;
    const lead = stepVector(velocity.x, velocity.y, recovery > 0 ? 0 : Math.min(15, (body.speed * 15) ** 2 * 240));
    const previousHeight = body.height;
    advanceHeight(dt);
    return { dx, dy, dz: body.height - previousHeight, lead };
  }
  return { body, advance, overWater: (y: number) => water && -y >= from && -y < until };
}

/** 脚位在屏幕坐标系中相对机身表示。绘制脚时减去高度，计算腿段朝向时不减。 */
export function sampleMotion(legs: readonly Readonly<Record<string, unknown>>[], movement: Readonly<Record<string, unknown>>,
  seconds: number, options: MotionOptions, globalScale = 1, legFacing?: (bodyAngle: number) => number) {
  validateMotionOptions(options);
  if (!Number.isFinite(globalScale) || !Number.isFinite(seconds) || seconds < 0 || seconds > VISUAL_LIMITS.maxDurationSeconds) {
    throw new Error("RWMOD_VISUAL_WALK_INVALID：移动比例或采样时间无效");
  }
  const { body, advance, overWater } = movementState(movement, options, globalScale);
  const stop = f32((options.stopTime ?? Infinity) * EFFECT_TICKS_PER_SECOND);
  let rotation = legFacing?.(0) ?? 0;
  const all = legs.map(leg => setup(leg, rotation));
  const active = all.filter(leg => !leg.hidden);
  const adjacent = active.map(leg => neighbours(leg, all));
  const ticks = f32(seconds * EFFECT_TICKS_PER_SECOND);
  for (let tick = 0; tick < ticks;) {
    const dt = Math.min(1, ticks - tick, tick < stop ? stop - tick : Infinity);
    const { dx, dy, dz, lead } = advance(dt, tick >= stop);
    tick += dt;
    const lastRotation = rotation;
    rotation = legFacing?.(body.rotation) ?? body.rotation;
    const turn = rotation - lastRotation;
    const heading = vector(rotation - 90);
    const delta = vector(turn);
    let moving = 0;
    let furthest = active[0];
    // 支撑脚相对地面不动。先用同一时刻的脚位确定最远腿，再按配置顺序竞争移动名额。
    for (const leg of active) {
      const foot = leg.foot;
      if (!leg.relative) foot.height = f32(foot.height - dz);
      if (!leg.locked) {
        foot.x = f32(foot.x - dx);
        foot.y = f32(foot.y - dy);
        if (leg.moving) moving++;
      } else if (turn !== 0) {
        const rotated = relativePoint(foot.y, foot.x, delta);
        foot.x = rotated.x;
        foot.y = rotated.y;
        foot.dir = f32(foot.dir + turn);
      }
      const base = relativePoint(leg.x, leg.y, heading);
      leg.goalX = f32(base.x + f32(lead.x * leg.lead));
      leg.goalY = f32(base.y + f32(lead.y * leg.lead));
      leg.error = f32(f32(f32(foot.x - leg.goalX) ** 2) + f32(f32(foot.y - leg.goalY) ** 2));
      if (furthest && leg.error > furthest.error) furthest = leg;
    }
    for (const [index, leg] of active.entries()) {
      const foot = leg.foot;
      const ground = leg.relative ? leg.ground : f32(leg.ground - body.height);
      if (leg.error > 90_000) {
        foot.x = leg.x;
        foot.y = leg.y;
      } else if (leg.error > leg.limit ** 2) {
        const reach = stepVector(foot.x - leg.goalX, foot.y - leg.goalY, leg.limit);
        foot.x = f32(leg.goalX + reach.x);
        foot.y = f32(leg.goalY + reach.y);
        leg.moving = true;
      }
      if (!leg.moving && foot.height <= f32(ground + 0.1) && moving < leg.maxMoving && (!leg.furthestOnly || leg === furthest)) {
        const hold = adjacent[index]!.some(other => other.moving) ? leg.busyHold : leg.hold;
        if (leg.error > hold ** 2) {
          leg.moving = true;
          moving++;
        }
      }
      const rise = dt * leg.heightSpeed;
      if (!leg.moving && !leg.locked) {
        leg.elapsed = 0;
        if (foot.height > ground) {
          foot.height = Math.max(ground, f32(foot.height - rise));
          // 原版在落脚时检测脚下地形，支撑期不随机身过岸而切换。
          if (foot.height === ground) {
            foot.inWater = overWater(body.y + foot.y);
          }
        } else if (foot.inWater && foot.height > ground - 3) {
          foot.height = f32(foot.height - 0.3 * dt);
        }
      } else if (!leg.locked && foot.height <= f32(ground + leg.lift)) {
        if (leg.elapsed < leg.warmup) leg.elapsed += dt;
        else foot.height = f32(foot.height + rise);
      } else {
        const step = dt * leg.speed;
        if (leg.error <= step ** 2) {
          foot.x = leg.goalX;
          foot.y = leg.goalY;
          leg.moving = false;
        } else {
          const delta = stepVector(leg.goalX - foot.x, leg.goalY - foot.y, step);
          foot.x = f32(foot.x + delta.x);
          foot.y = f32(foot.y + delta.y);
        }
        if (leg.locked && foot.height > ground) foot.height = Math.max(ground, f32(foot.height - rise));
        const targetDir = leg.dir + rotation;
        foot.dir = approach(foot.dir, foot.dir + angleDelta(targetDir - foot.dir), leg.turnSpeed * dt);
      }
    }
  }
  const feet = all.map(({ foot, spin }) => ({ ...foot, dir: foot.dir + (spin * ticks) % 360 }));
  return { ...body, feet };
}

export function sampleWalk(legs: readonly Readonly<Record<string, unknown>>[], speed: number, seconds: number) {
  if (!Number.isFinite(speed)) throw new Error("RWMOD_VISUAL_WALK_INVALID：移动速度无效");
  return sampleMotion(legs, { moveSpeed: speed }, seconds, {}).feet;
}
