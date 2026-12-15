/** visual/1.0 对外稳定资源上限；服务、worker 与纯算法共享这些数值。 */
export const VISUAL_LIMITS = {
  requestBodyBytes: 256 * 1024 * 1024,
  totalPixels: 64_000_000,
  maxSide: 16_384,
  maxKeyframes: 50_000,
  maxDurationSeconds: 1_800,
  maxParticles: 10_000,
  maxEffectDepth: 8,
  maxEffectFrameSnapshots: 120_000,
  syncTimeoutMs: 120_000,
  heavyConcurrency: 1,
} as const;

export type VisualLimitName = keyof typeof VISUAL_LIMITS;
