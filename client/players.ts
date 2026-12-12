// 其他玩家的角色模型和动画：四肢分大小臂 / 大小腿的士兵，会迈步、下蹲、举枪、倒地。
// 穿着跟着装备走：平时只穿队服、戴本队的软帽（蓝队作训帽，橙队头巾）；买了防弹衣身上多一件插板背心，
// 买了头盔换成头盔、风镜和耳机。零件用胶囊体、球和圆柱拼出来，再按「关节 + 材质」合并，一名角色只有三十来个绘制调用。
import * as THREE from 'three';
import { TEAM_COLORS, TEAM_CSS } from '../shared/constants';
import { BOMB, WEAPONS } from '../shared/weapons';
import { bake, buildWorldGun } from './guns';
import { makeFlashTexture } from './textures';

const std = (color: number, roughness: number, metalness = 0) => new THREE.MeshStandardMaterial({ color, roughness, metalness });
const skinMat = std(0xd2a07a, 0.72);
const hairMat = std(0x2a2019, 0.92);
const eyeMat = std(0x14110e, 0.5);
const buckleMat = std(0x8d9093, 0.4, 0.8);
const gearMat = std(0x30332e, 0.82);
const bootMat = std(0x26221d, 0.85);
const gloveMat = std(0x23211e, 0.78);
const visorMat = std(0x101418, 0.25, 0.6);
let flashTex: THREE.Texture | null = null;

