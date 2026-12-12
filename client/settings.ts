export interface Settings {
  name: string;
  sens: number;
  fov: number;
  vol: number;
  /** 启动界面上选的地图（空字符串表示还没选过，用服务器当前的） */
  map: string;
  /** 启动界面上选的两队人数（null 表示还没选过，用服务器当前的） */
  size: [number, number] | null;
  /** 启动界面上选的 AI 水平（空字符串表示还没选过，用服务器当前的） */
  ai: string;
}

const KEY = 'blockfront.settings';
const DEFAULTS: Settings = { name: '', sens: 2.5, fov: 74, vol: 0.7, map: '', size: null, ai: '' };

export function loadSettings(): Settings {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(s: Settings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* 隐私模式下可能不可写，忽略 */
  }
}
