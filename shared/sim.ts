// 玩家模拟：移动、碰撞、蹲伏、武器、购买、安放 / 拆除炸弹。
// 这是客户端预测与服务端权威计算共用的同一份代码；同样的输入序列必须得到同样的结果，
// 因此这里不能使用 Math.random 或任何依赖本地时间的东西。
import {
  BTN, DEFUSE_KIT_TICKS, DEFUSE_RANGE, DEFUSE_TICKS, PHYS, PLANT_TICKS, SIDE_DEFEND, START_MONEY, TICK_DT,
} from './constants';
import { MAP, bombSiteAt, type SpawnPoint, type Vec3 } from './map';
import { overlapsAny, sweepAxis } from './physics';
import { NADE } from './grenade';
import { DEFAULT_PISTOL, HELMET_ONLY_PRICE, KNIFE, SHOP, SLOT_BOMB, SLOTS, WEAPONS, recoilKick, type WeaponDef } from './weapons';

export interface PlayerState {
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  yaw: number; pitch: number;
  onGround: boolean;
  crouch: boolean;
  jumpHeld: boolean;

  // 以下几项由服务器根据回合状态设置
  /** 阵营：0 进攻方（西侧出生和购买），1 防守方（东侧） */
  side: number;
  /** 回合开始的冻结时间：不能移动和开火 */
  frozen: boolean;
  /** 当前是否处于购买时间 */
  canBuy: boolean;
  /** 现在能否安放炸弹（回合进行中且还没有安放） */
  canPlant: boolean;
  /** 已安放、可以拆除的炸弹位置（只对防守方设置） */
  defuseAt: Vec3 | null;

  money: number;
  armor: number;
  helmet: boolean;
  /** 拆弹器 */
  kit: boolean;

  /** 每个栏位的武器 id，-1 为空：0 主武器 1 副武器 2 刀 3 炸弹 4 高爆手雷 5 闪光弹 6 烟雾弹 */
  inv: number[];
  slot: number;
  ammo: number[];
  reserve: number[];

  cooldown: number;
  reload: number;
  /** 弹道走到了第几发（连射时每枪 +1，停火后回落，可以是小数） */
  recoil: number;
  /**
   * 后坐力把准星顶开的角度（弧度）：子弹实际朝 (pitch + punchP, yaw + punchY) 飞。
   * 画面只跟着动其中的 VIEW_RECOIL_TRACK，所以连射时子弹会打在准星上方，要往下压枪。
   * 中弹时服务器也会往这里加一点（被打得一抖）。
   */
  punchP: number;
  punchY: number;
  /** 连射累积的额外散布（弧度），停火后按武器的 recovery 恢复 */
  bloom: number;
  sinceShot: number;
  shots: number;
  fireHeld: boolean;
  altHeld: boolean;
  dropHeld: boolean;
  /** 开镜等级，0 为未开镜 */
  zoom: number;
  /** 狙击枪开火后自动退镜，拉栓完成后恢复到这个等级 */
  rezoom: number;
  /** 安放 / 拆除炸弹已经进行了多少 tick，0 表示没在进行；进行中不能移动 */
  plant: number;
  defuse: number;
  /** 投掷物已经拉环（按住开火键）：按位 1 左键 2 右键，0 表示没拉环 */
  pin: number;
}

/** 一个 tick 的输入 */
export interface InputCmd {
  seq: number;
  /** 按键位，见 BTN */
  b: number;
  yaw: number;
  pitch: number;
  /** 想要使用的栏位 */
  w: number;
  /** 本 tick 要购买的商品（SHOP 下标），-1 表示不买 */
  buy: number;
  /** 客户端此刻看到的其他玩家所处的服务器 tick（用于延迟补偿） */
  rt: number;
  /** 生命编号，防止上一条命的输入作用到新出生的角色 */
  l: number;
}

