import './style.css';
import { MAP, setMap } from '../shared/map';
import { Game } from './game';
import { loadSettings, saveSettings } from './settings';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const settings = loadSettings();
const menu = $('menu');
const joinBox = $('menu-join');
const pauseBox = $('menu-pause');
const status = $('menu-status');
const nameInput = $<HTMLInputElement>('name');
const btnJoin = $<HTMLButtonElement>('btn-join');

// ---- 房间（服务器当前的地图、两队人数、有没有人在玩） ----
interface Room {
  map: string;
  maps: { id: string; name: string }[];
  size: [number, number];
  /** AI 的水平和可选的档位（旧版服务器没有这两项） */
  ai?: string;
  ais?: { id: string; name: string; desc: string }[];
  humans: number;
}

/** 启动界面上一队最少 / 最多几人（服务器那边也会再限制一次） */
const MIN_SIZE = 1;
const MAX_SIZE = 8;
const MAP_BLURB: Record<string, string> = {
  depot: '北仓库 · 中庭 · 南货场',
  desert: '上下两层 · 石桥 · 斜坡',
};
/** 换图重新载入页面后自动进入游戏 */
const AUTOJOIN_KEY = 'blockfront.autojoin';

async function fetchRoom(): Promise<Room | null> {
  try {
    const r = await (await fetch('/api/room', { cache: 'no-store' })).json();
    return r && typeof r.map === 'string' && Array.isArray(r.maps) && Array.isArray(r.size) ? r : null;
  } catch {
    return null;
  }
}

let room = await fetchRoom();
/** 房间里已经有真人：地图和人数沿用他们的，不能改 */
const locked = () => !!room && room.humans > 0;
const mapName = (id: string) => room?.maps.find((m) => m.id === id)?.name ?? id;

// 先定地图再搭场景：房间里有人就用房间的；没人就用自己上次选的
const wanted = !locked() && room?.maps.some((m) => m.id === settings.map) ? settings.map : room?.map;
if (wanted) setMap(wanted);

const autojoin = (() => {
  try {
    const v = sessionStorage.getItem(AUTOJOIN_KEY);
    sessionStorage.removeItem(AUTOJOIN_KEY);
    return v === '1';
  } catch {
    return false;
  }
})();

let game: Game;
try {
  game = new Game($('app'), settings);
} catch (e) {
  status.textContent = '无法初始化 3D 渲染（WebGL），请换用新版 Chrome / Edge / Firefox。';
  throw e;
}

// 开发模式下暴露给控制台和自动化测试
if (import.meta.env.DEV) (window as any).__game = game;

function showMenu(v: boolean) {
  menu.classList.toggle('hidden', !v);
}

/** 正在重新载入页面（换图 / 离开房间）：不再弹「确定离开」的提示 */
let leaving = false;

function reloadPage(msg: string, rejoin = false) {
  leaving = true;
  saveSettings(settings);
  if (rejoin) {
    try {
      sessionStorage.setItem(AUTOJOIN_KEY, '1');
    } catch {
      /* 存不了就让玩家自己再点一次 */
    }
  }
  status.textContent = msg;
  btnJoin.disabled = true;
  location.reload();
}

// ---- 设置滑块 ----
function bindSlider(id: 'sens' | 'fov' | 'vol', fmt: (v: number) => string) {
  const input = $<HTMLInputElement>(id);
  const label = $(`${id}-val`);
  input.value = String(settings[id]);
  label.textContent = fmt(settings[id]);
  input.addEventListener('input', () => {
    settings[id] = Number(input.value);
    label.textContent = fmt(settings[id]);
    game.applySettings(settings);
    saveSettings(settings);
  });
}
bindSlider('sens', (v) => v.toFixed(1));
bindSlider('fov', (v) => String(v));
bindSlider('vol', (v) => `${Math.round(v * 100)}%`);

// ---- 地图和两队人数 ----
const mapsBox = $('room-maps');
const roomNote = $('room-note');
const roomYou = $('room-you');
const mapButtons = new Map<string, HTMLButtonElement>();
for (const m of room?.maps ?? [{ id: MAP.id, name: MAP.name }]) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'room-map';
  const title = document.createElement('b');
  title.textContent = m.name;
  const blurb = document.createElement('small');
  blurb.textContent = MAP_BLURB[m.id] ?? '';
  b.append(title, blurb);
  b.addEventListener('click', () => pickMap(m.id));
  mapsBox.appendChild(b);
  mapButtons.set(m.id, b);
}

const sizeEls = [$('size0'), $('size1')];
const decBtns = [$<HTMLButtonElement>('size0-dec'), $<HTMLButtonElement>('size1-dec')];
const incBtns = [$<HTMLButtonElement>('size0-inc'), $<HTMLButtonElement>('size1-inc')];

/** 界面上显示的两队人数：房间锁定时是房间的，否则是自己选的（没选过就用服务器的默认值） */
function shownSize(): [number, number] {
  if (locked()) return room!.size;
  return settings.size ?? room?.size ?? [5, 5];
}

function changeSize(team: number, d: number) {
  if (locked()) return;
  const next: [number, number] = [...shownSize()];
  next[team] = Math.max(MIN_SIZE, Math.min(MAX_SIZE, next[team] + d));
  settings.size = next;
  saveSettings(settings);
  renderRoom();
}
for (const t of [0, 1]) {
  decBtns[t].addEventListener('click', () => changeSize(t, -1));
  incBtns[t].addEventListener('click', () => changeSize(t, 1));
}

