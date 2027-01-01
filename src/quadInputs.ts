import * as THREE from 'three';

type Attribute = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

function version(a: Attribute): number {
  return a instanceof THREE.InterleavedBufferAttribute ? a.data.version : a.version;
}

/** Each point or segment becomes one instance of a six-vertex quad. For lines,
 * expose both endpoints to each corner, including custom attributes.
 * Cache the gather for static indexed geometry and refresh dynamic attributes
 * when three marks them dirty. */
export class QuadInputs {
  private readonly cache = new WeakMap<THREE.BufferGeometry, Map<string, {
    src: Attribute; version: number; index: THREE.BufferAttribute | null; indexVersion: number;
    stride: number; input: THREE.InstancedBufferAttribute;
  }>>();

  get(geometry: THREE.BufferGeometry, name: string, stride: number): Attribute | undefined {
    const end = name.startsWith('engineEnd_');
    const attr = geometry.getAttribute(stride ? name.slice(end ? 10 : 12) : name);
    if (!attr || (!stride && !geometry.index)) return attr;
    let attrs = this.cache.get(geometry);
    if (!attrs) this.cache.set(geometry, (attrs = new Map()));
    const index = geometry.index;
    const n = index?.count ?? attr.count;
    const count = stride === 2 ? Math.floor(n / 2) : stride ? Math.max(0, n - 1) : n;
    const old = attrs.get(name);
    const v = version(attr);
    const iv = index?.version ?? 0;
    if (old && old.src === attr && old.version === v && old.index === index && old.indexVersion === iv && old.stride === stride) return old.input;
    const input = old && old.input.count === count && old.input.itemSize === attr.itemSize
      ? old.input : new THREE.InstancedBufferAttribute(new Float32Array(count * attr.itemSize), attr.itemSize);
    for (let i = 0; i < count; i++) {
      const at = i * (stride || 1) + Number(end);
      const src = index ? index.getX(at) : at;
      for (let c = 0; c < attr.itemSize; c++) input.setComponent(i, c, attr.getComponent(src, c));
    }
    input.needsUpdate = true;
    attrs.set(name, { src: attr, version: v, index, indexVersion: iv, stride, input });
    return input;
  }
}
