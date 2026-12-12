// AI 队员：每个 tick 根据看到的情况生成一条和真人一样的输入（按键 + 视角），
// 交给同一份玩家模拟去执行，所以 AI 的移动、后坐力、换弹、购买规则和真人完全一样。
//
// 大致分三层：
//   1. 任务（duty / objective）：现在该去哪 —— 下包、守点、回防、补枪、搜点……
//   2. 赶路 / 站位（travel）：沿寻路结果跑过去；到了守点位置就架住一个方向，隔一阵换个位置
//   3. 交火（fight）：点射 → 横移 → 急停再打；换弹找掩体；打空了掏手枪
// 另外有一套投掷物逻辑：用和游戏里完全相同的弹道试算，找到能把雷扔到目标点的角度再出手。
import { BTN, DRUM, PHYS, PLANT_TICKS, SIDE_ATTACK, type GameMode, type Phase } from '../shared/constants';
import { NADE, blockedByWorld, createNade, fireReaches, nadeDone, segmentInSphere, stepNade } from '../shared/grenade';
import { MAP, bombSiteAt, type Vec3 } from '../shared/map';
import { MOVE_ACCURATE, aimDir, canDefuseHere, eyeHeight, inBuyZone, plantBlocker, type PlayerState } from '../shared/sim';
import { BOMB, FLASH, HE, INCENDIARY, SHOP, SLOT_BOMB, SMOKE, WEAPONS } from '../shared/weapons';
import { canWalk, findPath, groundAt, nearWall, randomPointIn, randomPointNear, type P2 } from './nav';

/** AI 眼里的另一个玩家 */
export interface BotSeen {
  id: number;
  team: number;
  x: number; y: number; z: number;
  crouch: boolean;
  /** 带着炸弹 */
  carrier: boolean;
}

/** 还在飞的投掷物 */
export interface BotNade {
  type: number;
  team: number;
  owner: number;
  /** 预计的引爆位置（烟雾弹是出手位置） */
  x: number; y: number; z: number;
  age: number;
}

/** 燃烧弹烧起来的一团火 */
export interface BotFire {
  x: number; y: number; z: number;
  r: number;
  team: number;
  owner: number;
  until: number;
  /** 从火焰中心上方多高算视线（见 fireReaches）；不写就是燃烧弹的默认值 */
  lift?: number;
}

/** 地图上的一个油桶 */
export interface BotDrum {
  x: number; y: number; z: number;
  /** 还没炸 */
  alive: boolean;
}

/** 队伍共享的敌情：谁在什么时候在哪被看到过 */
export interface Spot {
  x: number; y: number; z: number;
  tick: number;
  carrier: boolean;
}

/** 一支队伍的 AI 共用的「黑板」：互相报点、分配站位、协调投掷物 */
export interface TeamBoard {
  spots: Map<number, Spot>;
  /** 各自占的守点位置，免得挤在一起 */
  claims: Map<number, P2>;
  smokeAt: number;
  flashAt: number;
}

export const newBoard = (): TeamBoard => ({ spots: new Map(), claims: new Map(), smokeAt: -9999, flashAt: -9999 });

/** 每个 tick 由服务器提供的全局情况 */
export interface BotWorld {
  tick: number;
  phase: Phase;
  mode: GameMode;
  /** 本回合已经开打了多少 tick（不在回合中为 0） */
  liveFor: number;
  /** 已安放、还在计时的炸弹 */
  bomb: { x: number; y: number; z: number; explodeAt: number } | null;
  /** 掉在地上的炸弹 */
  bombDrop: Vec3 | null;
  /** 本回合进攻方打算去的炸弹点 */
  attackSite: number;
  smokes: { x: number; y: number; z: number; r: number }[];
  /** 还在烧的火（燃烧弹、油桶）：地面上半径 r 的圆；team / owner 是扔的人 */
  fires: BotFire[];
  /** 地图上的油桶 */
  drums: BotDrum[];
  /** 现在最远能看多远（米）：沙尘暴里看不远 */
  sight: number;
  nades: BotNade[];
  /** 所有活着的玩家 */
  players: BotSeen[];
  /** 按队伍下标 */
  boards: TeamBoard[];
}

export interface BotSelf {
  id: number;
  team: number;
  /** 在本队里排第几（按加入顺序），用来分配站位 */
  rank: number;
  life: number;
  hp: number;
  state: PlayerState;
  /** 被闪光弹闪到，什么都看不见 */
  blind: boolean;
}

export interface BotCmd {
  b: number;
  yaw: number;
  pitch: number;
  w: number;
  buy: number;
}

const shopOf = (pred: (it: (typeof SHOP)[number]) => boolean) => SHOP.findIndex(pred);
const BUY = {
  kevlar: shopOf((it) => it.kind === 'kevlar'),
  helmet: shopOf((it) => it.kind === 'helmet'),
  kit: shopOf((it) => it.kind === 'kit'),
  nade: (id: number) => shopOf((it) => it.kind === 'grenade' && it.weapon === id),
  weapon: (id: number) => shopOf((it) => it.kind === 'weapon' && it.weapon === id),
};
const DEAGLE = 2, SMG = 3, SHOTGUN = 4, RIFLE = 5, CARBINE = 6;
const SLOT_HE = WEAPONS[HE].slot, SLOT_FLASH = WEAPONS[FLASH].slot, SLOT_SMOKE = WEAPONS[SMOKE].slot;
const SLOT_FIRE = WEAPONS[INCENDIARY].slot;
const FIRE_R = WEAPONS[INCENDIARY].range;

/** 各种武器愿意开火的最远距离（米）：再远就先靠近 */
const REACH: Record<string, number> = {
  knife: 12, pistol: 20, deagle: 26, shotgun: 11, smg: 24, rifle: 33, carbine: 33, sniper: 70, bomb: 20, he: 20, flash: 20, smoke: 20,
};

const MOVE_KEYS = BTN.FWD | BTN.BACK | BTN.LEFT | BTN.RIGHT;
const TAU = Math.PI * 2;
const wrap = (a: number) => {
  a %= TAU;
  return a > Math.PI ? a - TAU : a < -Math.PI ? a + TAU : a;
};
const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const yawTo = (dx: number, dz: number) => Math.atan2(-dx, -dz);
/** 平面距离在 r 以内，而且在同一层（p 带着高度时）：桥上的人不算「到了」桥下的点 */
const reached = (p: P2, s: PlayerState, r: number) =>
  Math.hypot(p[0] - s.x, p[1] - s.z) < r && (p[2] === undefined || Math.abs(p[2] - s.y) < 1.5);
/** 炸弹点地面的高度 */
const siteY = (k: number) => MAP.bombSites[k]?.y ?? 0;
/** 炸弹点的标记位置（带高度） */
const siteMark = (k: number): P2 => [MAP.bombSites[k].mark[0], MAP.bombSites[k].mark[1], siteY(k)];

// ---------------------------------------------------------------- 难度

/**
 * AI 枪法的难度档位。第一个进房间的玩家在启动界面上选；
 * 没人选过时用启动参数 --difficulty=rookie / easy / normal / hard 指定的，默认 normal。
 */
export interface BotDifficulty {
  /** 启动界面上显示的名字和一句话说明 */
  name: string;
  desc: string;
  /** 个体水平的范围：反应、瞄准误差、点射间隔都除以它 */
  skill: [number, number];
  /** 瞄准误差的倍数（越大越不准） */
  aimError: number;
  /** 反应时间的倍数 */
  react: number;
  /** 转动枪口跟上目标的速度（越小越跟不上移动的人） */
  turn: number;
  /** 专打头的人的比例 */
  headHunters: number;
  /** 压枪能力的修正（负数 = 连射更容易打飘） */
  comp: number;
}

export const DIFFICULTY: Record<string, BotDifficulty> = {
  rookie: {
    name: '新手', desc: '反应慢，枪口跟不上人，连射基本打飘',
    skill: [0.5, 0.85], aimError: 4.2, react: 3, turn: 0.11, headHunters: 0, comp: -0.38,
  },
  easy: {
    name: '简单', desc: '反应偏慢，中远距离经常打不中',
    skill: [0.55, 0.95], aimError: 3.1, react: 2.3, turn: 0.14, headHunters: 0, comp: -0.3,
  },
  normal: {
    name: '普通', desc: '会失误的普通玩家，近距离有威胁',
    skill: [0.6, 1.05], aimError: 2.3, react: 1.8, turn: 0.17, headHunters: 0.04, comp: -0.22,
  },
  hard: {
    name: '困难', desc: '反应快、压枪稳，有人专打头',
    skill: [0.75, 1.3], aimError: 1, react: 1, turn: 0.28, headHunters: 0.25, comp: 0,
  },
};
/** 从易到难 */
export const DIFFICULTY_IDS = ['rookie', 'easy', 'normal', 'hard'] as const;

let diffId = 'normal';
let diff = DIFFICULTY[diffId];

/** 设置难度；只影响之后新加入的 AI。不认识的名字当作 normal */
export function setBotDifficulty(name: string): string {
  diffId = Object.hasOwn(DIFFICULTY, name) ? name : 'normal';
  diff = DIFFICULTY[diffId];
  return diffId;
}

/** 当前的难度档位 */
export const botDifficulty = (): string => diffId;

// ---------------------------------------------------------------- 地图上的关键位置

/** k 号炸弹点的站位、路线提示（每张地图各有一套，见 shared/map.ts） */
const hints = (k: number) => MAP.ai.sites[Math.max(0, Math.min(k, MAP.ai.sites.length - 1))];

