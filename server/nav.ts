// AI 队员用的寻路网格：把地图切成 0.5 米的格子，从出生点开始洪泛，
// 找出所有「不用跳就能走到」的位置（会走楼梯和斜坡，不会跳箱子），然后在上面做 A*。
// 同一个格子可以有上下几层（桥上 / 桥下、城墙上 / 门洞里），每一层是一个独立的节点。
import { PHYS } from '../shared/constants';
import { MAP, type GameMap, type Pt, type Zone } from '../shared/map';
import { overlapsAny } from '../shared/physics';

const CELL = 0.5;
const STEP = PHYS.stepHeight + 1e-3;
/** 一个格子最多有几层 */
const LAYERS = 3;
/** 同一个格子里的两层至少隔这么高（中间要站得下一个人），再近就当成同一层 */
const LAYER_GAP = 1.5;
/** 网格边长（格），跟着当前地图的大小走 */
let N = 0;
/** 一层的格子数 */
let NN = 0;

/** 平面上的一个点 [x, z]，第三个数是所在的高度（区分上下层；不写就取最低的一层） */
export type P2 = Pt;

const center = (i: number) => -MAP.half + (i + 0.5) * CELL;
const cellOf = (v: number) => Math.max(0, Math.min(N - 1, Math.floor((v + MAP.half) / CELL)));
const cellAt = (x: number, z: number) => cellOf(z) * N + cellOf(x);

/** 每个节点（第 l 层的格子 c，下标 l * NN + c）的站立高度；没有这一层为 NaN。各层按发现的先后排，不按高低 */
let height = new Float32Array(0);
/** 周围 8 格都连得上的节点（离墙、离边缘有余量），寻路时优先走这些 */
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

/** 格子 c 里从高度 y 一步能走上去 / 走下来的那一层；没有返回 -1 */
function linkAt(c: number, y: number): number {
  for (let l = 0; l < LAYERS; l++) {
    const h = height[l * NN + c];
    if (Number.isNaN(h)) return -1;
    if (Math.abs(h - y) <= STEP) return l * NN + c;
  }
  return -1;
}

/** 格子 c 里离高度 y 最近的一层（y 不给就取最低的一层）；这个格子不能走返回 -1 */
function layerAt(c: number, y?: number): number {
  let best = -1, bestD = Infinity;
  for (let l = 0; l < LAYERS; l++) {
    const h = height[l * NN + c];
    if (Number.isNaN(h)) break;
    const d = y === undefined ? h : Math.abs(h - y);
    if (d < bestD) {
      bestD = d;
      best = l * NN + c;
    }
  }
  return best;
}

function build() {
  if (builtFor === MAP) return;
  builtFor = MAP;
  N = Math.round((MAP.half * 2) / CELL);
  NN = N * N;
  const total = NN * LAYERS;
  height = new Float32Array(total).fill(NaN);
  roomy = new Uint8Array(total);
  gScore = new Float32Array(total);
  came = new Int32Array(total);
  stamp = new Uint32Array(total);
  closed = new Uint32Array(total);
  fScore = new Float32Array(total);
  run = 0;
  /** 给格子 c 加一层；已经有差不多高的一层（或者层数满了）返回 -1 */
  const add = (c: number, h: number): number => {
    for (let l = 0; l < LAYERS; l++) {
      const n = l * NN + c;
      if (Number.isNaN(height[n])) {
        height[n] = h;
        return n;
      }
      if (Math.abs(height[n] - h) < LAYER_GAP) return -1;
    }
    return -1;
  };
  const queue: number[] = [];
  for (const side of MAP.spawns) {
    for (const sp of side) {
      const i = cellOf(sp.x), j = cellOf(sp.z);
      const h = standAt(center(i), center(j), sp.y);
      if (Number.isNaN(h)) continue;
      const n = add(j * N + i, h);
      if (n >= 0) queue.push(n);
    }
  }
  for (let q = 0; q < queue.length; q++) {
    const n = queue[q];
    const c = n % NN;
    const i = c % N, j = (c - i) / N;
    for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const ni = i + di, nj = j + dj;
      if (ni < 0 || nj < 0 || ni >= N || nj >= N) continue;
      const nc = nj * N + ni;
      if (linkAt(nc, height[n]) >= 0) continue;
      const h = standAt(center(ni), center(nj), height[n]);
      if (Number.isNaN(h)) continue;
      const m = add(nc, h);
      if (m >= 0) queue.push(m);
    }
  }
  for (let n = 0; n < total; n++) {
    if (Number.isNaN(height[n])) continue;
    const c = n % NN;
    const i = c % N, j = (c - i) / N;
    if (i < 1 || j < 1 || i >= N - 1 || j >= N - 1) continue;
    let ok = 1;
    for (let dj = -1; dj <= 1 && ok; dj++) {
      for (let di = -1; di <= 1; di++) {
        if (linkAt(c + dj * N + di, height[n]) < 0) {
          ok = 0;
          break;
        }
      }
    }
    roomy[n] = ok;
  }
}

