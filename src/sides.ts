import * as THREE from 'three';

interface Sides {
  one: readonly THREE.Material[];
  two: readonly THREE.Material[] | null;
}
const known = new WeakMap<THREE.Material, Sides>();
const wholes = new WeakMap<THREE.Material, THREE.Material>();

/**
 * What a material is drawn as. What is seen through and has two sides goes in two draws, as with three (`forceSinglePass`
 * says not to): its far side, then its near one over it. Those two are the material itself in everything but the side.
 */
export function sidesOf(material: THREE.Material): readonly THREE.Material[] {
  let s = known.get(material);
  if (!s) known.set(material, (s = { one: [material], two: null }));
  if (!material.transparent || material.side !== THREE.DoubleSide || material.forceSinglePass) return s.one;
  return (s.two ??= [THREE.BackSide, THREE.FrontSide].map((side) => {
    const half = Object.create(material, { side: { value: side, writable: true } }) as THREE.Material;
    wholes.set(half, material);
    return half;
  }));
}

/** The material a side is of (or itself). */
export const wholeOf = (material: THREE.Material): THREE.Material => wholes.get(material) ?? material;
