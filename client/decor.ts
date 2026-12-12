// 纯装饰：墙脚、压顶、壁柱、管道、灯、配电箱、门框、集装箱细节、地面贴花、杂草、远处的厂房和塔吊。
// 这些都不参与碰撞：贴墙的东西在人身高度范围内最多凸出几厘米，凸出多的都放在头顶以上。
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { MAP, type Box, type Vec3 } from '../shared/map';
import { Surfaces, boxGeometry, normalizeGeometry, type SurfaceName } from './materials';
import {
  DECAL, DECAL_GRID, makeContactShadowTexture, makeDecalAtlas, makeGrassTexture, makeStripeTexture, makeTextTexture, rand,
} from './textures';

// ------------------------------------------------------------ 合批

type Plain = 'steel' | 'darkSteel' | 'galv' | 'rust' | 'yellow' | 'lamp' | 'lens' | 'glass' | 'white' | 'cable'
  | 'clothRed' | 'clothBlue' | 'clothCream' | 'woodDark' | 'palmTrunk' | 'palmLeaf' | 'domeBlue' | 'clay';
export type MatName = SurfaceName | Plain;

const PLAIN: Record<Plain, THREE.MeshStandardMaterialParameters> = {
  steel: { color: 0x7f868d, roughness: 0.45, metalness: 0.7 },
  darkSteel: { color: 0x3b3f44, roughness: 0.55, metalness: 0.6 },
  galv: { color: 0xa5abb0, roughness: 0.38, metalness: 0.8 },
  rust: { color: 0x7d4f35, roughness: 0.8, metalness: 0.3 },
  yellow: { color: 0xd7a321, roughness: 0.55, metalness: 0.1 },
  lamp: { color: 0x55595e, roughness: 0.5, metalness: 0.5 },
  lens: { color: 0xfff6e0, roughness: 0.2, metalness: 0, emissive: 0xfff1d0, emissiveIntensity: 0.8 },
  glass: { color: 0x24303b, roughness: 0.12, metalness: 0.65 },
  white: { color: 0xdedbd2, roughness: 0.7, metalness: 0 },
  cable: { color: 0x1a1a1b, roughness: 0.7, metalness: 0.1 },
  // 沙漠小镇
  clothRed: { color: 0xa8402f, roughness: 0.95, metalness: 0 },
  clothBlue: { color: 0x3f6f96, roughness: 0.95, metalness: 0 },
  clothCream: { color: 0xd9c9a0, roughness: 0.95, metalness: 0 },
  woodDark: { color: 0x5a3d24, roughness: 0.85, metalness: 0 },
  palmTrunk: { color: 0x7a6248, roughness: 0.95, metalness: 0 },
  palmLeaf: { color: 0x5f8a3a, roughness: 0.8, metalness: 0 },
  domeBlue: { color: 0x3f8f9c, roughness: 0.45, metalness: 0.1 },
  clay: { color: 0xa5653c, roughness: 0.8, metalness: 0 },
};
const isPlain = (m: MatName): m is Plain => m in PLAIN;

export class Batch {
  private groups = new Map<string, { mat: THREE.Material; geos: THREE.BufferGeometry[]; cast: boolean; receive: boolean }>();
  private plain = new Map<Plain, THREE.MeshStandardMaterial>();

  constructor(readonly surfaces: Surfaces) {}

  private matOf(m: MatName): THREE.Material {
    if (!isPlain(m)) return this.surfaces.get(m);
    let mat = this.plain.get(m);
    if (!mat) {
      mat = new THREE.MeshStandardMaterial({ ...PLAIN[m], vertexColors: true });
      this.plain.set(m, mat);
    }
    return mat;
  }

  add(m: MatName, geo: THREE.BufferGeometry, cast = true, receive = true) {
    const key = `${m}|${cast}|${receive}`;
    let g = this.groups.get(key);
    if (!g) {
      g = { mat: this.matOf(m), geos: [], cast, receive };
      this.groups.set(key, g);
    }
    g.geos.push(normalizeGeometry(geo));
  }

  /** 轴对齐方块（世界坐标） */
  box(m: MatName, min: Vec3, max: Vec3, cast = true) {
    const tile = isPlain(m) ? 1 : this.surfaces.tile(m) || 1;
    this.add(m, boxGeometry(min, max, tile), cast);
  }

  flush(parent: THREE.Object3D) {
    for (const g of this.groups.values()) {
      const merged = mergeGeometries(g.geos, false);
      g.geos.forEach((x) => x.dispose());
      if (!merged) continue;
      const mesh = new THREE.Mesh(merged, g.mat);
      mesh.castShadow = g.cast;
      mesh.receiveShadow = g.receive;
      mesh.matrixAutoUpdate = false;
      parent.add(mesh);
    }
    this.groups.clear();
  }
}

// ------------------------------------------------------------ 几何体小工具

export const v3 = (x: number, y: number, z: number): Vec3 => [x, y, z];
export const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

export function aabb(x1: number, y1: number, z1: number, x2: number, y2: number, z2: number): [Vec3, Vec3] {
  return [v3(Math.min(x1, x2), Math.min(y1, y2), Math.min(z1, z2)), v3(Math.max(x1, x2), Math.max(y1, y2), Math.max(z1, z2))];
}

/** 圆柱：axis 方向，中心 (x, y, z)；r2 为 +axis 端的半径 */
export function cyl(r: number, len: number, axis: 'x' | 'y' | 'z', x: number, y: number, z: number, seg = 10, r2 = r): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(r2, r, len, seg);
  if (axis === 'x') g.rotateZ(-Math.PI / 2);
  else if (axis === 'z') g.rotateX(Math.PI / 2);
  g.translate(x, y, z);
  return g;
}

/** 一根从 a 到 b 的细杆（方截面），用于桁架 */
function strut(a: THREE.Vector3, b: THREE.Vector3, w: number): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, a.distanceTo(b), w);
  const q = new THREE.Quaternion().setFromUnitVectors(V(0, 1, 0), b.clone().sub(a).normalize());
  g.applyQuaternion(q);
  const mid = a.clone().add(b).multiplyScalar(0.5);
  g.translate(mid.x, mid.y, mid.z);
  return g;
}

/** 墙面局部坐标系：沿墙方向 t、朝室内的法线 n、墙面上的原点 o（都是水平的轴向向量） */
interface Face {
  o: THREE.Vector3;
  t: THREE.Vector3;
  n: THREE.Vector3;
}

function facePoint(f: Face, s: number, y: number, d: number): THREE.Vector3 {
  const p = f.o.clone().addScaledVector(f.t, s).addScaledVector(f.n, d);
  p.y = y;
  return p;
}

/** 墙面局部坐标 (s 沿墙, y 高度, d 离墙距离) 的方块 → 世界 AABB */
function faceBox(f: Face, s0: number, s1: number, y0: number, y1: number, d0: number, d1: number): [Vec3, Vec3] {
  const a = facePoint(f, s0, y0, d0), b = facePoint(f, s1, y1, d1);
  return aabb(a.x, a.y, a.z, b.x, b.y, b.z);
}

