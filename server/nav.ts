// AI 队员用的寻路网格：把地图切成 0.5 米的格子，从出生点开始洪泛，
// 找出所有「不用跳就能走到」的格子（会走楼梯，不会跳箱子），然后在上面做 A*。
import { PHYS } from '../shared/constants';
import { MAP, type GameMap, type Zone } from '../shared/map';
import { overlapsAny } from '../shared/physics';

const CELL = 0.5;
const STEP = PHYS.stepHeight + 1e-3;
/** 网格边长（格），跟着当前地图的大小走 */
let N = 0;

export type P2 = [number, number];

const center = (i: number) => -MAP.half + (i + 0.5) * CELL;
const cellOf = (v: number) => Math.max(0, Math.min(N - 1, Math.floor((v + MAP.half) / CELL)));

/** 每个格子的站立高度；走不到的格子为 NaN */
let height = new Float32Array(0);
/** 周围 8 格都能走的格子（离墙有余量），寻路时优先走这些 */
let roomy = new Uint8Array(0);
/** 网格是给哪张地图建的（换了地图要重建） */
let builtFor: GameMap | null = null;

const pmin = [0, 0, 0];
const pmax = [0, 0, 0];

/** 在 (x, z) 处、高度 near 附近能站住的高度；站不了返回 NaN */
function standAt(x: number, z: number, near: number): number {
  const hw = PHYS.halfWidth;
  let best = NaN;
  for (const b of MAP.boxes) {
    if (x + hw <= b.min[0] || x - hw >= b.max[0] || z + hw <= b.min[2] || z - hw >= b.max[2]) continue;
    const top = b.max[1];
    if (Math.abs(top - near) > STEP) continue;
    if (!Number.isNaN(best) && top <= best) continue;
    pmin[0] = x - hw; pmin[1] = top; pmin[2] = z - hw;
    pmax[0] = x + hw; pmax[1] = top + PHYS.standHeight; pmax[2] = z + hw;
    if (!overlapsAny(MAP.boxes, pmin, pmax)) best = top;
  }
  return best;
}

function build() {
  if (builtFor === MAP) return;
  builtFor = MAP;
  N = Math.round((MAP.half * 2) / CELL);
  height = new Float32Array(N * N).fill(NaN);
  roomy = new Uint8Array(N * N);
  gScore = new Float32Array(N * N);
  came = new Int32Array(N * N);
  stamp = new Uint32Array(N * N);
  closed = new Uint32Array(N * N);
  fScore = new Float32Array(N * N);
  run = 0;
  const queue: number[] = [];
  for (const side of MAP.spawns) {
    for (const sp of side) {
      const i = cellOf(sp.x), j = cellOf(sp.z);
      const h = standAt(center(i), center(j), sp.y);
      if (!Number.isNaN(h) && Number.isNaN(height[j * N + i])) {
        height[j * N + i] = h;
        queue.push(j * N + i);
      }
    }
  }
  for (let q = 0; q < queue.length; q++) {
    const c = queue[q];
    const i = c % N, j = (c - i) / N;
    for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const ni = i + di, nj = j + dj;
      if (ni < 0 || nj < 0 || ni >= N || nj >= N) continue;
      const nc = nj * N + ni;
      if (!Number.isNaN(height[nc])) continue;
      const h = standAt(center(ni), center(nj), height[c]);
      if (Number.isNaN(h)) continue;
      height[nc] = h;
      queue.push(nc);
    }
  }
  for (let j = 1; j < N - 1; j++) {
    for (let i = 1; i < N - 1; i++) {
      const c = j * N + i;
      if (Number.isNaN(height[c])) continue;
      let ok = 1;
      for (let dj = -1; dj <= 1 && ok; dj++) {
        for (let di = -1; di <= 1; di++) {
          const h = height[c + dj * N + di];
          if (Number.isNaN(h) || Math.abs(h - height[c]) > STEP) {
            ok = 0;
            break;
          }
        }
      }
      roomy[c] = ok;
    }
  }
}

const linked = (a: number, b: number) => !Number.isNaN(height[b]) && Math.abs(height[a] - height[b]) <= STEP;

