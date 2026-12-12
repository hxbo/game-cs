// 沙漠小镇的纯装饰：墙顶压顶和垛口、墙脚、高窗和木椽头、摊位的布棚、水井架、板车轮子、棕榈树、
// 枯草、地面污渍，以及墙外的土房子、圆顶和塔楼。都不参与碰撞：贴墙的东西在人身高度内最多凸出几厘米。
import * as THREE from 'three';
import { MAP, isResting, type Box } from '../shared/map';
import { Batch, ContactShadows, DecalBuilder, Grass, V, aabb, cyl, twoSided, v3, type MatName } from './decor';
import type { Surfaces, SurfaceName } from './materials';
import { DECAL, makeTextTexture, rand } from './textures';

const isWall = (b: Box) => b.mat === 'sandstone' || b.mat === 'sandstoneDark' || b.mat === 'adobe';

function isPerimeter(b: Box): boolean {
  const H = MAP.half;
  return b.max[2] <= -H || b.min[2] >= H || b.max[0] <= -H || b.min[0] >= H;
}

/** (x, z) 是否在某个贴地的地图方块里（含边距） */
function insideBox(x: number, z: number, m: number): boolean {
  for (const b of MAP.boxes) {
    if (b.mat === 'sand' || b.min[1] > 0.5) continue;
    if (x > b.min[0] - m && x < b.max[0] + m && z > b.min[2] - m && z < b.max[2] + m) return true;
  }
  return false;
}

/** (x, z) 处有没有顶面在高度 y 的方块（上层的地面） */
function floorAt(x: number, z: number, y: number): boolean {
  for (const b of MAP.boxes) {
    if (Math.abs(b.max[1] - y) > 0.02) continue;
    if (x > b.min[0] && x < b.max[0] && z > b.min[2] && z < b.max[2]) return true;
  }
  return false;
}

/**
 * 方块四周墙脚的接触阴影。落在地面上的方块四周都画；
 * 落在上层的（平台、桥上的护墙和箱子）只画外面还有地面的那几段，免得阴影悬在半空。
 */
function contactAround(contact: ContactShadows, b: Box, reach: number) {
  const [x0, y0, z0] = b.min, [x1, , z1] = b.max;
  if (y0 <= 0.01) {
    contact.around(b, reach);
    return;
  }
  const sides: [number, number, number, number, number, number][] = [
    [x0, z0, x1, z0, 0, -1], [x0, z1, x1, z1, 0, 1], [x0, z0, x0, z1, -1, 0], [x1, z0, x1, z1, 1, 0],
  ];
  for (const [ax, az, bx, bz, nx, nz] of sides) {
    const len = Math.hypot(bx - ax, bz - az);
    const n = Math.max(1, Math.round(len / 1.5));
    for (let k = 0; k < n; k++) {
      const sx = ax + ((bx - ax) * k) / n, sz = az + ((bz - az) * k) / n;
      const ex = ax + ((bx - ax) * (k + 1)) / n, ez = az + ((bz - az) * (k + 1)) / n;
      if (!floorAt((sx + ex) / 2 + nx * reach * 0.6, (sz + ez) / 2 + nz * reach * 0.6, y0)) continue;
      contact.band(sx, sz, ex, ez, nx, nz, reach, y0);
    }
  }
}