/** 让平面（默认朝 +z）朝向水平法线 n 的 Y 轴旋转角 */
function yawFor(n: THREE.Vector3): number {
  return Math.atan2(n.x, n.z);
}

/** (x, z) 是否在某个贴地的地图方块里（含边距），用于避免把装饰放进箱子里 */
function insideBox(x: number, z: number, m: number): boolean {
  for (const b of MAP.boxes) {
    if (b.mat === 'ground' || b.min[1] > 0.5) continue;
    if (x > b.min[0] - m && x < b.max[0] + m && z > b.min[2] - m && z < b.max[2] + m) return true;
  }
  return false;
}

/** 是否是外墙 */
function isPerimeter(b: Box): boolean {
  const H = MAP.half;
  return b.max[2] <= -H || b.min[2] >= H || b.max[0] <= -H || b.min[0] >= H;
}

// ------------------------------------------------------------ 主入口

export function buildDecor(scene: THREE.Scene, surfaces: Surfaces, renderer: THREE.WebGLRenderer) {
  const root = new THREE.Group();
  root.name = 'decor';
  const B = new Batch(surfaces);
  const H = MAP.half;
  const decals = new DecalBuilder(renderer);
  const contact = new ContactShadows();
  const grass = new Grass();
  const stripeTex = makeStripeTexture(renderer);
  const flat: THREE.Object3D[] = [];

  const fbox = (m: MatName, f: Face, s0: number, s1: number, y0: number, y1: number, d0: number, d1: number, cast = true) =>
    B.box(m, ...faceBox(f, s0, s1, y0, y1, d0, d1), cast);

  /** 贴在表面上的一张平面（标牌、喷字、警示条） */
  const plane = (w: number, h: number, tex: THREE.Texture, opts: THREE.MeshStandardMaterialParameters = {}) => {
    const geo = new THREE.PlaneGeometry(w, h);
    if (tex === stripeTex) {
      // 警示条贴图宽高比 4:1，按平面尺寸重复，条纹不被拉伸
      const uv = geo.attributes.uv;
      for (let i = 0; i < uv.count; i++) uv.setX(i, uv.getX(i) * (w / (h * 4)));
    }
    const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
      map: tex, transparent: tex !== stripeTex, roughness: 0.75,
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2, ...opts,
    }));
    m.receiveShadow = true;
    flat.push(m);
    return m;
  };
  const sign = (f: Face, s: number, y: number, w: number, h: number, tex: THREE.Texture, d = 0.012) => {
    const m = plane(w, h, tex);
    m.position.copy(facePoint(f, s, y, d));
    m.rotation.y = yawFor(f.n);
    return m;
  };

  // ======================================================== 外墙（北 / 南、东 / 西两两旋转对称）
  const north: Face = { o: V(0, 0, -H), t: V(1, 0, 0), n: V(0, 0, 1) };
  const south: Face = { o: V(0, 0, H), t: V(-1, 0, 0), n: V(0, 0, -1) };
  const east: Face = { o: V(H, 0, 0), t: V(0, 0, 1), n: V(-1, 0, 0) };
  const west: Face = { o: V(-H, 0, 0), t: V(0, 0, -1), n: V(1, 0, 0) };
  const walls = [north, south, east, west];
  // 每面墙上留给卷帘门 / 炸弹点大字的开间（不开高窗）
  const noWindow = new Map<Face, number[]>([[north, [-4, 12]], [south, [-4, -12]], [east, []], [west, []]]);

  for (const f of walls) {
    const long = f === north || f === south;
    // 墙脚、腰线、压顶
    fbox('plinth', f, -H - 0.2, H + 0.2, 0, 0.32, -0.1, 0.05, false);
    fbox('coping', f, -H - 0.2, H + 0.2, 6.2, 6.36, -0.1, 0.06, false);
    fbox('coping', f, -H - 1, H + 1, 7, 7.16, -1.1, 0.09);
    // 壁柱
    for (const s of [-24, -16, -8, 0, 8, 16, 24]) {
      fbox('wall2', f, s - 0.32, s + 0.32, 0, 6.2, -0.1, 0.075, false);
      fbox('coping', f, s - 0.38, s + 0.38, 6.1, 6.2, -0.1, 0.11, false);
    }
    // 墙角落水管
    {
      const s = -H + 0.16;
      const p = facePoint(f, s, 0, 0.12);
      B.add('galv', cyl(0.065, 6.9, 'y', p.x, 3.45, p.z, 12));
      for (let y = 0.8; y < 6.5; y += 1.6) fbox('darkSteel', f, s - 0.09, s + 0.09, y, y + 0.05, -0.02, 0.19);
      const q = facePoint(f, s, 0, 0.2);
      B.add('galv', cyl(0.065, 0.16, long ? 'z' : 'x', q.x, 0.1, q.z, 12));
    }
    // 高处管道（只在南北墙）：两根平行管 + 法兰 + 托架
    if (long) {
      [[5.55, 0.075, 0.2], [5.85, 0.05, 0.23]].forEach(([y, r, d], k) => {
        const a = facePoint(f, 0, y, d);
        B.add(k ? 'rust' : 'steel', cyl(r, 2 * H, 'x', a.x, y, a.z, 12));
        for (let s = -H + 6; s < H; s += 6) {
          const p = facePoint(f, s, y, d);
          B.add('darkSteel', cyl(r * 1.6, 0.06, 'x', p.x, y, p.z, 12));
        }
      });
      for (let s = -H + 2; s < H; s += 3) fbox('darkSteel', f, s - 0.04, s + 0.04, 5.4, 6.0, -0.02, 0.3);
    }

    for (const s of [-28, -20, -12, -4, 4, 12, 20, 28]) {
      // 高窗
      if (!noWindow.get(f)!.includes(s)) {
        const w = 2.6, y0 = 4.3, y1 = 5.35;
        fbox('glass', f, s - w / 2, s + w / 2, y0, y1, -0.1, 0.01, false);
        fbox('darkSteel', f, s - w / 2 - 0.08, s + w / 2 + 0.08, y0 - 0.1, y0, -0.1, 0.09, false); // 窗台
        fbox('darkSteel', f, s - w / 2 - 0.08, s + w / 2 + 0.08, y1, y1 + 0.07, -0.1, 0.05, false);
        fbox('darkSteel', f, s - w / 2 - 0.08, s - w / 2, y0, y1, -0.1, 0.05, false);
        fbox('darkSteel', f, s + w / 2, s + w / 2 + 0.08, y0, y1, -0.1, 0.05, false);
        for (let k = 1; k < 4; k++) {
          const m = s - w / 2 + (w * k) / 4;
          fbox('darkSteel', f, m - 0.025, m + 0.025, y0, y1, -0.1, 0.035, false);
        }
        fbox('darkSteel', f, s - w / 2, s + w / 2, (y0 + y1) / 2 - 0.02, (y0 + y1) / 2 + 0.02, -0.1, 0.035, false);
      }
      // 壁灯（高处，朝下）
      const y = 6.0;
      fbox('lamp', f, s - 0.06, s + 0.06, y - 0.1, y + 0.1, -0.02, 0.06);
      fbox('lamp', f, s - 0.03, s + 0.03, y - 0.03, y + 0.03, 0.06, 0.5);
      fbox('lamp', f, s - 0.24, s + 0.24, y - 0.2, y - 0.02, 0.42, 0.78);
      fbox('lens', f, s - 0.2, s + 0.2, y - 0.215, y - 0.2, 0.45, 0.75, false);
    }

    // 配电箱 + 线管（底边在 1.95 米，人碰不到）
    const cab = (s: number, w: number, h: number) => {
      const y0 = 1.95;
      fbox('galv', f, s - w / 2, s + w / 2, y0, y0 + h, -0.02, 0.17);
      fbox('darkSteel', f, s - w / 2 + 0.03, s + w / 2 - 0.03, y0 + 0.03, y0 + h - 0.03, 0.17, 0.18, false);
      fbox('darkSteel', f, s + w / 2 - 0.1, s + w / 2 - 0.06, y0 + h * 0.45, y0 + h * 0.6, 0.18, 0.21, false);
      const p = facePoint(f, s, 0, 0.07);
      B.add('darkSteel', cyl(0.025, 5.3 - (y0 + h), 'y', p.x, (y0 + h + 5.3) / 2, p.z, 8));
    };
    cab(-20, 0.8, 1.05);
    cab(-18.9, 0.5, 0.7);

    contact.strip(f, -H, H, 0.75);
  }

  // 南北墙的卷帘门
  for (const f of [north, south]) {
    const s = -4, w = 4.6, h = 4.1;
    const shutter = boxGeometry(...faceBox(f, s - w / 2, s + w / 2, 0.32, h, -0.1, 0.04), 1);
    swapUV(shutter, 0.5);
    B.add('bldgGrey', shutter, false);
    fbox('yellow', f, s - w / 2 - 0.22, s - w / 2, 0, h + 0.2, -0.1, 0.07, false);
    fbox('yellow', f, s + w / 2, s + w / 2 + 0.22, 0, h + 0.2, -0.1, 0.07, false);
    fbox('darkSteel', f, s - w / 2 - 0.22, s + w / 2 + 0.22, h, h + 0.55, -0.1, 0.16);
    fbox('darkSteel', f, s - w / 2, s + w / 2, 0.32, 0.4, -0.1, 0.055, false);
    for (const e of [-1, 1]) {
      const m = sign(f, s + e * (w / 2 + 0.11), 0.75, 1.3, 0.2, stripeTex, 0.072);
      m.rotation.z = Math.PI / 2;
    }
  }

  // 炸弹点大字（A 在东北，B 在东南）
  const paint = (t: string) => makeTextTexture([t], { fg: 'rgba(186,50,36,0.9)', w: 512, h: 512, worn: true });
  sign(north, 12, 2.9, 2.8, 2.8, paint('A'));
  sign(south, -12, 2.9, 2.8, 2.8, paint('B'));

  // 中文警示牌
  const plateTex = (text: string, bg: string, fg: string) =>
    makeTextTexture([text], { bg, fg, w: 512, h: 256, border: fg, worn: true, font: '900 92px "Microsoft YaHei", "PingFang SC", sans-serif' });
  sign(north, -28, 2.6, 0.9, 0.45, plateTex('注意安全', '#e7c234', '#1c1c1c'), 0.02);
  sign(south, -28, 2.6, 0.9, 0.45, plateTex('禁止吸烟', '#e9e4d8', '#b8261c'), 0.02);
  sign(north, 28, 2.6, 0.9, 0.45, plateTex('叉车通道', '#e7c234', '#1c1c1c'), 0.02);
  sign(south, 28, 2.6, 0.9, 0.45, plateTex('叉车通道', '#e7c234', '#1c1c1c'), 0.02);
  sign(east, 4, 2.6, 1.0, 0.5, plateTex('3 号仓', '#2f5e9c', '#f2f2f2'), 0.02);
  sign(west, 4, 2.6, 1.0, 0.5, plateTex('5 号仓', '#2f5e9c', '#f2f2f2'), 0.02);

  // ======================================================== 分隔墙（z = ±10.5，x ∈ [-20, 20]，门洞 x ∈ ±[9.5, 12]）
  const doors: [number, number][] = [[-12, -9.5], [9.5, 12]];
  for (const sz of [-1, 1]) {
    const zc = 10.5 * sz;
    B.box('coping', v3(-20.08, 5, zc - 0.58), v3(20.08, 5.14, zc + 0.58));
    for (const nz of [-1, 1]) {
      const z0 = zc + nz * 0.5;
      const zo = (d: number) => z0 + nz * d;
      // 墙脚
      for (const [x0, x1] of [[-20, -12], [-9.5, 9.5], [12, 20]]) B.box('plinth', ...aabb(x0, 0, z0, x1, 0.3, zo(0.045)), false);
      // 壁柱
      for (const x of [-17, -5, 0, 5, 17]) B.box('wall', ...aabb(x - 0.28, 0, z0, x + 0.28, 5, zo(0.065)), false);
      for (const [x0, x1] of doors) {
        // 门框
        B.box('darkSteel', ...aabb(x0 - 0.16, 0, z0, x0, 2.76, zo(0.05)), false);
        B.box('darkSteel', ...aabb(x1, 0, z0, x1 + 0.16, 2.76, zo(0.05)), false);
        B.box('darkSteel', ...aabb(x0 - 0.16, 2.6, z0, x1 + 0.16, 2.76, zo(0.05)), false);
        // 门上方的灯
        const xm = (x0 + x1) / 2, y = 3.25;
        B.box('lamp', ...aabb(xm - 0.07, y - 0.07, zo(0), xm + 0.07, y + 0.07, zo(0.06)));
        B.box('lamp', ...aabb(xm - 0.25, y - 0.12, zo(0.06), xm + 0.25, y + 0.04, zo(0.36)));
        B.box('lens', ...aabb(xm - 0.21, y - 0.135, zo(0.09), xm + 0.21, y - 0.12, zo(0.33)), false);
      }
      // 墙端的防撞护角
      for (const xe of [-20, 20]) {
        const s = Math.sign(xe);
        B.box('yellow', ...aabb(xe - s * 0.12, 0, z0, xe + s * 0.012, 1.4, zo(0.02)), false);
      }
    }
    for (const [x0, x1] of doors) {
      // 门洞两侧的竖向警示条（靠两个墙面各一条）
      for (const [x, nx] of [[x0, 1], [x1, -1]] as const) {
        for (const dz of [-0.35, 0.35]) {
          const m = plane(1.2, 0.3, stripeTex);
          m.rotation.set(0, nx > 0 ? Math.PI / 2 : -Math.PI / 2, Math.PI / 2);
          m.position.set(x + nx * 0.004, 0.6, zc + dz);
        }
      }
      // 过梁底面
      const top = plane(x1 - x0, 0.3, stripeTex);
      top.rotation.x = Math.PI / 2;
      top.position.set((x0 + x1) / 2, 2.596, zc);
      // 门槛两边地上的黄黑线
      for (const dz of [-0.56, 0.56]) decals.paintLine((x0 + x1) / 2, zc + dz, x1 - x0, 0.12);
    }
    // 接触阴影
    for (const b of MAP.boxes) {
      if (b.mat === 'wall2' && b.min[1] === 0 && Math.abs((b.min[2] + b.max[2]) / 2 - zc) < 0.01) contact.around(b, 0.6);
    }
  }

  // 分隔墙上的方向指示（字母 + 箭头，箭头按观看者的左右计算）
  const arrowSign = (f: Face, x: number, label: string, toward: number) => {
    const right = new THREE.Vector3().crossVectors(f.n.clone().negate(), V(0, 1, 0));
    const txt = (toward - x) * right.x > 0 ? `${label} →` : `← ${label}`;
    const tex = makeTextTexture([txt], { fg: 'rgba(28,28,28,0.88)', w: 512, h: 256, worn: true });
    sign(f, x * f.t.x, 3.6, 1.9, 0.95, tex);
  };
  for (const sz of [-1, 1]) {
    const label = sz < 0 ? 'A' : 'B';
    const zc = 10.5 * sz;
    const mid: Face = { o: V(0, 0, zc - 0.5 * sz), t: V(1, 0, 0), n: V(0, 0, -sz) };
    const lane: Face = { o: V(0, 0, zc + 0.5 * sz), t: V(1, 0, 0), n: V(0, 0, sz) };
    // 中庭一侧：两扇门旁边各一块，指向门
    arrowSign(mid, -14.2, label, -10.75);
    arrowSign(mid, 14.2, label, 10.75);
    // 通道一侧：西门旁边指向东边的炸弹点
    arrowSign(lane, -14.6, label, 12);
  }

  // ======================================================== 其余贴地方块：压顶、墙脚、接触阴影
  for (const b of MAP.boxes) {
    if (b.min[1] > 0 || b.mat === 'ground' || isPerimeter(b) || b.mat === 'wall2') continue;
    const [x0, , z0] = b.min, [x1, y1, z1] = b.max;
    const h = y1 - b.min[1];
    if ((b.mat === 'wall' || b.mat === 'concrete') && h > 2.5) {
      B.box('coping', v3(x0 - 0.06, y1, z0 - 0.06), v3(x1 + 0.06, y1 + 0.12, z1 + 0.06));
      B.box('plinth', v3(x0 - 0.04, 0, z0 - 0.04), v3(x1 + 0.04, 0.28, z1 + 0.04), false);
    }
    const reach = b.mat.startsWith('crate') ? 0.45 : b.mat.startsWith('cont') ? 0.7 : 0.55;
    contact.around(b, reach);
  }

  // ======================================================== 集装箱
  let seq = 0;
  for (const b of MAP.boxes) {
    if (b.mat.startsWith('cont')) containerDetail(B, b, seq++, plane);
  }

  // ======================================================== 箱子包角
  for (const b of MAP.boxes) {
    if (!b.mat.startsWith('crate')) continue;
    const [x0, y0, z0] = b.min, [x1, y1, z1] = b.max;
    const e = 0.07, o = 0.012;
    for (const [cx, cz] of [[x0, z0], [x0, z1], [x1, z0], [x1, z1]]) {
      const sx = cx === x0 ? -1 : 1, sz = cz === z0 ? -1 : 1;
      B.box('darkSteel', ...aabb(cx - sx * e, y0, cz + sz * o, cx + sx * o, y1, cz - sz * e), false);
    }
    B.box('darkSteel', ...aabb(x0 - o, y1 - e, z0 - o, x1 + o, y1 + 0.004, z0 + e), false);
    B.box('darkSteel', ...aabb(x0 - o, y1 - e, z1 - e, x1 + o, y1 + 0.004, z1 + o), false);
    B.box('darkSteel', ...aabb(x0 - o, y1 - e, z0 - o, x0 + e, y1 + 0.004, z1 + o), false);
    B.box('darkSteel', ...aabb(x1 - e, y1 - e, z0 - o, x1 + o, y1 + 0.004, z1 + o), false);
  }

  // ======================================================== 中央高台和楼梯
  for (const s of [-1, 1]) {
    for (let k = 1; k <= 5; k++) {
      const xa = s * (6 - (k - 1) * 0.6), xb = s * (6 - k * 0.6);
      // 台阶前沿防滑条
      B.box('yellow', ...aabb(xa, k * 0.4 - 0.005, -1.2, xa - s * 0.1, k * 0.4 + 0.006, 1.2), false);
      // 楼梯侧板
      for (const sz of [-1, 1]) B.box('darkSteel', ...aabb(xa, 0, sz * 1.2, xb, k * 0.4 + 0.05, sz * 1.24));
    }
    // 高台边缘的警示条
    const st = plane(2.4, 0.16, stripeTex);
    st.rotation.y = s > 0 ? Math.PI / 2 : -Math.PI / 2;
    st.position.set(s * 3.004, 2.31, 0);
  }
  for (const sz of [-1, 1]) B.box('galv', ...aabb(-3.02, 3.4, sz * 2.68, 3.02, 3.44, sz * 3.02), false);

  // ======================================================== 地面贴花
  const r = rand(2024);
  const pick = <T,>(arr: readonly T[]) => arr[Math.floor(r() * arr.length)];
  for (const s of [-1, 1]) {
    // 井盖、排水篦子
    decals.quad(DECAL.manhole, s * 7.5, s * 6.5, 1.1, 1.1, r() * 6);
    decals.quad(DECAL.manhole, s * -24, s * 26, 1.1, 1.1, r() * 6);
    decals.quad(DECAL.drain, s * 14, s * -31.3, 0.9, 0.6, 0);
    decals.quad(DECAL.drain, s * -6, s * 31.3, 0.9, 0.6, 0);
    decals.quad(DECAL.drain, s * 31.3, s * -12, 0.9, 0.6, Math.PI / 2);
    // 集装箱附近的油渍和轮胎印
    decals.quad(DECAL.oil, s * -9, s * -19.6, 2.2, 1.6, r() * 6);
    decals.quad(DECAL.oil, s * 4.4, s * -18, 1.6, 1.6, r() * 6);
    decals.quad(DECAL.tire, s * -2, s * -24.5, 1.6, 7, Math.PI / 2 + 0.1);
    decals.quad(DECAL.tire, s * 14, s * -18.2, 1.6, 6, Math.PI / 2 - 0.08);
    decals.quad(DECAL.tire, s * 26, s * -2, 1.6, 8, 0.05);
    decals.quad(DECAL.patch, s * -6, s * 2.5, 2.4, 1.8, r() * 3);
    decals.quad(DECAL.patch, s * 22, s * 18, 2.0, 2.0, r() * 3);
  }
  // 两条通道里的叉车箭头都指向东边（炸弹点方向）
  for (const z of [-26, 26]) decals.quad(DECAL.arrow, -16, z, 1.2, 1.8, Math.PI / 2);
  // 随机的裂缝、灰尘、油渍、补丁
  for (let i = 0; i < 70; i++) {
    const x = (r() * 2 - 1) * (H - 1), z = (r() * 2 - 1) * (H - 1);
    const kind = pick([DECAL.crack, DECAL.crack, DECAL.dirt, DECAL.dirt, DECAL.oil, DECAL.patch]);
    if (insideBox(x, z, 0.4)) continue;
    const s = kind === DECAL.dirt ? 2 + r() * 2.5 : kind === DECAL.crack ? 1.2 + r() * 1.6 : 1 + r();
    decals.quad(kind, x, z, s, s, r() * Math.PI * 2);
  }
  // 墙角的落叶和灰
  const corners: [number, number][] = [[-H, -H], [H, -H], [-H, H], [H, H], [-20, -11], [20, 11], [-20, 10], [20, -10]];
  for (const [cx, cz] of corners) {
    for (let k = 0; k < 3; k++) {
      const x = cx - Math.sign(cx) * (0.5 + r() * 1.6), z = cz - Math.sign(cz) * (0.5 + r() * 1.6);
      if (insideBox(x, z, 0.2)) continue;
      decals.quad(k ? DECAL.leaves : DECAL.dirt, x, z, 1.4 + r(), 1.4 + r(), r() * 6);
    }
  }
  for (let i = 0; i < 26; i++) {
    const f = pick(walls);
    const p = facePoint(f, (r() * 2 - 1) * (H - 2), 0, 0.5 + r() * 0.4);
    if (insideBox(p.x, p.z, 0.1)) continue;
    decals.quad(r() < 0.5 ? DECAL.leaves : DECAL.dirt, p.x, p.z, 1.2 + r(), 0.9 + r() * 0.5, yawFor(f.n) + (r() - 0.5) * 0.4);
  }

  // ======================================================== 杂草：墙脚、矮墙和集装箱边、墙角
  const gr = rand(77);
  for (let i = 0; i < 150; i++) {
    const f = walls[i % 4];
    const p = facePoint(f, (gr() * 2 - 1) * (H - 0.6), 0, 0.12 + gr() * 0.25);
    if (insideBox(p.x, p.z, 0.05)) continue;
    grass.tuft(p.x, p.z, 0.35 + gr() * 0.35, gr);
  }
  for (const b of MAP.boxes) {
    if (b.min[1] > 0 || b.max[1] - b.min[1] > 4) continue;
    if (!(b.mat === 'concrete' || b.mat === 'wall' || b.mat.startsWith('cont'))) continue;
    const n = Math.ceil((b.max[0] - b.min[0] + (b.max[2] - b.min[2])) / 2.2);
    for (let k = 0; k < n; k++) {
      const side = Math.floor(gr() * 4);
      let x: number, z: number;
      if (side < 2) {
        x = b.min[0] + gr() * (b.max[0] - b.min[0]);
        z = side ? b.max[2] + 0.12 : b.min[2] - 0.12;
      } else {
        z = b.min[2] + gr() * (b.max[2] - b.min[2]);
        x = side === 3 ? b.max[0] + 0.12 : b.min[0] - 0.12;
      }
      if (insideBox(x, z, 0.03)) continue;
      grass.tuft(x, z, 0.25 + gr() * 0.3, gr);
    }
  }
  for (const [cx, cz] of [[-H, -H], [H, -H], [-H, H], [H, H]]) {
    for (let k = 0; k < 8; k++) grass.tuft(cx - Math.sign(cx) * (0.25 + gr() * 1.2), cz - Math.sign(cz) * (0.25 + gr() * 1.2), 0.4 + gr() * 0.4, gr);
  }

  // ======================================================== 墙外的远景
  skyline(B);

  B.flush(root);
  root.add(decals.mesh(), contact.mesh(), grass.mesh(), ...flat);
  // 墙外的地面（远处建筑的底部要“落地”）
  const outside = new THREE.Mesh(new THREE.PlaneGeometry(900, 900), new THREE.MeshStandardMaterial({ color: 0x8d8576, roughness: 0.95 }));
  outside.rotation.x = -Math.PI / 2;
  outside.position.y = -0.05;
  root.add(outside);
  scene.add(root);
}

