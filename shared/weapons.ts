// 武器与商店。时间单位为 tick（1/60 秒），角度单位为弧度。
// 武器 id 就是 WEAPONS 数组的下标，不要随意调整顺序（会影响网络协议）。

export type WeaponKind = 'rifle' | 'smg' | 'shotgun' | 'sniper' | 'pistol' | 'knife' | 'bomb' | 'grenade';
/** 外观与音效用的模型类型 */
export type WeaponModel =
  | 'rifle' | 'carbine' | 'smg' | 'shotgun' | 'sniper' | 'pistol' | 'deagle' | 'knife' | 'bomb'
  | 'he' | 'flash' | 'smoke' | 'incendiary';

export interface WeaponDef {
  name: string;
  kind: WeaponKind;
  model: WeaponModel;
  /** 装备栏位：0 主武器，1 副武器，2 近战，3 炸弹，4 高爆手雷，5 闪光弹，6 烟雾弹，7 燃烧弹 */
  slot: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
  price: number;
  killReward: number;
  damage: number;
  /** 每次射击的弹丸数（霰弹枪 > 1） */
  pellets: number;
  /** 两次射击的间隔（tick） */
  interval: number;
  auto: boolean;
  /** 弹匣容量；投掷物表示最多能带几颗（数量记在 ammo 里） */
  mag: number;
  reserve: number;
  /** 弹匣式：换弹总时长；逐发装填式：开始装填到装入第一发的时间 */
  reloadTicks: number;
  /** 逐发装填时每发的时间；0 表示弹匣式换弹 */
  shellTicks: number;
  deployTicks: number;
  range: number;
  /** 每 10 米的伤害衰减系数 */
  falloff: number;
  headMul: number;
  legMul: number;
  /** 打在护甲上时有多少伤害穿透 */
  armorPen: number;
  // ---- 精度（散布，弧度）：子弹落在以准星为中心、这么大半径的圆里，越靠中心越密 ----
  /** 站着不动时的散布（蹲下再乘 crouchMul） */
  spread: number;
  /** 开镜时的散布 */
  scopedSpread: number;
  /** 移动散布：速度超过最高速度的 34% 才开始变大（所以要急停再开枪），全速奔跑时加这么多 */
  spreadMove: number;
  /** 空中额外散布 */
  spreadAir: number;
  /** 每开一枪增加的散布：连射越打越散，停火后慢慢恢复 */
  spreadFire: number;
  /** 开火散布恢复到 10% 需要的秒数（蹲着快一些） */
  recovery: number;
  /** 霰弹的锥形散布 */
  pelletSpread: number;
  crouchMul: number;
  // ---- 后坐力 ----
  /**
   * 连射弹道（度）：按住不放时第 k 发子弹相对第一发的偏移 [向上, 向右]。
   * 每把枪的弹道是固定的（先往上爬，再左右摆），所以可以练压枪；停火后准星会回到原处。
   */
  pattern: readonly (readonly [number, number])[];
  /** 停火后，弹道走到第几发的进度每 tick 回落多少（回落前马上再打，会接着弹道后半段继续飘） */
  recoilRecover: number;
  /** 每一枪镜头的瞬间上跳（度），只影响画面，不影响弹道 */
  viewKick: number;
  speedMul: number;
  /** 各级开镜的垂直视野（度），空数组表示没有瞄准镜 */
  zoom: number[];
}

type V2 = readonly [number, number];

