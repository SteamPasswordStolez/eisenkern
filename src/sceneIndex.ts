import * as THREE from 'three';
import { moved as told } from './changeWatch';

/**
 * The scene laid out flat. Walking the tree of objects from its root in every pass, to ask each node what it is, whether
 * it shows, on which layers and what hangs under it, and once more for the matrices, is a good part of a frame's time,
 * nearly all of it spent finding out again what never changes.
 *
 * So each of the scene's own children has a `Block`: its nodes in the order a walk meets them, each with the place
 * after everything under it, so that a hidden one is stepped over with all that hangs on it. What a node is, its
 * matrices and its layers are held in rows beside it. A second, shorter row holds only what a pass may draw and what
 * stands above that. A block is laid out again when something is added or taken away anywhere under it: three's own
 * `add`, `remove` and `attach` tell (below), and nothing else may touch `children`.
 *
 * Whatever the page changes between frames is read afresh every time: `visible`, layers, matrices, materials.
 */

/** What a node is. */
export const DRAWN = 1;
/** A light. */
export const LAMP = 2;
/** Brings its matrices up to date by itself, and those of everything under it (cameras, skinned meshes). */
export const OWN_WAY = 4;
/** Shows one of its children by distance. */
export const STEPS = 8;
/** One of those children: looked after though hidden, the renderer switches them while drawing. */
export const LEVEL = 16;
/** Many copies in one draw. */
export const MANY = 32;
/** A BatchedMesh. */
export const BATCHED = 64;
/** Its matrices aren't made in three's plain way (a pivot, a class of its own): asked of itself. */
const ODD = 128;

/** Stands for "draws on every layer": lights, every pass needs them. */
export const ALL_LAYERS = -1;

const base = THREE.Object3D.prototype;
const baseWorld = base.updateMatrixWorld;
const baseLocal = base.updateMatrix;

function isMany(o: THREE.Object3D): boolean {
  return (o as THREE.InstancedMesh).isInstancedMesh === true || ((o as THREE.Mesh).geometry as THREE.InstancedBufferGeometry | undefined)?.isInstancedBufferGeometry === true;
}

function kindOf(o: THREE.Object3D): number {
  const r = o as THREE.Mesh & { isLine?: boolean; isPoints?: boolean; isSprite?: boolean };
  return (
    (r.isMesh || r.isLine || r.isPoints || r.isSprite ? DRAWN : 0) |
    ((o as THREE.Light).isLight ? LAMP : 0) |
    (o.updateMatrixWorld !== baseWorld ? OWN_WAY : 0) |
    ((o as THREE.LOD).isLOD ? STEPS : 0) |
    (isMany(o) ? MANY : 0) |
    ((o as THREE.BatchedMesh).isBatchedMesh ? BATCHED : 0) |
    (o.updateMatrix !== baseLocal || !o.matrixWorldAutoUpdate || (o as { pivot?: unknown }).pivot ? ODD : 0)
  );
}

/** What a pass draws, as `Block.look` finds it: the object, what it is, and where a renderer may keep something of its own for it. True: what is under it is seen to. */
export type Visit = (o: THREE.Object3D, kind: number, block: Block, at: number) => unknown;

/** One child of the scene with everything under it. */
export class Block {
  /** Something was added or taken away since it was laid out. */
  stale = true;
  /** Just laid out: matrices that are made once have to be made. */
  private fresh = true;
  /** Nothing in it moves (freeze.ts). */
  still = false;
  /** The layers of what shows in it, as of the last `place` (null: never placed). */
  mask: number | null = null;

  /** Every node, those above before those below; `end`: the place after all that is under it; `up`: its parent's place (-1: the scene). */
  private count = 0;
  private readonly nodes: THREE.Object3D[] = [];
  private end = new Int32Array(0);
  private up = new Int32Array(0);
  private kind = new Uint8Array(0);
  /** Their own matrices follow from `matrixAutoUpdate`; what they are made of, and the numbers of both. */
  private readonly spot: THREE.Vector3[] = [];
  private readonly turn: THREE.Quaternion[] = [];
  private readonly size: THREE.Vector3[] = [];
  private readonly local: number[][] = [];
  private readonly world: number[][] = [];
  private readonly layers: THREE.Layers[] = [];

  /** Only what is drawn, and what stands above it. `kept`: whatever a renderer keeps for it (it stays when the block is laid out again). */
  readonly things: THREE.Object3D[] = [];
  readonly kept: unknown[] = [];
  private past = new Int32Array(0);
  private what = new Uint8Array(0);
  private readonly on: THREE.Layers[] = [];
  /** Its lights, each with all that has to show for it to shine, and what draws many copies. */
  readonly lamps: { light: THREE.Light; under: THREE.Object3D[] }[] = [];
  readonly many: THREE.Object3D[] = [];