/** 把 uv 的两个分量对调并缩放（卷帘门的横向条纹） */
function swapUV(geo: THREE.BufferGeometry, scale: number) {
  const uv = geo.attributes.uv;
  for (let i = 0; i < uv.count; i++) {
    const u = uv.getX(i), v = uv.getY(i);
    uv.setXY(i, v / scale, u / scale);
  }
}

// ------------------------------------------------------------ 集装箱

function containerDetail(
  B: Batch, b: Box, seq: number,
  plane: (w: number, h: number, tex: THREE.Texture) => THREE.Mesh,
) {
  const [x0, y0, z0] = b.min, [x1, y1, z1] = b.max;
  const alongX = x1 - x0 > z1 - z0;
  const o = 0.03;
  // 四角立柱 + 角件
  for (const cx of [x0, x1]) {
    for (const cz of [z0, z1]) {
      const sx = cx === x0 ? 1 : -1, sz = cz === z0 ? 1 : -1;
      B.box('darkSteel', ...aabb(cx - sx * o, y0, cz - sz * o, cx + sx * 0.16, y1, cz + sz * 0.16), false);
      for (const cy of [y0, y1 - 0.14]) {
        B.box('darkSteel', ...aabb(cx - sx * 0.04, cy, cz - sz * 0.04, cx + sx * 0.18, cy + 0.14, cz + sz * 0.18), false);
      }
    }
  }
  // 顶 / 底框梁
  for (const [ya, yb] of [[y0, y0 + 0.13], [y1 - 0.11, y1]]) {
    B.box('darkSteel', ...aabb(x0 - o, ya, z0 - o, x1 + o, yb, z0 + 0.1), false);
    B.box('darkSteel', ...aabb(x0 - o, ya, z1 - 0.1, x1 + o, yb, z1 + o), false);
    B.box('darkSteel', ...aabb(x0 - o, ya, z0 - o, x0 + 0.1, yb, z1 + o), false);
    B.box('darkSteel', ...aabb(x1 - 0.1, ya, z0 - o, x1 + o, yb, z1 + o), false);
  }
  // 箱门端：门缝、四根锁杆、把手、铰链
  const end = seq % 2 ? 1 : -1;
  const w = alongX ? z1 - z0 : x1 - x0;
  const cA = alongX ? (z0 + z1) / 2 : (x0 + x1) / 2;
  const endPos = alongX ? (end > 0 ? x1 : x0) : (end > 0 ? z1 : z0);
  const P = (a: number, y: number, d: number): THREE.Vector3 =>
    alongX ? V(endPos + end * d, y, a) : V(a, y, endPos + end * d);
  const ebox = (m: MatName, a0: number, a1: number, ya: number, yb: number, d0: number, d1: number) => {
    const p = P(a0, ya, d0), q = P(a1, yb, d1);
    B.box(m, ...aabb(p.x, p.y, p.z, q.x, q.y, q.z), false);
  };
  ebox('darkSteel', cA - 0.015, cA + 0.015, y0 + 0.13, y1 - 0.11, -0.01, 0.012);
  for (const a of [cA - w * 0.36, cA - w * 0.14, cA + w * 0.14, cA + w * 0.36]) {
    const p = P(a, 0, 0.045);
    B.add('galv', cyl(0.02, y1 - y0 - 0.35, 'y', p.x, (y0 + y1) / 2, p.z, 8), false);
    for (const y of [y0 + 0.3, y1 - 0.3]) ebox('darkSteel', a - 0.05, a + 0.05, y - 0.04, y + 0.04, 0, 0.06);
    ebox('galv', a - 0.018, a + 0.018, y0 + 1.0, y0 + 1.035, 0.045, 0.1);
    ebox('galv', a - 0.018, a + 0.018, y0 + 1.0, y0 + 1.34, 0.08, 0.1);
  }
  for (const a of [cA - w / 2 + 0.17, cA + w / 2 - 0.17]) {
    for (const y of [y0 + 0.45, (y0 + y1) / 2, y1 - 0.45]) ebox('darkSteel', a - 0.04, a + 0.04, y - 0.08, y + 0.08, 0, 0.04);
  }
  // 侧面的公司名和箱号（虚构）
  const serial = `BLKU ${204417 + Math.round(x0 * 31 + z0 * 7)} ${Math.abs(Math.round(x0 + z0)) % 10}`;
  const tex = makeTextTexture(['BLOCKLINE', serial], {
    fg: 'rgba(240,240,236,0.85)', w: 1024, h: 384, worn: true, font: '900 96px "Arial Black", Impact, sans-serif',
  });
  const len = alongX ? x1 - x0 : z1 - z0;
  for (const side of [-1, 1]) {
    const m = plane(len * 0.5, len * 0.19, tex);
    if (alongX) {
      m.position.set((x0 + x1) / 2, y1 - 0.78, side > 0 ? z1 + 0.02 : z0 - 0.02);
      m.rotation.y = side > 0 ? 0 : Math.PI;
    } else {
      m.position.set(side > 0 ? x1 + 0.02 : x0 - 0.02, y1 - 0.78, (z0 + z1) / 2);
      m.rotation.y = side > 0 ? Math.PI / 2 : -Math.PI / 2;
    }
  }
}

