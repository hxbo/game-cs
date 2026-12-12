// 渲染器、场景、灯光、天空，以及把地图方块变成网格。
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { STORM } from '../shared/constants';
import { MAP, isResting, type MatId } from '../shared/map';
import { buildDecor } from './decor';
import { buildDesertDecor } from './decorDesert';
import { Surfaces, boxGeometry, rampGeometry } from './materials';
import { makeCloudTexture, makeGlowTexture, rand } from './textures';

/** 太阳方向（从地面指向太阳） */
export const SUN_DIR = new THREE.Vector3(28, 55, 18).normalize();

/** 每张地图的天空、雾和灯光 */
interface Theme {
  fog: number;
  fogNear: number;
  fogFar: number;
  skyTop: number;
  skyMid: number;
  skyWarm: number;
  /** 天空球地平线以下的颜色 */
  skyGround: number;
  hemiSky: number;
  hemiGround: number;
  hemi: number;
  sun: number;
  sunPower: number;
  clouds: number;
  cloudOpacity: number;
  /** 远处的两圈山 / 沙丘：[半径, 底高, 起伏, 颜色, 随机种子] */
  hills: [number, number, number, number, number][];
}

const THEMES: Record<string, Theme> = {
  depot: {
    fog: 0xb3cbe0, fogNear: 65, fogFar: 240, skyTop: 0x3a78c2, skyMid: 0xb9d1e6, skyWarm: 0xf3e6cf, skyGround: 0xcdd3d4,
    hemiSky: 0xcfe2ff, hemiGround: 0x8a7a62, hemi: 0.55, sun: 0xfff0d8, sunPower: 3.1, clouds: 16, cloudOpacity: 1,
    hills: [[380, 18, 46, 0x9cb0bf, 5], [330, 6, 30, 0x8ea092, 9]],
  },
  // 沙漠：天更蓝、地平线一圈发黄的沙尘，阳光更烈，远处是沙丘
  desert: {
    fog: 0xe6d6b4, fogNear: 75, fogFar: 280, skyTop: 0x2f76d2, skyMid: 0xe9dcc0, skyWarm: 0xffecc8, skyGround: 0xd9c49a,
    hemiSky: 0xdfeaff, hemiGround: 0xc09a62, hemi: 0.62, sun: 0xfff3dc, sunPower: 3.5, clouds: 6, cloudOpacity: 0.55,
    hills: [[380, 8, 34, 0xdcc391, 15], [330, 2, 20, 0xcdae7a, 19]],
  },
};
let theme = THEMES.depot;
/** 沙尘暴最大时雾的颜色和远近（米）。远端比 AI 的视距稍远一点：AI 看得到的人，真人也隐约看得到 */
const STORM_COLOR = new THREE.Color(0xc9a468);
const STORM_FAR = STORM.sight + 4;
const STORM_NEAR = 1.5;

/** 天空渐变：天顶深蓝 → 地平线发白，太阳一侧偏暖 */
function skyColor(dir: THREE.Vector3, out: THREE.Color, groundColor: THREE.Color): THREE.Color {
  const top = new THREE.Color(theme.skyTop), mid = new THREE.Color(theme.skyMid), warm = new THREE.Color(theme.skyWarm);
  const h = dir.y;
  if (h >= 0) out.copy(mid).lerp(top, Math.pow(h, 0.55));
  else out.copy(mid).lerp(groundColor, Math.min(1, -h * 6));
  const s = Math.max(0, dir.dot(SUN_DIR));
  out.lerp(warm, Math.pow(s, 6) * 0.55 * (h > -0.05 ? 1 : 0.3));
  return out;
}

function skyDome(radius: number, groundColor: number): THREE.Mesh {
  const geo = new THREE.SphereGeometry(radius, 48, 24);
  const pos = geo.attributes.position;
  const cols = new Float32Array(pos.count * 3);
  const c = new THREE.Color(), d = new THREE.Vector3(), gc = new THREE.Color(groundColor);
  for (let i = 0; i < pos.count; i++) {
    d.fromBufferAttribute(pos, i).normalize();
    skyColor(d, c, gc);
    cols[i * 3] = c.r; cols[i * 3 + 1] = c.g; cols[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
    vertexColors: true, side: THREE.BackSide, fog: false, depthWrite: false,
  }));
  m.renderOrder = -2;
  return m;
}

export class World {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly vmScene = new THREE.Scene();
  readonly vmCamera: THREE.PerspectiveCamera;
  readonly muzzleLight: THREE.PointLight;
  readonly surfaces: Surfaces;
  /** 跟着相机走的远景：天空、太阳光晕、云、远山 */
  private skyGroup = new THREE.Group();
  /** 沙尘暴：一层跟着相机的沙尘罩子（盖住天空），以及被它压暗的两盏灯 */
  private dust!: THREE.Mesh;
  private hemiLight!: THREE.HemisphereLight;
  private sunLight!: THREE.DirectionalLight;
  private stormK = 0;
  private siteMarks = new THREE.Group();
  private vmSun: THREE.DirectionalLight;
  private envRT: THREE.WebGLRenderTarget;

