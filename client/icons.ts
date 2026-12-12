// 商店和 HUD 用的物品图片：直接把游戏里的 3D 模型渲染成透明底的小图，
// 所以图片和手里拿的、地上掉的永远是同一个模型。
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { WEAPONS } from '../shared/weapons';
import { buildItemModel, buildWorldGun, type ItemModel } from './guns';

const W = 384, H = 192;
let cache: Map<string, string> | null = null;

/** 图片的键：武器是 `w<id>`，装备是 'kevlar' / 'helmet' / 'kit' */
export function itemIcons(): Map<string, string> {
  if (cache) return cache;
  const icons = new Map<string, string>();
  cache = icons;
  let r: THREE.WebGLRenderer;
  try {
    r = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  } catch {
    return icons; // 拿不到第二个 WebGL 上下文：商店退回纯文字
  }
  r.setPixelRatio(1);
  r.setSize(W, H);
  r.setClearColor(0x000000, 0);
  r.toneMapping = THREE.NeutralToneMapping;
  // 黑色的枪在深色的菜单底上要打亮一些才看得清
  r.toneMappingExposure = 1.7;
  const pmrem = new THREE.PMREMGenerator(r);
  const env = pmrem.fromScene(new RoomEnvironment(), 0.04);

  const scene = new THREE.Scene();
  scene.environment = env.texture;
  scene.environmentIntensity = 1.3;
  scene.add(new THREE.HemisphereLight(0xffffff, 0x6a6258, 1.1));
  const key = new THREE.DirectionalLight(0xffffff, 2.2);
  key.position.set(2, 2.5, 1.5);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0xbfd4ff, 1.0);
  rim.position.set(1, 0.5, -2);
  scene.add(rim);
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 10);
  const box = new THREE.Box3();
  const ctr = new THREE.Vector3();
  const size = new THREE.Vector3();

  const shoot = (name: string, obj: THREE.Object3D, yaw: number, pitch: number) => {
    scene.add(obj);
    obj.updateMatrixWorld(true);
    box.setFromObject(obj);
    box.getCenter(ctr);
    box.getSize(size);
    // 从右侧略偏上方看过去：枪口朝右
    const dir = new THREE.Vector3(Math.cos(pitch) * Math.cos(yaw), Math.sin(pitch), Math.cos(pitch) * Math.sin(yaw));
    cam.position.copy(ctr).addScaledVector(dir, 3);
    cam.lookAt(ctr);
    const wide = Math.max(size.z, size.x * 0.6) * 0.56;
    const tall = (size.y + size.x * 0.3) * 0.58;
    const ext = Math.max(wide, tall * (W / H), 0.05);
    cam.left = -ext; cam.right = ext; cam.top = ext * (H / W); cam.bottom = -ext * (H / W);
    cam.updateProjectionMatrix();
    r.clear();
    r.render(scene, cam);
    icons.set(name, r.domElement.toDataURL('image/png'));
    scene.remove(obj);
  };

  WEAPONS.forEach((w, id) => {
    const g = buildWorldGun(id).group;
    if (w.kind === 'grenade') shoot(`w${id}`, g, 0.5, 0.15);
    else if (w.kind === 'bomb') shoot(`w${id}`, g, 0.9, 0.6);
    else shoot(`w${id}`, g, 0.12, 0.08);
  });
  for (const k of ['kevlar', 'helmet', 'kit'] as ItemModel[]) shoot(k, buildItemModel(k), k === 'kit' ? 0.1 : 0.35, 0.1);

  env.dispose();
  pmrem.dispose();
  r.dispose();
  r.forceContextLoss();
  return icons;
}
