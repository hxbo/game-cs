// 第一人称手持武器：独立的场景和相机，不会穿进墙里。
import * as THREE from 'three';
import { TEAM_COLORS } from '../shared/constants';
import { WEAPONS, type WeaponModel } from '../shared/weapons';
import { buildViewGun, type PartName } from './guns';
import { Spring } from './spring';
import { makeFlameTexture, makeFlashTexture, makePuffTexture } from './textures';

interface Entry {
  group: THREE.Group;
  flash: THREE.Sprite;
  /** 沿枪管方向十字交叉的两片火舌 */
  flame: THREE.Group;
  eject: THREE.Vector3 | null;
  /** 会动的零件和它们的初始位置 / 角度 */
  parts: Partial<Record<PartName, { obj: THREE.Object3D; pos: THREE.Vector3; rot: THREE.Euler }>>;
}

/** 抛出的弹壳 */
interface Casing {
  obj: THREE.Group;
  body: THREE.Mesh;
  base: THREE.Mesh;
  vel: THREE.Vector3;
  spin: THREE.Vector3;
  life: number;
}

/** 各种枪的弹壳尺寸（米）：半径、长度；霰弹是红色塑料壳 + 黄铜底 */
const SHELLS: Partial<Record<WeaponModel, { r: number; len: number; red?: boolean }>> = {
  pistol: { r: 0.0048, len: 0.019 },
  smg: { r: 0.0048, len: 0.019 },
  deagle: { r: 0.0068, len: 0.033 },
  rifle: { r: 0.0056, len: 0.039 },
  carbine: { r: 0.0048, len: 0.045 },
  shotgun: { r: 0.0105, len: 0.068, red: true },
  sniper: { r: 0.0075, len: 0.07 },
};

/**
 * 每一枪手里的枪怎么动：back 往后顶（米），up 枪口上扬（弧度），side / roll 随机左右偏、歪（弧度）。
 * flame 是侧面火舌的长度和宽度（米），flash 是正面火光的大小。
 */
const VM_RECOIL: Partial<Record<WeaponModel, { back: number; up: number; side: number; roll: number; flame: [number, number]; flash: number }>> = {
  rifle: { back: 0.03, up: 0.05, side: 0.012, roll: 0.035, flame: [0.3, 0.09], flash: 0.17 },
  carbine: { back: 0.026, up: 0.042, side: 0.01, roll: 0.03, flame: [0.24, 0.075], flash: 0.15 },
  smg: { back: 0.02, up: 0.032, side: 0.012, roll: 0.03, flame: [0.18, 0.065], flash: 0.13 },
  pistol: { back: 0.03, up: 0.13, side: 0.02, roll: 0.05, flame: [0.15, 0.07], flash: 0.14 },
  deagle: { back: 0.045, up: 0.3, side: 0.03, roll: 0.09, flame: [0.28, 0.13], flash: 0.22 },
  shotgun: { back: 0.06, up: 0.17, side: 0.02, roll: 0.06, flame: [0.34, 0.15], flash: 0.26 },
  sniper: { back: 0.065, up: 0.15, side: 0.015, roll: 0.05, flame: [0.36, 0.12], flash: 0.24 },
};

/** 枪管冒的烟 */
interface Wisp {
  sprite: THREE.Sprite;
  vel: THREE.Vector3;
  t: number;
  life: number;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
/** 在 [a, b] 区间内从 0 线性升到 1 */
const ramp = (t: number, a: number, b: number) => clamp01((t - a) / (b - a));
/** 开枪后 0.1 秒内的后坐行程：快速向后、慢慢复位 */
const cycle = (t: number) => (t >= 1 ? 0 : t < 0.3 ? t / 0.3 : 1 - (t - 0.3) / 0.7);

const tmpQ = new THREE.Quaternion();
const tmpV = new THREE.Vector3();
const BORE_TO_Y = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);

