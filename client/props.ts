// 地图上的机关：油桶、铜钟、陶罐的模型和它们的动静。
// 油桶和铜钟的状态以服务器为准（什么时候炸、什么时候响）；陶罐纯装饰，每个客户端按收到的弹道自己判断碎没碎。
import * as THREE from 'three';
import { BELL, DRUM, POT } from '../shared/constants';
import { MAP, type Vec3 } from '../shared/map';
import { raycastWorld } from '../shared/physics';
import type { Sound } from './audio';
import type { Effects } from './effects';

interface DrumView {
  obj: THREE.Group;
  /** 完好时才显示的零件：桶盖、警示色带 */
  fresh: THREE.Object3D[];
  body: THREE.Mesh;
  dead: boolean;
}

interface BellView {
  pos: Vec3;
  /** 挂点：钟绕着它摆 */
  pivot: THREE.Group;
  /** 摆动的轴：沿墙的方向 */
  axis: THREE.Vector3;
  /** 上一次被敲响到现在多久（秒）；很大表示已经停了 */
  t: number;
}

interface PotView {
  obj: THREE.Mesh;
  pos: Vec3;
  /** 命中判定用的球：罐子中心和半径 */
  c: THREE.Vector3;
  r: number;
  rgb: [number, number, number];
  broken: boolean;
}

const std = (color: number, rough: number, metal: number) => new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: metal });

/** 把一条轮廓线（[半径, 高度]，从下到上）绕 y 轴转一圈 */
const lathe = (pts: [number, number][], seg = 14) => new THREE.LatheGeometry(pts.map(([r, y]) => new THREE.Vector2(r, y)), seg);

export class PropsView {
  private drums: DrumView[] = [];
  private bells: BellView[] = [];
  private pots: PotView[] = [];
  private mats = {
    drum: std(0xa5391f, 0.5, 0.55),
    drumDark: std(0x6f2414, 0.6, 0.5),
    band: std(0xe2b53a, 0.6, 0.1),
    charred: std(0x1b1917, 0.92, 0.2),
    bronze: std(0xb8923a, 0.34, 0.85),
    wood: std(0x4a3320, 0.85, 0),
    rope: std(0x8a744e, 0.95, 0),
  };
  private tmp = new THREE.Vector3();
  private tmp2 = new THREE.Vector3();

  constructor(private scene: THREE.Scene, private fx: Effects, private sound: Sound) {
    MAP.drums.forEach((p) => this.drums.push(this.buildDrum(p)));
    MAP.bells.forEach((p) => this.bells.push(this.buildBell(p)));
    MAP.pots.forEach((p, i) => this.pots.push(this.buildPot(p, i)));
  }

  // ---------------------------------------------------------------- 油桶