// ---- 连射弹道（度，[上, 右]）：第 k 发相对第一发的位置。参考 CS 的手感自己设计的形状 ----
/** 突击步枪：前 10 发几乎直线往上爬，然后先甩向左、再甩向右、最后小幅左右晃 */
const PAT_RIFLE: V2[] = [
  [0, 0], [0.35, 0.05], [1.0, 0.12], [2.0, 0.05], [3.2, -0.08], [4.5, 0.02], [5.7, 0.22], [6.7, 0.3], [7.5, 0.15], [8.1, -0.2],
  [8.5, -0.85], [8.8, -1.7], [9.0, -2.6], [9.15, -3.3], [9.3, -3.6], [9.4, -3.3], [9.5, -2.5], [9.6, -1.3], [9.7, 0], [9.8, 1.2],
  [9.9, 2.2], [10.0, 2.8], [10.1, 2.7], [10.2, 2.1], [10.3, 1.2], [10.35, 0.2], [10.4, -0.6], [10.5, -1.0], [10.55, -0.9], [10.6, -0.5],
];
/** 卡宾枪：爬得少一些、左右摆得小一些 */
const PAT_CARBINE: V2[] = [
  [0, 0], [0.3, 0], [0.85, 0.06], [1.6, 0.1], [2.4, 0.04], [3.1, -0.06], [3.7, -0.02], [4.2, 0.12], [4.6, 0.2], [4.95, 0.1],
  [5.2, -0.25], [5.4, -0.7], [5.55, -1.15], [5.65, -1.45], [5.75, -1.45], [5.85, -1.1], [5.95, -0.5], [6.05, 0.2], [6.15, 0.85], [6.25, 1.3],
  [6.3, 1.45], [6.35, 1.25], [6.4, 0.8], [6.45, 0.25], [6.5, -0.3], [6.55, -0.7], [6.6, -0.85], [6.65, -0.65], [6.7, -0.25], [6.75, 0.15],
];
/** 冲锋枪：射速快、后坐小，轻轻往上走、来回小幅摆动 */
const PAT_SMG: V2[] = [
  [0, 0], [0.2, 0.03], [0.55, 0.08], [1.0, 0.05], [1.45, -0.05], [1.85, -0.12], [2.2, -0.05], [2.5, 0.1], [2.75, 0.25], [2.95, 0.3],
  [3.1, 0.2], [3.2, -0.05], [3.3, -0.35], [3.4, -0.6], [3.45, -0.7], [3.5, -0.55], [3.55, -0.2], [3.6, 0.2], [3.65, 0.55], [3.7, 0.75],
  [3.75, 0.7], [3.8, 0.45], [3.82, 0.1], [3.85, -0.25], [3.88, -0.5], [3.9, -0.55], [3.92, -0.35], [3.95, 0], [3.98, 0.3], [4.0, 0.45],
];
const PAT_PISTOL: V2[] = [
  [0, 0], [1.0, 0.15], [2.1, -0.05], [3.1, 0.25], [4.0, -0.15], [4.8, 0.3], [5.5, -0.2], [6.1, 0.35], [6.6, -0.1], [7.0, 0.3], [7.4, -0.2], [7.7, 0.2],
];
const PAT_DEAGLE: V2[] = [[0, 0], [3.4, 0.45], [6.6, -0.3], [9.4, 0.7], [11.8, -0.2], [13.8, 0.6], [15.4, 0]];
const PAT_SHOTGUN: V2[] = [[0, 0], [2.6, 0.3], [5.0, -0.2], [7.2, 0.35], [9.2, -0.1], [11.0, 0.3], [12.6, -0.2], [14.0, 0.2]];
const PAT_SNIPER: V2[] = [[0, 0], [3.0, 0.15], [6.0, -0.1], [9.0, 0.1], [12.0, 0]];
const PAT_NONE: V2[] = [[0, 0]];

const base = {
  pellets: 1, shellTicks: 0, scopedSpread: 0, pelletSpread: 0, zoom: [] as number[],
  headMul: 4, legMul: 0.75, crouchMul: 0.8,
};
/** 不能开枪的东西（刀、炸弹、投掷物）共用的精度 / 后坐力参数 */
const noGun = {
  spread: 0, spreadMove: 0, spreadAir: 0, spreadFire: 0, recovery: 0.3, crouchMul: 1,
  pattern: PAT_NONE, recoilRecover: 1, viewKick: 0,
};

const grenade = {
  ...base, ...noGun, kind: 'grenade' as const, interval: 30, auto: false, reserve: 0, reloadTicks: 0, deployTicks: 26,
  falloff: 1, headMul: 1, legMul: 1, speedMul: 1,
};

export const KNIFE = 0;
export const DEFAULT_PISTOL = 1;
export const BOMB = 8;
export const HE = 9;
export const FLASH = 10;
export const SMOKE = 11;
export const INCENDIARY = 12;
/** 被油桶炸死时，击杀信息里的「武器」编号（不是真的武器，不在 WEAPONS 里） */
export const DRUM_KILL = -2;

/** 击杀信息、伤害报告里显示的武器名字 */
export function weaponName(id: number): string {
  return id === DRUM_KILL ? '油桶' : WEAPONS[id]?.name ?? '?';
}
/** 武器栏位数 */
export const SLOTS = 8;
export const SLOT_BOMB = 3;
/** 投掷物栏位（按 4 键在它们之间循环） */
export const GRENADE_SLOTS = [4, 5, 6, 7] as const;

