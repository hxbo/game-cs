// 场景表面材质（PBR + 法线贴图）和方块几何体（按世界坐标贴图 + 顶点色模拟环境光遮蔽）。
import * as THREE from 'three';
import type { Ramp, Vec3 } from '../shared/map';
import { makeSurface, type SurfaceKind } from './textures';

export interface SurfaceSpec {
  tex: SurfaceKind;
  color: number;
  /** 贴图对应的世界尺寸（米）；0 表示每个面完整贴一张（箱子） */
  tile: number;
  rough: number;
  metal: number;
  /** 法线贴图强度 */
  bump: number;
}

export const SURFACES = {
  // 地图本身（与 shared/map.ts 的材质名对应）
  ground: { tex: 'ground', color: 0xbcb09a, tile: 8, rough: 0.93, metal: 0, bump: 0.7 },
  wall: { tex: 'plaster', color: 0xd9c8a6, tile: 3, rough: 0.92, metal: 0, bump: 0.6 },
  wall2: { tex: 'plaster', color: 0xc0ad8a, tile: 3, rough: 0.92, metal: 0, bump: 0.6 },
  concrete: { tex: 'concrete', color: 0xaca89f, tile: 2, rough: 0.9, metal: 0, bump: 0.8 },
  crate: { tex: 'crate', color: 0xc99459, tile: 0, rough: 0.82, metal: 0, bump: 1 },
  crateDark: { tex: 'crate', color: 0x92704b, tile: 0, rough: 0.85, metal: 0, bump: 1 },
  metal: { tex: 'metal', color: 0x8f969e, tile: 1, rough: 0.42, metal: 0.75, bump: 1 },
  contBlue: { tex: 'corrugated', color: 0x3c72a3, tile: 2.6, rough: 0.62, metal: 0.15, bump: 1.2 },
  contRed: { tex: 'corrugated', color: 0xa84434, tile: 2.6, rough: 0.62, metal: 0.15, bump: 1.2 },
  contGreen: { tex: 'corrugated', color: 0x4d8a48, tile: 2.6, rough: 0.62, metal: 0.15, bump: 1.2 },
  // 沙漠小镇
  sand: { tex: 'sand', color: 0xdcc391, tile: 6, rough: 0.97, metal: 0, bump: 0.7 },
  sandstone: { tex: 'blocks', color: 0xe9d2a2, tile: 3, rough: 0.93, metal: 0, bump: 0.9 },
  sandstoneDark: { tex: 'blocks', color: 0xcda874, tile: 3, rough: 0.93, metal: 0, bump: 0.9 },
  adobe: { tex: 'plaster', color: 0xe8d8b6, tile: 3, rough: 0.95, metal: 0, bump: 0.5 },
  stone: { tex: 'concrete', color: 0xcdb58c, tile: 2, rough: 0.9, metal: 0, bump: 0.9 },
  sack: { tex: 'sack', color: 0xb9a174, tile: 1, rough: 0.98, metal: 0, bump: 1 },
  planks: { tex: 'planks', color: 0xb07d45, tile: 1.5, rough: 0.85, metal: 0, bump: 1 },
  sandTrim: { tex: 'concrete', color: 0xe6d2a6, tile: 2, rough: 0.9, metal: 0, bump: 0.6 },
  sandBase: { tex: 'blocks', color: 0xa98a5e, tile: 3, rough: 0.95, metal: 0, bump: 0.9 },
  bldgSand: { tex: 'plaster', color: 0xdcc8a0, tile: 4, rough: 0.95, metal: 0, bump: 0.5 },
  bldgSandDark: { tex: 'blocks', color: 0xbf9f72, tile: 4, rough: 0.95, metal: 0, bump: 0.8 },
  // 装饰
  plinth: { tex: 'concrete', color: 0x8a857b, tile: 2, rough: 0.92, metal: 0, bump: 0.8 },
  coping: { tex: 'concrete', color: 0xc2bdb2, tile: 2, rough: 0.9, metal: 0, bump: 0.6 },
  bldgGrey: { tex: 'corrugated', color: 0x8d99a3, tile: 3, rough: 0.7, metal: 0.2, bump: 1 },
  bldgRust: { tex: 'corrugated', color: 0x8f5d45, tile: 3, rough: 0.75, metal: 0.15, bump: 1 },
  bldgBlue: { tex: 'corrugated', color: 0x6f8aa3, tile: 3, rough: 0.7, metal: 0.2, bump: 1 },
  bldgBeige: { tex: 'plaster', color: 0xc3b59a, tile: 3, rough: 0.92, metal: 0, bump: 0.5 },
  bldgConcrete: { tex: 'concrete', color: 0xa39f97, tile: 3, rough: 0.9, metal: 0, bump: 0.6 },
  roof: { tex: 'corrugated', color: 0x5d6268, tile: 2.6, rough: 0.6, metal: 0.35, bump: 1 },
} satisfies Record<string, SurfaceSpec>;

