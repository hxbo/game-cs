// 音效的离线合成：纯计算，不依赖 WebAudio。输出采样数组，由 audio.ts 装进 AudioBuffer 播放。
//
// 枪声按真实枪声的构成分层：
//  - 膛口冲击波：一个瞬间升起、随后回落到负压的压力脉冲（Friedlander 波形），是「砰」的那一下
//  - 裂响：开头一两毫秒的高频爆音（超音速弹头的激波），让枪声「脆」
//  - 火药气体：亮度迅速变暗的噪声，带一点粗糙的颗粒感
//  - 共鸣：枪管 / 机匣的几个共振峰，决定每把枪的音色
//  - 低频：音高迅速下滑的一声闷响，胸口被震一下的感觉
//  - 枪机：复进、闭锁时金属件相撞的声音（一组不成倍数的衰减正弦）
//  - 尾音：墙面的几次回声 + 越来越暗的混响，单独一层，远处的枪声里它的比例更大
// 最后整体过一次软削波：真实枪声的录音都是被压扁的，这一步让声音变「实」。
import type { WeaponModel } from '../shared/weapons';

export type F32 = Float32Array<ArrayBuffer>;
type Rnd = () => number;
type Freq = number | ((t: number) => number);

/** 一个音效的几层采样 */
export interface Layers {
  /** 直达声（单声道） */
  dry: F32;
  /** 场地回声（立体声）。尾音没有高频，用 tailRate 这个较低的采样率渲染，省时间 */
  tail?: [F32, F32];
  tailRate?: number;
  /** 枪机的金属声（单声道） */
  mech?: F32;
  /** 播放音量 */
  gain: number;
}

export type GunModel = Exclude<WeaponModel, 'knife' | 'bomb' | 'he' | 'flash' | 'smoke' | 'incendiary'>;
export type BlastKind = 'he' | 'flash' | 'c4';
export type MechKind =
  | 'magout' | 'magin' | 'charge' | 'dry' | 'draw' | 'shell' | 'bolt' | 'pump' | 'bounce' | 'pin';

// ---------------------------------------------------------------- 基础运算

const TAU = Math.PI * 2;

function rng(seed: number): Rnd {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function white(n: number, rnd: Rnd): F32 {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = rnd() * 2 - 1;
  return x;
}

/** 状态变量滤波器（原地处理）。截止频率可以随时间变化，变化时也保持稳定 */
function svf(x: F32, sr: number, mode: 'lp' | 'bp' | 'hp', fc: Freq, q = 0.707): F32 {
  const k = 1 / q;
  const fn = typeof fc === 'function' ? fc : null;
  let a1 = 0, a2 = 0, a3 = 0, ic1 = 0, ic2 = 0;
  const set = (f: number) => {
    const g = Math.tan((Math.PI * Math.min(Math.max(f, 20), sr * 0.45)) / sr);
    a1 = 1 / (1 + g * (g + k));
    a2 = g * a1;
    a3 = g * a2;
  };
  if (!fn) set(fc as number);
  const m = mode === 'lp' ? 0 : mode === 'bp' ? 1 : 2;
  for (let i = 0; i < x.length; i++) {
    if (fn && (i & 31) === 0) set(fn(i / sr));
    const v3 = x[i] - ic2;
    const v1 = a1 * ic1 + a2 * v3;
    const v2 = ic2 + a2 * ic1 + a3 * v3;
    ic1 = 2 * v1 - ic1;
    ic2 = 2 * v2 - ic2;
    x[i] = m === 0 ? v2 : m === 1 ? k * v1 : x[i] - k * v1 - v2;
  }
  return x;
}

/** 缩放到均方根为 1：滤波后的噪声响度差别很大，统一之后各层的音量才好比较 */
function unit(x: F32): F32 {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  const k = s > 0 ? 1 / Math.sqrt(s / x.length) : 0;
  for (let i = 0; i < x.length; i++) x[i] *= k;
  return x;
}

function peakOf(x: F32): number {
  let p = 0;
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(x[i]);
    if (a > p) p = a;
  }
  return p;
}

function normalize(x: F32, to: number): F32 {
  const p = peakOf(x);
  if (p > 0) for (let i = 0; i < x.length; i++) x[i] *= to / p;
  return x;
}

