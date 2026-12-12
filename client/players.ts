// 其他玩家的角色模型和动画：圆头戴盔的士兵，四肢分大小臂 / 大小腿，会迈步、下蹲、举枪、倒地。
// 零件用胶囊体、球和圆柱拼出来，再按「关节 + 材质」合并，一名角色只有二十来个绘制调用。
import * as THREE from 'three';
import { TEAM_COLORS, TEAM_CSS } from '../shared/constants';
import { BOMB, WEAPONS } from '../shared/weapons';
import { bake, buildWorldGun } from './guns';
import { makeFlashTexture } from './textures';

const std = (color: number, roughness: number, metalness = 0) => new THREE.MeshStandardMaterial({ color, roughness, metalness });
const skinMat = std(0xd2a07a, 0.72);
const gearMat = std(0x30332e, 0.82);
const bootMat = std(0x26221d, 0.85);
const gloveMat = std(0x23211e, 0.78);
const visorMat = std(0x101418, 0.25, 0.6);
let flashTex: THREE.Texture | null = null;

type Kind = 'shirt' | 'pants' | 'helmet' | 'vest';
type TeamMats = Record<Kind, THREE.MeshStandardMaterial>;
const KINDS: Kind[] = ['shirt', 'pants', 'helmet', 'vest'];
const teamMats = new Map<number, TeamMats>();
function matsFor(team: number): TeamMats {
  let m = teamMats.get(team);
  if (!m) {
    const base = new THREE.Color(TEAM_COLORS[team] ?? 0x888888);
    const grey = new THREE.Color(0x45474a);
    m = {
      shirt: std(base.clone().lerp(grey, 0.15).getHex(), 0.85),
      pants: std(base.clone().multiplyScalar(0.42).getHex(), 0.9),
      helmet: std(base.clone().multiplyScalar(0.62).getHex(), 0.55, 0.15),
      vest: std(base.clone().lerp(grey, 0.55).multiplyScalar(0.7).getHex(), 0.8),
    };
    teamMats.set(team, m);
  }
  return m;
}

type V3 = [number, number, number];
const SPHERE = new THREE.SphereGeometry(1, 14, 10);
const BOX = new THREE.BoxGeometry(1, 1, 1);
const UP = new THREE.Vector3(0, 1, 0);

function add(parent: THREE.Object3D, geo: THREE.BufferGeometry, mat: THREE.Material, p: V3, s?: V3, r?: V3) {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(...p);
  if (s) m.scale.set(...s);
  if (r) m.rotation.set(...r);
  parent.add(m);
  return m;
}

/** 椭球 */
const blob = (parent: THREE.Object3D, mat: THREE.Material, p: V3, s: V3) => add(parent, SPHERE, mat, p, s);
const block = (parent: THREE.Object3D, mat: THREE.Material, s: V3, p: V3, r?: V3) => add(parent, BOX, mat, p, s, r);

/** 从 a 到 b 的一段肢体（两头是圆的） */
function limb(parent: THREE.Object3D, mat: THREE.Material, a: V3, b: V3, r0: number, r1 = r0) {
  const va = new THREE.Vector3(...a), vb = new THREE.Vector3(...b);
  const len = va.distanceTo(vb);
  const m = new THREE.Mesh(new THREE.CylinderGeometry(r1, r0, len, 10), mat);
  m.position.copy(va).add(vb).multiplyScalar(0.5);
  m.quaternion.setFromUnitVectors(UP, vb.clone().sub(va).normalize());
  parent.add(m);
  blob(parent, mat, a, [r0, r0, r0]);
  blob(parent, mat, b, [r1, r1, r1]);
}

function nameSprite(name: string, team: number): THREE.Sprite {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 64;
  const g = c.getContext('2d')!;
  g.font = '600 30px system-ui, "Microsoft YaHei", sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.lineWidth = 6;
  g.strokeStyle = 'rgba(0,0,0,0.75)';
  g.strokeText(name, 128, 32);
  g.fillStyle = TEAM_CSS[team] ?? '#fff';
  g.fillText(name, 128, 32);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthWrite: false, transparent: true, toneMapped: false }));
  s.scale.set(1.2, 0.3, 1);
  return s;
}