export const WEAPONS: WeaponDef[] = [
  {
    ...base, name: '战术刀', kind: 'knife', model: 'knife', slot: 2, price: 0, killReward: 1500,
    damage: 55, interval: 30, auto: true, mag: 0, reserve: 0, reloadTicks: 0, deployTicks: 20,
    range: 1.9, falloff: 1, headMul: 1, legMul: 1, armorPen: 0.85,
    ...noGun, speedMul: 1.04,
  },
  {
    ...base, name: 'P-9 手枪', kind: 'pistol', model: 'pistol', slot: 1, price: 200, killReward: 300,
    damage: 28, interval: 9, auto: false, mag: 12, reserve: 48, reloadTicks: 130, deployTicks: 30,
    range: 150, falloff: 0.9, armorPen: 0.5,
    spread: 0.0055, spreadMove: 0.028, spreadAir: 0.12, spreadFire: 0.014, recovery: 0.3, crouchMul: 0.85,
    pattern: PAT_PISTOL, recoilRecover: 0.25, viewKick: 0.9, speedMul: 1,
  },
  {
    ...base, name: 'D-50 重型手枪', kind: 'pistol', model: 'deagle', slot: 1, price: 700, killReward: 300,
    damage: 52, interval: 15, auto: false, mag: 7, reserve: 35, reloadTicks: 130, deployTicks: 32,
    range: 200, falloff: 0.92, armorPen: 0.93,
    spread: 0.0045, spreadMove: 0.05, spreadAir: 0.18, spreadFire: 0.055, recovery: 0.55, crouchMul: 0.85,
    pattern: PAT_DEAGLE, recoilRecover: 0.12, viewKick: 2.6, speedMul: 1,
  },
  {
    ...base, name: 'V-10 冲锋枪', kind: 'smg', model: 'smg', slot: 0, price: 1250, killReward: 600,
    damage: 24, interval: 5, auto: true, mag: 30, reserve: 120, reloadTicks: 140, deployTicks: 40,
    range: 150, falloff: 0.85, armorPen: 0.6,
    spread: 0.007, spreadMove: 0.035, spreadAir: 0.14, spreadFire: 0.0035, recovery: 0.3, crouchMul: 0.8,
    pattern: PAT_SMG, recoilRecover: 0.5, viewKick: 0.45, speedMul: 0.97,
  },
  {
    ...base, name: 'S-12 霰弹枪', kind: 'shotgun', model: 'shotgun', slot: 0, price: 1200, killReward: 900,
    damage: 20, pellets: 9, interval: 52, auto: false, mag: 8, reserve: 32,
    reloadTicks: 36, shellTicks: 30, deployTicks: 40,
    range: 50, falloff: 0.55, headMul: 3, armorPen: 0.5,
    spread: 0.009, spreadMove: 0.03, spreadAir: 0.1, spreadFire: 0, recovery: 0.4, pelletSpread: 0.055, crouchMul: 1,
    pattern: PAT_SHOTGUN, recoilRecover: 0.15, viewKick: 2.8, speedMul: 0.92,
  },
  {
    ...base, name: 'R-7 突击步枪', kind: 'rifle', model: 'rifle', slot: 0, price: 2700, killReward: 300,
    damage: 34, interval: 6, auto: true, mag: 30, reserve: 90, reloadTicks: 150, deployTicks: 45,
    range: 250, falloff: 0.97, armorPen: 0.78,
    spread: 0.0045, spreadMove: 0.14, spreadAir: 0.2, spreadFire: 0.0075, recovery: 0.4, crouchMul: 0.75,
    pattern: PAT_RIFLE, recoilRecover: 0.35, viewKick: 0.75, speedMul: 0.88,
  },
  {
    ...base, name: 'A-3 卡宾枪', kind: 'rifle', model: 'carbine', slot: 0, price: 3100, killReward: 300,
    damage: 29, interval: 6, auto: true, mag: 30, reserve: 90, reloadTicks: 135, deployTicks: 42,
    range: 250, falloff: 0.97, armorPen: 0.7,
    spread: 0.0038, spreadMove: 0.12, spreadAir: 0.18, spreadFire: 0.0065, recovery: 0.36, crouchMul: 0.75,
    pattern: PAT_CARBINE, recoilRecover: 0.4, viewKick: 0.55, speedMul: 0.9,
  },
  {
    ...base, name: 'L-95 狙击步枪', kind: 'sniper', model: 'sniper', slot: 0, price: 4750, killReward: 100,
    damage: 115, interval: 88, auto: false, mag: 5, reserve: 20, reloadTicks: 210, deployTicks: 60,
    range: 400, falloff: 0.99, armorPen: 0.97,
    spread: 0.09, scopedSpread: 0.0006, spreadMove: 0.22, spreadAir: 0.4, spreadFire: 0, recovery: 0.5, crouchMul: 0.9,
    pattern: PAT_SNIPER, recoilRecover: 0.1, viewKick: 3.2, speedMul: 0.82,
    zoom: [32, 10],
  },
  {
    // 炸弹：不能开火，拿在手里按住开火键在炸弹点安放
    ...base, name: '炸弹', kind: 'bomb', model: 'bomb', slot: 3, price: 0, killReward: 0,
    damage: 0, interval: 30, auto: false, mag: 0, reserve: 0, reloadTicks: 0, deployTicks: 30,
    range: 0, falloff: 1, headMul: 1, legMul: 1, armorPen: 0.6,
    ...noGun, speedMul: 1,
  },
  // ---- 投掷物：按住开火键拉环，松开扔出（左键远投，右键近抛，一起按是中距离） ----
  {
    // damage 为爆炸中心伤害，range 为爆炸半径
    ...grenade, name: '高爆手雷', model: 'he', slot: 4, price: 300, killReward: 300,
    damage: 98, mag: 1, range: 7, armorPen: 0.57,
  },
  {
    // range 为致盲的最远距离
    ...grenade, name: '闪光弹', model: 'flash', slot: 5, price: 200, killReward: 0,
    damage: 0, mag: 2, range: 28, armorPen: 1,
  },
  {
    // range 为烟雾半径
    ...grenade, name: '烟雾弹', model: 'smoke', slot: 6, price: 300, killReward: 0,
    damage: 0, mag: 1, range: 4.2, armorPen: 1,
  },
  {
    // 落地就烧起来：damage 为站在火里每秒受到的伤害（不受护甲影响），range 为火焰的半径
    ...grenade, name: '燃烧弹', model: 'incendiary', slot: 7, price: 500, killReward: 300,
    damage: 40, mag: 1, range: 3.2, armorPen: 1,
  },
];