/** 离 (x, z) 最近的炸弹点下标 */
function siteNear(x: number, z: number): number {
  let best = 0, bestD = Infinity;
  MAP.bombSites.forEach((b, k) => {
    const d = Math.hypot(b.mark[0] - x, b.mark[1] - z);
    if (d < bestD) {
      bestD = d;
      best = k;
    }
  });
  return best;
}

interface HoldSpec {
  center: P2;
  radius: number;
  /** 希望能看到的方向 */
  watch: P2[];
  /** 必须看得到的点（比如地上的炸弹） */
  must?: Vec3;
}

/**
 * 在 center 附近挑一个守点位置：看得到要盯的方向、旁边有掩体、没有队友占着。
 * sight 是手里武器的有效射程：射程短的武器会挑视野近的位置（守近点）。
 * 同时返回在这个位置上实际看得到的方向。
 */
function pickHold(spec: HoldSpec, claims: Map<number, P2>, id: number, prev: P2 | null, sight: number): { at: P2; watch: P2[] } {
  let best: { at: P2; watch: P2[] } | null = null;
  let bestScore = -Infinity;
  for (let k = 0; k < 26; k++) {
    const p = randomPointNear(spec.center[0], spec.center[1], spec.radius);
    if (!p) continue;
    const y = p[2] ?? groundAt(p[0], p[1]);
    if (Number.isNaN(y)) continue;
    const eye: Vec3 = [p[0], y + 1.5, p[1]];
    let score = Math.random() * 1.5;
    const vis: P2[] = [];
    for (const wp of spec.watch) {
      const d = Math.hypot(wp[0] - p[0], wp[1] - p[1]);
      if (d < 4) continue;
      const wy = groundAt(wp[0], wp[1], wp[2]);
      if (blockedByWorld(eye, [wp[0], (Number.isNaN(wy) ? 0 : wy) + 1.4, wp[1]])) continue;
      // 手里的枪打不了那么远：这个方向只会让自己挨打
      if (d > sight) score -= 2;
      else vis.push(wp);
    }
    // 能架住一两个方向最好；四面漏风的位置反而危险
    score += Math.min(vis.length, 2) * 2.5 - Math.max(0, vis.length - 2) * 1.2;
    if (spec.must) score += blockedByWorld(eye, spec.must) ? -4 : 3;
    if (nearWall(p[0], p[1], y)) score += 2;
    // 别守在油桶旁边：被人一枪引爆就没了
    if (MAP.drums.some((d) => Math.hypot(d[0] - p[0], d[2] - p[1]) < 3 && Math.abs(d[1] - y) < 1.5)) score -= 3;
    for (const [oid, c] of claims) if (oid !== id && Math.hypot(c[0] - p[0], c[1] - p[1]) < 3) score -= 5;
    if (prev && Math.hypot(prev[0] - p[0], prev[1] - p[1]) < 6) score -= 5;
    if (score > bestScore) {
      bestScore = score;
      best = { at: p, watch: vis.length ? vis : spec.watch.slice(0, 1) };
    }
  }
  return best ?? { at: spec.center, watch: spec.watch };
}

// ---------------------------------------------------------------- 投掷物弹道

interface Throw {
  yaw: number;
  pitch: number;
  btn: number;
  /** 落点（引爆位置）从出手的位置看得见：闪光弹出手后要背过身 */
  exposed: boolean;
}

/** 同一个 tick 只算一次弹道，免得几个 AI 同时算造成卡顿 */
let solveTick = -1;
/** 同一个 tick 最多两个 AI 重新寻路 */
let pathTick = -1;
let pathCount = 0;

/**
 * 试着找一个出手角度和力度，让投掷物在 tgt 附近引爆。
 * 用和游戏里一模一样的飞行模拟一条条试（三种力度 × 一组仰角），所以会利用反弹，也能越过矮墙。
 */
export function solveThrow(s: PlayerState, type: number, tgt: Vec3): Throw | null {
  const dx = tgt[0] - s.x, dz = tgt[2] - s.z;
  const dist = Math.hypot(dx, dz);
  if (dist < 4 || dist > 36) return null;
  const yaw = yawTo(dx, dz);
  const eye: Vec3 = [s.x, s.y + PHYS.standEye, s.z];
  let best: Throw | null = null;
  let bestScore = Infinity;
  for (const [btn, k] of [[BTN.FIRE, 1], [BTN.FIRE | BTN.ALT, 0.7], [BTN.ALT, 0.42]] as const) {
    for (let p = -0.2; p <= 1.13; p += 0.07) {
      const d = aimDir(yaw, p + (Math.PI / 2 - Math.abs(p)) * 0.11);
      const sp = NADE.speed * k;
      const n = createNade(type, [s.x + d[0] * 0.2, eye[1] - 0.12, s.z + d[2] * 0.2], [d[0] * sp, d[1] * sp, d[2] * sp]);
      // 停稳之后位置不会再变，不用接着算到引爆
      for (let i = 0; i < 320 && !nadeDone(n) && !n.rest; i++) stepNade(n);
      const land: Vec3 = [n.x, n.y + 0.1, n.z];
      const off = Math.hypot(n.x - tgt[0], n.z - tgt[2]);
      const self = Math.hypot(n.x - s.x, n.z - s.z);
      let score: number;
      if (type === FLASH) {
        // 闪光弹：炸点要照得到目标，最好自己这边照不到
        const d3 = Math.hypot(n.x - tgt[0], n.y - tgt[1], n.z - tgt[2]);
        if (d3 > 12 || self < 5 || blockedByWorld(land, tgt)) continue;
        score = d3 + (blockedByWorld(eye, land) ? 0 : 4);
      } else if (type === HE) {
        // 高爆：落点离目标近、炸得到，而且别炸到自己
        if (off > 3.4 || self < 8.5 || blockedByWorld(land, tgt)) continue;
        score = off + Math.abs(n.y - tgt[1]) * 0.5;
      } else if (type === INCENDIARY) {
        // 燃烧弹：一落地就烧。落点要在目标脚边、火烧得到他，而且烧不到自己
        if (!n.landed || off > 2 || self < FIRE_R + 2.5) continue;
        if (!fireReaches([n.x, n.y - NADE.radius, n.z], [tgt[0], tgt[1] - 0.1, tgt[2]], FIRE_R)) continue;
        score = off;
      } else {
        if (off > 3.5 || self < 4) continue;
        score = off;
      }
      if (score < bestScore) {
        bestScore = score;
        best = { yaw, pitch: p, btn, exposed: !blockedByWorld(eye, land) };
      }
    }
  }
  return best;
}

interface ThrowPlan extends Throw {
  type: number;
  slot: number;
  tgt: Vec3;
  /** 0 = 掏雷、站稳；1 = 转到出手角度；2 = 拉环、松手 */
  phase: number;
  until: number;
  pressUntil: number;
  /** 掏出来时这一格还有几颗，用来判断是否已经扔出去 */
  ammo: number;
}

interface Task {
  kind: string;
  /** 直接去这个点 */
  at?: P2;
  /** 在一片区域里找个位置守着 */
  hold?: HoldSpec;
}

export class BotBrain {
  private life = -1;
  private aimYaw = 0;
  private aimPitch = 0;
  /** 瞄准误差（弧度），隔一会儿换一个 */
  private errYaw = 0;
  private errPitch = 0;
  private errUntil = 0;

  // ---- 感知 ----
  private targetId = 0;
  private reactAt = 0;
  private lastSeen: Vec3 | null = null;
  private lastSeenAt = -9999;
  private noTargetSince = 0;
  /** 听到枪声 / 挨打后要转头看的方向 */
  private alertYaw: number | null = null;
  private alertUntil = 0;
  /** 最近一次听到动静 / 挨打的时间 */
  private dangerAt = -9999;
  private hurtAt = -9999;

  // ---- 交火 ----
  private burst = 0;
  private pauseUntil = 0;
  private strafe = 1;
  private strafeUntil = 0;
  /** 两轮点射之间横移到什么时候 */
  private moveUntil = 0;
  private cover: P2 | null = null;
  private coverAt = 0;
  /** 看得到但手里的枪够不着的敌人 */
  private farThreat: Vec3 | null = null;
  private farThreatAt = -9999;
  private crouchy = Math.random() < 0.35;
  /** 会不会打敌人身边的油桶 */
  private drumShooter = Math.random() < 0.65;
  private diff = diff;
  private headHunter = Math.random() < this.diff.headHunters;
  /** 个体差异：反应快慢、枪法好坏 */
  private skill = rnd(this.diff.skill[0], this.diff.skill[1]);
  /** 压枪能抵消多少后坐力（枪法好的压得稳） */
  private comp = Math.max(0.2, Math.min(0.95, 0.42 + this.skill * 0.36 + this.diff.comp + rnd(-0.05, 0.05)));

  // ---- 赶路 / 站位 ----
  private goal: P2 | null = null;
  private goalKind = '';
  private path: P2[] = [];
  private pathI = 0;
  private repathAt = 0;
  private holdUntil = 0;
  /** 已经在守点位置上架着 */
  private holding = false;
  private watch: P2[] = [];
  private watchI = 0;
  private watchUntil = 0;
  private visited: P2[] = [];
  /** 进攻路线：小于 0.3 走中路从侧门进点，其余走目标点那一侧的通道 */
  private route = Math.random();
  /** 路线上已经过了几个点 */
  private viaI = 0;
  private rotSite = -1;
  private rotCheckAt = 0;
  /** 周围没动静、路还远：拿刀跑得快 */
  private knifeRun = false;
  private stuckX = 0;
  private stuckZ = 0;
  private stuckAt = 0;
  private stuckCount = 0;
  private unstickUntil = 0;
  private unstickDir = 1;

  // ---- 购买 ----
  private buyQueue: number[] | null = null;
  private nextBuyAt = 0;

