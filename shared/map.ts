// 地图数据：全部由轴对齐方块（AABB）组成，既用于渲染也用于碰撞和射线检测。
// 坐标系：x 向东，y 向上，z 向南；单位为米。
import { BELL, DRUM } from './constants';

export type Vec3 = [number, number, number];

export type MatId =
  | 'ground'
  | 'wall'
  | 'wall2'
  | 'concrete'
  | 'crate'
  | 'crateDark'
  | 'metal'
  | 'contBlue'
  | 'contRed'
  | 'contGreen'
  // 沙漠小镇
  | 'sand'
  | 'sandstone'
  | 'sandstoneDark'
  | 'adobe'
  | 'stone'
  | 'sack'
  | 'planks';

export interface Box {
  min: Vec3;
  max: Vec3;
  mat: MatId;
  /** 只参与碰撞、不显示（斜坡下面一级级的小台阶，画面上由 ramps 里的斜面代替） */
  hidden?: boolean;
}

/**
 * 斜坡。碰撞仍然是方块：斜坡被切成很多级看不见的小台阶（每级不到 0.25 米，人可以直接走上去），
 * 画面上画成一整个斜面。
 */
export interface Ramp {
  /** 斜坡占的范围：min[1] 是低的一头的高度，max[1] 是高的一头的高度 */
  min: Vec3;
  max: Vec3;
  /** 往哪个方向走是上坡 */
  up: 'x+' | 'x-' | 'z+' | 'z-';
  /** 坡面的材质 */
  mat: MatId;
  /** 两侧和背面的材质 */
  side: MatId;
}

/** 平面上的一个点 [x, z]；第三个数是所在的高度，用来区分上下层（桥上 / 桥下），不写就是最低的一层 */
export type Pt = [number, number, number?];

export interface SpawnPoint {
  x: number;
  y: number;
  z: number;
  yaw: number;
}

