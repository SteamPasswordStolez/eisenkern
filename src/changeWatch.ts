/**
 * What three's objects say about their changes, kept as it is said. An attribute, an index and a texture announce a
 * change by `needsUpdate`, a geometry by its own methods; three finds out by comparing each one's version before every
 * draw. In a large scene that is a thousand textures and as many attributes looked at in every frame, to find the dozen
 * that have moved, each a trip to memory that has nothing else to give.
 *
 * So the announcement itself is heard, and passed on to those it concerns: a geometry somebody watches has a count of
 * the changes to anything it is made of, a material one of the changes to its textures. What still stands is seen from
 * one number. (One count for all textures would not do: some texture changes in every frame.)
 */
import * as THREE from 'three';

/** A count of changes. Small and on its own, so that what tells holds on to nothing else of those it tells. */
export interface Stamp {
  n: number;
  /** Another count that moves with it. */
  also?: Stamp;
}

/**
 * Moves with anything the draws of what stands are made of (engine.ts `Standing`: their stamps are told to pass it on), and
 * with every material that asks to be made anew. While it stays, none of those draws has to be looked at.
 */
export const moved: Stamp = { n: 0 };

const STAMPS = Symbol('stamps');
type Source = { [STAMPS]?: Set<Stamp> };

const geometries = new WeakMap<THREE.BufferGeometry, Stamp>();

function step(s: Stamp): void {
  s.n++;
  if (s.also) s.also.n++;
}
function tell(this: Source): void {
  const stamps = this[STAMPS];
  if (stamps) for (const s of stamps) step(s);
}
function listen(source: Source, stamp: Stamp): void {
  (source[STAMPS] ??= new Set()).add(stamp);
}

/** The geometry's count: which attributes and index it has, and what is in those `watchAttribute` was told of. */
export function geometryStamp(geometry: THREE.BufferGeometry): Stamp {
  install();
  let s = geometries.get(geometry);
  if (!s) geometries.set(geometry, (s = { n: 0 }));
  return s;
}

/** From now on a change of the attribute (or index) moves the geometry's count. */
export function watchAttribute(attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | null | undefined, stamp: Stamp): void {
  if (!attribute) return;
  listen(((attribute as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute ? (attribute as THREE.InterleavedBufferAttribute).data : attribute) as Source, stamp);
}

/** From now on a change of the texture (its picture, or how it wants to be sampled: three's `needsUpdate`) moves `stamp`. */
export function watchTexture(texture: THREE.Texture, stamp: Stamp): void {
  install();
  listen(texture as Source, stamp);
}

let installed = false;
function install(): void {
  if (installed) return;
  installed = true;
  for (const proto of [THREE.BufferAttribute.prototype, THREE.InterleavedBuffer.prototype, THREE.Texture.prototype] as object[]) {
    const { set } = Object.getOwnPropertyDescriptor(proto, 'needsUpdate')!;
    Object.defineProperty(proto, 'needsUpdate', {
      configurable: true,
      set(value: boolean) {
        set!.call(this, value);
        if (value === true) tell.call(this as Source);
      },
    });
  }
  const { set } = Object.getOwnPropertyDescriptor(THREE.Material.prototype, 'needsUpdate')!;
  Object.defineProperty(THREE.Material.prototype, 'needsUpdate', {
    configurable: true,
    set(value: boolean) {
      set!.call(this, value);
      if (value === true) moved.n++;
    },
  });
  const g = THREE.BufferGeometry.prototype;
  for (const name of ['setAttribute', 'deleteAttribute', 'setIndex'] as const) {
    const own = g[name] as (...a: unknown[]) => unknown;
    (g as unknown as Record<string, unknown>)[name] = function (this: THREE.BufferGeometry, ...a: unknown[]) {
      const s = geometries.get(this);
      if (s) step(s);
      return own.apply(this, a);
    };
  }
  // How much of it is drawn: read anew by every draw but those of what stands.
  const range = g.setDrawRange;
  g.setDrawRange = function (start, count) {
    const s = geometries.get(this);
    if (s?.also && (start !== this.drawRange.start || count !== this.drawRange.count)) s.also.n++;
    return range.call(this, start, count);
  };
}
