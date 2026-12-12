// 冒烟测试：
//   npx tsx scripts/smoke-test.ts                       只跑进程内测试
//   npx tsx scripts/smoke-test.ts ws://localhost:37650/ws  另外连接正在运行的服务器测试
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import {
  BOMB_TICKS, BOMB_WIN_REWARD, BTN, DEFUSE_KIT_TICKS, DEFUSE_REWARD, FREEZE_TICKS, HALF_ROUNDS, LOSS_BASE, LOSS_STEP,
  MATCH_COUNTDOWN_TICKS, MATCH_OVER_TICKS, MAX_MONEY, PLANT_LOSS_BONUS, PLANT_REWARD, PLANT_TICKS,
  BELL, DRUM, POT, RANK_TITLES, ROUND_END_TICKS, ROUNDS_TO_WIN, SCORE, SIDE_ATTACK, SIDE_DEFEND, START_MONEY, STORM, WIN_REWARD,
  stormLevel,
} from '../shared/constants';
import { MAP, bombSiteAt, getMap, setMap } from '../shared/map';
import { ZONE_BODY, ZONE_HEAD, ZONE_LEGS, overlapsAny, raycastPlayer, sweepAxis } from '../shared/physics';
import {
  MOVE_ACCURATE, VIEW_RECOIL_TRACK, computeSpread, copyPlayerState, createPlayerState, giveWeapon, stepPlayer,
  type InputCmd, type PlayerState, type SimEvent,
} from '../shared/sim';
import { BOMB, DEFAULT_PISTOL, DRUM_KILL, FLASH, HE, INCENDIARY, KNIFE, SHOP, SHOP_KIT, SLOTS, SMOKE, WEAPONS, weaponName } from '../shared/weapons';
import {
  NADE, blockedByWorld, createNade, fireGround, fireReaches, flashDuration, heDamage, nadeDone, segmentInSphere, stepNade,
} from '../shared/grenade';
import { Game } from '../server/game';
import { BotBrain, newBoard, setBotDifficulty, solveThrow } from '../server/bots';
import { canWalk, findPath, groundAt, layersAt, nearWall, walkableCells } from '../server/nav';

let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failed++;
}

class FakeWs extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sent: any[] = [];
  send(d: string) { this.sent.push(JSON.parse(d)); }
  close() { this.readyState = 3; this.emit('close'); }
  msg(o: object) { this.emit('message', Buffer.from(JSON.stringify(o)), false); }
  of(t: string) { return this.sent.filter((m) => m.t === t); }
}

// 武器编号
const SMG = 3, SHOTGUN = 4, RIFLE = 5, SNIPER = 7;
const shopIdx = (pred: (it: (typeof SHOP)[number]) => boolean) => SHOP.findIndex(pred);
const BUY_KEVLAR = shopIdx((it) => it.kind === 'kevlar');
const buyWeapon = (id: number) => shopIdx((it) => it.kind === 'weapon' && it.weapon === id);

const idle: InputCmd = { seq: 0, b: 0, yaw: 0, pitch: 0, w: 1, buy: -1, rt: 0, l: 0 };
const spawn0 = MAP.spawns[0][0];

// ------------------------------------------------------------ 1. 物理
function physicsTests() {
  console.log('物理与移动');
  const at = (x: number, y: number, z: number, yaw = 0) => createPlayerState({ x, y, z, yaw }, 0);

  const s = at(0, 5, 20);
  s.onGround = false;
  for (let i = 0; i < 120; i++) stepPlayer(s, idle, 1, null);
  check('从空中落到地面', s.onGround && Math.abs(s.y) < 1e-9, `y=${s.y}`);

  // 走上楼梯到中央高台（西侧楼梯，从 x=-8 向东走）
  const st = at(-8, 0, 0, -Math.PI / 2);
  let onTop = false;
  for (let i = 0; i < 200; i++) {
    stepPlayer(st, { ...idle, b: BTN.FWD, yaw: -Math.PI / 2 }, 1, null);
    if (Math.abs(st.y - 2.4) < 1e-6 && st.x > -3 && st.x < 3) onTop = true;
  }
  check('能走上楼梯到高台', onTop);
  check('能从另一侧楼梯走下来', st.y === 0 && st.x > 6, `x=${st.x.toFixed(2)} y=${st.y.toFixed(3)}`);

  const w = at(5, 0, -25);
  for (let i = 0; i < 200; i++) stepPlayer(w, { ...idle, b: BTN.FWD }, 1, null);
  check('不能穿过外墙', w.z >= -32 + 0.3 - 1e-6 && w.z < -31, `z=${w.z.toFixed(3)}`);

  const jumpTo = (crouch: boolean) => {
    const p = at(-14, 0, -13.5);
    for (let i = 0; i < 90; i++) {
      let b = BTN.FWD;
      if (i === 20) b |= BTN.JUMP;
      if (crouch && i >= 26) b |= BTN.CROUCH;
      stepPlayer(p, { ...idle, b }, 1, null);
    }
    return p;
  };
  const j1 = jumpTo(false), j2 = jumpTo(true);
  check('普通跳上不去 1.2m 箱子', j1.y < 0.01, `y=${j1.y.toFixed(2)}`);
  check('蹲跳可以上 1.2m 箱子', Math.abs(j2.y - 1.2) < 1e-6, `y=${j2.y.toFixed(2)}`);

  const hw = 0.3;
  let bad = 0;
  for (const team of MAP.spawns) for (const sp of team) {
    for (const b of MAP.boxes) {
      if (sp.x + hw > b.min[0] && sp.x - hw < b.max[0] && 0.01 < b.max[1] && 1.8 > b.min[1] && sp.z + hw > b.min[2] && sp.z - hw < b.max[2] && b.mat !== 'ground') bad++;
    }
  }
  check('出生点没有卡在物体里', bad === 0, `${bad} 处重叠`);
  let outside = 0;
  MAP.spawns.forEach((list, team) => list.forEach((sp) => {
    const z = MAP.buyZones[team];
    if (sp.x < z.minX || sp.x > z.maxX || sp.z < z.minZ || sp.z > z.maxZ) outside++;
  }));
  check('所有出生点都在本队购买区内', outside === 0, `${outside} 个在外面`);
}

// ------------------------------------------------------------ 2. 武器（纯模拟）
function weaponTests() {
  console.log('武器');
  // 霰弹枪逐发装填，开火可以打断
  const s = createPlayerState(spawn0, 0);
  giveWeapon(s, SHOTGUN);
  s.slot = 0;
  s.ammo[0] = 5;
  const sg = WEAPONS[SHOTGUN];
  const run = (b: number, n = 1) => { for (let i = 0; i < n; i++) stepPlayer(s, { ...idle, b, w: 0 }, 1, null); };
  run(BTN.RELOAD);
  run(0, sg.reloadTicks + sg.shellTicks * 2);
  check('霰弹枪一发一发装填', s.ammo[0] === 8 && s.reserve[0] === sg.reserve - 3, `ammo=${s.ammo[0]} reserve=${s.reserve[0]}`);
  s.ammo[0] = 6;
  run(BTN.RELOAD);
  run(0, sg.reloadTicks + 2);
  const ev: SimEvent[] = [];
  stepPlayer(s, { ...idle, b: BTN.FIRE, w: 0 }, 1, ev);
  const shot = ev.find((e) => e.type === 'shot');
  check('装填途中开火会打断装填', !!shot && s.reload === 0 && s.ammo[0] === 6, `ammo=${s.ammo[0]} reload=${s.reload}`);
  check('霰弹枪一枪打出多颗弹丸', shot?.type === 'shot' && shot.d.length === sg.pellets, `${shot?.type === 'shot' ? shot.d.length : 0} 颗`);

  // 狙击枪开镜
  const p = createPlayerState(spawn0, 0);
  giveWeapon(p, SNIPER);
  p.slot = 0;
  const go = (b: number, n = 1) => { for (let i = 0; i < n; i++) stepPlayer(p, { ...idle, b, w: 0 }, 1, null); };
  const hip = computeSpread(p);
  go(BTN.ALT); go(0);
  const z1 = p.zoom;
  const scoped = computeSpread(p);
  go(BTN.ALT); go(0);
  const z2 = p.zoom;
  go(BTN.ALT); go(0);
  check('右键切换 1 倍 / 2 倍 / 关闭', z1 === 1 && z2 === 2 && p.zoom === 0, `${z1} ${z2} ${p.zoom}`);
  check('不开镜的狙击枪很不准', scoped * 20 < hip, `开镜 ${scoped.toFixed(4)} 不开镜 ${hip.toFixed(4)}`);
  go(BTN.ALT); go(0);
  go(BTN.FIRE);
  const afterShot = p.zoom;
  go(0, WEAPONS[SNIPER].interval + 1);
  check('开枪后退出瞄准镜，拉栓后自动回到镜中', afterShot === 0 && p.zoom === 1, `开枪后 ${afterShot} 拉栓后 ${p.zoom}`);

  recoilTests();

  // 冻结时间不能动也不能开枪
  const f = createPlayerState(spawn0, 0);
  f.frozen = true;
  const fe: SimEvent[] = [];
  for (let i = 0; i < 30; i++) stepPlayer(f, { ...idle, b: BTN.FWD | BTN.FIRE | BTN.JUMP, yaw: spawn0.yaw }, 1, fe);
  check('冻结时间内不能移动和开火', f.x === spawn0.x && f.z === spawn0.z && f.y === spawn0.y && !fe.some((e) => e.type === 'shot'));
}

/** CS 式的后坐力和精度 */
function recoilTests() {
  const DEG = 180 / Math.PI;
  const DEAGLE = 2;
  const make = (id: number) => {
    const st = createPlayerState({ x: -28, y: 0, z: 0, yaw: -Math.PI / 2 }, 0, 800);
    giveWeapon(st, id);
    st.slot = WEAPONS[id].slot;
    st.cooldown = 0;
    return st;
  };
  const step = (st: PlayerState, b: number, n = 1, ev: SimEvent[] | null = null) => {
    for (let i = 0; i < n; i++) stepPlayer(st, { ...idle, b, w: st.slot, yaw: -Math.PI / 2 }, 7, ev);
  };
  /** 子弹方向相对准星偏了多少（度）：[向上, 向右] */
  const offset = (d: number[]) => {
    const pitch = Math.asin(d[1]);
    const yaw = Math.atan2(-d[0], -d[2]);
    return [pitch * DEG, -(yaw - -Math.PI / 2) * DEG];
  };

  // 站着不动的第一枪：只有很小的散布
  const a = make(RIFLE);
  const ev: SimEvent[] = [];
  step(a, BTN.FIRE, 1, ev);
  const first = ev.find((e) => e.type === 'shot');
  const o0 = first?.type === 'shot' ? offset(first.d[0]) : [99, 99];
  check('站着不动第一枪很准', Math.hypot(o0[0], o0[1]) <= WEAPONS[RIFLE].spread * DEG + 1e-9, `偏 ${Math.hypot(o0[0], o0[1]).toFixed(3)}°`);

  // 按住连射：子弹按固定弹道往上爬，然后左右摆
  const ups: number[] = [], rights: number[] = [];
  step(a, BTN.FIRE, WEAPONS[RIFLE].interval * 29, ev);
  for (const e of ev) {
    if (e.type !== 'shot') continue;
    const [u, r] = offset(e.d[0]);
    ups.push(u);
    rights.push(r);
  }
  const pat = WEAPONS[RIFLE].pattern;
  check('步枪按住能连射 30 发', ups.length === 30, `${ups.length} 发`);
  const climb = ups[9] - ups[0];
  check('前 10 发一路往上爬（照弹道表）', ups.slice(1, 10).every((u, i) => u > ups[i] - 0.3) && Math.abs(climb - pat[9][0]) < 1.2, `第 10 发高了 ${climb.toFixed(1)}°，表里 ${pat[9][0]}°`);
  const minR = Math.min(...rights.slice(10)), maxR = Math.max(...rights.slice(10));
  check('之后先往左甩、再往右甩', minR < -2 && maxR > 1.5 && rights.indexOf(minR) < rights.indexOf(maxR), `最左 ${minR.toFixed(1)}° 最右 ${maxR.toFixed(1)}°`);
  // 两次连射弹道一致（除了很小的随机散布）
  const b = make(RIFLE);
  const ev2: SimEvent[] = [];
  step(b, BTN.FIRE, WEAPONS[RIFLE].interval * 29 + 1, ev2);
  const ups2 = ev2.filter((e) => e.type === 'shot').map((e) => (e.type === 'shot' ? offset(e.d[0])[0] : 0));
  check('每次连射的弹道形状都一样（可以练压枪）', ups2.length === 30 && ups2.every((u, i) => Math.abs(u - ups[i]) < 1.2));
  const punch = a.punchP;
  check('镜头只跟上去一部分，子弹打在准星上方', VIEW_RECOIL_TRACK < 0.6 && punch > 0.15, `后坐力 ${(punch * DEG).toFixed(1)}°，镜头 ${(punch * VIEW_RECOIL_TRACK * DEG).toFixed(1)}°`);
  step(a, 0, 30);
  check('松开后半秒内准星回到原处', Math.hypot(a.punchP, a.punchY) < 1e-6, `还剩 ${(Math.hypot(a.punchP, a.punchY) * DEG).toFixed(2)}°`);
  check('松开后连射的散布也恢复了', computeSpread(a) < WEAPONS[RIFLE].spread * 1.5, `${computeSpread(a).toFixed(4)}`);

  // 点射：每枪间隔够长就一直很准
  const c = make(RIFLE);
  const ev3: SimEvent[] = [];
  for (let k = 0; k < 6; k++) {
    step(c, BTN.FIRE, 1, ev3);
    step(c, 0, 30);
  }
  const taps = ev3.filter((e) => e.type === 'shot').map((e) => (e.type === 'shot' ? Math.hypot(...offset(e.d[0])) : 99));
  check('点射（每枪隔半秒）每一枪都打在准星附近', taps.length === 6 && taps.every((x) => x < 0.5), taps.map((x) => x.toFixed(2)).join(' '));

  // 移动：慢走（低于最高速度的 34%）没有移动散布；全速跑非常不准；反向急停很快就能打准
  const m = make(RIFLE);
  const max = 5.6 * WEAPONS[RIFLE].speedMul;
  m.vx = max * (MOVE_ACCURATE - 0.02);
  check('速度很低时没有移动散布', Math.abs(computeSpread(m) - WEAPONS[RIFLE].spread) < 1e-9);
  m.vx = max;
  check('全速奔跑开枪非常不准', computeSpread(m) > 20 * WEAPONS[RIFLE].spread, `${(computeSpread(m) * DEG).toFixed(1)}°`);
  // 往右跑满速，然后按反方向（急停） vs 直接松手
  const run = (counter: boolean) => {
    const r = make(RIFLE);
    step(r, BTN.RIGHT, 60);
    let n = 0;
    while (computeSpread(r) > WEAPONS[RIFLE].spread * 1.01 && n < 60) {
      step(r, counter && Math.hypot(r.vx, r.vz) > 0.5 ? BTN.LEFT : 0);
      n++;
    }
    return n;
  };
  const cs = run(true), rel = run(false);
  check('反向急停比直接松手更快打准', cs < rel && cs <= 6, `急停 ${cs} tick，松手 ${rel} tick`);

  // 沙鹰：第一枪准，紧接着的第二枪散布大很多
  const d = make(DEAGLE);
  const s0 = computeSpread(d);
  step(d, BTN.FIRE);
  step(d, 0, WEAPONS[DEAGLE].interval);
  const s1 = computeSpread(d);
  step(d, 0, 60);
  check('重型手枪连开第二枪很不准，停一会就恢复', s1 > s0 * 5 && computeSpread(d) < s0 * 1.2, `${(s0 * DEG).toFixed(2)}° → ${(s1 * DEG).toFixed(2)}° → ${(computeSpread(d) * DEG).toFixed(2)}°`);
}