export interface Zone {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export interface BombSite {
  name: string;
  zone: Zone;
  /** 地面上字母标记的位置 */
  mark: [number, number];
  /** 炸弹点地面的高度（不写就是 0）：在上层的炸弹点要写 */
  y?: number;
}

/** 一个炸弹点上，AI 需要知道的位置 */
export interface SiteHints {
  /** 防守方守这个点时要盯的方向：进攻方会从这些地方过来 */
  defWatch: Pt[];
  /** 进攻方占住这个点后要盯的方向：防守方回防的路 */
  atkWatch: Pt[];
  /** 进攻方进点前封烟的位置（挡住回防路线），按优先顺序；前一个扔不到就换下一个 */
  smokes: Vec3[];
  /** 大部队的路线：依次经过这些点，再进点 */
  main: Pt[];
  /** 少数人绕的侧路 */
  flank: Pt[];
}

/** 给 AI 的地图提示：站位、路线、搜点位置 */
export interface BotHints {
  /** 和 bombSites 一一对应 */
  sites: SiteHints[];
  /** 防守方机动位守的中路位置 */
  mid: { center: Pt; radius: number; watch: Pt[] };
  /** 搜点路线上的位置（团队歼灭 / 热身，或者很久找不到人时） */
  sweep: Pt[];
  /** 进攻方开局可以拿刀跑的区域（离交火线还远、没有长视线） */
  knifeZones: Zone[];
}

export interface GameMap {
  /** 启动参数 --map= 用的名字 */
  id: string;
  name: string;
  half: number;
  boxes: Box[];
  /** 斜坡（只用于显示；碰撞已经在 boxes 里） */
  ramps: Ramp[];
  /** 油桶（桶底中心的位置）：打几枪就炸，炸完留下一片火。碰撞是 boxes 里一个看不见的方块，桶炸了也还挡路 */
  drums: Vec3[];
  /** 铜钟（钟的中心位置）：子弹打中会响，全图都听得到 */
  bells: Vec3[];
  /** 陶罐（罐底中心的位置）：纯装饰，没有碰撞，子弹打到会碎 */
  pots: Vec3[];
  /** 这张图会不会刮沙尘暴 */
  storm: boolean;
  /** 按阵营：[进攻方（西）, 防守方（东）] */
  spawns: [SpawnPoint[], SpawnPoint[]];
  /** 按阵营的购买区（俯视矩形） */
  buyZones: [Zone, Zone];
  /** 炸弹安放点 */
  bombSites: BombSite[];
  ai: BotHints;
}

/**
 * 「仓储区」：三条通道（北仓库、中庭、南货场）+ 两端出生区。
 * 基本布局以地图中心做 180° 旋转对称；两个炸弹点都在东半边（防守方一侧），
 * A 点在北仓库，B 点在南货场，各加了一点不对称的掩体。
 */
function buildDepot(): GameMap {
  const boxes: Box[] = [];
  const box = (x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, mat: MatId) => {
    boxes.push({
      min: [Math.min(x1, x2), Math.min(y1, y2), Math.min(z1, z2)],
      max: [Math.max(x1, x2), Math.max(y1, y2), Math.max(z1, z2)],
      mat,
    });
  };
  // 放置一个物体，同时放置它绕中心旋转 180° 的副本
  const both = (x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, mat: MatId) => {
    box(x1, y1, z1, x2, y2, z2, mat);
    box(-x1, y1, -z1, -x2, y2, -z2, mat);
  };
  const crate = (x: number, z: number, s = 1.2, y = 0, mat: MatId = 'crate') =>
    both(x - s / 2, y, z - s / 2, x + s / 2, y + s, z + s / 2, mat);

  const H = 32;
  // 地面与外墙
  box(-H, -1, -H, H, 0, H, 'ground');
  box(-H - 1, 0, -H - 1, H + 1, 7, -H, 'wall');
  box(-H - 1, 0, H, H + 1, 7, H + 1, 'wall');
  box(-H - 1, 0, -H, -H, 7, H, 'wall');
  box(H, 0, -H, H + 1, 7, H, 'wall');

  // 分隔墙（z=±10.5），每面墙两个门洞，门上有过梁
  both(-20, 0, -11, -12, 5, -10, 'wall2');
  both(-9.5, 0, -11, 9.5, 5, -10, 'wall2');
  both(12, 0, -11, 20, 5, -10, 'wall2');
  both(-12, 2.6, -11, -9.5, 5, -10, 'wall2');
  both(9.5, 2.6, -11, 12, 5, -10, 'wall2');

  // 中庭：中央高台 + 东西两侧楼梯 + 南北矮护墙
  box(-3, 0, -3, 3, 2.4, 3, 'concrete');
  both(-3, 2.4, -3, 3, 3.4, -2.7, 'concrete');
  for (let k = 1; k <= 5; k++) {
    both(-6 + (k - 1) * 0.6, 0, -1.2, -6 + k * 0.6, k * 0.4, 1.2, 'metal');
  }
  // 中庭箱子与入口矮墙
  crate(-15.5, -7.4);
  crate(-14.3, -7.4);
  crate(-15.5, -7.4, 1.2, 1.2, 'crateDark');
  crate(-9, 4.5, 0.9);
  crate(-7.5, -4.2, 0.9, 0, 'crateDark');
  both(-19.6, 0, -4, -18.8, 1.1, 4, 'concrete');

  // 北仓库（旋转后得到南货场）
  both(-12, 0, -23.2, -6, 2.6, -20.8, 'contRed');
  both(6, 0, -27.6, 12, 2.6, -25.2, 'contBlue');
  both(0.8, 0, -21, 3.2, 2.6, -15, 'contGreen');
  crate(-0.1, -17); // 爬上绿色集装箱的垫脚箱（需要蹲跳）
  crate(-4, -28, 0.9);
  crate(6, -14, 1.2, 0, 'crateDark');
  crate(-14, -15);
  crate(15.5, -21);
  crate(16.7, -21);
  crate(15.5, -21, 1.2, 1.2, 'crateDark');
  both(-1, 0, -30, 1, 7, -28, 'concrete');

  // 出生区掩体
  crate(-24, -15);
  crate(-24, 15);
  both(-24, 0, -6, -23, 3, -4, 'wall');
  crate(-26, -24, 0.9);

  // 炸弹点 A（北仓库东侧）：蓝色集装箱 + 箱子堆，后方加一道矮墙
  box(17.6, 0, -29.5, 18.4, 1.1, -24, 'concrete');
  box(9.4, 0, -31.4, 10.6, 0.9, -30.2, 'crateDark');
  // 炸弹点 B（南货场东侧）：红色集装箱 + 新的箱子堆 + 矮墙
  box(15.4, 0, 23.4, 16.6, 1.2, 24.6, 'crate');
  box(15.4, 0, 24.6, 16.6, 1.2, 25.8, 'crateDark');
  box(15.4, 1.2, 23.4, 16.6, 2.4, 24.6, 'crate');
  box(8, 0, 29.4, 12, 1.1, 30.2, 'concrete');

  const spawnsA: SpawnPoint[] = [];
  for (const z of [-26, -19, -11, -3, 3, 11, 19, 26]) spawnsA.push({ x: -28.5, y: 0, z, yaw: -Math.PI / 2 });
  for (const z of [-22, -7, 7, 22]) spawnsA.push({ x: -30.5, y: 0, z, yaw: -Math.PI / 2 });
  const spawnsB = spawnsA.map((s) => ({ x: -s.x, y: 0, z: -s.z, yaw: Math.PI / 2 }));

  const hints = (g: number): SiteHints => ({
    defWatch: [[-3, g * 18], [-3, g * 26], [10.75, g * 12.5], [4, g * 13.5]],
    atkWatch: [[22, g * 20], [22, g * 27], [10.75, g * 12.5], [-3, g * 20]],
    smokes: [[20.5, 0.2, g * 21], [19.5, 0.2, g * 16.5]],
    // 先在出生区里横向跑到目标点那一侧的通道口，再沿通道推进；侧路是走中路从侧门进点
    main: [[-21, g * 21]],
    flank: [[10.75, g * 7.5]],
  });

  return {
    id: 'depot',
    name: '仓储区',
    half: H,
    boxes,
    ramps: [],
    drums: [],
    bells: [],
    pots: [],
    storm: false,
    spawns: [spawnsA, spawnsB],
    buyZones: [
      { minX: -H, maxX: -19, minZ: -H, maxZ: H },
      { minX: 19, maxX: H, minZ: -H, maxZ: H },
    ],
    bombSites: [
      { name: 'A', zone: { minX: 6, maxX: 19, minZ: -H, maxZ: -15.5 }, mark: [11, -21.5] },
      { name: 'B', zone: { minX: 6, maxX: 19, minZ: 15.5, maxZ: H }, mark: [12.5, 27] },
    ],
    ai: {
      sites: [hints(-1), hints(1)],
      mid: { center: [13.5, 0], radius: 6, watch: [[-13, 0], [-10.75, -8], [-10.75, 8], [0, -7], [0, 7]] },
      sweep: [
        [-24, -20], [-24, 0], [-24, 20], [-10.75, -16], [-10.75, 16], [-13, 0], [-2, -25], [2, 25],
        [0, -7], [0, 7], [13, 0], [10.75, -16], [10.75, 16], [11, -21.5], [12.5, 27], [24, -20], [24, 0], [24, 20],
      ],
      knifeZones: [{ minX: -H, maxX: -7, minZ: -H, maxZ: -12 }, { minX: -H, maxX: -7, minZ: 12, maxZ: H }],
    },
  };
}

/**
 * 「沙漠小镇」：原创布局，上下两层。进攻方在西、防守方在东，两个炸弹点都在东半边。
 *
 *   上层（高 3 米）：北街、A 点、小巷、集市北边的两块平台，还有一座横跨集市的石桥和它南边的城墙走道
 *   下层：集市、暗道、小院、B 点、双方出生区
 *
 *   北：进攻方出生区上一道大坡就是北街（又长又直，狙击对枪），尽头穿过拱门进 A 点。A 点整个在高地上
 *   中：集市。一座南北向的石桥把它分成东西两半，桥下两个桥洞可以穿过去。
 *       桥北头连着两块平台：西平台通小巷（回北街），有坡下到西集市；东平台通 A 点的南门，有坡下到东集市
 *       桥南头穿过集市南墙，接上小院和 B 点之间的城墙走道，从上面可以俯视小院和 B 点
 *   南：一条拐弯的暗道，出来是 B 点前面的小院；小院里有一道坡上城墙，城墙下面两个门洞通 B 点
 *
 * 防守方出生区在东墙外：上一道坡进 A 点，走平地的门进中路和 B 点。
 */
function buildDesert(): GameMap {
  const boxes: Box[] = [];
  const ramps: Ramp[] = [];
  const drums: Vec3[] = [];
  const bells: Vec3[] = [];
  const pots: Vec3[] = [];
  const box = (x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, mat: MatId, hidden = false) => {
    const b: Box = {
      min: [Math.min(x1, x2), Math.min(y1, y2), Math.min(z1, z2)],
      max: [Math.max(x1, x2), Math.max(y1, y2), Math.max(z1, z2)],
      mat,
    };
    if (hidden) b.hidden = true;
    boxes.push(b);
  };
  const crate = (x: number, z: number, s = 1.2, y = 0, mat: MatId = 'crate') =>
    box(x - s / 2, y, z - s / 2, x + s / 2, y + s, z + s / 2, mat);

  const H = 32;
  /** 下层的房子 / 墙的高度 */
  const T = 6;
  /** 上层地面的高度 */
  const U = 3;
  /** 上层的房子 / 墙顶，也是外墙的高度 */
  const TU = U + T;
  /** 桥面 / 走道的厚度：桥洞净高 U - DECK */
  const DECK = 0.4;
  /** 矮护墙的高度：蹲下能躲住，跳一下能翻过去 */
  const PAR = 0.9;

  /** 垫高到上层的一块地：下面是石墙，顶上铺一层 cap */
  const raised = (x1: number, z1: number, x2: number, z2: number, cap: MatId = 'sand') => {
    box(x1, 0, z1, x2, U - 0.15, z2, 'sandstone');
    box(x1, U - 0.15, z1, x2, U, z2, cap);
  };
  /**
   * 斜坡：俯视范围 (x1, z1)-(x2, z2)，沿 up 方向从 y0 升到 y1。
   * 碰撞是一级级的小台阶（每级 0.2 米，台阶面在斜面上下各半级），画面上是一整个斜面。
   */
  const ramp = (
    x1: number, z1: number, x2: number, z2: number, y0: number, y1: number,
    up: Ramp['up'], mat: MatId, side: MatId = 'sandstone',
  ) => {
    const alongX = up[0] === 'x';
    const lo = alongX ? x1 : z1, hi = alongX ? x2 : z2;
    const n = Math.max(1, Math.round((y1 - y0) / 0.2));
    const run = (hi - lo) / n, rise = (y1 - y0) / n;
    for (let k = 0; k < n; k++) {
      // 第 k 级，从低的一头数起
      const a = up[1] === '+' ? lo + k * run : hi - (k + 1) * run;
      const top = y0 + (k + 0.5) * rise;
      if (alongX) box(a, y0, z1, a + run, top, z2, mat, true);
      else box(x1, y0, a, x2, top, a + run, mat, true);
    }
    ramps.push({ min: [x1, y0, z1], max: [x2, y1, z2], up, mat, side });
  };

  /** 油桶：立在 (x, z)、地面高度 y。碰撞是一个看不见的方块，画面上是圆桶 */
  const drum = (x: number, z: number, y = 0) => {
    drums.push([x, y, z]);
    box(x - DRUM.r, y, z - DRUM.r, x + DRUM.r, y + DRUM.h, z + DRUM.r, 'metal', true);
  };
  /** 铜钟：挂在半空的 (x, y, z)，同样是一个看不见的小方块挡子弹 */
  const bell = (x: number, y: number, z: number) => {
    bells.push([x, y, z]);
    box(x - BELL.half, y - BELL.half, z - BELL.half, x + BELL.half, y + BELL.half, z + BELL.half, 'metal', true);
  };
  const pot = (x: number, z: number, y = 0) => pots.push([x, y, z]);

  // ---------------- 地面与外墙 ----------------
  box(-H, -1, -H, H, 0, H, 'sand');
  box(-H - 1, 0, -H - 1, H + 1, TU, -H, 'sandstone');
  box(-H - 1, 0, H, H + 1, TU, H + 1, 'sandstone');
  box(-H - 1, 0, -H, -H, TU, H, 'sandstone');
  box(H, 0, -H, H + 1, TU, H, 'sandstone');

  // ---------------- 北：大坡 + 北街（上层） ----------------
  ramp(-22, -32, -16, -23, 0, U, 'x+', 'sand');
  raised(-16, -32, 5, -23);
  // 街南的两排房子，中间夹着小巷（x -6..-2，也在上层）通集市北边的平台
  box(-22, 0, -23, -6, TU, -13, 'sandstoneDark');
  box(-2, 0, -23, 6, TU, -13, 'adobe');
  raised(-6, -23, -2, -13);
  // 坡顶的城门（门洞靠南，z -26.5..-23）：和街尽头的拱门错开，A 点里的人不能一眼看穿整条街
  box(-15, U, -32, -14, TU, -26.5, 'sandstone');
  box(-15, U + 3.4, -26.5, -14, TU, -23, 'sandstone');

  // ---------------- A 点（上层高地） ----------------
  raised(5, -32, 21, -13);
  // 西边：北街尽头的拱门（门洞靠北，z -31.5..-27.5）
  box(5, U, -32, 6, TU, -31.5, 'sandstone');
  box(5, U, -27.5, 6, TU, -23, 'sandstone');
  box(5, U + 3.4, -31.5, 6, TU, -27.5, 'sandstone');
  // 南墙：一扇门（x 11..13.5）通东平台
  box(6, U, -15, 11, TU, -13, 'sandstone');
  box(13.5, U, -15, 21, TU, -13, 'sandstone');
  box(11, U + 2.6, -15, 13.5, TU, -13, 'sandstone');
  // 东墙：一扇门（z -21..-16.5），门外是防守方出生区上来的坡
  box(20, U, -32, 21, TU, -21, 'sandstone');
  box(20, U + 3.2, -21, 21, TU, -16.5, 'sandstone');
  box(20, U, -16.5, 21, TU, -15, 'sandstone');
  ramp(21, -21, 27, -16.5, 0, U, 'x-', 'sand');

  // ---------------- 集市北边的两块平台（上层） ----------------
  // 西平台：北接小巷，东接石桥，一道坡下到西集市
  box(-6, 0, -13, 5, U, -10, 'stone');
  box(-6, U, -13, -5.7, U + PAR, -10, 'sandstone');
  box(-3.5, U, -10.3, 5, U + PAR, -10, 'sandstone');
  ramp(-6, -10, -3.5, -4, 0, U, 'z-', 'stone', 'stone');
  // 东平台：北接 A 点南门，西接石桥，一道坡下到东集市
  box(8, 0, -13, 14, U, -10, 'stone');
  box(13.7, U, -13, 14, U + PAR, -10, 'sandstone');
  box(8, U, -10.3, 11.5, U + PAR, -10, 'sandstone');
  ramp(11.5, -10, 14, -4, 0, U, 'z-', 'stone', 'stone');

  // ---------------- 石桥（x 5..8）：桥面在上层，下面两个桥洞（z -6..-2、z 4..8） ----------------
  box(5, 0, -13, 8, U, -6, 'stone');
  box(5, U - DECK, -6, 8, U, -2, 'stone');
  box(5, 0, -2, 8, U, 4, 'stone');
  box(5, U - DECK, 4, 8, U, 8, 'stone');
  // 南桥墩一直连到集市南墙里，再往南就是城墙
  box(5, 0, 8, 8, U, 15.5, 'stone');
  box(5, U, -10, 5.3, U + PAR, 13, 'sandstone');
  box(7.7, U, -10, 8, U + PAR, 13, 'sandstone');

  // ---------------- 集市的其余三面 ----------------
  // 西侧门楼：进攻方从 z -5..5 的口子进集市
  box(-22, 0, -13, -21, T, -5, 'sandstone');
  box(-22, 0, 5, -21, T, 13, 'sandstone');
  // 南墙（z 13..15）：一扇门通小院（x -2.5..0.5），一扇门通 B 点（x 12..14.5），桥上的走道从高处穿墙而过（x 5..8）
  box(-4, 0, 13, -2.5, T, 15, 'sandstone');
  box(-2.5, 2.6, 13, 0.5, T, 15, 'sandstone');
  box(0.5, 0, 13, 5, T, 15, 'sandstone');
  box(5, U + 2.6, 13, 8, T, 15, 'sandstone');
  box(8, 0, 13, 12, T, 15, 'sandstone');
  box(12, 2.6, 13, 14.5, T, 15, 'sandstone');
  box(14.5, 0, 13, 20, T, 15, 'sandstone');
  // 东墙：把防守方出生区隔开，一扇门对着中路（z 1..5），一扇门对着 B 点（z 20..24.5）
  box(20, 0, -13, 21, T, 1, 'sandstone');
  box(20, 3.2, 1, 21, T, 5, 'sandstone');
  box(20, 0, 5, 21, T, 20, 'sandstone');
  box(20, 3.2, 20, 21, T, 24.5, 'sandstone');
  box(20, 0, 24.5, 21, T, 32, 'sandstone');

  // ---------------- 南：一片房子，里面掏出一条拐弯的暗道（顶高 3 米） ----------------
  box(-22, 0, 13, -4, T, 20, 'sandstoneDark');
  box(-22, 0, 20, -15, T, 26, 'adobe');
  box(-11, 0, 24, -4, T, 32, 'adobe');
  box(-22, 0, 30, -11, T, 32, 'sandstoneDark');
  box(-22, 3, 26, -11, T, 30, 'sandstoneDark');
  box(-15, 3, 20, -11, T, 26, 'sandstoneDark');
  box(-11, 3, 20, -4, T, 24, 'sandstoneDark');

  // ---------------- 小院和 B 点之间的城墙（x 5..8）：上面是走道，下面两个门洞（z 15.5..18.5、z 26.5..29.5） ----------------
  box(5, U - DECK, 15.5, 8, U, 18.5, 'stone');
  box(5, 0, 18.5, 8, U, 25.5, 'stone');
  box(5, 0, 25.5, 8, T, 26.5, 'sandstone');
  box(5, 3.2, 26.5, 8, T, 29.5, 'sandstone');
  box(5, 0, 29.5, 8, T, 32, 'sandstone');
  // 走道两侧的护墙；小院一侧在坡顶留一个口子
  box(7.7, U, 15, 8, U + PAR, 25.5, 'sandstone');
  box(5, U, 15, 5.3, U + PAR, 18.5, 'sandstone');
  box(5, U, 20, 5.3, U + PAR, 25.5, 'sandstone');
  // 小院里上城墙的坡：先到一块小平台，再往东一步就是走道
  box(2.5, 0, 18.5, 5, U, 20, 'stone');
  ramp(2.5, 20, 5, 26, 0, U, 'z-', 'stone', 'stone');

  // ---------------- 掩体 ----------------
  // A 点（上层）：一块大石头、箱子堆、矮墙、沙袋
  box(9, U, -27, 12, U + 2.6, -24.6, 'stone');
  crate(16.5, -28.5, 1.2, U);
  crate(17.7, -28.5, 1.2, U);
  crate(16.5, -28.5, 1.2, U + 1.2, 'crateDark');
  crate(8, -17.5, 0.9, U, 'crateDark');
  box(14, U, -20.3, 18, U + 1.1, -19.7, 'sandstone');
  box(7.4, U, -24.4, 8.2, U + 0.9, -22.2, 'sack');
  // B 点：大石头、箱子、矮墙、沙袋
  box(11, 0, 26.2, 15, 2.6, 28.6, 'stone');
  crate(17.2, 17.4);
  crate(17.2, 18.6, 1.2, 0, 'crateDark');
  crate(9.6, 22, 0.9);
  box(16.4, 0, 21.2, 17, 1.1, 25, 'sandstone');
  box(8.6, 0, 30.4, 11.4, 0.9, 31.2, 'sack');
  // 北街（上层）：板车、箱子堆、沙袋墙
  box(-9.6, U, -30.4, -7, U + 1.1, -29.1, 'planks');
  crate(-11.6, -24.4, 1.2, U);
  crate(-11.6, -24.4, 1.2, U + 1.2, 'crateDark');
  crate(-10.4, -24.4, 1.2, U, 'crateDark');
  box(-2.4, U, -29.4, -1.6, U + 1, -26.4, 'sack');
  // 西集市：水井、摊位柜台、桥墩边的箱子、沙袋
  box(-9, 0, -1, -7, 0.9, 1, 'stone');
  box(-16.6, 0, -8.6, -13.8, 0.95, -7.6, 'planks');
  box(-16.6, 0, 7.6, -13.8, 0.95, 8.6, 'planks');
  box(-2.6, 0, 7.4, -1.6, 0.95, 10.2, 'planks');
  crate(4.3, 0.2);
  crate(4.3, 1.4, 1.2, 0, 'crateDark');
  crate(4.3, 0.2, 1.2, 1.2, 'crateDark');
  crate(-12, 2.6, 0.9);
  box(0.6, 0, 9.6, 2.6, 1, 10.4, 'sack');
  // 东集市：板车、花坛、箱子、石块
  box(12, 0, 1.6, 14.4, 1.1, 2.9, 'planks');
  box(16.2, 0, -3, 17.8, 0.7, -1.4, 'stone');
  crate(17.4, -10.4);
  crate(8.7, 0.8, 1.2, 0, 'crateDark');
  crate(9.6, 9.8, 0.9, 0, 'crateDark');
  box(15.6, 0, 8, 17.6, 1.3, 9.4, 'stone');
  // 小院：箱子堆、沙袋、石块
  crate(-0.6, 27.6);
  crate(0.6, 27.6, 1.2, 0, 'crateDark');
  crate(-0.6, 27.6, 1.2, 1.2);
  box(-3.4, 0, 16.6, -1.4, 1, 17.4, 'sack');
  box(-1.6, 0, 22, 0, 1.3, 24.4, 'stone');
  // 暗道里
  crate(-17, 27, 0.9, 0, 'crateDark');
  crate(-12.4, 21.4, 0.9);
  // 出生区
  crate(-25, -19);
  crate(-25, 17);
  box(-24.6, 0, -3, -23.8, 1.2, 3, 'sandstone');
  crate(25, -11);
  crate(25, 13);
  box(23.8, 0, 0, 24.6, 1.2, 6, 'sandstone');

  // ---------------- 机关 ----------------
  // 油桶：都放在人爱躲的角落 —— 桥洞口、炸弹点的墙角、暗道拐角。躲在旁边要小心被人引爆
  drum(4.4, -6.6);         // 北桥洞西口的桥墩边
  drum(8.6, 8.6);          // 南桥洞东口的桥墩边
  drum(15.1, 2.2);         // 东集市板车旁
  drum(18.9, -30.9, U);    // A 点东北角
  drum(9.6, -15.8, U);     // A 点南门内侧
  drum(8.6, 19.2);         // B 点：北门洞出口旁
  drum(18.9, 30.9);        // B 点东南角
  drum(-3.5, 24.6);        // 小院：暗道出口旁
  drum(-14.4, 29.4);       // 暗道里
  drum(-0.6, -23.6, U);    // 北街南墙根
  // 铜钟：一口挂在集市北边的房子外墙上（西平台上方），一口挂在 B 点的城墙上
  bell(1.5, 6.7, -12.6);
  bell(8.4, 5, 26);
  // 陶罐：摊位、水井、墙角
  pot(-16.2, -7.1); pot(-15.6, -7.25); pot(-14.3, -7.0);
  pot(-16.1, 9.1); pot(-14.6, 9.2);
  pot(-1.0, 10.8); pot(-3.1, 9.0);
  pot(-6.5, 1.3); pot(-9.4, -1.3);
  pot(18.6, 8.6); pot(18.2, 9.3); pot(19.3, -4.6);
  pot(-3.3, 30.9); pot(-2.6, 31.3); pot(4.3, 30.6);
  pot(19.3, 15.7); pot(18.6, 15.9);
  pot(6.6, -16, U); pot(19.3, -16.2, U); pot(18.5, -15.9, U);
  pot(4.4, -12.5, U); pot(-5.1, -12.5, U); pot(9, -12.5, U);
  pot(4.4, -23.7, U); pot(-13.2, -31.2, U);

  const spawnsA: SpawnPoint[] = [];
  for (const z of [-28, -22, -14, -6, 0, 6, 14, 20]) spawnsA.push({ x: -28.5, y: 0, z, yaw: -Math.PI / 2 });
  for (const z of [-25, -10, 10, 24]) spawnsA.push({ x: -30.5, y: 0, z, yaw: -Math.PI / 2 });
  const spawnsB: SpawnPoint[] = [];
  for (const z of [-26, -19, -11, -3, 3, 11, 19, 26]) spawnsB.push({ x: 28.5, y: 0, z, yaw: Math.PI / 2 });
  for (const z of [-22, -7, 7, 22]) spawnsB.push({ x: 30.5, y: 0, z, yaw: Math.PI / 2 });

  return {
    id: 'desert',
    name: '沙漠小镇',
    half: H,
    boxes,
    ramps,
    drums,
    bells,
    pots,
    storm: true,
    spawns: [spawnsA, spawnsB],
    buyZones: [
      { minX: -H, maxX: -22, minZ: -H, maxZ: H },
      { minX: 21, maxX: H, minZ: -H, maxZ: H },
    ],
    bombSites: [
      { name: 'A', zone: { minX: 6, maxX: 20, minZ: -H, maxZ: -15 }, mark: [13, -23], y: U },
      { name: 'B', zone: { minX: 8, maxX: 20, minZ: 15, maxZ: H }, mark: [14, 23] },
    ],
    ai: {
      sites: [
        {
          // A（高地）：进攻方从北街的拱门、东平台的南门、桥上过来；防守方从东门外的坡上来回防
          defWatch: [[1, -29, U], [-8, -27, U], [12.25, -11.5, U], [6.5, -8, U]],
          atkWatch: [[22, -18.75, 2.5], [12.25, -12, U], [3, -29.5, U]],
          smokes: [[16, U + 0.2, -23], [13.5, U + 0.2, -29.5], [18.6, U + 0.2, -18.75]],
          main: [[-13, -25, U]],
          // 侧路：从集市上西平台，过桥头到东平台，从南门进点（一路都在上层）
          flank: [[-4, -11.5, U], [11, -11.5, U]],
        },
        {
          // B：进攻方从暗道出小院，穿城墙下的两个门洞，或者从集市的北门过来；防守方从东门回防
          defWatch: [[3.5, 17], [3, 28], [13.25, 12], [-3, 22]],
          atkWatch: [[21.5, 22.25], [13.25, 12.5], [4, 17]],
          smokes: [[18.6, 0.2, 22.25], [15, 0.2, 23], [13.25, 0.2, 17]],
          main: [[-13, 23]],
          // 侧路：上桥，沿城墙走道走到 B 点上方，居高临下掩护从门洞进点的队友
          flank: [[6.5, 2, U], [6.5, 21, U]],
        },
      ],
      // 中路机动位：守东集市，也可能架在桥上（从桥上能看到西集市和进攻方进集市的口子）
      mid: { center: [11, 2], radius: 7, watch: [[3, 6], [3, -4], [9.5, -4], [-10, 0], [-19, 0]] },
      sweep: [
        [-26, -27], [-26, 0], [-26, 28], [-8, -27, U], [0, -28, U], [-4, -18, U], [-14, 0], [-2, 0], [-1, 11],
        [-1, -11.5, U], [6.5, 0, U], [6.5, 21, U], [11, -11.5, U], [13, 0], [13, 8], [13, -23, U], [14, 23],
        [1, 22], [-13, 23], [26, -12], [26, -7], [26, 22],
      ],
      knifeZones: [{ minX: -H, maxX: -16, minZ: -H, maxZ: -23 }, { minX: -H, maxX: -13, minZ: 20, maxZ: H }],
    },
  };
}

const BUILDERS: Record<string, () => GameMap> = { depot: buildDepot, desert: buildDesert };
const built = new Map<string, GameMap>();

/** 可选的地图 */
export const MAP_IDS = Object.keys(BUILDERS);

export function getMap(id: string): GameMap {
  let m = built.get(id);
  if (!m) {
    m = (BUILDERS[id] ?? buildDepot)();
    built.set(id, m);
  }
  return m;
}

/**
 * 当前地图。服务器启动时、客户端进入页面时用 setMap 选定，之后不再变。
 * （其他模块 import 的是这个变量本身，setMap 之后读到的就是新地图。）
 */
export let MAP: GameMap = getMap('depot');

export function setMap(id: string): GameMap {
  MAP = getMap(id);
  return MAP;
}

/**
 * 脚底在 (x, y, z) 的人如果正踩在某个斜坡上，返回坡面在这里的高度；不在斜坡上返回 null。
 * 只用于显示：碰撞里人是一级级上小台阶的，镜头和人物模型要沿着坡面平滑移动。
 */
export function rampSurfaceY(x: number, y: number, z: number): number | null {
  // 人的半宽：身体有一部分压在斜坡上就算踩着它
  const m = 0.29;
  for (const r of MAP.ramps) {
    if (x < r.min[0] - m || x > r.max[0] + m || z < r.min[2] - m || z > r.max[2] + m) continue;
    const alongX = r.up[0] === 'x';
    const len = alongX ? r.max[0] - r.min[0] : r.max[2] - r.min[2];
    const d = alongX ? x - r.min[0] : z - r.min[2];
    const s = Math.max(0, Math.min(1, (r.up[1] === '+' ? d : len - d) / len));
    const sy = r.min[1] + (r.max[1] - r.min[1]) * s;
    // 脚下的台阶最多比坡面高出「半个身位的坡度 + 半级台阶」
    if (Math.abs(y - sy) <= 0.4) return sy;
  }
  return null;
}

/** 方块底下有没有东西托着（落在地上，或者别的方块顶上）；悬空的过梁、屋顶、桥面返回 false */
export function isResting(b: Box, boxes: readonly Box[] = MAP.boxes): boolean {
  if (b.min[1] <= 0.01) return true;
  const x = (b.min[0] + b.max[0]) / 2, z = (b.min[2] + b.max[2]) / 2;
  for (const o of boxes) {
    if (o === b || Math.abs(o.max[1] - b.min[1]) > 0.02) continue;
    if (x > o.min[0] && x < o.max[0] && z > o.min[2] && z < o.max[2]) return true;
  }
  return false;
}

/** (x, z) 所在炸弹点的下标，不在任何炸弹点内返回 -1 */
export function bombSiteAt(x: number, z: number): number {
  return MAP.bombSites.findIndex((b) => x >= b.zone.minX && x <= b.zone.maxX && z >= b.zone.minZ && z <= b.zone.maxZ);
}
