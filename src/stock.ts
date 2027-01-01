import type * as THREE from 'three';
import { wholeOf } from './sides';

/** A thing to draw: one for each object, geometry, material and group, the same one in every pass and frame. */
export interface Draw {
  object: THREE.Object3D;
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  /** The material as the page has it (sides.ts). */
  whole: THREE.Material;
  group: { start: number; count: number; materialIndex?: number } | null;
  /** As the pass at hand sees it. */
  z: number;
  renderOrder: number;
  /** The `renderOrder` of the THREE.Group it is in. */
  groupOrder: number;
  /** A batch culled on the GPU. */
  gpu: boolean;
  /** Its place in the scene's order in this frame: which of two goes first where the rest is the same. */
  turn: number;
  /** The last pass that listed it (engine.ts `reorder`). */
  seen: number;
  /** Under something that never moves (freeze.ts). */
  still: boolean;
  /** What it keeps in each kind of pass, by the kind's number (the engine's own; null: made anew for every frame). */
  states: unknown[] | null;
  /** The same for what stands (engine.ts `Standing`). */
  standing: unknown[] | null;
  /** Of what stands: until which frame its row is known, as of which change (changeWatch.ts `moved`), where the row's numbers are kept (-1: nowhere yet), and its layers. */
  known: number;
  knownAt: number;
  place: number;
  layers: number;
}

/** (Every one with all of its fields from the start: one kind of object to the browser's compiler, hundreds are asked in every frame.) */
export const drawing = (object: THREE.Object3D, geometry: THREE.BufferGeometry, material: THREE.Material, group: Draw['group'], states: unknown[] | null = null): Draw =>
  ({ object, geometry, material, whole: wholeOf(material), group, z: 0, renderOrder: 0, groupOrder: 0, gpu: false, turn: 0, seen: 0, still: false, states, standing: null, known: 0, knownAt: 0, place: -1, layers: 0 });

/** Numbers a row of `Stock.at`. */
export const ROW = 8;

/**
 * What shows of a scene in one frame, in rows for all its passes. The objects lie all over the memory and each has to
 * be asked a dozen things. They are asked once, before the first pass, and each view then runs over bare numbers: flat
 * arrays in place of a tree, as Frostbite culls ("Culling the Battlefield", DICE, GDC 2011), filled in a step of their
 * own that takes over what the page has changed (the "extract" of Destiny's renderer, Bungie, GDC 2015).
 */
export class Stock {
  /** The engine's frame it was taken in. */
  frame = -1;
  count = 0;
  readonly draws: Draw[] = [];
  /** The object's layers, and whether it casts a shadow. */
  layers = new Int32Array(256);
  casts = new Uint8Array(256);
  /** A ball round it (x, y, z, and minus its radius; minus infinity: never out of view), then the place it is sorted by (x, y, z, 1). */
  at = new Float64Array(256 * ROW);

  begin(frame: number): void {
    this.frame = frame;
    this.count = 0;
  }

  /** The next row, for the caller to fill in `at` from the place returned on. */
  add(draw: Draw, layers: number, casts: boolean): number {
    const i = this.count++;
    if (i === this.layers.length) {
      const more = <T extends Int32Array | Uint8Array | Float64Array>(a: T): T => {
        const b = new (a.constructor as new (n: number) => T)(a.length * 2);
        b.set(a as never);
        return b;
      };
      this.layers = more(this.layers);
      this.casts = more(this.casts);
      this.at = more(this.at);
    }
    this.draws[i] = draw;
    this.layers[i] = layers;
    this.casts[i] = casts ? 1 : 0;
    return i * ROW;
  }

  /** Nothing dropped from the scene is held on to. */
  end(): void {
    this.draws.length = this.count;
  }
}