export type ShopItem =
  | { kind: 'weapon'; weapon: number; price: number; name: string; cat: string }
  | { kind: 'grenade'; weapon: number; price: number; name: string; cat: string }
  | { kind: 'kevlar'; price: number; name: string; cat: string }
  | { kind: 'helmet'; price: number; name: string; cat: string }
  | { kind: 'kit'; price: number; name: string; cat: string };

/** 商店列表。下标是网络协议的一部分（购买时发的就是下标），只能往后面加 */
export const SHOP: ShopItem[] = [
  ...[1, 2, 3, 4, 5, 6, 7].map((i): ShopItem => ({
    kind: 'weapon',
    weapon: i,
    price: WEAPONS[i].price,
    name: WEAPONS[i].name,
    cat: { pistol: '手枪', smg: '冲锋枪', shotgun: '霰弹枪', rifle: '步枪', sniper: '狙击枪', knife: '', bomb: '', grenade: '' }[WEAPONS[i].kind],
  })),
  { kind: 'kevlar', price: 650, name: '防弹衣', cat: '装备' },
  { kind: 'helmet', price: 1000, name: '防弹衣 + 头盔', cat: '装备' },
  { kind: 'kit', price: 400, name: '拆弹器', cat: '装备' },
  ...[HE, FLASH, SMOKE, INCENDIARY].map((i): ShopItem => ({
    kind: 'grenade', weapon: i, price: WEAPONS[i].price, name: WEAPONS[i].name, cat: '投掷物',
  })),
];
/** 拆弹器在 SHOP 里的下标 */
export const SHOP_KIT = 9;
/** 已有满护甲时，单买头盔的价格 */
export const HELMET_ONLY_PRICE = 350;

const DEG = Math.PI / 180;

/** 弹道第 i 发到第 i+1 发之间的增量（度）；超出弹道表的部分在最后 10 发的增量里循环 */
function patternStep(pat: readonly V2[], i: number): V2 {
  const n = pat.length;
  if (n < 2) return [0, 0];
  if (i + 1 >= n) {
    const loop = Math.min(10, n - 1);
    i = n - 1 - loop + ((i - (n - 1 - loop)) % loop);
  }
  const a = pat[i], b = pat[i + 1];
  return [b[0] - a[0], b[1] - a[1]];
}

/**
 * 开一枪之后准星被顶开的角度增量 [俯仰, 偏航]（弧度）。
 * idx 是当前走到弹道第几发（停火后会回落成小数，取相邻两步之间的插值）。
 * 向右偏对应偏航角变小，所以右偏取负号。
 */
export function recoilKick(w: WeaponDef, idx: number): [number, number] {
  const i = Math.max(0, Math.floor(idx));
  const f = Math.max(0, idx - i);
  const a = patternStep(w.pattern, i);
  const b = f > 0 ? patternStep(w.pattern, i + 1) : a;
  const up = a[0] + (b[0] - a[0]) * f;
  const right = a[1] + (b[1] - a[1]) * f;
  return [up * DEG, -right * DEG];
}