// ------------------------------------------------------------ 远景：厂房、塔吊、水塔、灯杆

function skyline(B: Batch) {
  const r = rand(808);
  // 先占住塔吊、水塔的位置
  const placed: [number, number, number, number][] = [[-8, -72, 8, -56], [-66, 40, -54, 58]];
  const free = (a: number, b: number, c: number, d: number) =>
    !placed.some(([p, q, s, t]) => a < s + 5 && c > p - 5 && b < t + 5 && d > q - 5);
  const mats: SurfaceName[] = ['bldgGrey', 'bldgRust', 'bldgBlue', 'bldgBeige', 'bldgConcrete', 'bldgGrey'];
  const sides: [number, number][] = [[0, -1], [0, 1], [-1, 0], [1, 0]];

  let tries = 0;
  while (placed.length < 30 && tries++ < 500) {
    const [sx, sz] = sides[Math.floor(r() * 4)];
    const w = 12 + r() * 20, d = 10 + r() * 16;
    const dist = 42 + r() * 55;
    const along = (r() * 2 - 1) * 110;
    const cx = sx ? sx * (dist + d / 2) : along, cz = sz ? sz * (dist + d / 2) : along;
    const hw = sx ? d / 2 : w / 2, hd = sx ? w / 2 : d / 2;
    const a = cx - hw, c = cx + hw, b = cz - hd, e = cz + hd;
    if (Math.max(Math.abs(a), Math.abs(c)) < 40 && Math.max(Math.abs(b), Math.abs(e)) < 40) continue;
    if (!free(a, b, c, e)) continue;
    placed.push([a, b, c, e]);
    const h = 11 + r() * 17 + (dist > 70 ? 6 : 0);
    building(B, a, b, c, e, h, mats[Math.floor(r() * mats.length)], r);
  }

  crane(B, 0, -64, 40);
  waterTower(B, -60, 49);
  // 墙外的高杆灯
  for (const [x, z] of [[-37, -37], [37, -37], [-37, 37], [37, 37], [0, 38], [38, 0]]) {
    B.add('galv', cyl(0.18, 22, 'y', x, 11, z, 10, 0.12), false);
    B.box('darkSteel', v3(x - 1.4, 21.6, z - 0.12), v3(x + 1.4, 21.8, z + 0.12), false);
    for (const k of [-1.2, -0.4, 0.4, 1.2]) B.box('lamp', v3(x + k - 0.3, 21.8, z - 0.25), v3(x + k + 0.3, 22.4, z + 0.25), false);
  }
}

