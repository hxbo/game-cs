// 用 canvas 程序化生成贴图：
//   - 地图材质：灰度颜色贴图（由材质颜色着色）+ 由明暗推出来的法线贴图
//   - 贴花、草、云、标识牌、武器木纹等彩色贴图
import * as THREE from 'three';

type Painter = (g: CanvasRenderingContext2D, s: number) => void;

export function rand(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 在 (x, y) 画东西；靠近边缘时在对边再画一次，保证贴图平铺无缝 */
function wrapped(s: number, x: number, y: number, r: number, draw: (x: number, y: number) => void) {
  for (const dx of [-s, 0, s]) {
    if (x + dx + r < 0 || x + dx - r > s) continue;
    for (const dy of [-s, 0, s]) {
      if (y + dy + r < 0 || y + dy - r > s) continue;
      draw(x + dx, y + dy);
    }
  }
}

function speckle(g: CanvasRenderingContext2D, s: number, n: number, minA: number, maxA: number, seed: number, size = 2, dark = 0.5) {
  const r = rand(seed);
  for (let i = 0; i < n; i++) {
    const v = r() < dark ? 0 : 255;
    g.fillStyle = `rgba(${v},${v},${v},${minA + r() * (maxA - minA)})`;
    g.fillRect(r() * s, r() * s, size * (0.5 + r()), size * (0.5 + r()));
  }
}

function blotches(g: CanvasRenderingContext2D, s: number, n: number, alpha: number, seed: number, minR = 20, maxR = 80, dark = 0.5) {
  const r = rand(seed);
  for (let i = 0; i < n; i++) {
    const x = r() * s, y = r() * s, rad = minR + r() * (maxR - minR);
    const v = r() < dark ? '0,0,0' : '255,255,255';
    const a = alpha * (0.3 + r() * 0.7);
    wrapped(s, x, y, rad, (px, py) => {
      const grd = g.createRadialGradient(px, py, 0, px, py, rad);
      grd.addColorStop(0, `rgba(${v},${a})`);
      grd.addColorStop(1, `rgba(${v},0)`);
      g.fillStyle = grd;
      g.fillRect(px - rad, py - rad, rad * 2, rad * 2);
    });
  }
}

/** 随机折线裂缝 */
function cracks(g: CanvasRenderingContext2D, s: number, n: number, seed: number, alpha = 0.45, width = 1.2) {
  const r = rand(seed);
  g.lineCap = 'round';
  g.lineJoin = 'round';
  for (let i = 0; i < n; i++) {
    let x = r() * s, y = r() * s, a = r() * Math.PI * 2;
    const pts: number[][] = [[x, y]];
    const segs = 5 + Math.floor(r() * 10);
    for (let k = 0; k < segs; k++) {
      a += (r() - 0.5) * 1.3;
      const len = s * (0.008 + r() * 0.022);
      x += Math.cos(a) * len;
      y += Math.sin(a) * len;
      pts.push([x, y]);
    }
    const w = width * (0.6 + r() * 0.8);
    for (const dx of [-s, 0, s]) {
      for (const dy of [-s, 0, s]) {
        g.strokeStyle = `rgba(0,0,0,${alpha})`;
        g.lineWidth = w;
        g.beginPath();
        pts.forEach(([px, py], j) => (j ? g.lineTo(px + dx, py + dy) : g.moveTo(px + dx, py + dy)));
        g.stroke();
      }
    }
  }
}

/** 从 y0 往下流的水渍 */
function drips(g: CanvasRenderingContext2D, s: number, y0: number, n: number, seed: number, alpha = 0.12, maxLen = 0.35) {
  const r = rand(seed);
  for (let i = 0; i < n; i++) {
    const x = r() * s, w = 2 + r() * s * 0.012, len = s * (0.05 + r() * maxLen);
    const grd = g.createLinearGradient(0, y0, 0, y0 + len);
    grd.addColorStop(0, `rgba(0,0,0,${alpha * (0.4 + r() * 0.6)})`);
    grd.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grd;
    for (const dx of [-s, 0, s]) g.fillRect(x + dx - w / 2, y0, w, len);
  }
}

/** 一条凹缝：深色线 + 下沿亮线 */
function groove(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, depth = 0.35) {
  g.fillStyle = `rgba(0,0,0,${depth})`;
  g.fillRect(x, y, w, h);
  g.fillStyle = `rgba(255,255,255,${depth * 0.35})`;
  if (w > h) g.fillRect(x, y + h, w, Math.max(1, h * 0.5));
  else g.fillRect(x + w, y, Math.max(1, w * 0.5), h);
}

const painters: Record<string, Painter> = {
  /** 地面：2 米一块的混凝土板，伸缩缝、切割缝、裂缝和油渍 */
  ground(g, s) {
    g.fillStyle = '#c8c8c8';
    g.fillRect(0, 0, s, s);
    const r = rand(21);
    const n = 4, cell = s / n;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const v = 186 + r() * 34;
        g.fillStyle = `rgb(${v},${v},${v})`;
        g.fillRect(i * cell, j * cell, cell, cell);
      }
    }
    blotches(g, s, 70, 0.13, 1, 30, 150);
    speckle(g, s, 36000, 0.03, 0.13, 2, 2);
    speckle(g, s, 2500, 0.06, 0.22, 12, 4, 0.7);
    blotches(g, s, 14, 0.22, 13, 15, 55, 1);
    cracks(g, s, 16, 14, 0.32, 1.6);
    const jw = s * 0.004;
    for (let k = 0; k <= n; k++) {
      const p = k * cell;
      groove(g, 0, p - jw / 2, s, jw, 0.42);
      groove(g, p - jw / 2, 0, jw, s, 0.42);
      const q = k * cell + cell / 2;
      g.fillStyle = 'rgba(0,0,0,0.16)';
      g.fillRect(0, q - 1, s, 2);
      g.fillRect(q - 1, 0, 2, s);
    }
  },
  /** 抹灰墙：1.5 米一块的面板，水渍、修补痕迹和细裂缝 */
  plaster(g, s) {
    g.fillStyle = '#d8d8d8';
    g.fillRect(0, 0, s, s);
    const r = rand(31);
    for (let i = 0; i < 6; i++) {
      const w = s * (0.08 + r() * 0.2), h = s * (0.05 + r() * 0.15);
      const v = r() < 0.5 ? 0 : 255;
      g.fillStyle = `rgba(${v},${v},${v},0.06)`;
      g.fillRect(r() * (s - w), r() * (s - h), w, h);
    }
    blotches(g, s, 30, 0.1, 3, 20, 90);
    speckle(g, s, 14000, 0.02, 0.09, 4, 1.5);
    const seam = s * 0.006;
    groove(g, 0, s / 2 - seam / 2, s, seam, 0.32);
    groove(g, 0, -seam / 2, s, seam, 0.32);
    groove(g, 0, s - seam / 2, s, seam, 0.32);
    groove(g, -seam / 2, 0, seam, s, 0.25);
    groove(g, s - seam / 2, 0, seam, s, 0.25);
    drips(g, s, s / 2 + seam, 26, 5, 0.12, 0.3);
    drips(g, s, seam, 26, 6, 0.12, 0.3);
    cracks(g, s, 6, 7, 0.22, 1);
  },
  /** 清水混凝土：模板缝和对拉螺栓孔 */
  concrete(g, s) {
    g.fillStyle = '#d2d2d2';
    g.fillRect(0, 0, s, s);
    blotches(g, s, 45, 0.14, 5, 20, 90);
    speckle(g, s, 12000, 0.03, 0.14, 6, 1.5);
    speckle(g, s, 600, 0.15, 0.35, 16, 3, 1);
    g.fillStyle = 'rgba(0,0,0,0.035)';
    for (let x = 0; x < s; x += s / 8) g.fillRect(x, 0, 2, s);
    const seam = s * 0.008;
    groove(g, -seam / 2, 0, seam, s, 0.3);
    groove(g, s - seam / 2, 0, seam, s, 0.3);
    groove(g, 0, -seam / 2, s, seam, 0.3);
    groove(g, 0, s - seam / 2, s, seam, 0.3);
    for (const fx of [0.2, 0.8]) {
      for (const fy of [0.2, 0.8]) {
        const x = fx * s, y = fy * s, rr = s * 0.018;
        const grd = g.createRadialGradient(x, y, rr * 0.3, x, y, rr * 1.6);
        grd.addColorStop(0, 'rgba(0,0,0,0.55)');
        grd.addColorStop(0.55, 'rgba(0,0,0,0.25)');
        grd.addColorStop(1, 'rgba(0,0,0,0)');
        g.fillStyle = grd;
        g.beginPath();
        g.arc(x, y, rr * 1.6, 0, Math.PI * 2);
        g.fill();
      }
    }
    drips(g, s, 0, 14, 17, 0.1, 0.4);
  },
  /** 木箱：木板纹理、框架、斜撑、钉子和喷印 */
  crate(g, s) {
    g.fillStyle = '#d6d6d6';
    g.fillRect(0, 0, s, s);
    const r = rand(7);
    const planks = 6;
    for (let i = 0; i < planks; i++) {
      const y0 = (i * s) / planks, h = s / planks;
      const v = 196 + r() * 40;
      g.fillStyle = `rgb(${v},${v},${v})`;
      g.fillRect(0, y0, s, h);
      woodGrain(g, 0, y0, s, h, r, 0.1);
      groove(g, 0, y0 + h - 3, s, 3, 0.4);
    }
    speckle(g, s, 1800, 0.03, 0.1, 8, 3);
    const b = s * 0.11;
    const frame = (x: number, y: number, w: number, h: number) => {
      g.fillStyle = '#b0b0b0';
      g.fillRect(x, y, w, h);
      woodGrain(g, x, y, w, h, r, 0.12, w < h);
      g.strokeStyle = 'rgba(0,0,0,0.38)';
      g.lineWidth = 3;
      g.strokeRect(x + 1.5, y + 1.5, w - 3, h - 3);
    };
    g.save();
    g.translate(s / 2, s / 2);
    g.rotate(Math.PI / 4);
    g.fillStyle = 'rgba(0,0,0,0.25)';
    g.fillRect(-s * 0.7, -b / 2 + 4, s * 1.4, b);
    frame(-s * 0.7, -b / 2, s * 1.4, b);
    g.restore();
    frame(0, 0, s, b);
    frame(0, s - b, s, b);
    frame(0, 0, b, s);
    frame(s - b, 0, b, s);
    // 钉子
    for (const [x, y] of [[b / 2, b / 2], [s - b / 2, b / 2], [b / 2, s - b / 2], [s - b / 2, s - b / 2], [s / 2, b / 2], [s / 2, s - b / 2], [b / 2, s / 2], [s - b / 2, s / 2]]) {
      for (const d of [-b * 0.22, b * 0.22]) {
        g.fillStyle = 'rgba(0,0,0,0.55)';
        g.beginPath();
        g.arc(x + d, y, s * 0.006, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = 'rgba(255,255,255,0.25)';
        g.beginPath();
        g.arc(x + d - 1, y - 1, s * 0.003, 0, Math.PI * 2);
        g.fill();
      }
    }
    // 喷印编号
    g.save();
    g.translate(s * 0.3, s * 0.72);
    g.fillStyle = 'rgba(20,20,20,0.42)';
    g.font = `900 ${Math.round(s * 0.07)}px "Arial Black", Impact, sans-serif`;
    g.textAlign = 'center';
    g.fillText('LOT 07', 0, 0);
    g.restore();
    g.save();
    g.translate(s * 0.72, s * 0.28);
    g.fillStyle = 'rgba(20,20,20,0.4)';
    for (const dx of [-s * 0.04, s * 0.04]) {
      g.beginPath();
      g.moveTo(dx, -s * 0.06);
      g.lineTo(dx + s * 0.03, -s * 0.02);
      g.lineTo(dx + s * 0.01, -s * 0.02);
      g.lineTo(dx + s * 0.01, s * 0.04);
      g.lineTo(dx - s * 0.01, s * 0.04);
      g.lineTo(dx - s * 0.01, -s * 0.02);
      g.lineTo(dx - s * 0.03, -s * 0.02);
      g.closePath();
      g.fill();
    }
    g.restore();
    g.strokeStyle = 'rgba(0,0,0,0.45)';
    g.lineWidth = 4;
    g.strokeRect(2, 2, s - 4, s - 4);
  },
  /** 花纹钢板（楼梯） */
  metal(g, s) {
    g.fillStyle = '#bdbdbd';
    g.fillRect(0, 0, s, s);
    blotches(g, s, 12, 0.1, 9, 10, 40);
    speckle(g, s, 3000, 0.02, 0.08, 9, 1);
    const n = 8;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        g.save();
        g.translate(((x + (y % 2) * 0.5) * s) / n, ((y + 0.5) * s) / n);
        g.rotate((y + x) % 2 ? Math.PI / 4 : -Math.PI / 4);
        const L = s * 0.07, W = s * 0.016;
        g.fillStyle = 'rgba(0,0,0,0.3)';
        g.fillRect(-L / 2 + 1, -W / 2 + 1.5, L, W);
        g.fillStyle = 'rgba(255,255,255,0.45)';
        g.fillRect(-L / 2, -W / 2, L, W);
        g.restore();
      }
    }
  },
  /** 集装箱瓦楞板：楞条、锈迹流痕和凹痕 */
  corrugated(g, s) {
    g.fillStyle = '#cfcfcf';
    g.fillRect(0, 0, s, s);
    const n = 12, w = s / n;
    for (let i = 0; i < n; i++) {
      const x = i * w;
      const grd = g.createLinearGradient(x, 0, x + w, 0);
      grd.addColorStop(0, 'rgba(0,0,0,0.28)');
      grd.addColorStop(0.18, 'rgba(255,255,255,0.12)');
      grd.addColorStop(0.5, 'rgba(255,255,255,0.18)');
      grd.addColorStop(0.68, 'rgba(255,255,255,0.08)');
      grd.addColorStop(0.82, 'rgba(0,0,0,0.12)');
      grd.addColorStop(1, 'rgba(0,0,0,0.3)');
      g.fillStyle = grd;
      g.fillRect(x, 0, w, s);
    }
    blotches(g, s, 26, 0.16, 10, 15, 70);
    speckle(g, s, 4000, 0.03, 0.12, 11, 2);
    drips(g, s, s * 0.035, 40, 18, 0.2, 0.55);
    blotches(g, s, 18, 0.25, 19, 4, 14, 1);
    g.fillStyle = 'rgba(0,0,0,0.38)';
    g.fillRect(0, 0, s, s * 0.03);
    g.fillRect(0, s - s * 0.03, s, s * 0.03);
    g.fillStyle = 'rgba(255,255,255,0.2)';
    g.fillRect(0, s * 0.03, s, 2);
    g.fillRect(0, s - s * 0.03 - 2, s, 2);
  },
};