export type SimEvent =
  | { type: 'shot'; weapon: number; o: Vec3; d: Vec3[] }
  | { type: 'jump' }
  | { type: 'land'; speed: number }
  | { type: 'reload'; weapon: number }
  | { type: 'shell' }
  | { type: 'switch'; slot: number; weapon: number }
  | { type: 'dry' }
  | { type: 'zoom'; level: number }
  | { type: 'drop'; weapon: number; ammo: number; reserve: number }
  | { type: 'buy'; item: number }
  | { type: 'buyfail'; reason: string }
  | { type: 'plantstart' }
  | { type: 'plantfail'; reason: string }
  | { type: 'planted'; site: number; pos: Vec3 }
  | { type: 'defusestart'; kit: boolean }
  | { type: 'defused' }
  | { type: 'pin' }
  /** 扔出投掷物：o 出手位置，v 初速度 */
  | { type: 'throw'; weapon: number; o: Vec3; v: Vec3 }
  /** 蹲跳收腿、上下台阶造成的瞬时高度变化（客户端用来平滑镜头） */
  | { type: 'shift'; dy: number };

export function createPlayerState(sp: SpawnPoint, side: number, money = START_MONEY): PlayerState {
  const s: PlayerState = {
    x: sp.x, y: sp.y, z: sp.z,
    vx: 0, vy: 0, vz: 0,
    yaw: sp.yaw, pitch: 0,
    onGround: true, crouch: false, jumpHeld: false,
    side, frozen: false, canBuy: false, canPlant: false, defuseAt: null,
    money, armor: 0, helmet: false, kit: false,
    inv: new Array(SLOTS).fill(-1), slot: 1, ammo: new Array(SLOTS).fill(0), reserve: new Array(SLOTS).fill(0),
    cooldown: 0, reload: 0, recoil: 0, punchP: 0, punchY: 0, bloom: 0, sinceShot: 1000, shots: 0,
    fireHeld: false, altHeld: false, dropHeld: false, zoom: 0, rezoom: 0,
    plant: 0, defuse: 0, pin: 0,
  };
  giveWeapon(s, KNIFE);
  giveWeapon(s, DEFAULT_PISTOL);
  return s;
}

/** 把武器放进对应栏位，弹药装满 */
export function giveWeapon(s: PlayerState, id: number) {
  const w = WEAPONS[id];
  s.inv[w.slot] = id;
  s.ammo[w.slot] = w.mag;
  s.reserve[w.slot] = w.reserve;
}

export function copyPlayerState(s: PlayerState): PlayerState {
  return {
    x: s.x, y: s.y, z: s.z,
    vx: s.vx, vy: s.vy, vz: s.vz,
    yaw: s.yaw, pitch: s.pitch,
    onGround: s.onGround, crouch: s.crouch, jumpHeld: s.jumpHeld,
    side: s.side, frozen: s.frozen, canBuy: s.canBuy, canPlant: s.canPlant,
    defuseAt: s.defuseAt ? [s.defuseAt[0], s.defuseAt[1], s.defuseAt[2]] : null,
    money: s.money, armor: s.armor, helmet: s.helmet, kit: s.kit,
    inv: s.inv.slice(), slot: s.slot, ammo: s.ammo.slice(), reserve: s.reserve.slice(),
    cooldown: s.cooldown, reload: s.reload, recoil: s.recoil,
    // 旧版本服务器发来的状态里没有这几项：按 0 处理，免得算出 NaN 把画面弄坏
    punchP: s.punchP ?? 0, punchY: s.punchY ?? 0, bloom: s.bloom ?? 0,
    sinceShot: s.sinceShot, shots: s.shots,
    fireHeld: s.fireHeld, altHeld: s.altHeld, dropHeld: s.dropHeld,
    zoom: s.zoom, rezoom: s.rezoom,
    plant: s.plant, defuse: s.defuse, pin: s.pin,
  };
}

export function curWeapon(s: PlayerState): WeaponDef {
  return WEAPONS[s.inv[s.slot]] ?? WEAPONS[KNIFE];
}

export function eyeHeight(crouch: boolean): number {
  return crouch ? PHYS.crouchEye : PHYS.standEye;
}

export function aimDir(yaw: number, pitch: number): Vec3 {
  const cp = Math.cos(pitch);
  return [-Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp];
}

export function inBuyZone(s: PlayerState): boolean {
  const z = MAP.buyZones[s.side];
  return !!z && s.x >= z.minX && s.x <= z.maxX && s.z >= z.minZ && s.z <= z.maxZ;
}