// ------------------------------------------------------------ 3. 回合、经济、购买、掉落
function steps(g: any, n: number) { for (let i = 0; i < n; i++) g.step(); }

/** 给某个客户端发输入的小工具 */
function driver(g: any, ws: FakeWs, id: number) {
  let seq = 0;
  return (b: number, o: Partial<InputCmd> = {}) => {
    const c = g.clients.get(id);
    c.budget = 30;
    ws.msg({ t: 'i', seq: ++seq, b, yaw: c.state.yaw, pitch: c.state.pitch, w: c.state.slot, buy: -1, rt: g.tick, l: c.life, ...o });
  };
}

function place(c: any, x: number, z: number, yaw: number) {
  Object.assign(c.state, { x, y: 0, z, yaw, pitch: 0, vx: 0, vy: 0, vz: 0, onGround: true, crouch: false });
}

/** 让 c 用当前武器朝 yaw/pitch 开一枪（先把上一枪的后坐力清掉，测的是命中判定） */
function shoot(drive: ReturnType<typeof driver>, c: any, yaw: number, pitch = 0, rt?: number) {
  c.state.cooldown = 0;
  c.state.reload = 0;
  Object.assign(c.state, { punchP: 0, punchY: 0, recoil: 0, bloom: 0 });
  drive(0, { yaw, pitch });
  drive(BTN.FIRE, { yaw, pitch, ...(rt !== undefined ? { rt } : {}) });
}

function roundTests() {
  console.log('回合与经济（团队歼灭模式）');
  const g = new Game('elim') as any;
  const wa = new FakeWs(), wb = new FakeWs();
  g.addConnection(wa);
  g.addConnection(wb);
  wa.msg({ t: 'join', name: 'A' });
  const A = g.clients.get(1);
  const inA = driver(g, wa, 1);
  g.step();
  check('只有一个人时处于热身阶段', g.phase === 'warmup' && g.matchStartAt === 0);
  check('热身阶段立即出生，金钱是满的', A.alive && A.state.money === MAX_MONEY);

  wb.msg({ t: 'join', name: 'B' });
  const B = g.clients.get(2);
  const inB = driver(g, wb, 2);
  check('两人自动分到不同队伍', A.team !== B.team, `A=${A.team} B=${B.team}`);
  g.step();
  check('双方都有人后开始倒计时', g.matchStartAt > 0);
  steps(g, MATCH_COUNTDOWN_TICKS + 1);
  check('倒计时结束进入第 1 回合冻结时间', g.phase === 'freeze' && g.round === 1, `${g.phase} r${g.round}`);
  check('比赛开始金钱重置为起始金额', A.state.money === START_MONEY && B.state.money === START_MONEY);
  check('出生只有默认手枪和刀', A.state.inv[0] === -1 && A.state.inv[1] === DEFAULT_PISTOL && A.state.inv[2] === KNIFE);
  check('冻结时间状态同步给玩家', A.state.frozen && A.state.canBuy);

  // ---- 购买 ----
  inA(0, { buy: BUY_KEVLAR });
  check('冻结时间可以买防弹衣', A.state.armor === 100 && A.state.money === START_MONEY - 650, `armor=${A.state.armor} $${A.state.money}`);
  inA(0, { buy: buyWeapon(RIFLE) });
  check('钱不够买不了步枪', A.state.inv[0] === -1 && A.state.money === START_MONEY - 650);
  const bx = B.state.x, bz = B.state.z;
  place(B, 0, 0, 0);
  inB(0, { buy: BUY_KEVLAR });
  check('离开购买区不能购买', B.state.armor === 0 && B.state.money === START_MONEY);
  place(B, bx, bz, B.state.yaw);

  steps(g, FREEZE_TICKS);
  check('冻结结束，回合开始', g.phase === 'live' && !A.state.frozen && A.state.canBuy);
  check('客户端收到回合开始消息', wa.of('rs').some((m) => m.ev === 'live'));

  // ---- 击杀 → 回合结束 → 发钱 ----
  giveWeapon(A.state, RIFLE);
  A.state.slot = 0;
  place(A, -16, -13, -Math.PI / 2);
  place(B, -6, -13, Math.PI / 2);
  for (let i = 0; i < 3; i++) g.step();
  const moneyA = A.state.money, moneyB = B.state.money;
  shoot(inA, A, -Math.PI / 2);
  const hits = wa.of('hit');
  check('正对头部一枪爆头击杀', hits.length === 1 && hits[0].h === 1 && hits[0].k === 1, JSON.stringify(hits[0] ?? null));
  check('全体收到击杀消息', wa.of('k').length === 1 && wb.of('k').length === 1);
  check('B 收到受伤方向', wb.of('hurt').length === 1);
  check('一方全灭，回合立即结束', g.phase === 'end' && g.score[A.team] === 1 && g.lastWinner === A.team);
  const expA = moneyA + WEAPONS[RIFLE].killReward + WIN_REWARD;
  check('胜方获得击杀奖励和回合奖励', A.state.money === expA, `$${A.state.money}，应为 $${expA}`);
  check('败方获得失败补偿', B.state.money === moneyB + LOSS_BASE, `$${B.state.money}`);
  check('收到金钱变动提示', wa.of('cash').length === 2 && wb.of('cash').length === 1);
  check('阵亡掉落手枪', g.drops.some((d: any) => d.weapon === DEFAULT_PISTOL));

  const lifeA = A.life;
  steps(g, ROUND_END_TICKS + 1);
  check('进入第 2 回合', g.phase === 'freeze' && g.round === 2);
  check('新回合所有人重新出生', A.alive && B.alive && A.life === lifeA + 1);
  check('幸存者保留武器和护甲', A.state.inv[0] === RIFLE && A.state.armor === 100);
  check('阵亡者只有默认装备', B.state.inv[0] === -1 && B.state.inv[1] === DEFAULT_PISTOL && B.state.armor === 0);
  check('新回合清空地上的枪', g.drops.length === 0);

  // ---- 丢枪与拾取 ----
  const rifleAmmo = A.state.ammo[0] - 1;
  A.state.ammo[0] = rifleAmmo;
  inA(BTN.DROP, { w: 0 });
  check('按 G 丢出手里的枪，自动换到手枪', A.state.inv[0] === -1 && A.state.slot === 1 && g.drops.length === 1);
  const d = g.drops[0];
  Object.assign(d, { x: A.state.x, y: A.state.y + 0.5, z: A.state.z, vx: 0, vz: 0 });
  steps(g, 5);
  check('丢出后 1 秒内自己不会捡回来', A.state.inv[0] === -1 && g.drops.length === 1);
  inA(0);
  steps(g, 60);
  check('之后走过去可以捡回来', A.state.inv[0] === RIFLE && A.state.ammo[0] === rifleAmmo && wa.of('pk').length === 1);
  inA(0, { w: 0 });
  inA(BTN.DROP, { w: 0 });
  steps(g, 90);
  const d2 = g.drops[0];
  check('丢出的枪会落到地上停住', !!d2 && d2.rest && d2.y >= 0 && d2.y < 0.5, d2 ? `y=${d2.y.toFixed(2)}` : '');
  B.state.x = d2.x;
  B.state.z = d2.z;
  B.state.y = 0;
  g.step();
  check('别人走过去自动捡起（弹药保留）', B.state.inv[0] === RIFLE && B.state.ammo[0] === rifleAmmo && wb.of('pk').length === 1);
  place(B, bx, bz, B.state.yaw);
  inB(0, { buy: buyWeapon(SMG) });
  check('买新主武器时旧的被丢出', B.state.inv[0] === SMG && g.drops.some((x: any) => x.weapon === RIFLE));

  // ---- 霰弹枪近距离 ----
  inA(0, { buy: buyWeapon(SHOTGUN) });
  check('买霰弹枪', A.state.inv[0] === SHOTGUN);
  steps(g, FREEZE_TICKS);
  A.state.slot = 0;
  place(A, -16, -13, -Math.PI / 2);
  place(B, -12, -13, Math.PI / 2);
  for (let i = 0; i < 3; i++) g.step();
  shoot(inA, A, -Math.PI / 2, -0.12);
  const fx = wb.of('fx').pop();
  check('霰弹枪每颗弹丸都有落点', !!fx && fx.p.length === WEAPONS[SHOTGUN].pellets, `${fx?.p.length ?? 0} 个`);
  check('霰弹枪近距离一枪打死', !B.alive && g.phase === 'end', `B hp=${B.hp}`);
  check('连败补偿递增', wb.of('cash').pop()?.d === LOSS_BASE + LOSS_STEP);

  // ---- 时间耗尽 ----
  steps(g, ROUND_END_TICKS + FREEZE_TICKS + 2);
  check('第 3 回合开始', g.phase === 'live' && g.round === 3);
  const scoreBefore = g.score.slice();
  // 中途加入的玩家等下一回合
  const wc = new FakeWs();
  g.addConnection(wc);
  wc.msg({ t: 'join', name: 'C' });
  const C = g.clients.get(3);
  steps(g, 2);
  check('回合中途加入要等下一回合', !C.alive && !C.inRound);
  const snap = wa.of('s').pop();
  const cRow = snap?.p.find((r: number[]) => r[0] === 3);
  check('快照里标记为未参战（不显示模型）', !!cRow && (cRow[6] & 32) !== 0);
  g.phaseEnd = g.tick + 1;
  steps(g, 2);
  check('时间耗尽且存活人数相同为平局', g.phase === 'end' && g.lastWinner === -1 && g.score.join() === scoreBefore.join());
  steps(g, ROUND_END_TICKS + 1);
  // 和 CS 一样，中途加入的玩家也拿本回合的结算金钱
  check('中途加入的玩家下一回合出生', C.alive && C.inRound && C.state.money === START_MONEY + LOSS_BASE,
    `alive=${C.alive} inRound=${C.inRound} $${C.state.money}`);

  // ---- 比赛结束 ----
  g.score[A.team] = ROUNDS_TO_WIN - 1;
  g.phase = 'live';
  g.endRound(A.team, '测试');
  steps(g, ROUND_END_TICKS + 1);
  check(`先赢 ${ROUNDS_TO_WIN} 回合的队伍赢得比赛`, g.phase === 'over' && wa.of('rs').some((m) => m.ev === 'over'));
  steps(g, MATCH_OVER_TICKS + 1);
  check('之后自动开始新比赛', g.phase === 'freeze' && g.round === 1 && g.score.join() === '0,0');
  check('新比赛重置金钱和装备', A.state.money === START_MONEY && A.state.inv[0] === -1 && A.state.armor === 0);

  // ---- 人数不足回到热身 ----
  wc.close();
  wb.close();
  g.step();
  check('断线后从玩家列表移除', !g.clients.has(2) && !g.clients.has(3));
  check('一方没人时回到热身阶段', g.phase === 'warmup');
}