/** 离 (x, z) 最近的可走格子，找不到返回 -1 */
function nearestCell(x: number, z: number): number {
  build();
  const ci = cellOf(x), cj = cellOf(z);
  let best = -1, bestD = Infinity;
  for (let r = 0; r <= 8 && best < 0; r++) {
    for (let j = cj - r; j <= cj + r; j++) {
      for (let i = ci - r; i <= ci + r; i++) {
        if (i < 0 || j < 0 || i >= N || j >= N) continue;
        if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== r) continue;
        const c = j * N + i;
        if (Number.isNaN(height[c])) continue;
        const d = (center(i) - x) ** 2 + (center(j) - z) ** 2;
        if (d < bestD) {
          bestD = d;
          best = c;
        }
      }
    }
  }
  return best;
}

/** 从 a 直线走到 b，中途是否一直在宽敞的可走格子上 */
function walkable(ax: number, az: number, bx: number, bz: number): boolean {
  const len = Math.hypot(bx - ax, bz - az);
  const n = Math.max(1, Math.ceil(len / 0.2));
  let prev = -1;
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    const c = cellOf(az + (bz - az) * t) * N + cellOf(ax + (bx - ax) * t);
    if (c === prev) continue;
    if (!roomy[c]) return false;
    if (prev >= 0 && Math.abs(height[c] - height[prev]) > STEP) return false;
    prev = c;
  }
  return true;
}

// ---- A* ----
let gScore = new Float32Array(0);
let came = new Int32Array(0);
let stamp = new Uint32Array(0);
let closed = new Uint32Array(0);
let run = 0;
const heap: number[] = [];
let fScore = new Float32Array(0);

function heapPush(c: number) {
  heap.push(c);
  let i = heap.length - 1;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (fScore[heap[p]] <= fScore[heap[i]]) break;
    [heap[p], heap[i]] = [heap[i], heap[p]];
    i = p;
  }
}

function heapPop(): number {
  const top = heap[0];
  const last = heap.pop()!;
  if (heap.length) {
    heap[0] = last;
    let i = 0;
    for (;;) {
      const l = i * 2 + 1, r = l + 1;
      let m = i;
      if (l < heap.length && fScore[heap[l]] < fScore[heap[m]]) m = l;
      if (r < heap.length && fScore[heap[r]] < fScore[heap[m]]) m = r;
      if (m === i) break;
      [heap[m], heap[i]] = [heap[i], heap[m]];
      i = m;
    }
  }
  return top;
}