const HIP = 0.92;
const THIGH = 0.44;
const SHIN = 0.48;

interface Leg {
  hip: THREE.Group;
  knee: THREE.Group;
}

export class PlayerModel {
  readonly root = new THREE.Group();
  private body = new THREE.Group();
  private legs: Leg[] = [];
  private upper = new THREE.Group();
  private head = new THREE.Group();
  private arms = new THREE.Group();
  /** 双手持长枪的手臂 / 持手枪、刀、投掷物的手臂 */
  private armsLong = new THREE.Group();
  private armsShort = new THREE.Group();
  private guns = new Map<number, { group: THREE.Object3D; muzzle: THREE.Vector3 }>();
  private weapon = -1;
  private flash: THREE.Sprite;
  private label: THREE.Sprite | null = null;
  private labelKey = '';
  /** 背在背上的炸弹 */
  private backBomb: THREE.Object3D | null = null;
  private carrying = false;

  private team = -1;
  private crouchAmt = 0;
  private walkPhase = 0;
  private walkAmt = 0;
  private deathT = -1;
  private flashT = 0;

  constructor() {
    const m = matsFor(0);
    this.root.add(this.body);

    // ---- 腿：大腿 + 护膝 + 小腿 + 靴子 ----
    for (const side of [-1, 1]) {
      const hip = new THREE.Group();
      hip.position.set(side * 0.105, HIP, 0);
      limb(hip, m.pants, [0, 0, 0], [0, -THIGH, 0], 0.108, 0.086);
      block(hip, gearMat, [0.05, 0.13, 0.11], [side * 0.1, -0.2, 0.0]);
      const knee = new THREE.Group();
      knee.position.set(0, -THIGH, 0);
      limb(knee, m.pants, [0, 0, 0], [0, -SHIN + 0.14, 0], 0.086, 0.07);
      blob(knee, gearMat, [0, 0, -0.04], [0.08, 0.095, 0.065]);
      limb(knee, bootMat, [0, -SHIN + 0.17, 0], [0, -SHIN + 0.06, 0], 0.076, 0.08);
      blob(knee, bootMat, [0, -SHIN + 0.055, -0.06], [0.085, 0.057, 0.155]);
      hip.add(knee);
      this.body.add(hip);
      this.legs.push({ hip, knee });
    }

    // ---- 躯干：腰带、上身、战术背心、弹匣包、背包 ----
    this.body.add(this.upper);
    this.upper.position.y = HIP;
    blob(this.upper, m.pants, [0, 0.0, 0], [0.215, 0.13, 0.145]);
    add(this.upper, new THREE.CylinderGeometry(0.212, 0.2, 0.09, 14), gearMat, [0, 0.085, 0], [1, 1, 0.7]);
    add(this.upper, new THREE.CylinderGeometry(0.25, 0.2, 0.4, 14), m.shirt, [0, 0.31, 0], [1, 1, 0.64]);
    blob(this.upper, m.shirt, [0, 0.51, 0], [0.25, 0.085, 0.16]);
    add(this.upper, new THREE.CylinderGeometry(0.262, 0.228, 0.31, 14), m.vest, [0, 0.33, 0], [1, 1, 0.72]);
    for (const x of [-0.12, 0, 0.12]) add(this.upper, BOX, gearMat, [x, 0.22, -0.185], [0.09, 0.13, 0.05]);
    block(this.upper, gearMat, [0.28, 0.3, 0.11], [0, 0.34, 0.21]);
    blob(this.upper, gearMat, [0, 0.48, 0.21], [0.14, 0.06, 0.055]);
    for (const x of [-0.25, 0.25]) blob(this.upper, m.shirt, [x, 0.49, 0], [0.1, 0.1, 0.105]);
    limb(this.upper, skinMat, [0, 0.54, 0], [0, 0.62, 0], 0.058);

    // ---- 头：圆头、头盔、护目镜、耳机 ----
    this.upper.add(this.head);
    this.head.position.y = 0.6;
    blob(this.head, skinMat, [0, 0.12, 0], [0.104, 0.122, 0.11]);
    const dome = new THREE.SphereGeometry(1, 16, 9, 0, Math.PI * 2, 0, Math.PI * 0.55);
    add(this.head, dome, m.helmet, [0, 0.146, 0.008], [0.128, 0.13, 0.138]);
    add(this.head, new THREE.TorusGeometry(1, 0.07, 6, 18), m.helmet, [0, 0.131, 0.008], [0.123, 0.133, 0.1], [Math.PI / 2, 0, 0]);
    add(this.head, new THREE.CylinderGeometry(0.109, 0.109, 0.045, 14, 1, true, Math.PI * 0.62, Math.PI * 0.76), visorMat, [0, 0.136, 0], [1, 1, 1.06]);
    for (const x of [-0.114, 0.114]) blob(this.head, gearMat, [x, 0.116, 0.012], [0.028, 0.05, 0.045]);
    block(this.head, gearMat, [0.012, 0.012, 0.07], [0.105, 0.08, -0.05], [0.4, 0, 0]);

    // ---- 手臂：两套姿势，随武器切换 ----
    this.upper.add(this.arms);
    this.arms.position.set(0, 0.5, 0);
    this.arms.add(this.armsLong, this.armsShort);
    const arm = (g: THREE.Group, shoulder: V3, elbow: V3, hand: V3) => {
      limb(g, matsFor(0).shirt, shoulder, elbow, 0.074, 0.062);
      limb(g, matsFor(0).shirt, elbow, hand, 0.062, 0.05);
      blob(g, gloveMat, hand, [0.054, 0.054, 0.06]);
    };
    arm(this.armsLong, [0.25, -0.02, 0], [0.3, -0.23, -0.08], [0.115, -0.15, -0.25]);
    arm(this.armsLong, [-0.25, -0.02, 0], [-0.21, -0.25, -0.26], [0.09, -0.115, -0.56]);
    arm(this.armsShort, [0.25, -0.02, 0], [0.29, -0.21, -0.16], [0.115, -0.1, -0.4]);
    arm(this.armsShort, [-0.25, -0.02, 0], [-0.23, -0.22, -0.18], [0.07, -0.11, -0.39]);

    bake(this.body);
    this.body.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.castShadow = true;
      const kind = KINDS.find((k) => m[k] === mesh.material);
      if (kind) mesh.userData.kind = kind;
    });

    flashTex ??= makeFlashTexture();
    this.flash = new THREE.Sprite(new THREE.SpriteMaterial({
      map: flashTex, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true,
    }));
    this.flash.scale.set(0.5, 0.5, 1);
    this.flash.visible = false;
    this.arms.add(this.flash);
    this.setWeapon(1);
  }

  setTeam(team: number) {
    if (team === this.team) return;
    this.team = team;
    const m = matsFor(team);
    this.body.traverse((o) => {
      const kind = o.userData.kind as Kind | undefined;
      if (kind) (o as THREE.Mesh).material = m[kind];
    });
    this.labelKey = '';
  }

  /** 队友头顶显示名字；name 为 null 时隐藏 */
  setLabel(name: string | null) {
    const key = name === null ? '' : `${name}|${this.team}`;
    if (key === this.labelKey) return;
    this.labelKey = key;
    if (this.label) {
      this.root.remove(this.label);
      (this.label.material as THREE.SpriteMaterial).map?.dispose();
      this.label.material.dispose();
      this.label = null;
    }
    if (name !== null) {
      this.label = nameSprite(name, this.team);
      this.label.position.y = 2.1;
      this.root.add(this.label);
    }
  }

  setWeapon(id: number) {
    const def = WEAPONS[id];
    if (id === this.weapon || !def) return;
    this.weapon = id;
    const long = def.slot === 0;
    let g = this.guns.get(id);
    if (!g) {
      const built = buildWorldGun(id);
      if (long) built.group.position.set(0.1, -0.06, -0.32);
      else if (def.kind === 'grenade') built.group.position.set(0.11, -0.06, -0.43);
      else if (def.kind === 'knife') built.group.position.set(0.11, -0.09, -0.44);
      else if (def.kind === 'bomb') built.group.position.set(0.09, -0.17, -0.42);
      else built.group.position.set(0.11, -0.06, -0.42);
      this.arms.add(built.group);
      g = { group: built.group, muzzle: built.muzzle.clone().add(built.group.position) };
      this.guns.set(id, g);
    }
    for (const [k, v] of this.guns) v.group.visible = k === id;
    this.armsLong.visible = long;
    this.armsShort.visible = !long;
    this.flash.position.copy(g.muzzle);
  }

  /** 是否携带炸弹（没拿在手里时背在背上） */
  setBomb(carrying: boolean) {
    this.carrying = carrying;
    if (carrying && !this.backBomb) {
      const g = buildWorldGun(BOMB).group;
      g.rotation.x = Math.PI / 2;
      g.position.set(0, 0.32, 0.3);
      this.upper.add(g);
      this.backBomb = g;
    }
  }

  muzzleFlash() {
    this.flashT = 0.05;
    this.flash.material.rotation = Math.random() * Math.PI;
    const k = 0.38 + Math.random() * 0.28;
    this.flash.scale.set(k, k, 1);
  }

  /** 枪口的世界坐标 */
  muzzleWorld(out: THREE.Vector3): THREE.Vector3 {
    this.root.updateMatrixWorld();
    return this.flash.getWorldPosition(out);
  }

  update(dt: number, p: { x: number; y: number; z: number; yaw: number; pitch: number; crouch: boolean; alive: boolean; speed: number; onGround: boolean }) {
    this.root.position.set(p.x, p.y, p.z);
    this.root.rotation.y = p.yaw;

    const target = p.crouch ? 1 : 0;
    this.crouchAmt += (target - this.crouchAmt) * Math.min(1, dt * 14);
    const c = this.crouchAmt;
    // 下蹲：胯降下来，腿自然折起来（大腿往前、小腿往后）
    const hipY = HIP - 0.5 * c;
    const fold = Math.acos(Math.min(1, hipY / (THIGH + SHIN)));
    this.upper.position.y = hipY;
    this.upper.rotation.x = -0.18 * c;

    // 走路：两条腿交替摆动，往后蹬的那条腿膝盖弯一下
    const moving = p.alive && p.onGround && p.speed > 0.4;
    this.walkAmt += ((moving ? Math.min(1, p.speed / 5) : 0) - this.walkAmt) * Math.min(1, dt * 10);
    if (moving) this.walkPhase += dt * (4 + p.speed * 1.6);
    const swing = Math.sin(this.walkPhase) * 0.65 * this.walkAmt;
    this.legs.forEach((leg, i) => {
      let sw = i === 0 ? swing : -swing;
      let bend = Math.max(0, -sw) * 0.9 + Math.abs(sw) * 0.25;
      if (!p.onGround && p.alive) {
        sw = i === 0 ? 0.4 : -0.15;
        bend = i === 0 ? 0.7 : 0.35;
      }
      leg.hip.position.y = hipY;
      leg.hip.rotation.x = fold + sw;
      leg.knee.rotation.x = -fold * 2 - bend;
    });
    // 跑动时身体跟着上下起伏一点
    this.body.position.y = moving ? Math.abs(Math.cos(this.walkPhase)) * 0.03 * this.walkAmt : 0;

    this.arms.rotation.x = p.pitch + 0.18 * c;
    this.head.rotation.x = p.pitch * 0.6 + 0.18 * c;

    // 死亡时枪已经掉在地上了
    const g = this.guns.get(this.weapon);
    if (g) g.group.visible = p.alive;
    if (this.backBomb) this.backBomb.visible = p.alive && this.carrying && this.weapon !== BOMB;

    // 死亡倒地
    if (!p.alive) {
      if (this.deathT < 0) this.deathT = 0;
      this.deathT = Math.min(1, this.deathT + dt / 0.45);
      const e = 1 - Math.pow(1 - this.deathT, 3);
      this.body.rotation.x = e * (Math.PI / 2);
      this.body.position.y = 0.16 * e;
      this.flash.visible = false;
    } else if (this.deathT >= 0) {
      this.deathT = -1;
      this.body.rotation.x = 0;
      this.body.position.y = 0;
    }

    if (this.flashT > 0) {
      this.flashT -= dt;
      this.flash.visible = this.flashT > 0;
    }
  }

  dispose() {
    this.setLabel(null);
    this.root.removeFromParent();
  }
}