/** 软削波：把峰值压扁、把主体抬起来 */
function saturate(x: F32, drive: number): F32 {
  normalize(x, 1);
  const k = 1 / Math.tanh(drive);
  for (let i = 0; i < x.length; i++) x[i] = Math.tanh(x[i] * drive) * k;
  return x;
}

function fadeOut(x: F32, sr: number, dur: number): F32 {
  const m = Math.min(x.length, Math.floor(dur * sr));
  for (let i = 0; i < m; i++) x[x.length - m + i] *= 1 - (i + 1) / m;
  return x;
}

/** 给噪声加颗粒感：音量跟着一段低频噪声起伏 */
function rough(x: F32, sr: number, rate: number, depth: number, rnd: Rnd): F32 {
  const m = unit(svf(white(x.length, rnd), sr, 'lp', rate, 0.7));
  for (let i = 0; i < x.length; i++) x[i] *= Math.max(0, 1 + depth * m[i]);
  return x;
}

/** out += x · level · env(t)，从 at 秒开始 */
function mix(out: F32, sr: number, x: F32, at: number, level: number, env?: (t: number) => number) {
  const i0 = Math.floor(at * sr);
  const m = Math.min(x.length, out.length - i0);
  for (let i = 0; i < m; i++) out[i0 + i] += x[i] * level * (env ? env(i / sr) : 1);
}

/** 一层滤波噪声：滤波 → 统一响度 →（可选）加颗粒 → 按包络混进去 */
function noiseLayer(
  out: F32, sr: number, rnd: Rnd, at: number, dur: number, mode: 'lp' | 'bp' | 'hp', fc: Freq, q: number,
  level: number, env: (t: number) => number, grain?: [rate: number, depth: number],
) {
  const n = Math.max(8, Math.min(out.length - Math.floor(at * sr), Math.floor(dur * sr)));
  const x = unit(svf(white(n, rnd), sr, mode, fc, q));
  if (grain) rough(x, sr, grain[0], grain[1], rnd);
  mix(out, sr, x, at, level, env);
}

/** 冲击波的压力脉冲：瞬间升到峰值，过 T 秒后回落到负压，再慢慢回零 */
function pulse(out: F32, sr: number, at: number, T: number, level: number) {
  const i0 = Math.floor(at * sr);
  const m = Math.min(out.length - i0, Math.floor(T * 14 * sr));
  for (let i = 0; i < m; i++) {
    const x = i / sr / T;
    out[i0 + i] += level * (1 - x) * Math.exp(-x);
  }
}

/** 音高从 f0 迅速滑到 f1 的低频，带一点失真 */
function thump(
  out: F32, sr: number, at: number, f0: number, f1: number, drop: number, decay: number, level: number, drive = 2,
) {
  const i0 = Math.floor(at * sr);
  const m = Math.min(out.length - i0, Math.floor(decay * 8 * sr));
  const k = 1 / Math.tanh(drive);
  let ph = 0;
  for (let i = 0; i < m; i++) {
    const t = i / sr;
    ph += (TAU * (f1 + (f0 - f1) * Math.exp(-t / drop))) / sr;
    const a = Math.exp(-t / decay) * (1 - Math.exp(-t / 0.0008));
    out[i0 + i] += level * k * Math.tanh(drive * a * Math.sin(ph));
  }
}

/** 金属件被敲了一下：一组不成倍数的衰减正弦，频率越高衰减越快 */
function modal(out: F32, sr: number, at: number, freqs: readonly number[], decay: number, level: number, rnd: Rnd) {
  const i0 = Math.floor(at * sr);
  freqs.forEach((f, k) => {
    const fk = f * (1 + (rnd() - 0.5) * 0.04);
    const tk = decay / Math.sqrt(fk / freqs[0]);
    const a = (level * (0.55 + 0.45 * rnd())) / (1 + k * 0.35);
    const ph = rnd() * TAU;
    const m = Math.min(out.length - i0, Math.floor(tk * 9 * sr));
    for (let i = 0; i < m; i++) {
      const t = i / sr;
      out[i0 + i] += a * Math.sin(TAU * fk * t + ph) * Math.exp(-t / tk);
    }
  });
}

interface Hit { at: number; f: readonly number[]; decay: number; level: number; click: number; thunk?: number }
interface Slide { at: number; dur: number; f: number; level: number }

