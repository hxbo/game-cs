// 全部音效都是合成的，不依赖外部素材。
// 枪声、爆炸、枪械的机械声在 synth.ts 里预先渲染成采样（这样才做得出真实枪声的细节），
// 这里负责播放：按距离调整亮度和回声比例、做 3D 定位。其余简单的提示音用 WebAudio 节点实时合成。
import type { Vec3 } from '../shared/map';
import type { WeaponModel } from '../shared/weapons';
import { renderBlast, renderGun, renderMech, type BlastKind, type GunModel, type Layers, type MechKind } from './synth';

type Dest = AudioNode;

/** 装进 AudioBuffer 之后的一个音效变体 */
interface Sample {
  dry: AudioBuffer;
  tail?: AudioBuffer;
  mech?: AudioBuffer;
  gain: number;
}

const GUN_MODELS: GunModel[] = ['pistol', 'rifle', 'carbine', 'smg', 'deagle', 'shotgun', 'sniper'];
const BLAST_KINDS: BlastKind[] = ['he', 'flash', 'c4'];
const MECH_KINDS: MechKind[] = ['draw', 'dry', 'magout', 'magin', 'charge', 'shell', 'bolt', 'pump', 'bounce', 'pin'];
/** 每种音效渲染几个变体（每次随机挑一个，连着听才不重复） */
const VARIANTS: Record<string, number> = { gun: 3, blast: 2, mech: 1, 'mech:bounce': 3, 'blast:c4': 1 };

interface PlayOpts {
  t: number;
  gain: number;
  /** 尾音相对直达声的音量 */
  tail: number;
  /** 3D 定位的参考距离：越大，远处听起来越响 */
  ref: number;
  /** 多远开始明显变闷（米） */
  reach: number;
  rate: number;
  /** 枪机声的音量 */
  mech?: number;
}

/** 弹着点的材质（和 effects.ts 的 Surface 一致） */
export type ImpactSurface = 'concrete' | 'wood' | 'metal' | 'ground';

export class Sound {
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private noise!: AudioBuffer;
  /** 预渲染好的采样；key 形如 gun:rifle、blast:he、mech:magin */
  private bank = new Map<string, Sample[]>();
  private lastPick = new Map<string, number>();
  /** 自己上一枪的尾音：连射时把它压低，回声主要留给最后一枪 */
  private ownTail: GainNode | null = null;
  private volume = 0.7;
  private lx = 0;
  private ly = 0;
  private lz = 0;

  /** 必须在用户点击等手势里调用 */
  init() {
    if (this.ctx) {
      void this.ctx.resume();
      return;
    }
    const Ctx: typeof AudioContext = window.AudioContext || (window as any).webkitAudioContext;
    const ctx = new Ctx();
    this.ctx = ctx;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.ratio.value = 6;
    comp.knee.value = 6;
    comp.attack.value = 0.002;
    comp.release.value = 0.12;
    comp.connect(ctx.destination);
    this.master = ctx.createGain();
    this.master.gain.value = this.volume;
    this.master.connect(comp);
    const len = ctx.sampleRate;
    this.noise = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = this.noise.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;

    this.prerender();
  }

  /** 渲染一个音效的第 v 个变体，装进 AudioBuffer */
  private build(key: string, v: number): Sample {
    const ctx = this.ctx!;
    const sr = ctx.sampleRate;
    const [type, name] = key.split(':');
    const buf = (chs: Float32Array<ArrayBuffer>[], rate: number) => {
      const b = ctx.createBuffer(chs.length, chs[0].length, rate);
      chs.forEach((c, i) => b.copyToChannel(c, i));
      return b;
    };
    const L: Layers =
      type === 'gun' ? renderGun(name as GunModel, v, sr)
      : type === 'blast' ? renderBlast(name as BlastKind, v, sr)
      : renderMech(name as MechKind, v, sr);
    return {
      dry: buf([L.dry], sr),
      tail: L.tail && buf(L.tail, L.tailRate ?? sr),
      mech: L.mech && buf([L.mech], sr),
      gain: L.gain,
    };
  }