// ---- AI 水平 ----
const aisBox = $('room-ais');
const aiDesc = $('room-ai-desc');
const aiButtons = new Map<string, HTMLButtonElement>();
for (const a of room?.ais ?? []) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'room-ai';
  b.textContent = a.name;
  b.addEventListener('click', () => {
    if (locked()) return;
    settings.ai = a.id;
    saveSettings(settings);
    renderRoom();
  });
  aisBox.appendChild(b);
  aiButtons.set(a.id, b);
}
// 连不上服务器、拿不到档位列表时，这一栏整个不显示
if (!aiButtons.size) {
  aisBox.classList.add('hidden');
  aiDesc.parentElement?.classList.add('hidden');
}

/** 界面上显示的 AI 水平：房间锁定时是房间的，否则是自己选的（没选过就用服务器的默认值） */
function shownAi(): string {
  if (!locked() && aiButtons.has(settings.ai)) return settings.ai;
  return room?.ai ?? '';
}

function pickMap(id: string) {
  if (locked() || leaving) return;
  settings.map = id;
  saveSettings(settings);
  if (id === MAP.id) return;
  // 场景要按新地图重新搭，最稳妥的办法是重新载入页面
  reloadPage(`正在载入「${mapName(id)}」…`);
}

function renderRoom() {
  const lk = locked();
  const current = lk ? room!.map : MAP.id;
  for (const [id, b] of mapButtons) {
    b.classList.toggle('on', id === current);
    b.disabled = lk || leaving;
  }
  const size = shownSize();
  for (const t of [0, 1]) {
    sizeEls[t].textContent = String(size[t]);
    decBtns[t].disabled = lk || size[t] <= MIN_SIZE;
    incBtns[t].disabled = lk || size[t] >= MAX_SIZE;
  }
  const ai = shownAi();
  for (const [id, b] of aiButtons) {
    b.classList.toggle('on', id === ai);
    b.setAttribute('aria-pressed', String(id === ai));
    b.disabled = lk;
  }
  aiDesc.textContent = room?.ais?.find((a) => a.id === ai)?.desc ?? '';
  // 空房间里第一个进去的人在蓝队
  roomYou.hidden = lk;
  roomNote.textContent = lk
    ? `房间里已有 ${room!.humans} 名玩家，沿用当前设置${room!.map !== MAP.id ? '（进入时会先载入这张地图）' : ''}`
    : '';
}
renderRoom();

// 停在启动界面时定时刷新：别人先进了房间，这边就显示成他们的设置
setInterval(async () => {
  if (game.joined || leaving || document.hidden) return;
  const r = await fetchRoom();
  if (r && !game.joined) {
    room = r;
    renderRoom();
  }
}, 2000);

// ---- 加入 ----
nameInput.value = settings.name;
nameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) btnJoin.click();
});

async function join(rejoined: boolean) {
  settings.name = nameInput.value.trim();
  saveSettings(settings);
  btnJoin.disabled = true;
  status.textContent = '正在连接…';
  room = (await fetchRoom()) ?? room;
  renderRoom();
  // 房间里的人在玩另一张图：先载入那张图再进
  if (locked() && room!.map !== MAP.id) {
    reloadPage(`房间正在「${mapName(room!.map)}」进行，正在载入地图…`, !rejoined);
    return;
  }
  try {
    await game.join(settings.name, locked() ? undefined : { map: MAP.id, size: settings.size ?? undefined, ai: shownAi() || undefined });
  } catch (e) {
    status.textContent = (e as Error).message || '连接失败';
    btnJoin.disabled = false;
    if (document.pointerLockElement) document.exitPointerLock();
    return;
  }
  // 和别人几乎同时进房间、对方先定了另一张图
  if (game.serverMapId !== MAP.id) {
    reloadPage(`房间正在「${mapName(game.serverMapId)}」进行，正在载入地图…`, !rejoined);
    return;
  }
  status.textContent = '';
  joinBox.classList.add('hidden');
  pauseBox.classList.remove('hidden');
  showMenu(!game.input.locked);
}

btnJoin.addEventListener('click', () => {
  game.input.requestLock(); // 必须在点击事件里请求鼠标锁定
  join(false);
});

// 换图重新载入后自动进入（鼠标要等玩家点「继续游戏」才能锁定）
if (autojoin) join(true);

$('btn-resume').addEventListener('click', () => {
  game.sound.init(); // 自动进入时没有点击过页面，声音要在这里恢复
  game.input.requestLock();
});
$('btn-team').addEventListener('click', () => {
  game.switchTeam();
  game.input.requestLock();
});
$('btn-leave').addEventListener('click', () => reloadPage('正在离开房间…'));

game.onPauseChange = (paused) => showMenu(paused);
game.onDisconnect = (reason) => {
  if (leaving) return;
  showMenu(true);
  pauseBox.classList.add('hidden');
  status.textContent = `${reason}，刷新页面可重新加入。`;
  if (document.pointerLockElement) document.exitPointerLock();
};

// 防止误按 Ctrl+W 等关掉页面
window.addEventListener('beforeunload', (e) => {
  if (game.joined && !leaving) {
    e.preventDefault();
    e.returnValue = '';
  }
});