/** 一棵棕榈树：微微弯的树干 + 一圈下垂的叶子 */
function palm(B: Batch, x: number, y: number, z: number, h: number, r: () => number) {
  const lean = r() * Math.PI * 2, bend = 0.5 + r() * 0.9;
  const at = (t: number) => V(x + Math.cos(lean) * bend * t * t, y + h * t, z + Math.sin(lean) * bend * t * t);
  const segs = 7;
  for (let k = 0; k < segs; k++) {
    const a = at(k / segs), b = at((k + 1) / segs);
    const rad = 0.2 - (k / segs) * 0.08;
    const g = new THREE.CylinderGeometry(rad * 0.86, rad, a.distanceTo(b) + 0.03, 8);
    g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(V(0, 1, 0), b.clone().sub(a).normalize()));
    const m = a.clone().add(b).multiplyScalar(0.5);
    g.translate(m.x, m.y, m.z);
    B.add('palmTrunk', g, true, false);
  }
  const top = at(1);
  const n = 11;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 + r() * 0.4;
    const len = 2.2 + r() * 1.1, rise = 0.5 + r() * 0.5;
    const dx = Math.cos(a), dz = Math.sin(a);
    // 叶子：沿叶脉分几段，先翘起再垂下去；每段是一个由宽到窄的四边形
    const pt = (t: number, side: number) => {
      const w = (0.42 * (1 - t) + 0.04) * side;
      return [top.x + dx * len * t - dz * w, top.y + rise * t - 1.9 * t * t * (len / 3), top.z + dz * len * t + dx * w];
    };
    const tris: number[][][] = [];
    const parts = 5;
    for (let k = 0; k < parts; k++) {
      const t0 = k / parts, t1 = (k + 1) / parts;
      const a0 = pt(t0, -1), b0 = pt(t0, 1), a1 = pt(t1, -1), b1 = pt(t1, 1);
      tris.push([a0, b0, b1], [a0, b1, a1]);
    }
    B.add('palmLeaf', twoSided(tris), true, false);
  }
  // 树冠下面的一团枯叶
  B.add('palmTrunk', cyl(0.28, 0.5, 'y', top.x, top.y - 0.2, top.z, 8, 0.16), false, false);
}

