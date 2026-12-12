// 碰撞与射线检测。纯函数、无随机性，客户端预测和服务端模拟共用。
import { PHYS } from './constants';
import type { Box, Vec3 } from './map';

const EPS = 1e-6;

// ---- 粗筛 ----
// 把方块按俯视方向分到 4 米见方的格子里，移动和重叠检测只看附近格子里的方块。
// 结果和逐个检查全部方块完全一样（取的是最小 / 最大值，和检查顺序无关），只是快：
// 地图里的方块多了（斜坡是一级级的小台阶），手雷弹道试算这类大量调用不会跟着变慢。
const GRID = 4;
/** 方块少于这个数就不分桶了 */
const GRID_MIN_BOXES = 24;

interface BoxGrid {
  count: number;
  minX: number;
  minZ: number;
  nx: number;
  nz: number;
  /** 每个格子里的方块下标 */
  cells: number[][];
}

const grids = new WeakMap<readonly Box[], BoxGrid | null>();

function gridOf(boxes: readonly Box[]): BoxGrid | null {
  const cached = grids.get(boxes);
  if (cached !== undefined && (cached === null ? boxes.length < GRID_MIN_BOXES : cached.count === boxes.length)) return cached;
  let g: BoxGrid | null = null;
  if (boxes.length >= GRID_MIN_BOXES) {
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const b of boxes) {
      minX = Math.min(minX, b.min[0]); maxX = Math.max(maxX, b.max[0]);
      minZ = Math.min(minZ, b.min[2]); maxZ = Math.max(maxZ, b.max[2]);
    }
    const nx = Math.max(1, Math.ceil((maxX - minX) / GRID)), nz = Math.max(1, Math.ceil((maxZ - minZ) / GRID));
    const cells: number[][] = [];
    for (let i = 0; i < nx * nz; i++) cells.push([]);
    g = { count: boxes.length, minX, minZ, nx, nz, cells };
    boxes.forEach((b, k) => {
      const i0 = cellIndex(b.min[0], minX, nx), i1 = cellIndex(b.max[0], minX, nx);
      const j0 = cellIndex(b.min[2], minZ, nz), j1 = cellIndex(b.max[2], minZ, nz);
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) cells[j * nx + i].push(k);
    });
  }
  grids.set(boxes, g);
  return g;
}

function cellIndex(v: number, min: number, n: number): number {
  const i = Math.floor((v - min) / GRID);
  return i < 0 ? 0 : i >= n ? n - 1 : i;
}

/**
 * 沿单一轴移动一个 AABB，返回被方块阻挡后实际能移动的距离。
 * 已经与玩家重叠的方块会被忽略（这样卡进物体时还能走出来）。
 */
export function sweepAxis(boxes: readonly Box[], pmin: number[], pmax: number[], axis: number, delta: number): number {
  if (delta === 0) return 0;
  const fwd = delta > 0;
  const g = gridOf(boxes);
  if (!g) {
    for (let i = 0; i < boxes.length && delta !== 0; i++) delta = sweepOne(boxes[i], pmin, pmax, axis, fwd, delta);
    return delta;
  }
  // 扫过的范围（俯视）：水平移动时沿移动方向加长
  let x0 = pmin[0], x1 = pmax[0], z0 = pmin[2], z1 = pmax[2];
  if (axis === 0) {
    if (fwd) x1 += delta; else x0 += delta;
  } else if (axis === 2) {
    if (fwd) z1 += delta; else z0 += delta;
  }
  const i0 = cellIndex(x0, g.minX, g.nx), i1 = cellIndex(x1, g.minX, g.nx);
  const j0 = cellIndex(z0, g.minZ, g.nz), j1 = cellIndex(z1, g.minZ, g.nz);
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const list = g.cells[j * g.nx + i];
      for (let k = 0; k < list.length; k++) {
        delta = sweepOne(boxes[list[k]], pmin, pmax, axis, fwd, delta);
        if (delta === 0) return 0;
      }
    }
  }
  return delta;
}

/** 一个方块对移动距离的限制：返回被它挡住之后还能走多远 */
function sweepOne(b: Box, pmin: number[], pmax: number[], axis: number, fwd: boolean, delta: number): number {
  const a1 = (axis + 1) % 3;
  const a2 = (axis + 2) % 3;
  if (pmax[a1] <= b.min[a1] + EPS || pmin[a1] >= b.max[a1] - EPS) return delta;
  if (pmax[a2] <= b.min[a2] + EPS || pmin[a2] >= b.max[a2] - EPS) return delta;
  if (fwd) {
    if (pmax[axis] <= b.min[axis] + EPS) {
      const d = b.min[axis] - pmax[axis];
      if (d < delta) return d > 0 ? d : 0;
    }
  } else if (pmin[axis] >= b.max[axis] - EPS) {
    const d = b.max[axis] - pmin[axis];
    if (d > delta) return d < 0 ? d : 0;
  }
  return delta;
}