// ---- 沙漠小镇用的贴图 ----

/** 沙地：细沙颗粒、风吹出来的波纹、零星的小石子 */
painters.sand = (g, s) => {
  g.fillStyle = '#d2d2d2';
  g.fillRect(0, 0, s, s);
  blotches(g, s, 60, 0.12, 41, 60, 220);
  // 风纹：几组方向相近的细波浪线（周期整除贴图尺寸，平铺无缝）
  const r = rand(43);
  for (let i = 0; i < 90; i++) {
    const y0 = r() * s, amp = 3 + r() * 6, k = 1 + Math.floor(r() * 3), ph = r() * 7;
    g.strokeStyle = `rgba(${r() < 0.5 ? '0,0,0' : '255,255,255'},${0.012 + r() * 0.028})`;
    g.lineWidth = 2 + r() * 5;
    g.beginPath();
    for (let x = 0; x <= s; x += 16) {
      const y = y0 + Math.sin((x / s) * Math.PI * 2 * k + ph) * amp + (x / s) * 0;
      if (x) g.lineTo(x, y);
      else g.moveTo(x, y);
    }
    g.stroke();
  }
  speckle(g, s, 60000, 0.03, 0.12, 44, 1.6);
  speckle(g, s, 5000, 0.05, 0.2, 45, 3, 0.6);
  // 小石子
  for (let i = 0; i < 160; i++) {
    const x = r() * s, y = r() * s, rad = 2 + r() * 5;
    wrapped(s, x, y, rad + 2, (px, py) => {
      g.fillStyle = 'rgba(0,0,0,0.3)';
      g.beginPath();
      g.ellipse(px + 1.5, py + 1.5, rad, rad * 0.8, 0, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = `rgba(${150 + r() * 60},${150 + r() * 60},${150 + r() * 60},0.9)`;
      g.beginPath();
      g.ellipse(px, py, rad, rad * 0.8, 0, 0, Math.PI * 2);
      g.fill();
    });
  }
};

/** 砂岩砌块：半米高的错缝条石，每块深浅不一，砂浆缝、缺角和风化 */
painters.blocks = (g, s) => {
  g.fillStyle = '#cfcfcf';
  g.fillRect(0, 0, s, s);
  const r = rand(51);
  const rows = 6, cols = 3, bh = s / rows, bw = s / cols;
  for (let j = 0; j < rows; j++) {
    const off = j % 2 ? bw / 2 : 0;
    for (let i = -1; i < cols; i++) {
      const v = 178 + r() * 52;
      const x = i * bw + off, y = j * bh;
      for (const dx of [0, s]) {
        g.fillStyle = `rgb(${v},${v},${v})`;
        g.fillRect(x + dx, y, bw, bh);
        // 每块上沿亮、下沿暗一点，显得有体积
        g.fillStyle = 'rgba(255,255,255,0.1)';
        g.fillRect(x + dx, y + 3, bw, bh * 0.18);
        g.fillStyle = 'rgba(0,0,0,0.1)';
        g.fillRect(x + dx, y + bh * 0.8, bw, bh * 0.2);
      }
    }
  }
  blotches(g, s, 40, 0.12, 52, 20, 90);
  speckle(g, s, 16000, 0.03, 0.13, 53, 1.6);
  speckle(g, s, 900, 0.1, 0.3, 54, 3.5, 0.85);
  const mw = s * 0.012;
  for (let j = 0; j <= rows; j++) {
    groove(g, 0, j * bh - mw / 2, s, mw, 0.45);
    if (j === rows) break;
    const off = j % 2 ? bw / 2 : 0;
    for (let i = 0; i <= cols; i++) {
      const x = (i * bw + off) % s;
      g.fillStyle = 'rgba(0,0,0,0.42)';
      g.fillRect(x - mw / 2, j * bh, mw, bh);
      g.fillStyle = 'rgba(255,255,255,0.14)';
      g.fillRect(x + mw / 2, j * bh, Math.max(1, mw * 0.5), bh);
    }
  }
  // 缺角
  for (let i = 0; i < 10; i++) {
    const x = r() * s, y = Math.round(r() * rows) * bh, rad = 3 + r() * 6;
    wrapped(s, x, y, rad, (px, py) => {
      g.fillStyle = 'rgba(0,0,0,0.2)';
      g.beginPath();
      g.arc(px, py, rad, 0, Math.PI * 2);
      g.fill();
    });
  }
  cracks(g, s, 5, 55, 0.25, 1.1);
  drips(g, s, 0, 18, 56, 0.08, 0.5);
};

/** 木板：横向拼的板子，木纹、板缝和钉子 */
painters.planks = (g, s) => {
  g.fillStyle = '#cdcdcd';
  g.fillRect(0, 0, s, s);
  const r = rand(61);
  const n = 5, h = s / n;
  for (let i = 0; i < n; i++) {
    const v = 180 + r() * 50;
    g.fillStyle = `rgb(${v},${v},${v})`;
    g.fillRect(0, i * h, s, h);
    woodGrain(g, 0, i * h, s, h, r, 0.14);
    groove(g, 0, i * h + h - 4, s, 4, 0.5);
    for (const fx of [0.06, 0.5, 0.94]) {
      g.fillStyle = 'rgba(0,0,0,0.6)';
      g.beginPath();
      g.arc(fx * s, i * h + h * 0.5, s * 0.008, 0, Math.PI * 2);
      g.fill();
    }
  }
  speckle(g, s, 2500, 0.03, 0.12, 62, 3);
};

/** 沙袋：错缝码起来的麻袋，每个袋子中间鼓、四周暗 */
painters.sack = (g, s) => {
  g.fillStyle = '#8a8a8a';
  g.fillRect(0, 0, s, s);
  const r = rand(71);
  const rows = 4, cols = 2, bh = s / rows, bw = s / cols;
  for (let j = 0; j < rows; j++) {
    const off = j % 2 ? bw / 2 : 0;
    for (let i = -1; i < cols; i++) {
      for (const dx of [0, s]) {
        const x = i * bw + off + dx, y = j * bh;
        const v = 190 + r() * 40;
        const grd = g.createRadialGradient(x + bw / 2, y + bh * 0.42, bh * 0.1, x + bw / 2, y + bh / 2, bw * 0.62);
        grd.addColorStop(0, `rgb(${v + 14},${v + 14},${v + 14})`);
        grd.addColorStop(0.7, `rgb(${v - 30},${v - 30},${v - 30})`);
        grd.addColorStop(1, 'rgb(70,70,70)');
        g.fillStyle = grd;
        g.beginPath();
        g.roundRect(x + 2, y + 2, bw - 4, bh - 4, bh * 0.42);
        g.fill();
      }
    }
  }
  // 麻布的经纬
  g.strokeStyle = 'rgba(0,0,0,0.07)';
  g.lineWidth = 1;
  for (let k = 0; k < s; k += 4) {
    g.beginPath();
    g.moveTo(k, 0);
    g.lineTo(k, s);
    g.moveTo(0, k);
    g.lineTo(s, k);
    g.stroke();
  }
  speckle(g, s, 3000, 0.03, 0.12, 72, 2);
};

/** 木纹：一组带波动的细线和几个节疤 */
function woodGrain(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: () => number, alpha: number, vertical = false) {
  g.save();
  g.beginPath();
  g.rect(x, y, w, h);
  g.clip();
  const len = vertical ? h : w, across = vertical ? w : h;
  const lines = Math.max(4, Math.round(across / 4));
  for (let i = 0; i < lines; i++) {
    const off = (i + r() * 0.8) * (across / lines);
    const amp = 1 + r() * 3, freq = 0.005 + r() * 0.02, ph = r() * 10;
    g.strokeStyle = `rgba(0,0,0,${alpha * (0.3 + r() * 0.9)})`;
    g.lineWidth = 0.6 + r() * 1.4;
    g.beginPath();
    for (let t = 0; t <= len; t += 8) {
      const o = off + Math.sin(t * freq + ph) * amp;
      if (vertical) (t ? g.lineTo(x + o, y + t) : g.moveTo(x + o, y + t));
      else (t ? g.lineTo(x + t, y + o) : g.moveTo(x + t, y + o));
    }
    g.stroke();
  }
  if (r() < 0.6) {
    const kx = vertical ? x + w * (0.3 + r() * 0.4) : x + r() * w;
    const ky = vertical ? y + r() * h : y + h * (0.3 + r() * 0.4);
    for (let k = 3; k > 0; k--) {
      g.strokeStyle = `rgba(0,0,0,${alpha * 1.6})`;
      g.lineWidth = 1;
      g.beginPath();
      g.ellipse(kx, ky, k * 3.5 * (vertical ? 0.6 : 1.6), k * 3.5 * (vertical ? 1.6 : 0.6), 0, 0, Math.PI * 2);
      g.stroke();
    }
  }
  g.restore();
}

/** 把灰度当作高度，用 Sobel 算出切线空间法线贴图（平铺无缝） */
function normalFromCanvas(src: HTMLCanvasElement, strength: number): HTMLCanvasElement {
  const s = src.width;
  const d = src.getContext('2d')!.getImageData(0, 0, s, s).data;
  const h = new Float32Array(s * s);
  for (let i = 0; i < s * s; i++) h[i] = (d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114) / 255;
  const out = document.createElement('canvas');
  out.width = out.height = s;
  const og = out.getContext('2d')!;
  const img = og.createImageData(s, s);
  const o = img.data;
  const at = (x: number, y: number) => h[((y + s) % s) * s + ((x + s) % s)];
  for (let y = 0; y < s; y++) {
    for (let x = 0; x < s; x++) {
      const dx = (at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1)) - (at(x - 1, y - 1) + 2 * at(x - 1, y) + at(x - 1, y + 1));
      const dy = (at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1)) - (at(x - 1, y - 1) + 2 * at(x, y - 1) + at(x + 1, y - 1));
      // 画布 y 向下，纹理 v 向上，所以 y 分量取正号
      let nx = -dx * strength, ny = dy * strength, nz = 1;
      const l = Math.hypot(nx, ny, nz);
      nx /= l; ny /= l; nz /= l;
      const i = (y * s + x) * 4;
      o[i] = (nx * 0.5 + 0.5) * 255;
      o[i + 1] = (ny * 0.5 + 0.5) * 255;
      o[i + 2] = (nz * 0.5 + 0.5) * 255;
      o[i + 3] = 255;
    }
  }
  og.putImageData(img, 0, 0);
  return out;
}