const DIRS: [number, number, number][] = [
  [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
  [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2],
];

/** 从 (sx, sz) 走到 (gx, gz) 的路径点（不含起点）；走不到返回 null */
export function findPath(sx: number, sz: number, gx: number, gz: number): P2[] | null {
  const start = nearestCell(sx, sz), goal = nearestCell(gx, gz);
  if (start < 0 || goal < 0) return null;
  if (start === goal) return [[gx, gz]];
  run++;
  heap.length = 0;
  const gi = goal % N, gj = (goal - gi) / N;
  const hEst = (c: number) => {
    const i = c % N, j = (c - i) / N;
    return Math.hypot(i - gi, j - gj);
  };
  gScore[start] = 0;
  fScore[start] = hEst(start);
  stamp[start] = run;
  came[start] = -1;
  heapPush(start);
  let found = false;
  while (heap.length) {
    const c = heapPop();
    if (c === goal) {
      found = true;
      break;
    }
    if (closed[c] === run) continue;
    closed[c] = run;
    const i = c % N, j = (c - i) / N;
    for (const [di, dj, cost] of DIRS) {
      const ni = i + di, nj = j + dj;
      if (ni < 0 || nj < 0 || ni >= N || nj >= N) continue;
      const nc = nj * N + ni;
      if (closed[nc] === run || !linked(c, nc)) continue;
      // 斜着走时两个直角方向都要能走，免得蹭墙角
      if (di && dj && (!linked(c, j * N + ni) || !linked(c, nj * N + i))) continue;
      const g = gScore[c] + cost * (roomy[nc] ? 1 : 1.8);
      if (stamp[nc] === run && g >= gScore[nc]) continue;
      stamp[nc] = run;
      gScore[nc] = g;
      fScore[nc] = g + hEst(nc);
      came[nc] = c;
      heapPush(nc);
    }
  }
  if (!found) return null;
  const cells: number[] = [];
  for (let c = goal; c !== start && c >= 0; c = came[c]) cells.push(c);
  cells.reverse();
  const pts: P2[] = cells.map((c) => [center(c % N), center(Math.floor(c / N))]);
  // 拉直：能直线走到的中间点都跳过
  const out: P2[] = [];
  let fx = sx, fz = sz;
  let k = 0;
  while (k < pts.length) {
    let far = k;
    for (let m = Math.min(pts.length - 1, k + 40); m > k; m--) {
      if (walkable(fx, fz, pts[m][0], pts[m][1])) {
        far = m;
        break;
      }
    }
    out.push(pts[far]);
    [fx, fz] = pts[far];
    k = far + 1;
  }
  return out;
}

/** (x, z) 所在格子的地面高度；不可走返回 NaN */
export function groundAt(x: number, z: number): number {
  build();
  return height[cellOf(z) * N + cellOf(x)];
}

/** 在矩形区域里随机挑一个宽敞的可走点；找不到返回 null */
export function randomPointIn(zone: Zone, maxHeight = 0.5): P2 | null {
  build();
  for (let tries = 0; tries < 60; tries++) {
    const x = zone.minX + Math.random() * (zone.maxX - zone.minX);
    const z = zone.minZ + Math.random() * (zone.maxZ - zone.minZ);
    const c = cellOf(z) * N + cellOf(x);
    if (roomy[c] && height[c] <= maxHeight) return [center(c % N), center(Math.floor(c / N))];
  }
  return null;
}

/** 在 (x, z) 周围 radius 米内随机挑一个可走点 */
export function randomPointNear(x: number, z: number, radius: number): P2 | null {
  return randomPointIn({ minX: x - radius, maxX: x + radius, minZ: z - radius, maxZ: z + radius }, 3);
}

/**
 * 从 a 直线走到 b 会不会撞墙 / 掉下去。比寻路用的 walkable 宽松：贴着墙走也算能走，
 * 用来判断横移、后撤这类一两步的小动作。
 */
export function canWalk(ax: number, az: number, bx: number, bz: number): boolean {
  build();
  const len = Math.hypot(bx - ax, bz - az);
  const n = Math.max(1, Math.ceil(len / 0.25));
  // 起点可能正贴着墙（格子中心站不了人），所以起点不检查
  let prev = cellOf(az) * N + cellOf(ax);
  for (let k = 1; k <= n; k++) {
    const t = k / n;
    const c = cellOf(az + (bz - az) * t) * N + cellOf(ax + (bx - ax) * t);
    if (c === prev) continue;
    if (Number.isNaN(height[c])) return false;
    if (!Number.isNaN(height[prev]) && Math.abs(height[c] - height[prev]) > STEP) return false;
    prev = c;
  }
  return true;
}

/** (x, z) 旁边一米内有没有墙 / 箱子（可以当掩体） */
export function nearWall(x: number, z: number): boolean {
  build();
  const ci = cellOf(x), cj = cellOf(z);
  const h = height[cj * N + ci];
  for (let dj = -2; dj <= 2; dj++) {
    for (let di = -2; di <= 2; di++) {
      if (Math.max(Math.abs(di), Math.abs(dj)) !== 2) continue;
      const i = ci + di, j = cj + dj;
      if (i < 0 || j < 0 || i >= N || j >= N) return true;
      const o = height[j * N + i];
      if (Number.isNaN(o) || Math.abs(o - h) > 1) return true;
    }
  }
  return false;
}

/** 可走格子的数量（测试用） */
export function walkableCells(): number {
  build();
  let n = 0;
  for (let c = 0; c < N * N; c++) if (!Number.isNaN(height[c])) n++;
  return n;
}