  private buildDrum(p: Vec3): DrumView {
    const g = new THREE.Group();
    const { r, h } = DRUM;
    const body = new THREE.Mesh(new THREE.CylinderGeometry(r, r, h, 18), this.mats.drum);
    body.position.y = h / 2;
    g.add(body);
    // 两道加强筋、上下桶沿
    for (const y of [h * 0.33, h * 0.67]) {
      const rib = new THREE.Mesh(new THREE.CylinderGeometry(r + 0.014, r + 0.014, 0.035, 18), this.mats.drumDark);
      rib.position.y = y;
      g.add(rib);
    }
    for (const y of [0.02, h - 0.02]) {
      const rim = new THREE.Mesh(new THREE.CylinderGeometry(r + 0.01, r + 0.01, 0.04, 18), this.mats.drumDark);
      rim.position.y = y;
      g.add(rim);
    }
    // 完好的桶：中间一圈黄色警示带，桶盖上有个小盖子
    const band = new THREE.Mesh(new THREE.CylinderGeometry(r + 0.004, r + 0.004, 0.13, 18, 1, true), this.mats.band);
    band.position.y = h * 0.5;
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.03, 10), this.mats.band);
    cap.position.set(r * 0.5, h + 0.012, 0);
    g.add(band, cap);
    g.traverse((o) => {
      o.castShadow = true;
      o.receiveShadow = true;
    });
    g.position.set(p[0], p[1], p[2]);
    g.rotation.y = (p[0] * 1.3 + p[2] * 2.1) % (Math.PI * 2);
    this.scene.add(g);
    return { obj: g, fresh: [band, cap], body, dead: false };
  }

  private setDrum(d: DrumView, dead: boolean) {
    if (d.dead === dead) return;
    d.dead = dead;
    // 炸过的桶：烧黑、瘪下去一截、有点歪
    d.body.material = dead ? this.mats.charred : this.mats.drum;
    for (const o of d.fresh) o.visible = !dead;
    d.obj.scale.y = dead ? 0.84 : 1;
    d.obj.rotation.z = dead ? 0.07 : 0;
  }

  /** 服务器的回合状态：哪些油桶已经炸了（新回合时列表是空的，全部复原） */
  syncDrums(dead: number[]) {
    const set = new Set(dead);
    this.drums.forEach((d, i) => this.setDrum(d, set.has(i)));
  }

  /** 油桶炸了。爆炸的火光和声音由调用的地方放，这里只管桶本身和附近的陶罐 */
  explodeDrum(i: number) {
    const d = this.drums[i];
    if (!d) return;
    this.setDrum(d, true);
    const p = MAP.drums[i];
    this.blast([p[0], p[1] + 0.4, p[2]], 3.5);
  }

  // ---------------------------------------------------------------- 铜钟

  private buildBell(p: Vec3): BellView {
    // 钟挂在墙上伸出来的一根木梁下面：先找最近的墙在哪边（从钟自己的碰撞块上方看过去）
    const dirs: [number, number][] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    let wall: [number, number] = [0, -1];
    let wallD = 1.2;
    const top = p[1] + BELL.half + 0.08;
    for (const d of dirs) {
      const hit = raycastWorld(MAP.boxes, [p[0], top, p[2]], [d[0], 0, d[1]], 1.2);
      if (hit && hit.t < wallD) {
        wallD = hit.t;
        wall = d;
      }
    }
    const g = new THREE.Group();
    const beamLen = wallD + 0.3;
    const beam = new THREE.Mesh(new THREE.BoxGeometry(wall[0] ? beamLen : 0.09, 0.09, wall[1] ? beamLen : 0.09), this.mats.wood);
    beam.position.set(p[0] + wall[0] * (wallD - beamLen / 2), top + 0.045, p[2] + wall[1] * (wallD - beamLen / 2));
    g.add(beam);
    const pivot = new THREE.Group();
    pivot.position.set(p[0], top, p[2]);
    const rope = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.1, 6), this.mats.rope);
    rope.position.y = -0.05;
    // 钟身：肩窄、口宽；轮廓从钟口往上到钟顶
    const s = BELL.half;
    const bell = new THREE.Mesh(lathe([
      [s * 0.98, -s * 1.9], [s * 0.9, -s * 1.75], [s * 0.72, -s * 1.35], [s * 0.6, -s * 0.9],
      [s * 0.52, -s * 0.5], [s * 0.36, -s * 0.3], [s * 0.12, -s * 0.22], [0, -s * 0.2],
    ], 20), this.mats.bronze);
    (bell.material as THREE.MeshStandardMaterial).side = THREE.DoubleSide;
    const clapper = new THREE.Mesh(new THREE.SphereGeometry(s * 0.2, 10, 8), this.mats.drumDark);
    clapper.position.y = -s * 1.7;
    pivot.add(rope, bell, clapper);
    g.add(pivot);
    g.traverse((o) => (o.castShadow = true));
    this.scene.add(g);
    // 钟顺着墙的方向左右摆
    return { pos: p, pivot, axis: new THREE.Vector3(wall[0], 0, wall[1]), t: 99 };
  }

  /** 服务器通知：第 i 口钟被敲响了 */
  ring(i: number) {
    const b = this.bells[i];
    if (!b) return;
    b.t = 0;
    this.sound.bell(b.pos);
  }

  // ---------------------------------------------------------------- 陶罐

  private buildPot(p: Vec3, i: number): PotView {
    // 每个罐子大小、深浅略有不同（按位置算，所有人看到的一样）
    const k = 0.82 + (((i * 37) % 11) / 10) * 0.36;
    const v = 0.85 + (((i * 53) % 7) / 6) * 0.3;
    const rgb: [number, number, number] = [0.72 * v, 0.42 * v, 0.24 * v];
    const { r, h } = POT;
    const m = new THREE.Mesh(lathe([
      [0, 0], [r * 0.45, 0], [r * 0.8, h * 0.18], [r, h * 0.42], [r * 0.86, h * 0.68],
      [r * 0.5, h * 0.84], [r * 0.48, h * 0.92], [r * 0.64, h], [r * 0.5, h],
    ]), new THREE.MeshStandardMaterial({ color: new THREE.Color(rgb[0], rgb[1], rgb[2]), roughness: 0.86, metalness: 0, side: THREE.DoubleSide }));
    m.scale.setScalar(k);
    m.position.set(p[0], p[1], p[2]);
    m.castShadow = true;
    m.receiveShadow = true;
    this.scene.add(m);
    return { obj: m, pos: p, c: new THREE.Vector3(p[0], p[1] + h * k * 0.5, p[2]), r: Math.max(r, h * 0.5) * k * 0.95, rgb, broken: false };
  }

  private breakPot(p: PotView) {
    if (p.broken) return;
    p.broken = true;
    // 碎了：只剩一圈罐底
    p.obj.scale.y *= 0.14;
    this.fx.shards([p.c.x, p.c.y, p.c.z], p.rgb, 16);
    this.sound.potBreak([p.c.x, p.c.y, p.c.z]);
  }

  /** 新回合：碎掉的罐子全部复原 */
  resetPots() {
    for (const p of this.pots) {
      if (!p.broken) continue;
      p.broken = false;
      p.obj.scale.y = p.obj.scale.x;
    }
  }

  /** 一颗子弹从 o 飞到 end：路上擦到的陶罐都碎 */
  shot(o: Vec3, end: Vec3) {
    const a = this.tmp.set(o[0], o[1], o[2]);
    const ab = this.tmp2.set(end[0] - o[0], end[1] - o[1], end[2] - o[2]);
    const len2 = ab.lengthSq();
    if (len2 < 1e-6) return;
    for (const p of this.pots) {
      if (p.broken) continue;
      const t = Math.max(0, Math.min(1, ((p.c.x - a.x) * ab.x + (p.c.y - a.y) * ab.y + (p.c.z - a.z) * ab.z) / len2));
      const dx = a.x + ab.x * t - p.c.x, dy = a.y + ab.y * t - p.c.y, dz = a.z + ab.z * t - p.c.z;
      if (dx * dx + dy * dy + dz * dz <= p.r * p.r) this.breakPot(p);
    }
  }

  /** 一次爆炸：半径 r 以内的陶罐都碎 */
  blast(at: Vec3, r: number) {
    for (const p of this.pots) {
      if (!p.broken && (p.c.x - at[0]) ** 2 + (p.c.y - at[1]) ** 2 + (p.c.z - at[2]) ** 2 <= r * r) this.breakPot(p);
    }
  }

  // ---------------------------------------------------------------- 每帧

  update(dt: number) {
    for (const b of this.bells) {
      if (b.t > 6) continue;
      b.t += dt;
      // 被打中后来回摆几下，慢慢停下来
      const a = b.t > 6 ? 0 : 0.5 * Math.exp(-b.t * 0.9) * Math.sin(b.t * 7.5);
      b.pivot.quaternion.setFromAxisAngle(b.axis, a);
    }
  }
}