// ------------------------------------------------------------ 4. 护甲与延迟补偿
function combatTests() {
  console.log('护甲与命中判定');
  const g = new Game('elim') as any;
  const st = createPlayerState(spawn0, 0);
  st.armor = 100;
  const body = g.absorb(st, 100, ZONE_BODY, 0.5);
  check('护甲吸收一半身体伤害', body === 50 && st.armor === 75, `扣血 ${body} 护甲 ${st.armor}`);
  check('没有头盔时头部不受保护', g.absorb(st, 100, ZONE_HEAD, 0.5) === 100 && st.armor === 75);
  st.helmet = true;
  check('有头盔时头部也受保护', g.absorb(st, 100, ZONE_HEAD, 0.5) === 50);
  check('腿部不受护甲保护', g.absorb(st, 40, ZONE_LEGS, 0.5) === 40);
  st.armor = 10;
  const thin = g.absorb(st, 100, ZONE_BODY, 0.5);
  check('护甲耗尽后剩余伤害照常扣血', thin === 80 && st.armor === 0 && !st.helmet, `扣血 ${thin}`);

  const wa = new FakeWs(), wb = new FakeWs();
  g.addConnection(wa);
  g.addConnection(wb);
  wa.msg({ t: 'join', name: 'A' });
  wb.msg({ t: 'join', name: 'B' });
  const A = g.clients.get(1), B = g.clients.get(2);
  const inA = driver(g, wa, 1);
  steps(g, MATCH_COUNTDOWN_TICKS + FREEZE_TICKS + 3);
  check('进入回合', g.phase === 'live');

  // 延迟补偿：B 在服务器上已经走开，但 A 的屏幕上（5 tick 前）B 还在原地
  place(A, -16, -13, -Math.PI / 2);
  place(B, -6, -13, Math.PI / 2);
  for (let i = 0; i < 20; i++) g.step();
  const seenTick = g.tick - 5;
  B.state.z = -20;
  for (let i = 0; i < 3; i++) g.step();
  const before = wa.of('hit').length;
  shoot(inA, A, -Math.PI / 2, -0.05, seenTick);
  check('延迟补偿：打中 A 屏幕上看到的位置', wa.of('hit').length === before + 1 && B.alive);
  const hpNow = B.hp;
  check('中弹时准星被打得往上一抖（CS 的 aim punch）', B.state.punchP > 0.02, `${(B.state.punchP * 180 / Math.PI).toFixed(1)}°`);
  shoot(inA, A, -Math.PI / 2, -0.05);
  check('不回溯时同一位置打空', B.hp === hpNow);

  // 墙后不能被击中：B 躲到集装箱后面
  place(B, -9, -25, 0);
  place(A, -9, -15, 0);
  for (let i = 0; i < 5; i++) g.step();
  const hpWall = B.hp;
  shoot(inA, A, 0);
  check('子弹不能穿墙', B.hp === hpWall);

  // 队友不会被打到
  wb.close();
  g.step();
}

// ------------------------------------------------------------ 5. 爆破模式
function bombTests() {
  console.log('爆破模式');
  const g = new Game('bomb') as any;
  const wa = new FakeWs(), wb = new FakeWs();
  g.addConnection(wa);
  g.addConnection(wb);
  wa.msg({ t: 'join', name: 'A' });
  wb.msg({ t: 'join', name: 'B' });
  const A = g.clients.get(1), B = g.clients.get(2);
  const inA = driver(g, wa, 1), inB = driver(g, wb, 2);
  /** 连续发送 n 次同样的输入 */
  const hold = (drive: ReturnType<typeof driver>, n: number, b: number, o: Partial<InputCmd> = {}) => {
    for (let i = 0; i < n; i++) drive(b, o);
  };
  const toLive = () => {
    if (g.phase === 'end') steps(g, ROUND_END_TICKS + 1);
    if (g.phase === 'freeze') steps(g, FREEZE_TICKS + 1);
  };
  const [siteA, siteB] = MAP.bombSites;

  steps(g, MATCH_COUNTDOWN_TICKS + 2);
  check('第 1 回合 A 队进攻、B 队防守', g.phase === 'freeze' && A.state.side === SIDE_ATTACK && B.state.side === SIDE_DEFEND);
  check('进攻方在西边出生，防守方在东边', A.state.x < 0 && B.state.x > 0, `A.x=${A.state.x} B.x=${B.state.x}`);
  check('进攻方有一人带着炸弹', A.state.inv[3] === BOMB && B.state.inv[3] === -1);
  check('回合消息里带有模式', wa.of('rs').pop()?.mode === 'bomb');

  inA(0, { buy: SHOP_KIT });
  check('进攻方不能买拆弹器', !A.state.kit && A.state.money === START_MONEY);
  inB(0, { buy: SHOP_KIT });
  check('防守方可以买拆弹器', B.state.kit && B.state.money === START_MONEY - 400);
  inB(0, { buy: SHOP_KIT });
  check('拆弹器不能重复买', B.state.money === START_MONEY - 400);

  // 冻结时间不能安放
  place(A, siteA.mark[0], siteA.mark[1], 0);
  hold(inA, PLANT_TICKS + 40, BTN.FIRE, { w: 3 });
  check('冻结时间不能安放', A.state.inv[3] === BOMB && !g.bomb);

  toLive();
  check('回合开始', g.phase === 'live');
  // 炸弹点外不能安放
  const sp = MAP.spawns[SIDE_ATTACK][0];
  place(A, sp.x, sp.z, sp.yaw);
  hold(inA, PLANT_TICKS + 40, BTN.FIRE, { w: 3 });
  check('炸弹点外不能安放', A.state.inv[3] === BOMB && A.state.plant === 0 && !g.bomb);

  // 炸弹点内：松开开火键会打断安放
  place(A, siteA.mark[0], siteA.mark[1], 0);
  g.step();
  check('A 点标记在炸弹点范围内', bombSiteAt(A.state.x, A.state.z) === 0 && A.state.onGround);
  hold(inA, 40, BTN.FIRE, { w: 3 });
  const partial = A.state.plant;
  inA(0, { w: 3 });
  check('松开左键会打断安放', partial > 0 && A.state.plant === 0, `中途进度 ${partial}`);

  // 安放过程中不能移动
  const moneyA = A.state.money;
  const x0 = A.state.x, z0 = A.state.z;
  hold(inA, PLANT_TICKS - 1, BTN.FIRE | BTN.FWD, { w: 3 });
  check('安放中不能移动', A.state.plant === PLANT_TICKS - 1 && A.state.x === x0 && A.state.z === z0,
    `plant=${A.state.plant} dx=${(A.state.x - x0).toFixed(3)}`);
  inA(BTN.FIRE, { w: 3 });
  check('按住 3 秒安放成功', !!g.bomb && g.bomb.site === 0 && A.state.inv[3] === -1 && A.state.slot !== 3);
  check('安放奖励', A.state.money === moneyA + PLANT_REWARD, `$${A.state.money}`);
  check('全体收到安放消息，倒计时换成炸弹时间',
    wb.of('rs').pop()?.ev === 'planted' && g.phaseEnd === g.bomb.at && g.bomb.at === g.tick + BOMB_TICKS);
  check('回合消息里带炸弹位置', JSON.stringify(wb.of('rs').pop()?.b?.slice(0, 1)) === '[0]');

  // 进攻方全部阵亡，但炸弹还在：回合继续
  g.kill(A, null, KNIFE, false);
  check('炸弹安放后进攻方全灭，回合继续', g.phase === 'live');

  // 拆弹：防守方站到炸弹旁边按住 E
  const bomb = g.bomb;
  place(B, bomb.x + 1, bomb.z, 0);
  g.step();
  check('防守方拿到炸弹位置（用于预测拆弹）', !!B.state.defuseAt && B.state.defuseAt[0] === bomb.x);
  hold(inB, 30, BTN.USE);
  inB(0);
  check('松开 E 会打断拆弹', B.state.defuse === 0 && g.phase === 'live');
  const bx0 = B.state.x, moneyB = B.state.money;
  hold(inB, DEFUSE_KIT_TICKS - 1, BTN.USE | BTN.FWD);
  check('拆弹中不能移动', B.state.defuse === DEFUSE_KIT_TICKS - 1 && B.state.x === bx0 && g.phase === 'live');
  inB(BTN.USE);
  check('有拆弹器 5 秒拆除，防守方获胜', g.phase === 'end' && g.lastWinner === B.team && /拆除了炸弹/.test(g.lastReason),
    `${g.phase} ${g.lastReason}`);
  check('拆弹奖励 + 炸弹回合胜利奖励', B.state.money === moneyB + DEFUSE_REWARD + BOMB_WIN_REWARD, `$${B.state.money}`);
  check('输掉但安放了炸弹的进攻方有额外补偿', A.state.money === moneyA + PLANT_REWARD + LOSS_BASE + PLANT_LOSS_BONUS,
    `$${A.state.money}`);
  check('回合消息里炸弹状态为已拆除', wa.of('rs').pop()?.b?.[5] === 1);
  check('炸弹已安放，阵亡时不会再掉出炸弹', !g.drops.some((d: any) => d.weapon === BOMB));

  // ---- 第 2 回合：炸弹爆炸 ----
  steps(g, ROUND_END_TICKS + 1);
  check('第 2 回合进攻方又有炸弹，防守方保留拆弹器', g.round === 2 && A.state.inv[3] === BOMB && B.state.kit);
  toLive();
  place(A, siteB.mark[0], siteB.mark[1], 0);
  g.step();
  hold(inA, WEAPONS[BOMB].deployTicks + 1, 0, { w: 3 });
  hold(inA, PLANT_TICKS, BTN.FIRE, { w: 3 });
  check('B 点也能安放', !!g.bomb && g.bomb.site === 1);
  // 防守方站在 5 米外，进攻方站在 14 米外
  place(B, g.bomb.x - 5, g.bomb.z, 0);
  place(A, g.bomb.x - 14, g.bomb.z, 0);
  const moneyA2 = A.state.money;
  steps(g, BOMB_TICKS - 5);
  check('爆炸前回合继续', g.phase === 'live' && B.alive);
  steps(g, 10);
  check('40 秒后炸弹爆炸，进攻方获胜', g.phase === 'end' && g.lastWinner === A.team && g.lastReason === '炸弹爆炸');
  check('全体收到爆炸消息', wa.of('boom').length === 1 && wb.of('boom').length === 1);
  check('爆炸范围内的人被炸死', !B.alive && wb.of('k').pop()?.w === BOMB);
  check('14 米外受到少量伤害（不分敌我）', A.alive && A.hp > 70 && A.hp < 90, `hp=${A.hp}`);
  check('炸弹爆炸获胜奖励', A.state.money === Math.min(MAX_MONEY, moneyA2 + BOMB_WIN_REWARD), `$${A.state.money}`);

  // ---- 第 3 回合：时间耗尽 ----
  toLive();
  check('第 3 回合开始', g.round === 3 && g.phase === 'live');
  g.phaseEnd = g.tick + 1;
  steps(g, 2);
  check('时间耗尽没安放炸弹，防守方获胜', g.phase === 'end' && g.lastWinner === B.team && /时间耗尽/.test(g.lastReason));

  // ---- 第 4 回合：丢炸弹 / 捡炸弹 ----
  toLive();
  hold(inA, 2, 0, { w: 3 });
  inA(BTN.DROP, { w: 3 });
  check('按 G 可以丢出炸弹', A.state.inv[3] === -1 && g.drops.some((d: any) => d.weapon === BOMB));
  steps(g, 90);
  const bd = g.drops.find((d: any) => d.weapon === BOMB);
  place(B, bd.x, bd.z, 0);
  steps(g, 2);
  check('防守方捡不起炸弹', B.state.inv[3] === -1 && g.drops.includes(bd));
  place(A, bd.x, bd.z, 0);
  steps(g, 2);
  check('进攻方可以捡回炸弹', A.state.inv[3] === BOMB && !g.drops.includes(bd) && wa.of('pk').pop()?.w === BOMB);
  // 防守方全灭：进攻方获胜
  g.kill(B, A, KNIFE, false);
  check('防守方全灭，进攻方获胜', g.phase === 'end' && g.lastWinner === A.team);
  check('带炸弹的人没死，炸弹不会掉', A.state.inv[3] === BOMB);

  // ---- 第 5 回合：进攻方没安放就全灭 ----
  toLive();
  g.kill(A, B, KNIFE, false);
  check('进攻方没安放就全灭，防守方获胜', g.phase === 'end' && g.lastWinner === B.team);
  check('带炸弹的人阵亡时掉出炸弹', g.drops.some((d: any) => d.weapon === BOMB));

  // ---- 打满上半场 → 交换攻守 ----
  while (g.round < HALF_ROUNDS) {
    toLive();
    g.phaseEnd = g.tick + 1;
    steps(g, 2);
  }
  check(`打完第 ${HALF_ROUNDS} 回合`, g.round === HALF_ROUNDS && g.phase === 'end' && !g.swapped);
  B.state.money = 9000;
  steps(g, ROUND_END_TICKS + 1);
  check('下半场交换攻守', g.swapped && wa.of('rs').pop()?.sw === 1 &&
    A.state.side === SIDE_DEFEND && B.state.side === SIDE_ATTACK);
  check('交换后出生在对面', A.state.x > 0 && B.state.x < 0, `A.x=${A.state.x} B.x=${B.state.x}`);
  check('交换攻守后金钱和装备重置',
    A.state.money === START_MONEY && B.state.money === START_MONEY && !A.state.kit && A.state.armor === 0 && A.state.inv[0] === -1);
  check('炸弹交给新的进攻方', B.state.inv[3] === BOMB && A.state.inv[3] === -1);
  inA(0, { buy: SHOP_KIT });
  check('新的防守方可以买拆弹器', A.state.kit);

  wa.close();
  wb.close();
  g.step();
}