export class ViewModel {
  readonly root = new THREE.Group();
  private guns = new Map<number, Entry>();
  private sleeveMat = new THREE.MeshStandardMaterial({ color: TEAM_COLORS[0], roughness: 0.85, metalness: 0 });
  private flashTex = makeFlashTexture();
  private flameMat = new THREE.MeshBasicMaterial({
    map: makeFlameTexture(), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, side: THREE.DoubleSide,
  });
  private wisps: Wisp[] = [];
  private nextWisp = 0;
  /** 连射的「热度」：打得越密越高，高了枪管会冒烟 */
  private heat = 0;
  private smokeT = 0;
  private smokeAcc = 0;
  private current = -1;
  private casings: Casing[] = [];
  private nextCasing = 0;
  /** 霰弹枪 / 狙击枪：拉栓到后方时才抛壳 */
  private pendingEject = false;
  /** 投掷物：拉环后往后引的程度 0..1 */
  private cock = 0;
  /** 出手动作的进度，1 表示没在扔 */
  private throwT = 1;
  /** 出手动作还没做完时，下一把武器先排队 */
  private queued = -1;

  private bobPhase = 0;
  private bobAmt = 0;
  // 后坐：往后顶、枪口上扬、左右偏、歪一下，各是一个会回弹的弹簧
  private rBack = new Spring(38, 0.5);
  private rUp = new Spring(30, 0.42);
  private rSide = new Spring(30, 0.5);
  private rRoll = new Spring(24, 0.4);
  private switchT = 1;
  private slashT = 1;
  private slashDir = 1;
  private swayX = 0;
  private swayY = 0;
  private flashT = 0;
  private landT = 1;
  private pumpT = 1;
  private slideT = 1;

