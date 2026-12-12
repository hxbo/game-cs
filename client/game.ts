// 客户端主逻辑：
//  - 本地玩家：固定 60Hz 预测（与服务器同一份模拟代码），收到快照后回滚重放未确认的输入
//  - 其他玩家：按服务器 tick 缓存快照，延迟 100ms 插值显示
//  - 回合状态、购买菜单、观战、开镜、爆破（安放 / 拆除 / 爆炸）、投掷物（高爆 / 闪光 / 烟雾）
import * as THREE from 'three';
import {
  BOMB_TICKS, DEFUSE_KIT_TICKS, DEFUSE_TICKS, DRUM, INTERP_DELAY_TICKS, MAX_HP, PHYS, PLANT_TICKS, ROUNDS_TO_WIN,
  SIDE_ATTACK, SIDE_DEFEND, SIDE_NAMES, TEAM_CSS, TEAM_NAMES, TICK_DT, TICK_MS, WARMUP_RESPAWN_TICKS,
  stormLevel, type GameMode, type Phase,
} from '../shared/constants';
import { MAP, bombSiteAt, rampSurfaceY, type Vec3 } from '../shared/map';
import { raycastPlayer, raycastWorld } from '../shared/physics';
import {
  VIEW_RECOIL_TRACK, aimDir, canDefuseHere, computeSpread, copyPlayerState, curWeapon, eyeHeight, inBuyZone, plantBlocker,
  stepPlayer, type InputCmd, type PlayerState, type SimEvent,
} from '../shared/sim';
import { NADE } from '../shared/grenade';
import {
  BOMB, FLASH, GRENADE_SLOTS, HE, HELMET_ONLY_PRICE, INCENDIARY, SHOP, SHOP_KIT, SLOT_BOMB, SLOTS, WEAPONS, weaponName,
} from '../shared/weapons';
import { Sound } from './audio';
import { DropsView } from './drops';
import { Effects, surfaceAt } from './effects';
import { BOMB_LED, buildWorldGun } from './guns';
import { Hud, type BuyCard, type ReportRow, type RosterEntry, type Standing } from './hud';
import { itemIcons } from './icons';
import { Input } from './input';
import { NadesView } from './nades';
import { PropsView } from './props';
import { Net } from './net';
import { PlayerModel } from './players';
import type { Settings } from './settings';
import { Spring } from './spring';
import { ViewModel } from './viewmodel';
import { World } from './world';

interface SnapPlayer {
  x: number; y: number; z: number;
  yaw: number; pitch: number;
  flags: number; weapon: number; team: number;
}
interface Snap {
  tick: number;
  players: Map<number, SnapPlayer>;
}

const F_ALIVE = 1, F_CROUCH = 2, F_GROUND = 4, F_HIDDEN = 32, F_BOMB = 64, F_DEFUSE = 128, F_PLANT = 256;
/** 身上有防弹衣 / 头盔：人物模型跟着换装 */
const F_ARMOR = 512, F_HELMET = 1024;

class Remote {
  readonly model = new PlayerModel();
  x = 0; y = 0; z = 0;
  yaw = 0; pitch = 0;
  crouch = false;
  onGround = true;
  alive = true;
  hidden = false;
  team = -1;
  flags = 0;
  speed = 0;
  stepDist = 0;
  /** 安放炸弹时按键音的计时 */
  keypadT = 0;
  init = false;
}

/** 已安放的炸弹（来自服务器的回合状态） */
interface BombInfo {
  site: number;
  pos: Vec3;
  at: number;
  /** 0 计时中 1 已拆除 2 已爆炸 */
  state: number;
}

/** 购买菜单的分组（SHOP 下标）。键盘先按数字选分组，再按数字选商品 */
const BUY_GROUPS = [
  { title: '手枪', items: [0, 1] },
  { title: '冲锋枪 / 霰弹枪', items: [2, 3] },
  { title: '步枪 / 狙击枪', items: [4, 5, 6] },
  { title: '投掷物', items: [10, 11, 12, 13] },
  { title: '装备', items: [7, 8, SHOP_KIT] },
];