/** 金属撞击：共振 + 一下短促的噪声 +（可选）闷的一声 */
function hit(out: F32, sr: number, rnd: Rnd, h: Hit) {
  modal(out, sr, h.at, h.f, h.decay, h.level * 0.6, rnd);
  noiseLayer(out, sr, rnd, h.at, 0.03, 'bp', h.click, 1.2, h.level * 0.55, (t) => Math.exp(-t / 0.0028));
  if (h.thunk) thump(out, sr, h.at, h.thunk * 1.5, h.thunk, 0.008, 0.013, h.level * 0.5, 1);
}

/** 金属件互相滑动的摩擦声 */
function slide(out: F32, sr: number, rnd: Rnd, s: Slide) {
  noiseLayer(
    out, sr, rnd, s.at, s.dur, 'bp', (t) => s.f * (0.85 + (0.4 * t) / s.dur), 1.4, s.level,
    (t) => Math.pow(Math.sin((Math.PI * Math.min(t, s.dur)) / s.dur), 1.5), [170, 0.7],
  );
}

// ---------------------------------------------------------------- 场地回声

interface TailSpec {
  len: number;
  /** 第一次回声的延迟（秒）：离最近的墙有多远 */
  slap: number;
  taps: number;
  /** 回声的音量（相对直达声） */
  echo: number;
  /** 混响衰减到 37% 的时间 */
  decay: number;
  /** 混响开头的亮度（Hz），之后越来越暗 */
  lp: number;
  diffuse: number;
  /** 低频滚动声的中心频率和音量 */
  rumbleF: number;
  rumble: number;
}

/** 尾音的采样率是直达声的几分之一 */
const TAIL_DIV = 3;

function renderTail(dry: F32, full: number, rnd: Rnd, s: TailSpec): [F32, F32] {
  const sr = full / TAIL_DIV;
  const n = Math.floor(s.len * sr);
  // 回声比直达声暗：越晚到的回声走得越远，高频损失越多。滤掉高频之后再抽点降采样
  const down = (x: F32, lp: number): F32 => {
    svf(svf(x, full, 'lp', Math.min(lp, full / 7), 0.6), full, 'lp', full / 7, 0.7);
    const y = new Float32Array(Math.ceil(x.length / TAIL_DIV));
    for (let i = 0; i < y.length; i++) y[i] = x[i * TAIL_DIV];
    return y;
  };
  const bright = down(dry.slice(), s.lp * 1.3);
  const dark = down(dry.slice(), s.lp * 0.45);
  const ch = (): F32 => {
    const out = new Float32Array(n);
    for (let k = 0; k < s.taps; k++) {
      const at = s.slap * (0.75 + k * 0.8 + rnd() * 0.5);
      const g = ((s.echo * (0.55 + 0.45 * rnd())) / (1 + k * 0.75)) * (rnd() < 0.5 ? -1 : 1);
      mix(out, sr, k < 2 ? bright : dark, at, g);
    }
    const start = s.slap * 0.5;
    const env = (t: number) => 1 - Math.exp(-t / (s.slap * 0.35));
    noiseLayer(
      out, sr, rnd, start, s.len, 'lp', (t) => 280 + (s.lp * 1.5 - 280) * Math.exp(-t / (s.decay * 0.7)), 0.7,
      s.diffuse, (t) => env(t) * Math.exp(-t / s.decay), [13, 0.45],
    );
    noiseLayer(
      out, sr, rnd, start, s.len, 'bp', s.rumbleF, 0.8,
      s.rumble, (t) => env(t) * Math.exp(-t / (s.decay * 1.3)), [7, 0.4],
    );
    return fadeOut(out, sr, s.len * 0.25);
  };
  return [ch(), ch()];
}

// ---------------------------------------------------------------- 枪声

interface GunSpec {
  gain: number;
  len: number;
  /** 冲击波正压持续时间（秒）：越长越低沉 */
  pulseT: number;
  pulse: number;
  /** 低频：起止频率、音高下滑的快慢、衰减时间、音量 */
  subF0: number; subF1: number; subDrop: number; subDecay: number; sub: number;
  /** 低频噪声的音量：纯正弦的低频听起来像电子鼓，掺上噪声才像爆炸 */
  boom: number;
  /** 裂响：高通频率、衰减时间、音量 */
  crackHp: number; crackDecay: number; crack: number;
  /** 火药气体：亮度从 gasHi 降到 gasLo 的快慢、音量衰减时间、音量 */
  gasHi: number; gasLo: number; gasSweep: number; gasDecay: number; gas: number;
  /** 共振峰：[频率, Q, 衰减时间, 音量] */
  formants: readonly (readonly [number, number, number, number])[];
  /** 枪机：共振频率、衰减时间、开火后多久复进到位 */
  mechF: readonly number[]; mechDecay: number; boltAt: number;
  /** 尾音：衰减时间、亮度、第一次回声的延迟、回声 / 混响音量 */
  tailDecay: number; tailLp: number; slap: number; echo: number; diffuse: number;
  drive: number;
}