  constructor(readonly root: THREE.Object3D) {}

  lay(): void {
    if (!this.stale) return;
    this.stale = false;
    this.fresh = true;
    const had = new Map<THREE.Object3D, unknown>();
    this.things.forEach((o, i) => this.kept[i] !== undefined && had.set(o, this.kept[i]));
    for (const row of [this.nodes, this.spot, this.turn, this.size, this.local, this.world, this.layers, this.things, this.kept, this.on, this.lamps, this.many]) row.length = 0;
    const end: number[] = [];
    const up: number[] = [];
    const kind: number[] = [];
    const past: number[] = [];
    const what: number[] = [];
    const above: THREE.Object3D[] = [];
    /** Returns whether anything is drawn there. */
    const take = (o: THREE.Object3D, parent: number, level: number): boolean => {
      const i = this.nodes.length;
      const k = kindOf(o) | level;
      this.nodes.push(o);
      this.spot.push(o.position);
      this.turn.push(o.quaternion);
      this.size.push(o.scale);
      this.local.push(o.matrix.elements);
      this.world.push(o.matrixWorld.elements);
      this.layers.push(o.layers);
      up.push(parent);
      kind.push(k);
      end.push(0);
      if (k & LAMP) this.lamps.push({ light: o as THREE.Light, under: above.slice() });
      if (k & MANY) this.many.push(o);
      const t = this.things.length;
      this.things.push(o);
      this.on.push(o.layers);
      what.push(k);
      past.push(0);
      let any = (k & (DRAWN | STEPS)) !== 0;
      above.push(o);
      for (const c of o.children) any = take(c, i, k & STEPS ? LEVEL : 0) || any;
      above.pop();
      end[i] = this.nodes.length;
      if (any) past[t] = this.things.length;
      // Nothing under it either: whatever was put down since is gone too.
      else this.things.length = this.on.length = what.length = past.length = t;
      return any;
    };
    take(this.root, -1, 0);
    this.count = this.nodes.length;
    this.end = Int32Array.from(end);
    this.up = Int32Array.from(up);
    this.kind = Uint8Array.from(kind);
    this.past = Int32Array.from(past);
    this.what = Uint8Array.from(what);
    for (const o of this.things) this.kept.push(had.get(o));
  }

  /** Brings the matrices of what shows up to date, as three does from the root down. `moved`: the scene itself has. */
  place(scene: number[], moved: boolean): void {
    if (this.still) {
      if (this.fresh || moved) {
        this.settle(scene);
        told.n++;
      }
      this.fresh = false;
      const mask = this.asLeft();
      if (mask !== null) {
        this.mask = mask;
        return;
      }
    }
    this.fresh = false;
    const { nodes, end, up, kind, spot, turn, size, local, world, layers, count, still } = this;
    /** Under something that stands: whether any of it is elsewhere than it was. (What is added there later brings its own matrices up to date every time.) */
    let other = false;
    let mask = 0;
    /** Up to here three's own way has seen to them. */
    let done = 0;
    for (let i = 0; i < count; ) {
      const o = nodes[i]!;
      const k = kind[i]!;
      if (!o.visible && !(k & LEVEL)) {
        // It catches up when it shows again.
        if (i >= done && !o.matrixWorldNeedsUpdate) o.matrixWorldNeedsUpdate = true;
        i = end[i]!;
        continue;
      }
      if (i >= done) {
        const p = up[i]!;
        if (still) was.set(world[i]!);
        if (k & OWN_WAY) {
          o.updateMatrixWorld(true);
          done = end[i]!;
          other = still;
        } else if (k & ODD) {
          if (o.matrixAutoUpdate) o.updateMatrix();
          if (o.matrixWorldAutoUpdate) multiply(world[i]!, p < 0 ? scene : world[p]!, local[i]!);
          o.matrixWorldNeedsUpdate = false;
        } else {
          if (o.matrixAutoUpdate) compose(local[i]!, spot[i]!, turn[i]!, size[i]!);
          multiply(world[i]!, p < 0 ? scene : world[p]!, local[i]!);
          if (o.matrixWorldNeedsUpdate) o.matrixWorldNeedsUpdate = false;
        }
        for (let n = 0; still && !other && n < 16; n++) other = was[n] !== world[i]![n];
      }
      if (k & DRAWN) mask |= layers[i]!.mask;
      else if (k & LAMP) mask = ALL_LAYERS;
      i++;
    }
    this.mask = mask;
    if (other) told.n++;
  }

