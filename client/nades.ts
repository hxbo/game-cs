// 投掷物的画面：飞行中的手雷 / 闪光弹 / 烟雾弹 / 燃烧弹（本地用和服务器同一份物理各自模拟轨迹）、
// 爆炸效果、烟雾团、燃烧弹的火。引爆的时间和位置以服务器发来的消息为准。
import * as THREE from 'three';
import { TICK_DT } from '../shared/constants';
import { NADE, createNade, fireReaches, nadeDone, segmentInSphere, stepNade, type Nade } from '../shared/grenade';
import { MAP, rampSurfaceY, type Vec3 } from '../shared/map';
import { raycastWorld } from '../shared/physics';
import { FLASH, HE, INCENDIARY, SMOKE, WEAPONS } from '../shared/weapons';
import type { Sound } from './audio';
import type { Effects } from './effects';
import { buildWorldGun } from './guns';

interface Flying {
  /** 服务器编号；自己刚扔出去、服务器还没确认的为 0 */
  id: number;
  nade: Nade;
  obj: THREE.Object3D;
  prev: THREE.Vector3;
  spin: THREE.Vector3;
  /** 本地算出来已经该炸了，等服务器的引爆消息（等太久就自己消失） */
  doneFor: number;
}

interface Puff {
  sprite: THREE.Sprite;
  /** 相对烟雾中心的位置（完全散开时） */
  off: THREE.Vector3;
  size: number;
  phase: number;
}

interface Cloud {
  id: number;
  pos: THREE.Vector3;
  /** performance.now() 时间：起烟、消散 */
  born: number;
  until: number;
  puffs: Puff[];
  mats: THREE.SpriteMaterial[];
}

const SMOKE_R = WEAPONS[SMOKE].range;
const PUFFS = 30;
const FIRE_R = WEAPONS[INCENDIARY].range;
/** 一团火里的火苗数 */
const FLAMES = 70;

interface Flame {
  sprite: THREE.Sprite;
  /** 火苗的大小 */
  w: number;
  h: number;
  phase: number;
  /** 离火焰中心多远（0..1）：火从中心往外蔓延，外圈晚一点烧起来 */
  rim: number;
}

interface Blaze {
  id: number;
  pos: THREE.Vector3;
  born: number;
  until: number;
  flames: Flame[];
  mats: THREE.SpriteMaterial[];
  light: THREE.PointLight;
  crackleAt: number;
}

/** 一簇火苗的贴图：底下亮黄发白，往上变橙、变红，顶上收成尖 */
function makeFlameTexture(): THREE.Texture {
  const w = 64, h = 128;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  const img = g.createImageData(w, h);
  for (let y = 0; y < h; y++) {
    // t：从火苗根部（0）到尖（1）
    const t = 1 - y / (h - 1);
    // 火苗的半宽：根部鼓、往上收尖，带一点左右摆
    const half = (0.46 * Math.pow(1 - t, 0.75) + 0.02) * (0.85 + 0.15 * Math.sin(t * 9));
    const sway = Math.sin(t * 5.2) * 0.07 * t;
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w - 0.5 - sway;
      const e = Math.max(0, 1 - Math.abs(u) / half);
      // 中间最亮；越靠边、越往上越红越淡
      const core = Math.pow(e, 1.4) * (1 - t * 0.55);
      const a = Math.min(1, Math.pow(e, 0.8) * Math.min(1, t * 9 + 0.25) * (1 - Math.pow(t, 3)));
      const i = (y * w + x) * 4;
      img.data[i] = 255;
      img.data[i + 1] = Math.round(70 + 185 * core);
      img.data[i + 2] = Math.round(10 + 190 * Math.pow(core, 3));
      img.data[i + 3] = Math.round(255 * a);
    }
  }
  g.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 柔和的烟团贴图：中间浓、边缘淡，带一点不均匀 */