  constructor(container: HTMLElement) {
    theme = THEMES[MAP.id] ?? THEMES.depot;
    const r = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    r.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    r.setSize(window.innerWidth, window.innerHeight);
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;
    r.toneMapping = THREE.NeutralToneMapping;
    r.toneMappingExposure = 1.0;
    r.autoClear = false;
    container.appendChild(r.domElement);
    this.renderer = r;
    this.surfaces = new Surfaces(r);

    this.scene.background = new THREE.Color(theme.fog);
    this.scene.fog = new THREE.Fog(theme.fog, theme.fogNear, theme.fogFar);

    this.camera = new THREE.PerspectiveCamera(74, window.innerWidth / window.innerHeight, 0.05, 600);
    this.camera.rotation.order = 'YXZ';
    this.scene.add(this.camera);

    this.vmCamera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.01, 10);

    // 环境光：把天空渲染成预过滤的环境贴图，金属表面能反射出天空
    this.envRT = this.makeEnvironment();
    this.scene.environment = this.envRT.texture;
    this.scene.environmentIntensity = 0.55;
    this.vmScene.environment = this.envRT.texture;
    this.vmScene.environmentIntensity = 0.75;

    // 灯光
    this.hemiLight = new THREE.HemisphereLight(theme.hemiSky, theme.hemiGround, theme.hemi);
    this.scene.add(this.hemiLight);
    const sun = new THREE.DirectionalLight(theme.sun, theme.sunPower);
    this.sunLight = sun;
    sun.position.copy(SUN_DIR).multiplyScalar(70);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    const sc = sun.shadow.camera;
    sc.left = -46; sc.right = 46; sc.top = 46; sc.bottom = -46; sc.near = 1; sc.far = 170;
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.035;
    sun.shadow.radius = 2;
    this.scene.add(sun);
    this.scene.add(sun.target);

    this.muzzleLight = new THREE.PointLight(0xffc070, 0, 14, 2);
    this.scene.add(this.muzzleLight);

    // 第一人称武器：一盏固定的主光 + 一盏跟随世界太阳方向的光
    this.vmScene.add(new THREE.HemisphereLight(0xe8f0ff, 0x5a4e40, 0.6));
    const key = new THREE.DirectionalLight(0xffffff, 1.3);
    key.position.set(-1, 2, 1.5);
    this.vmScene.add(key);
    this.vmSun = new THREE.DirectionalLight(0xfff0d8, 1.6);
    this.vmScene.add(this.vmSun);

    this.buildSky();
    this.dust = new THREE.Mesh(new THREE.SphereGeometry(300, 24, 12), new THREE.MeshBasicMaterial({
      color: STORM_COLOR, side: THREE.BackSide, transparent: true, opacity: 0, depthWrite: false, fog: false,
      // 雾的颜色不经过色调映射；罩子也不能经过，不然两者差一点，远处的东西会在天空上透出轮廓
      toneMapped: false,
    }));
    // 画在天空、云、远山之后，场景之前
    this.dust.renderOrder = -0.5;
    this.dust.visible = false;
    this.skyGroup.add(this.dust);
    this.scene.add(this.skyGroup);
    this.buildMap();
    this.buildSiteMarks();
    if (MAP.id === 'desert') buildDesertDecor(this.scene, this.surfaces, r);
    else buildDecor(this.scene, this.surfaces, r);