  /** Everything in it, hidden or not. */
  private settle(scene: number[]): void {
    const { nodes, end, up, kind, spot, turn, size, local, world, count } = this;
    for (let i = 0; i < count; ) {
      const o = nodes[i]!;
      const k = kind[i]!;
      if (k & OWN_WAY) {
        o.updateMatrixWorld(true);
        i = end[i]!;
        continue;
      }
      if (o.matrixAutoUpdate) {
        if (k & ODD) o.updateMatrix();
        else compose(local[i]!, spot[i]!, turn[i]!, size[i]!);
      }
      const p = up[i]!;
      if (!(k & ODD) || o.matrixWorldAutoUpdate) multiply(world[i]!, p < 0 ? scene : world[p]!, local[i]!);
      o.matrixWorldNeedsUpdate = false;
      i++;
    }
  }

  /** The layers of what shows, if nothing here asks for its matrix; else null. */
  private asLeft(): number | null {
    const { nodes, end, kind, layers, count } = this;
    let mask = 0;
    for (let i = 0; i < count; ) {
      const o = nodes[i]!;
      const k = kind[i]!;
      if (!o.visible && !(k & LEVEL)) {
        i = end[i]!;
        continue;
      }
      if (o.matrixAutoUpdate || o.matrixWorldNeedsUpdate) return null;
      if (k & DRAWN) mask |= layers[i]!.mask;
      else if (k & LAMP) mask = ALL_LAYERS;
      i++;
    }
    return mask;
  }

  /** Every mesh, line, points and sprite that shows and is on one of the layers of `mask`; of `casters`, those that cast a shadow. `eye` picks the levels on the way. */
  look(mask: number, casters: boolean, eye: THREE.Camera | null, visit: Visit): void {
    const { things, past, what, on } = this;
    for (let i = 0; i < things.length; ) {
      const o = things[i]!;
      if (!o.visible) {
        i = past[i]!;
        continue;
      }
      const k = what[i]!;
      if (k & STEPS && eye && (o as THREE.LOD).autoUpdate) (o as THREE.LOD).update(eye);
      if (k & DRAWN && (on[i]!.mask & mask) !== 0 && (!casters || o.castShadow) && visit(o, k, this, i) === true) i = past[i]!;
      else i++;
    }
  }
}

/** A matrix as it was before it was made again. */
const was = new Float64Array(16);

/** A block a root, for as long as the root lives: it may leave the scene and come back. */
const BLOCKS = new WeakMap<THREE.Object3D, Block>();
const INDEXES = new WeakMap<THREE.Object3D, SceneIndex>();

export function blockOf(root: THREE.Object3D): Block {
  let b = BLOCKS.get(root);
  if (!b) BLOCKS.set(root, (b = new Block(root)));
  return b;
}

export class SceneIndex {
  /** Something was added or taken away since `order` was last asked for. */
  stale = true;
  private readonly blocks: Block[] = [];
  /** Those with lights in them. */
  private readonly lit: Block[] = [];

  constructor(readonly scene: THREE.Scene) {}

  /** The scene's children in their order, laid out. */
  get order(): readonly Block[] {
    if (this.stale) {
      this.stale = false;
      this.blocks.length = this.lit.length = 0;
      for (const o of this.scene.children) {
        const b = blockOf(o);
        b.lay();
        this.blocks.push(b);
        if (b.lamps.length) this.lit.push(b);
      }
    }
    return this.blocks;
  }

  /** Brings the matrices of what shows up to date. */
  place(): void {
    const { scene, order } = this;
    if (scene.matrixAutoUpdate) scene.updateMatrix();
    // The scene's own is asked for by its numbers: `updateMatrix` always says it needs an update, and taking its word
    // for it would do everything that never moves over again in every frame.
    const moved = !scene.matrixWorld.equals(scene.matrix);
    if (moved) scene.matrixWorld.copy(scene.matrix);
    scene.matrixWorldNeedsUpdate = false;
    const world = scene.matrixWorld.elements;
    for (let i = 0; i < order.length; i++) {
      const b = order[i]!;
      if (b.root.visible) b.place(world, moved);
      else {
        if (!b.root.matrixWorldNeedsUpdate) b.root.matrixWorldNeedsUpdate = true;
        b.mask = 0;
      }
    }
  }

  look(mask: number, casters: boolean, eye: THREE.Camera | null, visit: Visit): void {
    const { order } = this;
    for (let i = 0; i < order.length; i++) if (order[i]!.root.visible) order[i]!.look(mask, casters, eye, visit);
  }

  /** The lights that shine on any of `layers`, in the scene's order. */
  lights(layers: THREE.Layers, into: THREE.Light[]): void {
    if (!this.scene.visible) return;
    if (this.stale) void this.order;
    for (const b of this.lit) for (const { light, under } of b.lamps) if (light.visible && light.layers.test(layers) && shows(under)) into.push(light);
  }
}

const shows = (all: readonly THREE.Object3D[]): boolean => {
  for (let i = 0; i < all.length; i++) if (!all[i]!.visible) return false;
  return true;
};

