import * as THREE from 'three';

type Attribute = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

function version(a: Attribute): number {
  return a instanceof THREE.InterleavedBufferAttribute ? a.data.version : a.version;
}

/** What of a shape is drawn: from this corner on to before that one, and whether the last is joined to the first again. */
interface Stretch {
  from: number;
  to: number;
}

interface Gathered {
  src: Attribute;
  version: number;
  index: THREE.BufferAttribute | null;
  indexVersion: number;
  stride: number;
  input: THREE.InstancedBufferAttribute;
}

/**
 * Each point or segment becomes one instance of a six-vertex quad. For lines, both endpoints are exposed to each corner,
 * custom attributes included. The gather is kept for what doesn't change and refreshed when three marks an attribute dirty.
 *
 * `loop`: a closed line (THREE.LineLoop). Its last piece leads from the last corner drawn back to the first one drawn, so it
 * is gathered for just the stretch that is drawn, and its pieces are counted from there on.
 */
export class QuadInputs {
  private readonly cache = new WeakMap<THREE.BufferGeometry, Map<string, Gathered>>();

  get(geometry: THREE.BufferGeometry, name: string, stride: number, loop: Stretch | null = null): Attribute | undefined {
    const end = name.startsWith('engineEnd_');
    const attr = geometry.getAttribute(stride ? name.slice(end ? 10 : 12) : name);
    if (!attr || (!stride && !geometry.index)) return attr;
    let attrs = this.cache.get(geometry);
    if (!attrs) this.cache.set(geometry, (attrs = new Map()));
    const { index } = geometry;
    const n = index?.count ?? attr.count;
    const around = loop ? Math.max(0, Math.min(n, loop.to) - loop.from) : 0;
    const count = loop ? around : stride === 2 ? Math.floor(n / 2) : stride ? Math.max(0, n - 1) : n;
    const key = loop ? `${name}|${loop.from}|${loop.to}` : name;
    const old = attrs.get(key);
    const v = version(attr);
    const iv = index?.version ?? 0;
    if (old && old.src === attr && old.version === v && old.index === index && old.indexVersion === iv && old.stride === stride) return old.input;
    const input = old && old.input.count === count && old.input.itemSize === attr.itemSize
      ? old.input : new THREE.InstancedBufferAttribute(new Float32Array(count * attr.itemSize), attr.itemSize);
    for (let i = 0; i < count; i++) {
      const at = loop ? loop.from + ((i + Number(end)) % around) : i * (stride || 1) + Number(end);
      const src = index ? index.getX(at) : at;
      for (let c = 0; c < attr.itemSize; c++) input.setComponent(i, c, attr.getComponent(src, c));
    }
    input.needsUpdate = true;
    // (A page that draws another stretch in every frame: the oldest go.)
    if (attrs.size >= 64) for (const k of [...attrs.keys()].slice(0, 32)) attrs.delete(k);
    attrs.set(key, { src: attr, version: v, index, indexVersion: iv, stride, input });
    return input;
  }
}
