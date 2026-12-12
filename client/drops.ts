// 地上的武器：位置来自服务器快照，本地做平滑。
import * as THREE from 'three';
import { BOMB } from '../shared/weapons';
import { buildWorldGun } from './guns';

interface Item {
  obj: THREE.Group;
  target: THREE.Vector3;
  weapon: number;
}

export class DropsView {
  private items = new Map<number, Item>();
  private seen = new Set<number>();

  constructor(private scene: THREE.Scene) {}

  /** list: [id, weapon, x, y, z, yaw][] */
  sync(list: number[][]) {
    this.seen.clear();
    for (const [id, weapon, x, y, z, yaw] of list) {
      this.seen.add(id);
      let it = this.items.get(id);
      if (!it) {
        const obj = new THREE.Group();
        const gun = buildWorldGun(weapon).group;
        if (weapon !== BOMB) {
          // 枪侧躺在地上，炸弹平放
          gun.rotation.z = Math.PI / 2;
          gun.position.y = 0.04;
        }
        obj.add(gun);
        obj.position.set(x, y, z);
        obj.rotation.y = yaw;
        this.scene.add(obj);
        it = { obj, target: new THREE.Vector3(x, y, z), weapon };
        this.items.set(id, it);
      }
      it.target.set(x, y, z);
    }
    for (const [id, it] of this.items) {
      if (!this.seen.has(id)) {
        it.obj.removeFromParent();
        this.items.delete(id);
      }
    }
  }

  update(dt: number) {
    const k = 1 - Math.exp(-dt * 20);
    for (const it of this.items.values()) it.obj.position.lerp(it.target, k);
  }

  /** 掉在地上的炸弹的位置（没有则返回 null） */
  bombPos(out: THREE.Vector3): THREE.Vector3 | null {
    for (const it of this.items.values()) if (it.weapon === BOMB) return out.copy(it.obj.position);
    return null;
  }
}