// ------------------------------------------------------------ 6. 投掷物
function grenadeTests() {
  console.log('投掷物');
  const buyNade = (id: number) => shopIdx((it) => it.kind === 'grenade' && it.weapon === id);
  // 购买：数量上限、栏位
  const s = createPlayerState(spawn0, 0, 5000);
  s.canBuy = true;
  const buy = (idx: number) => { const ev: SimEvent[] = []; stepPlayer(s, { ...idle, buy: idx }, 1, ev); return ev; };
  buy(buyNade(HE));
  const heAgain = buy(buyNade(HE));
  check('高爆手雷最多带 1 颗', s.inv[4] === HE && s.ammo[4] === 1 && heAgain.some((e) => e.type === 'buyfail'));
  buy(buyNade(FLASH));
  buy(buyNade(FLASH));
  const fl3 = buy(buyNade(FLASH));
  check('闪光弹最多带 2 颗', s.ammo[5] === 2 && fl3.some((e) => e.type === 'buyfail'), `ammo=${s.ammo[5]}`);
  buy(buyNade(SMOKE));
  check('三种投掷物各占一个栏位，扣钱正确', s.inv[6] === SMOKE && s.money === 5000 - 300 - 200 * 2 - 300, `$${s.money}`);

  // 扔：按住拉环、松开出手，用完自动切回枪
  s.canBuy = false;
  const run = (b: number, w: number, n = 1) => {
    const ev: SimEvent[] = [];
    for (let i = 0; i < n; i++) stepPlayer(s, { ...idle, b, w }, 1, ev);
    return ev;
  };
  run(0, 4, WEAPONS[HE].deployTicks + 1);
  const pin = run(BTN.FIRE, 4, 10);
  check('按住左键拉环，没松手就不扔', pin.some((e) => e.type === 'pin') && !pin.some((e) => e.type === 'throw') && s.pin === 1);
  const rel = run(0, 4);
  const th = rel.find((e) => e.type === 'throw');
  check('松开左键扔出去，栏位清空并切回手枪', !!th && s.inv[4] === -1 && s.slot === 1, `slot=${s.slot}`);
  const far = th?.type === 'throw' ? Math.hypot(th.v[0], th.v[2]) : 0;
  run(0, 5, WEAPONS[FLASH].deployTicks + 2);
  run(BTN.ALT, 5, 5);
  const rel2 = run(0, 5);
  const th2 = rel2.find((e) => e.type === 'throw');
  const near = th2?.type === 'throw' ? Math.hypot(th2.v[0], th2.v[2]) : 0;
  check('右键近抛比左键远投慢，闪光弹还剩 1 颗', near > 0 && near < far * 0.6 && s.ammo[5] === 1, `远 ${far.toFixed(1)} 近 ${near.toFixed(1)}`);
  check('刀和投掷物不能丢', (() => { run(0, 5, 40); return run(BTN.DROP, 5).every((e) => e.type !== 'drop'); })());

  // 飞行：落地、停稳、引爆时间；同样的初值两次模拟结果完全一样
  const n1 = createNade(HE, [0, 1.5, 0], [6, 4, 1]), n2 = createNade(HE, [0, 1.5, 0], [6, 4, 1]);
  let bounced = 0;
  for (let i = 0; i < NADE.fuse; i++) { if (stepNade(n1) > 0) bounced++; stepNade(n2); }
  check('手雷落地反弹后贴着地面', bounced > 0 && Math.abs(n1.y - NADE.radius) < 0.01, `y=${n1.y.toFixed(3)} 弹了 ${bounced} 次`);
  check('引信到时间才引爆', nadeDone(n1) && n1.age === NADE.fuse);
  check('同样的出手，轨迹逐位一致', n1.x === n2.x && n1.y === n2.y && n1.z === n2.z);
  const w = createNade(HE, [-9, 1.5, -15], [0, 0, -14]);
  for (let i = 0; i < 40; i++) stepNade(w);
  check('手雷撞墙会弹回来', w.z > -21.1 && w.vz >= 0, `z=${w.z.toFixed(2)}`);
  const sm = createNade(SMOKE, [0, 1.5, 20], [3, 2, 0]);
  let t = 0;
  while (!nadeDone(sm) && t < 400) { stepNade(sm); t++; }
  check('烟雾弹停稳后才起烟', sm.rest && t >= NADE.smokeMin && t < NADE.smokeMax, `${t} tick`);

  // 闪光、高爆的判定函数
  check('正对闪光弹致盲最久，背对很短', flashDuration(5, 1, 28) > 3 && flashDuration(5, -1, 28) < 1);
  check('闪光弹太远没效果', flashDuration(30, 1, 28) === 0);
  check('高爆伤害随距离衰减', heDamage(98, 7, 0) === 98 && heDamage(98, 7, 3.5) < 50 && heDamage(98, 7, 7.5) === 0);
  check('烟雾挡住视线的长度', Math.abs(segmentInSphere([-10, 1, 0], [10, 1, 0], [0, 1, 0], 4) - 8) < 1e-9);

  // 服务器：高爆伤敌不伤队友，墙后没事；闪光弹不分敌我；烟雾有持续时间
  const g = new Game('elim') as any;
  const ws = [new FakeWs(), new FakeWs(), new FakeWs()];
  ws.forEach((x) => g.addConnection(x));
  ws[0].msg({ t: 'join', name: 'A' });
  ws[1].msg({ t: 'join', name: 'B' });
  ws[2].msg({ t: 'join', name: 'C' });
  const [A, B, C] = [1, 2, 3].map((id) => g.clients.get(id));
  steps(g, MATCH_COUNTDOWN_TICKS + FREEZE_TICKS + 3);
  const mate = [B, C].find((c) => c.team === A.team)!, foe = [B, C].find((c) => c.team !== A.team)!;
  place(A, -16, -13, 0);
  place(mate, -14, -11, 0);
  place(foe, -14, -15, 0);
  g.spawnNade(A, HE, [-15, 0.2, -13], [0, 0, 0]);
  steps(g, NADE.fuse + 1);
  check('高爆手雷伤到敌人', foe.hp < 100 && foe.hp > 0, `hp=${foe.hp}`);
  check('高爆手雷不伤队友', mate.hp === 100);
  check('高爆手雷也会伤到自己', A.hp < 100, `hp=${A.hp}`);
  const hp = foe.hp;
  place(foe, -9, -25, 0);
  g.spawnNade(A, HE, [-9, 0.2, -19], [0, 0, 0]);
  steps(g, NADE.fuse + 1);
  check('躲在集装箱后面不受伤', foe.hp === hp, `hp ${hp} -> ${foe.hp}`);
  // 出生区的空地上：队友正对闪光弹，敌人侧对，自己背对
  place(A, -30, 1, 0);
  place(mate, -30, -1, -Math.PI / 2);
  place(foe, -28, -1, Math.PI);
  const before = [ws[0], ws[1], ws[2]].map((x) => x.of('fl').length);
  g.spawnNade(A, FLASH, [-26, 1.5, -1], [0, 0, 0]);
  steps(g, NADE.fuse + 1);
  const flashed = [A, B, C].filter((c, i) => ws[i].of('fl').length > before[i]);
  check('闪光弹不分敌我', flashed.includes(mate) && flashed.length >= 2, `${flashed.map((c) => c.name)}`);
  g.spawnNade(A, SMOKE, [0, 0.5, -20], [0, 0, 0]);
  steps(g, NADE.smokeMax);
  check('烟雾出现在列表里', g.smokes.length === 1 && g.roundMsg().sm.length === 1);
  steps(g, NADE.smokeTicks);
  check('烟雾到时间散掉', g.smokes.length === 0);
}

// ------------------------------------------------------------ 7. AI 队员
// ------------------------------------------------------------ 燃烧弹
function fireTests() {
  console.log('燃烧弹');
  setMap('depot');
  const R = WEAPONS[INCENDIARY].range;
  const last = SHOP[SHOP.length - 1];
  check('燃烧弹排在武器表和商店的最后面，不打乱已有的编号', INCENDIARY === WEAPONS.length - 1 && SLOTS === 8 && WEAPONS[INCENDIARY].slot === 7 &&
    last.kind === 'grenade' && last.weapon === INCENDIARY && SHOP[SHOP_KIT].kind === 'kit' && SHOP[10].kind === 'grenade' && SHOP[10].weapon === HE);
  const s = createPlayerState(spawn0, 0, 5000);
  s.canBuy = true;
  const buy = () => { const ev: SimEvent[] = []; stepPlayer(s, { ...idle, buy: SHOP.length - 1 }, 1, ev); return ev; };
  buy();
  const again = buy();
  check('能买燃烧弹，最多带 1 颗，占第 8 个栏位', s.inv[7] === INCENDIARY && s.ammo[7] === 1 && s.money === 5000 - WEAPONS[INCENDIARY].price &&
    again.some((e) => e.type === 'buyfail'), `$${s.money}`);

  // 飞行：一碰到地面就算引爆；一直不落地的在半空爆开，离地太高烧不起来
  const n = createNade(INCENDIARY, [0, 1.5, 20], [4, 2, 0]);
  let t = 0;
  while (!nadeDone(n) && t < 400) { stepNade(n); t++; }
  const g0 = fireGround([n.x, n.y, n.z]);
  check('燃烧弹一落地就烧起来，不等停稳', n.landed && !n.rest && t < 60 && !!g0 && Math.abs(g0[1]) < 1e-6, `${t} tick，火在 y=${g0?.[1].toFixed(3)}`);
  const up = createNade(INCENDIARY, [0, 1.5, 20], [0, 30, 0]);
  t = 0;
  while (!nadeDone(up) && t < 400) { stepNade(up); t++; }
  check('一直没落地的到时间在半空爆开，离地太高就烧不起来', !up.landed && t === NADE.fireMax && fireGround([up.x, up.y, up.z]) === null, `高度 ${up.y.toFixed(0)} 米`);
  check('火是地面上的一个圆：圈里烧得到，圈外烧不到', fireReaches([0, 0, 20], [2, 0, 20], R) && !fireReaches([0, 0, 20], [R + 0.5, 0, 20], R));
  check('火不穿墙，也烧不到别的楼层', !fireReaches([0, 0, -12], [0, 0, -9], R) && !fireReaches([0, 0, 20], [1, 2, 20], R) && fireReaches([0, 0, 20], [1, 0.8, 20], R));

  // 服务器：烧敌人和自己、不烧队友；烟雾能扑灭；烧死算击杀
  const g = new Game('elim') as any;
  const ws = [new FakeWs(), new FakeWs(), new FakeWs()];
  ws.forEach((x) => g.addConnection(x));
  ws[0].msg({ t: 'join', name: 'A' });
  ws[1].msg({ t: 'join', name: 'B' });
  ws[2].msg({ t: 'join', name: 'C' });
  const [A, B, C] = [1, 2, 3].map((id) => g.clients.get(id));
  steps(g, MATCH_COUNTDOWN_TICKS + FREEZE_TICKS + 3);
  const mate = [B, C].find((c) => c.team === A.team)!, foe = [B, C].find((c) => c.team !== A.team)!;
  foe.state.armor = 100;
  place(A, -30, 10, 0);
  place(mate, -28, 20, 0);
  place(foe, -26, 20, 0);
  g.spawnNade(A, INCENDIARY, [-27, 1, 20], [0, 0, 0]);
  steps(g, 30);
  const det = ws[0].of('det').pop();
  check('落地后地上出现一团火，客户端也收到了', g.fires.length === 1 && g.roundMsg().fi.length === 1 && det?.k === INCENDIARY && det?.ok === 1 && Math.abs(det.p[1]) < 0.01);
  steps(g, 60);
  const perSec = WEAPONS[INCENDIARY].damage;
  check('火每秒烧敌人约 40 血，护甲挡不住', foe.hp <= 100 - perSec + 8 && foe.hp >= 100 - perSec * 1.6 && foe.state.armor === 100, `hp=${foe.hp}`);
  check('火不烧队友', mate.hp === 100);
  check('烧到的伤害记在扔的人头上', A.dmg === 100 - foe.hp && ws[0].of('hit').length > 0, `${A.dmg}`);
  place(foe, -26, 29, 0);
  place(A, -27, 20.5, 0);
  steps(g, 30);
  check('自己扔的火也烧自己', A.hp < 100 && ws[0].of('hurt').some((m: any) => m.f === 1), `hp=${A.hp}`);
  place(A, -30, 10, 0);
  steps(g, NADE.fireTicks);
  check(`火烧 ${NADE.fireTicks / 60} 秒后自己熄灭`, g.fires.length === 0 && g.roundMsg().fi.length === 0);

  g.spawnNade(A, INCENDIARY, [-27, 1, 0], [0, 0, 0]);
  steps(g, 30);
  g.spawnNade(A, SMOKE, [-27, 0.5, 0.5], [0, 0, 0]);
  steps(g, NADE.smokeMin + 5);
  check('烟雾弹能把火扑灭', g.fires.length === 0 && g.smokes.length === 1 && ws[1].of('fo').length === 1);
  g.spawnNade(A, INCENDIARY, [-27, 1, 0], [0, 0, 0]);
  steps(g, 30);
  check('落在烟雾里的燃烧弹烧不起来', g.fires.length === 0 && ws[0].of('det').pop()?.ok === 0);

  foe.hp = 6;
  place(foe, -27, -10, 0);
  g.spawnNade(A, INCENDIARY, [-27, 1, -10.5], [0, 0, 0]);
  steps(g, 60);
  check('被火烧死算扔的人击杀', !foe.alive && A.kills === 1 && ws[2].of('k').some((m: any) => m.w === INCENDIARY && m.k === A.id && m.v === foe.id));

  // AI：站在敌人的火里会马上跑出去；算好角度把燃烧弹扔到目标脚下，而且不烧到自己
  {
    const brain = new BotBrain();
    const st = createPlayerState({ x: -27, y: 0, z: 0.5, yaw: 0 }, 0, 800);
    const world: any = {
      tick: 1000, phase: 'live', mode: 'elim', liveFor: 600, bomb: null, bombDrop: null, attackSite: 0,
      smokes: [], nades: [], drums: [], sight: 70, players: [], boards: [newBoard(), newBoard()],
      fires: [{ x: -27, y: 0, z: 0, r: R, team: 1, owner: 99, until: 1e9 }],
    };
    let out = -1;
    for (let i = 0; i < 120 && out < 0; i++) {
      const c = brain.think({ id: 1, team: 0, rank: 0, life: 1, hp: 100, state: st, blind: false }, world);
      stepPlayer(st, { ...idle, seq: i + 1, b: c.b, yaw: c.yaw, pitch: c.pitch, w: c.w }, 1, null);
      world.tick++;
      if (!fireReaches([-27, 0, 0], [st.x, st.y, st.z], R)) out = i;
    }
    check('AI 站在火里会马上跑出去', out >= 0 && out < 75, `${(out / 60).toFixed(1)} 秒`);
    // 往火的方向走：到了火边就停下，不往里闯
    const walker = new BotBrain();
    const sw = createPlayerState({ x: -27, y: 0, z: 9, yaw: 0 }, 0, 800);
    (walker as any).life = 1;
    let entered = false;
    for (let i = 0; i < 150; i++) {
      walker.think({ id: 2, team: 0, rank: 0, life: 1, hp: 100, state: sw, blind: false }, world);
      // 不管它想去哪，硬按着往北（火的方向）走，看 avoidFire 拦不拦得住
      const cmd: any = { b: BTN.FWD, yaw: 0, pitch: 0, w: sw.slot, buy: -1 };
      (walker as any).aimYaw = 0;
      (walker as any).avoidFire({ id: 2, team: 0, rank: 0, life: 1, hp: 100, state: sw, blind: false }, world, cmd);
      stepPlayer(sw, { ...idle, seq: i + 1, b: cmd.b, yaw: 0, pitch: 0, w: sw.slot }, 1, null);
      if (fireReaches([-27, 0, 0], [sw.x, sw.y, sw.z], R)) entered = true;
    }
    check('AI 走到火边会停下，不往火里闯', !entered && sw.z < 6 && sw.z > R, `停在离火焰中心 ${sw.z.toFixed(1)} 米`);
    const mine = { ...world, fires: [{ x: -27, y: 0, z: 0, r: R, team: 0, owner: 99, until: 1e9 }] };
    check('队友扔的火不用躲', !(brain as any).inFire({ id: 1, team: 0, state: createPlayerState({ x: -27, y: 0, z: 1, yaw: 0 }, 0, 800) }, mine) &&
      (brain as any).inFire({ id: 99, team: 0, state: createPlayerState({ x: -27, y: 0, z: 1, yaw: 0 }, 0, 800) }, mine));

    const b = createPlayerState({ x: -28, y: 0, z: 0, yaw: 0 }, 0, 800);
    giveWeapon(b, INCENDIARY);
    const tgt: [number, number, number] = [-28, 0.1, 14];
    const sol = solveThrow(b, INCENDIARY, tgt);
    let off = -1, self = -1;
    if (sol) {
      const ev: SimEvent[] = [];
      const cmd = { ...idle, w: 7, yaw: sol.yaw, pitch: sol.pitch };
      for (let i = 0; i < WEAPONS[INCENDIARY].deployTicks + 2; i++) stepPlayer(b, cmd, 1, ev);
      for (let i = 0; i < 4; i++) stepPlayer(b, { ...cmd, b: sol.btn }, 1, ev);
      stepPlayer(b, cmd, 1, ev);
      const th = ev.find((e) => e.type === 'throw');
      if (th?.type === 'throw') {
        const nd = createNade(INCENDIARY, th.o, th.v);
        for (let i = 0; i < 400 && !nadeDone(nd); i++) stepNade(nd);
        off = Math.hypot(nd.x - tgt[0], nd.z - tgt[2]);
        self = Math.hypot(nd.x - b.x, nd.z - b.z);
      }
    }
    check('AI 能把燃烧弹扔到 14 米外的目标脚下', off >= 0 && off < 2.2 && self > R + 2, `偏差 ${off.toFixed(1)} 米`);
    check('太近（会烧到自己）的目标不扔燃烧弹', solveThrow(createPlayerState({ x: -28, y: 0, z: 0, yaw: 0 }, 0, 800), INCENDIARY, [-28, 0.1, 4]) === null);
  }
  ws.forEach((x) => x.close());
  g.step();
}