export type SurfaceName = keyof typeof SURFACES;

/** 按需创建并缓存表面材质，同一种贴图只生成一次 */
export class Surfaces {
  private tex = new Map<SurfaceKind, { map: THREE.Texture; normal: THREE.Texture }>();
  private mats = new Map<SurfaceName, THREE.MeshStandardMaterial>();

  constructor(private renderer: THREE.WebGLRenderer) {}

  get(name: SurfaceName): THREE.MeshStandardMaterial {
    let m = this.mats.get(name);
    if (m) return m;
    const spec: SurfaceSpec = SURFACES[name];
    let t = this.tex.get(spec.tex);
    if (!t) {
      t = makeSurface(spec.tex, this.renderer);
      this.tex.set(spec.tex, t);
    }
    m = new THREE.MeshStandardMaterial({
      map: t.map, normalMap: t.normal, normalScale: new THREE.Vector2(spec.bump, spec.bump),
      color: spec.color, roughness: spec.rough, metalness: spec.metal, vertexColors: true,
    });
    this.mats.set(name, m);
    return m;
  }

  tile(name: SurfaceName): number {
    return SURFACES[name].tile;
  }
}

/** 按法线方向把 UV 设为世界坐标，相邻方块的纹理就能对齐 */
function worldUV(geo: THREE.BufferGeometry, tile: number) {
  const pos = geo.attributes.position;
  const nrm = geo.attributes.normal;
  const uv = geo.attributes.uv;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const nx = Math.abs(nrm.getX(i)), ny = Math.abs(nrm.getY(i));
    if (nx > 0.5) uv.setXY(i, z / tile, y / tile);
    else if (ny > 0.5) uv.setXY(i, x / tile, z / tile);
    else uv.setXY(i, x / tile, y / tile);
  }
  uv.needsUpdate = true;
}

export interface BoxOpts {
  /** 环境光遮蔽：贴地的面越靠下越暗 */
  ao?: boolean;
  /** 整块颜色乘数（让同一材质的箱子深浅不一） */
  tint?: number;
}