export type SurfaceKind = 'ground' | 'plaster' | 'concrete' | 'crate' | 'metal' | 'corrugated' | 'sand' | 'blocks' | 'planks' | 'sack';

const SIZES: Record<SurfaceKind, number> = {
  ground: 1024, plaster: 512, concrete: 512, crate: 512, metal: 256, corrugated: 512, sand: 1024, blocks: 512, planks: 512, sack: 256,
};
const BUMP: Record<SurfaceKind, number> = {
  ground: 2.2, plaster: 1.6, concrete: 1.8, crate: 2.6, metal: 4, corrugated: 3.2, sand: 1.6, blocks: 2.6, planks: 2.6, sack: 3,
};

function canvasTex(c: HTMLCanvasElement, renderer: THREE.WebGLRenderer | null, srgb: boolean, repeat = true): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(c);
  if (repeat) tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = renderer ? Math.min(8, renderer.capabilities.getMaxAnisotropy()) : 4;
  return tex;
}

/** 地图表面：颜色贴图 + 法线贴图 */
export function makeSurface(kind: SurfaceKind, renderer: THREE.WebGLRenderer): { map: THREE.Texture; normal: THREE.Texture } {
  const s = SIZES[kind];
  const c = document.createElement('canvas');
  c.width = c.height = s;
  painters[kind](c.getContext('2d')!, s);
  return { map: canvasTex(c, renderer, true), normal: canvasTex(normalFromCanvas(c, BUMP[kind]), renderer, false) };
}