const GUNS: Record<GunModel, GunSpec> = {
  // 7.62 步枪：厚、冲，中频发「闷」，枪机声明显
  rifle: {
    gain: 0.86, len: 0.42, pulseT: 0.0009, pulse: 1.0,
    subF0: 155, subF1: 56, subDrop: 0.024, subDecay: 0.045, sub: 0.75, boom: 0.6,
    crackHp: 2600, crackDecay: 0.0016, crack: 0.8,
    gasHi: 6500, gasLo: 600, gasSweep: 0.03, gasDecay: 0.046, gas: 0.5,
    formants: [[620, 2, 0.04, 1.0], [1450, 2.2, 0.022, 0.6]],
    mechF: [1750, 2630, 3980, 5340], mechDecay: 0.022, boltAt: 0.048,
    tailDecay: 0.34, tailLp: 2600, slap: 0.07, echo: 0.3, diffuse: 0.06,
    drive: 2.3,
  },
  // 5.56 卡宾枪：更亮、更脆，低频少一些
  carbine: {
    gain: 0.78, len: 0.36, pulseT: 0.0006, pulse: 1.0,
    subF0: 195, subF1: 72, subDrop: 0.018, subDecay: 0.034, sub: 0.55, boom: 0.45,
    crackHp: 3200, crackDecay: 0.0013, crack: 0.9,
    gasHi: 7500, gasLo: 800, gasSweep: 0.022, gasDecay: 0.036, gas: 0.5,
    formants: [[900, 2.2, 0.03, 0.95], [2100, 2.3, 0.017, 0.6]],
    mechF: [2100, 3150, 4700, 6200], mechDecay: 0.026, boltAt: 0.042,
    tailDecay: 0.3, tailLp: 3200, slap: 0.065, echo: 0.3, diffuse: 0.06,
    drive: 2.1,
  },
  // 9mm 冲锋枪：短促的「啪」，声音轻、连起来发脆
  smg: {
    gain: 0.64, len: 0.28, pulseT: 0.0005, pulse: 1.0,
    subF0: 235, subF1: 96, subDrop: 0.014, subDecay: 0.024, sub: 0.45, boom: 0.35,
    crackHp: 3000, crackDecay: 0.001, crack: 0.65,
    gasHi: 6500, gasLo: 900, gasSweep: 0.015, gasDecay: 0.022, gas: 0.5,
    formants: [[1150, 2.3, 0.022, 1.0], [2500, 2.6, 0.012, 0.5]],
    mechF: [2400, 3700, 5300, 7100], mechDecay: 0.014, boltAt: 0.034,
    tailDecay: 0.2, tailLp: 3000, slap: 0.06, echo: 0.26, diffuse: 0.05,
    drive: 1.9,
  },
  // 12 号霰弹枪：又宽又闷的一大声
  shotgun: {
    gain: 0.96, len: 0.6, pulseT: 0.0014, pulse: 1.0,
    subF0: 112, subF1: 40, subDrop: 0.035, subDecay: 0.075, sub: 0.85, boom: 0.8,
    crackHp: 1800, crackDecay: 0.0025, crack: 0.7,
    gasHi: 5500, gasLo: 400, gasSweep: 0.045, gasDecay: 0.085, gas: 0.7,
    formants: [[380, 1.8, 0.06, 1.0], [900, 2, 0.038, 0.65]],
    mechF: [1500, 2300, 3400], mechDecay: 0.012, boltAt: 0.03,
    tailDecay: 0.46, tailLp: 2000, slap: 0.08, echo: 0.32, diffuse: 0.075,
    drive: 2.6,
  },
  // 大口径狙击枪：很响的裂响 + 沉重的低频 + 很长的尾音
  sniper: {
    gain: 1.0, len: 0.7, pulseT: 0.0012, pulse: 1.0,
    subF0: 122, subF1: 38, subDrop: 0.04, subDecay: 0.09, sub: 0.9, boom: 0.8,
    crackHp: 2400, crackDecay: 0.0022, crack: 1.1,
    gasHi: 7500, gasLo: 450, gasSweep: 0.04, gasDecay: 0.078, gas: 0.6,
    formants: [[520, 2, 0.055, 1.0], [1500, 2.2, 0.032, 0.6]],
    mechF: [1600, 2500, 3900], mechDecay: 0.014, boltAt: 0.03,
    tailDecay: 0.68, tailLp: 2400, slap: 0.09, echo: 0.36, diffuse: 0.09,
    drive: 2.8,
  },
  // 9mm 手枪：干脆的「啪」，套筒声清楚
  pistol: {
    gain: 0.68, len: 0.3, pulseT: 0.00055, pulse: 1.0,
    subF0: 215, subF1: 86, subDrop: 0.016, subDecay: 0.028, sub: 0.5, boom: 0.4,
    crackHp: 2800, crackDecay: 0.0012, crack: 0.7,
    gasHi: 6500, gasLo: 800, gasSweep: 0.018, gasDecay: 0.028, gas: 0.5,
    formants: [[980, 2.1, 0.026, 1.0], [2300, 2.6, 0.014, 0.5]],
    mechF: [2900, 4300, 6100], mechDecay: 0.012, boltAt: 0.04,
    tailDecay: 0.25, tailLp: 2800, slap: 0.065, echo: 0.28, diffuse: 0.055,
    drive: 2.0,
  },
  // 大口径手枪：声音大而低沉，像一门小炮
  deagle: {
    gain: 0.92, len: 0.5, pulseT: 0.0011, pulse: 1.0,
    subF0: 135, subF1: 46, subDrop: 0.03, subDecay: 0.06, sub: 0.85, boom: 0.7,
    crackHp: 2200, crackDecay: 0.002, crack: 0.9,
    gasHi: 6000, gasLo: 500, gasSweep: 0.035, gasDecay: 0.06, gas: 0.6,
    formants: [[480, 2, 0.05, 1.0], [1250, 2.2, 0.027, 0.6]],
    mechF: [1900, 2850, 4400], mechDecay: 0.02, boltAt: 0.06,
    tailDecay: 0.44, tailLp: 2200, slap: 0.075, echo: 0.33, diffuse: 0.075,
    drive: 2.5,
  },
};