  // ---- 投掷物 ----
  private plan: ThrowPlan | null = null;
  private nextNadeAt = 0;
  private heTried = false;
  private lostTried = false;
  private entrySmokeTries = 0;
  private entryFlashTried = false;
  /** 这条命已经往炸弹上扔过燃烧弹了 */
  private fireTried = false;
  /** 自己的闪光弹还没炸：原地等着，朝 lookAwayYaw 看 */
  private lookAwayUntil = 0;
  private lookAwayYaw = 0;
  private plantSpot: P2 | null = null;
  /** 统计用：这个 AI 扔过的各种投掷物数量 */
  readonly thrown: Record<number, number> = {};

  /** 听到附近的枪声，或者被打中 */
  alert(x: number, z: number, me: PlayerState, tick: number, hurt = false) {
    this.dangerAt = tick;
    if (hurt) this.hurtAt = tick;
    if (this.targetId) return;
    this.alertYaw = yawTo(x - me.x, z - me.z);
    this.alertUntil = tick + 90;
  }

  private reset(me: BotSelf) {
    this.life = me.life;
    this.aimYaw = me.state.yaw;
    this.aimPitch = 0;
    this.targetId = 0;
    this.lastSeen = null;
    this.lastSeenAt = -9999;
    this.alertYaw = null;
    this.dangerAt = -9999;
    this.hurtAt = -9999;
    this.goal = null;
    this.goalKind = '';
    this.path = [];
    this.pathI = 0;
    this.repathAt = 0;
    this.holdUntil = 0;
    this.holding = false;
    this.watch = [];
    this.visited = [];
    this.route = Math.random();
    this.viaI = 0;
    this.rotSite = -1;
    this.knifeRun = false;
    this.stuckAt = 0;
    this.stuckCount = 0;
    this.buyQueue = null;
    this.plan = null;
    this.nextNadeAt = 0;
    this.heTried = false;
    this.lostTried = false;
    this.entrySmokeTries = 0;
    this.entryFlashTried = false;
    this.fireTried = false;
    this.lookAwayUntil = 0;
    this.plantSpot = null;
    this.burst = 0;
    this.moveUntil = 0;
    this.cover = null;
    this.farThreat = null;
    this.farThreatAt = -9999;
  }

  think(me: BotSelf, w: BotWorld): BotCmd {
    const board = w.boards[me.team];
    if (me.life !== this.life) {
      this.reset(me);
      board.claims.delete(me.id);
    }
    const s = me.state;
    const t = w.tick;
    const cmd: BotCmd = { b: 0, yaw: this.aimYaw, pitch: this.aimPitch, w: s.slot, buy: -1 };

    cmd.buy = this.shop(s, w);
    let target = me.blind ? null : this.look(me, w, board);
    // 太远、手里的枪够不着的敌人先不管，继续赶路（守点的人、正在挨打的人可以打得远一些）
    if (target) {
      const gun = WEAPONS[s.inv[this.pickSlot(s, t, 0)]]?.model ?? 'knife';
      const reach = REACH[gun] * (this.holding ? 1.3 : 1) * (t - this.hurtAt < 150 ? 1.7 : 1);
      if (Math.hypot(target.x - s.x, target.z - s.z) > reach) {
        this.farThreat = [target.x, target.y, target.z];
        this.farThreatAt = t;
        target = null;
      }
    }
    if (target) {
      if (target.id !== this.targetId || t - this.lastSeenAt > 45) {
        // 刚发现敌人：反应时间（本来就架着这个方向的话快一些）
        this.reactAt = t + Math.round((rnd(9, 22) / this.skill) * this.diff.react * (this.holding ? 0.75 : 1));
        this.burst = 0;
        this.moveUntil = 0;
        this.lostTried = false;
      }
      this.targetId = target.id;
      this.lastSeen = [target.x, target.y, target.z];
      this.lastSeenAt = t;
      this.alertYaw = null;
    } else {
      if (this.targetId) this.noTargetSince = t;
      this.targetId = 0;
    }
    cmd.w = this.pickSlot(s, t, target ? Math.hypot(target.x - s.x, target.z - s.z) : -1);

    if (s.frozen) {
      this.turnTo(s.yaw, 0, 0.1);
      return this.finish(cmd);
    }
    if (me.blind) {
      this.blinded(me, w, cmd);
      return this.finish(cmd);
    }

    // ---- 拆弹 / 安放：站定不动。站在火里的话，血不够撑到做完就先出去 ----
    const burning = this.inFire(me, w);
    const lasts = (ticks: number) => !burning || me.hp > (ticks / 60) * WEAPONS[INCENDIARY].damage + 8;
    if (lasts((s.kit ? 5 : 10) * 60 - s.defuse) && this.tryDefuse(s, w, !!target, cmd)) return cmd;
    if (lasts(PLANT_TICKS - s.plant) && this.tryPlant(s, w, !!target, cmd)) return cmd;

    // ---- 投掷物 ----
    this.considerThrow(me, w, target, board);
    if (this.runThrow(me, w, target, cmd)) return this.finish(cmd);

    if (target) this.fight(me, target, w, cmd);
    else this.travel(me, w, cmd);
    this.dodge(me, w, cmd);
    this.avoidFire(me, w, cmd);
    return this.finish(cmd);
  }

  private finish(cmd: BotCmd): BotCmd {
    cmd.yaw = this.aimYaw;
    cmd.pitch = this.aimPitch;
    return cmd;
  }

  // ---------------------------------------------------------------- 购买

  private shop(s: PlayerState, w: BotWorld): number {
    if (!s.canBuy || !inBuyZone(s)) return -1;
    if (!this.buyQueue) {
      const q: number[] = [];
      let money = s.money;
      const want = (idx: number, price: number) => {
        if (idx >= 0 && money >= price) {
          q.push(idx);
          money -= price;
          return true;
        }
        return false;
      };
      const armored = s.armor >= 100;
      const rifle = s.side === SIDE_ATTACK ? RIFLE : CARBINE;
      const fullBuy = WEAPONS[rifle].price + (armored ? 0 : 650);
      // 买不起步枪 + 护甲就攒钱（经济局），偶尔强起一把冲锋枪；第一回合只买得起护甲或者重型手枪
      let eco = false;
      if (s.inv[0] < 0) {
        if (money >= fullBuy) {
          want(BUY.weapon(rifle), WEAPONS[rifle].price);
        } else if (money >= 2600 && Math.random() < 0.4) {
          const cheap = Math.random() < 0.7 ? SMG : SHOTGUN;
          want(BUY.weapon(cheap), WEAPONS[cheap].price);
        } else if (money <= 1000) {
          if (Math.random() < 0.5) want(BUY.kevlar, 650);
          else if (s.inv[1] !== DEAGLE) want(BUY.weapon(DEAGLE), WEAPONS[DEAGLE].price);
          eco = true;
        } else {
          eco = true;
        }
      }
      if (!eco) {
        if (!armored || !s.helmet) {
          if (!want(BUY.helmet, armored ? 350 : 1000) && !armored) want(BUY.kevlar, 650);
        }
        if (w.mode === 'bomb' && s.side !== SIDE_ATTACK && !s.kit && Math.random() < 0.6) want(BUY.kit, 400);
        // 投掷物：闪光弹最常用，其次高爆和烟雾
        if (s.inv[SLOT_FLASH] < 0 && Math.random() < 0.65) want(BUY.nade(FLASH), WEAPONS[FLASH].price);
        if (s.inv[SLOT_HE] < 0 && Math.random() < 0.55) want(BUY.nade(HE), WEAPONS[HE].price);
        if (s.inv[SLOT_SMOKE] < 0 && Math.random() < 0.5) want(BUY.nade(SMOKE), WEAPONS[SMOKE].price);
        if (s.inv[SLOT_FIRE] < 0 && Math.random() < 0.3) want(BUY.nade(INCENDIARY), WEAPONS[INCENDIARY].price);
      }
      this.buyQueue = q;
      this.nextBuyAt = w.tick + Math.round(rnd(20, 110));
    }
    if (this.buyQueue.length && w.tick >= this.nextBuyAt) {
      this.nextBuyAt = w.tick + Math.round(rnd(8, 20));
      return this.buyQueue.shift()!;
    }
    return -1;
  }

  // ---------------------------------------------------------------- 感知

  private canSee(s: PlayerState, o: BotSeen, w: BotWorld): boolean {
    const eye: Vec3 = [s.x, s.y + eyeHeight(s.crouch), s.z];
    const h = o.crouch ? PHYS.crouchHeight : PHYS.standHeight;
    const dx = o.x - s.x, dz = o.z - s.z;
    const dist = Math.hypot(dx, dz);
    if (dist > w.sight) return false;
    // 视野：正前方约 170°；贴得很近时背后也能察觉
    if (dist > 3.5) {
      const fx = -Math.sin(this.aimYaw), fz = -Math.cos(this.aimYaw);
      if ((dx * fx + dz * fz) / dist < 0.1) return false;
    }
    const head: Vec3 = [o.x, o.y + h - 0.15, o.z];
    const chest: Vec3 = [o.x, o.y + h * 0.6, o.z];
    for (const p of [head, chest]) {
      if (blockedByWorld(eye, p)) continue;
      let smoke = 0;
      for (const sm of w.smokes) smoke += segmentInSphere(eye, p, [sm.x, sm.y, sm.z], sm.r);
      if (smoke < 1.2) return true;
    }
    return false;
  }