/** 弹孔贴花 */
export function makeBulletHoleTexture(): THREE.Texture {
  const s = 64;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d')!;
  const grd = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  grd.addColorStop(0, 'rgba(10,10,10,1)');
  grd.addColorStop(0.3, 'rgba(25,25,25,0.95)');
  grd.addColorStop(0.55, 'rgba(60,55,50,0.5)');
  grd.addColorStop(1, 'rgba(60,55,50,0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, s, s);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 枪口火焰 */
export function makeFlashTexture(): THREE.Texture {
  const s = 128;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d')!;
  g.translate(s / 2, s / 2);
  const grd = g.createRadialGradient(0, 0, 0, 0, 0, s / 2);
  grd.addColorStop(0, 'rgba(255,255,230,1)');
  grd.addColorStop(0.25, 'rgba(255,210,90,0.9)');
  grd.addColorStop(0.6, 'rgba(255,120,20,0.35)');
  grd.addColorStop(1, 'rgba(255,80,0,0)');
  g.fillStyle = grd;
  for (let i = 0; i < 6; i++) {
    g.rotate(Math.PI / 3);
    g.beginPath();
    g.moveTo(0, -6);
    g.lineTo(s / 2, 0);
    g.lineTo(0, 6);
    g.fill();
  }
  g.beginPath();
  g.arc(0, 0, s * 0.22, 0, Math.PI * 2);
  g.fill();
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * 枪口侧面喷出的火舌：底部（贴着枪口）最亮最宽，往上收成尖。
 * 贴在沿枪管方向的两片十字交叉的面片上，从侧面看枪口才有 CS 那种「火舌」。
 */
export function makeFlameTexture(): THREE.Texture {
  const w = 64, h = 256;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  g.globalCompositeOperation = 'lighter';
  // 几层叠起来的火舌：外层橙色、内层发白
  const layers: [number, number, string, string][] = [
    [1, 0.5, 'rgba(255,120,20,0.55)', 'rgba(255,80,0,0)'],
    [0.8, 0.32, 'rgba(255,190,80,0.8)', 'rgba(255,140,30,0)'],
    [0.5, 0.16, 'rgba(255,250,220,1)', 'rgba(255,220,140,0)'],
  ];
  for (const [len, wid, c0, c1] of layers) {
    const grd = g.createLinearGradient(0, h, 0, h * (1 - len));
    grd.addColorStop(0, c0);
    grd.addColorStop(1, c1);
    g.fillStyle = grd;
    g.beginPath();
    g.moveTo(w / 2 - w * wid, h);
    g.quadraticCurveTo(w / 2 - w * wid * 0.6, h * (1 - len * 0.45), w / 2, h * (1 - len));
    g.quadraticCurveTo(w / 2 + w * wid * 0.6, h * (1 - len * 0.45), w / 2 + w * wid, h);
    g.closePath();
    g.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 柔和的一团（弹着点的灰尘、枪管冒的烟、血雾）：白色，用材质颜色染色 */
export function makePuffTexture(): THREE.Texture {
  const s = 64;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d')!;
  // 几团随机偏移的圆叠在一起，边缘不那么规整
  for (let i = 0; i < 7; i++) {
    const a = (i / 7) * Math.PI * 2;
    const r = i === 0 ? 0 : s * 0.1;
    const x = s / 2 + Math.cos(a) * r, y = s / 2 + Math.sin(a) * r;
    const grd = g.createRadialGradient(x, y, 0, x, y, s * (i === 0 ? 0.48 : 0.3));
    grd.addColorStop(0, `rgba(255,255,255,${i === 0 ? 0.55 : 0.3})`);
    grd.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grd;
    g.fillRect(0, 0, s, s);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// ------------------------------------------------------------ 场景装饰用的彩色贴图

/** 地面贴花图集：4×4 格，每格一种（油渍、裂缝、排水篦子、井盖……） */
export const DECAL = { oil: 0, crack: 1, drain: 2, manhole: 3, dirt: 4, arrow: 5, tire: 6, patch: 7, leaves: 8 } as const;
export const DECAL_GRID = 4;

export function makeDecalAtlas(renderer: THREE.WebGLRenderer): THREE.Texture {
  const cell = 256, s = cell * DECAL_GRID;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d')!;
  const r = rand(77);
  const inCell = (idx: number, fn: (cx: number, cy: number) => void) => {
    const cx = (idx % DECAL_GRID) * cell, cy = Math.floor(idx / DECAL_GRID) * cell;
    g.save();
    g.beginPath();
    g.rect(cx, cy, cell, cell);
    g.clip();
    fn(cx, cy);
    g.restore();
  };
  // 油渍：几团叠在一起的深色斑
  inCell(DECAL.oil, (cx, cy) => {
    for (let i = 0; i < 9; i++) {
      const x = cx + cell * (0.3 + r() * 0.4), y = cy + cell * (0.3 + r() * 0.4), rad = cell * (0.08 + r() * 0.2);
      const grd = g.createRadialGradient(x, y, 0, x, y, rad);
      grd.addColorStop(0, 'rgba(18,16,14,0.55)');
      grd.addColorStop(0.6, 'rgba(25,22,20,0.3)');
      grd.addColorStop(1, 'rgba(30,26,22,0)');
      g.fillStyle = grd;
      g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
    }
  });
  // 裂缝
  inCell(DECAL.crack, (cx, cy) => {
    g.lineCap = 'round';
    for (let b = 0; b < 4; b++) {
      let x = cx + cell / 2, y = cy + cell / 2, a = r() * Math.PI * 2;
      g.strokeStyle = 'rgba(20,18,16,0.7)';
      g.lineWidth = 3 - b * 0.5;
      g.beginPath();
      g.moveTo(x, y);
      for (let k = 0; k < 10; k++) {
        a += (r() - 0.5) * 1.2;
        x += Math.cos(a) * cell * 0.045;
        y += Math.sin(a) * cell * 0.045;
        g.lineTo(x, y);
      }
      g.stroke();
    }
  });
  // 排水篦子
  inCell(DECAL.drain, (cx, cy) => {
    const m = cell * 0.12;
    g.fillStyle = 'rgba(60,62,66,1)';
    g.fillRect(cx + m, cy + m, cell - 2 * m, cell - 2 * m);
    g.fillStyle = 'rgba(15,15,16,1)';
    for (let i = 0; i < 9; i++) g.fillRect(cx + m * 1.5 + i * (cell - 3 * m) / 9, cy + m * 1.5, (cell - 3 * m) / 9 * 0.55, cell - 3 * m);
    g.strokeStyle = 'rgba(30,30,32,1)';
    g.lineWidth = 6;
    g.strokeRect(cx + m, cy + m, cell - 2 * m, cell - 2 * m);
  });
  // 井盖
  inCell(DECAL.manhole, (cx, cy) => {
    const x = cx + cell / 2, y = cy + cell / 2, rad = cell * 0.42;
    g.fillStyle = 'rgba(70,70,72,1)';
    g.beginPath(); g.arc(x, y, rad, 0, Math.PI * 2); g.fill();
    g.strokeStyle = 'rgba(30,30,30,1)';
    g.lineWidth = 7;
    g.beginPath(); g.arc(x, y, rad, 0, Math.PI * 2); g.stroke();
    g.lineWidth = 4;
    g.strokeStyle = 'rgba(40,40,42,0.9)';
    for (let k = 1; k <= 3; k++) { g.beginPath(); g.arc(x, y, rad * k / 4, 0, Math.PI * 2); g.stroke(); }
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(a) * rad, y + Math.sin(a) * rad); g.stroke();
    }
  });
  // 泥土 / 灰尘
  inCell(DECAL.dirt, (cx, cy) => {
    for (let i = 0; i < 40; i++) {
      const x = cx + cell * (0.15 + r() * 0.7), y = cy + cell * (0.15 + r() * 0.7), rad = cell * (0.03 + r() * 0.12);
      const grd = g.createRadialGradient(x, y, 0, x, y, rad);
      grd.addColorStop(0, 'rgba(92,78,58,0.35)');
      grd.addColorStop(1, 'rgba(92,78,58,0)');
      g.fillStyle = grd;
      g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
    }
  });
  // 地面箭头（黄色油漆，有磨损）
  inCell(DECAL.arrow, (cx, cy) => {
    g.translate(cx + cell / 2, cy + cell / 2);
    g.fillStyle = 'rgba(232,190,40,0.85)';
    g.beginPath();
    g.moveTo(0, -cell * 0.42);
    g.lineTo(cell * 0.28, -cell * 0.1);
    g.lineTo(cell * 0.1, -cell * 0.1);
    g.lineTo(cell * 0.1, cell * 0.42);
    g.lineTo(-cell * 0.1, cell * 0.42);
    g.lineTo(-cell * 0.1, -cell * 0.1);
    g.lineTo(-cell * 0.28, -cell * 0.1);
    g.closePath();
    g.fill();
    g.globalCompositeOperation = 'destination-out';
    for (let i = 0; i < 260; i++) {
      g.fillStyle = `rgba(0,0,0,${0.3 + r() * 0.6})`;
      g.fillRect((r() - 0.5) * cell, (r() - 0.5) * cell, 2 + r() * 6, 2 + r() * 6);
    }
  });
  // 轮胎印
  inCell(DECAL.tire, (cx, cy) => {
    for (const ox of [0.3, 0.7]) {
      const x = cx + cell * ox;
      for (let y = 0; y < cell; y += 10) {
        g.fillStyle = `rgba(20,20,20,${0.18 + r() * 0.1})`;
        g.fillRect(x - cell * 0.08, cy + y, cell * 0.16, 6);
      }
    }
  });
  // 补过的水泥块
  inCell(DECAL.patch, (cx, cy) => {
    g.fillStyle = 'rgba(150,148,142,0.55)';
    g.beginPath();
    g.moveTo(cx + cell * 0.15, cy + cell * 0.2);
    g.lineTo(cx + cell * 0.82, cy + cell * 0.12);
    g.lineTo(cx + cell * 0.88, cy + cell * 0.8);
    g.lineTo(cx + cell * 0.2, cy + cell * 0.86);
    g.closePath();
    g.fill();
    g.strokeStyle = 'rgba(40,38,36,0.5)';
    g.lineWidth = 3;
    g.stroke();
  });
  // 落叶和碎纸
  inCell(DECAL.leaves, (cx, cy) => {
    for (let i = 0; i < 26; i++) {
      const x = cx + cell * (0.1 + r() * 0.8), y = cy + cell * (0.1 + r() * 0.8);
      g.save();
      g.translate(x, y);
      g.rotate(r() * Math.PI);
      const paper = r() < 0.25;
      g.fillStyle = paper ? 'rgba(225,222,210,0.9)' : `rgba(${110 + r() * 60},${80 + r() * 40},${30 + r() * 20},0.9)`;
      if (paper) g.fillRect(-8, -6, 16, 12);
      else { g.beginPath(); g.ellipse(0, 0, 9, 4, 0, 0, Math.PI * 2); g.fill(); }
      g.restore();
    }
  });
  const tex = canvasTex(c, renderer, true, false);
  return tex;
}

/** 黄黑警示条（横向平铺） */
export function makeStripeTexture(renderer: THREE.WebGLRenderer): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 32;
  const g = c.getContext('2d')!;
  g.fillStyle = '#e2b32a';
  g.fillRect(0, 0, 128, 32);
  g.fillStyle = '#1d1d1d';
  for (let x = -32; x < 160; x += 32) {
    g.beginPath();
    g.moveTo(x, 32);
    g.lineTo(x + 16, 32);
    g.lineTo(x + 48, 0);
    g.lineTo(x + 32, 0);
    g.closePath();
    g.fill();
  }
  const r = rand(5);
  g.globalCompositeOperation = 'destination-out';
  for (let i = 0; i < 60; i++) {
    g.fillStyle = `rgba(0,0,0,${0.2 + r() * 0.5})`;
    g.fillRect(r() * 128, r() * 32, 1 + r() * 4, 1 + r() * 3);
  }
  const tex = canvasTex(c, renderer, true);
  tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}

/** 墙脚的接触阴影：u=0 处最深，往外淡出 */
export function makeContactShadowTexture(): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 4;
  const g = c.getContext('2d')!;
  const grd = g.createLinearGradient(0, 0, 64, 0);
  grd.addColorStop(0, 'rgba(0,0,0,0.5)');
  grd.addColorStop(0.3, 'rgba(0,0,0,0.2)');
  grd.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, 64, 4);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 一丛杂草（透明背景） */
export function makeGrassTexture(): THREE.Texture {
  const s = 128;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d')!;
  const r = rand(91);
  g.lineCap = 'round';
  for (let i = 0; i < 46; i++) {
    const x0 = s * (0.15 + r() * 0.7), h = s * (0.35 + r() * 0.6), lean = (r() - 0.5) * s * 0.5;
    const gr = 90 + r() * 70;
    g.strokeStyle = `rgb(${gr * 0.62},${gr},${gr * 0.38})`;
    g.lineWidth = 1.5 + r() * 2.5;
    g.beginPath();
    g.moveTo(x0, s);
    g.quadraticCurveTo(x0 + lean * 0.3, s - h * 0.6, x0 + lean, s - h);
    g.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 柔和的圆形光晕（灯光、太阳） */
export function makeGlowTexture(): THREE.Texture {
  const s = 128;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d')!;
  const grd = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  grd.addColorStop(0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.15, 'rgba(255,255,255,0.6)');
  grd.addColorStop(0.45, 'rgba(255,255,255,0.12)');
  grd.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, s, s);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 一朵云 */
export function makeCloudTexture(seed: number): THREE.Texture {
  const w = 512, h = 192;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  const r = rand(seed);
  for (let i = 0; i < 34; i++) {
    const x = w * (0.15 + r() * 0.7), y = h * (0.45 + r() * 0.3) - Math.sin(((x / w) - 0.15) / 0.7 * Math.PI) * h * 0.2;
    const rad = h * (0.15 + r() * 0.25);
    const grd = g.createRadialGradient(x, y, 0, x, y, rad);
    const shade = 235 + r() * 20;
    grd.addColorStop(0, `rgba(${shade},${shade},${shade + 5},0.55)`);
    grd.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grd;
    g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 文字标牌 / 喷字：返回贴图和宽高比 */
export function makeTextTexture(lines: string[], opts: {
  bg?: string; fg?: string; font?: string; w?: number; h?: number; border?: string; worn?: boolean;
}): THREE.Texture {
  const w = opts.w ?? 512, h = opts.h ?? 256;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  if (opts.bg) {
    g.fillStyle = opts.bg;
    g.fillRect(0, 0, w, h);
  }
  if (opts.border) {
    g.strokeStyle = opts.border;
    g.lineWidth = h * 0.05;
    g.strokeRect(h * 0.05, h * 0.05, w - h * 0.1, h - h * 0.1);
  }
  g.fillStyle = opts.fg ?? '#fff';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const lh = h / (lines.length + 0.4);
  g.font = opts.font ?? `900 ${Math.round(lh * 0.72)}px "Arial Black", Impact, "Microsoft YaHei", sans-serif`;
  lines.forEach((t, i) => g.fillText(t, w / 2, lh * (i + 0.7)));
  if (opts.worn) {
    const r = rand(lines.join('').length * 13 + w);
    g.globalCompositeOperation = 'destination-out';
    for (let i = 0; i < 400; i++) {
      g.fillStyle = `rgba(0,0,0,${0.15 + r() * 0.5})`;
      g.fillRect(r() * w, r() * h, 1 + r() * 5, 1 + r() * 4);
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** 武器用的木纹（彩色，适合整块贴在小零件上） */
export function makeGunWoodTexture(): THREE.Texture {
  const s = 256;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d')!;
  g.fillStyle = '#9a6a42';
  g.fillRect(0, 0, s, s);
  const r = rand(55);
  for (let i = 0; i < 90; i++) {
    const y = r() * s, amp = 2 + r() * 6, f = 0.01 + r() * 0.03, ph = r() * 9;
    g.strokeStyle = `rgba(${50 + r() * 30},${28 + r() * 15},${12 + r() * 10},${0.15 + r() * 0.3})`;
    g.lineWidth = 0.8 + r() * 2.2;
    g.beginPath();
    for (let x = 0; x <= s; x += 6) {
      const yy = y + Math.sin(x * f + ph) * amp;
      x ? g.lineTo(x, yy) : g.moveTo(x, yy);
    }
    g.stroke();
  }
  speckle(g, s, 800, 0.03, 0.1, 56, 2);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 炸弹计时器屏幕上的数字 */
export function makeBombScreenTexture(): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 48;
  const g = c.getContext('2d')!;
  g.fillStyle = '#0c1a0c';
  g.fillRect(0, 0, 128, 48);
  g.fillStyle = '#7dff7a';
  g.font = 'bold 34px "Consolas", monospace';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText('00:40', 64, 25);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
