import { BTN } from '../shared/constants';

/** 键盘鼠标输入与指针锁定 */
export class Input {
  readonly keys = new Set<string>();
  private mouse = 0;
  /** 上次采样后按下过的键 / 鼠标键：按下又松开发生在两次采样之间时也至少算按了一个 tick */
  private tappedKeys = new Set<string>();
  private tappedMouse = 0;
  /** 为 false 时（聊天、菜单）不产生游戏按键 */
  enabled = true;
  locked = false;

  onLook: (dx: number, dy: number) => void = () => {};
  onKeyDown: (code: string) => void = () => {};
  onKeyUp: (code: string) => void = () => {};
  onWheel: (dir: number) => void = () => {};
  onMouseDown: (button: number) => void = () => {};
  onLockChange: (locked: boolean) => void = () => {};

  constructor(private target: HTMLElement) {
    document.addEventListener('keydown', (e) => {
      if (document.activeElement instanceof HTMLInputElement) return;
      if (!this.locked) return;
      if (e.code === 'Tab' || e.code === 'Space' || e.code.startsWith('Arrow') || e.code === 'Backquote') e.preventDefault();
      if (e.ctrlKey && e.code !== 'ControlLeft' && e.code !== 'ControlRight') e.preventDefault();
      if (e.repeat) return;
      this.keys.add(e.code);
      this.tappedKeys.add(e.code);
      this.onKeyDown(e.code);
    });
    document.addEventListener('keyup', (e) => {
      this.keys.delete(e.code);
      this.onKeyUp(e.code);
    });
    document.addEventListener('mousedown', (e) => {
      if (!this.locked) return;
      this.mouse |= 1 << e.button;
      this.tappedMouse |= 1 << e.button;
      this.onMouseDown(e.button);
    });
    document.addEventListener('mouseup', (e) => {
      this.mouse &= ~(1 << e.button);
    });
    document.addEventListener('mousemove', (e) => {
      if (!this.locked) return;
      // 某些浏览器在 Windows 上偶尔会给出异常的大位移，丢弃
      if (Math.abs(e.movementX) > 400 || Math.abs(e.movementY) > 400) return;
      this.onLook(e.movementX, e.movementY);
    });
    document.addEventListener('wheel', (e) => {
      if (!this.locked) return;
      this.onWheel(Math.sign(e.deltaY));
    }, { passive: true });
    document.addEventListener('pointerlockchange', () => {
      this.locked = document.pointerLockElement === this.target;
      if (!this.locked) this.clear();
      this.onLockChange(this.locked);
    });
    window.addEventListener('blur', () => this.clear());
    document.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  requestLock() {
    try {
      const p = (this.target.requestPointerLock as any).call(this.target, { unadjustedMovement: true });
      if (p && typeof p.catch === 'function') {
        // 部分环境不支持 unadjustedMovement，退回普通锁定
        p.catch(() => {
          const p2 = (this.target.requestPointerLock as any).call(this.target);
          if (p2 && typeof p2.catch === 'function') p2.catch(() => {});
        });
      }
    } catch {
      /* 忽略 */
    }
  }

  clear() {
    this.keys.clear();
    this.mouse = 0;
    this.tappedKeys.clear();
    this.tappedMouse = 0;
  }

  /** 每个模拟 tick 调用一次 */
  buttons(): number {
    const t = this.tappedKeys;
    const mouse = this.mouse | this.tappedMouse;
    this.tappedMouse = 0;
    if (!this.enabled || !this.locked) {
      t.clear();
      return 0;
    }
    const k = (code: string) => this.keys.has(code) || t.has(code);
    let b = 0;
    if (k('KeyW')) b |= BTN.FWD;
    if (k('KeyS')) b |= BTN.BACK;
    if (k('KeyA')) b |= BTN.LEFT;
    if (k('KeyD')) b |= BTN.RIGHT;
    if (k('Space')) b |= BTN.JUMP;
    if (k('KeyC') || k('ControlLeft') || k('ControlRight')) b |= BTN.CROUCH;
    if (k('ShiftLeft') || k('ShiftRight')) b |= BTN.WALK;
    if (k('KeyR')) b |= BTN.RELOAD;
    if (k('KeyG')) b |= BTN.DROP;
    if (k('KeyE')) b |= BTN.USE;
    if (mouse & 1) b |= BTN.FIRE;
    if (mouse & 4) b |= BTN.ALT;
    t.clear();
    return b;
  }
}
