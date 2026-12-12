// 投掷物的飞行与反弹。纯函数、无随机性：服务器和所有客户端从同样的初始位置和速度出发，
// 各自一步步算，得到同样的轨迹；真正的引爆（位置、伤害、致盲）仍以服务器为准。
import { TICK_DT } from './constants';
import { MAP, type Vec3 } from './map';
import { raycastWorld, sweepAxis } from './physics';
import { INCENDIARY, SMOKE } from './weapons';

export const NADE = {
  /** 比玩家的重力小，抛物线更平、更好控制落点 */
  gravity: 12,
  /** 左键远投的出手速度（米 / 秒） */
  speed: 17,
  radius: 0.07,
  /** 撞墙 / 落地后保留的速度比例 */
  bounce: 0.42,
  /** 高爆手雷和闪光弹出手后多久引爆（tick） */
  fuse: 96,
  /** 烟雾弹：至少飞这么久，之后停稳了就起烟；一直停不下来的话到这个时间也起烟 */
  smokeMin: 80,
  smokeMax: 300,
  /** 烟雾持续时间（tick） */
  smokeTicks: 18 * 60,
  /** 燃烧弹：一落地就烧起来；一直没落地的话到这个时间在半空爆开（离地太高就烧不起来） */
  fireMax: 150,
  /** 火焰持续时间（tick） */
  fireTicks: 7 * 60,
  /** 火里的人每隔多少 tick 受一次伤害 */
  fireEvery: 12,
} as const;

export interface Nade {
  /** 武器 id（HE / FLASH / SMOKE / INCENDIARY） */
  type: number;
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  /** 出手后经过的 tick 数 */
  age: number;
  /** 已经停稳 */
  rest: boolean;
  /** 已经碰到过地面（或者别的朝上的面）：燃烧弹这时候就烧起来 */
  landed: boolean;
}

export function createNade(type: number, o: Vec3, v: Vec3): Nade {
  return { type, x: o[0], y: o[1], z: o[2], vx: v[0], vy: v[1], vz: v[2], age: 0, rest: false, landed: false };
}

const bmin = [0, 0, 0];
const bmax = [0, 0, 0];

/** 推进一个 tick；返回这一步撞击的速度（没撞到为 0），客户端用它播放弹跳声 */
export function stepNade(n: Nade): number {
  n.age++;
  if (n.rest) return 0;
  const r = NADE.radius;
  n.vy -= NADE.gravity * TICK_DT;
  let hit = 0;
  let grounded = false;
  for (const axis of [1, 0, 2]) {
    const vel = axis === 0 ? n.vx : axis === 1 ? n.vy : n.vz;
    if (vel === 0) continue;
    bmin[0] = n.x - r; bmin[1] = n.y - r; bmin[2] = n.z - r;
    bmax[0] = n.x + r; bmax[1] = n.y + r; bmax[2] = n.z + r;
    const want = vel * TICK_DT;
    const got = sweepAxis(MAP.boxes, bmin, bmax, axis, want);
    if (axis === 0) n.x += got; else if (axis === 1) n.y += got; else n.z += got;
    if (got === want) continue;
    const speed = Math.abs(vel);
    if (axis === 1) {
      if (vel < 0) n.landed = true;
      if (vel < 0 && speed < 1.6) {
        // 落地后弹不起来了：贴着地面滚
        n.vy = 0;
        grounded = true;
      } else {
        n.vy = -vel * NADE.bounce;
        n.vx *= 0.72;
        n.vz *= 0.72;
        hit = Math.max(hit, speed);
      }
    } else {
      if (axis === 0) n.vx = -vel * NADE.bounce; else n.vz = -vel * NADE.bounce;
      hit = Math.max(hit, speed);
    }
  }
  if (grounded) {
    n.vx *= 0.9;
    n.vz *= 0.9;
    if (Math.hypot(n.vx, n.vz) < 0.25) {
      n.vx = 0;
      n.vz = 0;
      n.rest = true;
    }
  }
  return hit;
}