/** 渲染一把枪的一个变体：同一把枪的几个变体细节略有不同，连射时不会像机器 */
export function renderGun(model: GunModel, variant: number, sr: number): Layers {
  const s = GUNS[model];
  const rnd = rng(model.length * 7919 + model.charCodeAt(1) * 131 + variant * 104729 + 17);
  const j = (v: number, amt = 0.04) => v * (1 + (rnd() * 2 - 1) * amt);
  const dry = new Float32Array(Math.floor(s.len * sr));

  pulse(dry, sr, 0, j(s.pulseT), s.pulse);
  thump(dry, sr, 0, j(s.subF0), j(s.subF1), s.subDrop, s.subDecay, j(s.sub, 0.08));
  noiseLayer(
    dry, sr, rnd, 0, s.subDecay * 12, 'bp', j(s.subF0), 0.7, j(s.boom, 0.08),
    (t) => Math.exp(-t / (s.subDecay * 1.6)), [60, 0.7],
  );
  noiseLayer(
    dry, sr, rnd, 0, s.crackDecay * 40, 'hp', j(s.crackHp), 0.8, j(s.crack, 0.08),
    (t) => Math.exp(-t / s.crackDecay) + 0.12 * Math.exp(-t / (s.crackDecay * 6)),
  );
  noiseLayer(
    dry, sr, rnd, 0, s.len, 'lp', (t) => s.gasLo + (s.gasHi - s.gasLo) * Math.exp(-t / s.gasSweep), 0.9,
    j(s.gas, 0.08), (t) => 0.8 * Math.exp(-t / s.gasDecay) + 0.2 * Math.exp(-t / (s.gasDecay * 3.5)), [220, 0.6],
  );
  for (const [f, q, d, l] of s.formants) {
    noiseLayer(dry, sr, rnd, 0, d * 10, 'bp', j(f), q, j(l, 0.08), (t) => Math.exp(-t / d));
  }
  // 地面反射：晚几毫秒到、弱一些的第二下。真实录音里枪声开头的「重影」就是它
  const g0 = Math.floor(j(0.0068, 0.12) * sr);
  for (let i = dry.length - 1; i >= g0; i--) dry[i] += dry[i - g0] * 0.24;
  saturate(dry, s.drive);
  svf(dry, sr, 'hp', 30, 0.7);
  normalize(fadeOut(dry, sr, 0.03), 0.95);

  const mech = new Float32Array(Math.floor((s.boltAt + 0.16) * sr));
  // 击发、枪机后坐到底、复进闭锁：三下金属声
  hit(mech, sr, rnd, { at: 0.001, f: s.mechF, decay: s.mechDecay * 0.7, level: 0.45, click: s.mechF[0] * 1.6 });
  hit(mech, sr, rnd, {
    at: s.boltAt * 0.5, f: s.mechF.map((f) => f * 0.82), decay: s.mechDecay * 0.8, level: 0.5, click: s.mechF[0],
  });
  hit(mech, sr, rnd, { at: s.boltAt, f: s.mechF, decay: s.mechDecay, level: 1, click: s.mechF[0] * 1.3, thunk: 240 });
  normalize(fadeOut(mech, sr, 0.02), 0.9);

  const tail = renderTail(dry, sr, rnd, {
    len: s.slap * 5 + s.tailDecay * 4.2, slap: s.slap, taps: 6, echo: s.echo,
    decay: s.tailDecay, lp: s.tailLp, diffuse: s.diffuse, rumbleF: 150, rumble: s.diffuse * 0.7,
  });
  return { dry, mech, tail, tailRate: sr / TAIL_DIV, gain: s.gain };
}

