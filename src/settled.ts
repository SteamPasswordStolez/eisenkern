import type * as THREE from 'three';

/**
 * What is finished when it is first drawn. three's materials are plain objects anybody may write to at any time, so
 * whoever draws with one and wants to know whether it is still the same has to read all of it: ten numbers, five
 * pictures' places and a dozen uniforms each, lying all over the memory, to find in nearly every frame that none has
 * changed.
 *
 * Most materials never change once they are made. Where that is so it can be said here (`freeze` says it of everything
 * under an object), and the engine takes its word for it: what lies in the graphics card's memory stays. (Unity calls
 * such a thing static, Unreal's mobility is "Static": its draw commands are built once and thrown away only when somebody
 * says so, "Mesh Drawing Pipeline", 4.22.)
 *
 * To change one after all: `needsUpdate = true` on it as ever, or `unsettle` it first. One that is changed without a
 * word is found out: each is looked through once in CHECK frames, and taken off the list for good if it is another.
 */
const finished = new WeakSet<object>();

/** Every settled thing is looked through all the same once in so many frames. */
export const CHECK = 64;

/** The material itself: its colours, numbers, pictures and how they lie. What a shader patch brings (`uniforms`) is asked for as ever, unless that is settled too. */
export function settle<T extends THREE.Material>(material: T): T {
  finished.add(material);
  return material;
}

/** Uniforms whose value never changes, nor what is in it. Returns them, to be handed on. */
export function settleValues<T extends Record<string, { value: unknown }>>(uniforms: T): T {
  for (const u of Object.values(uniforms)) finished.add(u);
  return uniforms;
}

/** All materials under `root`. */
export function settleUnder(root: THREE.Object3D): void {
  root.traverse((o) => {
    const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
    for (const one of Array.isArray(m) ? m : m ? [m] : []) settle(one);
  });
}

export const settled = (x: object): boolean => finished.has(x);

export function unsettle(x: object): void {
  finished.delete(x);
}