const TAU = Math.PI * 2;
function wrapAngle(a: number) {
  a %= TAU;
  if (a > Math.PI) a -= TAU;
  else if (a < -Math.PI) a += TAU;
  return a;
}
function lerpAngle(a: number, b: number, t: number) {
  return a + wrapAngle(b - a) * t;
}
function fmtTime(s: number) {
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export class Game {
  readonly world: World;
  readonly input: Input;
  readonly hud = new Hud();
  readonly sound = new Sound();
  readonly fx: Effects;
  readonly vm: ViewModel;
  readonly drops: DropsView;
  readonly nades: NadesView;
  /** 地图上的机关：油桶、铜钟、陶罐 */
  readonly props: PropsView;
  readonly net = new Net();

  joined = false;
  onPauseChange: (paused: boolean) => void = () => {};
  onDisconnect: (reason: string) => void = () => {};

  private myId = 0;
  private myTeam = 0;
  private mapName = MAP.name;
  /** 服务器实际用的地图（和本地搭好的场景不一样时要重新载入页面） */
  serverMapId = MAP.id;
  private life = -1;
  private alive = false;
  private hp = MAX_HP;

  // ---- 回合 ----
  private phase: Phase = 'warmup';
  private phaseEnd = 0;
  private buyEnd = 0;
  private round = 0;
  private roundsToWin = ROUNDS_TO_WIN;
  private matchStartAt = 0;
  private mode: GameMode = 'bomb';
  /** 是否已交换攻守（蓝队变成防守方） */
  private sw = -1;
  private halfRounds = ROUNDS_TO_WIN - 1;
  private bomb: BombInfo | null = null;
  private bombObj: THREE.Group;
  private beepT = 0;
  private ledT = 0;
  private keypadT = 0;
  private shake = 0;
  private tmp3 = new THREE.Vector3();

  // ---- 本地预测 ----
  private pred: PlayerState | null = null;
  private prevPos = new THREE.Vector3();
  private corr = new THREE.Vector3();
  private smoothY = 0;
  /** 在斜坡上时，镜头相对碰撞位置的高度修正（沿坡面平滑移动，而不是一级级上台阶） */
  private rampOff = 0;
  private pending: InputCmd[] = [];
  private pendingBuys: number[] = [];
  private seq = 0;
  private yaw = 0;
  private pitch = 0;
  private wsel = 1;
  private lastSlot = 2;
  /** 镜头跟着后坐力动的部分（平滑过的） */
  private punchP = 0;
  private punchY = 0;
  /** 每一枪镜头的瞬间上跳、左右晃、歪一下（只影响画面） */
  private kickP = new Spring(28, 0.6);
  private kickY = new Spring(28, 0.6);
  private kickR = new Spring(22, 0.5);
  private muzzleI = 0;
  private stepDist = 0;

  private snaps: Snap[] = [];
  private tickOffset: number | null = null;
  private remotes = new Map<number, Remote>();
  private roster = new Map<number, RosterEntry>();
  private score = [0, 0];

  private acc = 0;
  private lastFrame = performance.now();
  private lookDX = 0;
  private lookDY = 0;
  private sens = 2.5;
  private baseFov = 74;
  private curFov = 74;
  private zoomSens = 1;
  private muzzleT = 0;
  private menuOrbit = 0;

  private deathPos = new THREE.Vector3();
  private deathYaw = 0;
  private deathAt = 0;
  private killerName = '';
  private switchingTeam = false;
  private specId = 0;
  private specSnap = true;

  private buyOpen = false;
  private buyRenderT = 0;
  /** 购买菜单里用键盘选中的分组，-1 表示还没选 */
  private buyCat = -1;
  /** 物品图片（武器是 w<id>） */
  private icons = new Map<string, string>();
  /** 被闪光弹闪到：开始时间（performance.now）和总时长（秒） */
  private flashAt = 0;
  private flashDur = 0;
  /** 服务器发来的烟雾列表，等时钟同步好了再用 */
  private smokeList: number[][] | null = null;
  /** 服务器发来的火焰列表，同上 */
  private fireList: number[][] | null = null;
  /** 本回合的沙尘暴：[开始, 结束]（服务器 tick）；没有为 null */
  private storm: number[] | null = null;
  private stormOn = false;
  private windT = 0;
  /** 最近一份伤害报告（阵亡时、回合结束时服务器发来）；新的一条命 / 新回合清掉 */
  private report: { title: string; rows: ReportRow[] } | null = null;

  private rtt = 0;
  private chatOpen = false;
  private scoreboardOpen = false;
  private fpsFrames = 0;
  private fpsTime = 0;
  private welcome: (() => void) | null = null;

  private tmp = new THREE.Vector3();
  private tmp2 = new THREE.Vector3();

  constructor(container: HTMLElement, settings: Settings) {
    this.world = new World(container);
    this.fx = new Effects(this.world.scene);
    this.vm = new ViewModel(this.world.vmScene);
    this.drops = new DropsView(this.world.scene);
    this.nades = new NadesView(this.world.scene, this.fx, this.sound);
    this.props = new PropsView(this.world.scene, this.fx, this.sound);
    this.input = new Input(this.world.renderer.domElement);
    this.bombObj = buildWorldGun(BOMB).group;
    this.bombObj.visible = false;
    this.world.scene.add(this.bombObj);
    this.applySettings(settings);

    this.input.onLook = (dx, dy) => {
      if (!this.joined) return;
      const k = ((this.sens * 0.022 * Math.PI) / 180) * this.zoomSens;
      this.yaw = wrapAngle(this.yaw - dx * k);
      this.pitch = Math.max(-1.55, Math.min(1.55, this.pitch - dy * k));
      this.lookDX += dx;
      this.lookDY += dy;
    };
    this.input.onKeyDown = (code) => this.onKeyDown(code);
    this.input.onKeyUp = (code) => {
      if (code === 'Tab') this.setScoreboard(false);
    };
    this.input.onWheel = (dir) => this.cycleWeapon(dir);
    this.input.onMouseDown = (btn) => {
      if (this.joined && !this.alive && this.phase !== 'warmup') this.cycleSpectate(btn === 2 ? -1 : 1);
    };
    this.input.onLockChange = (locked) => {
      if (!this.joined) return;
      if (this.buyOpen) {
        if (!locked) return; // 打开购买菜单时主动释放了鼠标
        this.buyOpen = false;
        this.hud.showBuyMenu(false);
      }
      if (!locked && this.chatOpen) this.closeChat();
      if (!locked) this.setScoreboard(false);
      this.onPauseChange(!locked);
    };

    // 购买菜单的按键（此时鼠标未锁定，Input 不处理按键）
    document.addEventListener('keydown', (e) => {
      if (!this.buyOpen || e.repeat) return;
      const m = /^(Digit|Numpad)([0-9])$/.exec(e.code);
      if (m) {
        this.buyKey(Number(m[2]));
      } else if (e.code === 'Backspace') {
        this.buyCat = -1;
        this.renderBuy();
      } else if (e.code === 'KeyB') {
        this.closeBuy(true);
      } else if (e.code === 'Escape') {
        this.closeBuy(false);
      } else {
        return;
      }
      // 不再交给游戏按键处理（否则同一次按 B 会把刚关掉的菜单又打开）
      e.preventDefault();
      e.stopPropagation();
    }, true);
    this.hud.buyMenuEl.addEventListener('click', (e) => {
      if (e.target === this.hud.buyMenuEl) this.closeBuy(true);
    });

    this.hud.chatInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.isComposing || e.keyCode === 229) return; // 中文输入法选词中
      if (e.key === 'Enter') {
        const text = this.hud.chatInput.value.trim();
        if (text) this.net.send({ t: 'c', m: text });
        this.closeChat();
      } else if (e.key === 'Escape') {
        this.closeChat();
      }
    });

    this.net.onMessage = (m) => this.onMessage(m);
    this.net.onClose = () => {
      this.joined = false;
      this.hud.show(false);
      this.onDisconnect('与服务器的连接已断开');
    };

    setInterval(() => {
      if (this.joined) this.net.send({ t: 'ping', c: performance.now(), rtt: Math.round(this.rtt) });
    }, 1000);

    requestAnimationFrame((t) => this.frame(t));
  }

  applySettings(s: Settings) {
    this.sens = s.sens;
    this.baseFov = s.fov;
    this.sound.setVolume(s.vol);
  }

  /** room：启动界面选的地图和两队人数，房间里还没有人时才会生效 */
  async join(name: string, room?: { map: string; size?: [number, number]; ai?: string }) {
    this.sound.init();
    await this.net.connect();
    const ok = new Promise<void>((resolve, reject) => {
      this.welcome = resolve;
      setTimeout(() => reject(new Error('服务器没有响应')), 5000);
    });
    this.net.send({ t: 'join', name, room });
    await ok;
    this.joined = true;
    this.hud.show(true);
    // 把武器模型渲染成商店和 HUD 用的小图（只做一次）
    this.icons = itemIcons();
  }

  switchTeam() {
    if (!this.joined) return;
    this.switchingTeam = true;
    this.net.send({ t: 'team' });
  }

  // ---------------------------------------------------------------- 输入

  private onKeyDown(code: string) {
    if (!this.joined || this.chatOpen) return;
    switch (code) {
      case 'Digit1': this.selectSlot(0); break;
      case 'Digit2': this.selectSlot(1); break;
      case 'Digit3': this.selectSlot(2); break;
      case 'Digit4': this.cycleGrenade(); break;
      case 'Digit5': this.selectSlot(SLOT_BOMB); break;
      case 'KeyQ': this.selectSlot(this.lastSlot); break;
      case 'KeyB': this.openBuy(); break;
      case 'Tab': this.setScoreboard(true); break;
      case 'Enter':
      case 'NumpadEnter': this.openChat(); break;
    }
  }

  private selectSlot(slot: number) {
    const s = this.pred;
    if (!s || !this.alive || slot === this.wsel || slot < 0 || slot >= SLOTS || s.inv[slot] < 0) return;
    this.lastSlot = this.wsel;
    this.wsel = slot;
  }

  /** 4 键：在身上有的投掷物之间循环 */
  private cycleGrenade() {
    const s = this.pred;
    if (!s) return;
    const cur = GRENADE_SLOTS.findIndex((g) => g === this.wsel);
    for (let k = 1; k <= GRENADE_SLOTS.length; k++) {
      const slot = GRENADE_SLOTS[(cur + k + GRENADE_SLOTS.length) % GRENADE_SLOTS.length];
      if (slot !== this.wsel && s.inv[slot] >= 0) {
        this.selectSlot(slot);
        return;
      }
    }
  }

  private cycleWeapon(dir: number) {
    const s = this.pred;
    if (!s) return;
    for (let k = 1; k <= SLOTS; k++) {
      const slot = (((this.wsel + dir * k) % SLOTS) + SLOTS) % SLOTS;
      if (s.inv[slot] >= 0) {
        this.selectSlot(slot);
        return;
      }
    }
  }

  private openChat() {
    this.chatOpen = true;
    this.input.enabled = false;
    this.input.clear();
    this.hud.setChatOpen(true);
  }

  private closeChat() {
    this.chatOpen = false;
    this.input.enabled = true;
    this.hud.setChatOpen(false);
  }

  private setScoreboard(v: boolean) {
    this.scoreboardOpen = v;
    this.hud.showScoreboard(v);
    if (v) this.renderScoreboard();
  }

  private renderScoreboard() {
    const info = this.phase === 'warmup'
      ? '热身中'
      : `第 ${this.round} 回合 · 先赢 ${this.roundsToWin} 回合的队伍获胜 · ${this.halfRounds} 回合后交换${this.bombMode ? '攻守' : '场地'}`;
    const modeName = this.mode === 'bomb' ? '爆破' : '团队歼灭';
    // 只给队友看谁带着炸弹
    const tags = new Map<number, string>();
    const latest = this.snaps[this.snaps.length - 1];
    if (latest) {
      for (const [id, p] of latest.players) if (p.flags & F_BOMB && p.team === this.myTeam) tags.set(id, '炸弹');
    }
    this.hud.renderScoreboard([...this.roster.values()], this.score, this.myId,
      `地图：${this.mapName} · ${modeName} · ${info}`, this.roleNames(), tags);
  }

  // ---------------------------------------------------------------- 阵营

  private get bombMode(): boolean {
    return this.mode === 'bomb';
  }

  /** 我当前的阵营 */
  private get mySide(): number {
    return this.sw === 1 ? 1 - this.myTeam : this.myTeam;
  }

  private sideOfTeam(team: number): number {
    return this.sw === 1 ? 1 - team : team;
  }

  /** 两队阵营的文字，非爆破模式为空 */
  private roleNames(): string[] {
    if (!this.bombMode || this.sw < 0) return ['', ''];
    return [0, 1].map((t) => SIDE_NAMES[this.sideOfTeam(t)]);
  }

  // ---------------------------------------------------------------- 购买

  private openBuy() {
    const s = this.pred;
    if (!this.joined || !this.alive || !s) return;
    if (!s.canBuy) {
      this.hud.flashNotice('购买时间已结束');
      this.sound.denied();
      return;
    }
    if (!inBuyZone(s)) {
      this.hud.flashNotice('只能在己方出生区购买');
      this.sound.denied();
      return;
    }
    this.buyOpen = true;
    this.buyCat = -1;
    this.input.clear();
    this.renderBuy();
    this.hud.showBuyMenu(true);
    if (document.pointerLockElement) document.exitPointerLock();
  }

  private closeBuy(relock: boolean) {
    if (!this.buyOpen) return;
    this.buyOpen = false;
    this.hud.showBuyMenu(false);
    if (relock) {
      this.input.requestLock();
      // 浏览器拒绝重新锁定鼠标时（例如刚按过 Esc），退回暂停菜单
      setTimeout(() => {
        if (this.joined && !this.buyOpen && !this.input.locked) this.onPauseChange(true);
      }, 400);
    } else if (!this.input.locked) {
      this.onPauseChange(true);
    }
  }

  private itemPrice(idx: number, s: PlayerState): number {
    const item = SHOP[idx];
    return item.kind === 'helmet' && s.armor >= 100 ? HELMET_ONLY_PRICE : item.price;
  }

  private itemOwned(idx: number, s: PlayerState): boolean {
    const item = SHOP[idx];
    if (item.kind === 'weapon') return s.inv[WEAPONS[item.weapon].slot] === item.weapon;
    if (item.kind === 'grenade') {
      const def = WEAPONS[item.weapon];
      return s.inv[def.slot] === item.weapon && s.ammo[def.slot] >= def.mag;
    }
    if (item.kind === 'kevlar') return s.armor >= 100;
    if (item.kind === 'kit') return s.kit;
    return s.armor >= 100 && s.helmet;
  }

  /** 拆弹器只卖给爆破模式的防守方 */
  private itemAvailable(idx: number, s: PlayerState): boolean {
    return SHOP[idx]?.kind !== 'kit' || (this.bombMode && s.side === SIDE_DEFEND);
  }

  private buy(idx: number) {
    const s = this.pred;
    const item = SHOP[idx];
    if (!s || !item || !this.alive) return;
    const fail = (msg: string) => {
      this.hud.buyMessage(msg);
      this.sound.denied();
    };
    if (!s.canBuy) return fail('购买时间已结束');
    if (!inBuyZone(s)) return fail('不在购买区内');
    if (!this.itemAvailable(idx, s)) return fail('只有防守方需要拆弹器');
    if (this.itemOwned(idx, s)) return fail(item.kind === 'grenade' ? '已经带满了' : '已经有了');
    if (s.money < this.itemPrice(idx, s)) return fail('金钱不足');
    this.pendingBuys.push(idx);
  }

  /** 当前能买的商品，按分组排好 */
  private buyGroups(s: PlayerState) {
    return BUY_GROUPS
      .map((g) => ({ title: g.title, items: g.items.filter((idx) => this.itemAvailable(idx, s)) }))
      .filter((g) => g.items.length > 0);
  }

  /** 购买菜单里按数字键：先选分组，再买分组里的第几个；买完回到选分组 */
  private buyKey(d: number) {
    const s = this.pred;
    if (!s) return;
    const groups = this.buyGroups(s);
    if (this.buyCat < 0) {
      if (d >= 1 && d <= groups.length) this.buyCat = d - 1;
    } else {
      const items = groups[this.buyCat]?.items ?? [];
      if (d >= 1 && d <= items.length) this.buy(items[d - 1]);
      this.buyCat = -1;
    }
    this.renderBuy();
  }

  private renderBuy() {
    const s = this.pred;
    if (!s) return;
    const now = this.serverTick();
    const time = this.phase === 'warmup' ? '热身阶段：随意购买'
      : this.phase === 'freeze' ? '冻结时间'
      : this.phase === 'live' ? `剩余 ${Math.max(0, Math.ceil((this.buyEnd - now) / 60))} 秒`
      : '';
    const groups = this.buyGroups(s).map((g) => ({
      title: g.title,
      items: g.items.map((idx): BuyCard => {
        const item = SHOP[idx];
        let stat = '';
        let img = '';
        let have = '';
        const owned = this.itemOwned(idx, s);
        if (item.kind === 'weapon') {
          const w = WEAPONS[item.weapon];
          const rpm = Math.round(3600 / w.interval);
          stat = `伤害 ${w.damage}${w.pellets > 1 ? `×${w.pellets}` : ''} · ${rpm} 发/分 · 弹匣 ${w.mag}`;
          if (w.zoom.length) stat += ' · 右键开镜';
          img = this.icons.get(`w${item.weapon}`) ?? '';
          if (owned) have = '已有';
        } else if (item.kind === 'grenade') {
          const w = WEAPONS[item.weapon];
          stat = item.weapon === HE ? `爆炸伤害 ${w.damage} · 半径 ${w.range} 米`
            : item.weapon === FLASH ? `致盲看到它的人 · 最多带 ${w.mag} 颗`
            : item.weapon === INCENDIARY ? `落地起火烧 ${NADE.fireTicks / 60} 秒 · 每秒 ${w.damage} 伤害`
            : `挡住视线 ${NADE.smokeTicks / 60} 秒`;
          img = this.icons.get(`w${item.weapon}`) ?? '';
          const n = s.inv[w.slot] === item.weapon ? s.ammo[w.slot] : 0;
          if (n > 0) have = `${n}/${w.mag}`;
        } else if (item.kind === 'kevlar') {
          stat = '护甲 100，减少身体受到的伤害';
          img = this.icons.get('kevlar') ?? '';
          if (owned) have = '已有';
        } else if (item.kind === 'kit') {
          stat = `拆弹时间从 ${DEFUSE_TICKS / 60} 秒缩短到 ${DEFUSE_KIT_TICKS / 60} 秒`;
          img = this.icons.get('kit') ?? '';
          if (owned) have = '已有';
        } else {
          stat = s.armor >= 100 ? '已有护甲，只补头盔' : '护甲 + 保护头部';
          img = this.icons.get('helmet') ?? '';
          if (owned) have = '已有';
        }
        const price = this.itemPrice(idx, s);
        return { idx, name: item.name, price, stat, owned, poor: s.money < price, img, have };
      }),
    }));
    this.hud.renderBuyMenu(groups, s.money, time, this.buyCat, (i) => this.buy(i), (g) => {
      this.buyCat = this.buyCat === g ? -1 : g;
      this.renderBuy();
    });
  }

  // ---------------------------------------------------------------- 网络消息

  private onMessage(m: any) {
    switch (m.t) {
      case 'w':
        this.myId = m.id;
        this.myTeam = m.team;
        if (typeof m.map === 'string') this.mapName = m.map;
        if (typeof m.mapId === 'string') this.serverMapId = m.mapId;
        this.mode = m.mode === 'elim' ? 'elim' : 'bomb';
        this.world.showSites(this.bombMode);
        this.vm.setTeam(m.team);
        this.welcome?.();
        this.welcome = null;
        break;
      case 's': this.onSnapshot(m); break;
      case 'r': this.onRoster(m); break;
      case 'rs': this.onRoundState(m); break;
      case 'fx': this.onRemoteShot(m); break;
      case 'hit':
        this.hud.hit(!!m.h, !!m.k);
        this.sound.hit(!!m.h);
        if (Array.isArray(m.p)) this.fx.blood(m.p, m.h ? 18 : 10);
        if (m.k) this.sound.kill();
        break;
      case 'hurt': this.onHurt(m); break;
      case 'k': this.onKill(m); break;
      case 'cash':
        this.hud.cash(m.d, String(m.r));
        break;
      case 'pk':
        this.sound.pickup();
        this.hud.flashNotice(m.w === BOMB ? '你捡起了炸弹（按 5 拿出）' : `拾取 ${WEAPONS[m.w]?.name ?? ''}`);
        break;
      case 'nd':
        // 有人扔出了投掷物：自己那颗本地已经在飞了，这里只认领编号
        if (Array.isArray(m.o) && Array.isArray(m.v)) {
          this.nades.onSpawn(m.id, m.k, m.o, m.v, m.by === this.myId);
          if (m.by !== this.myId) this.sound.throwNade(m.o);
        }
        break;
      case 'det': this.onDetonate(m); break;
      case 'fo':
        // 火被烟雾扑灭了
        this.nades.extinguish(m.id, performance.now());
        break;
      case 'dr': this.onReport(m); break;
      case 'dx': this.onDrumBlast(m); break;
      case 'bell':
        this.props.ring(m.i);
        break;
      case 'fl': {
        // 被闪光弹闪到；还没恢复时又被闪，取更长的那个
        const now = performance.now();
        const left = Math.max(0, this.flashDur - (now - this.flashAt) / 1000);
        this.flashDur = Math.max(left, Number(m.d) || 0);
        this.flashAt = now;
        this.sound.tinnitus(this.flashDur);
        break;
      }
      case 'boom': this.onBoom(m.p); break;
      case 'c': {
        if (m.id === 0) this.hud.chat(null, 0, String(m.m));
        else this.hud.chat(String(m.n), m.tm | 0, String(m.m));
        break;
      }
      case 'po':
        if (typeof m.c === 'number') this.rtt = performance.now() - m.c;
        break;
      case 'full':
        this.onDisconnect('服务器人数已满');
        break;
    }
  }

  private onRoundState(m: any) {
    const prevSw = this.sw;
    this.phase = m.ph;
    this.phaseEnd = m.end;
    this.buyEnd = m.buy;
    this.round = m.r;
    this.score = m.s;
    this.matchStartAt = m.ms;
    this.roundsToWin = m.win ?? ROUNDS_TO_WIN;
    this.halfRounds = m.half ?? this.roundsToWin - 1;
    if (m.mode) this.mode = m.mode === 'elim' ? 'elim' : 'bomb';
    this.sw = m.sw ? 1 : 0;
    const prevBomb = this.bomb;
    this.bomb = Array.isArray(m.b) ? { site: m.b[0], pos: [m.b[1], m.b[2], m.b[3]], at: m.b[4], state: m.b[5] } : null;
    if (this.bomb && (!prevBomb || prevBomb.at !== this.bomb.at)) this.beepT = 0;
    if (Array.isArray(m.sm)) this.smokeList = m.sm;
    if (Array.isArray(m.fi)) this.fireList = m.fi;
    if (Array.isArray(m.dm)) this.props.syncDrums(m.dm);
    this.storm = Array.isArray(m.storm) ? m.storm : null;
    if (m.ev === 'freeze' || m.ev === 'warmup') {
      this.nades.clearFlying();
      this.props.resetPots();
      this.report = null;
    }
    // 整场打完：总积分面板一直显示到下一场开始
    if (m.ph === 'over' && Array.isArray(m.st)) {
      const list: Standing[] = (m.st as any[][]).map((a) => ({
        id: a[0], name: String(a[1]), team: a[2], score: a[3], kills: a[4], deaths: a[5], assists: a[6],
        headshots: a[7], dmg: a[8], mvps: a[9], plants: a[10], defuses: a[11],
      }));
      this.hud.showResults(list, this.myId, m.s[0] > m.s[1] ? 0 : 1, m.s, m.r);
    } else {
      this.hud.hideResults();
    }
    this.hud.setTeamScore(m.s[0], m.s[1]);
    const side = this.mySide;
    switch (m.ev) {
      case 'freeze': {
        let title = `第 ${m.r} 回合`;
        let sub = '冻结时间 · 按 B 购买装备';
        if (this.bombMode) {
          sub = side === SIDE_ATTACK
            ? '你是进攻方：把炸弹安放到 A 点或 B 点'
            : '你是防守方：守住 A、B 两个炸弹点';
          if (m.r === 1) title = '比赛开始';
          else if (prevSw >= 0 && prevSw !== this.sw) title = '交换攻守！';
        } else if (m.r > 1 && prevSw >= 0 && prevSw !== this.sw) {
          title = '交换场地！';
        }
        this.hud.showBanner(title, sub, '#ffffff', 3200);
        break;
      }
      case 'live':
        this.sound.roundStart();
        this.hud.flashNotice('开始！');
        break;
      case 'planted': {
        const b = this.bomb!;
        const name = MAP.bombSites[b.site]?.name ?? '?';
        this.sound.planted();
        this.hud.showBanner(`炸弹已安放在 ${name} 点`,
          side === SIDE_ATTACK ? `守住炸弹，${BOMB_TICKS / 60} 秒后爆炸` : '赶快找到炸弹，按住 E 拆除！', '#ff6a4a', 3500);
        break;
      }
      case 'end':
        if (this.bomb?.state === 1) this.sound.defused();
        if (m.w >= 0) {
          const mvp = Array.isArray(m.mvp) ? `★ MVP：${m.mvp[1]} · ${m.mvp[2]}` : '';
          this.hud.showBanner(`${TEAM_NAMES[m.w]}获胜`, m.why, TEAM_CSS[m.w], 4500, mvp);
          this.sound.roundEnd(m.w === this.myTeam);
        } else {
          this.hud.showBanner('平局', m.why, '#dddddd');
          this.sound.roundEnd(false);
        }
        break;
      case 'over': {
        // 结果在总积分面板里（见上面），这里只把回合结束的横幅收起来
        const w = m.s[0] > m.s[1] ? 0 : 1;
        this.hud.hideBanner();
        this.report = null;
        this.sound.roundEnd(w === this.myTeam);
        break;
      }
      case 'warmup':
        this.hud.showBanner('热身阶段', '等待双方都有玩家', '#dddddd', 3000);
        break;
    }
    if (this.scoreboardOpen) this.renderScoreboard();
  }

  private onSnapshot(m: any) {
    const sample = m.k - performance.now() / TICK_MS;
    if (this.tickOffset === null || Math.abs(sample - this.tickOffset) > 30) this.tickOffset = sample;
    else this.tickOffset += (sample - this.tickOffset) * 0.06;

    const players = new Map<number, SnapPlayer>();
    for (const a of m.p as number[][]) {
      players.set(a[0], { x: a[1], y: a[2], z: a[3], yaw: a[4], pitch: a[5], flags: a[6], weapon: a[7], team: a[8] });
    }
    this.snaps.push({ tick: m.k, players });
    if (this.snaps.length > 60) this.snaps.shift();
    if (Array.isArray(m.d)) this.drops.sync(m.d);

    const me = m.me;
    if (!me) return;
    this.hp = me.hp;

    if (me.life !== this.life) {
      // 新的一条命（出生、新回合）：直接采用服务器状态
      this.life = me.life;
      this.alive = me.alive;
      this.pred = copyPlayerState(me);
      this.pending = [];
      this.pendingBuys = [];
      this.punchP = this.punchY = 0;
      this.kickP.reset();
      this.kickY.reset();
      this.kickR.reset();
      this.prevPos.set(me.x, me.y, me.z);
      this.corr.set(0, 0, 0);
      this.smoothY = 0;
      this.rampOff = 0;
      this.yaw = me.yaw;
      this.pitch = 0;
      this.wsel = me.slot;
      this.lastSlot = me.slot === 2 ? 1 : 2;
      this.stepDist = 0;
      this.killerName = '';
      this.flashDur = 0;
      this.report = null;
      if (me.alive) {
        this.switchingTeam = false;
        this.vm.reset(me.inv[me.slot]);
        this.sound.draw();
      }
      return;
    }

    if (this.alive && !me.alive) {
      const p = this.pred;
      this.deathPos.set(p ? p.x : me.x, p ? p.y : me.y, p ? p.z : me.z);
      this.deathYaw = this.yaw;
      this.deathAt = performance.now();
      this.specSnap = true;
      if (this.buyOpen) this.closeBuy(false);
    }
    this.alive = me.alive;
    if (this.alive && this.pred) this.reconcile(me, m.a);
    else this.pred = copyPlayerState(me);
  }

  /** 以服务器确认的状态为起点，重放尚未确认的输入 */
  private reconcile(me: PlayerState, ack: number) {
    const before = this.pred!;
    const s = copyPlayerState(me);
    this.pending = this.pending.filter((c) => c.seq > ack);
    for (const c of this.pending) stepPlayer(s, c, this.myId, null);
    const dx = before.x - s.x, dy = before.y - s.y, dz = before.z - s.z;
    const err2 = dx * dx + dy * dy + dz * dz;
    if (err2 > 4) {
      this.corr.set(0, 0, 0);
      this.prevPos.set(s.x, s.y, s.z);
    } else if (err2 > 1e-12) {
      // 误差很小时平滑过渡，避免画面抖动
      this.corr.x += dx; this.corr.y += dy; this.corr.z += dz;
      this.prevPos.x -= dx; this.prevPos.y -= dy; this.prevPos.z -= dz;
    }
    this.pred = s;
    if (s.inv[this.wsel] < 0) this.wsel = s.slot;
  }

  private onRoster(m: any) {
    this.roster.clear();
    for (const a of m.p as any[][]) {
      this.roster.set(a[0], {
        id: a[0], name: String(a[1]), team: a[2], kills: a[3], deaths: a[4], ping: a[5], alive: !!a[6],
        assists: a[7] ?? 0, mvps: a[8] ?? 0, score: a[9] ?? 0,
      });
    }
    this.score = m.s;
    this.hud.setTeamScore(m.s[0], m.s[1]);
    const me = this.roster.get(this.myId);
    if (me && me.team !== this.myTeam) {
      this.myTeam = me.team;
      this.vm.setTeam(me.team);
    }
    if (this.scoreboardOpen) this.renderScoreboard();
  }

  private onRemoteShot(m: any) {
    const w = WEAPONS[m.w] ?? WEAPONS[1];
    const r = this.remotes.get(m.id);
    const from = new THREE.Vector3();
    if (r && r.model.root.visible) {
      r.model.muzzleFlash();
      r.model.muzzleWorld(from);
    } else {
      from.set(m.o[0], m.o[1] - 0.15, m.o[2]);
    }
    this.sound.shot(w.model, [from.x, from.y, from.z]);
    const cam = this.world.camera.position;
    const pts = (m.p ?? []) as number[][];
    // 子弹从身边飞过：找出离镜头最近、而且是「擦身而过」（不是打在脚边）的那一颗
    let whizD = 2.6;
    let whiz: Vec3 | null = null;
    pts.forEach((p, i) => {
      const end: Vec3 = [p[0], p[1], p[2]];
      if (w.kind !== 'knife' && i < 3) this.fx.tracer(from, this.tmp2.set(p[0], p[1], p[2]));
      if (w.kind !== 'knife') this.props.shot(m.o, end);
      if (p[3] === 1) this.fx.blood(end, w.kind === 'knife' ? 8 : 10);
      else if (p[3] === 2 && w.kind !== 'knife') {
        const n: Vec3 = [p[4], p[5], p[6]];
        const surf = surfaceAt(end, n);
        this.fx.impact(end, n, surf);
        if (i < 2 && cam.distanceTo(this.tmp2.set(end[0], end[1], end[2])) < 16) this.sound.impact(end, surf, 0.8);
      }
      if (w.kind === 'knife' || !this.alive || m.id === this.myId || i >= 3) return;
      const ax = from.x, ay = from.y, az = from.z;
      const bx = end[0] - ax, by = end[1] - ay, bz = end[2] - az;
      const len2 = bx * bx + by * by + bz * bz;
      if (len2 < 1) return;
      const t = ((cam.x - ax) * bx + (cam.y - ay) * by + (cam.z - az) * bz) / len2;
      if (t <= 0.05 || t >= 0.97) return;
      const cx = ax + bx * t, cy = ay + by * t, cz = az + bz * t;
      const d = Math.hypot(cam.x - cx, cam.y - cy, cam.z - cz);
      if (d < whizD) {
        whizD = d;
        whiz = [cx, cy, cz];
      }
    });
    if (whiz) this.sound.whiz(whiz, 1 - whizD / 2.6);
  }

  /** 投掷物引爆（位置以服务器为准） */
  private onDetonate(m: any) {
    if (!Array.isArray(m.p)) return;
    const pos: Vec3 = [m.p[0], m.p[1], m.p[2]];
    this.nades.onDetonate(m.id, m.k, pos, performance.now(), m.ok !== 0);
    if (m.k === HE) {
      const cam = this.world.camera.position;
      const d = Math.hypot(cam.x - pos[0], cam.y - pos[1], cam.z - pos[2]);
      this.shake = Math.max(this.shake, Math.max(0, 0.75 - d / 16));
      this.props.blast(pos, 3);
    } else if (m.k === FLASH) {
      this.sound.flashBang(pos);
    }
  }

  /** 油桶爆炸：火光、巨响、震屏，然后原地烧起来 */
  private onDrumBlast(m: any) {
    const base = MAP.drums[m.i];
    if (!base || !Array.isArray(m.p)) return;
    const pos: Vec3 = [m.p[0], m.p[1], m.p[2]];
    this.props.explodeDrum(m.i);
    this.fx.explosion(pos, 0.34);
    this.sound.heExplosion(pos);
    const cam = this.world.camera.position;
    const d = Math.hypot(cam.x - pos[0], cam.y - pos[1], cam.z - pos[2]);
    this.shake = Math.max(this.shake, Math.max(0, 0.8 - d / 16));
    if (m.fid) {
      const now = performance.now();
      this.nades.ignite(m.fid, base, now, now + (m.fu - this.serverTick()) * TICK_MS, DRUM.h + 0.2);
    }
  }

  /** 闪光弹白屏的程度 0..1：前一段全白，然后逐渐恢复 */
  private flashAlpha(): number {
    if (this.flashDur <= 0) return 0;
    const t = (performance.now() - this.flashAt) / 1000;
    if (t >= this.flashDur) {
      this.flashDur = 0;
      return 0;
    }
    const hold = this.flashDur * 0.45;
    return t < hold ? 1 : Math.pow((this.flashDur - t) / (this.flashDur - hold), 1.6);
  }

  private onBoom(p: number[]) {
    if (!Array.isArray(p)) return;
    const pos: Vec3 = [p[0], p[1], p[2]];
    if (this.bomb) this.bomb.state = 2;
    this.bombObj.visible = false;
    this.fx.explosion(pos);
    this.sound.explosion(pos);
    const cam = this.world.camera.position;
    const d = Math.hypot(cam.x - pos[0], cam.y - pos[1], cam.z - pos[2]);
    this.shake = Math.max(this.shake, Math.max(0.15, 1.2 - d / 30));
  }

  private onHurt(m: any) {
    this.sound.hurt();
    const dmg = Number(m.d) || 0;
    const k = Math.min(1, 0.35 + dmg / 40);
    this.kickP.kick(THREE.MathUtils.degToRad(2.6 * k));
    this.kickY.kick(THREE.MathUtils.degToRad((Math.random() - 0.5) * 3 * k));
    this.kickR.kick(THREE.MathUtils.degToRad((Math.random() - 0.5) * 5 * k));
    // 被火烧：屏幕边缘泛橙色
    if (m.f) this.hud.burn();
    if (!this.pred || !Array.isArray(m.a)) return;
    const dx = m.a[0] - this.pred.x, dz = m.a[1] - this.pred.z;
    const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw);
    const fwd = dx * -sy + dz * -cy;
    const right = dx * cy + dz * -sy;
    this.hud.hurt(Math.atan2(right, fwd));
  }

  /** 伤害报告：这一回合我和每个敌人互相打了多少 */
  private onReport(m: any) {
    if (!Array.isArray(m.rows)) return;
    const rows: ReportRow[] = (m.rows as any[][]).map((a) => ({
      name: String(a[1]), team: this.roster.get(a[0])?.team ?? 1 - this.myTeam,
      dealt: a[2], dealtHits: a[3], taken: a[4], takenHits: a[5], hpLeft: a[6], killer: !!m.dead && a[0] === m.k,
    }));
    let title = '本回合伤害';
    if (m.dead) {
      const killer = m.k && m.k !== this.myId ? this.roster.get(m.k) : undefined;
      const wname = weaponName(m.w);
      title = killer ? `你被 ${killer.name} 用 ${wname}${m.h ? ' 爆头' : ''}击杀`
        : m.k === this.myId ? `你被自己的${wname}杀死了`
        : m.w === BOMB ? '你被炸弹炸死了' : '你阵亡了';
    }
    this.report = { title, rows };
  }

  private onKill(m: any) {
    const killer = m.k ? this.roster.get(m.k) : undefined;
    const victim = this.roster.get(m.v);
    const assist = m.a ? this.roster.get(m.a) : undefined;
    const wname = weaponName(m.w);
    this.hud.killFeed(
      killer && m.k !== m.v ? { name: killer.name, team: killer.team } : null,
      victim ? { name: victim.name, team: victim.team } : { name: '?', team: 0 },
      wname, !!m.h, m.k === this.myId || m.v === this.myId || m.a === this.myId, this.icons.get(`w${m.w}`) ?? '',
      assist ? { name: assist.name, team: assist.team } : null,
    );
    if (m.a === this.myId) this.hud.flashNotice('助攻');
    if (victim) victim.alive = false;
    if (m.v === this.myId) this.killerName = killer && m.k !== m.v ? killer.name : '';
    if (m.k === this.myId && m.v !== this.myId) this.hud.flashNotice(m.h ? '爆头击杀' : '击杀');
    if (this.scoreboardOpen) this.renderScoreboard();
  }

  // ---------------------------------------------------------------- 模拟

  private serverTick(): number {
    if (this.tickOffset === null) return 0;
    return performance.now() / TICK_MS + this.tickOffset;
  }

  private renderTick(): number {
    if (this.tickOffset === null) return 0;
    return this.serverTick() - INTERP_DELAY_TICKS;
  }

  private fixedStep() {
    // 每个 tick 都采样一次，清掉阵亡观战时点过的鼠标等，免得复活后误触发
    const buttons = this.input.buttons();
    if (!this.joined || !this.pred || !this.alive) return;
    const s = this.pred;
    // 买主武器时同一个 tick 里切过去（购买在切枪之前执行；买失败的话下面会切回来）
    const buy = this.pendingBuys.shift() ?? -1;
    const item = SHOP[buy];
    if (item?.kind === 'weapon' && WEAPONS[item.weapon].slot === 0 && this.wsel !== 0) {
      this.lastSlot = this.wsel;
      this.wsel = 0;
    }
    const cmd: InputCmd = {
      seq: ++this.seq,
      b: this.buyOpen ? 0 : buttons,
      yaw: this.yaw,
      pitch: this.pitch,
      w: this.wsel,
      buy,
      rt: Math.round(this.renderTick() * 100) / 100,
      l: this.life,
    };
    this.prevPos.set(s.x, s.y, s.z);
    const wasCrouch = s.crouch;
    const ev: SimEvent[] = [];
    stepPlayer(s, cmd, this.myId, ev);
    if (s.crouch !== wasCrouch) this.smoothY += eyeHeight(wasCrouch) - eyeHeight(s.crouch);
    this.pending.push(cmd);
    if (this.pending.length > 240) this.pending.shift();
    this.net.send({ t: 'i', ...cmd });
    for (const e of ev) this.onLocalEvent(e);
    if (s.inv[this.wsel] < 0 || ev.some((e) => e.type === 'drop' && s.slot !== this.wsel)) this.wsel = s.slot;

    const sp = Math.hypot(s.vx, s.vz);
    if (s.onGround && sp > 3.2) {
      this.stepDist += sp * TICK_DT;
      if (this.stepDist > 2.3) {
        this.stepDist = 0;
        this.sound.step(null, 0.12);
      }
    }
  }

  private onLocalEvent(e: SimEvent) {
    switch (e.type) {
      case 'shift': {
        // 斜坡上的小台阶不用单独做平滑：镜头本来就沿着坡面走
        const s = this.pred;
        if (!s || !s.onGround || rampSurfaceY(s.x, s.y, s.z) === null) this.smoothY -= e.dy;
        this.prevPos.y += e.dy;
        break;
      }
      case 'shot':
        this.onLocalShot(e.weapon, e.o, e.d);
        break;
      case 'reload': {
        const w = WEAPONS[e.weapon];
        if (w.shellTicks === 0) this.sound.reload(w.reloadTicks / 60);
        break;
      }
      case 'shell':
        this.sound.shell();
        break;
      case 'switch':
        this.vm.onSwitch(e.weapon);
        this.sound.draw();
        break;
      case 'zoom':
        this.sound.zoom();
        break;
      case 'dry':
        this.sound.dry();
        break;
      case 'buy':
        this.sound.buy();
        this.hud.buyMessage('');
        break;
      case 'buyfail':
        this.sound.denied();
        this.hud.buyMessage(e.reason);
        if (!this.buyOpen) this.hud.flashNotice(e.reason);
        break;
      case 'plantstart':
        this.keypadT = 0;
        break;
      case 'pin':
        this.sound.pin();
        break;
      case 'throw':
        // 不等服务器，本地立刻让它飞出去
        this.nades.throwLocal(e.weapon, e.o, e.v);
        this.vm.onThrow();
        this.sound.throwNade(null);
        break;
      case 'plantfail':
        this.sound.denied();
        this.hud.flashNotice(e.reason);
        break;
      case 'defusestart':
        this.sound.defuseStart(null);
        break;
      case 'land':
        if (e.speed > 4) {
          this.sound.land(null, Math.min(0.6, e.speed / 14));
          this.vm.onLand();
        }
        break;
    }
  }

  private onLocalShot(weapon: number, o: Vec3, dirs: Vec3[]) {
    const w = WEAPONS[weapon];
    this.vm.onShot();
    const s = this.pred;
    const ammo = s ? s.ammo[s.slot] : w.mag;
    // 弹匣快打空时（剩两成以内）枪声里多一声「叮」
    this.sound.shot(w.model, null, true, w.mag >= 7 && ammo <= Math.max(2, Math.round(w.mag * 0.2)));
    if (w.kind === 'knife') {
      if (raycastWorld(MAP.boxes, o, dirs[0], w.range)) this.sound.knifeHit(null);
      return;
    }
    // 镜头瞬间往上一跳、左右晃一点、歪一点，然后弹回来
    const kick = THREE.MathUtils.degToRad(w.viewKick) * (0.85 + Math.random() * 0.3);
    this.kickP.kick(kick);
    this.kickY.kick(kick * (Math.random() - 0.5) * 0.6);
    this.kickR.kick(kick * (Math.random() - 0.5) * 0.8);
    this.muzzleT = 0.045;
    this.muzzleI = 22 + Math.random() * 22;
    const cam = this.world.camera;
    const from = this.tmp.set(0.12, -0.1, -0.6).applyQuaternion(cam.quaternion).add(cam.position);
    dirs.forEach((d, i) => {
      const wall = raycastWorld(MAP.boxes, o, d, w.range);
      let maxT = wall ? wall.t : w.range;
      let hitPlayer = false;
      for (const [id, r] of this.remotes) {
        if (id === this.myId || !r.alive || r.hidden || r.team === this.myTeam) continue;
        const h = raycastPlayer(o, d, maxT, r.x, r.y, r.z, r.crouch);
        if (h) {
          maxT = h.t;
          hitPlayer = true;
        }
      }
      const end = this.tmp2.set(o[0] + d[0] * maxT, o[1] + d[1] * maxT, o[2] + d[2] * maxT);
      if (!hitPlayer && wall) {
        const p: Vec3 = [end.x, end.y, end.z];
        const surf = surfaceAt(p, wall.normal);
        this.fx.impact(p, wall.normal, surf);
        if (i < 2) this.sound.impact(p, surf, 0.7);
      }
      this.props.shot(o, [end.x, end.y, end.z]);
      if (i < 3) this.fx.tracer(from, end);
    });
  }

  // ---------------------------------------------------------------- 每帧

  private frame(now: number) {
    const dt = Math.min(0.1, Math.max(0, (now - this.lastFrame) / 1000));
    this.lastFrame = now;

    if (this.joined) {
      this.acc += dt;
      let n = 0;
      while (this.acc >= TICK_DT) {
        this.acc -= TICK_DT;
        if (n++ < 8) this.fixedStep();
      }
    }
    const alpha = this.acc / TICK_DT;

    // 开镜：改变视野和鼠标灵敏度
    const s = this.pred;
    const w = s ? curWeapon(s) : null;
    const scoped = !!(this.joined && this.alive && s && w && s.zoom > 0 && w.zoom.length);
    const fov = scoped ? w!.zoom[s!.zoom - 1] : this.baseFov;
    if (fov !== this.curFov) {
      this.curFov = fov;
      this.world.setFov(fov);
    }
    const toRad = Math.PI / 360;
    this.zoomSens = Math.tan(fov * toRad) / Math.tan(this.baseFov * toRad);

    this.updateRemotes(dt);
    this.updateCamera(dt, alpha);
    this.fx.update(dt);
    if (this.smokeList && this.tickOffset !== null) {
      this.nades.syncSmokes(this.smokeList, (tick) => performance.now() + (tick - this.serverTick()) * TICK_MS);
      this.smokeList = null;
    }
    if (this.fireList && this.tickOffset !== null) {
      this.nades.syncFires(this.fireList, (tick) => performance.now() + (tick - this.serverTick()) * TICK_MS);
      this.fireList = null;
    }
    this.props.update(dt);
    // 沙尘暴：强度按服务器的时间算，所有人同时起风、同时收风
    const storm = this.joined ? stormLevel(this.storm, this.serverTick()) : 0;
    this.world.setStorm(storm);
    this.hud.setStorm(storm);
    if (storm > 0 && !this.stormOn) this.hud.showBanner('沙尘暴来了', '能见度越来越低，远处什么都看不见', '#e0b872', 3200);
    this.stormOn = storm > 0;
    this.windT -= dt;
    if (storm > 0.02 && this.windT <= 0) {
      this.windT = 1.5 + Math.random() * 0.6;
      this.sound.wind(storm);
    }
    const fog = this.nades.update(dt, performance.now(), this.world.camera.position);
    this.hud.setSmoke(this.joined ? fog * 0.97 : 0);
    this.hud.setFlash(this.joined && this.alive ? this.flashAlpha() : 0);
    this.drops.update(dt);
    this.updateBomb(dt);
    this.updateHud(dt, scoped);

    const cam = this.world.camera;
    cam.getWorldDirection(this.tmp);
    this.sound.setListener(cam.position.x, cam.position.y, cam.position.z, this.tmp.x, this.tmp.y, this.tmp.z);

    this.muzzleT -= dt;
    const ml = this.world.muzzleLight;
    ml.intensity = this.muzzleT > 0 ? this.muzzleI : 0;
    if (this.muzzleT > 0) ml.position.copy(cam.position).addScaledVector(this.tmp, 0.8);

    const showVm = this.joined && this.alive && !!s && !scoped;
    if (showVm) {
      const reloadFrac = s!.reload > 0 && w!.shellTicks === 0 ? 1 - s!.reload / w!.reloadTicks : -1;
      // 拆弹时把枪放低；安放时把炸弹慢慢放下
      const lower = s!.defuse > 0 ? 1 : s!.plant > 0 ? 0.3 * (s!.plant / PLANT_TICKS) : 0;
      this.vm.setWeapon(s!.inv[s!.slot]);
      this.vm.update(dt, Math.hypot(s!.vx, s!.vz) / PHYS.runSpeed, s!.onGround, reloadFrac, this.lookDX, this.lookDY, lower, s!.pin > 0);
    }
    this.world.render(showVm);
    this.lookDX = this.lookDY = 0;

    requestAnimationFrame((t) => this.frame(t));
  }

  private updateRemotes(dt: number) {
    const snaps = this.snaps;
    if (!snaps.length) return;
    const rt = this.renderTick();
    let a: Snap | null = null;
    let b: Snap | null = null;
    for (let i = snaps.length - 1; i >= 0; i--) {
      if (snaps[i].tick <= rt) {
        a = snaps[i];
        b = snaps[i + 1] ?? null;
        break;
      }
    }
    if (!a) a = snaps[0];
    const f = b ? Math.min(1, Math.max(0, (rt - a.tick) / (b.tick - a.tick))) : 0;
    const src = b ?? a;
    const latest = snaps[snaps.length - 1];

    for (const [id, pb] of src.players) {
      let pa = a.players.get(id) ?? pb;
      // 重生等瞬移不做插值
      if (Math.abs(pa.x - pb.x) + Math.abs(pa.z - pb.z) > 4) pa = pb;
      const x = pa.x + (pb.x - pa.x) * f;
      const y = pa.y + (pb.y - pa.y) * f;
      const z = pa.z + (pb.z - pa.z) * f;
      const yaw = lerpAngle(pa.yaw, pb.yaw, f);
      const pitch = pa.pitch + (pb.pitch - pa.pitch) * f;
      const fl = (f < 0.5 ? pa : pb).flags;
      const alive = (fl & F_ALIVE) !== 0;
      const crouch = (fl & F_CROUCH) !== 0;
      const onGround = (fl & F_GROUND) !== 0;
      const hidden = (fl & F_HIDDEN) !== 0;

      let r = this.remotes.get(id);
      if (!r) {
        r = new Remote();
        this.remotes.set(id, r);
        this.world.scene.add(r.model.root);
      }
      const isMe = id === this.myId;
      r.team = pb.team;
      r.hidden = hidden;
      r.model.setTeam(pb.team);
      if (pb.weapon >= 0) r.model.setWeapon(pb.weapon);
      const spectated = !this.alive && this.specId === id;
      r.model.root.visible = !hidden && (isMe ? this.joined && !this.alive : true);
      // 队友头顶的名字：隔着烟雾就不显示
      const cp = this.world.camera.position;
      const showName = !isMe && !spectated && pb.team === this.myTeam && alive && !hidden &&
        this.nades.smokeBetween([cp.x, cp.y, cp.z], [x, y + 1.6, z]) < 1.5;
      r.model.setLabel(showName ? this.roster.get(id)?.name ?? null : null);

      const moved = Math.hypot(x - r.x, z - r.z);
      const speed = r.init && dt > 0 && moved < 3 ? moved / dt : 0;
      r.speed += (speed - r.speed) * Math.min(1, dt * 10);
      if (!isMe && r.init && alive && !hidden && moved < 3) {
        if (onGround && r.speed > 3.2) {
          r.stepDist += moved;
          if (r.stepDist > 2.3) {
            r.stepDist = 0;
            this.sound.step([x, y, z], 0.4);
          }
        }
        if (onGround && !r.onGround) this.sound.land([x, y, z], 0.35);
        // 别人安放 / 拆除炸弹的声音
        if (fl & F_PLANT) {
          r.keypadT -= dt;
          if (r.keypadT <= 0) {
            r.keypadT = 0.32;
            this.sound.keypad([x, y + 0.5, z]);
          }
        } else {
          r.keypadT = 0;
        }
        if (fl & F_DEFUSE && !(r.flags & F_DEFUSE)) this.sound.defuseStart([x, y + 0.5, z]);
      }
      r.model.setBomb((fl & F_BOMB) !== 0);
      r.model.setGear((fl & F_ARMOR) !== 0, (fl & F_HELMET) !== 0);
      r.flags = fl;
      r.x = x; r.y = y; r.z = z;
      r.yaw = yaw; r.pitch = pitch;
      r.crouch = crouch;
      r.onGround = onGround;
      r.alive = alive;
      r.init = true;
      // 别人站在斜坡上：模型贴着坡面，不跟着看不见的小台阶一顿一顿地动
      const slopeY = onGround && alive ? rampSurfaceY(x, y, z) : null;
      r.model.update(dt, { x, y: slopeY ?? y, z, yaw, pitch, crouch, alive, speed: r.speed, onGround });
    }

    for (const [id, r] of this.remotes) {
      if (!latest.players.has(id)) {
        r.model.dispose();
        this.remotes.delete(id);
      }
    }
  }

  // ---------------------------------------------------------------- 观战

  private spectateCandidates(): Remote[] {
    const list: [number, Remote][] = [];
    for (const [id, r] of this.remotes) {
      if (id !== this.myId && r.alive && !r.hidden && r.team === this.myTeam) list.push([id, r]);
    }
    list.sort((a, b) => a[0] - b[0]);
    return list.map((e) => e[1]);
  }

  private spectateTarget(): Remote | null {
    const cands = this.spectateCandidates();
    if (!cands.length) return null;
    let t = this.remotes.get(this.specId);
    if (!t || !cands.includes(t)) {
      t = cands[0];
      for (const [id, r] of this.remotes) if (r === t) this.specId = id;
      this.specSnap = true;
    }
    return t;
  }

  private cycleSpectate(dir: number) {
    const ids = [...this.remotes.entries()]
      .filter(([id, r]) => id !== this.myId && r.alive && !r.hidden && r.team === this.myTeam)
      .map(([id]) => id)
      .sort((a, b) => a - b);
    if (!ids.length) return;
    const i = ids.indexOf(this.specId);
    this.specId = ids[(((i < 0 ? 0 : i + dir) % ids.length) + ids.length) % ids.length];
    this.specSnap = true;
  }

  /** 阵亡后是否进入观战（热身阶段会很快复活，只看自己的尸体） */
  /** 地上已安放的炸弹：模型、闪灯、滴滴声；以及屏幕上的炸弹标记 */
  private updateBomb(dt: number) {
    const b = this.bomb;
    const ticking = !!b && b.state === 0 && this.bombMode;
    const obj = this.bombObj;
    obj.visible = ticking;
    let blink = false;
    if (ticking) {
      obj.position.set(b!.pos[0], b!.pos[1], b!.pos[2]);
      obj.rotation.y = (b!.pos[0] * 1.7 + b!.pos[2] * 2.3) % (Math.PI * 2);
      const left = Math.max(0, (b!.at - this.serverTick()) / 60);
      // 越接近爆炸滴得越快
      const interval = 0.12 + 0.9 * Math.min(1, left / (BOMB_TICKS / 60));
      this.beepT -= dt;
      if (this.beepT <= 0) {
        this.beepT = interval;
        this.ledT = 0.08;
        this.sound.bombBeep(b!.pos);
      }
      this.ledT -= dt;
      blink = this.ledT > 0;
    }
    BOMB_LED.color.setHex(blink ? 0xff3020 : 0x551010);

    // 自己安放时的按键声
    const s = this.pred;
    if (s && this.alive && s.plant > 0) {
      this.keypadT -= dt;
      if (this.keypadT <= 0) {
        this.keypadT = 0.32;
        this.sound.keypad(null);
      }
    }

    // 屏幕标记：进攻方能看到掉在地上的炸弹，所有人都能看到已安放的炸弹
    let target: THREE.Vector3 | null = null;
    let title = '', sub = '';
    if (this.joined && this.bombMode && this.phase !== 'warmup') {
      if (ticking) {
        target = this.tmp3.set(b!.pos[0], b!.pos[1] + 0.3, b!.pos[2]);
        title = `${MAP.bombSites[b!.site]?.name ?? '?'} 点`;
      } else if (this.mySide === SIDE_ATTACK && this.drops.bombPos(this.tmp3)) {
        target = this.tmp3.setY(this.tmp3.y + 0.3);
        title = '炸弹';
      }
    }
    if (target) {
      const cam = this.world.camera;
      sub = `${Math.round(cam.position.distanceTo(target))} m`;
      const v = this.tmp.copy(target).project(cam);
      // 在镜头后面时不显示
      if (v.z < 1 && Math.abs(v.x) < 1.2 && Math.abs(v.y) < 1.2) {
        const px = (v.x * 0.5 + 0.5) * window.innerWidth;
        const py = (-v.y * 0.5 + 0.5) * window.innerHeight;
        this.hud.setBombMarker(px, py, title, sub);
        return;
      }
    }
    this.hud.setBombMarker(null);
  }

  private isSpectating(): boolean {
    if (!this.joined || this.alive || this.phase === 'warmup') return false;
    return this.deathAt === 0 || performance.now() - this.deathAt > 2500;
  }

  private updateCamera(dt: number, alpha: number) {
    this.placeCamera(dt, alpha);
    // 爆炸震屏：只抖角度（每帧都会重新设置角度，不会累积）
    if (this.shake > 0.002) {
      const cam = this.world.camera;
      const a = this.shake * 0.035;
      cam.rotation.x += (Math.random() - 0.5) * a;
      cam.rotation.y += (Math.random() - 0.5) * a;
      cam.rotation.z += (Math.random() - 0.5) * a * 0.6;
      this.shake *= Math.exp(-dt * 2.2);
    } else {
      this.shake = 0;
    }
  }

  private placeCamera(dt: number, alpha: number) {
    const cam = this.world.camera;
    if (this.joined && this.pred && this.alive) {
      const s = this.pred;
      this.corr.multiplyScalar(Math.exp(-dt * 12));
      this.smoothY *= Math.exp(-dt * 14);
      const x = this.prevPos.x + (s.x - this.prevPos.x) * alpha + this.corr.x;
      const y = this.prevPos.y + (s.y - this.prevPos.y) * alpha + this.corr.y;
      const z = this.prevPos.z + (s.z - this.prevPos.z) * alpha + this.corr.z;
      // 踩在斜坡上：镜头贴着坡面走。上坡 / 离开坡面（比如起跳）的一瞬间高度差交给 smoothY 慢慢消化
      const slope = s.onGround ? rampSurfaceY(x, y, z) : null;
      const off = slope === null ? 0 : slope - y;
      if ((slope === null) !== (this.rampOff === 0)) this.smoothY += this.rampOff - off;
      this.rampOff = off;
      cam.position.set(x, y + off + eyeHeight(s.crouch) + this.smoothY, z);
      // 和 CS 一样：子弹按完整的后坐力飞，镜头只跟上去一部分，所以连射时子弹打在准星上方，要往下压
      const k = 1 - Math.exp(-dt * 25);
      this.punchP += (s.punchP * VIEW_RECOIL_TRACK - this.punchP) * k;
      this.punchY += (s.punchY * VIEW_RECOIL_TRACK - this.punchY) * k;
      this.kickP.update(dt);
      this.kickY.update(dt);
      this.kickR.update(dt);
      cam.rotation.set(this.pitch + this.punchP + this.kickP.x, this.yaw + this.punchY + this.kickY.x, this.kickR.x);
      return;
    }

    const target = this.isSpectating() ? this.spectateTarget() : null;
    if (target) {
      // 跟随队友的第三人称镜头
      const eye = this.tmp2.set(target.x, target.y + eyeHeight(target.crouch), target.z);
      const f = aimDir(target.yaw, target.pitch * 0.7);
      const want = this.tmp.set(-f[0] * 2.6, -f[1] * 2.6 + 0.35, -f[2] * 2.6);
      const dist = want.length();
      want.divideScalar(dist);
      const hit = raycastWorld(MAP.boxes, [eye.x, eye.y, eye.z], [want.x, want.y, want.z], dist);
      const d = hit ? Math.max(0.3, hit.t - 0.25) : dist;
      const px = eye.x + want.x * d, py = eye.y + want.y * d, pz = eye.z + want.z * d;
      if (this.specSnap) {
        cam.position.set(px, py, pz);
        this.specSnap = false;
      } else {
        const k = 1 - Math.exp(-dt * 14);
        cam.position.x += (px - cam.position.x) * k;
        cam.position.y += (py - cam.position.y) * k;
        cam.position.z += (pz - cam.position.z) * k;
      }
      cam.lookAt(eye.x + f[0] * 6, eye.y + f[1] * 6, eye.z + f[2] * 6);
    } else if (this.joined && this.deathAt > 0 && this.pred) {
      // 阵亡镜头：从尸体后上方俯视
      const t = Math.min(1, (performance.now() - this.deathAt) / 1200);
      const e = 1 - Math.pow(1 - t, 3);
      const back = 1 + 2.5 * e;
      const up = 1.4 + 1.6 * e;
      const fx = -Math.sin(this.deathYaw), fz = -Math.cos(this.deathYaw);
      const tx = this.deathPos.x, ty = this.deathPos.y + 0.4, tz = this.deathPos.z;
      const dir = this.tmp.set(-fx * back, up, -fz * back);
      const dist = dir.length();
      dir.divideScalar(dist);
      const hit = raycastWorld(MAP.boxes, [tx, ty, tz], [dir.x, dir.y, dir.z], dist);
      const d = hit ? Math.max(0.3, hit.t - 0.3) : dist;
      cam.position.set(tx + dir.x * d, ty + dir.y * d, tz + dir.z * d);
      cam.lookAt(tx, ty, tz);
    } else {
      // 菜单背景 / 无人可看：绕地图缓慢旋转
      this.menuOrbit += dt * 0.04;
      cam.position.set(Math.cos(this.menuOrbit) * 34, 17, Math.sin(this.menuOrbit) * 34);
      cam.lookAt(0, 1.5, 0);
    }
  }

  private roundClock(): { text: string; low: boolean; label: string; bomb: boolean } {
    const now = this.serverTick();
    const secs = (t: number) => Math.max(0, Math.ceil((t - now) / 60));
    switch (this.phase) {
      case 'warmup':
        if (this.matchStartAt) return { text: fmtTime(secs(this.matchStartAt)), low: false, label: '比赛即将开始', bomb: false };
        return { text: '热身', low: false, label: '等待双方都有玩家', bomb: false };
      case 'freeze':
        return { text: fmtTime(secs(this.phaseEnd)), low: false, label: `第 ${this.round} 回合 · 冻结时间`, bomb: false };
      case 'live': {
        const b = this.bomb;
        if (b && b.state === 0) {
          const name = MAP.bombSites[b.site]?.name ?? '?';
          return { text: fmtTime(secs(b.at)), low: true, label: `炸弹已安放 · ${name} 点`, bomb: true };
        }
        const s = secs(this.phaseEnd);
        return { text: fmtTime(s), low: s <= 10, label: `第 ${this.round} 回合`, bomb: false };
      }
      case 'end':
        return { text: '0:00', low: false, label: '回合结束', bomb: false };
      case 'over':
        return { text: '--:--', low: false, label: '比赛结束', bomb: false };
    }
  }

  /** 炸弹相关的 HUD：阵营、进度条、操作提示、装备标记 */
  private updateBombHud(s: PlayerState | null) {
    this.hud.setRoles(...(this.roleNames() as [string, string]));
    if (!s || !this.alive || !this.bombMode) {
      this.hud.setProgress('', -1);
      this.hud.setActionHint('');
      this.hud.setEquip('', '');
      return;
    }
    if (s.plant > 0) this.hud.setProgress('正在安放炸弹…', s.plant / PLANT_TICKS);
    else if (s.defuse > 0) {
      const total = s.kit ? DEFUSE_KIT_TICKS : DEFUSE_TICKS;
      this.hud.setProgress(s.kit ? '正在拆除炸弹（拆弹器）…' : '正在拆除炸弹…', s.defuse / total, true);
    } else this.hud.setProgress('', -1);

    let hint = '', def = false;
    const live = this.phase === 'live';
    if (s.inv[SLOT_BOMB] === BOMB && live && s.plant === 0) {
      const site = bombSiteAt(s.x, s.z);
      if (s.slot === SLOT_BOMB) hint = plantBlocker(s) || `在 ${MAP.bombSites[site].name} 点按住左键安放炸弹`;
      else if (site >= 0) hint = `你在 ${MAP.bombSites[site].name} 点 · 按 5 拿出炸弹`;
    } else if (s.side === SIDE_DEFEND && s.defuse === 0 && canDefuseHere(s)) {
      hint = s.kit ? '按住 E 拆除炸弹（5 秒）' : '按住 E 拆除炸弹（10 秒）';
      def = true;
    }
    this.hud.setActionHint(hint, def);

    if (s.inv[SLOT_BOMB] === BOMB) this.hud.setEquip('炸弹 [5]', 'bomb');
    else if (s.kit) this.hud.setEquip('拆弹器', 'kit');
    else this.hud.setEquip('', '');
  }

  private updateHud(dt: number, scoped: boolean) {
    this.fpsFrames++;
    this.fpsTime += dt;
    if (this.fpsTime >= 0.5) {
      const fps = Math.round(this.fpsFrames / this.fpsTime);
      this.fpsFrames = 0;
      this.fpsTime = 0;
      this.hud.setNet(`${fps} FPS · 延迟 ${Math.round(this.rtt)} ms`);
    }
    if (!this.joined) return;
    const s = this.pred;

    const clock = this.roundClock();
    this.hud.setRound(clock.text, clock.low, clock.label, clock.bomb);
    this.updateBombHud(s);
    const latest = this.snaps[this.snaps.length - 1];
    if (latest) {
      const alive = [0, 0], total = [0, 0];
      for (const p of latest.players.values()) {
        if (p.team !== 0 && p.team !== 1) continue;
        total[p.team]++;
        if (p.flags & F_ALIVE && !(p.flags & F_HIDDEN)) alive[p.team]++;
      }
      this.hud.setAlive(alive, total);
    }

    this.hud.setHealth(this.alive ? this.hp : 0);
    if (s) {
      const w = curWeapon(s);
      this.hud.setMoney(s.money);
      this.hud.setArmor(this.alive ? s.armor : 0, s.helmet);
      this.hud.showAmmo(this.alive);
      this.hud.setAmmo(w.name, s.ammo[s.slot], w.kind === 'grenade' ? -1 : s.reserve[s.slot], w.kind === 'knife' || w.kind === 'bomb');
      const carried: { img: string; name: string; n: number; on: boolean }[] = [];
      if (this.alive) {
        for (const slot of GRENADE_SLOTS) {
          const id = s.inv[slot];
          if (id >= 0) carried.push({ img: this.icons.get(`w${id}`) ?? '', name: WEAPONS[id].name, n: s.ammo[slot], on: s.slot === slot });
        }
      }
      this.hud.setNades(carried);
      this.hud.setReload(this.alive && s.reload > 0 ? 1 - s.reload / (w.shellTicks || w.reloadTicks) : -1);
      const fovHalf = THREE.MathUtils.degToRad(this.world.camera.fov / 2);
      const px = (Math.tan(computeSpread(s)) / Math.tan(fovHalf)) * (window.innerHeight / 2);
      // 跑动时散布很大，准星张开有个上限，免得撑满屏幕
      this.hud.setCrosshair(4 + Math.min(px, 70));
      this.hud.showCrosshair(this.alive && w.kind !== 'sniper');
      this.hud.setScope(scoped);

      let hint = '';
      if (this.alive && s.canBuy && inBuyZone(s) && !this.buyOpen) {
        hint = this.phase === 'live'
          ? `按 B 购买 · 剩余 ${Math.max(0, Math.ceil((this.buyEnd - this.serverTick()) / 60))} 秒`
          : '按 B 购买装备';
      }
      this.hud.setBuyHint(hint);
    }

    if (this.buyOpen) {
      if (!this.alive) this.closeBuy(false);
      this.buyRenderT -= dt;
      if (this.buyRenderT <= 0) {
        this.buyRenderT = 0.2;
        this.renderBuy();
      }
    }

    // 阵亡提示与观战
    const sinceDeath = performance.now() - this.deathAt;
    if (!this.alive && s && this.phase === 'warmup') {
      const remain = Math.max(0, WARMUP_RESPAWN_TICKS * TICK_MS - sinceDeath) / 1000;
      if (this.switchingTeam) this.hud.setCenter('正在切换队伍…');
      else this.hud.setCenter(`${this.killerName ? `你被 ${this.killerName} 击杀` : '你阵亡了'}|${remain.toFixed(1)}`);
    } else if (!this.alive && s && this.switchingTeam) {
      this.hud.setCenter(`已切换到${TEAM_NAMES[this.myTeam]}\n下一回合出生`);
    } else if (!this.alive && this.deathAt > 0 && sinceDeath < 2500) {
      this.hud.setCenter(this.killerName ? `你被 ${this.killerName} 击杀` : '你阵亡了');
    } else {
      this.hud.setCenter('');
    }
    // 伤害报告：阵亡之后一直显示到下一回合；活到回合结束的人在结算时显示
    const showReport = !!this.report && !this.scoreboardOpen && this.phase !== 'over' && (!this.alive || this.phase === 'end');
    this.hud.setReport(this.report?.title ?? '', showReport ? this.report!.rows : null);
    let spec = '';
    if (this.isSpectating()) {
      const t = this.spectateTarget();
      const name = t ? this.roster.get(this.specId)?.name : null;
      spec = name ? `正在观看 ${name} · 左键 / 右键 切换` : '你已阵亡，等待下一回合';
    }
    this.hud.setSpectate(spec);
  }
}