// ---------------------------------------------------------------- 爆炸

interface BlastSpec {
  gain: number;
  len: number;
  pulseT: number;
  subF0: number; subF1: number; subDrop: number; subDecay: number; sub: number;
  crackHp: number; crackDecay: number; crack: number;
  /** 爆炸主体：亮度从 hi 降到 lo 的快慢、音量衰减时间、音量 */
  blastHi: number; blastLo: number; blastSweep: number; blastDecay: number; blast: number;
  /** 中频的撕裂声 */
  crunchF: number; crunchDecay: number; crunch: number;
  /** 飞溅的碎片：数量、持续多久 */
  debris: number; debrisLen: number;
  /** 弹体的金属余响（闪光弹） */
  ring?: readonly number[];
  tail: TailSpec;
  drive: number;
}

const BLASTS: Record<BlastKind, BlastSpec> = {
  // 高爆手雷：先是一声极脆的炸响，紧跟着低沉的轰声，然后是碎片落地和远处的回声
  he: {
    gain: 1.25, len: 1.7, pulseT: 0.0022,
    subF0: 108, subF1: 30, subDrop: 0.07, subDecay: 0.28, sub: 1.15,
    crackHp: 1500, crackDecay: 0.004, crack: 0.8,
    blastHi: 6000, blastLo: 160, blastSweep: 0.06, blastDecay: 0.075, blast: 0.9,
    crunchF: 450, crunchDecay: 0.12, crunch: 0.8,
    debris: 46, debrisLen: 1.4,
    tail: { len: 3.4, slap: 0.11, taps: 5, echo: 0.3, decay: 0.85, lp: 1800, diffuse: 0.1, rumbleF: 75, rumble: 0.1 },
    drive: 2.8,
  },
  // 闪光弹：很亮、很尖的一声「乓」，几乎没有低频，带一点金属余响
  flash: {
    gain: 1.1, len: 0.8, pulseT: 0.0008,
    subF0: 230, subF1: 80, subDrop: 0.02, subDecay: 0.05, sub: 0.4,
    crackHp: 2500, crackDecay: 0.005, crack: 1.3,
    blastHi: 9000, blastLo: 1200, blastSweep: 0.03, blastDecay: 0.035, blast: 0.8,
    crunchF: 1100, crunchDecay: 0.04, crunch: 0.6,
    debris: 0, debrisLen: 0,
    ring: [2350, 3720, 5150, 6900],
    tail: { len: 1.8, slap: 0.08, taps: 5, echo: 0.3, decay: 0.4, lp: 4200, diffuse: 0.08, rumbleF: 180, rumble: 0.03 },
    drive: 2.2,
  },
  // C4：更大、更低、更久
  c4: {
    gain: 1.45, len: 3.2, pulseT: 0.004,
    subF0: 86, subF1: 22, subDrop: 0.12, subDecay: 0.7, sub: 1.3,
    crackHp: 1100, crackDecay: 0.006, crack: 0.7,
    blastHi: 5000, blastLo: 110, blastSweep: 0.07, blastDecay: 0.17, blast: 1.0,
    crunchF: 300, crunchDecay: 0.3, crunch: 0.9,
    debris: 120, debrisLen: 2.8,
    tail: { len: 6, slap: 0.16, taps: 6, echo: 0.32, decay: 1.5, lp: 1400, diffuse: 0.12, rumbleF: 55, rumble: 0.14 },
    drive: 3.2,
  },
};