/** 跟着队伍换颜色的部位：衬衣、裤子、头盔、防弹衣、软帽 / 头巾、队伍标识（臂章、胸标） */
type Kind = 'shirt' | 'pants' | 'helmet' | 'vest' | 'cap' | 'accent';
type TeamMats = Record<Kind, THREE.MeshStandardMaterial>;
const KINDS: Kind[] = ['shirt', 'pants', 'helmet', 'vest', 'cap', 'accent'];
const teamMats = new Map<number, TeamMats>();
function matsFor(team: number): TeamMats {
  let m = teamMats.get(team);
  if (!m) {
    const base = new THREE.Color(TEAM_COLORS[team] ?? 0x888888);
    const grey = new THREE.Color(0x45474a);
    m = {
      // 上身是队伍的颜色，裤子是偏本队色调的深色，防弹衣和头盔比衬衣暗一档；臂章和队标是很浅的本队颜色
      shirt: std(base.clone().lerp(grey, 0.2).getHex(), 0.85),
      pants: std(base.clone().multiplyScalar(0.2).lerp(new THREE.Color(0x24262a), 0.5).getHex(), 0.9),
      helmet: std(base.clone().multiplyScalar(0.5).lerp(grey, 0.2).getHex(), 0.55, 0.15),
      vest: std(base.clone().lerp(grey, 0.6).multiplyScalar(0.55).getHex(), 0.8),
      cap: std(base.clone().multiplyScalar(0.62).getHex(), 0.92),
      accent: std(base.clone().lerp(new THREE.Color(0xffffff), 0.72).getHex(), 0.7),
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
  /** 防弹衣（买了才显示） */
  private vest = new THREE.Group();
  /** 头盔一套（买了才显示）；没头盔时显示头发和本队的帽子 */
  private helmet = new THREE.Group();
  private bare = new THREE.Group();
  /** 两队各自的帽子：[蓝队的作训帽, 橙队的头巾] */
  private headwear: THREE.Group[] = [];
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

    // ---- 躯干（队服）：腰带和腰包、衬衣、领口、胸前的口袋、背后的队标 ----
    this.body.add(this.upper);
    this.upper.position.y = HIP;
    blob(this.upper, m.pants, [0, 0.0, 0], [0.215, 0.13, 0.145]);
    add(this.upper, new THREE.CylinderGeometry(0.212, 0.2, 0.09, 14), gearMat, [0, 0.085, 0], [1, 1, 0.7]);
    block(this.upper, buckleMat, [0.055, 0.045, 0.014], [0, 0.085, -0.147]);
    for (const x of [-0.165, 0.165]) block(this.upper, gearMat, [0.075, 0.09, 0.05], [x, 0.065, -0.085], [0, x > 0 ? -0.55 : 0.55, 0]);
    add(this.upper, new THREE.CylinderGeometry(0.25, 0.2, 0.4, 14), m.shirt, [0, 0.31, 0], [1, 1, 0.64]);
    blob(this.upper, m.shirt, [0, 0.51, 0], [0.25, 0.085, 0.16]);
    for (const x of [-0.25, 0.25]) blob(this.upper, m.shirt, [x, 0.49, 0], [0.1, 0.1, 0.105]);
    add(this.upper, new THREE.TorusGeometry(0.066, 0.02, 6, 14), m.pants, [0, 0.565, 0], undefined, [Math.PI / 2, 0, 0]);
    for (const x of [-0.1, 0.1]) {
      block(this.upper, m.pants, [0.085, 0.07, 0.014], [x, 0.4, -0.15]);
      block(this.upper, m.pants, [0.09, 0.02, 0.018], [x, 0.44, -0.152]);
    }
    block(this.upper, m.accent, [0.13, 0.05, 0.014], [0, 0.43, 0.153]);
    limb(this.upper, skinMat, [0, 0.54, 0], [0, 0.62, 0], 0.058);

    // ---- 防弹衣（买了才穿）：插板背心、肩带、弹匣包、侧包、电台、背上的水袋包、胸前的队标 ----
    this.upper.add(this.vest);
    add(this.vest, new THREE.CylinderGeometry(0.266, 0.232, 0.33, 14), m.vest, [0, 0.33, 0], [1, 1, 0.74]);
    block(this.vest, m.vest, [0.3, 0.27, 0.05], [0, 0.36, -0.178]);
    block(this.vest, m.vest, [0.3, 0.29, 0.05], [0, 0.35, 0.178]);
    for (const x of [-0.125, 0.125]) {
      block(this.vest, m.vest, [0.075, 0.03, 0.27], [x, 0.592, 0]);
      block(this.vest, m.vest, [0.075, 0.13, 0.03], [x, 0.54, -0.15], [-0.35, 0, 0]);
      block(this.vest, m.vest, [0.075, 0.13, 0.03], [x, 0.54, 0.15], [0.35, 0, 0]);
    }
    for (const x of [-0.1, 0, 0.1]) block(this.vest, gearMat, [0.085, 0.13, 0.05], [x, 0.25, -0.22]);
    for (const x of [-0.262, 0.262]) blob(this.vest, gearMat, [x, 0.27, 0], [0.045, 0.085, 0.1]);
    block(this.vest, gearMat, [0.045, 0.095, 0.04], [-0.125, 0.47, -0.2]);
    block(this.vest, gearMat, [0.24, 0.26, 0.09], [0, 0.34, 0.245]);
    blob(this.vest, gearMat, [0, 0.47, 0.245], [0.12, 0.05, 0.05]);
    block(this.vest, m.accent, [0.09, 0.05, 0.012], [0.08, 0.455, -0.206]);

    // ---- 头：脸（眼睛、鼻子、耳朵） ----
    this.upper.add(this.head);
    this.head.position.y = 0.6;
    blob(this.head, skinMat, [0, 0.12, 0], [0.104, 0.122, 0.11]);
    for (const x of [-0.105, 0.105]) blob(this.head, skinMat, [x, 0.112, 0.012], [0.018, 0.03, 0.022]);
    for (const x of [-0.041, 0.041]) blob(this.head, eyeMat, [x, 0.136, -0.099], [0.017, 0.011, 0.012]);
    blob(this.head, skinMat, [0, 0.106, -0.108], [0.017, 0.026, 0.021]);
    const dome = new THREE.SphereGeometry(1, 16, 9, 0, Math.PI * 2, 0, Math.PI * 0.55);

    // ---- 没买头盔：头发，加上本队的软帽。半球往后仰一点，露出额头和脸 ----
    this.head.add(this.bare);
    add(this.bare, dome, hairMat, [0, 0.128, 0.012], [0.109, 0.119, 0.117], [0.52, 0, 0]);
    // 蓝队：带帽檐的作训帽
    const cap = new THREE.Group();
    add(cap, new THREE.CylinderGeometry(0.109, 0.115, 0.07, 16), m.cap, [0, 0.213, 0.006]);
    blob(cap, m.cap, [0, 0.247, 0.006], [0.109, 0.022, 0.109]);
    blob(cap, m.cap, [0, 0.184, -0.128], [0.088, 0.012, 0.078]);
    block(cap, m.accent, [0.05, 0.03, 0.01], [0, 0.215, -0.111]);
    // 橙队：头巾，脑后打结垂下两条
    const wrap = new THREE.Group();
    add(wrap, dome, m.cap, [0, 0.136, 0.012], [0.115, 0.122, 0.123], [0.5, 0, 0]);
    blob(wrap, m.cap, [0.012, 0.128, 0.128], [0.03, 0.028, 0.026]);
    block(wrap, m.cap, [0.03, 0.1, 0.012], [0.04, 0.07, 0.15], [0.4, 0, 0.28]);
    block(wrap, m.cap, [0.028, 0.085, 0.012], [-0.005, 0.078, 0.152], [0.34, 0, -0.16]);
    this.bare.add(cap, wrap);
    this.headwear = [cap, wrap];

    // ---- 头盔（买了才戴）：盔体、盔沿、风镜、耳机和麦克风、两侧导轨、夜视仪座、脑后的队标 ----
    this.head.add(this.helmet);
    add(this.helmet, dome, m.helmet, [0, 0.146, 0.008], [0.128, 0.13, 0.138]);
    add(this.helmet, new THREE.TorusGeometry(1, 0.07, 6, 18), m.helmet, [0, 0.131, 0.008], [0.123, 0.133, 0.1], [Math.PI / 2, 0, 0]);
    add(this.helmet, new THREE.CylinderGeometry(0.109, 0.109, 0.045, 14, 1, true, Math.PI * 0.62, Math.PI * 0.76), visorMat, [0, 0.136, 0], [1, 1, 1.06]);
    for (const x of [-0.114, 0.114]) blob(this.helmet, gearMat, [x, 0.116, 0.012], [0.028, 0.05, 0.045]);
    block(this.helmet, gearMat, [0.012, 0.012, 0.07], [0.105, 0.08, -0.05], [0.4, 0, 0]);
    for (const x of [-0.13, 0.13]) block(this.helmet, gearMat, [0.012, 0.022, 0.1], [x, 0.19, 0.005]);
    block(this.helmet, gearMat, [0.05, 0.04, 0.022], [0, 0.222, -0.128], [-0.45, 0, 0]);
    block(this.helmet, m.accent, [0.065, 0.035, 0.008], [0, 0.2, 0.142], [-0.3, 0, 0]);

    // ---- 手臂：两套姿势，随武器切换 ----
    this.upper.add(this.arms);
    this.arms.position.set(0, 0.5, 0);
    this.arms.add(this.armsLong, this.armsShort);
    const arm = (g: THREE.Group, shoulder: V3, elbow: V3, hand: V3) => {
      limb(g, matsFor(0).shirt, shoulder, elbow, 0.074, 0.062);
      // 袖子卷到手肘：小臂露在外面
      limb(g, skinMat, elbow, hand, 0.058, 0.048);
      blob(g, matsFor(0).shirt, elbow, [0.066, 0.066, 0.066]);
      blob(g, gloveMat, hand, [0.054, 0.054, 0.06]);
      // 上臂一圈队伍颜色的臂章：穿了防弹衣、戴了头盔也认得出是哪一队
      const a = new THREE.Vector3(...shoulder), b = new THREE.Vector3(...elbow);
      const band = new THREE.Mesh(new THREE.CylinderGeometry(0.0745, 0.078, 0.055, 10), matsFor(0).accent);
      band.position.copy(a).lerp(b, 0.34);
      band.quaternion.setFromUnitVectors(UP, b.sub(a).normalize());
      g.add(band);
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
    this.setGear(false, false);
    this.headwear[1].visible = false;
  }

  /**
   * 身上的装备：防弹衣、头盔买了才穿戴在身上（护甲被打光，背心和头盔也就没了）；
   * 没有头盔时露出头发，戴本队的软帽。
   */
  setGear(armor: boolean, helmet: boolean) {
    this.vest.visible = armor;
    this.helmet.visible = helmet;
    this.bare.visible = !helmet;
  }

  setTeam(team: number) {
    if (team === this.team) return;
    this.team = team;
    const m = matsFor(team);
    this.body.traverse((o) => {
      const kind = o.userData.kind as Kind | undefined;
      if (kind) (o as THREE.Mesh).material = m[kind];
    });
    // 蓝队戴作训帽，橙队扎头巾
    this.headwear.forEach((g, i) => (g.visible = i === (team === 1 ? 1 : 0)));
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