// ---- 后坐力与精度（参照 CS 的规则） ----
/** 画面跟随后坐力的比例：子弹按完整的后坐力飞，镜头只跟着上去这么多 */
export const VIEW_RECOIL_TRACK = 0.45;
/** 速度低于最高速度的这个比例时没有移动散布（急停之后就能打准） */
export const MOVE_ACCURATE = 0.34;
const MOVE_FULL = 0.95;
/** 开枪后这么多 tick 内后坐力不回落（连射时一直累积）；之后准星快速回到原处 */
const RECOIL_HOLD = 8;
/** 准星回位：每 tick 先按比例缩小，再减去一个固定角度 */
const PUNCH_EXP = Math.exp(-7 * TICK_DT);
const PUNCH_LIN = 0.55 * TICK_DT;
const BLOOM_MAX = 0.12;

/** 当前的射击散布（弧度），也用于准星张开的大小 */
export function computeSpread(s: PlayerState): number {
  const w = curWeapon(s);
  let sp = s.zoom > 0 ? w.scopedSpread : w.spread;
  if (s.onGround && s.crouch) sp *= w.crouchMul;
  const max = PHYS.runSpeed * w.speedMul;
  const mv = (Math.hypot(s.vx, s.vz) / max - MOVE_ACCURATE) / (MOVE_FULL - MOVE_ACCURATE);
  if (mv > 0) sp += w.spreadMove * Math.min(1, mv);
  if (!s.onGround) sp += w.spreadAir;
  return sp + s.bloom;
}

/** 每 tick 的后坐力回位和散布恢复 */
function recoverAim(s: PlayerState, w: WeaponDef) {
  if (s.sinceShot > Math.min(w.interval + 1, RECOIL_HOLD)) {
    const p = Math.hypot(s.punchP, s.punchY);
    if (p > 0) {
      const m = p * PUNCH_EXP - PUNCH_LIN;
      if (m <= 1e-6) {
        s.punchP = 0;
        s.punchY = 0;
      } else {
        s.punchP *= m / p;
        s.punchY *= m / p;
      }
    }
    if (s.recoil > 0) s.recoil = Math.max(0, s.recoil - w.recoilRecover);
  }
  if (s.bloom > 0) {
    // recovery 秒后剩 10%；蹲着恢复得快一些
    const ticks = Math.max(1, w.recovery * (s.crouch ? 0.75 : 1) / TICK_DT);
    s.bloom *= Math.pow(0.1, 1 / ticks);
    if (s.bloom < 1e-5) s.bloom = 0;
  }
}