export function renderBlast(kind: BlastKind, variant: number, sr: number): Layers {
  const s = BLASTS[kind];
  const rnd = rng(kind.charCodeAt(0) * 9973 + variant * 7907 + 5);
  const j = (v: number, amt = 0.05) => v * (1 + (rnd() * 2 - 1) * amt);
  const dry = new Float32Array(Math.floor(s.len * sr));

  pulse(dry, sr, 0, j(s.pulseT), 1);
  thump(dry, sr, 0, j(s.subF0), j(s.subF1), s.subDrop, s.subDecay, s.sub, 3);
  noiseLayer(
    dry, sr, rnd, 0, s.crackDecay * 40, 'hp', j(s.crackHp), 0.8, s.crack,
    (t) => Math.exp(-t / s.crackDecay) + 0.3 * Math.exp(-t / (s.crackDecay * 8)),
  );
  noiseLayer(
    dry, sr, rnd, 0, s.len, 'lp', (t) => s.blastLo + (s.blastHi - s.blastLo) * Math.exp(-t / s.blastSweep), 0.8,
    s.blast, (t) => 0.65 * Math.exp(-t / s.blastDecay) + 0.35 * Math.exp(-t / (s.blastDecay * 4)), [90, 0.8],
  );
  noiseLayer(
    dry, sr, rnd, 0, s.crunchDecay * 9, 'bp', j(s.crunchF), 1.1, s.crunch,
    (t) => Math.exp(-t / s.crunchDecay), [55, 0.9],
  );
  if (s.ring) modal(dry, sr, 0.002, s.ring, 0.09, 0.14, rnd);
  saturate(dry, s.drive);

  // 碎片：一粒粒很短的沙石 / 弹片声，开始密、后面稀，夹着几下土块落地的闷响
  for (let k = 0; k < s.debris; k++) {
    const at = 0.07 + s.debrisLen * 0.85 * Math.pow(rnd(), 1.7);
    const a = (0.03 + 0.09 * rnd()) * Math.exp(-at / (s.debrisLen * 0.45));
    if (rnd() < 0.22) {
      const d = 0.012 + 0.02 * rnd();
      noiseLayer(dry, sr, rnd, at, d * 6, 'lp', 220 + 260 * rnd(), 0.9, a * 1.6, (t) => Math.exp(-t / d));
    } else {
      const d = 0.002 + 0.007 * rnd();
      noiseLayer(dry, sr, rnd, at, d * 7, 'bp', 1500 * Math.pow(4.5, rnd()), 3 + 4 * rnd(), a, (t) => Math.exp(-t / d));
    }
  }
  svf(dry, sr, 'hp', 24, 0.7);
  normalize(fadeOut(dry, sr, 0.08), 0.95);

  const tail = renderTail(dry, sr, rnd, s.tail);
  return { dry, tail, tailRate: sr / TAIL_DIV, gain: s.gain };
}

// ---------------------------------------------------------------- 机械声