  /** 看一圈：把看到的敌人报给队友，挑一个最该打的 */
  private look(me: BotSelf, w: BotWorld, board: TeamBoard): BotSeen | null {
    const s = me.state;
    let best: BotSeen | null = null;
    let bestD = Infinity;
    for (const o of w.players) {
      if (o.team === me.team || o.id === me.id) continue;
      if (!this.canSee(s, o, w)) continue;
      const sp = board.spots.get(o.id);
      if (sp) {
        sp.x = o.x; sp.y = o.y; sp.z = o.z;
        sp.tick = w.tick;
        sp.carrier = o.carrier;
      } else {
        board.spots.set(o.id, { x: o.x, y: o.y, z: o.z, tick: w.tick, carrier: o.carrier });
      }
      let d = Math.hypot(o.x - s.x, o.z - s.z);
      // 已经盯上的目标优先，免得在两个敌人之间来回晃
      if (o.id === this.targetId) d *= 0.6;
      if (d < bestD) {
        best = o;
        bestD = d;
      }
    }
    return best;
  }

  /** 该拿哪把武器。targetDist：眼前敌人的距离，没有敌人为 -1 */
  private pickSlot(s: PlayerState, t: number, targetDist: number): number {
    if (this.plan) return this.plan.slot;
    const has = (i: number) => s.inv[i] >= 0 && (s.ammo[i] > 0 || s.reserve[i] > 0);
    const fighting = targetDist >= 0 || t - this.lastSeenAt < 45;
    // 主武器打空了、敌人就在眼前：掏手枪比换弹快
    if (fighting && s.inv[0] >= 0 && s.ammo[0] === 0 && s.inv[1] >= 0 && s.ammo[1] > 0 && targetDist < 16) return 1;
    if (this.knifeRun && !fighting) return 2;
    if (has(0)) return 0;
    if (has(1)) return 1;
    return 2;
  }

  /** 把视角转向目标角度，rate 越大转得越快 */
  private turnTo(yaw: number, pitch: number, rate: number) {
    this.aimYaw = wrap(this.aimYaw + wrap(yaw - this.aimYaw) * rate);
    this.aimPitch += (pitch - this.aimPitch) * rate;
  }

  /** 朝世界方向 (dx, dz) 走：按当前视角换算成前后左右 */
  private steer(cmd: BotCmd, dx: number, dz: number) {
    const d = Math.hypot(dx, dz) || 1;
    const fx = -Math.sin(this.aimYaw), fz = -Math.cos(this.aimYaw);
    const rx = Math.cos(this.aimYaw), rz = -Math.sin(this.aimYaw);
    const f = (dx * fx + dz * fz) / d, r = (dx * rx + dz * rz) / d;
    cmd.b &= ~MOVE_KEYS;
    if (f > 0.35) cmd.b |= BTN.FWD;
    else if (f < -0.35) cmd.b |= BTN.BACK;
    if (r > 0.35) cmd.b |= BTN.RIGHT;
    else if (r < -0.35) cmd.b |= BTN.LEFT;
  }

  /** 往左（-1）/ 右（+1）横移 len 米会不会撞墙、掉下去 */
  private sideClear(s: PlayerState, dir: number, len = 1.2): boolean {
    const rx = Math.cos(this.aimYaw) * dir, rz = -Math.sin(this.aimYaw) * dir;
    return canWalk(s.x, s.z, s.x + rx * len, s.z + rz * len, s.y);
  }

  /** 到时间了或者这边走不通了，就换一个横移方向 */
  private pickStrafe(s: PlayerState, t: number, min: number, max: number) {
    if (t < this.strafeUntil && this.sideClear(s, this.strafe, 0.8)) return;
    this.strafe = Math.random() < 0.5 ? -1 : 1;
    if (!this.sideClear(s, this.strafe, 0.8)) this.strafe = -this.strafe;
    this.strafeUntil = t + Math.round(rnd(min, max));
  }

  // ---------------------------------------------------------------- 交火

  private fight(me: BotSelf, o: BotSeen, w: BotWorld, cmd: BotCmd) {
    const s = me.state;
    const t = w.tick;
    const def = WEAPONS[s.inv[s.slot]] ?? WEAPONS[0];
    const dx = o.x - s.x, dz = o.z - s.z;
    const dist = Math.hypot(dx, dz);
    const h = o.crouch ? PHYS.crouchHeight : PHYS.standHeight;
    // 瞄哪儿：平时瞄人；敌人就站在油桶旁边、自己离得够远，打油桶更划算
    let ax = dx, az = dz;
    let aimY = o.y + (this.headHunter && dist < 25 ? h - 0.17 : h * 0.68);
    const drum = this.drumShot(me, o, w);
    if (drum) {
      ax = drum.x - s.x;
      az = drum.z - s.z;
      aimY = drum.y + DRUM.h * 0.55;
    }
    const adist = Math.hypot(ax, az);
    const dy = aimY - (s.y + eyeHeight(s.crouch));

    if (t >= this.errUntil) {
      this.errUntil = t + Math.round(rnd(12, 26));
      const sigma = ((0.01 + Math.min(0.02, dist * 0.0006)) / this.skill) * this.diff.aimError;
      this.errYaw = (Math.random() + Math.random() - 1) * sigma * 2;
      this.errPitch = (Math.random() + Math.random() - 1) * sigma * 1.4;
    }
    // 压枪：把后坐力顶开的角度反着拉回来一部分（连射弹道上爬、左右摆，压不全就会打飘）
    const yaw = yawTo(ax, az) + this.errYaw - s.punchY * this.comp;
    const pitch = Math.atan2(dy, adist) + this.errPitch - s.punchP * this.comp;
    this.turnTo(yaw, pitch, this.diff.turn * Math.min(1.2, this.skill));
    const err = Math.hypot(wrap(yaw - this.aimYaw), pitch - this.aimPitch);

    const gun = def.mag > 0 && def.kind !== 'grenade';
    const empty = gun && s.ammo[s.slot] === 0;
    const closeGun = def.model === 'shotgun' || def.model === 'smg';
    /** 低于这个速度开枪才准（和真人一样，要急停） */
    const steady = PHYS.runSpeed * def.speedMul * (MOVE_ACCURATE + 0.03);
    const side = () => (this.strafe > 0 ? BTN.RIGHT : BTN.LEFT);

    // ---- 身法 ----
    if (!gun) {
      // 手里是刀（或者还在切枪）：之字形冲上去
      this.pickStrafe(s, t, 14, 28);
      cmd.b |= BTN.FWD | side();
    } else if ((s.reload > 0 || empty) && dist > 3.5) {
      // 换弹：躲到敌人打不到的地方去，找不到掩体就不停横移
      if (t >= this.coverAt) {
        this.cover = this.findCover(s, [o.x, o.y, o.z]);
        this.coverAt = t + 75;
      }
      if (this.cover && Math.hypot(this.cover[0] - s.x, this.cover[1] - s.z) > 0.3) {
        this.steer(cmd, this.cover[0] - s.x, this.cover[1] - s.z);
      } else {
        this.pickStrafe(s, t, 16, 34);
        cmd.b |= side();
      }
    } else if (dist < 6) {
      // 贴脸：边横移边打（步枪、手枪静步横移，跑起来打不准）
      this.pickStrafe(s, t, 16, 36);
      cmd.b |= side() | (closeGun ? 0 : BTN.WALK);
    } else if (t < this.moveUntil) {
      // 两轮点射之间横移换位，最后几步反向急停
      if (!this.sideClear(s, this.strafe, 0.8)) {
        this.moveUntil = t;
      } else if (this.moveUntil - t > 5) {
        cmd.b |= side();
        // 枪够不着或者近战武器：斜着往前压
        if (!this.holding && dist > REACH[def.model] * 0.55) cmd.b |= BTN.FWD;
      } else {
        cmd.b |= this.strafe > 0 ? BTN.LEFT : BTN.RIGHT;
      }
    } else if (this.crouchy && dist > 10) {
      cmd.b |= BTN.CROUCH;
    }

    // ---- 开火 ----
    if (t < this.reactAt || s.reload > 0 || empty) return;
    const tol = def.kind === 'knife' ? 0.5 : Math.max(0.035, 0.45 / Math.max(1, dist));
    if (err > tol) return;
    if (def.kind === 'knife') {
      if (dist < 1.8) cmd.b |= BTN.FIRE;
      return;
    }
    if (!gun) return;
    // 远了要急停、站稳才打得准；霰弹枪 / 冲锋枪中近距离可以边走边打
    if (dist >= 6 && !(closeGun && dist < 12) && (t < this.moveUntil || Math.hypot(s.vx, s.vz) > steady)) return;
    if (def.auto) {
      if (t < this.pauseUntil) return;
      if (this.burst <= 0) this.burst = dist > 14 ? Math.round(rnd(3, 6)) : Math.round(rnd(6, 12));
      cmd.b |= BTN.FIRE;
      if (s.cooldown === 0) {
        this.burst--;
        if (this.burst <= 0) this.endBurst(s, t, dist, rnd(7, 16));
      }
    } else if (!s.fireHeld && s.cooldown === 0 && t >= this.pauseUntil) {
      if (this.burst <= 0) this.burst = Math.round(rnd(2, 4));
      cmd.b |= BTN.FIRE;
      this.burst--;
      this.pauseUntil = t + Math.round(rnd(4, 12) / this.skill);
      if (this.burst <= 0) this.endBurst(s, t, dist, rnd(4, 10));
    }
  }