// ------------------------------------------------------------ 防弹衣、头盔穿在身上（别人看得到）
function gearTests() {
  console.log('人物造型：防弹衣和头盔');
  setMap('depot');
  const g = new Game('elim') as any;
  const wa = new FakeWs(), wb = new FakeWs();
  g.addConnection(wa);
  g.addConnection(wb);
  wa.msg({ t: 'join', name: 'A' });
  wb.msg({ t: 'join', name: 'B' });
  const A = g.clients.get(1);
  const inA = driver(g, wa, 1);
  /** B 收到的最新快照里，A 的状态位 */
  const seen = () => {
    steps(g, 2);
    return wb.of('s').pop().p.find((p: number[]) => p[0] === A.id)[6] as number;
  };
  const ARMOR = 512, HELMET = 1024;
  check('刚出生没有装备：别人看到的是只穿队服', (seen() & (ARMOR | HELMET)) === 0 && A.state.armor === 0);
  inA(0, { buy: BUY_KEVLAR });
  check('买了防弹衣：别人看到他穿着防弹衣，没有头盔', A.state.armor === 100 && (seen() & ARMOR) !== 0 && (seen() & HELMET) === 0);
  inA(0, { buy: shopIdx((it) => it.kind === 'helmet') });
  check('再买头盔：别人看到防弹衣和头盔都有', A.state.helmet && (seen() & ARMOR) !== 0 && (seen() & HELMET) !== 0);
  g.absorb(A.state, 400, ZONE_BODY, 0.5);
  check('护甲被打光：防弹衣和头盔都没了', A.state.armor === 0 && (seen() & (ARMOR | HELMET)) === 0);
  check('原来的状态位没有被挤掉（存活、着地）', (seen() & 1) === 1 && (seen() & 4) === 4);
  wa.close();
  wb.close();
  g.step();
}

// ------------------------------------------------------------ 伤害报告、助攻、MVP、总积分
function statsTests() {
  console.log('伤害报告、MVP 和总积分');
  setMap('depot');
  const g = new Game('elim') as any;
  const ws = [new FakeWs(), new FakeWs(), new FakeWs()];
  ws.forEach((x) => g.addConnection(x));
  ws[0].msg({ t: 'join', name: 'A' });
  ws[1].msg({ t: 'join', name: 'B' });
  ws[2].msg({ t: 'join', name: 'C' });
  const [A, B, C] = [1, 2, 3].map((id) => g.clients.get(id));
  // A、C 一队，B 是对面
  check('三个人：A 和 C 一队，B 在对面', A.team === C.team && B.team !== A.team);
  const drive = [0, 1, 2].map((i) => driver(g, ws[i], i + 1));
  const E = -Math.PI / 2;
  /** 一回合：A 先打 B 两枪（不打死），C 把 B 打死 */
  const playRound = () => {
    place(A, -16, -13, E);
    place(C, -15, -13, E);
    place(B, -6, -13, Math.PI / 2);
    steps(g, 3);
    shoot(drive[0], A, E, -0.05);
    shoot(drive[0], A, E, -0.05);
    const afterA = B.hp;
    let n = 0;
    while (B.alive && n++ < 10) shoot(drive[2], C, E, -0.05);
    return afterA;
  };
  steps(g, MATCH_COUNTDOWN_TICKS + FREEZE_TICKS + 3);
  const afterA = playRound();
  const byA = 100 - afterA;
  check('A 打了 B 两枪，够算助攻', byA >= 40 && byA < 100, `${byA} 伤害`);
  const dead = ws[1].of('dr').pop();
  const rowA = dead?.rows.find((r: any[]) => r[0] === A.id), rowC = dead?.rows.find((r: any[]) => r[0] === C.id);
  check('阵亡的人收到伤害报告：谁杀的、每个敌人各打了他多少', !!dead && dead.dead === 1 && dead.k === C.id && dead.w === DEFAULT_PISTOL &&
    rowA?.[1] === 'A' && rowA?.[4] === byA && rowA?.[5] === 2 && rowC?.[4] === 100 - byA && rowC?.[2] === 0 && rowC?.[6] === 100,
  JSON.stringify(dead?.rows));
  check('报告按「他打我多少」从多到少排', dead.rows[0][4] >= dead.rows[1][4]);
  const kmsg = ws[0].of('k').pop();
  check('击杀消息带上助攻的人，A 记一次助攻、C 记一次击杀', kmsg?.k === C.id && kmsg?.a === A.id && A.assists === 1 && C.kills === 1 && C.assists === 0);
  const alive = ws[0].of('dr').pop();
  check('活到回合结束的人也收到自己的报告', !!alive && alive.dead === 0 && alive.rows.length === 1 && alive.rows[0][0] === B.id && alive.rows[0][2] === byA && alive.rows[0][3] === 2 && alive.rows[0][6] === 0);
  const end = g.roundMsg();
  check('回合 MVP 是获胜方击杀最多的人', g.phase === 'end' && end.mvp?.[0] === C.id && end.mvp?.[1] === 'C' && /1 次击杀/.test(end.mvp?.[2]) && C.mvps === 1 && A.mvps === 0, JSON.stringify(end.mvp));
  const score = (c: any) => g.scoreOf(c);
  check('积分：击杀 2 分、助攻 1 分、MVP 1 分', score(C) === SCORE.kill + SCORE.mvp && score(A) === SCORE.assist && score(B) === 0, `C ${score(C)} A ${score(A)}`);
  g.sendRoster();
  const roster = ws[0].of('r').pop().p;
  const rC = roster.find((p: any[]) => p[0] === C.id);
  check('计分板数据里有助攻、MVP 和积分', rC[7] === 0 && rC[8] === 1 && rC[9] === score(C) && roster.find((p: any[]) => p[0] === A.id)[7] === 1);
  g.pickMvp(A.team, A, '安放的炸弹成功爆炸');
  check('靠炸弹赢的回合，安放（拆除）的人直接是 MVP', g.lastMvp[0] === A.id && g.lastMvp[2] === '安放的炸弹成功爆炸' && A.mvps === 1);
  A.mvps = 0;
  g.pickMvp(-1, null, '');
  check('平局不评 MVP', g.lastMvp === null);

  // 再赢一回合就打完整场：进入结算，带着按积分排好的总排名
  g.score[A.team] = ROUNDS_TO_WIN - 1;
  steps(g, ROUND_END_TICKS + FREEZE_TICKS + 3);
  check('新回合开始，上一回合的账本清空', g.phase === 'live' && g.dmgLog.size === 0 && C.rKills === 0 && g.roundMsg().mvp === null);
  playRound();
  steps(g, ROUND_END_TICKS + 1);
  const over = ws[1].of('rs').pop();
  const st = over?.st as any[][];
  check('整场打完：进入结算阶段，消息里带着所有人的数据', g.phase === 'over' && over?.ph === 'over' && Array.isArray(st) && st.length === 3);
  check('总排名按积分从高到低：C、A、B', st[0][0] === C.id && st[1][0] === A.id && st[2][0] === B.id && st[0][3] > st[1][3] && st[1][3] > st[2][3], st.map((p) => `${p[1]}:${p[3]}`).join(' '));
  check('排名里每个人的击杀、死亡、助攻、伤害、MVP 都对', st[0][4] === 2 && st[0][9] === 2 && st[1][6] === 2 && st[1][8] === byA * 2 && st[2][5] === 2 && st[2][4] === 0,
    JSON.stringify(st));
  const say = ws[0].of('c').map((m: any) => m.m).find((m: string) => m.startsWith('本场排名'));
  check('聊天栏宣布前三名和称号', RANK_TITLES.length === 3 && !!say && say.includes(`「${RANK_TITLES[0]}」C`) && say.includes(`「${RANK_TITLES[1]}」A`) && say.includes(`「${RANK_TITLES[2]}」B`), say);
  check('结算阶段留够时间看面板', MATCH_OVER_TICKS >= 12 * 60);
  steps(g, MATCH_OVER_TICKS + 1);
  check('下一场开始时个人数据清零', g.phase === 'freeze' && C.kills === 0 && C.mvps === 0 && A.assists === 0 && A.dmg === 0 && score(C) === 0 && g.roundMsg().st === undefined);
  ws.forEach((x) => x.close());
  g.step();
}