  /** 确保 key 这个音效至少渲染了 count 个变体 */
  private samples(key: string, count = 1): Sample[] {
    let s = this.bank.get(key);
    if (!s) this.bank.set(key, (s = []));
    while (s.length < count) s.push(this.build(key, s.length));
    return s;
  }

  /** 随机挑一个变体，不和上一次重复 */
  private pick(key: string): Sample {
    const s = this.samples(key);
    let i = Math.floor(Math.random() * s.length);
    if (s.length > 1 && i === this.lastPick.get(key)) i = (i + 1) % s.length;
    this.lastPick.set(key, i);
    return s[i];
  }

  /**
   * 进游戏后分批把所有采样渲染好：一次只算一个变体（几毫秒到几十毫秒），中间让出时间给画面。
   * 先给每个音效算出第一个变体，再补其余的；还没轮到的音效在第一次用到时现算。
   */
  private prerender() {
    const keys = [
      ...MECH_KINDS.map((k) => 'mech:' + k),
      ...GUN_MODELS.map((k) => 'gun:' + k),
      ...BLAST_KINDS.map((k) => 'blast:' + k),
    ];
    const jobs: [string, number][] = [];
    for (let v = 1; v <= 3; v++) {
      for (const k of keys) if (v <= (VARIANTS[k] ?? VARIANTS[k.split(':')[0]])) jobs.push([k, v]);
    }
    const step = () => {
      const job = jobs.shift();
      if (!job) return;
      this.samples(job[0], job[1]);
      setTimeout(step, 40);
    };
    setTimeout(step, 40);
  }

  setVolume(v: number) {
    this.volume = v;
    if (this.ctx) this.master.gain.value = v;
  }

  setListener(x: number, y: number, z: number, fx: number, fy: number, fz: number) {
    this.lx = x; this.ly = y; this.lz = z;
    const ctx = this.ctx;
    if (!ctx) return;
    const l = ctx.listener as any;
    if (l.positionX) {
      const t = ctx.currentTime;
      l.positionX.setValueAtTime(x, t);
      l.positionY.setValueAtTime(y, t);
      l.positionZ.setValueAtTime(z, t);
      l.forwardX.setValueAtTime(fx, t);
      l.forwardY.setValueAtTime(fy, t);
      l.forwardZ.setValueAtTime(fz, t);
      l.upX.setValueAtTime(0, t);
      l.upY.setValueAtTime(1, t);
      l.upZ.setValueAtTime(0, t);
    } else {
      l.setPosition(x, y, z);
      l.setOrientation(fx, fy, fz, 0, 1, 0);
    }
  }

  private dist(pos: Vec3 | null): number {
    if (!pos) return 0;
    return Math.hypot(pos[0] - this.lx, pos[1] - this.ly, pos[2] - this.lz);
  }

  /** 输出节点：带位置的声音走 3D 声像；refDistance 越大，远处听起来越响 */
  private out(pos: Vec3 | null, refDistance = 3, ttl = 5): Dest {
    const ctx = this.ctx!;
    if (!pos) return this.master;
    const p = ctx.createPanner();
    p.panningModel = 'HRTF';
    p.distanceModel = 'inverse';
    p.refDistance = refDistance;
    p.maxDistance = 120;
    p.rolloffFactor = 1.1;
    if ((p as any).positionX) {
      p.positionX.value = pos[0];
      p.positionY.value = pos[1];
      p.positionZ.value = pos[2];
    } else {
      (p as any).setPosition(pos[0], pos[1], pos[2]);
    }
    p.connect(this.master);
    setTimeout(() => p.disconnect(), ttl * 1000);
    return p;
  }

  private noiseBurst(dest: Dest, t: number, dur: number, vol: number, type: BiquadFilterType, f0: number, f1 = f0, q = 0.8) {
    const ctx = this.ctx!;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.loop = true; // 噪声缓冲只有 1 秒，长的声音（爆炸）需要循环
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    f.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) f.frequency.exponentialRampToValueAtTime(f1, t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    src.connect(f).connect(g).connect(dest);
    src.start(t, Math.random() * 0.6);
    src.stop(t + dur + 0.05);
  }

