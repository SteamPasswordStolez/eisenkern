import type * as THREE from 'three';
import { blockOf } from './sceneIndex';
import { settleUnder } from './settled';

/**
 * Says of a child of the scene that nothing under it moves: its world matrices are worked out now, once, and every frame
 * leaves the whole of it alone. Its materials count as finished as well (settled.ts), and the draws of what stands at the
 * origin are taken out of their render bundles without being looked at again.
 *
 * Showing and hiding still work as ever. What is added under it later is placed when it comes. To move something in it
 * after all, call `updateMatrix()` on that, or give it back its `matrixAutoUpdate`; to change a material, set `needsUpdate`
 * on it. A material that is changed without a word is found out within 64 frames.
 */
export function freeze(root: THREE.Object3D): void {
  root.updateMatrixWorld(true);
  root.traverse((o) => {
    o.matrixAutoUpdate = false;
    o.matrixWorldNeedsUpdate = false;
  });
  blockOf(root).still = true;
  settleUnder(root);
}