/** 确定性哈希，用于子弹散布（两端用同样的种子得到同样的弹道），返回 [0,1) */
function rand01(a: number, b: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul((b + 0x632be5ab) | 0, 0xc2b2ae35);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

/**
 * 在 (yaw, pitch) 方向周围的圆锥内取一个方向。
 * center 为 true 时偏离角和随机数成正比（越靠中心越密，和 CS 一样），否则在圆锥里均匀分布。
 */
function coneDir(yaw: number, pitch: number, cone: number, r1: number, r2: number, center = false): Vec3 {
  const f = aimDir(yaw, pitch);
  if (cone <= 0) return f;
  const a = Math.tan(cone * (center ? r1 : Math.sqrt(r1)));
  const th = r2 * Math.PI * 2;
  const rx = Math.cos(yaw), rz = -Math.sin(yaw);
  const sp = Math.sin(pitch), cp = Math.cos(pitch);
  const ux = Math.sin(yaw) * sp, uy = cp, uz = Math.cos(yaw) * sp;
  const c = Math.cos(th) * a, sn = Math.sin(th) * a;
  const dx = f[0] + rx * c + ux * sn;
  const dy = f[1] + uy * sn;
  const dz = f[2] + rz * c + uz * sn;
  const len = Math.hypot(dx, dy, dz);
  return [dx / len, dy / len, dz / len];
}

// ---- 碰撞辅助 ----
const pmin = [0, 0, 0];
const pmax = [0, 0, 0];
function setBox(x: number, y: number, z: number, h: number) {
  const hw = PHYS.halfWidth;
  pmin[0] = x - hw; pmin[1] = y; pmin[2] = z - hw;
  pmax[0] = x + hw; pmax[1] = y + h; pmax[2] = z + hw;
}
function sweep(s: PlayerState, h: number, axis: number, d: number): number {
  setBox(s.x, s.y, s.z, h);
  return sweepAxis(MAP.boxes, pmin, pmax, axis, d);
}
function fits(x: number, y: number, z: number, h: number): boolean {
  setBox(x, y, z, h);
  return !overlapsAny(MAP.boxes, pmin, pmax);
}

function accelerate(s: PlayerState, wx: number, wz: number, wishSpeed: number, accel: number, cap: number) {
  const cur = s.vx * wx + s.vz * wz;
  const add = cap - cur;
  if (add <= 0) return;
  let acc = accel * TICK_DT * wishSpeed;
  if (acc > add) acc = add;
  s.vx += acc * wx;
  s.vz += acc * wz;
}

/** 水平移动；在地面上被挡住时尝试自动迈上台阶 */
function moveHorizontal(s: PlayerState, h: number, dx: number, dz: number, ev: SimEvent[] | null) {
  if (dx === 0 && dz === 0) return;
  const x0 = s.x, y0 = s.y, z0 = s.z;
  const ax = sweep(s, h, 0, dx);
  s.x += ax;
  const az = sweep(s, h, 2, dz);
  s.z += az;
  let bx = ax !== dx;
  let bz = az !== dz;

  if ((bx || bz) && s.onGround) {
    const px = s.x, pz = s.z;
    s.x = x0; s.z = z0;
    const up = sweep(s, h, 1, PHYS.stepHeight);
    s.y += up;
    const sx = sweep(s, h, 0, dx);
    s.x += sx;
    const sz = sweep(s, h, 2, dz);
    s.z += sz;
    const down = sweep(s, h, 1, -up);
    s.y += down;
    const dPlain = (px - x0) ** 2 + (pz - z0) ** 2;
    const dStep = (s.x - x0) ** 2 + (s.z - z0) ** 2;
    if (dStep > dPlain + 1e-10) {
      bx = sx !== dx;
      bz = sz !== dz;
      const dy = s.y - y0;
      if (Math.abs(dy) > 1e-4) ev?.push({ type: 'shift', dy });
    } else {
      s.x = px; s.y = y0; s.z = pz;
    }
  }
  if (bx) s.vx = 0;
  if (bz) s.vz = 0;
}

// ---- 武器辅助 ----

/** 是否站在可以拆除的炸弹旁边 */
export function canDefuseHere(s: PlayerState): boolean {
  const d = s.defuseAt;
  return !!d && s.onGround && !s.frozen &&
    (s.x - d[0]) ** 2 + (s.z - d[2]) ** 2 <= DEFUSE_RANGE * DEFUSE_RANGE && Math.abs(s.y - d[1]) < 1.5;
}

/** 当前位置不能安放炸弹的原因，可以安放时返回空字符串 */
export function plantBlocker(s: PlayerState): string {
  if (!s.canPlant) return '现在不能安放炸弹';
  if (bombSiteAt(s.x, s.z) < 0) return '只能在 A 点或 B 点安放炸弹';
  if (!s.onGround) return '要站在地面上才能安放';
  return '';
}

function switchSlot(s: PlayerState, slot: number, ev: SimEvent[] | null) {
  s.slot = slot;
  s.reload = 0;
  s.recoil = 0;
  s.bloom = 0;
  s.zoom = 0;
  s.rezoom = 0;
  s.plant = 0;
  s.pin = 0;
  s.cooldown = WEAPONS[s.inv[slot]].deployTicks;
  ev?.push({ type: 'switch', slot, weapon: s.inv[slot] });
}

function bestSlot(s: PlayerState): number {
  return s.inv[0] >= 0 ? 0 : s.inv[1] >= 0 ? 1 : 2;
}

function tryDrop(s: PlayerState, ev: SimEvent[] | null) {
  const slot = s.slot;
  // 刀和投掷物不能丢
  if (slot === 2 || slot > SLOT_BOMB || s.inv[slot] < 0) return;
  ev?.push({ type: 'drop', weapon: s.inv[slot], ammo: s.ammo[slot], reserve: s.reserve[slot] });
  s.inv[slot] = -1;
  s.ammo[slot] = 0;
  s.reserve[slot] = 0;
  switchSlot(s, bestSlot(s), ev);
}

function tryBuy(s: PlayerState, idx: number, ev: SimEvent[] | null) {
  const item = SHOP[idx];
  if (!item) return;
  const fail = (reason: string) => ev?.push({ type: 'buyfail', reason });
  if (!s.canBuy) return fail('购买时间已结束');
  if (!inBuyZone(s)) return fail('不在购买区内');

  if (item.kind === 'weapon') {
    const def = WEAPONS[item.weapon];
    const slot = def.slot;
    if (s.inv[slot] === item.weapon) return fail('已经有这把武器了');
    if (s.money < item.price) return fail('金钱不足');
    s.money -= item.price;
    const old = s.inv[slot];
    if (old >= 0) ev?.push({ type: 'drop', weapon: old, ammo: s.ammo[slot], reserve: s.reserve[slot] });
    giveWeapon(s, item.weapon);
    if (s.slot === slot) {
      // 替换了手里的武器
      s.reload = 0; s.recoil = 0; s.bloom = 0; s.zoom = 0; s.rezoom = 0;
      s.cooldown = def.deployTicks;
      ev?.push({ type: 'switch', slot, weapon: item.weapon });
    }
  } else if (item.kind === 'grenade') {
    const def = WEAPONS[item.weapon];
    const slot = def.slot;
    if (s.inv[slot] === item.weapon && s.ammo[slot] >= def.mag) return fail(def.mag > 1 ? `最多带 ${def.mag} 颗` : '已经带着一颗了');
    if (s.money < item.price) return fail('金钱不足');
    s.money -= item.price;
    if (s.inv[slot] !== item.weapon) {
      s.inv[slot] = item.weapon;
      s.ammo[slot] = 0;
      s.reserve[slot] = 0;
    }
    s.ammo[slot]++;
  } else if (item.kind === 'kevlar') {
    if (s.armor >= 100) return fail('护甲已满');
    if (s.money < item.price) return fail('金钱不足');
    s.money -= item.price;
    s.armor = 100;
  } else if (item.kind === 'helmet') {
    if (s.armor >= 100 && s.helmet) return fail('已经有护甲和头盔了');
    const price = s.armor >= 100 ? HELMET_ONLY_PRICE : item.price;
    if (s.money < price) return fail('金钱不足');
    s.money -= price;
    s.armor = 100;
    s.helmet = true;
  } else {
    if (s.side !== SIDE_DEFEND) return fail('只有防守方需要拆弹器');
    if (s.kit) return fail('已经有拆弹器了');
    if (s.money < item.price) return fail('金钱不足');
    s.money -= item.price;
    s.kit = true;
  }
  ev?.push({ type: 'buy', item: idx });
}

/** 手里拿着炸弹时按住开火键：在炸弹点内站定 3 秒完成安放 */
function plantStep(s: PlayerState, fire: boolean, ev: SimEvent[] | null) {
  if (!fire || s.cooldown > 0) {
    s.plant = 0;
    return;
  }
  const why = plantBlocker(s);
  if (why) {
    if (!s.fireHeld) ev?.push({ type: 'plantfail', reason: why });
    s.plant = 0;
    return;
  }
  if (s.plant === 0) ev?.push({ type: 'plantstart' });
  s.plant++;
  if (s.plant >= PLANT_TICKS) {
    s.plant = 0;
    s.inv[SLOT_BOMB] = -1;
    ev?.push({ type: 'planted', site: bombSiteAt(s.x, s.z), pos: [s.x, s.y, s.z] });
    switchSlot(s, bestSlot(s), ev);
  }
}

/**
 * 手里拿着投掷物：按住左键 / 右键拉环，全部松开时扔出去。
 * 左键远投，右键近抛，两个一起按是中等距离。
 */
function grenadeStep(s: PlayerState, fire: boolean, alt: boolean, ev: SimEvent[] | null) {
  const i = s.slot;
  const can = !s.frozen && s.defuse === 0;
  const held = (fire ? 1 : 0) | (alt ? 2 : 0);
  if (s.pin === 0) {
    // 要重新按下才拉环（免得上一把枪按着的开火键直接把雷扔了）
    if (can && held && !s.fireHeld && s.cooldown === 0 && s.ammo[i] > 0) {
      s.pin = held;
      ev?.push({ type: 'pin' });
    }
    return;
  }
  if (!can) {
    s.pin = 0;
    return;
  }
  if (held) {
    s.pin |= held;
    return;
  }
  const strength = s.pin === 1 ? 1 : s.pin === 2 ? 0.42 : 0.7;
  s.pin = 0;
  // 出手角度比视线高一点（平视时最多，越往上 / 往下看越少）
  const d = aimDir(s.yaw, s.pitch + (Math.PI / 2 - Math.abs(s.pitch)) * 0.11);
  const sp = NADE.speed * strength;
  const id = s.inv[i];
  ev?.push({
    type: 'throw', weapon: id,
    o: [s.x + d[0] * 0.2, s.y + eyeHeight(s.crouch) - 0.12, s.z + d[2] * 0.2],
    v: [d[0] * sp + s.vx * 0.8, d[1] * sp + s.vy * 0.5, d[2] * sp + s.vz * 0.8],
  });
  s.ammo[i]--;
  if (s.ammo[i] <= 0) {
    s.ammo[i] = 0;
    s.inv[i] = -1;
    switchSlot(s, bestSlot(s), ev);
  } else {
    s.cooldown = WEAPONS[id].interval;
  }
}

function startReload(s: PlayerState, w: WeaponDef, ev: SimEvent[] | null) {
  s.reload = w.reloadTicks;
  s.zoom = 0;
  s.rezoom = 0;
  ev?.push({ type: 'reload', weapon: s.inv[s.slot] });
}

/** 换弹计时走完一段 */
function finishReloadStep(s: PlayerState, w: WeaponDef, ev: SimEvent[] | null) {
  const i = s.slot;
  if (w.shellTicks > 0) {
    if (s.ammo[i] < w.mag && s.reserve[i] > 0) {
      s.ammo[i]++;
      s.reserve[i]--;
      ev?.push({ type: 'shell' });
    }
    if (s.ammo[i] < w.mag && s.reserve[i] > 0) s.reload = w.shellTicks;
  } else {
    const take = Math.min(w.mag - s.ammo[i], s.reserve[i]);
    s.ammo[i] += take;
    s.reserve[i] -= take;
  }
}

function shoot(s: PlayerState, w: WeaponDef, seed: number, ev: SimEvent[] | null) {
  const spread = computeSpread(s);
  const pitch = s.pitch + s.punchP;
  const yaw = s.yaw + s.punchY;
  const k = s.shots * 32;
  const aim = coneDir(yaw, pitch, spread, rand01(seed, k), rand01(seed ^ 0x5bd1e995, k), true);
  const dirs: Vec3[] = [];
  if (w.pellets <= 1) {
    dirs.push(aim);
  } else {
    const ay = Math.atan2(-aim[0], -aim[2]);
    const ap = Math.asin(Math.max(-1, Math.min(1, aim[1])));
    for (let p = 0; p < w.pellets; p++) {
      dirs.push(coneDir(ay, ap, w.pelletSpread, rand01(seed, k + 1 + p), rand01(seed ^ 0x5bd1e995, k + 1 + p)));
    }
  }

  s.shots++;
  // 后坐力：按弹道表把准星往上（和左右）顶开一步；散布也变大一点
  const [kp, ky] = recoilKick(w, s.recoil);
  s.punchP += kp;
  s.punchY += ky;
  s.recoil += 1;
  s.bloom = Math.min(BLOOM_MAX, s.bloom + w.spreadFire);
  s.sinceShot = 0;
  s.cooldown = w.interval;
  if (s.zoom > 0) {
    s.rezoom = s.zoom;
    s.zoom = 0;
  }
  ev?.push({ type: 'shot', weapon: s.inv[s.slot], o: [s.x, s.y + eyeHeight(s.crouch), s.z], d: dirs });
}

/**
 * 推进一个 tick。
 * @param seed 散布随机种子（玩家 id）
 * @param ev 事件输出；客户端回放历史输入时传 null，避免重复播放音效
 */
export function stepPlayer(s: PlayerState, cmd: InputCmd, seed: number, ev: SimEvent[] | null): void {
  const b = cmd.b | 0;
  s.yaw = cmd.yaw;
  s.pitch = Math.max(-1.55, Math.min(1.55, cmd.pitch));

  // ---- 购买 / 丢弃 / 切枪 ----
  if (Number.isInteger(cmd.buy) && cmd.buy >= 0) tryBuy(s, cmd.buy, ev);
  const dropBtn = (b & BTN.DROP) !== 0;
  if (dropBtn && !s.dropHeld) tryDrop(s, ev);
  s.dropHeld = dropBtn;
  if (cmd.w !== s.slot && Number.isInteger(cmd.w) && cmd.w >= 0 && cmd.w < SLOTS && s.inv[cmd.w] >= 0) {
    switchSlot(s, cmd.w, ev);
  }
  const w = curWeapon(s);

  // ---- 蹲伏（空中下蹲会收腿，能跳上更高的箱子） ----
  const diff = PHYS.standHeight - PHYS.crouchHeight;
  if (b & BTN.CROUCH) {
    if (!s.crouch) {
      s.crouch = true;
      if (!s.onGround) {
        s.y += diff;
        ev?.push({ type: 'shift', dy: diff });
      }
    }
  } else if (s.crouch) {
    if (s.onGround) {
      if (fits(s.x, s.y, s.z, PHYS.standHeight)) s.crouch = false;
    } else if (fits(s.x, s.y - diff, s.z, PHYS.standHeight)) {
      s.y -= diff;
      s.crouch = false;
      ev?.push({ type: 'shift', dy: -diff });
    } else if (fits(s.x, s.y, s.z, PHYS.standHeight)) {
      s.crouch = false;
    }
  }

  // ---- 移动意图（冻结时间、安放和拆除炸弹时不能移动） ----
  // 安放 / 拆除从按下的那个 tick 起就站定（武器冷却在本 tick 稍后才减 1，所以允许 1）
  const planting = w.kind === 'bomb' && (b & BTN.FIRE) !== 0 && !s.frozen && s.cooldown <= 1 && plantBlocker(s) === '';
  const busy = planting || ((b & BTN.USE) !== 0 && canDefuseHere(s));
  if (busy && s.onGround) {
    s.vx = 0;
    s.vz = 0;
  }
  const mb = s.frozen || busy ? 0 : b;
  const fwd = (mb & BTN.FWD ? 1 : 0) - (mb & BTN.BACK ? 1 : 0);
  const side = (mb & BTN.RIGHT ? 1 : 0) - (mb & BTN.LEFT ? 1 : 0);
  const sy = Math.sin(s.yaw), cy = Math.cos(s.yaw);
  let wx = -sy * fwd + cy * side;
  let wz = -cy * fwd - sy * side;
  const wl = Math.hypot(wx, wz);
  if (wl > 0) { wx /= wl; wz /= wl; }
  let maxSpeed: number = PHYS.runSpeed;
  if (s.crouch && s.onGround) maxSpeed = PHYS.crouchSpeed;
  else if (mb & BTN.WALK) maxSpeed = PHYS.walkSpeed;
  const wishSpeed = wl > 0 ? maxSpeed * w.speedMul * (s.zoom > 0 ? 0.75 : 1) : 0;

  // ---- 跳跃（需要重新按下） ----
  if (s.onGround && mb & BTN.JUMP && !s.jumpHeld) {
    s.vy = PHYS.jumpSpeed;
    s.onGround = false;
    ev?.push({ type: 'jump' });
  }
  s.jumpHeld = (b & BTN.JUMP) !== 0;

  // ---- 加速度 / 摩擦 / 重力 ----
  if (s.onGround) {
    const sp = Math.hypot(s.vx, s.vz);
    if (sp > 1e-4) {
      const drop = Math.max(sp, PHYS.stopSpeed) * PHYS.friction * TICK_DT;
      const k = Math.max(sp - drop, 0) / sp;
      s.vx *= k;
      s.vz *= k;
    } else {
      s.vx = 0;
      s.vz = 0;
    }
    accelerate(s, wx, wz, wishSpeed, PHYS.groundAccel, wishSpeed);
  } else {
    accelerate(s, wx, wz, wishSpeed, PHYS.airAccel, Math.min(wishSpeed, PHYS.airSpeedCap));
    s.vy -= PHYS.gravity * TICK_DT;
    if (s.vy < -PHYS.maxFall) s.vy = -PHYS.maxFall;
  }

  // ---- 位移与碰撞 ----
  const h = s.crouch ? PHYS.crouchHeight : PHYS.standHeight;
  if (!s.onGround) {
    const dy = s.vy * TICK_DT;
    const ay = sweep(s, h, 1, dy);
    s.y += ay;
    if (ay !== dy) {
      if (dy < 0) {
        ev?.push({ type: 'land', speed: -s.vy });
        s.onGround = true;
      }
      s.vy = 0;
    }
  }
  moveHorizontal(s, h, s.vx * TICK_DT, s.vz * TICK_DT, ev);
  if (s.onGround) {
    // 贴地：下台阶时跟着地面走，走出边缘则开始下落
    const d = sweep(s, h, 1, -PHYS.stepHeight);
    if (d > -PHYS.stepHeight) {
      s.y += d;
      if (d < -1e-4) ev?.push({ type: 'shift', dy: d });
    } else {
      s.onGround = false;
    }
  }

  // ---- 拆弹：防守方在炸弹旁按住 E ----
  if (b & BTN.USE && canDefuseHere(s)) {
    if (s.defuse === 0) {
      s.zoom = 0;
      s.rezoom = 0;
      ev?.push({ type: 'defusestart', kit: s.kit });
    }
    s.defuse++;
    if (s.defuse >= (s.kit ? DEFUSE_KIT_TICKS : DEFUSE_TICKS)) {
      s.defuse = 0;
      s.defuseAt = null;
      ev?.push({ type: 'defused' });
    }
  } else {
    s.defuse = 0;
  }

  // ---- 武器 ----
  const i = s.slot;
  if (s.cooldown > 0) {
    s.cooldown--;
    if (s.cooldown === 0 && s.rezoom > 0) {
      s.zoom = s.rezoom;
      s.rezoom = 0;
      ev?.push({ type: 'zoom', level: s.zoom });
    }
  }
  if (s.sinceShot < 10000) s.sinceShot++;
  recoverAim(s, w);
  if (s.reload > 0) {
    s.reload--;
    if (s.reload === 0) finishReloadStep(s, w, ev);
  }

  const alt = (b & BTN.ALT) !== 0;
  if (alt && !s.altHeld && w.zoom.length > 0 && s.reload === 0) {
    s.zoom = (s.zoom + 1) % (w.zoom.length + 1);
    s.rezoom = 0;
    ev?.push({ type: 'zoom', level: s.zoom });
  }
  s.altHeld = alt;

  const firePressed = (b & BTN.FIRE) !== 0;
  const fire = firePressed && !s.frozen && s.defuse === 0;
  if (w.kind === 'bomb') {
    plantStep(s, fire, ev);
    s.fireHeld = firePressed;
    return;
  }
  if (w.kind === 'grenade') {
    grenadeStep(s, firePressed, alt, ev);
    s.fireHeld = firePressed || alt;
    return;
  }
  const trigger = w.auto ? fire : fire && !s.fireHeld;
  // 逐发装填时按开火可以打断换弹
  if (trigger && s.reload > 0 && w.shellTicks > 0 && s.ammo[i] > 0) s.reload = 0;
  const canReload = w.mag > 0 && s.reload === 0 && s.ammo[i] < w.mag && s.reserve[i] > 0 && s.defuse === 0;
  if (canReload && (b & BTN.RELOAD || (s.ammo[i] === 0 && !firePressed && s.cooldown === 0))) {
    startReload(s, w, ev);
  } else if (trigger && s.cooldown === 0 && s.reload === 0) {
    if (w.mag === 0 || s.ammo[i] > 0) {
      if (w.mag > 0) s.ammo[i]--;
      shoot(s, w, seed, ev);
    } else if (!s.fireHeld) {
      if (canReload) startReload(s, w, ev);
      else ev?.push({ type: 'dry' });
    }
  }
  s.fireHeld = firePressed;
}