/** 一个轴对齐方块的几何体（世界坐标），带 uv 和顶点色 */
export function boxGeometry(min: Vec3, max: Vec3, tile: number, opts: BoxOpts = {}): THREE.BufferGeometry {
  const w = max[0] - min[0], h = max[1] - min[1], d = max[2] - min[2];
  const hs = opts.ao && h > 0.6 ? Math.min(18, Math.ceil(h / 0.4)) : 1;
  const geo = new THREE.BoxGeometry(w, h, d, 1, hs, 1);
  geo.translate((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
  if (tile > 0) worldUV(geo, tile);
  const pos = geo.attributes.position, nrm = geo.attributes.normal;
  const col = new Float32Array(pos.count * 3);
  const tint = opts.tint ?? 1;
  const grounded = min[1] <= 0.01;
  for (let i = 0; i < pos.count; i++) {
    let a = 1;
    if (opts.ao) {
      const y = pos.getY(i);
      a -= grounded ? 0.38 * Math.exp(-y / 0.5) : 0.22 * Math.exp(-(y - min[1]) / 0.35);
      if (nrm.getY(i) < -0.5) a *= 0.72;
    }
    col[i * 3] = col[i * 3 + 1] = col[i * 3 + 2] = a * tint;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return geo;
}

/**
 * 斜坡的几何体（世界坐标）：top = true 是坡面，否则是两侧的三角形和高的一头的背面。
 * 和 boxGeometry 一样带 uv、顶点色和索引，可以和方块合并成一个网格。
 */
export function rampGeometry(r: Ramp, tile: number, top: boolean): THREE.BufferGeometry {
  const alongX = r.up[0] === 'x';
  const fwd = r.up[1] === '+';
  const [y0, y1] = [r.min[1], r.max[1]];
  /** s：沿上坡方向 0（低）→ 1（高）；t：横向 0 → 1 */
  const P = (s: number, t: number, y: number): Vec3 => {
    const a = fwd ? s : 1 - s;
    return alongX
      ? [r.min[0] + a * (r.max[0] - r.min[0]), y, r.min[2] + t * (r.max[2] - r.min[2])]
      : [r.min[0] + t * (r.max[0] - r.min[0]), y, r.min[2] + a * (r.max[2] - r.min[2])];
  };
  const mid = P(0.5, 0.5, (y0 + y1) / 2);
  const pos: number[] = [], nrm: number[] = [], uv: number[] = [], col: number[] = [];
  const idx: number[] = [];
  const tri = (a: Vec3, b: Vec3, c: Vec3, shade = 1) => {
    // 法线朝外（背离斜坡中心）；绕序不对就换过来
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    // 坡面本身经过中心点，直接看法线是不是朝上
    const out = top ? ny : nx * (a[0] - mid[0]) + ny * (a[1] - mid[1]) + nz * (a[2] - mid[2]);
    const order = out >= 0 ? [a, b, c] : [a, c, b];
    if (out < 0) { nx = -nx; ny = -ny; nz = -nz; }
    for (const p of order) {
      idx.push(pos.length / 3);
      pos.push(p[0], p[1], p[2]);
      nrm.push(nx, ny, nz);
      if (tile <= 0) uv.push(0, 0);
      else if (Math.abs(nx) > 0.7) uv.push(p[2] / tile, p[1] / tile);
      else if (Math.abs(ny) > 0.5) uv.push(p[0] / tile, p[2] / tile);
      else uv.push(p[0] / tile, p[1] / tile);
      // 贴地的地方压暗一点，和方块的环境光遮蔽一致
      const a0 = shade * (1 - 0.3 * Math.exp(-(p[1] - y0) / 0.5) * (top ? 0 : 1));
      col.push(a0, a0, a0);
    }
  };
  const A = P(0, 0, y0), B = P(0, 1, y0), C = P(1, 0, y1), D = P(1, 1, y1), E = P(1, 0, y0), F = P(1, 1, y0);
  if (top) {
    tri(A, B, D);
    tri(A, D, C);
  } else {
    tri(A, E, C);
    tri(B, F, D);
    tri(E, F, D);
    tri(E, D, C);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geo.setIndex(idx);
  return geo;
}

/** 统一几何体的属性（非索引；position / normal / uv / color 都有），方便合并 */
export function normalizeGeometry(src: THREE.BufferGeometry, color = 1): THREE.BufferGeometry {
  const geo = src.index ? src.toNonIndexed() : src;
  for (const k of Object.keys(geo.attributes)) {
    if (k !== 'position' && k !== 'normal' && k !== 'uv' && k !== 'color') geo.deleteAttribute(k);
  }
  const n = geo.attributes.position.count;
  if (!geo.attributes.normal) geo.computeVertexNormals();
  if (!geo.attributes.uv) geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
  if (!geo.attributes.color) geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n * 3).fill(color), 3));
  geo.clearGroups();
  return geo;
}
