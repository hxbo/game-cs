// 欠阻尼弹簧：开枪时给一个速度冲量，位移先猛地冲出去，再带一点回弹地回到原位。
// 镜头的后坐上跳、手里的枪往后一顶都用它，比指数衰减更有「顶了一下」的力道。

/** 单位冲量下位移的峰值（数值积分一次算出来） */
function impulsePeak(w: number, z: number): number {
  let x = 0, v = 1, peak = 0;
  const h = 1 / 4000;
  for (let i = 0; i < 4000; i++) {
    v += (-w * w * x - 2 * z * w * v) * h;
    x += v * h;
    if (x > peak) peak = x;
  }
  return peak;
}

export class Spring {
  x = 0;
  v = 0;
  private readonly gain: number;

  /**
   * @param w 固有角频率（越大回位越快）
   * @param z 阻尼比（小于 1 会回弹，越小弹得越多）
   */
  constructor(private readonly w: number, private readonly z: number) {
    this.gain = 1 / impulsePeak(w, z);
  }

  /** 加一个冲量，单独作用时位移的峰值约为 amount */
  kick(amount: number) {
    this.v += amount * this.gain;
  }

  update(dt: number) {
    let t = Math.min(dt, 0.1);
    while (t > 1e-6) {
      const h = Math.min(t, 1 / 240);
      t -= h;
      this.v += (-this.w * this.w * this.x - 2 * this.z * this.w * this.v) * h;
      this.x += this.v * h;
    }
  }

  reset() {
    this.x = 0;
    this.v = 0;
  }
}