/** 一个三角形的两面都加上（远景用，不在乎朝向） */
export function twoSided(tris: number[][][]): THREE.BufferGeometry {
  const pos: number[] = [];
  for (const [a, b, c] of tris) pos.push(...a, ...b, ...c, ...a, ...c, ...b);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

function building(B: Batch, x0: number, z0: number, x1: number, z1: number, h: number, mat: SurfaceName, r: () => number) {
  B.box(mat, v3(x0, 0, z0), v3(x1, h, z1), false);
  const shed = mat === 'bldgGrey' || mat === 'bldgRust' || mat === 'bldgBlue';
  if (shed) {
    // 双坡屋顶 + 山墙
    const alongX = x1 - x0 > z1 - z0;
    const rise = Math.min(4, (alongX ? z1 - z0 : x1 - x0) * 0.15);
    const ov = 0.4;
    const X0 = x0 - ov, X1 = x1 + ov, Z0 = z0 - ov, Z1 = z1 + ov;
    const xm = (x0 + x1) / 2, zm = (z0 + z1) / 2, top = h + rise;
    const roof = alongX
      ? twoSided([
        [[X0, h, Z0], [X1, h, Z0], [X1, top, zm]], [[X0, h, Z0], [X1, top, zm], [X0, top, zm]],
        [[X0, h, Z1], [X1, h, Z1], [X1, top, zm]], [[X0, h, Z1], [X1, top, zm], [X0, top, zm]],
      ])
      : twoSided([
        [[X0, h, Z0], [X0, h, Z1], [xm, top, Z1]], [[X0, h, Z0], [xm, top, Z1], [xm, top, Z0]],
        [[X1, h, Z0], [X1, h, Z1], [xm, top, Z1]], [[X1, h, Z0], [xm, top, Z1], [xm, top, Z0]],
      ]);
    // 屋面波纹顺着坡向
    const p = roof.attributes.position;
    const uv = new Float32Array(p.count * 2);
    for (let i = 0; i < p.count; i++) {
      uv[i * 2] = (alongX ? p.getX(i) : p.getZ(i)) / 2.6;
      uv[i * 2 + 1] = (alongX ? p.getZ(i) : p.getX(i)) / 2.6;
    }
    roof.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    B.add('roof', roof, false, false);
    const gable = alongX
      ? twoSided([[[x0, h, z0], [x0, h, z1], [x0, top, zm]], [[x1, h, z0], [x1, h, z1], [x1, top, zm]]])
      : twoSided([[[x0, h, z0], [x1, h, z0], [xm, top, z0]], [[x0, h, z1], [x1, h, z1], [xm, top, z1]]]);
    B.add(mat, gable, false, false);
    // 侧墙上的一排高窗
    const sideLen = alongX ? x1 - x0 : z1 - z0;
    const n = Math.floor(sideLen / 5);
    for (let k = 0; k < n; k++) {
      const s = (k + 0.5) * (sideLen / n);
      const wy0 = h - 3.2, wy1 = h - 1.6;
      if (alongX) B.box('glass', v3(x0 + s - 1.4, wy0, z0 - 0.06), v3(x0 + s + 1.4, wy1, z1 + 0.06), false);
      else B.box('glass', v3(x0 - 0.06, wy0, z0 + s - 1.4), v3(x1 + 0.06, wy1, z0 + s + 1.4), false);
    }
    // 屋脊上的通风器
    for (let k = 1; k <= 3; k++) {
      const t = k / 4;
      const cx = alongX ? x0 + (x1 - x0) * t : xm, cz = alongX ? zm : z0 + (z1 - z0) * t;
      B.add('galv', cyl(0.35, 1.2, 'y', cx, top + 0.4, cz, 10), false);
      B.add('galv', cyl(0.55, 0.15, 'y', cx, top + 1.05, cz, 10, 0.2), false);
    }
  } else {
    // 平屋顶：女儿墙 + 楼层窗带 + 屋顶设备
    B.box('coping', v3(x0 - 0.15, h, z0 - 0.15), v3(x1 + 0.15, h + 1, z1 + 0.15), false);
    const floors = Math.floor((h - 1) / 3.4);
    for (let k = 0; k < floors; k++) {
      const y = 1.4 + k * 3.4;
      B.box('glass', v3(x0 + 0.6, y, z0 - 0.05), v3(x1 - 0.6, y + 1.5, z1 + 0.05), false);
      B.box('glass', v3(x0 - 0.05, y, z0 + 0.6), v3(x1 + 0.05, y + 1.5, z1 - 0.6), false);
    }
    const ac = Math.floor(r() * 3) + 1;
    for (let k = 0; k < ac; k++) {
      const cx = x0 + 2 + r() * (x1 - x0 - 4), cz = z0 + 2 + r() * (z1 - z0 - 4);
      B.box('galv', v3(cx - 1, h + 1, cz - 0.7), v3(cx + 1, h + 2.3, cz + 0.7), false);
    }
    if (r() < 0.5) {
      const cx = x0 + 1.5 + r() * (x1 - x0 - 3), cz = z0 + 1.5 + r() * (z1 - z0 - 3);
      B.add('rust', cyl(0.6, 7, 'y', cx, h + 4, cz, 12), false);
    }
  }
}

function crane(B: Batch, x: number, z: number, h: number) {
  const m = 0.9; // 塔身半宽
  const add = (a: THREE.Vector3, b: THREE.Vector3, w = 0.12) => B.add('yellow', strut(a, b, w), false, false);
  // 塔身：四根主肢 + 每节的横杆和斜杆
  const c: [number, number][] = [[-m, -m], [m, -m], [m, m], [-m, m]];
  for (const [cx, cz] of c) add(V(x + cx, 0, z + cz), V(x + cx, h, z + cz), 0.18);
  for (let y = 0; y < h; y += 2) {
    for (let k = 0; k < 4; k++) {
      const [ax, az] = c[k], [bx, bz] = c[(k + 1) % 4];
      add(V(x + ax, y, z + az), V(x + bx, y, z + bz));
      add(V(x + ax, y, z + az), V(x + bx, y + 2, z + bz));
    }
  }
  // 回转台 + 驾驶室
  B.add('darkSteel', boxGeometry(v3(x - 1.3, h, z - 1.3), v3(x + 1.3, h + 0.8, z + 1.3), 1), false);
  B.add('white', boxGeometry(v3(x + 1.0, h - 1.6, z - 1.9), v3(x + 2.6, h + 0.2, z - 0.6), 1), false);
  B.add('glass', boxGeometry(v3(x + 2.6, h - 1.4, z - 1.8), v3(x + 2.65, h - 0.1, z - 0.7), 1), false);
  // 塔帽
  add(V(x - m, h + 0.8, z), V(x, h + 7, z), 0.16);
  add(V(x + m, h + 0.8, z), V(x, h + 7, z), 0.16);
  // 起重臂（沿 +x，三角截面）+ 平衡臂（沿 -x）
  const jl = 42, cl = 14, jy = h + 0.8, jh = 1.6, jw = 0.8;
  const tp = (t: number) => V(x + t, jy + jh, z);
  const bl = (t: number) => V(x + t, jy, z - jw);
  const br = (t: number) => V(x + t, jy, z + jw);
  add(bl(0), bl(jl), 0.14);
  add(br(0), br(jl), 0.14);
  add(tp(1), tp(jl - 1), 0.14);
  for (let t = 0; t < jl; t += 2) {
    add(bl(t), tp(t + 1));
    add(br(t), tp(t + 1));
    add(bl(t), br(t));
    add(tp(t + 1), bl(t + 2));
    add(tp(t + 1), br(t + 2));
  }
  add(bl(-cl), bl(0), 0.16);
  add(br(-cl), br(0), 0.16);
  for (let t = -cl; t < 0; t += 2) {
    add(bl(t), br(t));
    add(bl(t), br(t + 2));
  }
  // 拉杆
  add(V(x, h + 7, z), tp(jl * 0.55), 0.06);
  add(V(x, h + 7, z), V(x - cl + 1, jy, z), 0.06);
  // 配重块
  B.add('bldgConcrete', boxGeometry(v3(x - cl, jy - 2.4, z - 1.0), v3(x - cl + 3.6, jy, z + 1.0), 3), false);
  // 小车、钢丝绳、吊钩、一捆钢管
  const tx = x + 26;
  B.add('darkSteel', boxGeometry(v3(tx - 0.6, jy - 0.4, z - 0.9), v3(tx + 0.6, jy, z + 0.9), 1), false);
  for (const dx of [-0.2, 0.2]) B.add('cable', cyl(0.03, 16, 'y', tx + dx, jy - 8, z, 4), false);
  B.add('yellow', boxGeometry(v3(tx - 0.4, jy - 17, z - 0.25), v3(tx + 0.4, jy - 16, z + 0.25), 1), false);
  B.add('darkSteel', cyl(0.08, 0.8, 'y', tx, jy - 17.4, z, 8), false);
  for (let k = 0; k < 5; k++) B.add('rust', cyl(0.16, 7, 'x', tx, jy - 18.2 - (k % 2) * 0.28, z - 0.4 + k * 0.2, 8), false);
}

function waterTower(B: Batch, x: number, z: number) {
  const h = 20;
  const legs: [number, number][] = [[-2.6, -2.6], [2.6, -2.6], [2.6, 2.6], [-2.6, 2.6]];
  for (const [lx, lz] of legs) B.add('steel', strut(V(x + lx * 1.25, 0, z + lz * 1.25), V(x + lx * 0.8, h, z + lz * 0.8), 0.3), false, false);
  for (let y = 5; y < h; y += 5) {
    const s = 1.25 - (y / h) * 0.45;
    for (let k = 0; k < 4; k++) {
      const [ax, az] = legs[k], [bx, bz] = legs[(k + 1) % 4];
      B.add('steel', strut(V(x + ax * s, y, z + az * s), V(x + bx * s, y, z + bz * s), 0.12), false, false);
    }
  }
  B.add('bldgBlue', cyl(4.2, 7, 'y', x, h + 3.5, z, 24), false);
  const cone = new THREE.ConeGeometry(4.4, 2.2, 24);
  cone.translate(x, h + 8.1, z);
  B.add('roof', cone, false);
  B.add('steel', cyl(4.35, 0.25, 'y', x, h + 0.2, z, 24), false);
}

// ------------------------------------------------------------ 地面贴花（一张图集合成一个网格）

export class DecalBuilder {
  private pos: number[] = [];
  private uv: number[] = [];
  private n = 0;
  private stripePos: number[] = [];
  private stripeUv: number[] = [];
  private renderer: THREE.WebGLRenderer;

  constructor(renderer: THREE.WebGLRenderer) {
    this.renderer = renderer;
  }

  private push(pos: number[], uv: number[], p: number[][]) {
    for (const k of [0, 2, 1, 0, 3, 2]) {
      pos.push(p[k][0], p[k][1], p[k][2]);
      uv.push(p[k][3], p[k][4]);
    }
  }

  quad(idx: number, x: number, z: number, w: number, d: number, rot: number) {
    const c = Math.cos(rot), s = Math.sin(rot);
    const y = 0.01 + (this.n++ % 7) * 0.0012;
    const col = idx % DECAL_GRID, row = Math.floor(idx / DECAL_GRID);
    const e = 0.004;
    const u0 = col / DECAL_GRID + e, u1 = (col + 1) / DECAL_GRID - e;
    const v1 = 1 - row / DECAL_GRID - e, v0 = 1 - (row + 1) / DECAL_GRID + e;
    const corners = [[-w / 2, -d / 2, u0, v1], [w / 2, -d / 2, u1, v1], [w / 2, d / 2, u1, v0], [-w / 2, d / 2, u0, v0]];
    this.push(this.pos, this.uv, corners.map(([lx, lz, u, v]) => [x + lx * c - lz * s, y, z + lx * s + lz * c, u, v]));
  }

  /** 地上一条沿 x 方向的黄黑警示线 */
  paintLine(x: number, z: number, w: number, d: number) {
    const reps = w / (d * 4);
    const corners = [[-w / 2, -d / 2, 0, 1], [w / 2, -d / 2, reps, 1], [w / 2, d / 2, reps, 0], [-w / 2, d / 2, 0, 0]];
    this.push(this.stripePos, this.stripeUv, corners.map(([lx, lz, u, v]) => [x + lx, 0.011, z + lz, u, v]));
  }

  mesh(): THREE.Object3D {
    const g = new THREE.Group();
    const mk = (pos: number[], uv: number[], tex: THREE.Texture, rough: number) => {
      if (!pos.length) return;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      const nrm = new Float32Array(pos.length);
      for (let i = 1; i < nrm.length; i += 3) nrm[i] = 1;
      geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
      const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
        map: tex, transparent: true, depthWrite: false, roughness: rough,
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4,
      }));
      m.receiveShadow = true;
      m.renderOrder = 1;
      g.add(m);
    };
    mk(this.pos, this.uv, makeDecalAtlas(this.renderer), 0.85);
    mk(this.stripePos, this.stripeUv, makeStripeTexture(this.renderer), 0.7);
    return g;
  }
}