/**
 * 离 (x, z) 最近的可走节点，找不到返回 -1。
 * 给了高度 y 就优先找同一层的（桥上的人不会被当成在桥下）；不给就取最低的一层。
 */
function nearestNode(x: number, z: number, y?: number): number {
  build();
  const ci = cellOf(x), cj = cellOf(z);
  let best = -1, bestD = Infinity;
  for (let r = 0; r <= 8; r++) {
    for (let j = cj - r; j <= cj + r; j++) {
      for (let i = ci - r; i <= ci + r; i++) {
        if (i < 0 || j < 0 || i >= N || j >= N) continue;
        if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== r) continue;
        const n = layerAt(j * N + i, y);
        if (n < 0) continue;
        // 高度差按 3 倍算：宁可在同一层多走两步，也不要跳到另一层去
        const dv = y === undefined ? 0 : Math.abs(height[n] - y) * 3;
        const d = (center(i) - x) ** 2 + (center(j) - z) ** 2 + dv * dv;
        if (d < bestD) {
          bestD = d;
          best = n;
        }
      }
    }
    // 再往外圈找也不会更近了
    if (best >= 0 && bestD <= (r * CELL) ** 2) break;
  }
  return best;
}

/**
 * 从 (ax, az)（高度 ay）沿直线走到 (bx, bz)，一路上每一步都连得上：返回终点所在的节点，走不通返回 -1。
 * strict：途中的格子都要是宽敞的（寻路拉直路线时用）；否则贴着墙走也算能走，而且不检查起点
 * （起点可能正贴着墙，格子中心站不了人）。
 */