export function buildDesertDecor(scene: THREE.Scene, surfaces: Surfaces, renderer: THREE.WebGLRenderer) {
  const root = new THREE.Group();
  root.name = 'decor';
  const B = new Batch(surfaces);
  const H = MAP.half;
  const decals = new DecalBuilder(renderer);
  const contact = new ContactShadows();
  const grass = new Grass([2.1, 1.05, 0.42]);
  const flat: THREE.Object3D[] = [];
  const r = rand(909);

  // ======================================================== 外墙：墙脚、压顶、垛口
  B.box('sandBase', v3(-H, 0, -H), v3(H, 0.34, -H + 0.05), false);
  B.box('sandBase', v3(-H, 0, H - 0.05), v3(H, 0.34, H), false);
  B.box('sandBase', v3(-H, 0, -H), v3(-H + 0.05, 0.34, H), false);
  B.box('sandBase', v3(H - 0.05, 0, -H), v3(H, 0.34, H), false);
  // 垛口跟着外墙的高度走
  const wallTop = Math.max(...MAP.boxes.filter(isPerimeter).map((b) => b.max[1]));
  for (let s = -H - 1; s < H + 1; s += 2.2) {
    B.box('sandstone', v3(s, wallTop, -H - 1), v3(s + 1.1, wallTop + 0.75, -H));
    B.box('sandstone', v3(s, wallTop, H), v3(s + 1.1, wallTop + 0.75, H + 1));
    B.box('sandstone', v3(-H - 1, wallTop, s), v3(-H, wallTop + 0.75, s + 1.1));
    B.box('sandstone', v3(H, wallTop, s), v3(H + 1, wallTop + 0.75, s + 1.1));
  }
  contact.band(-H, -H, H, -H, 0, 1, 0.8);
  contact.band(-H, H, H, H, 0, -1, 0.8);
  contact.band(-H, -H, -H, H, 1, 0, 0.8);
  contact.band(H, -H, H, H, -1, 0, 0.8);

  // ======================================================== 墙和房子
  for (const b of MAP.boxes) {
    // 斜坡下面看不见的小台阶不装饰
    if (b.mat === 'sand' || b.hidden || isPerimeter(b)) continue;
    const [x0, y0, z0] = b.min, [x1, y1, z1] = b.max;
    const w = x1 - x0, d = z1 - z0, h = y1 - y0;
    /** 落在地面上 */
    const grounded = y0 <= 0.01;
    /** 落在地面或者上层的地面上（不是悬空的过梁 / 屋顶 / 桥面） */
    const resting = grounded || isResting(b);

    if (isWall(b)) {
      if (y1 >= 5) B.box('sandTrim', v3(x0 - 0.07, y1, z0 - 0.07), v3(x1 + 0.07, y1 + 0.16, z1 + 0.07));
      if (resting && h > 2.5) B.box('sandBase', v3(x0 - 0.04, y0, z0 - 0.04), v3(x1 + 0.04, y0 + 0.34, z1 + 0.04), false);
      if (!resting && y0 >= 2.5) {
        if (Math.min(w, d) <= 1.5) {
          // 门洞 / 拱门的过梁：底下托一根木梁
          B.box('woodDark', v3(x0 - 0.05, y0 - 0.13, z0 - 0.05), v3(x1 + 0.05, y0, z1 + 0.05));
        } else {
          // 暗道的顶：一排木椽子
          const alongX = w > d;
          for (let s = (alongX ? x0 : z0) + 0.6; s < (alongX ? x1 : z1); s += 1.4) {
            if (alongX) B.box('woodDark', v3(s - 0.09, y0 - 0.16, z0), v3(s + 0.09, y0, z1), false);
            else B.box('woodDark', v3(x0, y0 - 0.16, s - 0.09), v3(x1, y0, s + 0.09), false);
          }
        }
      }
      // 大房子：高处的小窗、露出墙面的木椽头、屋顶上的小阁楼
      if (grounded && h >= 5 && Math.min(w, d) >= 5) {
        const faces: [number, number, number, number, boolean][] = [
          [x0, x1, z0, -1, true], [x0, x1, z1, 1, true], [z0, z1, x0, -1, false], [z0, z1, x1, 1, false],
        ];
        for (const [a0, a1, c, n, alongX] of faces) {
          for (let s = a0 + 2; s < a1 - 1; s += 4) {
            const wy0 = y1 - 2.7, wy1 = y1 - 1.5, ww = 0.9;
            const p = (u: number, y: number, o: number): [number, number, number] => (alongX ? [u, y, c + n * o] : [c + n * o, y, u]);
            B.box('glass', ...aabb(...p(s - ww / 2, wy0, -0.02), ...p(s + ww / 2, wy1, 0.015)), false);
            B.box('woodDark', ...aabb(...p(s - ww / 2 - 0.08, wy0 - 0.09, -0.02), ...p(s + ww / 2 + 0.08, wy0, 0.07)), false);
            B.box('woodDark', ...aabb(...p(s - ww / 2 - 0.08, wy1, -0.02), ...p(s + ww / 2 + 0.08, wy1 + 0.08, 0.05)), false);
            B.box('woodDark', ...aabb(...p(s - 0.03, wy0, 0), ...p(s + 0.03, wy1, 0.035)), false);
          }
          for (let s = a0 + 0.8; s < a1 - 0.4; s += 1.3) {
            const q = alongX ? V(s, y1 - 0.55, c + n * 0.12) : V(c + n * 0.12, y1 - 0.55, s);
            B.add('woodDark', cyl(0.07, 0.5, alongX ? 'z' : 'x', q.x, q.y, q.z, 6), true, false);
          }
        }
        if (w >= 7 && d >= 6) {
          const cx = x0 + w * (0.3 + r() * 0.4), cz = z0 + d * (0.3 + r() * 0.4);
          B.box(b.mat, v3(cx - 1.4, y1, cz - 1.2), v3(cx + 1.4, y1 + 1.7, cz + 1.2));
          B.box('sandTrim', v3(cx - 1.5, y1 + 1.7, cz - 1.3), v3(cx + 1.5, y1 + 1.84, cz + 1.3));
        }
      }
    }

    if (resting) contactAround(contact, b, b.mat.startsWith('crate') ? 0.45 : h > 2.5 ? 0.75 : 0.5);

    // 箱子包角
    if (b.mat.startsWith('crate')) {
      const e = 0.07, o = 0.012;
      for (const [cx, cz] of [[x0, z0], [x0, z1], [x1, z0], [x1, z1]]) {
        const sx = cx === x0 ? -1 : 1, sz = cz === z0 ? -1 : 1;
        B.box('darkSteel', ...aabb(cx - sx * e, y0, cz + sz * o, cx + sx * o, y1, cz - sz * e), false);
      }
    }

    if (b.mat === 'planks' && resting) {
      if (h < 1) {
        // 摊位：柜台四角立柱撑起一块布棚，前后垂下一截布边，柜台上摆着货
        const cloth: MatName = (['clothRed', 'clothBlue', 'clothCream'] as const)[Math.floor(r() * 3)];
        const top = y0 + 2.36;
        for (const px of [x0 + 0.08, x1 - 0.08]) {
          for (const pz of [z0 + 0.08, z1 - 0.08]) B.box('woodDark', v3(px - 0.04, y1, pz - 0.04), v3(px + 0.04, top, pz + 0.04));
        }
        const o = 0.5;
        B.box(cloth, v3(x0 - o, top, z0 - o), v3(x1 + o, top + 0.05, z1 + o));
        const alongX = w > d;
        for (const side of [-1, 1]) {
          for (let s = (alongX ? x0 : z0) - o; s < (alongX ? x1 : z1) + o - 0.01; s += 0.5) {
            const drop = 0.16 + ((Math.round(s * 2) & 1) ? 0.1 : 0);
            if (alongX) {
              const zc = side < 0 ? z0 - o : z1 + o;
              B.box(cloth, v3(s, top - drop, zc - 0.012), v3(s + 0.5, top, zc + 0.012), false);
            } else {
              const xc = side < 0 ? x0 - o : x1 + o;
              B.box(cloth, v3(xc - 0.012, top - drop, s), v3(xc + 0.012, top, s + 0.5), false);
            }
          }
        }
        for (let k = 0; k < 5; k++) {
          const gx = x0 + 0.25 + r() * (w - 0.5), gz = z0 + 0.25 + r() * (d - 0.5);
          if (r() < 0.5) B.add('clay', cyl(0.12, 0.3, 'y', gx, y1 + 0.15, gz, 8, 0.07));
          else B.box(r() < 0.5 ? 'crateDark' : 'clothCream', v3(gx - 0.16, y1, gz - 0.13), v3(gx + 0.16, y1 + 0.16 + r() * 0.1, gz + 0.13));
        }
      } else {
        // 板车：两侧各两个木轮，上面堆着麻袋
        const alongX = w > d;
        for (const side of [-1, 1]) {
          for (const t of [0.22, 0.78]) {
            const wx = alongX ? x0 + w * t : side < 0 ? x0 - 0.035 : x1 + 0.035;
            const wz = alongX ? (side < 0 ? z0 - 0.035 : z1 + 0.035) : z0 + d * t;
            B.add('woodDark', cyl(0.5, 0.07, alongX ? 'z' : 'x', wx, y0 + 0.5, wz, 14));
            B.add('darkSteel', cyl(0.1, 0.09, alongX ? 'z' : 'x', wx, y0 + 0.5, wz, 8), false);
          }
        }
        B.box('sack', v3(x0 + 0.2, y1, z0 + 0.15), v3(x1 - 0.5, y1 + 0.28, z1 - 0.15));
      }
    }

    if (b.mat === 'stone' && grounded && Math.abs(w - 2) < 0.01 && Math.abs(d - 2) < 0.01 && h < 1) {
      // 水井：井口上的木架、横梁、小棚顶、绳子和水桶
      const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
      B.box('glass', v3(x0 + 0.3, y1 - 0.02, z0 + 0.3), v3(x1 - 0.3, y1 + 0.005, z1 - 0.3), false);
      for (const s of [-1, 1]) B.box('woodDark', v3(cx + s * 0.86 - 0.06, y1, cz - 0.06), v3(cx + s * 0.86 + 0.06, 2.5, cz + 0.06));
      B.add('woodDark', cyl(0.06, 2, 'x', cx, 2.2, cz, 8));
      B.box('planks', v3(cx - 1.25, 2.5, cz - 0.9), v3(cx + 1.25, 2.58, cz + 0.9));
      B.add('cable', cyl(0.012, 0.9, 'y', cx + 0.2, 1.75, cz, 4), false);
      B.add('woodDark', cyl(0.14, 0.26, 'y', cx + 0.2, 1.2, cz, 10, 0.17));
    }

    if (b.mat === 'stone' && grounded && h < 0.8 && h > 0.5) {
      // 花坛里的棕榈树
      palm(B, (x0 + x1) / 2, y1 - 0.05, (z0 + z1) / 2, 5.4, r);
      B.box('sand', v3(x0 + 0.12, y1 - 0.03, z0 + 0.12), v3(x1 - 0.12, y1 + 0.004, z1 - 0.12), false);
    }
  }

  // ======================================================== 炸弹点大字（刷在外墙上）
  const paint = (t: string) => makeTextTexture([t], { fg: 'rgba(170,44,30,0.9)', w: 512, h: 512, worn: true });
  const letter = (t: string, x: number, y: number, z: number, rotY: number) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(2.8, 2.8), new THREE.MeshStandardMaterial({
      map: paint(t), transparent: true, roughness: 0.8, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2,
    }));
    m.position.set(x, y, z);
    m.rotation.y = rotY;
    m.receiveShadow = true;
    flat.push(m);
  };
  for (const site of MAP.bombSites) {
    const north = site.mark[1] < 0;
    letter(site.name, site.mark[0], (site.y ?? 0) + 3.2, north ? -H + 0.014 : H - 0.014, north ? 0 : Math.PI);
  }

  // ======================================================== 地面：污渍、裂缝、墙脚的枯草
  for (let i = 0; i < 60; i++) {
    const x = (r() * 2 - 1) * (H - 1), z = (r() * 2 - 1) * (H - 1);
    if (insideBox(x, z, 0.4)) continue;
    const kind = r() < 0.7 ? DECAL.dirt : DECAL.crack;
    const s = kind === DECAL.dirt ? 2.5 + r() * 3 : 1.2 + r() * 1.4;
    decals.quad(kind, x, z, s, s, r() * Math.PI * 2);
  }
  const gr = rand(77);
  for (const b of MAP.boxes) {
    if (b.min[1] > 0.01 || b.hidden || b.mat === 'sand' || b.max[1] - b.min[1] < 0.6) continue;
    const per = isPerimeter(b);
    const n = Math.ceil((b.max[0] - b.min[0] + (b.max[2] - b.min[2])) / (per ? 1.4 : 2.6));
    for (let k = 0; k < n; k++) {
      const side = Math.floor(gr() * 4);
      let x: number, z: number;
      if (side < 2) {
        x = b.min[0] + gr() * (b.max[0] - b.min[0]);
        z = side ? b.max[2] + 0.14 : b.min[2] - 0.14;
      } else {
        z = b.min[2] + gr() * (b.max[2] - b.min[2]);
        x = side === 3 ? b.max[0] + 0.14 : b.min[0] - 0.14;
      }
      if (Math.abs(x) > H - 0.1 || Math.abs(z) > H - 0.1 || insideBox(x, z, 0.03)) continue;
      grass.tuft(x, z, 0.22 + gr() * 0.3, gr);
    }
  }

  // ======================================================== 墙外的远景
  skyline(B, r);

  B.flush(root);
  root.add(decals.mesh(), contact.mesh(), grass.mesh(), ...flat);
  const outside = new THREE.Mesh(new THREE.PlaneGeometry(900, 900), new THREE.MeshStandardMaterial({ color: 0xcdb282, roughness: 0.97 }));
  outside.rotation.x = -Math.PI / 2;
  outside.position.y = -0.05;
  root.add(outside);
  scene.add(root);
}