function boxHit(b: Box, pmin: number[], pmax: number[]): boolean {
  return pmax[0] > b.min[0] + EPS && pmin[0] < b.max[0] - EPS &&
    pmax[1] > b.min[1] + EPS && pmin[1] < b.max[1] - EPS &&
    pmax[2] > b.min[2] + EPS && pmin[2] < b.max[2] - EPS;
}

export function overlapsAny(boxes: readonly Box[], pmin: number[], pmax: number[]): boolean {
  const g = gridOf(boxes);
  if (!g) {
    for (let i = 0; i < boxes.length; i++) if (boxHit(boxes[i], pmin, pmax)) return true;
    return false;
  }
  const i0 = cellIndex(pmin[0], g.minX, g.nx), i1 = cellIndex(pmax[0], g.minX, g.nx);
  const j0 = cellIndex(pmin[2], g.minZ, g.nz), j1 = cellIndex(pmax[2], g.minZ, g.nz);
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const list = g.cells[j * g.nx + i];
      for (let k = 0; k < list.length; k++) if (boxHit(boxes[list[k]], pmin, pmax)) return true;
    }
  }
  return false;
}

export interface RayHit {
  t: number;
  normal: Vec3;
}

/** 射线与 AABB 的 slab 求交，返回命中距离和命中面法线 */
export function rayAABB(o: Vec3, d: Vec3, min: readonly number[], max: readonly number[], maxT: number): RayHit | null {
  let tmin = 0;
  let tmax = maxT;
  let axis = -1;
  let sign = 0;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-12) {
      if (o[i] < min[i] || o[i] > max[i]) return null;
    } else {
      const inv = 1 / d[i];
      let t1 = (min[i] - o[i]) * inv;
      let t2 = (max[i] - o[i]) * inv;
      if (t1 > t2) {
        const tmp = t1;
        t1 = t2;
        t2 = tmp;
      }
      if (t1 > tmin) {
        tmin = t1;
        axis = i;
        sign = d[i] > 0 ? -1 : 1;
      }
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return null;
    }
  }
  const normal: Vec3 = [0, 0, 0];
  if (axis >= 0) normal[axis] = sign;
  else normal[1] = 1;
  return { t: tmin, normal };
}

export function raycastWorld(boxes: readonly Box[], o: Vec3, d: Vec3, maxT: number): RayHit | null {
  let best: RayHit | null = null;
  let limit = maxT;
  for (let i = 0; i < boxes.length; i++) {
    const h = rayAABB(o, d, boxes[i].min, boxes[i].max, limit);
    if (h && h.t < limit) {
      best = h;
      limit = h.t;
    }
  }
  return best;
}

export const ZONE_HEAD = 0;
export const ZONE_BODY = 1;
export const ZONE_LEGS = 2;

const hbMin = [0, 0, 0];
const hbMax = [0, 0, 0];
function setHB(x: number, y0: number, z: number, hw: number, y1: number) {
  hbMin[0] = x - hw; hbMin[1] = y0; hbMin[2] = z - hw;
  hbMax[0] = x + hw; hbMax[1] = y1; hbMax[2] = z + hw;
}

/**
 * 射线与玩家命中盒（头 / 身体 / 腿）求交。x,y,z 为脚底中心。
 * 返回最近命中的部位。
 */
export function raycastPlayer(
  o: Vec3, d: Vec3, maxT: number,
  x: number, y: number, z: number, crouch: boolean,
): { t: number; zone: number } | null {
  const H = crouch ? PHYS.crouchHeight : PHYS.standHeight;
  const legTop = y + H * 0.45;
  const headBot = y + H - 0.32;
  let best: { t: number; zone: number } | null = null;
  let limit = maxT;

  setHB(x, headBot, z, 0.16, y + H);
  let h = rayAABB(o, d, hbMin, hbMax, limit);
  if (h && h.t < limit) { best = { t: h.t, zone: ZONE_HEAD }; limit = h.t; }

  setHB(x, legTop, z, 0.24, headBot);
  h = rayAABB(o, d, hbMin, hbMax, limit);
  if (h && h.t < limit) { best = { t: h.t, zone: ZONE_BODY }; limit = h.t; }

  setHB(x, y, z, 0.2, legTop);
  h = rayAABB(o, d, hbMin, hbMax, limit);
  if (h && h.t < limit) { best = { t: h.t, zone: ZONE_LEGS }; limit = h.t; }

  return best;
}