  /** 敌人身边有没有值得打的油桶：他在爆炸范围里、我在范围外，而且我看得到朝我这一面的桶壁 */
  private drumShot(me: BotSelf, o: BotSeen, w: BotWorld): BotDrum | null {
    if (!this.drumShooter) return null;
    const s = me.state;
    const def = WEAPONS[s.inv[s.slot]];
    if (!def || def.mag <= 0 || def.kind === 'grenade') return null;
    const eye: Vec3 = [s.x, s.y + eyeHeight(s.crouch), s.z];
    for (const d of w.drums) {
      if (!d.alive || Math.hypot(d.x - o.x, d.z - o.z) > 3 || Math.abs(d.y - o.y) > 1.5) continue;
      const mine = Math.hypot(d.x - s.x, d.z - s.z);
      if (mine < DRUM.radius + 1.5 || mine > 40) continue;
      const ux = (s.x - d.x) / mine, uz = (s.z - d.z) / mine;
      if (blockedByWorld(eye, [d.x + ux * (DRUM.r + 0.15), d.y + DRUM.h * 0.55, d.z + uz * (DRUM.r + 0.15)])) continue;
      return d;
    }
    return null;
  }

  /** 一轮点射打完：停一下，多数时候顺势横移一段再打 */
  private endBurst(s: PlayerState, t: number, dist: number, pause: number) {
    this.pauseUntil = Math.max(this.pauseUntil, t + Math.round(pause / this.skill));
    if (dist < 6 || Math.random() > 0.7) return;
    this.strafe = Math.random() < 0.5 ? -1 : 1;
    if (!this.sideClear(s, this.strafe, 2)) this.strafe = -this.strafe;
    if (!this.sideClear(s, this.strafe, 2)) return;
    this.moveUntil = t + Math.round(rnd(14, 28));
    this.pauseUntil = Math.max(this.pauseUntil, this.moveUntil + 2);
  }

  /** 附近找一个 threat 处的敌人打不到的位置 */
  private findCover(s: PlayerState, threat: Vec3): P2 | null {
    const from: Vec3 = [threat[0], threat[1] + 1.5, threat[2]];
    for (const r of [2, 3.5, 5.5]) {
      let best: P2 | null = null;
      let bestD = Infinity;
      for (let k = 0; k < 12; k++) {
        const a = (k / 12) * TAU;
        const x = s.x + Math.cos(a) * r, z = s.z + Math.sin(a) * r;
        const y = groundAt(x, z, s.y);
        if (Number.isNaN(y) || Math.abs(y - s.y) > 1 || !canWalk(s.x, s.z, x, z, s.y)) continue;
        if (!blockedByWorld([x, y + 1.5, z], from) || !blockedByWorld([x, y + 0.9, z], from)) continue;
        // 同样远的掩体里挑离敌人远的
        const d = -Math.hypot(x - threat[0], z - threat[2]);
        if (d < bestD) {
          bestD = d;
          best = [x, z, y];
        }
      }
      if (best) return best;
    }
    return null;
  }

  /** 被闪到了：看不见。刚才还在交火就朝原方向压着打几枪，同时横移；否则蹲下 */
  private blinded(me: BotSelf, w: BotWorld, cmd: BotCmd) {
    const s = me.state;
    const t = w.tick;
    this.plan = null;
    this.pickStrafe(s, t, 20, 45);
    if (this.sideClear(s, this.strafe, 0.8)) cmd.b |= this.strafe > 0 ? BTN.RIGHT : BTN.LEFT;
    const def = WEAPONS[s.inv[s.slot]];
    const gun = !!def && def.mag > 0 && def.kind !== 'grenade';
    if (this.lastSeen && t - this.lastSeenAt < 100 && gun && s.ammo[s.slot] > 0 && s.reload === 0) {
      const dx = this.lastSeen[0] - s.x, dz = this.lastSeen[2] - s.z;
      this.turnTo(yawTo(dx, dz) + Math.sin(t / 9) * 0.06, 0, 0.2);
      if (def.auto ? t % 40 < 20 : !s.fireHeld && s.cooldown === 0 && t % 10 === 0) cmd.b |= BTN.FIRE;
    } else {
      cmd.b |= BTN.CROUCH;
    }
  }

  /** 高爆手雷要炸在脚边了、燃烧弹要落在脚边了：先跑开 */
  private dodge(me: BotSelf, w: BotWorld, cmd: BotCmd) {
    const s = me.state;
    for (const n of w.nades) {
      // 刚出手的反应不过来
      if ((n.type !== HE && n.type !== INCENDIARY) || n.age < 25) continue;
      // 队友的雷不伤人
      if (n.team === me.team && n.owner !== me.id) continue;
      const dx = s.x - n.x, dz = s.z - n.z;
      const d = Math.hypot(dx, dz);
      if (d > (n.type === HE ? 7.5 : FIRE_R + 1.2) || blockedByWorld([s.x, s.y + 1.2, s.z], [n.x, n.y + 0.1, n.z])) continue;
      const base = d > 0.2 ? Math.atan2(dz, dx) : me.id;
      for (const off of [0, 0.8, -0.8, 1.5, -1.5]) {
        const ax = Math.cos(base + off), az = Math.sin(base + off);
        if (!canWalk(s.x, s.z, s.x + ax * 1.5, s.z + az * 1.5, s.y)) continue;
        this.steer(cmd, ax, az);
        cmd.b &= ~(BTN.CROUCH | BTN.WALK);
        return;
      }
      return;
    }
  }

  /** 这团火烧不烧我：敌人扔的和自己扔的会烧，队友扔的不会 */
  private fireHurts(f: BotFire, me: BotSelf): boolean {
    return f.team !== me.team || f.owner === me.id;
  }

  /** 是不是正站在会烧到自己的火里 */
  private inFire(me: BotSelf, w: BotWorld): boolean {
    const s = me.state;
    return w.fires.some((f) => this.fireHurts(f, me) && fireReaches([f.x, f.y, f.z], [s.x, s.y, s.z], f.r, f.lift));
  }

  /** 这一 tick 按着的方向键对应的移动方向（单位向量）；没在走返回 null */
  private moveDir(cmd: BotCmd): [number, number] | null {
    const fwd = (cmd.b & BTN.FWD ? 1 : 0) - (cmd.b & BTN.BACK ? 1 : 0);
    const side = (cmd.b & BTN.RIGHT ? 1 : 0) - (cmd.b & BTN.LEFT ? 1 : 0);
    if (!fwd && !side) return null;
    const sy = Math.sin(this.aimYaw), cy = Math.cos(this.aimYaw);
    const x = -sy * fwd + cy * side, z = -cy * fwd - sy * side;
    const len = Math.hypot(x, z);
    return [x / len, z / len];
  }

  /** 火：站在火里就往外跑；要走的方向前面一步是火，就先停下等它烧完 */
  private avoidFire(me: BotSelf, w: BotWorld, cmd: BotCmd) {
    if (!w.fires.length) return;
    const s = me.state;
    for (const f of w.fires) {
      if (!this.fireHurts(f, me)) continue;
      const dx = s.x - f.x, dz = s.z - f.z;
      const d = Math.hypot(dx, dz);
      if (d > f.r + 2.5 || Math.abs(s.y - f.y) > 1.6) continue;
      const c: Vec3 = [f.x, f.y, f.z];
      if (fireReaches(c, [s.x, s.y, s.z], f.r + 0.25, f.lift)) {
        // 朝背离火焰中心的方向跑，那边走不通就换个角度
        const base = d > 0.2 ? Math.atan2(dz, dx) : me.id;
        for (const off of [0, 0.7, -0.7, 1.4, -1.4, 2.2, -2.2, Math.PI]) {
          const ax = Math.cos(base + off), az = Math.sin(base + off);
          if (!canWalk(s.x, s.z, s.x + ax * 1.5, s.z + az * 1.5, s.y)) continue;
          this.steer(cmd, ax, az);
          cmd.b &= ~(BTN.CROUCH | BTN.WALK);
          break;
        }
        return;
      }
      const mv = this.moveDir(cmd);
      if (mv && fireReaches(c, [s.x + mv[0] * 1.1, s.y, s.z + mv[1] * 1.1], f.r + 0.25, f.lift)) cmd.b &= ~MOVE_KEYS;
    }
  }

  // ---------------------------------------------------------------- 投掷物

