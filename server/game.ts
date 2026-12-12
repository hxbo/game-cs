// 服务器权威的游戏逻辑：回合流程、经济、爆破（安放 / 拆除 / 爆炸）、输入处理、
// 命中判定（带延迟补偿）、武器掉落、投掷物（高爆 / 闪光 / 烟雾 / 燃烧）、AI 队员，
// 以及个人数据：伤害报告、助攻、回合 MVP、整场的积分排名。
import type { WebSocket } from 'ws';
import {
  ASSIST_DAMAGE, BELL, BOMB_DAMAGE, BOMB_RADIUS, BOMB_TICKS, BOMB_WIN_REWARD, BUY_TICKS, DEFUSE_REWARD, DRUM, FREEZE_TICKS, HALF_ROUNDS,
  HISTORY_TICKS, LOSS_BASE, LOSS_MAX, LOSS_STEP, MATCH_COUNTDOWN_TICKS, MATCH_OVER_TICKS, MAX_HP, MAX_MONEY,
  MAX_PLAYERS, PHYS, PLANT_LOSS_BONUS, PLANT_REWARD, RANK_TITLES, ROUND_END_TICKS, ROUND_TICKS, ROUNDS_TO_WIN, SCORE,
  SIDE_ATTACK, SIDE_DEFEND, SNAPSHOT_EVERY, SPAWN_PROTECT_TICKS, START_MONEY, STORM, TEAM_NAMES, TICK_DT, TICK_MS,
  WARMUP_RESPAWN_TICKS, WIN_REWARD, stormLevel, type GameMode, type Phase,
} from '../shared/constants';
import {
  NADE, blockedByWorld, createNade, fireGround, fireReaches, flashDuration, heDamage, nadeDone, stepNade, type Nade,
} from '../shared/grenade';
import { MAP, MAP_IDS, getMap, setMap, type SpawnPoint, type Vec3 } from '../shared/map';
import { raycastPlayer, raycastWorld, sweepAxis, ZONE_BODY, ZONE_HEAD, ZONE_LEGS } from '../shared/physics';
import {
  aimDir, createPlayerState, eyeHeight, giveWeapon, stepPlayer,
  type InputCmd, type PlayerState, type SimEvent,
} from '../shared/sim';
import { BOMB, DRUM_KILL, FLASH, HE, INCENDIARY, SLOT_BOMB, SLOTS, SMOKE, WEAPONS, weaponName } from '../shared/weapons';
import { BotBrain, DIFFICULTY, DIFFICULTY_IDS, botDifficulty, newBoard, setBotDifficulty, type BotWorld, type TeamBoard } from './bots';

interface Client {
  id: number;
  /** AI 队员没有连接 */
  ws: WebSocket | null;
  bot: BotBrain | null;
  name: string;
  team: number;
  joined: boolean;
  state: PlayerState | null;
  hp: number;
  alive: boolean;
  /** 是否参与当前回合（回合中途加入的玩家要等下一回合） */
  inRound: boolean;
  /** 下一次出生时重置金钱和装备（新比赛、换队） */
  resetEconomy: boolean;
  life: number;
  respawnAt: number;
  protectUntil: number;
  ack: number;
  /** 输入配额：每个服务器 tick +1，每条输入 -1，防止客户端加速 */
  budget: number;
  kills: number;
  deaths: number;
  rtt: number;
  /** 被闪光弹致盲到哪个 tick（AI 在这之前看不见人） */
  blindUntil: number;
  // ---- 整场比赛的个人数据（开赛时清零） ----
  assists: number;
  /** 爆头击杀数 */
  headshots: number;
  /** 对敌人造成的伤害总和（只算实际扣掉的血） */
  dmg: number;
  mvps: number;
  plants: number;
  defuses: number;
  // ---- 本回合的数据（评 MVP 用） ----
  rKills: number;
  rDmg: number;
}

/** 新玩家的个人数据 */
const blankStats = () => ({ assists: 0, headshots: 0, dmg: 0, mvps: 0, plants: 0, defuses: 0, rKills: 0, rDmg: 0 });

/** 飞行中的投掷物 */
interface ServerNade extends Nade {
  id: number;
  owner: number;
  team: number;
  /** 预计的引爆位置（高爆 / 闪光弹），AI 用它提前躲开或者背过身 */
  end: Vec3;
}

interface Smoke {
  id: number;
  x: number; y: number; z: number;
  until: number;
}

/** 燃烧弹烧起来的一团火：地面上的一个圆 */
interface Fire {
  id: number;
  x: number; y: number; z: number;
  until: number;
  owner: number;
  team: number;
  /** 从火焰中心上方多高算视线（见 fireReaches）：燃烧弹 0.45，油桶的火要高过桶顶 */
  lift: number;
}

/** 地图上的一个油桶在本回合的状态（位置在 MAP.drums 里，下标一一对应） */
interface DrumState {
  hp: number;
  /** 已经炸了（桶的残骸还在原地挡路） */
  dead: boolean;
  /** 耐久打光了：到这个 tick 爆炸；0 表示还没被引爆 */
  boomAt: number;
  /** 谁引爆的（爆炸和留下的火都算在他头上） */
  by: number;
  team: number;
}

/** 油桶顶上方一点：爆炸、火焰都从这里算有没有被墙挡住（桶自己的碰撞块不挡） */
const drumTop = (i: number): Vec3 => [MAP.drums[i][0], MAP.drums[i][1] + DRUM.h + 0.2, MAP.drums[i][2]];

export interface GameOptions {
  /** 每队用 AI 补齐到多少人；0 表示不要 AI */
  bots?: number;
  /** 两队分别补齐到多少人（优先于 bots） */
  teamSize?: [number, number];
}

/** 每队最多用 AI 补到几人 */
export const MAX_TEAM_SIZE = 8;

const clampSize = (v: unknown, fallback: number) => {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.max(0, Math.min(MAX_TEAM_SIZE, n)) : fallback;
};

/** 启动界面要显示的房间信息 */
export interface RoomInfo {
  map: string;
  maps: { id: string; name: string }[];
  size: [number, number];
  /** AI 的水平，以及可选的档位（从易到难） */
  ai: string;
  ais: { id: string; name: string; desc: string }[];
  /** 房间里的真人数；大于 0 时房间设置已锁定 */
  humans: number;
  mode: GameMode;
}

const BOT_NAMES = ['阿杰', '老猫', '小刀', '大熊', '飞鱼', '石头', '夜鹰', '阿凯', '铁柱', '狐狸', '山羊', '闪电', '老王', '豆包'];

interface Drop {
  id: number;
  weapon: number;
  ammo: number;
  reserve: number;
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  yaw: number;
  owner: number;
  ownerUntil: number;
  rest: boolean;
}

/** 已安放的炸弹 */
interface Bomb {
  x: number; y: number; z: number;
  site: number;
  /** 爆炸的 tick */
  at: number;
  planter: number;
  defused: boolean;
  exploded: boolean;
}

interface HistPos { x: number; y: number; z: number; crouch: boolean; alive: boolean }
interface HistEntry { tick: number; pos: Map<number, HistPos> }

const r3 = (v: number) => Math.round(v * 1000) / 1000;
const HIST_LEN = HISTORY_TICKS + 4;
const MAX_DROPS = 40;