// ------------------------------------------------------------ 接触阴影（墙脚 / 箱底的一圈柔和暗边）

export class ContactShadows {
  private pos: number[] = [];
  private uv: number[] = [];

  /** 从墙脚线 a-b 向 n 方向延伸 reach 米的条带；base 是所在地面的高度 */
  band(ax: number, az: number, bx: number, bz: number, nx: number, nz: number, reach: number, base = 0) {
    const y = base + 0.006;
    const p = [[ax, az, 0], [bx, bz, 0], [bx + nx * reach, bz + nz * reach, 1], [ax + nx * reach, az + nz * reach, 1]];
    // 三角形要朝上
    const up = (p[1][1] - p[0][1]) * (p[3][0] - p[0][0]) - (p[1][0] - p[0][0]) * (p[3][1] - p[0][1]) > 0;
    for (const k of up ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2]) {
      this.pos.push(p[k][0], y, p[k][1]);
      this.uv.push(p[k][2], 0.5);
    }
  }

  strip(f: Face, s0: number, s1: number, reach: number) {
    const a = facePoint(f, s0, 0, 0), b = facePoint(f, s1, 0, 0);
    this.band(a.x, a.z, b.x, b.z, f.n.x, f.n.z, reach);
  }

  around(b: Box, reach: number) {
    const [x0, , z0] = b.min, [x1, , z1] = b.max;
    this.band(x0, z0, x1, z0, 0, -1, reach);
    this.band(x0, z1, x1, z1, 0, 1, reach);
    this.band(x0, z0, x0, z1, -1, 0, reach);
    this.band(x1, z0, x1, z1, 1, 0, reach);
  }

  mesh(): THREE.Mesh {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
      map: makeContactShadowTexture(), transparent: true, depthWrite: false, opacity: 0.75,
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2,
    }));
    m.renderOrder = 1;
    return m;
  }
}