  private considerThrow(me: BotSelf, w: BotWorld, target: BotSeen | null, board: TeamBoard) {
    const s = me.state;
    const t = w.tick;
    if (this.plan || t < this.nextNadeAt || w.phase === 'freeze' || solveTick === t) return;
    if ((t + me.id * 5) % 10 !== 0) return;
    const he = s.inv[SLOT_HE] === HE, fl = s.inv[SLOT_FLASH] === FLASH, sm = s.inv[SLOT_SMOKE] === SMOKE;
    const inc = s.inv[SLOT_FIRE] === INCENDIARY;
    if (!he && !fl && !sm && !inc) return;
    const tryPlan = (type: number, tgt: Vec3): boolean => {
      solveTick = t;
      const sol = solveThrow(s, type, tgt);
      if (!sol) {
        this.nextNadeAt = t + 45;
        return false;
      }
      const slot = WEAPONS[type].slot;
      this.plan = { ...sol, type, slot, tgt, phase: 0, until: t + 170, pressUntil: 0, ammo: s.ammo[slot] };
      return true;
    };

    // ---- 眼前有敌人：中距离扔高爆 ----
    if (target) {
      const d = Math.hypot(target.x - s.x, target.z - s.z);
      if (he && !this.heTried && d > 10 && d < 26 && t >= this.reactAt) {
        this.heTried = true;
        if (Math.random() < 0.55) tryPlan(HE, [target.x, target.y + 0.8, target.z]);
      }
      return;
    }

    // ---- 敌人刚缩回掩体后面：闪他 / 炸他 / 封烟挡住他 ----
    if (this.lastSeen && !this.lostTried) {
      const age = t - this.lastSeenAt;
      const d = Math.hypot(this.lastSeen[0] - s.x, this.lastSeen[2] - s.z);
      if (age > 25 && age < 150 && d > 7 && d < 28) {
        this.lostTried = true;
        const p = this.lastSeen;
        const r = Math.random();
        if (fl && r < 0.6 && t - board.flashAt > 120 && !this.wouldFlashMates(me, w, p)) {
          if (tryPlan(FLASH, [p[0], p[1] + 1.5, p[2]])) board.flashAt = t;
        } else if (he && r < 0.85) {
          tryPlan(HE, [p[0], p[1] + 0.8, p[2]]);
        } else if (inc && r < 0.97) {
          // 用火把他从掩体后面逼出来
          tryPlan(INCENDIARY, [p[0], p[1] + 0.1, p[2]]);
        } else if (sm && this.holding && t - board.smokeAt > 300) {
          if (tryPlan(SMOKE, [p[0], p[1] + 0.2, p[2]])) board.smokeAt = t;
        }
        return;
      }
    }

    if (w.mode !== 'bomb' || w.phase !== 'live') return;
    if (s.side === SIDE_ATTACK) {
      if (w.bomb) {
        // ---- 下包之后：队友报了有人摸到炸弹旁边，往炸弹上扔燃烧弹，让他拆不成 ----
        const b = w.bomb;
        const d = Math.hypot(b.x - s.x, b.z - s.z);
        if (!inc || this.fireTried || d < FIRE_R + 3.5 || d > 24) return;
        if (w.fires.some((f) => Math.hypot(f.x - b.x, f.z - b.z) < f.r)) return;
        for (const sp of board.spots.values()) {
          if (t - sp.tick > 90 || Math.hypot(sp.x - b.x, sp.z - b.z) > 5 || Math.abs(sp.y - b.y) > 1.5) continue;
          this.fireTried = true;
          tryPlan(INCENDIARY, [b.x, b.y + 0.1, b.z]);
          break;
        }
        return;
      }
      // ---- 进攻方进点：先封烟挡住回防路线，再往点里扔闪光弹 ----
      if (s.inv[SLOT_BOMB] === BOMB) return;
      const k = Math.min(w.attackSite, MAP.bombSites.length - 1);
      const mark = MAP.bombSites[k].mark;
      const d = Math.hypot(mark[0] - s.x, mark[1] - s.z);
      if (d > 30 || bombSiteAt(s.x, s.z) === k) return;
      if (sm && this.entrySmokeTries < 4 && t - board.smokeAt > 600) {
        const smokes = hints(k).smokes;
        if (!smokes.length) return;
        const sp = smokes[this.entrySmokeTries % smokes.length];
        if (Math.hypot(sp[0] - s.x, sp[2] - s.z) < 25) {
          this.entrySmokeTries++;
          if (tryPlan(SMOKE, sp)) {
            board.smokeAt = t;
            this.entrySmokeTries = 9;
          }
          return;
        }
      }
      // 手里还有烟没封（而且队友也没封）就先不闪：先烟后闪
      const smokePending = sm && this.entrySmokeTries < 4 && t - board.smokeAt > 600 && d > 12;
      if (fl && !this.entryFlashTried && !smokePending && d < 22 && d > 5 && t - board.flashAt > 150) {
        this.entryFlashTried = true;
        let at: Vec3 = [mark[0], siteY(k) + 1.6, mark[1]];
        let fresh = 300;
        for (const sp of board.spots.values()) {
          if (t - sp.tick < fresh && Math.hypot(sp.x - mark[0], sp.z - mark[1]) < 16) {
            fresh = t - sp.tick;
            at = [sp.x, sp.y + 1.5, sp.z];
          }
        }
        if (!this.wouldFlashMates(me, w, at) && tryPlan(FLASH, at)) board.flashAt = t;
      }
    } else if (w.bomb) {
      // ---- 防守方回防：烟封住炸弹好拆包，闪光弹开路 ----
      const b = w.bomb;
      const d = Math.hypot(b.x - s.x, b.z - s.z);
      if (d < 8 || d > 25) return;
      if (sm && this.entrySmokeTries < 3 && t - board.smokeAt > 500) {
        this.entrySmokeTries++;
        if (tryPlan(SMOKE, [b.x, b.y + 0.2, b.z])) {
          board.smokeAt = t;
          this.entrySmokeTries = 9;
        }
        return;
      }
      if (fl && !this.entryFlashTried && t - board.flashAt > 150) {
        this.entryFlashTried = true;
        const at: Vec3 = [b.x, b.y + 1.6, b.z];
        if (!this.wouldFlashMates(me, w, at) && tryPlan(FLASH, at)) board.flashAt = t;
      }
    } else if ((sm || inc) && this.holding && this.goalKind.startsWith('hold') && this.entrySmokeTries < 2 && t - board.smokeAt > 600) {
      // ---- 防守方守点：队友报了两个以上的敌人正压过来，往他们要走的口子扔燃烧弹 / 封烟拖时间 ----
      const k = Number(this.goalKind.slice(4));
      const mark = MAP.bombSites[k]?.mark;
      if (!mark) return;
      let n = 0;
      let last: Spot | null = null;
      for (const sp of board.spots.values()) {
        if (t - sp.tick > 150 || Math.hypot(sp.x - mark[0], sp.z - mark[1]) > 32) continue;
        n++;
        if (!last || sp.tick > last.tick) last = sp;
      }
      if (n < 2 || !last) return;
      let choke: P2 | null = null;
      let chokeD = Infinity;
      for (const wp of hints(k).defWatch) {
        const mine = Math.hypot(wp[0] - s.x, wp[1] - s.z);
        const d = Math.hypot(wp[0] - last.x, wp[1] - last.z);
        if (mine > 6 && mine < 23 && d < chokeD) {
          chokeD = d;
          choke = wp;
        }
      }
      if (!choke) return;
      this.entrySmokeTries++;
      const chokeY = groundAt(choke[0], choke[1], choke[2]);
      // 有燃烧弹先用燃烧弹：火比烟更能挡人
      if (tryPlan(inc ? INCENDIARY : SMOKE, [choke[0], (Number.isNaN(chokeY) ? choke[2] ?? 0 : chokeY) + 0.2, choke[1]])) {
        board.smokeAt = t;
        this.entrySmokeTries = 9;
      }
    }
  }

  /** 执行扔雷：掏出来、站稳、转到算好的角度、拉环、松手。返回 true 表示这一 tick 归它管 */
  private runThrow(me: BotSelf, w: BotWorld, target: BotSeen | null, cmd: BotCmd): boolean {
    const p = this.plan;
    if (!p) return false;
    const s = me.state;
    const t = w.tick;
    if (s.inv[p.slot] !== p.type || s.ammo[p.slot] < p.ammo) {
      // 已经出手
      this.plan = null;
      this.nextNadeAt = t + 15;
      this.thrown[p.type] = (this.thrown[p.type] ?? 0) + 1;
      if (p.type === FLASH) {
        // 等它炸了再上：炸点照得到自己就背过身，照不到就原地盯着目标方向
        this.lookAwayUntil = t + NADE.fuse + 6;
        this.lookAwayYaw = p.exposed ? wrap(p.yaw + Math.PI * rnd(0.85, 1.15)) : p.yaw;
      }
      return false;
    }
    // 超时，或者敌人已经冲到脸上：不扔了
    if (t > p.until || (p.phase < 2 && target && Math.hypot(target.x - s.x, target.z - s.z) < 9)) {
      this.plan = null;
      this.nextNadeAt = t + 90;
      return false;
    }
    cmd.w = p.slot;
    cmd.b = 0;
    const still = s.onGround && !s.crouch && Math.hypot(s.vx, s.vz) < 0.3;
    if (p.phase === 0) {
      this.turnTo(p.yaw, p.pitch, 0.3);
      if (still && s.slot === p.slot && s.cooldown === 0 && solveTick !== t) {
        // 站稳了，按现在的准确位置重新算一次角度
        solveTick = t;
        const sol = solveThrow(s, p.type, p.tgt);
        if (!sol) {
          this.plan = null;
          this.nextNadeAt = t + 90;
          return false;
        }
        Object.assign(p, sol);
        p.phase = 1;
      }
    } else if (p.phase === 1) {
      this.turnTo(p.yaw, p.pitch, 0.35);
      if (Math.abs(wrap(p.yaw - this.aimYaw)) < 0.03 && Math.abs(p.pitch - this.aimPitch) < 0.03 && !s.fireHeld && still) {
        p.phase = 2;
        p.pressUntil = t + 4;
      }
    }
    if (p.phase === 2) {
      this.aimYaw = p.yaw;
      this.aimPitch = p.pitch;
      if (t < p.pressUntil) cmd.b |= p.btn;
    }
    return true;
  }

  /** 队友（或自己）的闪光弹快炸了，而且炸点照得到我：返回应该背过去的方向 */
  private friendlyFlash(me: BotSelf, w: BotWorld): number | null {
    const s = me.state;
    for (const n of w.nades) {
      if (n.type !== FLASH || n.team !== me.team || n.age < NADE.fuse - 55) continue;
      const dx = n.x - s.x, dz = n.z - s.z;
      if (Math.hypot(dx, dz) > 24) continue;
      if (blockedByWorld([s.x, s.y + eyeHeight(s.crouch), s.z], [n.x, n.y + 0.1, n.z])) continue;
      return yawTo(-dx, -dz);
    }
    return null;
  }