const MECH: Record<MechKind, { len: number; hits: Hit[]; slides?: Slide[] }> = {
  // 卸弹匣：卡榫松开，弹匣滑出来
  magout: {
    len: 0.2,
    hits: [{ at: 0, f: [1400, 2250, 3300], decay: 0.012, level: 0.8, click: 1800, thunk: 260 }],
    slides: [{ at: 0.02, dur: 0.1, f: 2400, level: 0.22 }],
  },
  // 装弹匣：插进去，「咔」一声到位
  magin: {
    len: 0.24,
    hits: [{ at: 0.075, f: [1250, 1980, 3050, 4400], decay: 0.016, level: 1, click: 1500, thunk: 190 }],
    slides: [{ at: 0, dur: 0.075, f: 2000, level: 0.2 }],
  },
  // 拉枪栓：拉到底，松手复进
  charge: {
    len: 0.36,
    hits: [
      { at: 0, f: [1700, 2700, 4100], decay: 0.012, level: 0.6, click: 2500 },
      { at: 0.16, f: [1500, 2400, 3700, 5200], decay: 0.02, level: 1, click: 2200, thunk: 220 },
    ],
    slides: [{ at: 0.01, dur: 0.11, f: 3000, level: 0.22 }],
  },
  // 空枪：击锤落空
  dry: { len: 0.1, hits: [{ at: 0, f: [2600, 4100, 5600], decay: 0.008, level: 0.8, click: 3200 }] },
  // 掏枪：手和枪身摩擦，握稳时一声轻响
  draw: {
    len: 0.25,
    hits: [{ at: 0.11, f: [1900, 3000, 4500], decay: 0.008, level: 0.6, click: 2400 }],
    slides: [{ at: 0, dur: 0.13, f: 950, level: 0.4 }],
  },
  // 霰弹枪压一发弹
  shell: {
    len: 0.2,
    hits: [{ at: 0.05, f: [1100, 1750, 2900], decay: 0.014, level: 0.9, click: 1500, thunk: 210 }],
    slides: [{ at: 0, dur: 0.055, f: 1700, level: 0.25 }],
  },
  // 狙击枪拉栓：抬起、后拉到底、推回、下压（时间点和 viewmodel.ts 里拉栓的动画对齐）
  bolt: {
    len: 0.6,
    hits: [
      { at: 0, f: [1500, 2350, 3600], decay: 0.014, level: 0.7, click: 2000 },
      { at: 0.225, f: [1300, 2100, 3300], decay: 0.012, level: 0.8, click: 1700, thunk: 200 },
      { at: 0.36, f: [1600, 2500, 3900, 5400], decay: 0.018, level: 1, click: 2400, thunk: 230 },
      { at: 0.45, f: [2100, 3300], decay: 0.008, level: 0.45, click: 2800 },
    ],
    slides: [{ at: 0.09, dur: 0.13, f: 2600, level: 0.2 }, { at: 0.24, dur: 0.12, f: 2900, level: 0.2 }],
  },
  // 霰弹枪上膛：护木后拉到底、前推到位（时间点和 viewmodel.ts 里护木的动画对齐）
  pump: {
    len: 0.6,
    hits: [
      { at: 0.2, f: [900, 1450, 2300], decay: 0.02, level: 0.9, click: 1300, thunk: 160 },
      { at: 0.39, f: [1000, 1600, 2600, 3900], decay: 0.022, level: 1, click: 1600, thunk: 180 },
    ],
    slides: [{ at: 0.08, dur: 0.12, f: 1500, level: 0.3 }, { at: 0.27, dur: 0.12, f: 1800, level: 0.3 }],
  },
  // 手雷落地：铁壳子磕在地上
  bounce: {
    len: 0.3,
    hits: [{ at: 0, f: [1250, 2380, 3620, 5100, 6800], decay: 0.03, level: 1, click: 2800, thunk: 320 }],
  },
  // 拉环：保险销拔出，握片弹开
  pin: {
    len: 0.3,
    hits: [
      { at: 0, f: [3900, 5600, 7400], decay: 0.02, level: 0.8, click: 4500 },
      { at: 0.045, f: [3100, 4700, 6600], decay: 0.045, level: 0.6, click: 3600 },
    ],
  },
};

export function renderMech(kind: MechKind, variant: number, sr: number): Layers {
  const s = MECH[kind];
  const rnd = rng(kind.length * 6151 + kind.charCodeAt(0) * 193 + variant * 3571 + 3);
  const dry = new Float32Array(Math.floor(s.len * sr));
  for (const h of s.hits) hit(dry, sr, rnd, h);
  for (const sl of s.slides ?? []) slide(dry, sr, rnd, sl);
  normalize(fadeOut(dry, sr, 0.02), 0.9);
  return { dry, gain: 1 };
}