    window.addEventListener('resize', () => this.resize());
  }

  private makeEnvironment(): THREE.WebGLRenderTarget {
    const env = new THREE.Scene();
    env.add(skyDome(100, 0x7a7062));
    // 太阳本身（高亮度），给金属一个明显的高光方向
    const sunDisc = new THREE.Mesh(
      new THREE.SphereGeometry(4, 16, 8),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(1, 0.94, 0.85).multiplyScalar(14) }),
    );
    sunDisc.position.copy(SUN_DIR).multiplyScalar(90);
    env.add(sunDisc);
    // 地平线附近一圈暗一点的“建筑”，让反射不至于太干净
    const ring = new THREE.Mesh(
      new THREE.CylinderGeometry(80, 80, 16, 32, 1, true),
      new THREE.MeshBasicMaterial({ color: 0x8c8678, side: THREE.BackSide }),
    );
    ring.position.y = 2;
    env.add(ring);
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const rt = pmrem.fromScene(env, 0.02, 0.1, 300);
    pmrem.dispose();
    return rt;
  }

  private buildSky() {
    const g = this.skyGroup;
    g.add(skyDome(450, theme.skyGround));

    // 太阳光晕
    const glowTex = makeGlowTexture();
    const sunPos = SUN_DIR.clone().multiplyScalar(400);
    const glow = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTex, color: 0xfff1d6, blending: THREE.AdditiveBlending, transparent: true,
      depthWrite: false, fog: false, opacity: 0.9,
    }));
    glow.position.copy(sunPos);
    glow.scale.set(160, 160, 1);
    glow.renderOrder = -1;
    g.add(glow);
    const core = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTex, color: 0xffffff, blending: THREE.AdditiveBlending, transparent: true,
      depthWrite: false, fog: false,
    }));
    core.position.copy(sunPos);
    core.scale.set(34, 34, 1);
    core.renderOrder = -1;
    g.add(core);

    // 云
    const r = rand(404);
    const cloudTex = [makeCloudTexture(11), makeCloudTexture(23), makeCloudTexture(37)];
    for (let i = 0; i < theme.clouds; i++) {
      const a = (i / theme.clouds) * Math.PI * 2 + r() * 0.3;
      const dist = 300 + r() * 80;
      const s = 120 + r() * 110;
      const cloud = new THREE.Sprite(new THREE.SpriteMaterial({
        map: cloudTex[i % 3], transparent: true, depthWrite: false, fog: false, opacity: (0.6 + r() * 0.35) * theme.cloudOpacity,
      }));
      cloud.position.set(Math.cos(a) * dist, 55 + r() * 95, Math.sin(a) * dist);
      cloud.scale.set(s, s * 0.38, 1);
      cloud.renderOrder = -1;
      g.add(cloud);
    }

    // 远山：两圈起伏的剪影，颜色接近雾色
    const hills = (radius: number, base: number, amp: number, col: number, seed: number) => {
      const seg = 160;
      const rr = rand(seed);
      const ph = [rr() * 9, rr() * 9, rr() * 9];
      const geo = new THREE.BufferGeometry();
      const pos: number[] = [], cols: number[] = [], idx: number[] = [];
      const top = new THREE.Color(col), bot = new THREE.Color(theme.fog);
      for (let i = 0; i <= seg; i++) {
        const a = (i / seg) * Math.PI * 2;
        const h = base + amp * (0.5 + 0.3 * Math.sin(a * 3 + ph[0]) + 0.15 * Math.sin(a * 7 + ph[1]) + 0.08 * Math.sin(a * 17 + ph[2]));
        const x = Math.cos(a) * radius, z = Math.sin(a) * radius;
        pos.push(x, -30, z, x, h, z);
        cols.push(bot.r, bot.g, bot.b, top.r, top.g, top.b);
        if (i < seg) {
          const k = i * 2;
          idx.push(k, k + 2, k + 1, k + 1, k + 2, k + 3);
        }
      }
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
      geo.setIndex(idx);
      const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
        vertexColors: true, fog: false, side: THREE.DoubleSide, depthWrite: false,
      }));
      m.renderOrder = -1;
      g.add(m);
    };
    for (const h of theme.hills) hills(...h);
  }

  /** 炸弹点：地面上喷涂的警示边框和大字母 */
  private buildSiteMarks() {
    const PX = 40; // 每米像素
    for (const site of MAP.bombSites) {
      const z = site.zone;
      const w = z.maxX - z.minX, d = z.maxZ - z.minZ;
      const c = document.createElement('canvas');
      c.width = Math.round(w * PX);
      c.height = Math.round(d * PX);
      const g = c.getContext('2d')!;
      // 黄黑警示条边框
      const bw = 0.35 * PX;
      g.save();
      g.beginPath();
      g.rect(0, 0, c.width, c.height);
      g.rect(bw, bw, c.width - bw * 2, c.height - bw * 2);
      g.clip('evenodd');
      g.fillStyle = 'rgba(230,190,40,0.75)';
      g.fillRect(0, 0, c.width, c.height);
      g.strokeStyle = 'rgba(30,30,30,0.7)';
      g.lineWidth = bw * 0.7;
      for (let k = -c.height; k < c.width + c.height; k += bw * 2.2) {
        g.beginPath();
        g.moveTo(k, 0);
        g.lineTo(k + c.height, c.height);
        g.stroke();
      }
      g.restore();
      // 字母
      const mx = (site.mark[0] - z.minX) * PX, my = (site.mark[1] - z.minZ) * PX;
      g.fillStyle = 'rgba(200,60,40,0.7)';
      g.font = `900 ${Math.round(3.6 * PX)}px system-ui, "Microsoft YaHei", sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(site.name, mx, my);
      g.lineWidth = 0.12 * PX;
      g.strokeStyle = 'rgba(200,60,40,0.7)';
      g.beginPath();
      g.arc(mx, my, 2.2 * PX, 0, Math.PI * 2);
      g.stroke();
      // 油漆磨损
      const rr = rand(site.name.charCodeAt(0));
      g.globalCompositeOperation = 'destination-out';
      for (let i = 0; i < 2500; i++) {
        g.fillStyle = `rgba(0,0,0,${0.2 + rr() * 0.6})`;
        g.fillRect(rr() * c.width, rr() * c.height, 1 + rr() * 6, 1 + rr() * 4);
      }

      const tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 8;
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.MeshStandardMaterial({
        map: tex, transparent: true, depthWrite: false, roughness: 0.75,
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
      }));
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.set((z.minX + z.maxX) / 2, (site.y ?? 0) + 0.005, (z.minZ + z.maxZ) / 2);
      mesh.receiveShadow = true;
      this.siteMarks.add(mesh);
    }
    this.siteMarks.visible = false;
    this.scene.add(this.siteMarks);
  }

  showSites(v: boolean) {
    this.siteMarks.visible = v;
  }

  private buildMap() {
    const groups = new Map<MatId, THREE.BufferGeometry[]>();
    const add = (mat: MatId, geo: THREE.BufferGeometry) => {
      if (!groups.has(mat)) groups.set(mat, []);
      groups.get(mat)!.push(geo);
    };
    MAP.boxes.forEach((b, i) => {
      // 斜坡下面的小台阶只管碰撞，画面上由下面的斜面代替
      if (b.hidden) return;
      const tile = this.surfaces.tile(b.mat);
      const crate = b.mat === 'crate' || b.mat === 'crateDark';
      const floor = b.mat === 'ground' || b.mat === 'sand';
      // 过梁、屋顶、桥面（悬空的块）不做底部压暗；箱子深浅随机一点
      const ao = !floor && (crate || isResting(b));
      const tint = crate ? 0.86 + ((i * 37) % 11) / 50 : 1;
      add(b.mat, boxGeometry(b.min, b.max, tile, { ao, tint }));
    });
    for (const r of MAP.ramps) {
      add(r.mat, rampGeometry(r, this.surfaces.tile(r.mat), true));
      add(r.side, rampGeometry(r, this.surfaces.tile(r.side), false));
    }
    for (const [mat, geos] of groups) {
      const merged = mergeGeometries(geos, false)!;
      geos.forEach((g) => g.dispose());
      const mesh = new THREE.Mesh(merged, this.surfaces.get(mat));
      mesh.castShadow = mat !== 'ground' && mat !== 'sand';
      mesh.receiveShadow = true;
      this.scene.add(mesh);
    }
  }

  /**
   * 沙尘暴的强度 0..1：雾越来越近、越来越黄，天空被沙尘盖住，阳光变暗。
   * 最大时二十多米外就什么都看不见了。
   */
  setStorm(level: number) {
    const k = Math.round(level * 200) / 200;
    if (k === this.stormK) return;
    this.stormK = k;
    const e = k * k * (3 - 2 * k);
    const fog = this.scene.fog as THREE.Fog;
    // 能见度按比例收缩（不是线性），起风和收风的过程看起来才均匀
    fog.far = theme.fogFar * Math.pow(STORM_FAR / theme.fogFar, e);
    fog.near = theme.fogNear * Math.pow(STORM_NEAR / theme.fogNear, e);
    fog.color.setHex(theme.fog).lerp(STORM_COLOR, e);
    (this.scene.background as THREE.Color).copy(fog.color);
    (this.dust.material as THREE.MeshBasicMaterial).opacity = Math.min(1, e * 1.15);
    this.dust.visible = e > 0.005;
    this.hemiLight.intensity = theme.hemi * (1 - 0.15 * e);
    this.sunLight.intensity = theme.sunPower * (1 - 0.55 * e);
  }

  setFov(fov: number) {
    this.camera.fov = fov;
    this.camera.updateProjectionMatrix();
  }

  resize() {
    const w = window.innerWidth, h = window.innerHeight;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.vmCamera.aspect = w / h;
    this.vmCamera.updateProjectionMatrix();
  }

  private inv = new THREE.Quaternion();

  render(showViewModel: boolean) {
    this.skyGroup.position.copy(this.camera.position);
    const r = this.renderer;
    r.clear();
    r.render(this.scene, this.camera);
    if (showViewModel) {
      // 手持武器在相机空间里：把环境贴图和太阳光转到相机空间，转身时反光会跟着变
      const cr = this.camera.rotation;
      this.vmScene.environmentRotation.set(-cr.x, -cr.y, -cr.z, 'ZXY');
      this.inv.copy(this.camera.quaternion).invert();
      this.vmSun.position.copy(SUN_DIR).applyQuaternion(this.inv);
      r.clearDepth();
      r.render(this.vmScene, this.vmCamera);
    }
  }
}
