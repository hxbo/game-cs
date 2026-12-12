// 弹道光迹、弹孔、粒子（尘土 / 火花 / 血）、弹着点的烟尘。
import * as THREE from 'three';
import { MAP, type MatId, type Vec3 } from '../shared/map';
import { makeBulletHoleTexture, makePuffTexture } from './textures';

/** 弹着点的材质大类：决定烟尘颜色、有没有火花、撞击声 */
export type Surface = 'concrete' | 'wood' | 'metal' | 'ground';

const SURFACE: Record<MatId, Surface> = {
  ground: 'ground', wall: 'concrete', wall2: 'concrete', concrete: 'concrete',
  crate: 'wood', crateDark: 'wood', metal: 'metal', contBlue: 'metal', contRed: 'metal', contGreen: 'metal',
  sand: 'ground', sandstone: 'concrete', sandstoneDark: 'concrete', adobe: 'concrete', stone: 'concrete', sack: 'ground', planks: 'wood',
};

/** 命中点 p（法线 n）打在什么材质上：往表面里面挪一点，看落在哪个方块里 */
export function surfaceAt(p: Vec3, n: Vec3): Surface {
  const x = p[0] - n[0] * 0.02, y = p[1] - n[1] * 0.02, z = p[2] - n[2] * 0.02;
  let best: MatId | null = null;
  let vol = Infinity;
  for (const b of MAP.boxes) {
    if (x < b.min[0] || x > b.max[0] || y < b.min[1] || y > b.max[1] || z < b.min[2] || z > b.max[2]) continue;
    // 重叠时取小的那个（地面是一整块大方块，箱子在上面）
    const v = (b.max[0] - b.min[0]) * (b.max[1] - b.min[1]) * (b.max[2] - b.min[2]);
    if (v < vol) {
      vol = v;
      best = b.mat;
    }
  }
  return best ? SURFACE[best] : 'concrete';
}

/**
 * 命中点 p（法线 n）如果落在某个斜坡的小台阶上，返回它在坡面上对应的位置和坡面法线；
 * 打在斜坡侧面、或者不在斜坡上，返回 null。
 */
function rampSurface(p: Vec3, n: Vec3): [Vec3, Vec3] | null {
  for (const r of MAP.ramps) {
    if (p[0] < r.min[0] - 0.01 || p[0] > r.max[0] + 0.01 || p[2] < r.min[2] - 0.01 || p[2] > r.max[2] + 0.01) continue;
    const alongX = r.up[0] === 'x';
    // 打在侧面：侧面本来就是平的，不用动
    if (Math.abs(n[alongX ? 2 : 0]) > 0.5) continue;
    const len = alongX ? r.max[0] - r.min[0] : r.max[2] - r.min[2];
    const rise = r.max[1] - r.min[1];
    const d = alongX ? p[0] - r.min[0] : p[2] - r.min[2];
    const sign = r.up[1] === '+' ? 1 : -1;
    const s = Math.max(0, Math.min(1, (sign > 0 ? d : len - d) / len));
    const y = r.min[1] + rise * s;
    if (Math.abs(p[1] - y) > 0.3) continue;
    const k = Math.hypot(rise, len);
    const normal: Vec3 = alongX ? [(-rise * sign) / k, len / k, 0] : [0, len / k, (-rise * sign) / k];
    return [[p[0], y, p[2]], normal];
  }
  return null;
}

/** 各材质的烟尘颜色和碎屑颜色 */
const DUST: Record<Surface, { puff: [number, number, number]; chip: [number, number, number] }> = {
  concrete: { puff: [0.9, 0.88, 0.84], chip: [0.6, 0.58, 0.55] },
  wood: { puff: [0.62, 0.5, 0.36], chip: [0.42, 0.3, 0.18] },
  metal: { puff: [0.55, 0.55, 0.56], chip: [0.3, 0.3, 0.32] },
  ground: { puff: [0.78, 0.72, 0.62], chip: [0.42, 0.38, 0.32] },
};

/** 一团会变大、变淡的烟（弹着点的灰尘、血雾） */
interface Puff {
  sprite: THREE.Sprite;
  vel: THREE.Vector3;
  t: number;
  life: number;
  s0: number;
  s1: number;
  alpha: number;
}

interface Tracer {
  mesh: THREE.Mesh;
  from: THREE.Vector3;
  dir: THREE.Vector3;
  len: number;
  t: number;
  active: boolean;
}