function botTests() {
  console.log('AI 队员');
  check('寻路网格覆盖了大部分地图', walkableCells() > 10000, `${walkableCells()} 格`);
  const p = findPath(MAP.spawns[0][0].x, MAP.spawns[0][0].z, 11, -21.5);
  check('能找到从进攻方出生点到 A 点的路', !!p && p.length > 1);
  check('横移判断：空地能走，穿墙不能走', canWalk(-28, 0, -26, 0) && !canWalk(0, -8, 0, -13));
  check('掩体判断：贴着集装箱算有掩体，空地中间不算', nearWall(-9, -24) && !nearWall(-28, 0));

  // AI 扔雷：算出来的角度按真实的出手流程扔出去，落点确实在目标附近
  const lands = (type: number, from: [number, number], tgt: [number, number, number]) => {
    const b = createPlayerState({ x: from[0], y: 0, z: from[1], yaw: 0 }, 0, 800);
    giveWeapon(b, type);
    const slot = WEAPONS[type].slot;
    const sol = solveThrow(b, type, tgt);
    if (!sol) return { ok: false, off: -1, sol };
    const ev: SimEvent[] = [];
    const cmd = { ...idle, w: slot, yaw: sol.yaw, pitch: sol.pitch };
    for (let i = 0; i < WEAPONS[type].deployTicks + 2; i++) stepPlayer(b, cmd, 1, ev);
    for (let i = 0; i < 4; i++) stepPlayer(b, { ...cmd, b: sol.btn }, 1, ev);
    stepPlayer(b, cmd, 1, ev);
    const th = ev.find((e) => e.type === 'throw');
    if (th?.type !== 'throw') return { ok: false, off: -2, sol };
    const n = createNade(type, th.o, th.v);
    for (let i = 0; i < 400 && !nadeDone(n); i++) stepNade(n);
    const off = Math.hypot(n.x - tgt[0], n.z - tgt[2]);
    return { ok: true, off, sol };
  };
  const smk = lands(SMOKE, [-28, 0], [-28, 0.2, 14]);
  check('AI 能把烟雾弹扔到 14 米外的指定位置', smk.ok && smk.off < 3, `偏差 ${smk.off.toFixed(1)} 米`);
  const heT = lands(HE, [-6, -18], [8, 0.8, -24]);
  check('AI 能把高爆手雷扔到 15 米外的目标脚下', heT.ok && heT.off < 3.5, `偏差 ${heT.off.toFixed(1)} 米`);
  const wallT = lands(SMOKE, [0, -6], [0, 0.2, -15]);
  check('隔着 5 米高的墙也能把烟雾弹吊过去', wallT.ok && wallT.off < 3, `偏差 ${wallT.off.toFixed(1)} 米`);
  check('太近（会炸到自己）的目标不扔高爆', solveThrow(createPlayerState({ x: -28, y: 0, z: 0, yaw: 0 }, 0, 800), HE, [-28, 0.8, 5]) === null);

  // 进攻方 AI 带着烟雾弹和闪光弹走到 A 点外面：先封烟、再扔闪光弹，然后进点
  {
    const brain = new BotBrain();
    // 固定走通道这条路线（另一条是绕中路从侧门进，14 秒内到不了）
    brain.think({ id: 1, team: 0, rank: 0, life: 1, hp: 100, state: createPlayerState(spawn0, SIDE_ATTACK, 800), blind: false }, { tick: 0, phase: 'freeze', mode: 'bomb', liveFor: 0, bomb: null, bombDrop: null, attackSite: 0, smokes: [], fires: [], drums: [], sight: 70, nades: [], players: [], boards: [newBoard(), newBoard()] });
    (brain as any).route = 0.9;
    const st = createPlayerState({ x: -4, y: 0, z: -19, yaw: -Math.PI / 2 }, SIDE_ATTACK, 800);
    giveWeapon(st, RIFLE);
    giveWeapon(st, SMOKE);
    giveWeapon(st, FLASH);
    const world: any = {
      tick: 1000, phase: 'live', mode: 'bomb', liveFor: 600, bomb: null, bombDrop: null, attackSite: 0,
      smokes: [], fires: [], drums: [], sight: 70, nades: [], players: [], boards: [newBoard(), newBoard()],
    };
    const ev: SimEvent[] = [];
    const startX = st.x;
    for (let i = 0; i < 60 * 14; i++) {
      world.players = [{ id: 1, team: 0, x: st.x, y: st.y, z: st.z, crouch: st.crouch, carrier: false }];
      const c = brain.think({ id: 1, team: 0, rank: 0, life: 1, hp: 100, state: st, blind: false }, world);
      stepPlayer(st, { ...idle, b: c.b, yaw: c.yaw, pitch: c.pitch, w: c.w }, 1, ev);
      world.tick++;
      world.liveFor++;
    }
    const threw = (type: number) => ev.some((e) => e.type === 'throw' && e.weapon === type);
    check('AI 进点前会封烟雾弹', threw(SMOKE));
    check('AI 进点前会扔闪光弹', threw(FLASH));
    const mark = MAP.bombSites[0].mark;
    check('扔完之后继续推进，到炸弹点附近架枪', Math.hypot(st.x - mark[0], st.z - mark[1]) < 9.5, `x ${startX} -> ${st.x.toFixed(1)}`);
  }
  const g = new Game('bomb', { bots: 5 }) as any;
  const ws = new FakeWs();
  g.addConnection(ws);
  g.step();
  check('没有真人时不放 AI', g.clients.size === 1);
  ws.msg({ t: 'join', name: '真人' });
  const n = [0, 0];
  for (const c of g.clients.values()) n[c.team]++;
  check('真人加入后每队补齐到 5 人', n[0] === 5 && n[1] === 5, `${n}`);
  const ws2 = new FakeWs();
  g.addConnection(ws2);
  ws2.msg({ t: 'join', name: '真人2' });
  const H2 = g.clients.get(ws2 === ws2 ? [...g.clients.values()].find((c: any) => c.name === '真人2').id : 0);
  const n2 = [0, 0];
  for (const c of g.clients.values()) n2[c.team]++;
  check('又来一个真人，AI 让位，每队还是 5 人', n2[0] === 5 && n2[1] === 5 && H2.team !== g.clients.get(2).team, `${n2}`);
  // 跑一阵子：AI 会买枪、会杀人、会扔各种投掷物，比赛在推进
  const log = console.log;
  console.log = () => {};
  const seen = new Set<any>();
  let slowest = 0;
  for (let i = 0; i < 60 * 360; i++) {
    const t0 = performance.now();
    g.step();
    if (i > 600) slowest = Math.max(slowest, performance.now() - t0);
    if (i % 600 === 0) for (const c of g.clients.values()) if (c.bot) seen.add(c);
  }
  console.log = log;
  const kills = [...seen].reduce((a: number, c: any) => a + c.kills, 0);
  const thrown = (type: number) => [...seen].reduce((a: number, c: any) => a + (c.bot.thrown[type] ?? 0), 0);
  check('AI 会交火', kills > 0, `共 ${kills} 杀；扔了高爆 ${thrown(HE)} 闪光 ${thrown(FLASH)} 烟雾 ${thrown(SMOKE)}`);
  check('比赛在推进', g.round >= 2, `第 ${g.round} 回合`);
  check('AI 的计算不拖慢服务器', slowest < 16, `最慢的一个 tick ${slowest.toFixed(1)} ms`);
  ws.close();
  ws2.close();
  g.step();
  check('真人都走了，AI 也清空', g.clients.size === 0, `${g.clients.size}`);
}

// ------------------------------------------------------------ 8. 沙漠小镇
function desertTests() {
  console.log('地图：沙漠小镇');
  setMap('desert');
  check('换图后当前地图是沙漠小镇', MAP.id === 'desert' && MAP.bombSites.length === 2);
  const hw = 0.3;
  let stuck = 0, outside = 0;
  MAP.spawns.forEach((side, k) => side.forEach((sp) => {
    if (overlapsAny(MAP.boxes, [sp.x - hw, sp.y + 0.01, sp.z - hw], [sp.x + hw, sp.y + 1.8, sp.z + hw])) stuck++;
    const z = MAP.buyZones[k];
    if (sp.x < z.minX || sp.x > z.maxX || sp.z < z.minZ || sp.z > z.maxZ) outside++;
  }));
  check('出生点没有卡在物体里，都在本队购买区内', stuck === 0 && outside === 0 && MAP.spawns[0].length >= 8 && MAP.spawns[1].length >= 8, `${stuck} 处重叠，${outside} 个在外面`);
  check('寻路网格按新地图重建', walkableCells() > 9000, `${walkableCells()} 格`);
  // 碰撞的粗筛（按格子分桶）和逐个检查全部方块，结果必须一模一样
  {
    const brute = MAP.boxes.slice(0, 20), rest = MAP.boxes.slice(20);
    let diff = 0;
    let seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let i = 0; i < 20000; i++) {
      const x = (rnd() * 2 - 1) * 33, y = rnd() * 8 - 0.5, z = (rnd() * 2 - 1) * 33;
      const hw = 0.05 + rnd() * 0.4, hh = 0.1 + rnd() * 1.8;
      const mn = [x - hw, y, z - hw], mx = [x + hw, y + hh, z + hw];
      const axis = Math.floor(rnd() * 3), d = (rnd() * 2 - 1) * 3;
      // 不分桶的做法：把方块拆成两个小于分桶门槛的数组，各算一次取更受限的结果
      const a = sweepAxis(brute, mn, mx, axis, d), b = sweepAxis(rest.slice(0, 20), mn, mx, axis, d);
      let want = d > 0 ? Math.min(a, b) : Math.max(a, b);
      for (let k = 20; k < rest.length; k += 20) {
        const c = sweepAxis(rest.slice(k, k + 20), mn, mx, axis, d);
        want = d > 0 ? Math.min(want, c) : Math.max(want, c);
      }
      if (sweepAxis(MAP.boxes, mn, mx, axis, d) !== want) diff++;
      const ov = overlapsAny(brute, mn, mx) || [0, 20, 40, 60, 80, 100, 120, 140, 160, 180, 200, 220].some((k) => k < rest.length && overlapsAny(rest.slice(k, k + 20), mn, mx));
      if (overlapsAny(MAP.boxes, mn, mx) !== ov) diff++;
    }
    check('碰撞粗筛和逐个检查的结果完全一致（2 万次随机移动）', diff === 0 && MAP.boxes.length > 100 && MAP.boxes.length <= 260, `${diff} 次不一致，共 ${MAP.boxes.length} 个方块`);
  }
  let unreachable = 0;
  for (const side of MAP.spawns) for (const sp of side) for (const site of MAP.bombSites) {
    if (!findPath(sp.x, sp.z, site.mark[0], site.mark[1], sp.y, site.y ?? 0)) unreachable++;
  }
  check('两队所有出生点都能走到 A 点和 B 点', unreachable === 0, `${unreachable} 条走不通`);
  const sp0 = MAP.spawns[0][4];
  const U = 3;
  check('上层：北街、小巷、A 点、桥面、城墙走道都在 3 米高', [[0, -28], [-4, -18], [13, -23], [6.5, 0], [6.5, 22], [-1, -11.5], [11, -11.5]]
    .every(([x, z]) => groundAt(x, z, U) === U) && MAP.bombSites[0].y === U);
  check('桥洞和城墙门洞是上下两层：上面走人，下面也走人',
    [[6.5, -4], [6.5, 6], [6.5, 17]].every(([x, z]) => layersAt(x, z).join() === '0,3') && layersAt(6.5, 1).join() === '3' && layersAt(0, 0).join() === '0',
    `${layersAt(6.5, -4)} / ${layersAt(6.5, 6)} / ${layersAt(6.5, 17)}`);
  const lenOf = (path: [number, number, number?][] | null, x0: number, z0: number) => {
    if (!path) return NaN;
    let d = 0, px = x0, pz = z0;
    for (const q of path) {
      d += Math.hypot(q[0] - px, q[1] - pz);
      [px, pz] = q;
    }
    return d;
  };
  const up = findPath(6.5, -4, 6.5, -4, 0, U);
  check('从桥洞里到正上方的桥面要绕坡道上去（不会把两层当成一层）', lenOf(up, 6.5, -4) > 15 && Math.abs(up![up!.length - 1][2]! - U) < 0.01, `要走 ${lenOf(up, 6.5, -4).toFixed(0)} 米`);
  check('桥上到 A 点、城墙走道一路都在上层', [findPath(6.5, 0, 13, -23, U, U), findPath(6.5, 0, 6.5, 22, U, U)]
    .every((path) => !!path && path.every((q) => q[2]! > 2.5)));
  check('进攻方出生点能走上大坡、上桥、上城墙；防守方能从坡上 A 点',
    !!findPath(sp0.x, sp0.z, -10, -27, 0, U) && !!findPath(sp0.x, sp0.z, 6.5, 0, 0, U) && !!findPath(sp0.x, sp0.z, 6.5, 22, 0, U) &&
    !!findPath(28.5, -3, 13, -23, 0, U));
  check('暗道、小院、桥洞下面都走得通', [[-13, 23], [-17, 28], [1, 20], [6.5, -4], [6.5, 6], [14, 0]].every(([x, z]) => !!findPath(sp0.x, sp0.z, x, z, 0, 0)));
  // 真人的移动：按住前进一路走上大坡，站到北街上；过桥不掉下去；从桥洞里穿过去一直在地面
  {
    const walk = (x: number, y: number, z: number, yaw: number, ticks: number) => {
      const st = createPlayerState({ x, y, z, yaw }, 0, 800);
      let top = y, low = y;
      for (let i = 0; i < ticks; i++) {
        stepPlayer(st, { ...idle, seq: i + 1, b: BTN.FWD, yaw }, 1, null);
        top = Math.max(top, st.y);
        low = Math.min(low, st.y);
      }
      return { st, top, low };
    };
    const E = -Math.PI / 2, S = Math.PI;
    const a = walk(-25, 0, -25.6, E, 60 * 4);
    check('按住前进能直接走上大坡，到坡顶正好是上层的高度', a.st.x > -12 && Math.abs(a.st.y - U) < 1e-6 && a.st.onGround, `x ${a.st.x.toFixed(1)} y ${a.st.y.toFixed(2)}`);
    const b = walk(6.5, U, -9, S, 60 * 4);
    check('从桥北头走到南头不会掉下去', b.st.z > 10 && b.low > U - 1e-6, `z ${b.st.z.toFixed(1)}，最低 ${b.low.toFixed(2)}`);
    const c = walk(2, 0, -3.4, E, 60 * 2);
    check('从桥洞里穿过去一直在地面上', c.st.x > 10 && c.top < 1e-6, `x ${c.st.x.toFixed(1)}，最高 ${c.top.toFixed(2)}`);
    const d = walk(3.75, 0, 27.5, 0, 60 * 2);
    check('小院的坡能一路走到坡顶的平台（和城墙走道一样高）', Math.abs(d.top - U) < 1e-6, `最高 ${d.top.toFixed(2)}`);
  }
  let los = 0;
  for (const a of MAP.spawns[0]) for (const b of MAP.spawns[1]) if (!blockedByWorld([a.x, 1.65, a.z], [b.x, 1.65, b.z])) los++;
  check('两队出生点之间没有直接视线', los === 0, `${los} 对能互相看见`);
  // 给 AI 的提示都落在能走的地方
  let badHint = 0;
  // 写了高度的提示点，那一层要真的能走
  const hintOk = (p: [number, number, number?]) => {
    const g = groundAt(p[0], p[1], p[2]);
    return !Number.isNaN(g) && (p[2] === undefined || Math.abs(g - p[2]) < 0.6);
  };
  for (const h of MAP.ai.sites) for (const p of [...h.defWatch, ...h.atkWatch, ...h.main, ...h.flank]) if (!hintOk(p)) badHint++;
  for (const p of [...MAP.ai.sweep, ...MAP.ai.mid.watch, MAP.ai.mid.center]) if (!hintOk(p)) badHint++;
  check('AI 的站位 / 路线提示都在能走的位置上', badHint === 0, `${badHint} 个不行`);
  // 进点烟雾：从主路上进点前的位置扔得到
  const smokeFrom = (from: [number, number, number], k: number) => {
    const st = createPlayerState({ x: from[0], y: from[2], z: from[1], yaw: 0 }, 0, 800);
    return MAP.ai.sites[k].smokes.some((sm) => !!solveThrow(st, SMOKE, sm));
  };
  check('AI 从北街 / 小院能把进点烟雾扔到位', smokeFrom([3, -29.5, U], 0) && smokeFrom([2, 17, 0], 1));

  // 带包的 AI 从出生点出发，沿主路（A 走北街，B 走暗道）走到炸弹点并安放
  for (const k of [0, 1]) {
    const brain = new BotBrain();
    const sp = MAP.spawns[0][k === 0 ? 7 : 0];
    const st = createPlayerState(sp, SIDE_ATTACK, 800);
    giveWeapon(st, BOMB);
    st.canPlant = true;
    const world: any = {
      tick: 1000, phase: 'live', mode: 'bomb', liveFor: 60, bomb: null, bombDrop: null, attackSite: k,
      smokes: [], fires: [], drums: [], sight: 70, nades: [], players: [], boards: [newBoard(), newBoard()],
    };
    let planted = -1, secs = 0;
    for (let i = 0; i < 60 * 40 && planted < 0; i++) {
      world.players = [{ id: 1, team: 0, x: st.x, y: st.y, z: st.z, crouch: st.crouch, carrier: true }];
      const c = brain.think({ id: 1, team: 0, rank: 0, life: 1, hp: 100, state: st, blind: false }, world);
      const ev: SimEvent[] = [];
      stepPlayer(st, { ...idle, b: c.b, yaw: c.yaw, pitch: c.pitch, w: c.w }, 1, ev);
      for (const e of ev) if (e.type === 'planted') planted = e.site;
      world.tick++;
      world.liveFor++;
      secs = i / 60;
    }
    check(`带包的 AI 能从最远的出生点走到 ${MAP.bombSites[k].name} 点并安放炸弹`, planted === k, `用时 ${secs.toFixed(0)} 秒`);
  }

  // AI 在新地图上打几分钟：会交火、回合在推进
  const g = new Game('bomb', { bots: 5 }) as any;
  const ws = new FakeWs();
  g.addConnection(ws);
  ws.msg({ t: 'join', name: '真人' });
  const log = console.log;
  console.log = () => {};
  const seen = new Set<any>();
  let slowest = 0;
  for (let i = 0; i < 60 * 300; i++) {
    const t0 = performance.now();
    g.step();
    if (i > 600) slowest = Math.max(slowest, performance.now() - t0);
    if (i % 600 === 0) for (const c of g.clients.values()) if (c.bot) seen.add(c);
  }
  console.log = log;
  const kills = [...seen].reduce((a: number, c: any) => a + c.kills, 0);
  check('AI 在沙漠小镇上会交火、回合在推进', kills > 0 && g.round >= 2, `共 ${kills} 杀，第 ${g.round} 回合`);
  check('AI 的计算不拖慢服务器', slowest < 16, `最慢的一个 tick ${slowest.toFixed(1)} ms`);
  ws.close();
  g.step();
  setMap('depot');
  check('换回仓储区', MAP.id === 'depot' && !!findPath(MAP.spawns[0][0].x, MAP.spawns[0][0].z, 11, -21.5));
}