function trace(ax: number, az: number, ay: number | undefined, bx: number, bz: number, strict: boolean): number {
  const len = Math.hypot(bx - ax, bz - az);
  const n = Math.max(1, Math.ceil(len / (strict ? 0.2 : 0.25)));
  let prev = cellAt(ax, az);
  let node = layerAt(prev, ay);
  // 起点这一格只有别的层能走（比如人贴着桥上的护墙，这一格只有桥下那层）：不要把人当成在那一层
  if (node >= 0 && ay !== undefined && Math.abs(height[node] - ay) > 1) node = -1;
  if (strict && (node < 0 || !roomy[node])) return -1;
  let y = node >= 0 ? height[node] : ay;
  for (let k = 1; k <= n; k++) {
    const t = k / n;
    const c = cellAt(ax + (bx - ax) * t, az + (bz - az) * t);
    if (c === prev) continue;
    const m = y === undefined ? layerAt(c) : linkAt(c, y);
    if (m < 0 || (strict && !roomy[m])) return -1;
    node = m;
    y = height[m];
    prev = c;
  }
  return node;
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

/**
 * 从 (sx, sz) 走到 (gx, gz) 的路径点（不含起点，每个点带着所在的高度）；走不到返回 null。
 * sy / gy 是起点和终点的高度，用来区分上下层；不给就取最低的一层。
 */
export function findPath(sx: number, sz: number, gx: number, gz: number, sy?: number, gy?: number): P2[] | null {
  const start = nearestNode(sx, sz, sy), goal = nearestNode(gx, gz, gy);
  if (start < 0 || goal < 0) return null;
  if (start === goal) return [[gx, gz, height[goal]]];
  run++;
  heap.length = 0;
  const gc = goal % NN;
  const gi = gc % N, gj = (gc - gi) / N;
  const hEst = (n: number) => {
    const c = n % NN;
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
    const n = heapPop();
    if (n === goal) {
      found = true;
      break;
    }
    if (closed[n] === run) continue;
    closed[n] = run;
    const c = n % NN;
    const i = c % N, j = (c - i) / N;
    const y = height[n];
    for (const [di, dj, cost] of DIRS) {
      const ni = i + di, nj = j + dj;
      if (ni < 0 || nj < 0 || ni >= N || nj >= N) continue;
      const m = linkAt(nj * N + ni, y);
      if (m < 0 || closed[m] === run) continue;
      // 斜着走时两个直角方向都要能走，免得蹭墙角
      if (di && dj && (linkAt(j * N + ni, y) < 0 || linkAt(nj * N + i, y) < 0)) continue;
      const g = gScore[n] + cost * (roomy[m] ? 1 : 1.8);
      if (stamp[m] === run && g >= gScore[m]) continue;
      stamp[m] = run;
      gScore[m] = g;
      fScore[m] = g + hEst(m);
      came[m] = n;
      heapPush(m);
    }
  }
  if (!found) return null;
  const nodes: number[] = [];
  for (let n = goal; n !== start && n >= 0; n = came[n]) nodes.push(n);
  nodes.reverse();
  const pts: P2[] = nodes.map((n) => {
    const c = n % NN;
    return [center(c % N), center(Math.floor(c / N)), height[n]];
  });
  // 拉直：能直线走到（而且走到的是同一层）的中间点都跳过
  const out: P2[] = [];
  let fx = sx, fz = sz, fy: number | undefined = height[start];
  let k = 0;
  while (k < pts.length) {
    let far = k;
    for (let m = Math.min(pts.length - 1, k + 40); m > k; m--) {
      if (trace(fx, fz, fy, pts[m][0], pts[m][1], true) === nodes[m]) {
        far = m;
        break;
      }
    }
    out.push(pts[far]);
    [fx, fz, fy] = pts[far];
    k = far + 1;
  }
  return out;
}

/** (x, z) 处的地面高度：有上下层时取离 y 最近的一层（y 不给就取最低的）；不可走返回 NaN */
export function groundAt(x: number, z: number, y?: number): number {
  build();
  const n = layerAt(cellAt(x, z), y);
  return n < 0 ? NaN : height[n];
}

/** (x, z) 处所有可走的高度（测试用） */
export function layersAt(x: number, z: number): number[] {
  build();
  const c = cellAt(x, z);
  const out: number[] = [];
  for (let l = 0; l < LAYERS; l++) if (!Number.isNaN(height[l * NN + c])) out.push(height[l * NN + c]);
  return out.sort((a, b) => a - b);
}

/**
 * 在矩形区域里随机挑一个宽敞的可走点（带高度）；找不到返回 null。
 * 给了 y 就只要高度在 y ± tol 以内的那一层，不给就各层都可以。
 */
export function randomPointIn(zone: Zone, y?: number, tol = 0.5): P2 | null {
  build();
  for (let tries = 0; tries < 60; tries++) {
    const x = zone.minX + Math.random() * (zone.maxX - zone.minX);
    const z = zone.minZ + Math.random() * (zone.maxZ - zone.minZ);
    const c = cellAt(x, z);
    // 有上下层的格子：从随机的一层开始看，免得总是挑到同一层
    const first = Math.floor(Math.random() * LAYERS);
    for (let k = 0; k < LAYERS; k++) {
      const n = ((first + k) % LAYERS) * NN + c;
      if (!roomy[n] || (y !== undefined && Math.abs(height[n] - y) > tol)) continue;
      return [center(c % N), center(Math.floor(c / N)), height[n]];
    }
  }
  return null;
}

/** 在 (x, z) 周围 radius 米内随机挑一个可走点（上下层都可以） */
export function randomPointNear(x: number, z: number, radius: number): P2 | null {
  return randomPointIn({ minX: x - radius, maxX: x + radius, minZ: z - radius, maxZ: z + radius });
}

/**
 * 从 a 直线走到 b 会不会撞墙 / 掉下去（ay 是出发时脚下的高度）。比寻路用的检查宽松：贴着墙走也算能走，
 * 用来判断横移、后撤这类一两步的小动作。
 */
export function canWalk(ax: number, az: number, bx: number, bz: number, ay?: number): boolean {
  build();
  return trace(ax, az, ay, bx, bz, false) >= 0;
}

/** (x, z) 旁边一米内有没有墙 / 箱子 / 落差（可以当掩体） */
export function nearWall(x: number, z: number, y?: number): boolean {
  build();
  const ci = cellOf(x), cj = cellOf(z);
  const n = layerAt(cj * N + ci, y);
  if (n < 0) return true;
  const h = height[n];
  for (let dj = -2; dj <= 2; dj++) {
    for (let di = -2; di <= 2; di++) {
      if (Math.max(Math.abs(di), Math.abs(dj)) !== 2) continue;
      const i = ci + di, j = cj + dj;
      if (i < 0 || j < 0 || i >= N || j >= N) return true;
      const o = layerAt(j * N + i, h);
      if (o < 0 || Math.abs(height[o] - h) > 1) return true;
    }
  }
  return false;
}

/** 可走位置的数量（上下层分开算；测试用） */
export function walkableCells(): number {
  build();
  let n = 0;
  for (let k = 0; k < height.length; k++) if (!Number.isNaN(height[k])) n++;
  return n;
}