  constructor(scene: THREE.Scene) {
    scene.add(this.root);
    const geo = new THREE.CylinderGeometry(1, 1, 1, 10);
    const brass = new THREE.MeshStandardMaterial({ color: 0xcaa24c, roughness: 0.3, metalness: 0.95 });
    for (let i = 0; i < 12; i++) {
      const obj = new THREE.Group();
      const body = new THREE.Mesh(geo, brass);
      const base = new THREE.Mesh(geo, brass);
      obj.add(body, base);
      obj.visible = false;
      scene.add(obj);
      this.casings.push({ obj, body, base, vel: new THREE.Vector3(), spin: new THREE.Vector3(), life: 0 });
    }
    const puffTex = makePuffTexture();
    for (let i = 0; i < 16; i++) {
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: puffTex, transparent: true, depthWrite: false, opacity: 0, color: 0xd8d8d8 }));
      sprite.visible = false;
      scene.add(sprite);
      this.wisps.push({ sprite, vel: new THREE.Vector3(), t: 0, life: 0 });
    }
  }

  /** 枪口在第一人称场景里的位置 */
  private muzzlePos(out: THREE.Vector3): THREE.Vector3 | null {
    if (this.current < 0) return null;
    return this.entry(this.current).flash.getWorldPosition(out);
  }

  private updateWisps(dt: number) {
    // 连射过后枪管冒一阵烟：一缕缕往上飘、变大、变淡
    this.heat = Math.max(0, this.heat - dt * 2.2);
    if (this.smokeT > 0) {
      this.smokeT -= dt;
      this.smokeAcc += dt;
      while (this.smokeAcc > 0.06) {
        this.smokeAcc -= 0.06;
        const w = this.wisps[this.nextWisp++ % this.wisps.length];
        if (!this.muzzlePos(w.sprite.position)) break;
        w.vel.set((Math.random() - 0.5) * 0.03, 0.06 + Math.random() * 0.05, -0.02 - Math.random() * 0.03);
        w.t = 0;
        w.life = 0.8 + Math.random() * 0.5;
        w.sprite.material.rotation = Math.random() * Math.PI * 2;
        w.sprite.visible = true;
      }
    }
    for (const w of this.wisps) {
      if (!w.sprite.visible) continue;
      w.t += dt;
      if (w.t >= w.life) {
        w.sprite.visible = false;
        continue;
      }
      const u = w.t / w.life;
      w.sprite.position.addScaledVector(w.vel, dt);
      w.sprite.scale.setScalar(0.012 + u * 0.07);
      // 烟随着 smokeT 变淡：停火越久越稀
      w.sprite.material.opacity = 0.2 * Math.sin(Math.min(1, u * 3) * Math.PI * 0.5) * (1 - u);
    }
  }

  private shellRed = new THREE.MeshStandardMaterial({ color: 0xa3201c, roughness: 0.55, metalness: 0.05 });
  private shellBrass: THREE.Material | null = null;

  /** 从抛壳口向右上方抛出一枚弹壳（在第一人称的场景里飞，不会被枪带着动） */
  private ejectShell() {
    const w = WEAPONS[this.current];
    const spec = w && SHELLS[w.model];
    const e = this.current >= 0 ? this.entry(this.current) : null;
    if (!spec || !e?.eject) return;
    const c = this.casings[this.nextCasing++ % this.casings.length];
    this.root.updateMatrixWorld(true);
    c.obj.position.copy(e.eject).applyMatrix4(e.group.matrixWorld);
    e.group.getWorldQuaternion(tmpQ);
    c.obj.quaternion.copy(tmpQ).multiply(BORE_TO_Y);
    const heavy = w.kind === 'shotgun' || w.kind === 'sniper';
    // 枪就在眼前，真实的抛壳速度一闪就没了；放慢一些，让弹壳在画面里划一道弧再掉出去
    c.vel.set(0.4 + Math.random() * 0.25, (heavy ? 0.3 : 0.5) + Math.random() * 0.25, 0.04 + Math.random() * 0.1).applyQuaternion(tmpQ);
    c.spin.set((Math.random() - 0.5) * 30, (Math.random() - 0.5) * 8, -12 - Math.random() * 18);
    this.shellBrass ??= c.base.material as THREE.Material;
    c.body.material = spec.red ? this.shellRed : this.shellBrass;
    c.body.scale.set(spec.r, spec.len, spec.r);
    c.body.position.y = 0;
    c.base.scale.set(spec.r * 1.05, spec.len * 0.22, spec.r * 1.05);
    c.base.position.y = -spec.len * 0.4;
    c.life = 0.8;
    c.obj.visible = true;
  }

  private updateCasings(dt: number) {
    for (const c of this.casings) {
      if (c.life <= 0) continue;
      c.life -= dt;
      c.vel.y -= 3.2 * dt;
      c.obj.position.addScaledVector(c.vel, dt);
      c.obj.rotateX(c.spin.x * dt);
      c.obj.rotateY(c.spin.y * dt);
      c.obj.rotateZ(c.spin.z * dt);
      if (c.life <= 0) c.obj.visible = false;
    }
  }

  setTeam(team: number) {
    this.sleeveMat.color.setHex(TEAM_COLORS[team] ?? 0x888888);
  }

  private entry(id: number): Entry {
    let e = this.guns.get(id);
    if (!e) {
      const v = buildViewGun(id, this.sleeveMat);
      const flash = new THREE.Sprite(new THREE.SpriteMaterial({
        map: this.flashTex, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true,
      }));
      flash.scale.set(0.22, 0.22, 1);
      flash.position.copy(v.muzzle);
      flash.visible = false;
      v.group.add(flash);
      // 侧面火舌：两片沿枪管（-Z）方向伸出去的面片，十字交叉
      const flame = new THREE.Group();
      const geo = new THREE.PlaneGeometry(1, 1);
      geo.translate(0, 0.5, 0);
      geo.rotateX(-Math.PI / 2);
      const a = new THREE.Mesh(geo, this.flameMat);
      const b = new THREE.Mesh(geo, this.flameMat);
      b.rotation.z = Math.PI / 2;
      flame.add(a, b);
      flame.position.copy(v.muzzle);
      flame.visible = false;
      v.group.add(flame);
      v.group.visible = false;
      this.root.add(v.group);
      const parts: Entry['parts'] = {};
      for (const [k, obj] of Object.entries(v.parts) as [PartName, THREE.Object3D][]) {
        parts[k] = { obj, pos: obj.position.clone(), rot: obj.rotation.clone() };
      }
      e = { group: v.group, flash, flame, eject: v.eject, parts };
      this.guns.set(id, e);
    }
    return e;
  }

  setWeapon(id: number) {
    if (this.throwT < 1) {
      this.queued = id;
      return;
    }
    if (id === this.current) return;
    if (this.current >= 0) this.entry(this.current).group.visible = false;
    this.current = id;
    if (id >= 0) this.entry(id).group.visible = true;
  }

  onShot() {
    const w = WEAPONS[this.current];
    if (!w) return;
    if (w.kind === 'knife') {
      this.slashT = 0;
      this.slashDir = -this.slashDir;
      return;
    }
    this.slideT = 0;
    const r = VM_RECOIL[w.model] ?? VM_RECOIL.rifle!;
    // 每一枪都有点不一样：力度上下浮动，左右偏和歪的方向随机
    const k = 0.85 + Math.random() * 0.3;
    this.rBack.kick(r.back * k);
    this.rUp.kick(r.up * k);
    this.rSide.kick(r.side * (Math.random() * 2 - 1));
    this.rRoll.kick(r.roll * (Math.random() * 2 - 1));
    if (w.kind === 'shotgun' || w.kind === 'sniper') {
      this.pumpT = 0;
      this.pendingEject = true;
    } else {
      this.ejectShell();
    }
    // 枪口火光：正面一团星形火光 + 侧面两片火舌，每一枪大小、角度都不同，只亮一两帧
    this.flashT = 0.03;
    const e = this.entry(this.current);
    e.flash.material.rotation = Math.random() * Math.PI;
    const fs = r.flash * (0.75 + Math.random() * 0.5);
    e.flash.scale.set(fs, fs, 1);
    // 两片面片一横一竖，所以宽度要同时缩放 x 和 y
    const len = r.flame[0] * (0.7 + Math.random() * 0.6);
    const wid = r.flame[1] * (0.8 + Math.random() * 0.4);
    e.flame.scale.set(wid, wid, len);
    e.flame.rotation.z = Math.random() * Math.PI;
    // 打得密了枪管冒烟
    this.heat += w.auto ? 1 : 2.2;
    if (this.heat >= 5) this.smokeT = 1.1;
  }

  onSwitch(id: number) {
    this.pendingEject = false;
    if (this.throwT < 1) {
      // 手雷刚出手：等挥臂动作做完再掏下一把
      this.queued = id;
      return;
    }
    this.setWeapon(id);
    this.switchT = 0;
  }

  /** 投掷物出手：手臂向前挥出去 */
  onThrow() {
    this.throwT = 0;
    this.queued = this.current;
  }

  onLand() {
    this.landT = 0;
  }

  reset(id: number) {
    this.throwT = 1;
    this.cock = 0;
    this.onSwitch(id);
    this.rBack.reset();
    this.rUp.reset();
    this.rSide.reset();
    this.rRoll.reset();
    this.heat = 0;
    this.smokeT = 0;
    this.slashT = 1;
    this.pumpT = 1;
    this.slideT = 1;
  }

  /**
   * @param speedFrac 水平速度 / 奔跑速度
   * @param reloadFrac 换弹进度 0..1，未换弹时为 -1
   * @param lookDX lookDY 本帧鼠标位移
   * @param lower 把武器放低的程度 0..1（拆弹、安放炸弹时用）
   */
  update(dt: number, speedFrac: number, onGround: boolean, reloadFrac: number, lookDX: number, lookDY: number, lower = 0, pinned = false) {
    // 投掷物：拉环后把手往后引；松手后 0.2 秒挥出去，然后才换成下一把武器
    this.cock += ((pinned ? 1 : 0) - this.cock) * Math.min(1, dt * 12);
    if (this.throwT < 1) {
      this.throwT = Math.min(1, this.throwT + dt / 0.2);
      if (this.throwT >= 1) {
        const next = this.queued;
        this.queued = -1;
        this.cock = 0;
        if (next >= 0) {
          this.setWeapon(next);
          this.switchT = 0;
        }
      }
    }
    const moving = onGround && speedFrac > 0.08;
    this.bobAmt += ((moving ? Math.min(1, speedFrac) : 0) - this.bobAmt) * Math.min(1, dt * 8);
    this.bobPhase += dt * (5 + speedFrac * 6);
    const bx = Math.sin(this.bobPhase) * 0.012 * this.bobAmt;
    const by = -Math.abs(Math.cos(this.bobPhase)) * 0.014 * this.bobAmt;

    const k = Math.min(1, dt * 10);
    this.swayX += (THREE.MathUtils.clamp(-lookDX * 0.0004, -0.04, 0.04) - this.swayX) * k;
    this.swayY += (THREE.MathUtils.clamp(lookDY * 0.0004, -0.04, 0.04) - this.swayY) * k;

    this.rBack.update(dt);
    this.rUp.update(dt);
    this.rSide.update(dt);
    this.rRoll.update(dt);
    this.switchT = Math.min(1, this.switchT + dt / 0.35);
    const sw = Math.pow(1 - this.switchT, 2);
    this.slashT = Math.min(1, this.slashT + dt / 0.28);
    this.landT = Math.min(1, this.landT + dt / 0.25);
    this.pumpT = Math.min(1, this.pumpT + dt / 0.6);
    this.slideT = Math.min(1, this.slideT + dt / 0.1);
    const land = Math.sin(this.landT * Math.PI) * 0.025;
    // 换弹：枪顺时针侧过来、往中间凑，露出弹匣井
    const rl = reloadFrac >= 0 ? Math.sin(Math.min(1, reloadFrac) * Math.PI) : 0;
    const pump = this.pumpT < 1 && this.pumpT > 0.25 ? Math.sin(((this.pumpT - 0.25) / 0.75) * Math.PI) : 0;
    const back = this.rBack.x, up = this.rUp.x;

    // 后坐：往后顶的同时枪口上扬、整把枪略微抬起；左右偏和歪是随机的，连射时枪在手里抖
    this.root.position.set(
      bx + this.swayX - rl * 0.03 + this.rSide.x * 0.1,
      by + this.swayY - sw * 0.28 - lower * 0.14 - rl * 0.012 - land - pump * 0.015 + up * 0.04,
      back + pump * 0.02 + rl * 0.015,
    );
    this.root.rotation.set(
      up - sw * 0.7 - lower * 0.6 + rl * 0.05 + pump * 0.12,
      this.swayX * 2 + rl * 0.1 + this.rSide.x,
      -rl * 0.3 + pump * 0.1 + this.rRoll.x,
    );
    if (WEAPONS[this.current]?.kind === 'knife' && this.slashT < 1) {
      const s = Math.sin(this.slashT * Math.PI);
      this.root.rotation.z += s * 0.9 * this.slashDir;
      this.root.rotation.y += s * 0.7 * this.slashDir;
      this.root.position.x -= s * 0.12 * this.slashDir;
      this.root.position.z -= s * 0.08;
    }
    if (this.cock > 0.001 || this.throwT < 1) {
      const c = this.cock * (this.throwT < 1 ? 1 - this.throwT : 1);
      const th = this.throwT < 1 ? Math.sin(this.throwT * Math.PI * 0.5) : 0;
      this.root.position.y += c * 0.03 - th * 0.22;
      this.root.position.z += c * 0.035 - th * 0.3;
      this.root.position.x -= th * 0.06;
      this.root.rotation.x += c * 0.3 - th * 1.3;
    }
    // 上面的旋转都绕着手里的枪（握把附近）转，而不是绕着眼睛转，否则枪一歪就整个飞出画面。
    // 刀例外：挥刀就是要绕着身体横扫过整个画面
    if (this.current >= 0 && WEAPONS[this.current]?.kind !== 'knife') {
      const pivot = this.entry(this.current).group.position;
      tmpV.copy(pivot).applyEuler(this.root.rotation);
      this.root.position.add(pivot).sub(tmpV);
    }

    if (this.pendingEject && this.pumpT >= 0.55) {
      this.pendingEject = false;
      this.ejectShell();
    }
    this.updateCasings(dt);
    if (this.current >= 0) {
      const e = this.entry(this.current);
      // 先决定这一帧显不显示再扣时间：帧率低的时候火光也至少亮一帧
      e.flash.visible = e.flame.visible = this.flashT > 0;
      this.animateParts(e, reloadFrac);
    }
    if (this.flashT > 0) this.flashT -= dt;
    this.updateWisps(dt);
  }

  /** 套筒后坐、拉栓、泵动、换弹匣、拉机柄 */
  private animateParts(e: Entry, reloadFrac: number) {
    const p = e.parts;
    const w = WEAPONS[this.current];
    const shot = cycle(this.slideT);
    if (p.slide) p.slide.obj.position.z = p.slide.pos.z + shot * (w?.model === 'deagle' ? 0.034 : 0.026);
    // 拉栓 / 泵动都跟着开枪后的 pumpT 走
    const u = ramp(this.pumpT, 0.2, 0.95);
    const cycling = this.pumpT < 1;
    if (p.bolt) {
      const lift = cycling ? (u < 0.2 ? u / 0.2 : u < 0.8 ? 1 : 1 - (u - 0.8) / 0.2) : 0;
      const back = cycling ? (u < 0.2 ? 0 : u < 0.5 ? (u - 0.2) / 0.3 : u < 0.8 ? 1 - (u - 0.5) / 0.3 : 0) : 0;
      p.bolt.obj.rotation.z = p.bolt.rot.z + lift * 1.05;
      p.bolt.obj.position.z = p.bolt.pos.z + back * 0.085;
    }
    if (p.pump) {
      const back = cycling && this.pumpT > 0.25 ? Math.sin(((this.pumpT - 0.25) / 0.75) * Math.PI) : 0;
      p.pump.obj.position.z = p.pump.pos.z + back * 0.085;
    }
    const r = reloadFrac;
    if (p.mag) {
      // 旧弹匣拔出 → 消失 → 新弹匣插回
      const out = r < 0 ? 0 : r < 0.12 ? 0 : r < 0.3 ? ramp(r, 0.12, 0.3) : r < 0.55 ? 1 : r < 0.75 ? 1 - ramp(r, 0.55, 0.75) : 0;
      const m = p.mag.obj;
      const pistol = w?.slot === 1;
      m.position.set(p.mag.pos.x, p.mag.pos.y - out * (pistol ? 0.16 : 0.24), p.mag.pos.z + out * (pistol ? 0.04 : 0.03));
      m.rotation.x = p.mag.rot.x + out * (pistol ? 0 : 0.35);
      m.visible = out < 0.95;
    }
    if (p.charge) {
      let c: number;
      let travel = 0.06;
      if (w?.model === 'smg') {
        // MP5 的「HK 拍击」：换弹一开始先把拉机柄拉到后方挂住，换完弹匣一巴掌拍回去
        c = r < 0 ? 0 : r < 0.1 ? ramp(r, 0, 0.1) : r < 0.84 ? 1 : 1 - ramp(r, 0.84, 0.87);
        travel = 0.08;
      } else {
        c = r < 0.8 ? 0 : r < 0.87 ? ramp(r, 0.8, 0.87) : 1 - ramp(r, 0.87, 0.95);
        // AK 的拉机柄连着枪机框，每开一枪都会前后跑一趟
        if (w?.model === 'rifle') {
          c = Math.max(c, shot);
          travel = 0.085;
        }
      }
      p.charge.obj.position.z = p.charge.pos.z + c * travel;
    }
  }
}