// ------------------------------------------------------------ 杂草（交叉的两片透明面）

export class Grass {
  private pos: number[] = [];
  private uv: number[] = [];
  private col: number[] = [];

  /** @param rgb 整体颜色倍数（沙漠里的枯草偏黄） */
  constructor(private rgb: [number, number, number] = [1, 1, 1]) {}

  tuft(x: number, z: number, h: number, r: () => number) {
    const w = h * (1.2 + r() * 0.6);
    const a0 = r() * Math.PI;
    const tint = 0.75 + r() * 0.4;
    const yellow = r() * 0.25;
    for (const a of [a0, a0 + Math.PI / 2]) {
      const c = (Math.cos(a) * w) / 2, s = (Math.sin(a) * w) / 2;
      const p = [[x - c, 0, z - s, 0, 0], [x + c, 0, z + s, 1, 0], [x + c, h, z + s, 1, 1], [x - c, h, z - s, 0, 1]];
      for (const k of [0, 1, 2, 0, 2, 3]) {
        this.pos.push(p[k][0], p[k][1], p[k][2]);
        this.uv.push(p[k][3], p[k][4]);
        this.col.push(tint * (1 + yellow) * this.rgb[0], tint * (1 + yellow * 0.6) * this.rgb[1], tint * 0.85 * this.rgb[2]);
      }
    }
  }

  mesh(): THREE.Mesh {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    // 法线一律朝上，草的明暗跟地面一致，不会出现背光面全黑
    const nrm = new Float32Array(this.pos.length);
    for (let i = 1; i < nrm.length; i += 3) nrm[i] = 1;
    geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
      map: makeGrassTexture(), alphaTest: 0.45, side: THREE.DoubleSide, roughness: 0.95, vertexColors: true,
    }));
    m.receiveShadow = true;
    return m;
  }
}