// ------------------------------------------------------------ 沙漠小镇的机关：油桶、铜钟、陶罐、沙尘暴
function propsTests() {
  console.log('沙漠小镇的机关：油桶、铜钟、沙尘暴');
  setMap('desert');
  const inBox = (min: number[], max: number[], skip: (b: any) => boolean) =>
    MAP.boxes.some((b) => !skip(b) && max[0] > b.min[0] + 1e-6 && min[0] < b.max[0] - 1e-6 && max[1] > b.min[1] + 1e-6 && min[1] < b.max[1] - 1e-6 && max[2] > b.min[2] + 1e-6 && min[2] < b.max[2] - 1e-6);
  let bad = 0;
  for (const d of MAP.drums) {
    const min = [d[0] - DRUM.r, d[1], d[2] - DRUM.r], max = [d[0] + DRUM.r, d[1] + DRUM.h, d[2] + DRUM.r];
    const own = MAP.boxes.filter((b) => b.hidden && b.min.every((v, a) => Math.abs(v - min[a]) < 1e-6) && b.max.every((v, a) => Math.abs(v - max[a]) < 1e-6));
    if (own.length !== 1 || inBox(min, max, (b) => b === own[0])) bad++;
  }
  for (const d of MAP.bells) {
    const min = d.map((v) => v - BELL.half), max = d.map((v) => v + BELL.half);
    if (inBox(min, max, (b) => b.hidden && b.min.every((v: number, a: number) => Math.abs(v - min[a]) < 1e-6))) bad++;
  }
  for (const d of MAP.pots) if (inBox([d[0] - POT.r, d[1] + 0.01, d[2] - POT.r], [d[0] + POT.r, d[1] + POT.h, d[2] + POT.r], () => false)) bad++;
  check('油桶、铜钟各有一个看不见的碰撞块，和陶罐一样都没有卡在别的东西里', bad === 0 && MAP.drums.length >= 8 && MAP.bells.length >= 1 && MAP.pots.length >= 15,
    `${MAP.drums.length} 个油桶，${MAP.bells.length} 口钟，${MAP.pots.length} 个陶罐，${bad} 处有问题`);
  check('只有沙漠小镇有这些机关和沙尘暴', getMap('depot').drums.length === 0 && getMap('depot').bells.length === 0 && !getMap('depot').storm && MAP.storm);

  const g = new Game('elim') as any;
  const ws = [new FakeWs(), new FakeWs(), new FakeWs()];
  ws.forEach((x) => g.addConnection(x));
  ws[0].msg({ t: 'join', name: 'A' });
  ws[1].msg({ t: 'join', name: 'B' });
  ws[2].msg({ t: 'join', name: 'C' });
  const [A, foe, mate] = [1, 2, 3].map((id) => g.clients.get(id));
  const drive = driver(g, ws[0], 1);
  steps(g, MATCH_COUNTDOWN_TICKS + FREEZE_TICKS + 3);
  g.storm = null;
  check('开局：油桶都完好', g.phase === 'live' && g.drums.length === MAP.drums.length && g.drums.every((d: any) => !d.dead && d.hp === DRUM.hp) && g.roundMsg().dm.length === 0);

  // ---- 子弹打油桶：东集市板车旁那个（下标 2）。A 在 8 米外开枪，敌人和队友都站在桶边 ----
  const K = 2;
  const [dx, , dz] = MAP.drums[K];
  place(A, dx, dz + 8, 0);
  place(foe, dx + 1.8, dz, 0);
  place(mate, dx, dz - 2, 0);
  steps(g, 3);
  const down = -Math.atan2(1.65 - DRUM.h * 0.5, 8);
  shoot(drive, A, 0, down);
  steps(g, 2);
  check('一枪打不炸：油桶掉耐久', !g.drums[K].dead && g.drums[K].hp < DRUM.hp && g.drums[K].hp > 0 && foe.hp === 100, `耐久 ${g.drums[K].hp.toFixed(0)}`);
  shoot(drive, A, 0, down);
  steps(g, 3);
  const dxMsg = ws[1].of('dx').pop();
  check('第二枪打炸：所有人收到爆炸消息，地图状态里记下这个桶炸了', g.drums[K].dead && dxMsg?.i === K && dxMsg?.fid > 0 && g.roundMsg().dm.join() === String(K));
  check('油桶爆炸伤到旁边的敌人', foe.hp < 70 && foe.hp > 0, `hp=${foe.hp}`);
  check('不伤引爆者的队友；引爆的人站得够远也没事', mate.hp === 100 && A.hp === 100);
  check('伤害记在引爆的人头上', A.dmg === 100 - foe.hp && ws[0].of('hit').length > 0);
  check('炸完在原地留下一片火（从桶顶上方算视线，桶的残骸不挡火）', g.fires.length === 1 && g.fires[0].lift > DRUM.h && g.fires[0].owner === A.id &&
    Math.abs(g.fires[0].x - dx) < 1e-9 && g.roundMsg().fi[0][5] > DRUM.h);
  const hpAfterBlast = foe.hp;
  steps(g, 24);
  check('站在油桶的火里会被烧', foe.hp < hpAfterBlast && mate.hp === 100, `${hpAfterBlast} -> ${foe.hp}`);
  place(foe, 18, 11, 0);
  place(mate, 18, 12, 0);
  shoot(drive, A, 0, down);
  steps(g, DRUM.fireTicks + 5);
  check('炸过的桶不会再炸，火到时间熄灭', g.fires.length === 0 && ws[1].of('dx').length === 1);

  // ---- 手雷和火也能引爆 ----
  const far = (i: number) => MAP.drums[i];
  place(A, -28, 0, 0);
  g.spawnNade(A, HE, [far(6)[0] - 0.2, 0.2, far(6)[2] - 1.6], [0, 0, 0]);
  steps(g, NADE.fuse + DRUM.chainTicks + 10);
  check('手雷在旁边爆炸会引爆油桶（晚一点跟着炸）', g.drums[6].dead && ws[1].of('dx').some((m: any) => m.i === 6));
  g.spawnNade(A, INCENDIARY, [far(7)[0] + 1.6, 1, far(7)[2]], [0, 0, 0]);
  steps(g, 60);
  check('火刚烧到油桶时还没炸', !g.drums[7].dead && g.drums[7].hp < DRUM.hp);
  steps(g, 80);
  check('火里的油桶烧一秒多就炸', g.drums[7].dead);
  steps(g, NADE.fireTicks);

  // ---- 铜钟 ----
  const bell = MAP.bells[0];
  place(A, bell[0], bell[2] + 10.6, 0);
  steps(g, 2);
  const up = Math.atan2(bell[1] - 1.65, 10.6);
  shoot(drive, A, 0, up);
  check('打中铜钟：所有人都收到钟响', ws[1].of('bell').length === 1 && ws[1].of('bell')[0].i === 0 && ws[0].of('bell').length === 1);
  shoot(drive, A, 0, up);
  check('连着打不会响成一片', ws[1].of('bell').length === 1);
  steps(g, BELL.gapTicks + 1);
  shoot(drive, A, 0, up);
  shoot(drive, A, 0, 0);
  check('隔一会儿再打又响一声；没打中钟不响', ws[1].of('bell').length === 2);

  // ---- 沙尘暴 ----
  check('沙尘暴的强度：起风前是 0，慢慢变大到 1，结束前慢慢变小', stormLevel(null, 5) === 0 && stormLevel([100, 100 + STORM.ticks], 100) === 0 &&
    Math.abs(stormLevel([100, 100 + STORM.ticks], 100 + STORM.ramp / 2) - 0.5) < 1e-9 && stormLevel([100, 100 + STORM.ticks], 100 + STORM.ticks / 2) === 1 &&
    Math.abs(stormLevel([100, 100 + STORM.ticks], 100 + STORM.ticks - STORM.ramp / 4) - 0.25) < 1e-9 && stormLevel([100, 100 + STORM.ticks], 100 + STORM.ticks) === 0);
  check('平时 AI 能看 70 米', g.botWorld().sight === STORM.sightNormal && g.roundMsg().storm === null);
  g.storm = [g.tick - STORM.ticks / 2, g.tick + STORM.ticks / 2];
  const stormy = g.botWorld();
  check('沙尘暴最大时 AI 只看得到二十多米，回合状态里带着起止时间', stormy.sight === STORM.sight && g.roundMsg().storm?.[1] === g.storm[1]);
  {
    const brain = new BotBrain() as any;
    brain.aimYaw = Math.PI;
    const me = createPlayerState({ x: -28, y: 0, z: -30, yaw: Math.PI }, 0, 800);
    const at = (z: number) => ({ id: 9, team: 1, x: -28, y: 0, z, crouch: false, carrier: false });
    const clear = { ...stormy, sight: STORM.sightNormal };
    check('沙尘暴里 40 米外的人 AI 看不见，15 米的看得见；平时都看得见',
      brain.canSee(me, at(10), clear) && brain.canSee(me, at(-15), clear) && !brain.canSee(me, at(10), stormy) && brain.canSee(me, at(-15), stormy));
  }
  g.storm = null;
  {
    // 这张图上有一定几率在回合中途起风：把随机数固定成 0（一定刮、最早刮）看一下
    const rnd = Math.random;
    Math.random = () => 0;
    const g2 = new Game('elim') as any;
    const w2 = [new FakeWs(), new FakeWs()];
    w2.forEach((x) => g2.addConnection(x));
    w2[0].msg({ t: 'join', name: 'X' });
    w2[1].msg({ t: 'join', name: 'Y' });
    steps(g2, MATCH_COUNTDOWN_TICKS + FREEZE_TICKS + 3);
    Math.random = rnd;
    const live = w2[0].of('rs').find((m: any) => m.ev === 'live');
    check('回合开打时定下这一回合的沙尘暴，并告诉所有人', g2.phase === 'live' && Array.isArray(g2.storm) && g2.storm[0] === g2.liveAt + STORM.minDelay &&
      g2.storm[1] - g2.storm[0] === STORM.ticks && live?.storm?.[0] === g2.storm[0], JSON.stringify(g2.storm));
    w2.forEach((x) => x.close());
    g2.step();
  }

  // ---- AI：敌人站在油桶旁边就打油桶；别守在油桶边 ----
  {
    const brain = new BotBrain() as any;
    brain.drumShooter = true;
    const k = 0;
    const p = MAP.drums[k];
    const world = g.botWorld();
    const st = createPlayerState({ x: p[0] - 9, y: 0, z: p[2] + 0.2, yaw: 0 }, 0, 800);
    const me = { id: 1, team: 0, rank: 0, life: 1, hp: 100, state: st, blind: false };
    const near = { id: 9, team: 1, x: p[0], y: p[1], z: p[2] + 1.8, crouch: false, carrier: false };
    const got = brain.drumShot(me, near, world);
    check('AI 看到敌人站在完好的油桶旁边，会去打油桶', !!got && got.x === p[0] && got.z === p[2]);
    check('敌人离油桶远就照常打人', brain.drumShot(me, { ...near, z: p[2] + 6 }, world) === null);
    const close = { ...me, state: createPlayerState({ x: p[0] - 4, y: 0, z: p[2], yaw: 0 }, 0, 800) };
    check('自己也在爆炸范围里就不打油桶', brain.drumShot(close, near, world) === null);
    check('已经炸掉的油桶不用打', world.drums[K].alive === false && brain.drumShot(
      { ...me, state: createPlayerState({ x: dx, y: 0, z: dz + 9, yaw: 0 }, 0, 800) },
      { ...near, x: dx + 1.5, z: dz }, world) === null);
  }

  // ---- 被油桶炸死；下一回合全部复原 ----
  const k0 = MAP.drums[0];
  foe.hp = 20;
  place(foe, k0[0], k0[2] + 1.7, 0);
  place(A, k0[0] - 7.4, k0[2], -Math.PI / 2);
  steps(g, 3);
  const before = ws[0].of('cash').length;
  const aim = -Math.atan2(1.65 - DRUM.h * 0.5, 7.4);
  shoot(drive, A, -Math.PI / 2, aim);
  shoot(drive, A, -Math.PI / 2, aim);
  steps(g, 3);
  const km = ws[2].of('k').pop();
  check('被油桶炸死算引爆者的击杀，击杀信息里写的是「油桶」', !foe.alive && km?.w === DRUM_KILL && km?.k === A.id && weaponName(km.w) === '油桶' && A.kills === 1 &&
    ws[0].of('cash').slice(before).some((m: any) => m.r === '击杀（油桶）' && m.d === DRUM.killReward), JSON.stringify(km));
  const dr = ws[1].of('dr').pop();
  check('死者的伤害报告里也是油桶', dr?.dead === 1 && dr?.w === DRUM_KILL && dr?.k === A.id);
  steps(g, ROUND_END_TICKS + 2);
  check('新回合：油桶全部复原', g.phase === 'freeze' && g.drums.every((d: any) => !d.dead && d.hp === DRUM.hp) && g.roundMsg().dm.length === 0 && g.fires.length === 0);
  ws.forEach((x) => x.close());
  g.step();
  setMap('depot');
}