  private tone(dest: Dest, t: number, dur: number, vol: number, type: OscillatorType, f0: number, f1 = f0) {
    const ctx = this.ctx!;
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(f1, t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    o.connect(g).connect(dest);
    o.start(t);
    o.stop(t + dur + 0.05);
  }

  /** 播放一段采样；返回它的音量节点 */
  private play(buf: AudioBuffer, dest: Dest, t: number, gain: number, rate = 1, cleanup: AudioNode[] = []): GainNode {
    const ctx = this.ctx!;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;
    const g = ctx.createGain();
    g.gain.value = gain;
    src.connect(g).connect(dest);
    src.onended = () => {
      g.disconnect();
      for (const n of cleanup) n.disconnect();
    };
    src.start(t);
    return g;
  }

  /** 播放一个机械声（枪栓、弹匣、手雷落地……） */
  private mech(kind: MechKind, dest: Dest, t: number, gain: number, rate = 1) {
    this.play(this.pick('mech:' + kind).dry, dest, t, gain, rate * (0.97 + Math.random() * 0.06));
  }

  /**
   * 播放一个分层的音效（枪声 / 爆炸）。
   * 没有位置：就在耳边，直达声 + 立体声的尾音原样播放。
   * 有位置：直达声走 3D 定位，越远越闷、越小；尾音一半跟着声源的方向，一半铺满左右
   * （回声是从四面八方回来的），而且越远尾音的比例越大——远处的枪声主要听到的就是回声。
   * @returns 尾音的音量节点
   */
  private layered(key: string, pos: Vec3 | null, o: PlayOpts): GainNode | null {
    const ctx = this.ctx!;
    const v = this.pick(key);
    const g = o.gain * v.gain;
    if (!pos) {
      this.play(v.dry, this.master, o.t, g, o.rate);
      if (v.mech && o.mech) this.play(v.mech, this.master, o.t, o.mech, o.rate);
      return v.tail ? this.play(v.tail, this.master, o.t, g * o.tail, o.rate) : null;
    }
    const d = this.dist(pos);
    const far = 1 / (1 + d / o.reach);
    const len = (v.tail ?? v.dry).duration / o.rate;
    const p = this.out(pos, o.ref, len + 1);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 0.5;
    lp.frequency.value = 700 + 19000 * far * far;
    lp.connect(p);
    this.play(v.dry, lp, o.t, g * (0.5 + 0.5 * far), o.rate, v.tail ? [] : [lp]);
    if (v.mech && o.mech && d < 14) this.play(v.mech, lp, o.t, o.mech * 0.6, o.rate);
    if (!v.tail) return null;
    const lpT = ctx.createBiquadFilter();
    lpT.type = 'lowpass';
    lpT.Q.value = 0.5;
    lpT.frequency.value = 500 + 8000 * far;
    const dir = ctx.createGain();
    dir.gain.value = 0.55;
    lpT.connect(dir).connect(p);
    // 铺开的那一半不经过 3D 定位，距离衰减自己算（和 out() 里 PannerNode 的公式一致）
    const wide = ctx.createGain();
    wide.gain.value = (0.6 * o.ref) / (o.ref + 1.1 * Math.max(0, d - o.ref));
    lpT.connect(wide).connect(this.master);
    return this.play(v.tail, lpT, o.t, g * o.tail * (1.7 - 0.7 * far), o.rate, [lp, lpT, dir, wide]);
  }

  /**
   * 枪声。
   * @param own 自己开的枪：枪机的金属声更清楚
   * @param lowAmmo 弹匣快打空了：叮的一声提醒
   */
  shot(model: WeaponModel, pos: Vec3 | null, own = false, lowAmmo = false) {
    const ctx = this.ctx;
    if (!ctx) return;
    const t = ctx.currentTime;
    if (model === 'knife') {
      this.noiseBurst(this.out(pos, 4), t, 0.18, 0.45, 'bandpass', 700, 3200, 1.4);
      return;
    }
    if (model === 'bomb' || model === 'he' || model === 'flash' || model === 'smoke' || model === 'incendiary') return;
    // 每一枪音高、音量都略有不同
    const tail = this.layered('gun:' + model, pos, {
      t, gain: 0.94 + Math.random() * 0.12, tail: 0.9, ref: 5, reach: 22,
      rate: 0.975 + Math.random() * 0.05, mech: own ? 0.24 : 0.16,
    });
    if (own) {
      // 连射时上一枪的尾音让位：留下开头的几次回声，后面的混响压低，不然会糊成一片
      if (this.ownTail) this.ownTail.gain.setTargetAtTime(this.ownTail.gain.value * 0.3, t + 0.02, 0.04);
      this.ownTail = tail;
      if (lowAmmo) this.tone(this.master, t + 0.035, 0.07, 0.07, 'triangle', 3150, 2950);
    }
    // 拉栓 / 上膛的声音跟着手里那把枪的动画走
    if (model === 'sniper') this.mech('bolt', this.out(pos), t + 0.12, own ? 0.5 : 0.7);
    if (model === 'shotgun') this.mech('pump', this.out(pos), t + 0.175, own ? 0.55 : 0.75);
  }

  /** 子弹从耳边飞过：「咻」一声，离得越近越响、越尖 */
  whiz(pos: Vec3, k: number) {
    const ctx = this.ctx;
    if (!ctx) return;
    const t = ctx.currentTime;
    const d = this.out(pos, 2);
    this.noiseBurst(d, t, 0.13, 0.3 + 0.5 * k, 'bandpass', 3800 + 2200 * k, 1300, 3);
    this.noiseBurst(d, t, 0.018, 0.35 * k, 'highpass', 5200);
  }

  shell() {
    if (!this.ctx) return;
    this.mech('shell', this.master, this.ctx.currentTime, 0.5);
  }

  zoom() {
    if (!this.ctx) return;
    this.click(this.ctx.currentTime, 0.15, 3200);
  }

  buy() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.click(t, 0.25, 1500);
    this.tone(this.master, t + 0.05, 0.08, 0.12, 'triangle', 1320);
    this.tone(this.master, t + 0.12, 0.12, 0.12, 'triangle', 1760);
  }