const MAX_PARTICLES = 800;
const MAX_DECALS = 150;
const MAX_PUFFS = 60;
const TRACER_SPEED = 380;
const TRACER_LEN = 4.5;

interface Blast {
  core: THREE.Mesh;
  smoke: THREE.Mesh;
  light: THREE.PointLight;
  t: number;
  y0: number;
  /** 规模：1 为炸弹，手雷小得多 */
  scale: number;
  /** 整个效果持续多久（秒），过了就可以复用 */
  life: number;
  /** 闪光弹的白光 */
  white: boolean;
}

export class Effects {
  private tracers: Tracer[] = [];
  private blasts: Blast[] = [];
  private puffs: Puff[] = [];
  private puffIdx = 0;
  private decals: THREE.Mesh[] = [];
  private decalIdx = 0;

  private pPos = new Float32Array(MAX_PARTICLES * 3);
  private pCol = new Float32Array(MAX_PARTICLES * 3);
  private pVel = new Float32Array(MAX_PARTICLES * 3);
  private pLife = new Float32Array(MAX_PARTICLES);
  private pGrav = new Float32Array(MAX_PARTICLES);
  private pIdx = 0;
  private points: THREE.Points;

  private tmp = new THREE.Vector3();

  constructor(private scene: THREE.Scene) {
    const tracerGeo = new THREE.BoxGeometry(1, 1, 1);
    tracerGeo.translate(0, 0, 0.5);
    for (let i = 0; i < 40; i++) {
      const mesh = new THREE.Mesh(tracerGeo, new THREE.MeshBasicMaterial({
        color: 0xffe2a0, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false, fog: false,
      }));
      mesh.visible = false;
      scene.add(mesh);
      this.tracers.push({ mesh, from: new THREE.Vector3(), dir: new THREE.Vector3(), len: 0, t: 0, active: false });
    }

    const holeGeo = new THREE.PlaneGeometry(0.13, 0.13);
    const holeMat = new THREE.MeshBasicMaterial({
      map: makeBulletHoleTexture(), transparent: true, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
    });
    for (let i = 0; i < MAX_DECALS; i++) {
      const m = new THREE.Mesh(holeGeo, holeMat);
      m.visible = false;
      scene.add(m);
      this.decals.push(m);
    }

    const puffTex = makePuffTexture();
    for (let i = 0; i < MAX_PUFFS; i++) {
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: puffTex, transparent: true, depthWrite: false, opacity: 0 }));
      sprite.visible = false;
      scene.add(sprite);
      this.puffs.push({ sprite, vel: new THREE.Vector3(), t: 0, life: 0, s0: 0, s1: 0, alpha: 0 });
    }

    for (let i = 0; i < MAX_PARTICLES; i++) this.pPos[i * 3 + 1] = -9999;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pPos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(this.pCol, 3));
    this.points = new THREE.Points(g, new THREE.PointsMaterial({
      size: 0.06, vertexColors: true, sizeAttenuation: true, depthWrite: false,
    }));
    this.points.frustumCulled = false;
    scene.add(this.points);
  }

  tracer(from: THREE.Vector3, to: THREE.Vector3) {
    const tr = this.tracers.find((t) => !t.active);
    if (!tr) return;
    tr.from.copy(from);
    tr.dir.subVectors(to, from);
    tr.len = tr.dir.length();
    if (tr.len < 1) return;
    tr.dir.divideScalar(tr.len);
    tr.t = 0;
    tr.active = true;
    tr.mesh.visible = true;
  }

  private spawnParticle(p: Vec3, vx: number, vy: number, vz: number, r: number, g: number, b: number, life: number, grav: number) {
    const i = this.pIdx;
    this.pIdx = (this.pIdx + 1) % MAX_PARTICLES;
    this.pPos[i * 3] = p[0]; this.pPos[i * 3 + 1] = p[1]; this.pPos[i * 3 + 2] = p[2];
    this.pVel[i * 3] = vx; this.pVel[i * 3 + 1] = vy; this.pVel[i * 3 + 2] = vz;
    this.pCol[i * 3] = r; this.pCol[i * 3 + 1] = g; this.pCol[i * 3 + 2] = b;
    this.pLife[i] = life;
    this.pGrav[i] = grav;
  }

  /** 放一团烟：从 s0 米长到 s1 米，life 秒内淡出 */
  private puff(p: Vec3, vx: number, vy: number, vz: number, rgb: [number, number, number], s0: number, s1: number, life: number, alpha: number) {
    const f = this.puffs[this.puffIdx];
    this.puffIdx = (this.puffIdx + 1) % MAX_PUFFS;
    f.sprite.position.set(p[0], p[1], p[2]);
    f.sprite.material.color.setRGB(rgb[0], rgb[1], rgb[2]);
    f.sprite.material.rotation = Math.random() * Math.PI * 2;
    f.vel.set(vx, vy, vz);
    f.t = 0;
    f.life = life;
    f.s0 = s0;
    f.s1 = s1;
    f.alpha = alpha;
    f.sprite.scale.setScalar(s0);
    f.sprite.material.opacity = alpha;
    f.sprite.visible = true;
  }

  /** 子弹打在墙上：弹孔 + 一团烟尘 + 碎屑；金属上会迸出火花 */
  impact(p: Vec3, n: Vec3, surface: Surface = 'concrete') {
    // 打在斜坡上：碰撞用的是看不见的小台阶，把弹着点挪到画出来的坡面上
    const onRamp = rampSurface(p, n);
    if (onRamp) [p, n] = onRamp;
    const m = this.decals[this.decalIdx];
    this.decalIdx = (this.decalIdx + 1) % MAX_DECALS;
    m.position.set(p[0] + n[0] * 0.002, p[1] + n[1] * 0.002, p[2] + n[2] * 0.002);
    this.tmp.set(p[0] + n[0], p[1] + n[1], p[2] + n[2]);
    m.lookAt(this.tmp);
    m.rotateZ(Math.random() * Math.PI * 2);
    const s = (surface === 'metal' ? 0.6 : 0.8) + Math.random() * 0.4;
    m.scale.set(s, s, 1);
    m.visible = true;

    const d = DUST[surface];
    // 烟尘：一团大的慢慢散开，一团小的冲出来得快
    const q: Vec3 = [p[0] + n[0] * 0.04, p[1] + n[1] * 0.04, p[2] + n[2] * 0.04];
    const big = surface === 'metal' ? 0.6 : 1;
    this.puff(q, n[0] * 0.5, n[1] * 0.5 + 0.25, n[2] * 0.5, d.puff, 0.1 * big, (0.6 + Math.random() * 0.3) * big, 0.8 + Math.random() * 0.4, 0.8);
    this.puff(q, n[0] * 1.8, n[1] * 1.8 + 0.3, n[2] * 1.8, d.puff, 0.06 * big, 0.35 * big, 0.4 + Math.random() * 0.15, 0.9);

    // 碎屑：沿法线方向崩出来，落下
    const chips = surface === 'wood' ? 10 : 8;
    for (let i = 0; i < chips; i++) {
      const sp = 1.2 + Math.random() * 3;
      const v = 0.85 + Math.random() * 0.3;
      this.spawnParticle(p,
        (n[0] + (Math.random() - 0.5) * 1.3) * sp, (n[1] + Math.random() * 0.9) * sp, (n[2] + (Math.random() - 0.5) * 1.3) * sp,
        d.chip[0] * v, d.chip[1] * v, d.chip[2] * v, 0.35 + Math.random() * 0.35, 7);
    }
    // 火花：金属上一大把，水泥上偶尔几颗
    const sparks = surface === 'metal' ? 12 : surface === 'concrete' ? 3 : 0;
    for (let i = 0; i < sparks; i++) {
      const sp = 4 + Math.random() * 7;
      this.spawnParticle(p,
        (n[0] + (Math.random() - 0.5) * 1.6) * sp, (n[1] + Math.random() * 1.2) * sp, (n[2] + (Math.random() - 0.5) * 1.6) * sp,
        1, 0.72 + Math.random() * 0.2, 0.3, 0.1 + Math.random() * 0.18, 12);
    }
  }

  /** 东西碎了（陶罐）：一把碎片往四周崩开，带一小团灰 */
  shards(p: Vec3, rgb: [number, number, number], n = 14) {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2, sp = 1.5 + Math.random() * 3.5;
      const v = 0.8 + Math.random() * 0.4;
      this.spawnParticle(p, Math.cos(a) * sp, 1 + Math.random() * 3.5, Math.sin(a) * sp, rgb[0] * v, rgb[1] * v, rgb[2] * v, 0.4 + Math.random() * 0.5, 11);
    }
    this.puff(p, 0, 0.4, 0, [rgb[0] * 1.1, rgb[1] * 1.2, rgb[2] * 1.3], 0.15, 0.7, 0.6, 0.6);
  }

  /** 打中人：一团血雾 + 血滴 */
  blood(p: Vec3, amount = 12) {
    this.puff(p, 0, 0.15, 0, [0.5, 0.04, 0.03], 0.1, 0.45 + amount * 0.012, 0.35 + Math.random() * 0.15, 0.8);
    this.puff(p, (Math.random() - 0.5) * 0.8, 0.3, (Math.random() - 0.5) * 0.8, [0.38, 0.02, 0.02], 0.06, 0.3, 0.5, 0.6);
    for (let i = 0; i < amount; i++) {
      const sp = 0.8 + Math.random() * 2.2;
      this.spawnParticle(p,
        (Math.random() - 0.5) * 2 * sp, (Math.random() * 0.9) * sp, (Math.random() - 0.5) * 2 * sp,
        0.55 + Math.random() * 0.2, 0.02, 0.02, 0.4 + Math.random() * 0.4, 9);
    }
  }

  /**
   * 爆炸：火球 + 烟团 + 火星 + 闪光。
   * @param scale 1 为炸弹（C4）的规模，高爆手雷用 0.3 左右
   */
  explosion(p: Vec3, scale = 1) {
    let b = this.blasts.find((x) => x.t > x.life);
    if (!b) {
      if (this.blasts.length >= 4) return;
      const core = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), new THREE.MeshBasicMaterial({
        color: 0xffb04a, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false,
      }));
      const smoke = new THREE.Mesh(new THREE.SphereGeometry(1, 20, 14), new THREE.MeshLambertMaterial({
        color: 0x3d3833, transparent: true, depthWrite: false,
      }));
      const light = new THREE.PointLight(0xffa040, 0, 70, 1.4);
      this.scene.add(core, smoke, light);
      b = { core, smoke, light, t: 99, y0: 0, scale: 1, life: 6, white: false };
      this.blasts.push(b);
    }
    const k = scale;
    b.t = 0;
    b.scale = k;
    b.life = 2 + 4 * k;
    b.white = false;
    b.y0 = p[1];
    b.core.position.set(p[0], p[1] + 0.5 * k, p[2]);
    b.smoke.position.set(p[0], p[1] + 0.8 * k, p[2]);
    b.light.position.set(p[0], p[1] + 2 * k, p[2]);
    b.light.distance = 20 + 50 * k;
    const sparks = Math.round(60 + 160 * k), dust = Math.round(30 + 60 * k);
    for (let i = 0; i < sparks; i++) {
      const u = Math.random() * 2 - 1, a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(1 - u * u);
      const sp = (6 + Math.random() * 22) * (0.45 + 0.55 * k);
      const hot = Math.random();
      this.spawnParticle([p[0], p[1] + 0.4 * k, p[2]], Math.cos(a) * r * sp, Math.abs(u) * sp * 0.9 + 2, Math.sin(a) * r * sp,
        1, 0.55 + hot * 0.4, 0.15 + hot * 0.2, 0.3 + Math.random() * (0.4 + 0.8 * k), 9);
    }
    for (let i = 0; i < dust; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = (3 + Math.random() * 9) * (0.5 + 0.5 * k);
      const v = 0.18 + Math.random() * 0.12;
      this.spawnParticle([p[0], p[1] + 0.3 * k, p[2]], Math.cos(a) * sp, 3 + Math.random() * 8 * k, Math.sin(a) * sp,
        v, v * 0.95, v * 0.9, 0.6 + Math.random() * 1.5 * k + 0.4, 14);
    }
  }

  /** 闪光弹爆开：一瞬间的白光和几颗火星 */
  flashPop(p: Vec3) {
    this.explosion(p, 0.12);
    const b = this.blasts.find((x) => x.t === 0);
    if (b) {
      b.white = true;
      b.life = 0.35;
    }
    for (let i = 0; i < 30; i++) {
      const u = Math.random() * 2 - 1, a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(1 - u * u), sp = 4 + Math.random() * 10;
      this.spawnParticle(p, Math.cos(a) * r * sp, u * sp, Math.sin(a) * r * sp, 1, 1, 0.9, 0.15 + Math.random() * 0.25, 6);
    }
  }

  private updateBlasts(dt: number) {
    for (const b of this.blasts) {
      if (b.t > b.life) {
        b.core.visible = b.smoke.visible = false;
        b.light.intensity = 0;
        continue;
      }
      b.t += dt;
      const t = b.t, k = b.scale;
      const coreMat = b.core.material as THREE.MeshBasicMaterial;
      const smokeMat = b.smoke.material as THREE.MeshLambertMaterial;
      if (b.white) {
        // 闪光弹：只有一团很快消失的白光
        b.smoke.visible = false;
        b.core.visible = t < 0.25;
        b.core.scale.setScalar(0.4 + t * 9);
        coreMat.opacity = Math.max(0, 1 - t / 0.25);
        coreMat.color.setRGB(1, 1, 1);
        b.light.color.setHex(0xffffff);
        b.light.intensity = 2500 * Math.max(0, 1 - t / 0.3);
        continue;
      }
      const coreLife = 0.5 + 0.4 * k;
      b.core.visible = t < coreLife;
      if (b.core.visible) {
        const e = 1 - Math.pow(1 - Math.min(1, t / (coreLife * 0.5)), 3);
        b.core.scale.setScalar((0.5 + e * 8.5) * k);
        coreMat.opacity = 1 - t / coreLife;
        coreMat.color.setHSL(0.08 - (t / coreLife) * 0.045, 1, 0.6 - (t / coreLife) * 0.22);
      }
      const smokeLife = b.life - 1;
      b.smoke.visible = t > 0.08 && t < smokeLife;
      if (b.smoke.visible) {
        const e = 1 - Math.pow(1 - Math.min(1, t / (smokeLife * 0.5)), 2);
        b.smoke.scale.set((2 + e * 5.5) * k, (1.5 + e * 4) * k, (2 + e * 5.5) * k);
        b.smoke.position.y = b.y0 + (0.8 + t * 2) * k;
        smokeMat.opacity = 0.6 * (1 - t / smokeLife) ** 1.5;
      }
      b.light.color.setHex(0xffa040);
      b.light.intensity = 900 * k * Math.max(0, 1 - t / 0.8);
    }
  }

  update(dt: number) {
    this.updateBlasts(dt);
    for (const tr of this.tracers) {
      if (!tr.active) continue;
      tr.t += TRACER_SPEED * dt;
      const head = Math.min(tr.t, tr.len);
      const tail = Math.max(0, tr.t - TRACER_LEN);
      if (tail >= tr.len) {
        tr.active = false;
        tr.mesh.visible = false;
        continue;
      }
      tr.mesh.position.copy(tr.from).addScaledVector(tr.dir, tail);
      this.tmp.copy(tr.mesh.position).add(tr.dir);
      tr.mesh.lookAt(this.tmp);
      tr.mesh.scale.set(0.009, 0.009, Math.max(0.01, head - tail));
    }

    for (const f of this.puffs) {
      if (!f.sprite.visible) continue;
      f.t += dt;
      if (f.t >= f.life) {
        f.sprite.visible = false;
        continue;
      }
      const u = f.t / f.life;
      // 先快后慢地胀大，速度被空气拖慢
      f.sprite.scale.setScalar(f.s0 + (f.s1 - f.s0) * (1 - (1 - u) * (1 - u)));
      f.sprite.material.opacity = f.alpha * Math.pow(1 - u, 1.4);
      f.vel.multiplyScalar(Math.exp(-dt * 3));
      f.sprite.position.addScaledVector(f.vel, dt);
    }

    for (let i = 0; i < MAX_PARTICLES; i++) {
      if (this.pLife[i] <= 0) continue;
      this.pLife[i] -= dt;
      const o = i * 3;
      if (this.pLife[i] <= 0) {
        this.pPos[o + 1] = -9999;
        continue;
      }
      this.pVel[o + 1] -= this.pGrav[i] * dt;
      this.pPos[o] += this.pVel[o] * dt;
      this.pPos[o + 1] += this.pVel[o + 1] * dt;
      this.pPos[o + 2] += this.pVel[o + 2] * dt;
    }
    const g = this.points.geometry;
    g.attributes.position.needsUpdate = true;
    g.attributes.color.needsUpdate = true;
  }
}