/** 启动界面选地图和两队人数：只有房间里没有真人时才生效 */
function roomTests() {
  console.log('房间设置（地图 / 两队人数）');
  setMap('depot');
  const g = new Game('bomb', { bots: 5 }) as any;
  const count = () => {
    const n = [0, 0], humans = [0, 0];
    for (const c of g.clients.values()) {
      n[c.team]++;
      if (!c.bot) humans[c.team]++;
    }
    return { n, humans };
  };
  const info0 = g.roomInfo();
  check('房间信息：默认地图、每队 5 人、没人、能选的地图都列出来',
    info0.map === 'depot' && info0.size.join() === '5,5' && info0.humans === 0 &&
    info0.maps.some((m: any) => m.id === 'desert' && m.name === '沙漠小镇'), JSON.stringify(info0));

  const a = new FakeWs();
  g.addConnection(a);
  a.msg({ t: 'join', name: 'A', room: { map: 'desert', size: [2, 6] } });
  const w = a.of('w')[0];
  let k = count();
  check('第一个进来的人选的地图生效', MAP.id === 'desert' && w?.mapId === 'desert', `${MAP.id} / ${w?.mapId}`);
  check('第一个人进蓝队，两队按选的人数补齐 AI（2 对 6）', k.n[0] === 2 && k.n[1] === 6 && k.humans[0] === 1, `${k.n} 真人 ${k.humans}`);
  check('房间信息显示已锁定', g.roomInfo().humans === 1 && g.roomInfo().size.join() === '2,6');

  const b = new FakeWs();
  g.addConnection(b);
  b.msg({ t: 'join', name: 'B', room: { map: 'depot', size: [8, 8] } });
  k = count();
  check('房间里已经有人时，后来者的设置不生效', MAP.id === 'desert' && b.of('w')[0]?.mapId === 'desert' && k.n[0] + k.n[1] === 8, `${MAP.id} ${k.n}`);
  check('后来的真人去真人少的一队（AI 让位），人数不变', k.humans[1] === 1 && k.n[0] === 2 && k.n[1] === 6, `${k.n} 真人 ${k.humans}`);

  // 跑一会儿，确认在新地图上正常开赛
  const log = console.log;
  console.log = () => {};
  for (let i = 0; i < 60 * 20; i++) g.step();
  console.log = log;
  check('换图后比赛照常开始', g.phase !== 'warmup' && g.round >= 1, `${g.phase} 第 ${g.round} 回合`);

  a.close();
  b.close();
  g.step();
  check('真人都走了，房间解锁', g.roomInfo().humans === 0 && g.clients.size === 0);

  const c = new FakeWs();
  g.addConnection(c);
  c.msg({ t: 'join', name: 'C', room: { map: 'depot', size: [99, -3] } });
  k = count();
  check('房间空了以后可以重新选；人数被限制在合理范围', MAP.id === 'depot' && g.phase === 'warmup' && g.round === 0 &&
    k.n[0] === 8 && k.n[1] === 0, `${MAP.id} ${g.phase} ${k.n}`);
  c.close();
  g.step();

  const d = new FakeWs();
  g.addConnection(d);
  d.msg({ t: 'join', name: 'D', room: { map: 'nowhere' } });
  k = count();
  check('不认识的地图、没给人数：沿用房间当前设置', MAP.id === 'depot' && k.n[0] === 8, `${MAP.id} ${k.n}`);
  d.close();
  g.step();

  // 1 对 3：蓝队满了以后，第三个真人去橙队
  const e = [new FakeWs(), new FakeWs(), new FakeWs()];
  e.forEach((s) => g.addConnection(s));
  e[0].msg({ t: 'join', name: 'E1', room: { map: 'depot', size: [1, 3] } });
  e[1].msg({ t: 'join', name: 'E2' });
  e[2].msg({ t: 'join', name: 'E3' });
  k = count();
  check('一队按设定人数满了，后来的真人去另一队', k.humans[0] === 1 && k.humans[1] === 2 && k.n[0] === 1 && k.n[1] === 3, `${k.n} 真人 ${k.humans}`);
  e.forEach((s) => s.close());
  g.step();
  setMap('depot');
}

/** AI 枪法难度：简单档明显比困难档慢 */
function difficultyTests() {
  console.log('AI 难度');
  const ttk = (level: string): number => {
    setBotDifficulty(level);
    let total = 0;
    const n = 60;
    for (let k = 0; k < n; k++) {
      const brain = new BotBrain();
      const st = createPlayerState({ x: -28, y: 0, z: 14, yaw: -Math.PI / 2 }, 0, 800);
      giveWeapon(st, RIFLE);
      st.slot = 0;
      st.cooldown = 0;
      const world: any = {
        tick: 1000, phase: 'live', mode: 'elim', liveFor: 600, bomb: null, bombDrop: null, attackSite: 0,
        smokes: [], fires: [], drums: [], sight: 70, nades: [], players: [], boards: [newBoard(), newBoard()],
      };
      let hp = 100, t = 60 * 10;
      for (let i = 0; i < 60 * 10 && hp > 0; i++) {
        world.players = [
          { id: 1, team: 0, x: st.x, y: st.y, z: st.z, crouch: st.crouch, carrier: false },
          { id: 2, team: 1, x: -28 + 14, y: 0, z: 14, crouch: false, carrier: false },
        ];
        const c = brain.think({ id: 1, team: 0, rank: 0, life: 1, hp: 100, state: st, blind: false }, world);
        const ev: SimEvent[] = [];
        stepPlayer(st, { ...idle, b: c.b, yaw: c.yaw, pitch: c.pitch, w: c.w }, 1, ev);
        for (const e of ev) {
          if (e.type !== 'shot') continue;
          const h = raycastPlayer(e.o, e.d[0], 200, -14, 0, 14, false);
          if (h) hp -= WEAPONS[RIFLE].damage * (h.zone === ZONE_HEAD ? WEAPONS[RIFLE].headMul : h.zone === ZONE_LEGS ? WEAPONS[RIFLE].legMul : 1);
        }
        world.tick++;
        if (hp <= 0) t = i;
      }
      total += t / 60;
    }
    return total / n;
  };
  const hard = ttk('hard'), normal = ttk('normal'), easy = ttk('easy'), rookie = ttk('rookie');
  setBotDifficulty('normal');
  check('难度越低，AI 打死一个 14 米外站着的人越慢', hard < normal && normal < easy && easy < rookie && normal > hard * 1.4,
    `困难 ${hard.toFixed(2)}s 普通 ${normal.toFixed(2)}s 简单 ${easy.toFixed(2)}s 新手 ${rookie.toFixed(2)}s`);
}

// ------------------------------------------------------------ 9. 真实网络 + 预测一致性
async function networkTest(url: string) {
  console.log(`联网测试 ${url}`);
  const ws = new WebSocket(url);
  const msgs: any[] = [];
  ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
  await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
  ws.send(JSON.stringify({ t: 'join', name: '测试机器人' }));
  const waitFor = async (pred: (m: any) => boolean, ms = 3000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const m = msgs.find(pred);
      if (m) return m;
      await new Promise((r) => setTimeout(r, 10));
    }
    return null;
  };
  const w = await waitFor((m) => m.t === 'w');
  check('收到 welcome', !!w, w ? `id=${w.id}，地图 ${w.map}` : '');
  // 本地预测要用和服务器同一张地图
  if (typeof w?.mapId === 'string') setMap(w.mapId);
  const rs = await waitFor((m) => m.t === 'rs');
  check('收到回合状态', !!rs, rs ? `阶段 ${rs.ph}` : '');
  const first = await waitFor((m) => m.t === 's' && m.me && m.me.alive);
  check('收到快照并出生', !!first);
  if (!w || !first) { ws.close(); return; }

  // 按 60Hz 发送 3 秒复杂输入（含购买、切枪、开火、换弹），同时本地预测，最后与服务器比较
  const local: PlayerState = copyPlayerState(first.me);
  const life = first.me.life;
  const canBuy = first.me.canBuy;
  let yaw = first.me.yaw;
  const N = 180;
  for (let i = 1; i <= N; i++) {
    let b = BTN.FWD;
    if (i % 40 < 20) b |= BTN.RIGHT;
    if (i % 50 === 10) b |= BTN.JUMP;
    if (i > 100 && i < 130) b |= BTN.CROUCH;
    if (i > 60 && i < 90) b |= BTN.FIRE;
    if (i === 95) b |= BTN.RELOAD;
    // 买一颗高爆手雷，拿出来，拉环再扔出去
    if (i > 170 && i < 176) b |= BTN.FIRE;
    yaw += 0.013;
    const cmd: InputCmd = {
      seq: i, b, yaw, pitch: Math.sin(i / 20) * 0.3,
      w: i >= 3 && i <= 140 ? 0 : i > 140 ? 4 : 1,
      buy: i === 3 ? buyWeapon(RIFLE) : i === 5 ? shopIdx((it) => it.kind === 'grenade' && it.weapon === HE) : -1,
      rt: 0, l: life,
    };
    stepPlayer(local, cmd, w.id, null);
    ws.send(JSON.stringify({ t: 'i', ...cmd }));
    await new Promise((r) => setTimeout(r, 1000 / 60));
  }
  const last = await waitFor((m) => m.t === 's' && m.a === N, 3000);
  check('服务器处理了全部输入', !!last, last ? '' : `最后 ack=${msgs.filter((m) => m.t === 's').pop()?.a}`);
  if (last) {
    const s = last.me;
    // 被 AI 打中的话服务器会给后坐力加上中弹抖动，那种情况只比较位置和装备
    const hurt = s.hp !== first.me.hp;
    const same = s.x === local.x && s.y === local.y && s.z === local.z &&
      s.slot === local.slot && s.inv.join() === local.inv.join() &&
      s.ammo.join() === local.ammo.join() && s.reserve.join() === local.reserve.join() &&
      (hurt || (s.punchP === local.punchP && s.punchY === local.punchY && s.recoil === local.recoil && s.bloom === local.bloom));
    check('客户端预测与服务器结果完全一致', same,
      `server=(${s.x.toFixed(4)}, ${s.y.toFixed(4)}, ${s.z.toFixed(4)}) inv=${s.inv} ammo=${s.ammo} ` +
      `local=(${local.x.toFixed(4)}, ${local.y.toFixed(4)}, ${local.z.toFixed(4)}) inv=${local.inv} ammo=${local.ammo}`);
    if (canBuy) {
      check('联网购买步枪成功', s.inv[0] === RIFLE);
      const nd = await waitFor((m) => m.t === 'nd' && m.by === w.id, 500);
      check('联网扔出手雷，服务器广播了出手', !!nd && s.inv[4] === -1);
      // 热身倒计时结束、新回合开始时，还在飞的手雷会被清掉，这种情况不算失败
      const det = await waitFor((m) => (m.t === 'det' && m.id === nd?.id) || (m.t === 'rs' && m.ev === 'freeze' && msgs.indexOf(m) > msgs.indexOf(nd)), 3000);
      check('手雷按时引爆（或被新回合清掉）', !!det, det ? (det.t === 'det' ? '引爆了' : '新回合开始了') : '');
    }
  }
  ws.close();
}

physicsTests();
weaponTests();
roundTests();
combatTests();
bombTests();
grenadeTests();
fireTests();
statsTests();
gearTests();
botTests();
difficultyTests();
desertTests();
propsTests();
roomTests();
if (process.argv[2]) await networkTest(process.argv[2]);
console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