  /** 往 tgt 扔闪光弹会不会先闪到自己人：目标点附近有队友，或者有队友冲在我前面 */
  private wouldFlashMates(me: BotSelf, w: BotWorld, tgt: Vec3): boolean {
    const s = me.state;
    const mine = Math.hypot(tgt[0] - s.x, tgt[2] - s.z);
    for (const o of w.players) {
      if (o.team !== me.team || o.id === me.id) continue;
      const d = Math.hypot(tgt[0] - o.x, tgt[2] - o.z);
      if (d < 11 || (d < mine - 3 && Math.hypot(o.x - s.x, o.z - s.z) < 16)) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- 炸弹

  private tryDefuse(s: PlayerState, w: BotWorld, enemyVisible: boolean, cmd: BotCmd): boolean {
    if (!w.bomb || !canDefuseHere(s)) return false;
    // 时间不够了就不管敌人，硬拆
    const left = w.bomb.explodeAt - w.tick;
    const need = (s.kit ? 5 : 10) * 60 - s.defuse;
    if (enemyVisible && left > need + 240 && s.defuse < 120) return false;
    this.plan = null;
    cmd.b = BTN.USE;
    cmd.yaw = this.aimYaw;
    cmd.pitch = this.aimPitch;
    return true;
  }

  private tryPlant(s: PlayerState, w: BotWorld, enemyVisible: boolean, cmd: BotCmd): boolean {
    if (w.mode !== 'bomb' || s.inv[SLOT_BOMB] !== BOMB || w.phase !== 'live' || w.bomb) return false;
    if (bombSiteAt(s.x, s.z) < 0 || !this.plantSpot) return false;
    if (!reached(this.plantSpot, s, 1.2)) return false;
    if (enemyVisible && s.plant < PLANT_TICKS * 0.4) return false;
    this.plan = null;
    cmd.w = SLOT_BOMB;
    cmd.yaw = this.aimYaw;
    cmd.pitch = this.aimPitch;
    if (s.slot === SLOT_BOMB && plantBlocker(s) === '') cmd.b = BTN.FIRE;
    return true;
  }

  // ---------------------------------------------------------------- 任务

  /** 现在该去哪：本职工作之外，丢了目标先追一下，队友报了点就过去支援 */
  private objective(me: BotSelf, w: BotWorld): Task {
    const s = me.state;
    const t = w.tick;
    const base = this.duty(me, w);
    const k = base.kind;
    // 守点 / 守包的人不走远；路上的人可以追得远一些；带包、捡包、拆包的人不分心
    const anchor = k.startsWith('hold') || k === 'guard' || k === 'cover';
    const free = k === 'site' || k === 'mid' || k === 'sweep';
    if ((anchor || free) && this.lastSeen) {
      const age = t - this.lastSeenAt;
      const d = Math.hypot(this.lastSeen[0] - s.x, this.lastSeen[2] - s.z);
      if (age > 20 && age < 300 && d < (anchor ? 13 : 30)) return { kind: 'hunt', at: [this.lastSeen[0], this.lastSeen[2], this.lastSeen[1]] };
    }
    if (free) {
      const sweep = k === 'sweep';
      let best: Spot | null = null;
      let bestAge = sweep ? 900 : 150;
      for (const sp of w.boards[me.team].spots.values()) {
        const age = t - sp.tick;
        if (age >= bestAge || Math.hypot(sp.x - s.x, sp.z - s.z) > (sweep ? 70 : 28)) continue;
        best = sp;
        bestAge = age;
      }
      if (best) return { kind: 'support', at: [best.x, best.z, best.y] };
    }
    return base;
  }

  /** 本职工作：进攻方去炸弹点安放、守炸弹；防守方守点、转点、回防拆弹 */
  private duty(me: BotSelf, w: BotWorld): Task {
    const s = me.state;
    const t = w.tick;
    if (w.mode !== 'bomb' || w.phase === 'warmup') return { kind: 'sweep' };
    const sites = MAP.bombSites;

    if (s.side === SIDE_ATTACK) {
      if (w.bomb) {
        // 下包之后：在看得到炸弹的位置架着回防路线
        const b = w.bomb;
        return { kind: 'guard', hold: { center: [b.x, b.z, b.y], radius: 10, watch: hints(siteNear(b.x, b.z)).atkWatch, must: [b.x, b.y + 0.3, b.z] } };
      }
      const k = Math.min(w.attackSite, sites.length - 1);
      const carrying = s.inv[SLOT_BOMB] === BOMB;
      // 路线：大部队（包括带包的人）走主路一起推进；一小部分人绕侧路，从另一个口子进点，形成夹击。
      // 路线上的点依次经过：走到跟前，或者已经比它离炸弹点更近（本来就在前面），就算过了
      const route = this.route < 0.3 && !carrying ? hints(k).flank : hints(k).main;
      const mark = sites[k].mark;
      const dMark = Math.hypot(mark[0] - s.x, mark[1] - s.z);
      let via: P2 | null = null;
      while (this.viaI < route.length) {
        const wp = route[this.viaI];
        const passed = bombSiteAt(s.x, s.z) === k || reached(wp, s, 3.5) ||
          dMark < Math.hypot(wp[0] - mark[0], wp[1] - mark[1]) - 2;
        if (!passed) {
          via = wp;
          break;
        }
        this.viaI++;
      }
      if (carrying) {
        this.plantSpot ??= randomPointIn(sites[k].zone, siteY(k)) ?? siteMark(k);
        if (via) return { kind: 'via', at: via };
        return { kind: 'plant', at: this.plantSpot };
      }
      if (w.bombDrop) {
        // 炸弹掉了：离得最近的人去捡，其他人继续
        const d = Math.hypot(w.bombDrop[0] - s.x, w.bombDrop[2] - s.z);
        let nearest = true;
        for (const o of w.players) {
          if (o.team !== me.team || o.id === me.id) continue;
          if (Math.hypot(w.bombDrop[0] - o.x, w.bombDrop[2] - o.z) < d - 0.5) nearest = false;
        }
        if (nearest || d < 10) return { kind: 'fetch', at: [w.bombDrop[0], w.bombDrop[2], w.bombDrop[1]] };
      }
      if (via) return { kind: 'via', at: via };
      return { kind: 'site', hold: { center: siteMark(k), radius: 8, watch: hints(k).atkWatch } };
    }

    if (w.bomb) {
      // 回防：离炸弹最近的人去拆，已经到附近的其他人找位置掩护
      const b = w.bomb;
      const d = Math.hypot(b.x - s.x, b.z - s.z);
      let closer = 0;
      for (const o of w.players) {
        if (o.team !== me.team || o.id === me.id) continue;
        if (Math.hypot(b.x - o.x, b.z - o.z) < d - 0.5) closer++;
      }
      if (closer === 0 || d > 13) return { kind: 'retake', at: [b.x, b.z, b.y] };
      return { kind: 'cover', hold: { center: [b.x, b.z, b.y], radius: 8, watch: [[b.x, b.z, b.y], ...hints(siteNear(b.x, b.z)).defWatch], must: [b.x, b.y + 0.3, b.z] } };
    }

    // 开局站位：两人守 A、两人守 B、一人在中路机动
    const r = me.rank % 5;
    let home = r === 2 ? -1 : r === 0 || r === 3 ? 0 : 1;
    if (sites.length < 2) home = 0;
    const board = w.boards[me.team];
    if (t >= this.rotCheckAt && sites.length >= 2) {
      this.rotCheckAt = t + 30;
      // 转过去之后就留在那边，除非敌人又明显转去了另一个点
      // 最近几秒在哪个点附近看到了敌人（看到带包的算三个人）
      const threat = sites.map(() => 0);
      for (const sp of board.spots.values()) {
        if (t - sp.tick > 480) continue;
        sites.forEach((b, i) => {
          if (Math.hypot(sp.x - b.mark[0], sp.z - b.mark[1]) < 20) threat[i] += sp.carrier ? 3 : 1;
        });
      }
      for (let i = 0; i < 2; i++) {
        // 对面点压力大、自己这边没人来：机动位和副手先转点，敌人全压过去了就全员转
        const now = this.rotSite >= 0 ? this.rotSite : home;
        if (i !== now && threat[i] >= 2 && threat[1 - i] === 0 && (r >= 2 || threat[i] >= 3)) this.rotSite = i;
      }
    }
    if (this.rotSite >= 0) home = this.rotSite;
    if (home < 0) {
      // 机动位：很久没有任何敌情就往前摸，找找人在哪
      let quiet = w.liveFor > 40 * 60;
      for (const sp of board.spots.values()) if (t - sp.tick < 900) quiet = false;
      if (quiet) return { kind: 'sweep' };
      return { kind: 'mid', hold: MAP.ai.mid };
    }
    return { kind: `hold${home}`, hold: { center: siteMark(home), radius: 9, watch: hints(home).defWatch } };
  }

  /** 搜点：挑一个有点距离、最近没去过的位置；有敌情就往敌情那边靠 */
  private pickSweep(s: PlayerState, board: TeamBoard, t: number): P2 {
    let intel: Spot | null = null;
    for (const sp of board.spots.values()) if (t - sp.tick < 1200 && (!intel || sp.tick > intel.tick)) intel = sp;
    const points = MAP.ai.sweep;
    let best = points[0];
    let bestScore = -Infinity;
    for (const p of points) {
      const d = Math.hypot(p[0] - s.x, p[1] - s.z);
      if (d < 12) continue;
      let score = Math.random() * 4 - Math.abs(d - 26) * 0.08;
      if (intel) score -= Math.hypot(p[0] - intel.x, p[1] - intel.z) * 0.15;
      if (this.visited.includes(p)) score -= 5;
      if (score > bestScore) {
        bestScore = score;
        best = p;
      }
    }
    this.visited.push(best);
    if (this.visited.length > 6) this.visited.shift();
    return randomPointNear(best[0], best[1], 2.5) ?? best;
  }

  // ---------------------------------------------------------------- 赶路 / 站位

  private travel(me: BotSelf, w: BotWorld, cmd: BotCmd) {
    const s = me.state;
    const t = w.tick;
    const board = w.boards[me.team];

    // 刚躲到掩体后面换弹：换完再出去
    if (s.reload > 0 && this.lastSeen && t - this.lastSeenAt < 240) {
      this.turnTo(yawTo(this.lastSeen[0] - s.x, this.lastSeen[2] - s.z), 0, 0.2);
      this.stuckAt = 0;
      return;
    }
    // 自己扔的闪光弹还没炸：等它炸完再上（照得到自己的话背过身）
    if (t < this.lookAwayUntil) {
      this.turnTo(this.lookAwayYaw, 0, 0.35);
      this.stuckAt = 0;
      return;
    }

    const task = this.objective(me, w);
    // 守点时被手里的枪够不着的敌人盯上（自己拿的是手枪、霰弹枪之类）：
    // 换到他看不到的位置继续守，等他走近了再打
    if (this.holding && task.hold && task.kind === this.goalKind && this.farThreat && t - this.farThreatAt < 30 && t >= this.coverAt) {
      this.coverAt = t + 90;
      const c = this.findCover(s, this.farThreat);
      if (c) {
        this.goal = c;
        board.claims.set(me.id, c);
        this.repathAt = 0;
        this.holdUntil = t + Math.round(rnd(1500, 2700));
      }
    }
    let arrived = !!this.goal && reached(this.goal, s, 0.7);
    // 守了一阵该换位置了 / 这个点搜完了
    const expired = arrived && !task.at && this.holdUntil > 0 && t >= this.holdUntil;
    if (task.kind !== this.goalKind || !this.goal || expired) {
      const prev = task.kind === this.goalKind ? this.goal : null;
      this.goalKind = task.kind;
      if (task.at) {
        this.goal = task.at;
        this.watch = [];
        board.claims.delete(me.id);
      } else if (task.hold) {
        const sight = REACH[WEAPONS[s.inv[this.pickSlot(s, t, 0)]]?.model ?? 'knife'] * 1.15;
        const h = pickHold(task.hold, board.claims, me.id, prev, sight);
        this.goal = h.at;
        this.watch = h.watch;
        this.watchI = Math.floor(Math.random() * h.watch.length);
        board.claims.set(me.id, h.at);
      } else {
        this.goal = this.pickSweep(s, board, t);
        this.watch = [];
        board.claims.delete(me.id);
      }
      this.holdUntil = 0;
      this.repathAt = 0;
      this.stuckCount = 0;
      arrived = false;
    } else if (task.at && (task.at[0] !== this.goal[0] || task.at[1] !== this.goal[1] || task.at[2] !== this.goal[2])) {
      this.goal = task.at;
      this.repathAt = Math.min(this.repathAt, t + 20);
      arrived = reached(this.goal, s, 0.7);
    }
    if (arrived && task.kind === 'hunt') {
      // 搜过了没人，回去干正事
      this.lastSeen = null;
    }
    // 守点：架 25～45 秒再换位置；搜点：看一眼就走
    if (arrived && !this.holdUntil) this.holdUntil = t + Math.round(task.hold ? rnd(1500, 2700) : rnd(20, 60));
    this.holding = arrived && !!task.hold;

    const goal = this.goal!;
    if (t >= this.repathAt) {
      if (pathTick !== t) {
        pathTick = t;
        pathCount = 0;
      }
      if (pathCount < 2) {
        pathCount++;
        this.repathAt = t + Math.round(rnd(90, 150));
        this.path = findPath(s.x, s.z, goal[0], goal[1], s.y, goal[2]) ?? [goal];
        this.pathI = 0;
      } else if (this.repathAt === 0) {
        // 换了目的地但这一 tick 轮不到自己寻路：先别按旧路线走
        this.path = [[s.x, s.z, s.y]];
        this.pathI = 0;
      }
    }
    while (this.pathI < this.path.length - 1 && reached(this.path[this.pathI], s, 0.45)) this.pathI++;
    const wp = this.path[this.pathI] ?? goal;
    const dx = wp[0] - s.x, dz = wp[1] - s.z;
    const dist = Math.hypot(dx, dz);
    const goalDist = Math.hypot(goal[0] - s.x, goal[1] - s.z);
    const atGoal = reached(goal, s, 0.6);

    // ---- 进攻方开局头几秒、还在离交火线很远的地方：拿刀跑得快，快到交火距离前换回枪 ----
    let calm = t - this.dangerAt > 360 && t - this.lastSeenAt > 360 && w.phase !== 'freeze';
    if (calm) {
      for (const sp of board.spots.values()) {
        if (t - sp.tick < 360 && Math.hypot(sp.x - s.x, sp.z - s.z) < 40) calm = false;
      }
    }
    const safe = s.side === SIDE_ATTACK &&
      MAP.ai.knifeZones.some((z) => s.x >= z.minX && s.x <= z.maxX && s.z >= z.minZ && s.z <= z.maxZ);
    this.knifeRun = calm && safe && w.liveFor > 0 && w.liveFor < 240 && goalDist > (this.knifeRun ? 12 : 20);

    // ---- 视角 ----
    // 赶路时看前方的拐角（快到拐角时提前看向下一段路）；听到动静、队友报点先转头；
    // 守点时架住一个方向，隔几秒换一个方向看
    let yaw = dist > 0.2 ? yawTo(dx, dz) : this.aimYaw;
    if (dist < 1.6 && this.pathI < this.path.length - 1) {
      const nx = this.path[this.pathI + 1];
      yaw = yawTo(nx[0] - s.x, nx[1] - s.z);
    }
    const flashYaw = this.friendlyFlash(me, w);
    if (flashYaw !== null) {
      yaw = flashYaw;
    } else if (this.alertYaw !== null && t < this.alertUntil) {
      yaw = this.alertYaw;
    } else if (this.lastSeen && t - this.lastSeenAt < 75) {
      yaw = yawTo(this.lastSeen[0] - s.x, this.lastSeen[2] - s.z);
    } else if (atGoal) {
      // 队友刚报了附近的敌情：先转过去盯着
      let call: Spot | null = null;
      for (const sp of board.spots.values()) {
        if (t - sp.tick < 150 && Math.hypot(sp.x - s.x, sp.z - s.z) < 35 && (!call || sp.tick > call.tick)) call = sp;
      }
      if (call) {
        yaw = yawTo(call.x - s.x, call.z - s.z);
      } else if (this.watch.length) {
        if (t >= this.watchUntil) {
          this.watchUntil = t + Math.round(rnd(150, 330));
          this.watchI = (this.watchI + 1) % this.watch.length;
        }
        const p = this.watch[this.watchI % this.watch.length];
        yaw = yawTo(p[0] - s.x, p[1] - s.z) + Math.sin(t / 53 + me.id) * 0.06;
      } else {
        yaw = this.aimYaw + 0.05;
      }
    }
    this.turnTo(yaw, 0, 0.22);

    const def = WEAPONS[s.inv[s.slot]];
    const canReload = !!def && def.mag > 0 && def.kind !== 'grenade' && s.reload === 0 && s.reserve[s.slot] > 0;
    if (atGoal) {
      this.stuckAt = 0;
      // 没事的时候把子弹补满；爱蹲的人守点时蹲着
      if (canReload && s.ammo[s.slot] < def.mag * 0.5 && t - this.noTargetSince > 60) cmd.b |= BTN.RELOAD;
      if (task.hold && this.crouchy) cmd.b |= BTN.CROUCH;
      return;
    }

    this.steer(cmd, dx, dz);
    // 带包的人不打头阵：身后不远有队友、自己却冲在最前面，就放慢等队友先进点
    if (task.kind === 'plant' && goalDist > 5 && goalDist < 32) {
      let ahead = false, behind = false;
      for (const o of w.players) {
        if (o.team !== me.team || o.id === me.id) continue;
        if (Math.hypot(o.x - goal[0], o.z - goal[1]) < goalDist + 1) ahead = true;
        else if (Math.hypot(o.x - s.x, o.z - s.z) < 22) behind = true;
      }
      if (!ahead && behind) cmd.b |= BTN.WALK;
    }
    // 防守方摸到守点位置的最后几步静步走，不暴露脚步声
    if (task.hold && s.side !== SIDE_ATTACK && goalDist < 4 && calm) cmd.b |= BTN.WALK;
    if (canReload && s.ammo[s.slot] < def.mag * 0.35 && t - this.noTargetSince > 45) cmd.b |= BTN.RELOAD;

    // ---- 卡住了：跳一下、横着挪一挪，再重新找路 ----
    if (t < this.unstickUntil) {
      cmd.b |= this.unstickDir > 0 ? BTN.RIGHT : BTN.LEFT;
      if (this.unstickUntil - t === 14) cmd.b |= BTN.JUMP;
    }
    if (!this.stuckAt) {
      this.stuckAt = t;
      this.stuckX = s.x;
      this.stuckZ = s.z;
    } else if (t - this.stuckAt >= 40) {
      if (Math.hypot(s.x - this.stuckX, s.z - this.stuckZ) < 0.35) {
        this.stuckCount++;
        this.unstickUntil = t + 15;
        this.unstickDir = Math.random() < 0.5 ? -1 : 1;
        this.repathAt = t + 16;
        if (this.stuckCount >= 3) {
          this.goal = null;
          this.stuckCount = 0;
          if (task.kind === 'hunt') this.lastSeen = null;
        }
      } else {
        this.stuckCount = 0;
      }
      this.stuckAt = t;
      this.stuckX = s.x;
      this.stuckZ = s.z;
    }
  }
}
