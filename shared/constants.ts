// 客户端和服务端共用的常量。改动这里会同时影响两端的模拟，务必两端一起重新加载。

export const TICK_RATE = 60;
export const TICK_DT = 1 / TICK_RATE;
export const TICK_MS = 1000 / TICK_RATE;

/** 每隔几个 tick 发一次快照（2 = 30Hz） */
export const SNAPSHOT_EVERY = 2;
/** 其他玩家的插值延迟（tick），100ms */
export const INTERP_DELAY_TICKS = 6;
/** 服务器保留多少 tick 的位置历史用于延迟补偿 */
export const HISTORY_TICKS = 60;

export const SPAWN_PROTECT_TICKS = 2 * TICK_RATE;
export const MAX_HP = 100;
export const MAX_PLAYERS = 16;
export const DEFAULT_PORT = 37650;

// ---- 回合与经济 ----
export type Phase = 'warmup' | 'freeze' | 'live' | 'end' | 'over';
/** 先赢多少回合获得整场比赛 */
export const ROUNDS_TO_WIN = 8;
export const START_MONEY = 800;
export const MAX_MONEY = 16000;
export const WIN_REWARD = 3250;
/** 输掉回合的补偿：基础 + 每次连败递增，有上限 */
export const LOSS_BASE = 1400;
export const LOSS_STEP = 500;
export const LOSS_MAX = 3400;
/** 热身阶段死亡后多久复活 */
export const WARMUP_RESPAWN_TICKS = 2 * TICK_RATE;
/** 双方都有人后，多久开赛 */
export const MATCH_COUNTDOWN_TICKS = 6 * TICK_RATE;
/** 回合开始的冻结（购买）时间 */
export const FREEZE_TICKS = 5 * TICK_RATE;
/** 冻结结束后还能继续购买的时间 */
export const BUY_TICKS = 20 * TICK_RATE;
export const ROUND_TICKS = 115 * TICK_RATE;
export const ROUND_END_TICKS = 5 * TICK_RATE;
/** 整场打完后停留多久（显示总积分面板），然后自动开下一场 */
export const MATCH_OVER_TICKS = 15 * TICK_RATE;

// ---- 积分与评选 ----
/** 个人积分：击杀、助攻、安放 / 拆除炸弹、回合 MVP 各得多少分 */
export const SCORE = { kill: 2, assist: 1, plant: 2, defuse: 2, mvp: 1 } as const;
/** 对一个敌人造成至少这么多伤害、但最后一枪不是自己打的，算一次助攻 */
export const ASSIST_DAMAGE = 40;
/** 整场比赛总积分前三名的称号 */
export const RANK_TITLES = ['战神', '王牌', '悍将'] as const;

// ---- 爆破模式 ----
/** bomb：爆破（默认）；elim：只比团队歼灭 */
export type GameMode = 'bomb' | 'elim';
/** 阵营：进攻方在地图西侧出生，防守方在东侧。上半场结束后两队交换阵营 */
export const SIDE_ATTACK = 0;
export const SIDE_DEFEND = 1;
export const SIDE_NAMES = ['进攻方', '防守方'] as const;
/** 打完多少回合后交换攻守 */
export const HALF_ROUNDS = ROUNDS_TO_WIN - 1;
export const PLANT_TICKS = 3 * TICK_RATE;
export const DEFUSE_TICKS = 10 * TICK_RATE;
export const DEFUSE_KIT_TICKS = 5 * TICK_RATE;
/** 安放后多久爆炸 */
export const BOMB_TICKS = 40 * TICK_RATE;
/** 拆弹时离炸弹的最大水平距离（米） */
export const DEFUSE_RANGE = 1.6;
/** 爆炸半径与中心伤害（不受墙阻挡） */
export const BOMB_RADIUS = 20;
export const BOMB_DAMAGE = 250;
/** 炸弹爆炸 / 拆除成功赢得回合的奖励 */
export const BOMB_WIN_REWARD = 3500;
export const PLANT_REWARD = 300;
export const DEFUSE_REWARD = 300;
/** 进攻方安放了炸弹但最终输掉回合，每人额外补偿 */
export const PLANT_LOSS_BONUS = 800;

/** 输入按键位 */
export const BTN = {
  FWD: 1,
  BACK: 2,
  LEFT: 4,
  RIGHT: 8,
  JUMP: 16,
  CROUCH: 32,
  WALK: 64,
  FIRE: 128,
  RELOAD: 256,
  /** 右键：开镜 */
  ALT: 512,
  /** G：丢弃武器 */
  DROP: 1024,
  /** E：拆弹 */
  USE: 2048,
} as const;

/** 移动物理参数（单位：米、秒） */
export const PHYS = {
  gravity: 20,
  jumpSpeed: 6.3,
  runSpeed: 5.6,
  walkSpeed: 2.8,
  crouchSpeed: 1.9,
  groundAccel: 10,
  airAccel: 12,
  airSpeedCap: 0.7,
  friction: 6,
  stopSpeed: 2,
  maxFall: 40,
  halfWidth: 0.3,
  standHeight: 1.8,
  crouchHeight: 1.2,
  standEye: 1.65,
  crouchEye: 1.05,
  stepHeight: 0.45,
} as const;

export const TEAM_NAMES = ['蓝队', '橙队'] as const;
export const TEAM_COLORS = [0x3b82f6, 0xf97316] as const;
export const TEAM_CSS = ['#60a5fa', '#fb923c'] as const;