  pickup() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.click(t, 0.25, 1200);
    this.click(t + 0.1, 0.3, 1900);
  }

  denied() {
    if (!this.ctx) return;
    this.tone(this.master, this.ctx.currentTime, 0.15, 0.15, 'square', 220, 180);
  }

  roundStart() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.tone(this.master, t, 0.12, 0.18, 'triangle', 660);
    this.tone(this.master, t + 0.14, 0.25, 0.2, 'triangle', 880);
  }

  roundEnd(win: boolean) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const notes = win ? [523, 659, 784, 1047] : [523, 466, 392, 311];
    notes.forEach((f, i) => this.tone(this.master, t + i * 0.13, 0.3, 0.18, 'triangle', f));
  }

  knifeHit(pos: Vec3 | null) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const d = this.out(pos);
    this.noiseBurst(d, t, 0.08, 0.5, 'lowpass', 1200, 300);
    this.tone(d, t, 0.08, 0.4, 'sine', 140, 60);
  }

  step(pos: Vec3 | null, vol = 0.22) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const d = this.out(pos);
    this.noiseBurst(d, t, 0.07, vol, 'lowpass', 600 + Math.random() * 500, 200, 1);
    this.tone(d, t, 0.05, vol * 0.5, 'sine', 90, 50);
  }

  land(pos: Vec3 | null, vol = 0.45) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const d = this.out(pos);
    this.noiseBurst(d, t, 0.13, vol, 'lowpass', 450, 120, 1);
    this.tone(d, t, 0.1, vol * 0.7, 'sine', 95, 40);
  }

  /** 子弹打在墙上的声音，按材质区分：水泥「啪」、木头「噗」、金属「叮」 */
  impact(pos: Vec3, surface: ImpactSurface = 'concrete', vol = 1) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const d = this.out(pos, 2);
    const r = 1 + (Math.random() - 0.5) * 0.15;
    if (surface === 'metal') {
      this.noiseBurst(d, t, 0.03, 0.3 * vol, 'highpass', 3500);
      this.tone(d, t, 0.16, 0.09 * vol, 'triangle', 1900 * r, 1650 * r);
      this.tone(d, t, 0.1, 0.05 * vol, 'sine', 3100 * r, 2900 * r);
    } else if (surface === 'wood') {
      this.noiseBurst(d, t, 0.07, 0.35 * vol, 'lowpass', 1100 * r, 300);
      this.tone(d, t, 0.06, 0.16 * vol, 'sine', 210 * r, 110);
    } else {
      this.noiseBurst(d, t, 0.05, 0.28 * vol, 'bandpass', 2600 * r, 1200, 2);
      this.noiseBurst(d, t, 0.04, 0.18 * vol, 'lowpass', 700, 250);
    }
  }

  hit(head: boolean) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    if (head) {
      this.tone(this.master, t, 0.35, 0.25, 'sine', 1750);
      this.tone(this.master, t, 0.25, 0.15, 'sine', 2620);
    } else {
      this.noiseBurst(this.master, t, 0.03, 0.4, 'highpass', 2800);
      this.tone(this.master, t, 0.05, 0.2, 'triangle', 950, 700);
    }
  }

  kill() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.tone(this.master, t, 0.12, 0.2, 'triangle', 660);
    this.tone(this.master, t + 0.09, 0.2, 0.2, 'triangle', 990);
  }

  hurt() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.tone(this.master, t, 0.22, 0.6, 'sine', 130, 45);
    this.noiseBurst(this.master, t, 0.15, 0.3, 'lowpass', 400, 100);
  }

  private click(t: number, vol = 0.35, f = 1800) {
    this.noiseBurst(this.master, t, 0.035, vol, 'highpass', f);
    this.tone(this.master, t, 0.025, vol * 0.3, 'square', f, f * 0.5);
  }

  /** 换弹匣：卸弹匣、装弹匣、拉枪栓。时间点和 viewmodel.ts 里换弹的动画对齐 */
  reload(seconds: number) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.mech('magout', this.master, t + seconds * 0.12, 0.45);
    this.mech('magin', this.master, t + seconds * 0.75 - 0.075, 0.55);
    this.mech('charge', this.master, t + seconds * 0.95 - 0.16, 0.55);
  }

  dry() {
    if (!this.ctx) return;
    this.mech('dry', this.master, this.ctx.currentTime, 0.45);
  }

  draw() {
    if (!this.ctx) return;
    this.mech('draw', this.master, this.ctx.currentTime, 0.4);
  }

  // ---------------------------------------------------------------- 炸弹

  /** 安放时按键盘的声音 */
  keypad(pos: Vec3 | null) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const f = [1180, 1320, 1480, 1660][Math.floor(Math.random() * 4)];
    this.tone(this.out(pos), t, 0.07, 0.16, 'square', f);
  }

  /** 炸弹计时的嘀声（3D 定位，远处也听得到） */
  bombBeep(pos: Vec3) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const d = this.out(pos, 7);
    this.tone(d, t, 0.11, 0.32, 'sine', 2100);
    this.tone(d, t, 0.08, 0.1, 'square', 2100);
  }

  /** 全场提示：炸弹已安放 */
  planted() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    for (let i = 0; i < 3; i++) {
      this.tone(this.master, t + i * 0.32, 0.16, 0.2, 'square', 880);
      this.tone(this.master, t + i * 0.32 + 0.16, 0.16, 0.2, 'square', 660);
    }
  }

  defuseStart(pos: Vec3 | null) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const d = this.out(pos);
    this.noiseBurst(d, t, 0.05, 0.35, 'highpass', 2200);
    this.noiseBurst(d, t + 0.1, 0.35, 0.18, 'bandpass', 1800, 3600, 3);
  }

  defused() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.click(t, 0.4, 2400);
    [784, 988, 1319].forEach((f, i) => this.tone(this.master, t + 0.12 + i * 0.1, 0.35, 0.18, 'triangle', f));
  }

  explosion(pos: Vec3) {
    if (!this.ctx) return;
    this.layered('blast:c4', pos, { t: this.ctx.currentTime, gain: 1, tail: 1, ref: 18, reach: 45, rate: 1 });
  }

  // ---------------------------------------------------------------- 投掷物

  /** 拉环：保险销拔出，握片弹开 */
  pin() {
    if (!this.ctx) return;
    this.mech('pin', this.master, this.ctx.currentTime, 0.4);
  }

  /** 出手：挥臂的风声 */
  throwNade(pos: Vec3 | null) {
    if (!this.ctx) return;
    this.noiseBurst(this.out(pos), this.ctx.currentTime, 0.22, 0.3, 'bandpass', 500, 1800, 1.2);
  }

  /** 落地 / 撞墙的弹跳声；speed 为撞击速度 */
  nadeBounce(pos: Vec3, speed: number) {
    if (!this.ctx) return;
    // 撞得越重越响，音高也略高一点
    const v = Math.min(0.75, 0.16 + speed * 0.05);
    this.mech('bounce', this.out(pos, 4), this.ctx.currentTime, v, 0.92 + Math.min(0.16, speed * 0.012));
  }

  /** 高爆手雷：一声脆响紧跟着低沉的轰声，然后是碎片落地和回声 */
  heExplosion(pos: Vec3) {
    const ctx = this.ctx;
    if (!ctx) return;
    const t = ctx.currentTime;
    this.layered('blast:he', pos, { t, gain: 1, tail: 1, ref: 12, reach: 32, rate: 0.96 + Math.random() * 0.08 });
    // 在身边炸开：耳朵里短暂地「嗡」一下
    const d = this.dist(pos);
    if (d < 6) {
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.value = 4100;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.045 * (1 - d / 6) + 0.004, t + 0.12);
      g.gain.exponentialRampToValueAtTime(0.0004, t + 1.6);
      o.connect(g).connect(this.master);
      o.onended = () => g.disconnect();
      o.start(t);
      o.stop(t + 1.7);
    }
  }

  /** 闪光弹的爆响：又亮又尖的一声 */
  flashBang(pos: Vec3) {
    if (!this.ctx) return;
    this.layered('blast:flash', pos, {
      t: this.ctx.currentTime, gain: 1, tail: 0.9, ref: 10, reach: 30, rate: 0.97 + Math.random() * 0.06,
    });
  }

  /** 被闪光弹闪到：一段逐渐消退的耳鸣，期间其他声音变小 */
  tinnitus(blind: number) {
    const ctx = this.ctx;
    if (!ctx) return;
    const t = ctx.currentTime;
    if (blind > 0.5) {
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.value = 3600;
      const g = ctx.createGain();
      const vol = Math.min(0.16, 0.05 + blind * 0.03);
      g.gain.setValueAtTime(vol, t + 0.05);
      g.gain.exponentialRampToValueAtTime(0.0006, t + blind + 0.8);
      o.connect(g).connect(ctx.destination);
      o.start(t + 0.05);
      o.stop(t + blind + 0.9);
      // 耳鸣期间其他声音变小，再慢慢恢复
      const m = this.master.gain;
      m.cancelScheduledValues(t);
      m.setValueAtTime(this.volume * 0.15, t + 0.05);
      m.linearRampToValueAtTime(this.volume, t + blind + 0.6);
    }
  }

  /** 铜钟被打中：一声悠长的钟响，隔着大半张地图都听得到 */
  bell(pos: Vec3) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const d = this.out(pos, 34, 6);
    const f = 523 * (0.985 + Math.random() * 0.03);
    // 钟的泛音不是整数倍：基音、嗡音和几个越高越短的泛音
    for (const [mul, vol, dur] of [[0.5, 0.2, 3.6], [1, 0.42, 3.2], [1.19, 0.16, 2.4], [1.56, 0.14, 2], [2.0, 0.2, 1.7], [2.74, 0.1, 1.1], [4.07, 0.07, 0.6]]) {
      this.tone(d, t, dur, vol, 'sine', f * mul);
    }
    this.noiseBurst(d, t, 0.05, 0.5, 'bandpass', 2600, 1800, 1.5);
  }

  /** 陶罐碎了 */
  potBreak(pos: Vec3) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const d = this.out(pos, 5);
    this.noiseBurst(d, t, 0.07, 0.6, 'highpass', 2400);
    this.noiseBurst(d, t + 0.01, 0.22, 0.35, 'bandpass', 1300, 700, 1.2);
    for (let i = 0; i < 4; i++) this.tone(d, t + 0.03 + Math.random() * 0.2, 0.05, 0.08, 'triangle', 1500 + Math.random() * 2500);
  }

  /** 沙尘暴的风声：一阵两三秒的风，刮着的时候隔一会儿放一阵；level 是风的大小 0..1 */
  wind(level: number) {
    const ctx = this.ctx;
    if (!ctx || level <= 0.02) return;
    const t = ctx.currentTime;
    const gust = (type: BiquadFilterType, f0: number, f1: number, q: number, vol: number, dur: number) => {
      const src = ctx.createBufferSource();
      src.buffer = this.noise;
      src.loop = true;
      const f = ctx.createBiquadFilter();
      f.type = type;
      f.Q.value = q;
      f.frequency.setValueAtTime(f0, t);
      f.frequency.linearRampToValueAtTime(f1, t + dur * 0.5);
      f.frequency.linearRampToValueAtTime(f0, t + dur);
      const g = ctx.createGain();
      // 慢慢起来、慢慢下去，前后两阵接得上
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(vol * level, t + dur * 0.4);
      g.gain.linearRampToValueAtTime(0.0001, t + dur);
      src.connect(f).connect(g).connect(this.master);
      src.onended = () => g.disconnect();
      src.start(t, Math.random() * 0.6);
      src.stop(t + dur + 0.05);
    };
    gust('lowpass', 320 + Math.random() * 120, 620 + Math.random() * 200, 0.7, 0.5, 3.4);
    gust('bandpass', 900 + Math.random() * 300, 1500 + Math.random() * 500, 4, 0.1, 2.8);
  }

  /** 燃烧弹烧起来：罐子碎开，「轰」的一声火窜起来 */
  fireStart(pos: Vec3) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const d = this.out(pos, 7);
    this.noiseBurst(d, t, 0.06, 0.6, 'highpass', 2600);
    this.noiseBurst(d, t + 0.02, 0.9, 0.75, 'lowpass', 700, 180);
    this.noiseBurst(d, t + 0.05, 1.4, 0.3, 'bandpass', 1400, 600, 0.7);
  }

  /** 火在烧：一小段噼啪声，火还在的时候隔一会儿放一次 */
  fireCrackle(pos: Vec3, vol = 1) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const d = this.out(pos, 5);
    this.noiseBurst(d, t, 0.5, 0.2 * vol, 'lowpass', 520, 260);
    for (let i = 0; i < 3; i++) {
      this.noiseBurst(d, t + Math.random() * 0.4, 0.03 + Math.random() * 0.03, (0.1 + Math.random() * 0.14) * vol, 'bandpass', 2200 + Math.random() * 2600, 1200, 2.5);
    }
  }

  /** 火被烟雾扑灭（或者燃烧弹没烧起来）：「嗤」的一声 */
  fireOut(pos: Vec3) {
    if (!this.ctx) return;
    this.noiseBurst(this.out(pos, 5), this.ctx.currentTime, 0.7, 0.4, 'bandpass', 5200, 1800, 0.8);
  }

  /** 烟雾弹起烟：「噗」的一声加持续的嘶嘶声 */
  smokePop(pos: Vec3) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const d = this.out(pos, 6);
    this.noiseBurst(d, t, 0.12, 0.7, 'lowpass', 900, 300);
    this.noiseBurst(d, t + 0.05, 2.6, 0.35, 'bandpass', 3800, 2200, 0.7);
  }
}