function shuffle<T>(a: T[]): T[] {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export class Game {
  private clients = new Map<number, Client>();
  private nextId = 1;
  private tick = 0;
  private history: (HistEntry | null)[] = new Array(HIST_LEN).fill(null);
  private rosterDirty = false;

  // ---- 回合状态 ----
  private phase: Phase = 'warmup';
  private phaseEnd = 0;
  private buyEnd = 0;
  private matchStartAt = 0;
  private round = 0;
  private score = [0, 0];
  private lossStreak = [0, 0];
  private lastWinner = -1;
  private lastReason = '';
  /** 上半场结束后交换攻守：false 时蓝队（0）进攻 */
  private swapped = false;
  private bomb: Bomb | null = null;

  private drops: Drop[] = [];
  private nextDropId = 1;

  private nades: ServerNade[] = [];
  private smokes: Smoke[] = [];
  private fires: Fire[] = [];
  private nextNadeId = 1;
  /** 本回合的伤害账本：攻击者 → 受害者 → { 伤害, 命中次数 }。伤害报告、助攻、MVP 都从这里算 */
  private dmgLog = new Map<number, Map<number, { d: number; n: number }>>();
  /** 上一回合的 MVP：[id, 名字, 理由] */
  private lastMvp: [number, string, string] | null = null;
  /** 两队各用 AI 补到几人（0 表示这队不补 AI） */
  private teamSize: [number, number];
  /** 本回合进攻方 AI 打算去的炸弹点 */
  private attackSite = 0;
  /** 两队 AI 各自共享的敌情和站位 */
  private boards: TeamBoard[] = [newBoard(), newBoard()];
  private liveAt = 0;
  /** 油桶，和 MAP.drums 一一对应 */
  private drums: DrumState[] = [];
  /** 每口铜钟上一次被敲响的 tick */
  private bellAt: number[] = [];
  /** 本回合的沙尘暴：[开始 tick, 结束 tick]；没有为 null */
  private storm: [number, number] | null = null;

  constructor(readonly mode: GameMode = 'bomb', opts: GameOptions = {}) {
    const bots = clampSize(opts.bots, 0);
    this.teamSize = [clampSize(opts.teamSize?.[0], bots), clampSize(opts.teamSize?.[1], bots)];
    this.resetProps();
  }

  /** 新回合 / 换地图：油桶复原，沙尘暴取消 */
  private resetProps() {
    this.drums = MAP.drums.map(() => ({ hp: DRUM.hp, dead: false, boomAt: 0, by: 0, team: -1 }));
    this.bellAt = MAP.bells.map(() => -9999);
    this.storm = null;
  }

  roomInfo(): RoomInfo {
    return {
      map: MAP.id,
      maps: MAP_IDS.map((id) => ({ id, name: getMap(id).name })),
      size: [...this.teamSize],
      ai: botDifficulty(),
      ais: DIFFICULTY_IDS.map((id) => ({ id, name: DIFFICULTY[id].name, desc: DIFFICULTY[id].desc })),
      humans: this.teamCounts(true).reduce((a, b) => a + b, 0),
      mode: this.mode,
    };
  }

  /**
   * 房间里还没有真人时，第一个进来的人在启动界面选的地图、两队人数和 AI 水平生效；
   * 已经有人在玩就沿用当前设置。
   */
  private configure(cfg: any) {
    if (!cfg || typeof cfg !== 'object' || this.teamCounts(true).some((n) => n > 0)) return;
    const size: [number, number] = Array.isArray(cfg.size)
      ? [clampSize(cfg.size[0], this.teamSize[0]), clampSize(cfg.size[1], this.teamSize[1])]
      : this.teamSize;
    const mapId = typeof cfg.map === 'string' && MAP_IDS.includes(cfg.map) ? cfg.map : MAP.id;
    const ai = typeof cfg.ai === 'string' && Object.hasOwn(DIFFICULTY, cfg.ai) ? cfg.ai : botDifficulty();
    const changed = mapId !== MAP.id || size[0] !== this.teamSize[0] || size[1] !== this.teamSize[1] || ai !== botDifficulty();
    this.teamSize = size;
    if (ai !== botDifficulty()) {
      // 难度只对之后新加入的 AI 生效：没有真人时 AI 本来就都离场了，万一还有留下的也一起换掉
      for (const c of this.joinedClients()) if (c.bot) this.clients.delete(c.id);
      setBotDifficulty(ai);
    }
    if (mapId !== MAP.id) {
      // 没有真人时 AI 已经全部离场；这里把上一张图留下的东西清干净
      for (const c of this.joinedClients()) if (c.bot) this.clients.delete(c.id);
      setMap(mapId);
      this.phase = 'warmup';
      this.matchStartAt = 0;
      this.score = [0, 0];
      this.lossStreak = [0, 0];
      this.round = 0;
      this.swapped = false;
      this.bomb = null;
      this.drops = [];
      this.nades = [];
      this.smokes = [];
      this.fires = [];
      this.dmgLog.clear();
      this.resetProps();
      this.boards = [newBoard(), newBoard()];
      this.history.fill(null);
    }
    if (changed) console.log(`[*] 房间设置：地图 ${MAP.name} · ${TEAM_NAMES[0]} ${size[0]} 人 / ${TEAM_NAMES[1]} ${size[1]} 人 · AI ${DIFFICULTY[ai].name}`);
  }

  /** 队伍当前所在的阵营（SIDE_ATTACK / SIDE_DEFEND），也决定出生点和购买区 */
  private sideOf(team: number): number {
    return this.swapped ? 1 - team : team;
  }

  private teamOfSide(side: number): number {
    return this.swapped ? 1 - side : side;
  }

  start() {
    let next = performance.now();
    setInterval(() => {
      const now = performance.now();
      let n = 0;
      while (now >= next && n < 6) {
        this.step();
        next += TICK_MS;
        n++;
      }
      if (now - next > 250) next = now; // 严重落后时放弃追赶
    }, 4);
  }

  addConnection(ws: WebSocket) {
    const c: Client = {
      id: this.nextId++, ws, bot: null, name: '', team: 0, joined: false, state: null,
      hp: MAX_HP, alive: false, inRound: false, resetEconomy: false, life: 0,
      respawnAt: 0, protectUntil: 0, ack: 0, budget: 10, kills: 0, deaths: 0, rtt: 0, blindUntil: 0,
      ...blankStats(),
    };
    this.clients.set(c.id, c);
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg: any;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg && typeof msg === 'object') this.onMessage(c, msg);
    });
    ws.on('close', () => this.onClose(c));
    ws.on('error', () => {});
  }

  // ---------------------------------------------------------------- 消息

  private onMessage(c: Client, m: any) {
    switch (m.t) {
      case 'join': return this.onJoin(c, m);
      case 'i': return this.onInput(c, m);
      case 'ping':
        this.send(c, { t: 'po', c: m.c });
        if (typeof m.rtt === 'number' && Number.isFinite(m.rtt)) c.rtt = Math.max(0, Math.min(9999, Math.round(m.rtt)));
        return;
      case 'c': return this.onChat(c, m);
      case 'team': return this.onTeamSwitch(c);
    }
  }

  private onJoin(c: Client, m: any) {
    if (c.joined) return;
    if (this.joinedClients().filter((o) => !o.bot).length >= MAX_PLAYERS) {
      this.send(c, { t: 'full' });
      c.ws?.close();
      return;
    }
    const name = String(m.name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 16);
    c.name = name || `玩家${c.id}`;
    this.configure(m.room);
    c.team = this.pickTeam();
    c.joined = true;
    this.send(c, { t: 'w', id: c.id, team: c.team, tick: this.tick, map: MAP.name, mapId: MAP.id, mode: this.mode });
    this.send(c, this.roundMsg());
    this.enterTeam(c);
    this.system(`${c.name} 加入了${TEAM_NAMES[c.team]}`);
    this.rosterDirty = true;
    console.log(`[+] ${c.name} (#${c.id}) 加入 ${TEAM_NAMES[c.team]}`);
    this.syncBots();
  }

  /** 新加入或换队后：热身/冻结阶段直接出生，否则等下一回合 */
  private enterTeam(c: Client) {
    if (this.phase === 'warmup') {
      this.spawnWarmup(c);
    } else if (this.phase === 'freeze') {
      c.resetEconomy = true;
      this.spawnForRound(c, this.freeSpawn(c.team));
    } else {
      const money = c.state && !c.resetEconomy ? c.state.money : START_MONEY;
      const side = this.sideOf(c.team);
      c.state = createPlayerState(MAP.spawns[side][0], side, money);
      c.alive = false;
      c.inRound = false;
      c.hp = 0;
    }
  }

  private onInput(c: Client, m: any) {
    if (!c.joined || !c.alive || !c.state) return;
    if (m.l !== c.life) return;
    const seq = m.seq;
    if (!Number.isInteger(seq) || seq <= c.ack) return;
    const yaw = Number(m.yaw);
    const pitch = Number(m.pitch);
    if (!Number.isFinite(yaw) || !Number.isFinite(pitch)) return;
    if (c.budget < 1) return;
    c.budget--;
    const cmd: InputCmd = {
      seq, b: m.b | 0, yaw, pitch, w: m.w | 0,
      buy: Number.isInteger(m.buy) ? m.buy : -1,
      rt: Number(m.rt), l: m.l,
    };
    this.applyCmd(c, cmd);
  }

  /** 执行一条输入（真人和 AI 共用），并处理它产生的事件 */
  private applyCmd(c: Client, cmd: InputCmd) {
    const ev: SimEvent[] = [];
    stepPlayer(c.state!, cmd, c.id, ev);
    c.ack = cmd.seq;
    for (const e of ev) {
      if (e.type === 'shot') this.fire(c, e.weapon, e.o, e.d, cmd.rt);
      else if (e.type === 'drop') this.throwDrop(c, e.weapon, e.ammo, e.reserve);
      else if (e.type === 'planted') this.onPlanted(c, e.site, e.pos);
      else if (e.type === 'defused') this.onDefused(c);
      else if (e.type === 'throw') this.spawnNade(c, e.weapon, e.o, e.v);
    }
  }

  private onChat(c: Client, m: any) {
    if (!c.joined) return;
    const text = String(m.m ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);
    if (!text) return;
    this.broadcast({ t: 'c', id: c.id, n: c.name, tm: c.team, m: text });
  }

  private onTeamSwitch(c: Client) {
    if (!c.joined) return;
    const wasAlive = c.alive;
    this.dropBomb(c);
    c.alive = false;
    c.hp = 0;
    c.team = 1 - c.team;
    if (this.phase === 'warmup') {
      c.respawnAt = this.tick + 30;
    } else {
      // 保留金钱，装备重置
      const money = c.state ? c.state.money : START_MONEY;
      const side = this.sideOf(c.team);
      c.state = createPlayerState(MAP.spawns[side][0], side, money);
      c.inRound = false;
      if (this.phase === 'freeze') this.spawnForRound(c, this.freeSpawn(c.team));
    }
    this.system(`${c.name} 切换到了${TEAM_NAMES[c.team]}`);
    this.rosterDirty = true;
    if (wasAlive) this.checkRoundEnd();
    this.syncBots();
  }

  private onClose(c: Client) {
    this.dropBomb(c);
    this.clients.delete(c.id);
    if (!c.joined) return;
    this.system(`${c.name} 离开了游戏`);
    this.rosterDirty = true;
    console.log(`[-] ${c.name} (#${c.id}) 离开`);
    this.checkRoundEnd();
    this.syncBots();
  }

  // ---------------------------------------------------------------- AI 队员

  /** 有真人在的时候，把两队分别用 AI 补到 teamSize 人；真人进来就让出位置；没有真人时不留 AI */
  private syncBots() {
    const all = this.joinedClients();
    const bots = all.filter((c) => c.bot);
    if (bots.length === all.length) {
      for (const b of bots) this.removeBot(b);
      return;
    }
    for (const team of [0, 1]) {
      let n = all.filter((c) => c.team === team).length;
      // 优先让已经阵亡的 AI 离场
      const mine = bots.filter((c) => c.team === team).sort((a, b) => Number(a.alive) - Number(b.alive));
      while (n > this.teamSize[team] && mine.length) {
        this.removeBot(mine.shift()!);
        n--;
      }
      for (; n < this.teamSize[team]; n++) this.addBot(team);
    }
  }

  private addBot(team: number) {
    const used = new Set(this.joinedClients().map((c) => c.name));
    const free = BOT_NAMES.map((n) => `AI·${n}`).filter((n) => !used.has(n));
    const c: Client = {
      id: this.nextId++, ws: null, bot: new BotBrain(), team, joined: true, state: null,
      name: free.length ? free[Math.floor(Math.random() * free.length)] : `AI·${this.nextId}`,
      hp: MAX_HP, alive: false, inRound: false, resetEconomy: false, life: 0,
      respawnAt: 0, protectUntil: 0, ack: 0, budget: 10, kills: 0, deaths: 0, rtt: 0, blindUntil: 0,
      ...blankStats(),
    };
    this.clients.set(c.id, c);
    this.enterTeam(c);
    this.rosterDirty = true;
  }

  private removeBot(c: Client) {
    this.dropBomb(c);
    this.clients.delete(c.id);
    this.rosterDirty = true;
    this.checkRoundEnd();
  }

  private botWorld(): BotWorld {
    const b = this.bomb;
    const drop = this.drops.find((d) => d.weapon === BOMB);
    const players: BotWorld['players'] = [];
    for (const c of this.clients.values()) {
      const s = c.state;
      if (c.joined && c.alive && c.inRound && s) {
        players.push({ id: c.id, team: c.team, x: s.x, y: s.y, z: s.z, crouch: s.crouch, carrier: s.inv[SLOT_BOMB] === BOMB });
      }
    }
    // 已经阵亡的敌人不再算敌情
    for (const board of this.boards) {
      for (const id of board.spots.keys()) {
        const c = this.clients.get(id);
        if (!c || !c.alive) board.spots.delete(id);
      }
    }
    return {
      tick: this.tick, phase: this.phase, mode: this.mode,
      liveFor: this.phase === 'live' ? this.tick - this.liveAt : 0,
      nades: this.nades.map((n) => ({ type: n.type, team: n.team, owner: n.owner, x: n.end[0], y: n.end[1], z: n.end[2], age: n.age })),
      boards: this.boards,
      bomb: b && !b.defused && !b.exploded && this.phase === 'live' ? { x: b.x, y: b.y, z: b.z, explodeAt: b.at } : null,
      bombDrop: drop ? [drop.x, drop.y, drop.z] : null,
      attackSite: this.attackSite,
      smokes: this.smokes.map((s) => ({ x: s.x, y: s.y + 1.2, z: s.z, r: WEAPONS[SMOKE].range * 0.9 })),
      fires: this.fires.map((f) => ({ x: f.x, y: f.y, z: f.z, r: WEAPONS[INCENDIARY].range, team: f.team, owner: f.owner, until: f.until, lift: f.lift })),
      drums: MAP.drums.map((p, i) => ({ x: p[0], y: p[1], z: p[2], alive: !this.drums[i]?.dead })),
      // 沙尘暴里 AI 也看不远
      sight: STORM.sightNormal - (STORM.sightNormal - STORM.sight) * stormLevel(this.storm, this.tick),
      players,
    };
  }

  private stepBots() {
    let world: BotWorld | null = null;
    // 在本队里排第几（按加入顺序）：AI 用它分配站位
    const rank = [0, 0];
    for (const c of [...this.clients.values()]) {
      if (!c.joined) continue;
      const r = rank[c.team]++;
      if (!c.bot || !c.alive || !c.state || !this.clients.has(c.id)) continue;
      world ??= this.botWorld();
      const out = c.bot.think({
        id: c.id, team: c.team, rank: r, life: c.life, hp: c.hp, state: c.state, blind: this.tick < c.blindUntil,
      }, world);
      this.applyCmd(c, { seq: c.ack + 1, b: out.b, yaw: out.yaw, pitch: out.pitch, w: out.w, buy: out.buy, rt: this.tick, l: c.life });
    }
  }

  // ---------------------------------------------------------------- 回合流程

  private joinedClients(): Client[] {
    return [...this.clients.values()].filter((c) => c.joined);
  }

  private teamCounts(humansOnly = false): number[] {
    const n = [0, 0];
    for (const c of this.clients.values()) if (c.joined && !(humansOnly && c.bot)) n[c.team]++;
    return n;
  }

  /**
   * 新来的真人：第一个人进蓝队；之后去真人少的一队（AI 会让位），
   * 但如果有一队按设定的人数已经满了，就去还有空位的那队。
   */
  private pickTeam(): number {
    const n = this.teamCounts(true);
    if (n[0] + n[1] === 0) return 0;
    const open0 = n[0] < this.teamSize[0], open1 = n[1] < this.teamSize[1];
    if (open0 !== open1) return open0 ? 0 : 1;
    if (n[0] !== n[1]) return n[0] < n[1] ? 0 : 1;
    return this.score[0] <= this.score[1] ? 0 : 1;
  }

  private updatePhase() {
    const t = this.tick;
    const n = this.teamCounts();
    const both = n[0] > 0 && n[1] > 0;
    switch (this.phase) {
      case 'warmup':
        if (!both) {
          if (this.matchStartAt) {
            this.matchStartAt = 0;
            this.sendRound();
          }
        } else if (!this.matchStartAt) {
          this.matchStartAt = t + MATCH_COUNTDOWN_TICKS;
          this.sendRound();
          this.system(`双方都有玩家了，比赛将在 ${Math.round(MATCH_COUNTDOWN_TICKS / 60)} 秒后开始`);
        } else if (t >= this.matchStartAt) {
          this.startMatch();
        }
        break;
      case 'freeze':
        if (!both) return this.toWarmup();
        if (t >= this.phaseEnd) {
          this.phase = 'live';
          this.liveAt = t;
          this.phaseEnd = t + ROUND_TICKS;
          this.buyEnd = t + BUY_TICKS;
          // 这一回合刮不刮沙尘暴、什么时候刮
          if (MAP.storm && Math.random() < STORM.chance) {
            const from = t + STORM.minDelay + Math.floor(Math.random() * (STORM.maxDelay - STORM.minDelay));
            this.storm = [from, from + STORM.ticks];
          }
          this.sendRound('live');
        }
        break;
      case 'live':
        if (!both) return this.toWarmup();
        if (this.bomb) {
          if (t >= this.bomb.at) this.explode();
        } else if (t >= this.phaseEnd) {
          this.endRoundByTime();
        }
        break;
      case 'end':
        if (!both) return this.toWarmup();
        if (t >= this.phaseEnd) {
          if (Math.max(this.score[0], this.score[1]) >= ROUNDS_TO_WIN) {
            this.phase = 'over';
            this.phaseEnd = t + MATCH_OVER_TICKS;
            this.sendRound('over');
            this.announceTop();
          } else {
            if (this.round === HALF_ROUNDS) this.halftime();
            this.startRound();
          }
        }
        break;
      case 'over':
        if (t >= this.phaseEnd) {
          if (both) this.startMatch();
          else this.toWarmup();
        }
        break;
    }
  }

  private toWarmup() {
    this.phase = 'warmup';
    this.matchStartAt = 0;
    this.score = [0, 0];
    this.round = 0;
    this.drops = [];
    this.bomb = null;
    this.nades = [];
    this.smokes = [];
    this.fires = [];
    this.dmgLog.clear();
    this.resetProps();
    for (const c of this.joinedClients()) {
      if (c.state) c.state.inv[SLOT_BOMB] = -1;
      if (!c.alive || !c.inRound) {
        c.alive = false;
        c.respawnAt = this.tick + 30;
      }
    }
    this.sendRound('warmup');
    this.system('人数不足，回到热身阶段');
    this.rosterDirty = true;
  }

  private startMatch() {
    this.score = [0, 0];
    this.lossStreak = [0, 0];
    this.round = 0;
    this.matchStartAt = 0;
    this.swapped = false;
    for (const c of this.joinedClients()) {
      c.kills = 0;
      c.deaths = 0;
      Object.assign(c, blankStats());
      c.resetEconomy = true;
    }
    this.system(`比赛开始！先赢 ${ROUNDS_TO_WIN} 回合的队伍获胜，${HALF_ROUNDS} 回合后交换${this.mode === 'bomb' ? '攻守' : '场地'}`);
    this.startRound();
  }

  /** 上半场结束：交换攻守，金钱和装备重置 */
  private halftime() {
    this.swapped = !this.swapped;
    this.lossStreak = [0, 0];
    for (const c of this.joinedClients()) c.resetEconomy = true;
    this.system(this.mode === 'bomb'
      ? '上半场结束，双方交换攻守，金钱和装备重置'
      : '上半场结束，双方交换场地，金钱和装备重置');
  }

  private startRound() {
    const t = this.tick;
    this.round++;
    this.drops = [];
    this.bomb = null;
    this.nades = [];
    this.smokes = [];
    this.fires = [];
    this.dmgLog.clear();
    this.resetProps();
    this.lastMvp = null;
    for (const c of this.joinedClients()) c.rKills = c.rDmg = 0;
    this.boards = [newBoard(), newBoard()];
    this.attackSite = Math.floor(Math.random() * MAP.bombSites.length);
    this.phase = 'freeze';
    this.phaseEnd = t + FREEZE_TICKS;
    this.buyEnd = 0;
    this.lastWinner = -1;
    this.lastReason = '';
    for (const team of [0, 1]) {
      const spawns = shuffle(MAP.spawns[this.sideOf(team)].slice());
      let k = 0;
      for (const c of this.joinedClients()) {
        if (c.team === team) this.spawnForRound(c, spawns[k++ % spawns.length]);
      }
    }
    // 随机一名进攻方携带炸弹
    if (this.mode === 'bomb') {
      const atk = this.joinedClients().filter((c) => c.alive && c.state && this.sideOf(c.team) === SIDE_ATTACK);
      if (atk.length) giveWeapon(atk[Math.floor(Math.random() * atk.length)].state!, BOMB);
    }
    this.sendRound('freeze');
    this.rosterDirty = true;
  }

  /** 回合开始时出生：活着的人保留装备（备弹补满），死了的人只有默认装备 */
  private spawnForRound(c: Client, sp: SpawnPoint) {
    const old = c.state;
    const keep = !!old && c.alive && c.inRound && !c.resetEconomy;
    const money = old && !c.resetEconomy ? old.money : START_MONEY;
    const s = createPlayerState(sp, this.sideOf(c.team), money);
    if (keep && old) {
      // 炸弹不保留，每回合重新分配；没用掉的投掷物带到下一回合
      for (let i = 0; i < SLOTS; i++) {
        if (i === SLOT_BOMB) continue;
        s.inv[i] = old.inv[i];
        s.ammo[i] = old.ammo[i];
        s.reserve[i] = old.inv[i] >= 0 ? WEAPONS[old.inv[i]].reserve : 0;
      }
      s.slot = old.slot < 3 && old.inv[old.slot] >= 0 ? old.slot : s.inv[0] >= 0 ? 0 : s.inv[1] >= 0 ? 1 : 2;
      s.armor = old.armor;
      s.helmet = old.helmet;
      s.kit = old.kit && s.side === SIDE_DEFEND;
    } else if (s.inv[0] >= 0) {
      s.slot = 0;
    }
    c.resetEconomy = false;
    c.state = s;
    c.hp = MAX_HP;
    c.alive = true;
    c.inRound = true;
    c.life++;
    c.protectUntil = 0;
    c.budget = 10;
  }

  private spawnWarmup(c: Client) {
    const enemies: PlayerState[] = [];
    for (const o of this.clients.values()) {
      if (o !== c && o.joined && o.alive && o.state && o.team !== c.team) enemies.push(o.state);
    }
    let best = this.freeSpawn(c.team);
    let bestScore = -Infinity;
    const side = this.sideOf(c.team);
    for (const sp of MAP.spawns[side]) {
      if (this.spawnTaken(c.team, sp)) continue;
      let d = 60;
      for (const e of enemies) d = Math.min(d, Math.hypot(e.x - sp.x, e.z - sp.z));
      const score = d + Math.random() * 6;
      if (score > bestScore) {
        bestScore = score;
        best = sp;
      }
    }
    c.state = createPlayerState(best, side, MAX_MONEY);
    // 热身时每条命单独算伤害报告
    this.dmgLog.delete(c.id);
    for (const row of this.dmgLog.values()) row.delete(c.id);
    c.hp = MAX_HP;
    c.alive = true;
    c.inRound = true;
    c.life++;
    c.protectUntil = this.tick + SPAWN_PROTECT_TICKS;
    c.budget = 10;
  }

  private spawnTaken(team: number, sp: SpawnPoint): boolean {
    for (const o of this.clients.values()) {
      if (o.joined && o.alive && o.state && o.team === team && (o.state.x - sp.x) ** 2 + (o.state.z - sp.z) ** 2 < 1.2) return true;
    }
    return false;
  }

  private freeSpawn(team: number): SpawnPoint {
    const list = shuffle(MAP.spawns[this.sideOf(team)].slice());
    return list.find((sp) => !this.spawnTaken(team, sp)) ?? list[0];
  }

  private aliveByTeam(): number[] {
    const alive = [0, 0];
    for (const c of this.clients.values()) if (c.joined && c.inRound && c.alive) alive[c.team]++;
    return alive;
  }

  private checkRoundEnd() {
    if (this.phase !== 'live') return;
    const alive = this.aliveByTeam();
    if (this.mode === 'bomb') {
      // 防守方全灭：进攻方获胜；进攻方全灭：炸弹没安放时防守方获胜，安放了就必须拆掉
      const atk = this.teamOfSide(SIDE_ATTACK), def = 1 - atk;
      if (alive[def] === 0) {
        if (alive[atk] === 0 && !this.bomb) this.endRound(-1, '双方全部阵亡');
        else this.endRound(atk, '歼灭了所有敌人');
      } else if (alive[atk] === 0 && !this.bomb) {
        this.endRound(def, '歼灭了所有敌人');
      }
      return;
    }
    if (alive[0] === 0 && alive[1] === 0) this.endRound(-1, '双方全部阵亡');
    else if (alive[0] === 0) this.endRound(1, '歼灭了所有敌人');
    else if (alive[1] === 0) this.endRound(0, '歼灭了所有敌人');
  }

  private endRoundByTime() {
    if (this.mode === 'bomb') {
      this.endRound(this.teamOfSide(SIDE_DEFEND), '时间耗尽，进攻方没能安放炸弹');
      return;
    }
    const alive = this.aliveByTeam();
    if (alive[0] === alive[1]) this.endRound(-1, '时间耗尽，存活人数相同');
    else this.endRound(alive[0] > alive[1] ? 0 : 1, '时间耗尽，存活人数更多');
  }

  /** hero / heroWhy：靠炸弹赢下回合时，安放（或拆除）炸弹的人直接是 MVP */
  private endRound(winner: number, reason: string, reward = WIN_REWARD, hero: Client | null = null, heroWhy = '') {
    this.phase = 'end';
    this.phaseEnd = this.tick + ROUND_END_TICKS;
    this.lastWinner = winner;
    this.lastReason = reason;
    this.pickMvp(winner, hero, heroWhy);
    // 还活着的人这时候也能看到自己这一回合的伤害报告
    for (const c of this.joinedClients()) if (c.alive && c.inRound) this.sendReport(c);
    if (winner >= 0) {
      const loser = 1 - winner;
      this.score[winner]++;
      const lossPay = Math.min(LOSS_BASE + LOSS_STEP * this.lossStreak[loser], LOSS_MAX);
      for (const c of this.joinedClients()) {
        if (c.team === winner) {
          this.addMoney(c, reward, '回合胜利');
        } else {
          this.addMoney(c, lossPay, '回合失败补偿');
          if (this.bomb && this.sideOf(c.team) === SIDE_ATTACK) this.addMoney(c, PLANT_LOSS_BONUS, '安放了炸弹');
        }
      }
      this.lossStreak[loser] = Math.min(this.lossStreak[loser] + 1, 4);
      this.lossStreak[winner] = 0;
    } else {
      for (const c of this.joinedClients()) this.addMoney(c, LOSS_BASE, '平局');
    }
    this.sendRound('end');
    this.rosterDirty = true;
  }

  /** 回合 MVP：靠炸弹赢的是安放 / 拆除的人，否则是获胜方里击杀最多的（一样多看伤害） */
  private pickMvp(winner: number, hero: Client | null, heroWhy: string) {
    this.lastMvp = null;
    if (winner < 0) return;
    let mvp = hero && hero.joined && this.clients.has(hero.id) && hero.team === winner ? hero : null;
    let why = heroWhy;
    if (!mvp) {
      for (const c of this.joinedClients()) {
        if (c.team !== winner) continue;
        if (!mvp || c.rKills > mvp.rKills || (c.rKills === mvp.rKills && c.rDmg > mvp.rDmg)) mvp = c;
      }
      // 这一回合谁都没打中人（比如时间耗尽）：不评
      if (mvp && mvp.rKills === 0 && mvp.rDmg === 0) mvp = null;
      if (mvp) why = mvp.rKills > 0 ? `本回合 ${mvp.rKills} 次击杀` : `本回合造成 ${mvp.rDmg} 点伤害`;
    }
    if (!mvp) return;
    mvp.mvps++;
    this.lastMvp = [mvp.id, mvp.name, why];
  }

  /** 个人积分：击杀、助攻、安放 / 拆除炸弹、MVP */
  private scoreOf(c: Client): number {
    return c.kills * SCORE.kill + c.assists * SCORE.assist + c.plants * SCORE.plant + c.defuses * SCORE.defuse + c.mvps * SCORE.mvp;
  }

  /**
   * 整场比赛的个人数据，按积分从高到低排好（平分依次看击杀多、死亡少、伤害高）。
   * 每行：[id, 名字, 队伍, 积分, 击杀, 死亡, 助攻, 爆头击杀, 伤害, MVP, 安放, 拆除, 是不是 AI]
   */
  private standings(): (string | number)[][] {
    const list = this.joinedClients().map((c) => ({ c, score: this.scoreOf(c) }));
    list.sort((a, b) => b.score - a.score || b.c.kills - a.c.kills || a.c.deaths - b.c.deaths || b.c.dmg - a.c.dmg || a.c.id - b.c.id);
    return list.map(({ c, score }) => [
      c.id, c.name, c.team, score, c.kills, c.deaths, c.assists, c.headshots, c.dmg, c.mvps, c.plants, c.defuses, c.bot ? 1 : 0,
    ]);
  }

  /** 整场打完：在聊天栏里宣布前三名和他们的称号 */
  private announceTop() {
    const top = this.standings().slice(0, RANK_TITLES.length);
    if (!top.length) return;
    this.system('本场排名：' + top.map((p, i) => `「${RANK_TITLES[i]}」${p[1]}（${p[3]} 分）`).join(' · '));
  }

  private addMoney(c: Client, amount: number, reason: string) {
    if (!c.state) return;
    const before = c.state.money;
    c.state.money = Math.min(MAX_MONEY, before + amount);
    const d = c.state.money - before;
    if (d > 0) this.send(c, { t: 'cash', d, r: reason });
  }

  private roundMsg(ev?: string) {
    const b = this.bomb;
    return {
      t: 'rs', ev, ph: this.phase, end: this.phaseEnd, buy: this.buyEnd, r: this.round,
      s: this.score, ms: this.matchStartAt, w: this.lastWinner, why: this.lastReason, win: ROUNDS_TO_WIN,
      mode: this.mode, sw: this.swapped ? 1 : 0, half: HALF_ROUNDS,
      // 炸弹：[炸弹点, x, y, z, 爆炸 tick, 状态 0 计时中 1 已拆除 2 已爆炸]
      b: b ? [b.site, r3(b.x), r3(b.y), r3(b.z), b.at, b.defused ? 1 : b.exploded ? 2 : 0] : null,
      // 还没散的烟雾：[id, x, y, z, 消散 tick]（中途加入的人也能看到）
      sm: this.smokes.map((s) => [s.id, r3(s.x), r3(s.y), r3(s.z), s.until]),
      // 还在烧的火：[id, x, y, z, 熄灭 tick, 视线高度]
      fi: this.fires.map((f) => [f.id, r3(f.x), r3(f.y), r3(f.z), f.until, f.lift]),
      // 已经炸掉的油桶（MAP.drums 的下标）
      dm: this.drums.flatMap((d, i) => (d.dead ? [i] : [])),
      // 本回合的沙尘暴：[开始 tick, 结束 tick]
      storm: this.storm,
      // 上一回合的 MVP：[id, 名字, 理由]
      mvp: this.phase === 'end' || this.phase === 'over' ? this.lastMvp : null,
      // 整场打完：所有人的数据，已按积分排好
      st: this.phase === 'over' ? this.standings() : undefined,
    };
  }

  private sendRound(ev?: string) {
    this.broadcast(this.roundMsg(ev));
  }

  // ---------------------------------------------------------------- 炸弹

  private onPlanted(c: Client, site: number, pos: Vec3) {
    if (this.mode !== 'bomb' || this.phase !== 'live' || this.bomb || !MAP.bombSites[site]) return;
    this.bomb = {
      x: pos[0], y: pos[1], z: pos[2], site,
      at: this.tick + BOMB_TICKS, planter: c.id, defused: false, exploded: false,
    };
    this.phaseEnd = this.bomb.at;
    c.plants++;
    this.addMoney(c, PLANT_REWARD, '安放炸弹');
    console.log(`[*] ${c.name} 在 ${MAP.bombSites[site].name} 点安放了炸弹`);
    this.sendRound('planted');
  }

  private onDefused(c: Client) {
    const b = this.bomb;
    if (!b || b.defused || b.exploded || this.phase !== 'live' || this.sideOf(c.team) !== SIDE_DEFEND) return;
    b.defused = true;
    c.defuses++;
    this.addMoney(c, DEFUSE_REWARD, '拆除炸弹');
    console.log(`[*] ${c.name} 拆除了炸弹`);
    this.endRound(this.teamOfSide(SIDE_DEFEND), `${c.name} 拆除了炸弹`, BOMB_WIN_REWARD, c, '拆除了炸弹');
  }

  /** 爆炸：进攻方获胜，范围内的人受到伤害（不受墙阻挡，护甲可减伤） */
  private explode() {
    const b = this.bomb!;
    b.exploded = true;
    this.endRound(this.teamOfSide(SIDE_ATTACK), '炸弹爆炸', BOMB_WIN_REWARD, this.clients.get(b.planter) ?? null, '安放的炸弹成功爆炸');
    this.broadcast({ t: 'boom', p: [r3(b.x), r3(b.y), r3(b.z)] });
    for (const v of this.clients.values()) {
      const s = v.state;
      if (!v.joined || !v.alive || !v.inRound || !s) continue;
      const d = Math.hypot(s.x - b.x, s.y + 0.9 - (b.y + 0.2), s.z - b.z);
      if (d >= BOMB_RADIUS) continue;
      const raw = BOMB_DAMAGE * (1 - d / BOMB_RADIUS) ** 2;
      const dmg = Math.round(this.absorb(s, raw, ZONE_BODY, WEAPONS[BOMB].armorPen));
      if (dmg < 1) continue;
      v.hp -= dmg;
      this.send(v, { t: 'hurt', d: dmg, a: [r3(b.x), r3(b.z)] });
      if (v.hp <= 0) this.kill(v, null, BOMB, false);
    }
  }

  /** 携带炸弹的人离开或换队时，把炸弹留在原地 */
  private dropBomb(c: Client) {
    const s = c.state;
    if (!s || !c.alive || s.inv[SLOT_BOMB] !== BOMB) return;
    s.inv[SLOT_BOMB] = -1;
    this.spawnDrop(BOMB, 0, 0, [s.x, s.y + 0.9, s.z], [0, 1, 0], 0, s.yaw);
  }

  // ---------------------------------------------------------------- 战斗

  /** 处理一次射击：每颗弹丸先打墙，再在回溯后的玩家位置上找最近命中 */
  private fire(c: Client, weapon: number, o: Vec3, dirs: Vec3[], rt: number) {
    const w = WEAPONS[weapon];
    const rewind = Number.isFinite(rt) && rt > 0
      ? Math.max(this.tick - HISTORY_TICKS + 2, Math.min(this.tick, rt))
      : this.tick;
    const targets: { v: Client; p: HistPos }[] = [];
    for (const v of this.clients.values()) {
      if (v === c || !v.joined || !v.alive || !v.inRound || !v.state || v.team === c.team) continue;
      const p = this.posAt(v, rewind);
      if (p.alive) targets.push({ v, p });
    }

    const hits = new Map<Client, { raw: number; zone: number }[]>();
    /** 这一枪打在各个油桶上的伤害、打中的铜钟 */
    const drumHits = new Map<number, number>();
    const bellHits = new Set<number>();
    const pts: number[][] = [];
    let firstPoint: Vec3 | null = null;
    for (const d of dirs) {
      const wall = raycastWorld(MAP.boxes, o, d, w.range);
      let maxT = wall ? wall.t : w.range;
      let victim: Client | null = null;
      let zone = -1;
      for (const { v, p } of targets) {
        const h = raycastPlayer(o, d, maxT, p.x, p.y, p.z, p.crouch);
        if (h) {
          maxT = h.t;
          victim = v;
          zone = h.zone;
        }
      }
      const end: Vec3 = [o[0] + d[0] * maxT, o[1] + d[1] * maxT, o[2] + d[2] * maxT];
      if (victim) {
        const mul = zone === ZONE_HEAD ? w.headMul : zone === ZONE_LEGS ? w.legMul : 1;
        const raw = w.damage * mul * Math.pow(w.falloff, maxT / 10);
        if (!hits.has(victim)) hits.set(victim, []);
        hits.get(victim)!.push({ raw, zone });
        firstPoint ??= end;
        pts.push([r3(end[0]), r3(end[1]), r3(end[2]), 1]);
      } else if (wall && wall.t === maxT) {
        pts.push([r3(end[0]), r3(end[1]), r3(end[2]), 2, ...wall.normal]);
        // 打中的是不是油桶 / 铜钟（它们的碰撞块也在地图方块里，子弹停在上面）
        const k = MAP.drums.findIndex((p) => Math.abs(end[0] - p[0]) <= DRUM.r + 1e-3 && Math.abs(end[2] - p[2]) <= DRUM.r + 1e-3 &&
          end[1] >= p[1] - 1e-3 && end[1] <= p[1] + DRUM.h + 1e-3);
        if (k >= 0) drumHits.set(k, (drumHits.get(k) ?? 0) + w.damage * Math.pow(w.falloff, maxT / 10));
        const bell = MAP.bells.findIndex((p) => p.every((v, a) => Math.abs(end[a] - v) <= BELL.half + 1e-3));
        if (bell >= 0) bellHits.add(bell);
      } else {
        pts.push([r3(end[0]), r3(end[1]), r3(end[2]), 0]);
      }
    }
    c.protectUntil = 0;

    for (const [v, list] of hits) {
      if (v.protectUntil > this.tick || !v.state) continue;
      let total = 0;
      let head = false;
      for (const h of list) {
        total += this.absorb(v.state, h.raw, h.zone, w.armorPen);
        if (h.zone === ZONE_HEAD) head = true;
      }
      this.damage(c, v, Math.max(1, Math.round(total)), head, weapon, firstPoint!);
    }
    this.broadcast({ t: 'fx', id: c.id, w: weapon, o: o.map(r3), p: pts }, c);
    for (const [k, dmg] of drumHits) this.hitDrum(k, dmg, c.id, c.team);
    for (const k of bellHits) this.ringBell(k, c);
    // 附近的敌方 AI 听到枪声会转头
    if (w.kind !== 'knife' && c.state) {
      for (const v of this.clients.values()) {
        if (!v.bot || !v.alive || !v.state || v.team === c.team) continue;
        if ((v.state.x - c.state.x) ** 2 + (v.state.z - c.state.z) ** 2 < 30 * 30) v.bot.alert(c.state.x, c.state.z, v.state, this.tick);
      }
    }
  }

  /** 护甲吸收：返回实际扣血量，同时消耗护甲 */
  private absorb(s: PlayerState, raw: number, zone: number, pen: number): number {
    if (s.armor > 0 && zone !== ZONE_LEGS && (zone !== ZONE_HEAD || s.helmet)) {
      let dmg = raw * pen;
      let armorDmg = (raw - dmg) * 0.5;
      if (armorDmg > s.armor) {
        armorDmg = s.armor;
        dmg = raw - armorDmg * 2;
      }
      s.armor = Math.max(0, Math.round(s.armor - armorDmg));
      if (s.armor === 0) s.helmet = false;
      return dmg;
    }
    return raw;
  }

  /** 记一笔伤害（real 是实际扣掉的血）：伤害报告、助攻和 MVP 都从这里算 */
  private credit(att: Client, vic: Client, real: number) {
    if (real <= 0 || att === vic || att.team === vic.team) return;
    let row = this.dmgLog.get(att.id);
    if (!row) this.dmgLog.set(att.id, (row = new Map()));
    const e = row.get(vic.id) ?? { d: 0, n: 0 };
    e.d += real;
    e.n++;
    row.set(vic.id, e);
    att.dmg += real;
    att.rDmg += real;
  }

  /**
   * 伤害报告：这一回合里我和每个敌人互相打了多少。阵亡时发给死者（带上是谁、用什么杀的），
   * 回合结束时发给还活着的人。每行：[id, 名字, 我打他的伤害, 次数, 他打我的伤害, 次数, 他还剩多少血]
   */
  private sendReport(c: Client, killer: Client | null = null, weapon = -1, head = false) {
    if (!c.ws) return;
    const mine = this.dmgLog.get(c.id);
    const ids = new Set<number>(mine ? mine.keys() : []);
    for (const [aid, row] of this.dmgLog) if (row.has(c.id)) ids.add(aid);
    const rows: (string | number)[][] = [];
    for (const id of ids) {
      const o = this.clients.get(id);
      if (!o) continue;
      const dealt = mine?.get(id), taken = this.dmgLog.get(id)?.get(c.id);
      rows.push([id, o.name, dealt?.d ?? 0, dealt?.n ?? 0, taken?.d ?? 0, taken?.n ?? 0, o.alive ? Math.max(0, o.hp) : 0]);
    }
    rows.sort((a, b) => (b[4] as number) - (a[4] as number) || (b[2] as number) - (a[2] as number));
    this.send(c, { t: 'dr', dead: c.alive ? 0 : 1, k: killer ? killer.id : 0, w: weapon, h: head ? 1 : 0, rows });
  }

  private damage(att: Client, vic: Client, dmg: number, head: boolean, weapon: number, point: Vec3) {
    this.credit(att, vic, Math.min(dmg, vic.hp));
    vic.hp -= dmg;
    const killed = vic.hp <= 0;
    this.send(att, { t: 'hit', d: dmg, h: head ? 1 : 0, k: killed ? 1 : 0, p: point.map(r3) });
    if (att.state) this.send(vic, { t: 'hurt', d: dmg, a: [r3(att.state.x), r3(att.state.z)] });
    if (att.state && vic.state && !killed) vic.bot?.alert(att.state.x, att.state.z, vic.state, this.tick, true);
    if (vic.state && !killed) {
      // 中弹时准星被打得往上一抖（CS 的 aim punch），穿了护甲抖得轻；客户端通过快照同步
      const k = Math.min(1, dmg / 30) * (vic.state.armor > 0 ? 0.4 : 1);
      vic.state.punchP += 0.055 * k;
      vic.state.punchY += (Math.random() - 0.5) * 0.035 * k;
    }
    if (killed) this.kill(vic, att, weapon, head);
  }

  // ---------------------------------------------------------------- 投掷物

  private spawnNade(c: Client, weapon: number, o: Vec3, v: Vec3) {
    if (WEAPONS[weapon]?.kind !== 'grenade') return;
    const n: ServerNade = { ...createNade(weapon, o, v), id: this.nextNadeId++, owner: c.id, team: c.team, end: [o[0], o[1], o[2]] };
    if (weapon !== SMOKE && (this.teamSize[0] || this.teamSize[1])) {
      const ghost = createNade(weapon, o, v);
      while (!nadeDone(ghost)) stepNade(ghost);
      n.end = [ghost.x, ghost.y, ghost.z];
    }
    this.nades.push(n);
    if (this.nades.length > 40) this.nades.shift();
    c.protectUntil = 0;
    // 位置和速度不取整：所有客户端用完全相同的初值各自模拟飞行轨迹
    this.broadcast({ t: 'nd', id: n.id, k: weapon, o, v, by: c.id });
  }

  private stepNades() {
    for (let i = this.nades.length - 1; i >= 0; i--) {
      const n = this.nades[i];
      stepNade(n);
      if (nadeDone(n)) {
        this.nades.splice(i, 1);
        this.detonate(n);
      }
    }
    if (this.smokes.length && this.smokes[0].until <= this.tick) this.smokes = this.smokes.filter((s) => s.until > this.tick);
  }

  /** 火焰：每隔一小会儿烧一次站在里面的人。和高爆手雷一样烧敌人和自己，不烧队友；不受护甲影响 */
  private stepFires() {
    if (!this.fires.length) return;
    const w = WEAPONS[INCENDIARY];
    const dmg = Math.max(1, Math.round((w.damage * NADE.fireEvery) / 60));
    for (let i = this.fires.length - 1; i >= 0; i--) {
      const f = this.fires[i];
      if (f.until <= this.tick) {
        this.fires.splice(i, 1);
        continue;
      }
      if ((f.until - this.tick) % NADE.fireEvery !== 0) continue;
      const owner = this.clients.get(f.owner) ?? null;
      // 火里的油桶：烧一秒多就炸
      this.drums.forEach((d, i) => {
        const p = MAP.drums[i];
        if (d.dead || Math.hypot(p[0] - f.x, p[2] - f.z) > w.range || Math.abs(p[1] - f.y) > 1.3) return;
        if (!blockedByWorld([f.x, f.y + f.lift, f.z], drumTop(i))) this.hitDrum(i, dmg, f.owner, f.team);
      });
      for (const v of [...this.clients.values()]) {
        const s = v.state;
        if (!v.joined || !v.alive || !v.inRound || !s) continue;
        if (v.team === f.team && v.id !== f.owner) continue;
        if (v.protectUntil > this.tick) continue;
        if (!fireReaches([f.x, f.y, f.z], [s.x, s.y, s.z], w.range, f.lift)) continue;
        const enemy = owner && owner !== v && owner.team !== v.team ? owner : null;
        if (enemy) this.credit(enemy, v, Math.min(dmg, v.hp));
        v.hp -= dmg;
        const killed = v.hp <= 0;
        if (enemy) this.send(enemy, { t: 'hit', d: dmg, h: 0, k: killed ? 1 : 0 });
        this.send(v, { t: 'hurt', d: dmg, a: [r3(f.x), r3(f.z)], f: 1 });
        if (killed) this.kill(v, enemy ?? (owner === v ? v : null), INCENDIARY, false);
      }
    }
  }

  private detonate(n: ServerNade) {
    const p: Vec3 = [n.x, n.y, n.z];
    if (n.type === INCENDIARY) {
      // 火焰中心在落点正下方的地面上。离地太高，或者落在烟雾里，就烧不起来
      const g = fireGround(p);
      const ok = !!g && !this.smokes.some((s) => Math.hypot(s.x - g[0], s.y - g[1], s.z - g[2]) < WEAPONS[SMOKE].range);
      this.broadcast({ t: 'det', id: n.id, k: n.type, p: (g ?? p).map(r3), ok: ok ? 1 : 0 });
      if (ok && g) this.fires.push({ id: n.id, x: g[0], y: g[1], z: g[2], until: this.tick + NADE.fireTicks, owner: n.owner, team: n.team, lift: 0.45 });
      return;
    }
    this.broadcast({ t: 'det', id: n.id, k: n.type, p: p.map(r3) });
    if (n.type === SMOKE) {
      this.smokes.push({ id: n.id, x: n.x, y: n.y, z: n.z, until: this.tick + NADE.smokeTicks });
      // 烟雾会把罩住的火扑灭
      const out = this.fires.filter((f) => Math.hypot(f.x - n.x, f.y - n.y, f.z - n.z) < WEAPONS[SMOKE].range);
      if (out.length) {
        this.fires = this.fires.filter((f) => !out.includes(f));
        for (const f of out) this.broadcast({ t: 'fo', id: f.id });
      }
      return;
    }
    const src: Vec3 = [n.x, n.y + 0.1, n.z];
    if (n.type === FLASH) {
      // 闪光弹不分敌我：没被墙挡住的人，按距离和朝向算致盲时长
      for (const v of this.clients.values()) {
        const s = v.state;
        if (!v.joined || !v.alive || !v.inRound || !s) continue;
        const eye: Vec3 = [s.x, s.y + eyeHeight(s.crouch), s.z];
        if (blockedByWorld(src, eye)) continue;
        const dx = src[0] - eye[0], dy = src[1] - eye[1], dz = src[2] - eye[2];
        const dist = Math.hypot(dx, dy, dz);
        const f = aimDir(s.yaw, s.pitch);
        const facing = dist > 0.01 ? (f[0] * dx + f[1] * dy + f[2] * dz) / dist : 1;
        const dur = flashDuration(dist, facing, WEAPONS[FLASH].range);
        if (dur < 0.3) continue;
        v.blindUntil = Math.max(v.blindUntil, this.tick + Math.round(dur * 60 * 0.75));
        this.send(v, { t: 'fl', d: r3(dur) });
      }
      return;
    }
    // 高爆手雷：伤到敌人和自己，不伤队友；被掩体挡住的部分不受伤。附近的油桶会被引爆
    const w = WEAPONS[HE];
    this.blast(p, src, n.owner, n.team, w.range, w.damage, w.armorPen, HE);
    this.shockDrums(src, w.range * 0.7, n.owner, n.team);
  }

  /**
   * 一次爆炸（高爆手雷、油桶）：伤到引爆者的敌人和引爆者自己，不伤他的队友；被掩体挡住的部分不受伤。
   * @param at 爆炸中心（算距离）
   * @param src 从哪里看有没有被掩体挡住
   * @param weapon 记在击杀信息里的武器编号
   */
  private blast(at: Vec3, src: Vec3, ownerId: number, team: number, radius: number, damage: number, armorPen: number, weapon: number) {
    const owner = this.clients.get(ownerId) ?? null;
    for (const v of [...this.clients.values()]) {
      const s = v.state;
      if (!v.joined || !v.alive || !v.inRound || !s) continue;
      if (v.team === team && v.id !== ownerId) continue;
      if (v.protectUntil > this.tick) continue;
      const h = s.crouch ? PHYS.crouchHeight : PHYS.standHeight;
      const center: Vec3 = [s.x, s.y + h * 0.5, s.z];
      const d = Math.hypot(center[0] - at[0], center[1] - at[1], center[2] - at[2]);
      if (d >= radius) continue;
      let vis = 0;
      for (const y of [0.15, h * 0.55, h - 0.1]) if (!blockedByWorld(src, [s.x, s.y + y, s.z])) vis++;
      if (!vis) continue;
      const raw = heDamage(damage, radius, d) * (vis / 3);
      const dmg = Math.round(this.absorb(s, raw, ZONE_BODY, armorPen));
      if (dmg < 1) continue;
      if (owner && owner !== v) {
        this.damage(owner, v, dmg, false, weapon, center);
      } else {
        v.hp -= dmg;
        this.send(v, { t: 'hurt', d: dmg, a: [r3(at[0]), r3(at[2])] });
        if (v.hp <= 0) this.kill(v, owner === v ? v : null, weapon, false);
      }
    }
  }

  // ---------------------------------------------------------------- 油桶、铜钟

  /** 油桶挨了一下（子弹、火烧）：耐久打光就在下一个 tick 爆炸，算在 by 头上 */
  private hitDrum(i: number, dmg: number, by: number, team: number) {
    const d = this.drums[i];
    if (!d || d.dead || d.boomAt) return;
    d.hp -= dmg;
    if (d.hp > 0) return;
    d.boomAt = this.tick + 1;
    d.by = by;
    d.team = team;
  }

  /** 爆炸波及的油桶：没被墙挡住的，稍后跟着炸（连环炸） */
  private shockDrums(src: Vec3, radius: number, by: number, team: number) {
    this.drums.forEach((d, i) => {
      if (d.dead || d.boomAt) return;
      const top = drumTop(i);
      if (Math.hypot(top[0] - src[0], top[1] - src[1], top[2] - src[2]) >= radius || blockedByWorld(src, top)) return;
      d.boomAt = this.tick + DRUM.chainTicks + Math.floor(Math.random() * 6);
      d.by = by;
      d.team = team;
    });
  }

  private stepDrums() {
    for (let i = 0; i < this.drums.length; i++) {
      const d = this.drums[i];
      if (!d.dead && d.boomAt && this.tick >= d.boomAt) this.explodeDrum(i);
    }
  }

  /** 油桶爆炸：一次小一号的手雷爆炸，然后在原地留下一片火（落在烟雾里就没有火） */
  private explodeDrum(i: number) {
    const d = this.drums[i];
    const p = MAP.drums[i];
    d.dead = true;
    d.boomAt = 0;
    const center: Vec3 = [p[0], p[1] + DRUM.h * 0.5, p[2]];
    const src = drumTop(i);
    let fid = 0;
    if (!this.smokes.some((s) => Math.hypot(s.x - p[0], s.y - p[1], s.z - p[2]) < WEAPONS[SMOKE].range)) {
      fid = this.nextNadeId++;
      this.fires.push({ id: fid, x: p[0], y: p[1], z: p[2], until: this.tick + DRUM.fireTicks, owner: d.by, team: d.team, lift: DRUM.h + 0.2 });
    }
    this.broadcast({ t: 'dx', i, p: center.map(r3), fid, fu: this.tick + DRUM.fireTicks });
    this.blast(center, src, d.by, d.team, DRUM.radius, DRUM.damage, DRUM.armorPen, DRUM_KILL);
    this.shockDrums(src, DRUM.radius * 0.75, d.by, d.team);
  }

  /** 铜钟被打中：全场都听得到。远处的敌方 AI 会朝钟的方向看（声东击西） */
  private ringBell(i: number, by: Client) {
    if (this.tick - this.bellAt[i] < BELL.gapTicks) return;
    this.bellAt[i] = this.tick;
    const p = MAP.bells[i];
    this.broadcast({ t: 'bell', i });
    for (const v of this.clients.values()) {
      if (!v.bot || !v.alive || !v.state || v.team === by.team) continue;
      if ((v.state.x - p[0]) ** 2 + (v.state.z - p[2]) ** 2 < 45 * 45) v.bot.alert(p[0], p[2], v.state, this.tick);
    }
  }

  private kill(vic: Client, killer: Client | null, weapon: number, head: boolean) {
    vic.alive = false;
    vic.hp = 0;
    vic.deaths++;
    if (vic.state) {
      vic.state.plant = 0;
      vic.state.defuse = 0;
    }
    this.dropOnDeath(vic);
    if (this.phase === 'warmup') vic.respawnAt = this.tick + WARMUP_RESPAWN_TICKS;
    if (killer && killer !== vic) {
      killer.kills++;
      killer.rKills++;
      if (head) killer.headshots++;
      if (this.phase !== 'warmup') this.addMoney(killer, WEAPONS[weapon]?.killReward ?? DRUM.killReward, `击杀（${weaponName(weapon)}）`);
    }
    // 助攻：击杀者以外，对他造成伤害最多（而且够多）的那个敌人
    let assist: Client | null = null;
    let most = ASSIST_DAMAGE - 1;
    for (const [aid, row] of this.dmgLog) {
      const e = row.get(vic.id);
      const a = this.clients.get(aid);
      if (!e || !a || a === killer || a.team === vic.team || e.d <= most) continue;
      most = e.d;
      assist = a;
    }
    if (assist) assist.assists++;
    this.broadcast({ t: 'k', k: killer ? killer.id : 0, v: vic.id, w: weapon, h: head ? 1 : 0, a: assist ? assist.id : 0 });
    this.sendReport(vic, killer, weapon, head);
    this.rosterDirty = true;
    this.checkRoundEnd();
  }

  // ---------------------------------------------------------------- 掉落的武器

  private spawnDrop(weapon: number, ammo: number, reserve: number, pos: Vec3, vel: Vec3, owner: number, yaw: number) {
    this.drops.push({
      id: this.nextDropId++, weapon, ammo, reserve,
      x: pos[0], y: pos[1], z: pos[2], vx: vel[0], vy: vel[1], vz: vel[2],
      yaw, owner, ownerUntil: this.tick + 60, rest: false,
    });
    if (this.drops.length > MAX_DROPS) this.drops.shift();
  }

  /** 玩家主动丢枪或买新枪替换下来的旧枪：向前抛出 */
  private throwDrop(c: Client, weapon: number, ammo: number, reserve: number) {
    const s = c.state!;
    const f = aimDir(s.yaw, Math.max(-0.3, s.pitch));
    // 从玩家身体中心抛出，保证初始位置不在墙里
    this.spawnDrop(weapon, ammo, reserve,
      [s.x, s.y + eyeHeight(s.crouch) - 0.3, s.z],
      [f[0] * 4 + s.vx, f[1] * 4 + 1.5, f[2] * 4 + s.vz],
      c.id, s.yaw);
  }

  private dropOnDeath(c: Client) {
    const s = c.state;
    if (!s) return;
    if (s.inv[SLOT_BOMB] === BOMB) {
      s.inv[SLOT_BOMB] = -1;
      this.spawnDrop(BOMB, 0, 0, [s.x, s.y + 0.9, s.z],
        [(Math.random() - 0.5) * 1.5, 1.2, (Math.random() - 0.5) * 1.5], 0, Math.random() * Math.PI * 2);
    }
    const slot = s.inv[0] >= 0 ? 0 : s.inv[1] >= 0 ? 1 : -1;
    if (slot < 0) return;
    this.spawnDrop(s.inv[slot], s.ammo[slot], s.reserve[slot],
      [s.x, s.y + 0.9, s.z],
      [s.vx * 0.5 + (Math.random() - 0.5), 1.5, s.vz * 0.5 + (Math.random() - 0.5)],
      0, Math.random() * Math.PI * 2);
    s.inv[slot] = -1;
  }

  private stepDrops() {
    const bmin = [0, 0, 0], bmax = [0, 0, 0];
    const hw = 0.15, hh = 0.08;
    for (const d of this.drops) {
      if (d.rest) continue;
      d.vy = Math.max(d.vy - PHYS.gravity * TICK_DT, -PHYS.maxFall);
      let grounded = false;
      for (const axis of [1, 0, 2]) {
        const vel = axis === 0 ? d.vx : axis === 1 ? d.vy : d.vz;
        bmin[0] = d.x - hw; bmin[1] = d.y; bmin[2] = d.z - hw;
        bmax[0] = d.x + hw; bmax[1] = d.y + hh; bmax[2] = d.z + hw;
        const want = vel * TICK_DT;
        const got = sweepAxis(MAP.boxes, bmin, bmax, axis, want);
        if (axis === 0) d.x += got; else if (axis === 1) d.y += got; else d.z += got;
        if (got !== want) {
          if (axis === 1) {
            if (want < 0) grounded = true;
            d.vy = 0;
          } else if (axis === 0) d.vx *= -0.3;
          else d.vz *= -0.3;
        }
      }
      if (grounded) {
        d.vx *= 0.75;
        d.vz *= 0.75;
        if (Math.hypot(d.vx, d.vz) < 0.05) d.rest = true;
      }
    }

    // 走过去自动捡起（对应栏位为空时）
    for (const c of this.clients.values()) {
      const s = c.state;
      if (!c.joined || !c.alive || !c.inRound || !s) continue;
      for (let i = this.drops.length - 1; i >= 0; i--) {
        const d = this.drops[i];
        if (d.owner === c.id && this.tick < d.ownerUntil) continue;
        // 炸弹只有进攻方能捡
        if (d.weapon === BOMB && (this.mode !== 'bomb' || this.sideOf(c.team) !== SIDE_ATTACK)) continue;
        const slot = WEAPONS[d.weapon].slot;
        if (s.inv[slot] >= 0) continue;
        if ((d.x - s.x) ** 2 + (d.z - s.z) ** 2 > 0.8 || d.y < s.y - 0.6 || d.y > s.y + 1.6) continue;
        s.inv[slot] = d.weapon;
        s.ammo[slot] = d.ammo;
        s.reserve[slot] = d.reserve;
        this.drops.splice(i, 1);
        this.send(c, { t: 'pk', w: d.weapon });
      }
    }
  }

  // ---------------------------------------------------------------- 延迟补偿

  private recordHistory() {
    const pos = new Map<number, HistPos>();
    for (const c of this.clients.values()) {
      if (!c.joined || !c.state) continue;
      pos.set(c.id, { x: c.state.x, y: c.state.y, z: c.state.z, crouch: c.state.crouch, alive: c.alive && c.inRound });
    }
    this.history[this.tick % HIST_LEN] = { tick: this.tick, pos };
  }

  private histGet(tick: number, id: number): HistPos | null {
    const e = this.history[((tick % HIST_LEN) + HIST_LEN) % HIST_LEN];
    if (!e || e.tick !== tick) return null;
    return e.pos.get(id) ?? null;
  }

  /** 取玩家在某个（可带小数的）tick 时的位置 */
  private posAt(c: Client, rt: number): HistPos {
    const t0 = Math.floor(rt);
    const f = rt - t0;
    const a = this.histGet(t0, c.id);
    const b = this.histGet(t0 + 1, c.id);
    if (a && b) {
      // 中间发生过瞬移（例如新回合出生）就不插值
      if (Math.abs(a.x - b.x) + Math.abs(a.z - b.z) > 3) return f < 0.5 ? a : b;
      return {
        x: a.x + (b.x - a.x) * f,
        y: a.y + (b.y - a.y) * f,
        z: a.z + (b.z - a.z) * f,
        crouch: f < 0.5 ? a.crouch : b.crouch,
        alive: a.alive && b.alive,
      };
    }
    if (a) return a;
    if (b) return b;
    const s = c.state!;
    return { x: s.x, y: s.y, z: s.z, crouch: s.crouch, alive: c.alive };
  }

  // ---------------------------------------------------------------- 主循环

  private step() {
    this.tick++;
    const t = this.tick;
    this.updatePhase();

    const canBuy = this.phase === 'warmup' || this.phase === 'freeze' || (this.phase === 'live' && t < this.buyEnd);
    const frozen = this.phase === 'freeze';
    const canPlant = this.mode === 'bomb' && this.phase === 'live' && !this.bomb;
    const b = this.bomb;
    const bombPos: Vec3 | null = b && !b.defused && !b.exploded && this.phase === 'live' ? [b.x, b.y, b.z] : null;
    for (const c of this.clients.values()) {
      if (!c.joined) continue;
      c.budget = Math.min(c.budget + 1, 30);
      if (this.phase === 'warmup' && !c.alive && t >= c.respawnAt) {
        this.spawnWarmup(c);
        this.rosterDirty = true;
      }
      const s = c.state;
      if (s) {
        s.canBuy = canBuy;
        s.frozen = frozen;
        s.canPlant = canPlant;
        s.defuseAt = s.side === SIDE_DEFEND ? bombPos : null;
        if (this.phase === 'warmup') s.money = MAX_MONEY;
      }
    }

    this.stepBots();
    this.stepNades();
    this.stepFires();
    this.stepDrums();
    this.stepDrops();
    this.recordHistory();
    if (t % SNAPSHOT_EVERY === 0) this.sendSnapshots();
    if (this.rosterDirty || t % 60 === 0) this.sendRoster();
  }

  private sendSnapshots() {
    const list: number[][] = [];
    for (const c of this.clients.values()) {
      if (!c.joined || !c.state) continue;
      const s = c.state;
      // 1 存活 2 蹲 4 着地 8 换弹 16 无敌 32 未参战 64 带着炸弹 128 拆弹中 256 安放中 512 穿着防弹衣 1024 戴着头盔
      const flags =
        (c.alive ? 1 : 0) | (s.crouch ? 2 : 0) | (s.onGround ? 4 : 0) |
        (s.reload > 0 ? 8 : 0) | (c.protectUntil > this.tick ? 16 : 0) | (c.inRound ? 0 : 32) |
        (s.inv[SLOT_BOMB] === BOMB ? 64 : 0) | (s.defuse > 0 ? 128 : 0) | (s.plant > 0 ? 256 : 0) |
        (s.armor > 0 ? 512 : 0) | (s.armor > 0 && s.helmet ? 1024 : 0);
      list.push([c.id, r3(s.x), r3(s.y), r3(s.z), r3(s.yaw), r3(s.pitch), flags, s.inv[s.slot], c.team]);
    }
    const drops = this.drops.map((d) => [d.id, d.weapon, r3(d.x), r3(d.y), r3(d.z), r3(d.yaw)]);
    const pj = JSON.stringify(list);
    const dj = JSON.stringify(drops);
    for (const c of this.clients.values()) {
      if (!c.joined || !c.ws || c.ws.readyState !== c.ws.OPEN) continue;
      if (c.ws.bufferedAmount > 1 << 20) continue; // 客户端太慢，跳过这一帧
      const me = c.state ? JSON.stringify({ ...c.state, hp: c.hp, alive: c.alive, life: c.life }) : 'null';
      c.ws.send(`{"t":"s","k":${this.tick},"a":${c.ack},"me":${me},"p":${pj},"d":${dj}}`);
    }
  }

  private sendRoster() {
    this.rosterDirty = false;
    const p: (string | number)[][] = [];
    for (const c of this.clients.values()) {
      if (!c.joined) continue;
      p.push([c.id, c.name, c.team, c.kills, c.deaths, c.rtt, c.alive && c.inRound ? 1 : 0, c.assists, c.mvps, this.scoreOf(c)]);
    }
    this.broadcast({ t: 'r', p, s: this.score });
  }

  // ---------------------------------------------------------------- 发送

  private send(c: Client, msg: object) {
    if (c.ws && c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify(msg));
  }

  private broadcast(msg: object, except?: Client) {
    const data = JSON.stringify(msg);
    for (const c of this.clients.values()) {
      if (c === except || !c.joined || !c.ws || c.ws.readyState !== c.ws.OPEN) continue;
      c.ws.send(data);
    }
  }

  private system(text: string) {
    this.broadcast({ t: 'c', id: 0, m: text });
  }
}