/** 是否该引爆了 */
export function nadeDone(n: Nade): boolean {
  if (n.type === SMOKE) return (n.age >= NADE.smokeMin && n.rest) || n.age >= NADE.smokeMax;
  if (n.type === INCENDIARY) return n.landed || n.age >= NADE.fireMax;
  return n.age >= NADE.fuse;
}

/** 两点之间有没有被墙挡住 */
export function blockedByWorld(a: Vec3, b: Vec3): boolean {
  const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
  const len = Math.hypot(dx, dy, dz);
  if (len < 1e-6) return false;
  return raycastWorld(MAP.boxes, a, [dx / len, dy / len, dz / len], len - 0.02) !== null;
}

/**
 * 燃烧弹的火烧不烧得到脚底在 p 的人（或者地面上的点 p）：火是地面上一个半径 r 的圆，
 * 只烧同一层的（桥下的火烧不到桥上的人），而且不会穿墙。fire 是火焰中心在地面上的位置。
 * lift：从火焰中心上方多高的地方看过去算「没被墙挡住」。油桶炸出来的火，中心就在桶里，要从桶顶上方算。
 */
export function fireReaches(fire: Vec3, p: Vec3, r: number, lift = 0.45): boolean {
  const dx = p[0] - fire[0], dz = p[2] - fire[2];
  if (dx * dx + dz * dz > r * r || Math.abs(p[1] - fire[1]) > 1.3) return false;
  return !blockedByWorld([fire[0], fire[1] + lift, fire[2]], [p[0], p[1] + 0.45, p[2]]);
}

/**
 * 燃烧弹在 p 处爆开时，火焰中心落在哪：正下方 2.5 米以内的地面。离地太高返回 null（烧不起来）。
 */
export function fireGround(p: Vec3): Vec3 | null {
  const hit = raycastWorld(MAP.boxes, [p[0], p[1] + 0.05, p[2]], [0, -1, 0], 2.55);
  return hit ? [p[0], p[1] + 0.05 - hit.t, p[2]] : null;
}

/** 线段 a-b 在球（圆心 c，半径 r）里穿过的长度：视线穿过烟雾多深 */
export function segmentInSphere(a: Vec3, b: Vec3, c: Vec3, r: number): number {
  const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
  const len = Math.hypot(dx, dy, dz);
  if (len < 1e-6) return 0;
  const ux = dx / len, uy = dy / len, uz = dz / len;
  const ox = a[0] - c[0], oy = a[1] - c[1], oz = a[2] - c[2];
  const bq = ox * ux + oy * uy + oz * uz;
  const cq = ox * ox + oy * oy + oz * oz - r * r;
  const disc = bq * bq - cq;
  if (disc <= 0) return 0;
  const sq = Math.sqrt(disc);
  const t0 = Math.max(0, -bq - sq), t1 = Math.min(len, -bq + sq);
  return Math.max(0, t1 - t0);
}

/**
 * 闪光弹对某个人的致盲时长（秒）。
 * @param dist 眼睛到闪光弹的距离
 * @param facing 视线方向与「眼睛 → 闪光弹」方向夹角的余弦：1 为正对，-1 为背对
 */
export function flashDuration(dist: number, facing: number, maxDist: number): number {
  if (dist >= maxDist) return 0;
  const distF = Math.max(0.25, 1 - dist / maxDist);
  // 正对着看最久；侧着看减半；背对只是晃一下
  const angF = facing > 0.55 ? 1 : facing > -0.1 ? 0.45 + (facing + 0.1) * 0.85 : 0.2;
  return 4.6 * distF * angF;
}

/** 高爆手雷在距离 dist 处的伤害（还没算护甲和掩体） */
export function heDamage(damage: number, radius: number, dist: number): number {
  if (dist >= radius) return 0;
  return damage * Math.pow(1 - dist / radius, 1.25);
}