/** 墙外：高高低低的土房子，几个圆顶和塔楼，零星的棕榈树 */
function skyline(B: Batch, r: () => number) {
  const placed: [number, number, number, number][] = [];
  const free = (a: number, b: number, c: number, d: number) =>
    !placed.some(([p, q, s, t]) => a < s + 3 && c > p - 3 && b < t + 3 && d > q - 3);
  const sides: [number, number][] = [[0, -1], [0, 1], [-1, 0], [1, 0]];
  let tries = 0, domes = 0;
  while (placed.length < 34 && tries++ < 600) {
    const [sx, sz] = sides[Math.floor(r() * 4)];
    const w = 8 + r() * 14, d = 7 + r() * 11;
    const dist = 38 + r() * 60;
    const along = (r() * 2 - 1) * 105;
    const cx = sx ? sx * (dist + d / 2) : along, cz = sz ? sz * (dist + d / 2) : along;
    const hw = sx ? d / 2 : w / 2, hd = sx ? w / 2 : d / 2;
    const x0 = cx - hw, x1 = cx + hw, z0 = cz - hd, z1 = cz + hd;
    if (Math.max(Math.abs(x0), Math.abs(x1)) < 37 && Math.max(Math.abs(z0), Math.abs(z1)) < 37) continue;
    if (!free(x0, z0, x1, z1)) continue;
    placed.push([x0, z0, x1, z1]);
    const h = 6 + r() * 9 + (dist > 70 ? 5 : 0);
    const mat: SurfaceName = r() < 0.6 ? 'bldgSand' : 'bldgSandDark';
    B.box(mat, v3(x0, 0, z0), v3(x1, h, z1), false);
    B.box('sandTrim', v3(x0 - 0.15, h, z0 - 0.15), v3(x1 + 0.15, h + 0.7, z1 + 0.15), false);
    // 小窗
    const floors = Math.max(1, Math.floor((h - 1.5) / 3.2));
    for (let k = 0; k < floors; k++) {
      const y = 2 + k * 3.2;
      for (let s = x0 + 1.5; s < x1 - 1; s += 3) {
        B.box('glass', v3(s, y, z0 - 0.05), v3(s + 0.9, y + 1.3, z0), false);
        B.box('glass', v3(s, y, z1), v3(s + 0.9, y + 1.3, z1 + 0.05), false);
      }
      for (let s = z0 + 1.5; s < z1 - 1; s += 3) {
        B.box('glass', v3(x0 - 0.05, y, s), v3(x0, y + 1.3, s + 0.9), false);
        B.box('glass', v3(x1, y, s), v3(x1 + 0.05, y + 1.3, s + 0.9), false);
      }
    }
    // 有的屋顶上有一个圆顶，有的加一层小楼
    const roll = r();
    if (roll < 0.22 && domes < 6) {
      domes++;
      const rad = Math.min(w, d) * 0.32;
      const dome = new THREE.SphereGeometry(rad, 18, 9, 0, Math.PI * 2, 0, Math.PI / 2);
      dome.translate(cx, h + 0.7, cz);
      B.add(r() < 0.5 ? 'domeBlue' : 'sandTrim', dome, false);
      B.add('sandTrim', cyl(rad * 1.04, 0.5, 'y', cx, h + 0.6, cz, 18), false);
    } else if (roll < 0.55) {
      const u = 0.25 + r() * 0.2;
      B.box(mat, v3(x0 + (x1 - x0) * u, h, z0 + (z1 - z0) * u), v3(x1 - (x1 - x0) * 0.15, h + 3, z1 - (z1 - z0) * 0.15), false);
    }
  }
  // 两座塔楼
  for (const [x, z, h] of [[-52, -58, 30], [60, 44, 26]]) {
    B.add('bldgSand', cyl(1.9, h, 'y', x, h / 2, z, 14, 1.5), false);
    B.add('sandTrim', cyl(2.3, 0.5, 'y', x, h * 0.78, z, 14), false);
    B.add('sandTrim', cyl(1.9, 0.4, 'y', x, h, z, 14), false);
    const cone = new THREE.ConeGeometry(1.7, 4, 14);
    cone.translate(x, h + 2.2, z);
    B.add('domeBlue', cone, false);
  }
  // 墙外的棕榈树
  for (let i = 0; i < 16; i++) {
    const a = r() * Math.PI * 2, dist = 37 + r() * 22;
    const x = Math.cos(a) * dist * 1.2, z = Math.sin(a) * dist * 1.2;
    if (Math.max(Math.abs(x), Math.abs(z)) < 35.5 || !free(x - 1, z - 1, x + 1, z + 1)) continue;
    palm(B, x, 0, z, 6 + r() * 4, r);
  }
}