function makeSmokeTexture(): THREE.Texture {
  const s = 128;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d')!;
  const blob = (x: number, y: number, r: number, a: number) => {
    const grad = g.createRadialGradient(x, y, 0, x, y, r);
    grad.addColorStop(0, `rgba(255,255,255,${a})`);
    grad.addColorStop(0.6, `rgba(255,255,255,${a * 0.55})`);
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, s, s);
  };
  blob(s / 2, s / 2, s / 2, 0.85);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 14; i++) {
    const a = rnd() * Math.PI * 2, d = rnd() * s * 0.22;
    blob(s / 2 + Math.cos(a) * d, s / 2 + Math.sin(a) * d, s * (0.14 + rnd() * 0.14), 0.3);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export class NadesView {
  private flying: Flying[] = [];
  private clouds: Cloud[] = [];
  private blazes: Blaze[] = [];
  private acc = 0;
  private smokeTex = makeSmokeTexture();
  private flameTex = makeFlameTexture();
  private tmp = new THREE.Vector3();

  constructor(private scene: THREE.Scene, private fx: Effects, private sound: Sound) {}

  // ---------------------------------------------------------------- 飞行

  private add(id: number, type: number, o: Vec3, v: Vec3): Flying {
    const obj = buildWorldGun(type).group;
    obj.position.set(o[0], o[1], o[2]);
    this.scene.add(obj);
    const f: Flying = {
      id, nade: createNade(type, o, v), obj, prev: new THREE.Vector3(o[0], o[1], o[2]),
      spin: new THREE.Vector3(8 + Math.random() * 6, Math.random() * 4 - 2, 5 + Math.random() * 6), doneFor: 0,
    };
    this.flying.push(f);
    return f;
  }

  /** 自己扔出去的：不等服务器，立刻开始飞 */
  throwLocal(type: number, o: Vec3, v: Vec3) {
    this.add(0, type, o, v);
  }

  /** 服务器通知有投掷物出手。自己扔的那颗已经在飞了，只需要认领编号 */
  onSpawn(id: number, type: number, o: Vec3, v: Vec3, mine: boolean) {
    if (mine) {
      const own = this.flying.find((f) => f.id === 0 && f.nade.type === type);
      if (own) {
        own.id = id;
        return;
      }
    }
    this.add(id, type, o, v);
  }

  private remove(f: Flying) {
    f.obj.removeFromParent();
    const i = this.flying.indexOf(f);
    if (i >= 0) this.flying.splice(i, 1);
  }

  /**
   * 服务器通知引爆。
   * @param ok 燃烧弹有没有烧起来（落在烟雾里、或者在半空爆开离地太高，就烧不起来）
   */
  onDetonate(id: number, type: number, p: Vec3, nowMs: number, ok = true) {
    const f = this.flying.find((x) => x.id === id);
    if (f) this.remove(f);
    if (type === INCENDIARY) {
      if (ok) {
        this.sound.fireStart(p);
        this.addBlaze(id, p, nowMs, nowMs + (NADE.fireTicks / 60) * 1000);
      } else {
        this.sound.fireOut(p);
      }
    } else if (type === HE) {
      this.fx.explosion(p, 0.32);
      this.sound.heExplosion(p);
    } else if (type === FLASH) {
      this.fx.flashPop(p);
    } else if (type === SMOKE) {
      this.sound.smokePop(p);
      this.addCloud(id, p, nowMs, nowMs + (NADE.smokeTicks / 60) * 1000);
    }
  }

  // ---------------------------------------------------------------- 烟雾

  private addCloud(id: number, p: Vec3, born: number, until: number) {
    if (this.clouds.some((c) => c.id === id)) return;
    const mats: THREE.SpriteMaterial[] = [];
    for (let i = 0; i < 5; i++) {
      const shade = 0.66 + i * 0.03;
      mats.push(new THREE.SpriteMaterial({
        map: this.smokeTex, color: new THREE.Color(shade, shade, shade + 0.01), transparent: true, opacity: 0,
        depthWrite: false, rotation: i * 1.3,
      }));
    }
    const puffs: Puff[] = [];
    for (let i = 0; i < PUFFS; i++) {
      // 扁球形：水平铺开，贴着地面往上鼓
      const a = Math.random() * Math.PI * 2;
      const rr = Math.sqrt(Math.random()) * SMOKE_R * 0.78;
      const up = Math.random();
      const h = 0.5 + up * 2.9 * (1 - (rr / SMOKE_R) * 0.6);
      const sprite = new THREE.Sprite(mats[i % mats.length]);
      const size = 3.0 + Math.random() * 1.8;
      sprite.scale.set(size, size, 1);
      sprite.renderOrder = 5;
      this.scene.add(sprite);
      puffs.push({ sprite, off: new THREE.Vector3(Math.cos(a) * rr, h, Math.sin(a) * rr), size, phase: Math.random() * 6.28 });
    }
    this.clouds.push({ id, pos: new THREE.Vector3(p[0], p[1], p[2]), born, until, puffs, mats });
  }

  private removeCloud(c: Cloud) {
    for (const p of c.puffs) p.sprite.removeFromParent();
    for (const m of c.mats) m.dispose();
    const i = this.clouds.indexOf(c);
    if (i >= 0) this.clouds.splice(i, 1);
  }

  /**
   * 用服务器的烟雾列表对一遍（新回合清场、中途加入）。
   * @param list [id, x, y, z, 消散的服务器 tick]
   * @param toMs 把服务器 tick 换算成本地 performance.now() 时间
   */
  syncSmokes(list: number[][], toMs: (tick: number) => number) {
    const ids = new Set(list.map((s) => s[0]));
    for (const c of [...this.clouds]) if (!ids.has(c.id)) this.removeCloud(c);
    for (const [id, x, y, z, until] of list) {
      const end = toMs(until);
      this.addCloud(id, [x, y, z], end - (NADE.smokeTicks / 60) * 1000, end);
    }
  }

  // ---------------------------------------------------------------- 火

  /** 油桶炸出来的火：位置是桶底，lift 是算视线的高度（要高过桶顶） */
  ignite(id: number, p: Vec3, nowMs: number, untilMs: number, lift: number) {
    this.addBlaze(id, p, nowMs, untilMs, lift);
  }

  private addBlaze(id: number, p: Vec3, born: number, until: number, lift = 0.45) {
    if (this.blazes.some((b) => b.id === id)) return;
    const mats: THREE.SpriteMaterial[] = [];
    for (let i = 0; i < 4; i++) {
      mats.push(new THREE.SpriteMaterial({
        map: this.flameTex, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending,
        color: new THREE.Color(1, 0.92 - i * 0.05, 0.8 - i * 0.08), fog: false,
      }));
    }
    const flames: Flame[] = [];
    // 火苗只长在火烧得到的地面上：不穿墙，不上别的楼层；地面有高低（台阶、斜坡、箱子顶）就跟着走
    for (let tries = 0; tries < FLAMES * 4 && flames.length < FLAMES; tries++) {
      const a = Math.random() * Math.PI * 2;
      const rim = Math.sqrt(Math.random());
      const x = p[0] + Math.cos(a) * rim * FIRE_R, z = p[2] + Math.sin(a) * rim * FIRE_R;
      const hit = raycastWorld(MAP.boxes, [x, p[1] + 1.4, z], [0, -1, 0], 2.7);
      if (!hit) continue;
      let y = p[1] + 1.4 - hit.t;
      if (!fireReaches(p, [x, y, z], FIRE_R, lift)) continue;
      y = rampSurfaceY(x, y, z) ?? y;
      const sprite = new THREE.Sprite(mats[flames.length % mats.length]);
      // 以火苗根部为基准点，立在地面上
      sprite.center.set(0.5, 0.04);
      sprite.position.set(x, y, z);
      sprite.renderOrder = 4;
      this.scene.add(sprite);
      // 中间的火苗高，边上的矮；宽一些、互相叠着，连成一片火
      const h = (1.45 - rim * 0.65) * (0.7 + Math.random() * 0.6);
      flames.push({ sprite, w: h * (0.8 + Math.random() * 0.35), h, phase: Math.random() * 6.28, rim });
    }
    const light = new THREE.PointLight(0xff8a2a, 0, 11, 1.6);
    light.position.set(p[0], p[1] + 0.9, p[2]);
    this.scene.add(light);
    this.blazes.push({ id, pos: new THREE.Vector3(p[0], p[1], p[2]), born, until, flames, mats, light, crackleAt: 0 });
  }

  private removeBlaze(b: Blaze) {
    for (const f of b.flames) f.sprite.removeFromParent();
    for (const m of b.mats) m.dispose();
    b.light.removeFromParent();
    const i = this.blazes.indexOf(b);
    if (i >= 0) this.blazes.splice(i, 1);
  }

  /** 火被烟雾扑灭：很快熄掉 */
  extinguish(id: number, nowMs: number) {
    const b = this.blazes.find((x) => x.id === id);
    if (!b) return;
    b.until = Math.min(b.until, nowMs + 450);
    this.sound.fireOut([b.pos.x, b.pos.y, b.pos.z]);
  }

  /**
   * 用服务器的火焰列表对一遍（新回合清场、中途加入）。
   * @param list [id, x, y, z, 熄灭的服务器 tick]
   */
  syncFires(list: number[][], toMs: (tick: number) => number) {
    const ids = new Set(list.map((s) => s[0]));
    for (const b of [...this.blazes]) if (!ids.has(b.id)) this.removeBlaze(b);
    for (const [id, x, y, z, until, lift] of list) {
      const end = toMs(until);
      this.addBlaze(id, [x, y, z], end - (NADE.fireTicks / 60) * 1000, end, lift ?? 0.45);
    }
  }

  /** 新回合：飞行中的也清掉 */
  clearFlying() {
    for (const f of [...this.flying]) this.remove(f);
  }

  /** 从 a 看 b 的视线在烟雾里穿过多少米 */
  smokeBetween(a: Vec3, b: Vec3): number {
    let d = 0;
    for (const c of this.clouds) d += segmentInSphere(a, b, [c.pos.x, c.pos.y + 1.4, c.pos.z], SMOKE_R * 0.85);
    return d;
  }

  // ---------------------------------------------------------------- 每帧

  /** @returns 镜头陷在烟雾里的程度 0..1（HUD 用来盖一层灰） */
  update(dt: number, nowMs: number, cam: THREE.Vector3): number {
    this.acc += dt;
    let n = 0;
    while (this.acc >= TICK_DT) {
      this.acc -= TICK_DT;
      if (n++ > 8) continue;
      for (const f of [...this.flying]) {
        f.prev.set(f.nade.x, f.nade.y, f.nade.z);
        if (f.doneFor > 0) {
          if (++f.doneFor > 90) this.remove(f);
          continue;
        }
        const hit = stepNade(f.nade);
        if (hit > 1.2) this.sound.nadeBounce([f.nade.x, f.nade.y, f.nade.z], hit);
        if (hit > 0) f.spin.multiplyScalar(0.6);
        if (nadeDone(f.nade)) f.doneFor = 1;
      }
    }
    const alpha = this.acc / TICK_DT;
    for (const f of this.flying) {
      const nd = f.nade;
      f.obj.position.set(
        f.prev.x + (nd.x - f.prev.x) * alpha,
        f.prev.y + (nd.y - f.prev.y) * alpha,
        f.prev.z + (nd.z - f.prev.z) * alpha,
      );
      if (!nd.rest) {
        f.obj.rotation.x += f.spin.x * dt;
        f.obj.rotation.y += f.spin.y * dt;
        f.obj.rotation.z += f.spin.z * dt;
      }
    }

    for (const b of [...this.blazes]) {
      if (nowMs >= b.until) {
        this.removeBlaze(b);
        continue;
      }
      const age = Math.max(0, (nowMs - b.born) / 1000);
      const left = (b.until - nowMs) / 1000;
      // 最后不到一秒火势变小
      const fade = Math.min(1, left / 0.8);
      const tsec = nowMs / 1000;
      for (const m of b.mats) m.opacity = 0.7 * Math.min(1, age / 0.25) * (0.35 + 0.65 * fade);
      for (const f of b.flames) {
        // 从中心往外蔓延：外圈晚半秒烧起来
        const grow = Math.max(0, Math.min(1, (age - f.rim * 0.5) / 0.35));
        const flick = 0.72 + 0.28 * Math.sin(tsec * 11 + f.phase) * Math.sin(tsec * 6.3 + f.phase * 1.7) + 0.12 * Math.sin(tsec * 23 + f.phase * 3);
        const k = grow * (0.25 + 0.75 * fade);
        f.sprite.scale.set(f.w * k * (0.9 + 0.1 * Math.sin(tsec * 8 + f.phase)), f.h * k * flick, 1);
        f.sprite.visible = k > 0.02;
      }
      b.light.intensity = (16 + 5 * Math.sin(tsec * 13 + b.id) + 3 * Math.sin(tsec * 29)) * Math.min(1, age / 0.3) * fade;
      // 近处听得到火噼啪地烧
      if (nowMs >= b.crackleAt) {
        b.crackleAt = nowMs + 380 + Math.random() * 220;
        if (b.pos.distanceTo(cam) < 32) this.sound.fireCrackle([b.pos.x, b.pos.y + 0.4, b.pos.z], 0.5 + 0.5 * fade);
      }
    }

    let inside = 0;
    for (const c of [...this.clouds]) {
      if (nowMs >= c.until) {
        this.removeCloud(c);
        continue;
      }
      const age = Math.max(0, (nowMs - c.born) / 1000);
      const left = (c.until - nowMs) / 1000;
      // 1.4 秒铺开，最后 3 秒慢慢散掉
      const grow = Math.min(1, age / 1.4);
      const e = 1 - Math.pow(1 - grow, 2);
      const fade = Math.min(1, left / 3);
      for (const m of c.mats) m.opacity = 0.62 * Math.min(1, age / 0.5) * fade;
      for (const p of c.puffs) {
        const wob = Math.sin(nowMs / 1900 + p.phase) * 0.18;
        p.sprite.position.set(
          c.pos.x + p.off.x * e + wob,
          c.pos.y + p.off.y * (0.35 + 0.65 * e) + Math.cos(nowMs / 2300 + p.phase) * 0.1 + (1 - fade) * 0.8,
          c.pos.z + p.off.z * e + Math.sin(nowMs / 2100 + p.phase * 1.7) * 0.18,
        );
        const s = p.size * (0.35 + 0.65 * e) * (1 + (1 - fade) * 0.25);
        p.sprite.scale.set(s, s, 1);
      }
      // 镜头在烟里面：越靠里越看不见
      const d = this.tmp.set(c.pos.x, c.pos.y + 1.4, c.pos.z).distanceTo(cam);
      const r = SMOKE_R * 0.95 * e;
      if (d < r) inside = Math.max(inside, Math.min(1, (r - d) / 1.3) * fade * Math.min(1, age / 0.6));
    }
    return inside;
  }
}