/** The index of a scene, made when it is first asked for. */
export function sceneIndex(scene: THREE.Scene): SceneIndex {
  let x = INDEXES.get(scene);
  if (!x) INDEXES.set(scene, (x = new SceneIndex(scene)));
  return x;
}

/** Something was added to or taken from `parent`: the block it is in is laid out again when next asked for. */
function changed(parent: THREE.Object3D): void {
  let top = parent;
  let root: THREE.Object3D | null = null;
  while (top.parent) {
    root = top;
    top = top.parent;
  }
  // `top` may be a root that is out of the scene just now.
  for (const o of [root, top]) {
    const b = o && BLOCKS.get(o);
    if (b) b.stale = true;
  }
  const index = INDEXES.get(top);
  if (index) index.stale = true;
}

/** three's own, and then the word that something has changed. */
function telling(name: 'add' | 'remove' | 'attach'): void {
  const own = base[name] as (this: THREE.Object3D, ...objects: THREE.Object3D[]) => THREE.Object3D;
  (base as unknown as Record<string, unknown>)[name] = function (this: THREE.Object3D, ...objects: THREE.Object3D[]) {
    own.apply(this, objects);
    changed(this);
    return this;
  };
}
telling('add');
telling('remove');
telling('attach');

// three's Matrix4.compose and multiplyMatrices, sum by sum, on the bare numbers.

function compose(te: number[], p: THREE.Vector3, q: THREE.Quaternion, s: THREE.Vector3): void {
  const x = q.x, y = q.y, z = q.z, w = q.w;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  const sx = s.x, sy = s.y, sz = s.z;
  te[0] = (1 - (yy + zz)) * sx;
  te[1] = (xy + wz) * sx;
  te[2] = (xz - wy) * sx;
  te[3] = 0;
  te[4] = (xy - wz) * sy;
  te[5] = (1 - (xx + zz)) * sy;
  te[6] = (yz + wx) * sy;
  te[7] = 0;
  te[8] = (xz + wy) * sz;
  te[9] = (yz - wx) * sz;
  te[10] = (1 - (xx + yy)) * sz;
  te[11] = 0;
  te[12] = p.x;
  te[13] = p.y;
  te[14] = p.z;
  te[15] = 1;
}

function multiply(te: number[], ae: number[], be: number[]): void {
  const a11 = ae[0]!, a12 = ae[4]!, a13 = ae[8]!, a14 = ae[12]!;
  const a21 = ae[1]!, a22 = ae[5]!, a23 = ae[9]!, a24 = ae[13]!;
  const a31 = ae[2]!, a32 = ae[6]!, a33 = ae[10]!, a34 = ae[14]!;
  const a41 = ae[3]!, a42 = ae[7]!, a43 = ae[11]!, a44 = ae[15]!;
  const b11 = be[0]!, b12 = be[4]!, b13 = be[8]!, b14 = be[12]!;
  const b21 = be[1]!, b22 = be[5]!, b23 = be[9]!, b24 = be[13]!;
  const b31 = be[2]!, b32 = be[6]!, b33 = be[10]!, b34 = be[14]!;
  const b41 = be[3]!, b42 = be[7]!, b43 = be[11]!, b44 = be[15]!;
  te[0] = a11 * b11 + a12 * b21 + a13 * b31 + a14 * b41;
  te[4] = a11 * b12 + a12 * b22 + a13 * b32 + a14 * b42;
  te[8] = a11 * b13 + a12 * b23 + a13 * b33 + a14 * b43;
  te[12] = a11 * b14 + a12 * b24 + a13 * b34 + a14 * b44;
  te[1] = a21 * b11 + a22 * b21 + a23 * b31 + a24 * b41;
  te[5] = a21 * b12 + a22 * b22 + a23 * b32 + a24 * b42;
  te[9] = a21 * b13 + a22 * b23 + a23 * b33 + a24 * b43;
  te[13] = a21 * b14 + a22 * b24 + a23 * b34 + a24 * b44;
  te[2] = a31 * b11 + a32 * b21 + a33 * b31 + a34 * b41;
  te[6] = a31 * b12 + a32 * b22 + a33 * b32 + a34 * b42;
  te[10] = a31 * b13 + a32 * b23 + a33 * b33 + a34 * b43;
  te[14] = a31 * b14 + a32 * b24 + a33 * b34 + a34 * b44;
  te[3] = a41 * b11 + a42 * b21 + a43 * b31 + a44 * b41;
  te[7] = a41 * b12 + a42 * b22 + a43 * b32 + a44 * b42;
  te[11] = a41 * b13 + a42 * b23 + a43 * b33 + a44 * b43;
  te[15] = a41 * b14 + a42 * b24 + a43 * b34 + a44 * b44;
}
