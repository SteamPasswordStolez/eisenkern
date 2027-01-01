import type * as THREE from 'three';
import type { Resources, VertexSource } from './resources';

type Attribute = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

/** One input of one draw. The shader (including integer/column interpretation)
 * stays fixed for this slot's lifetime. Resolving an edited attribute can
 * upload data without changing the buffer or invalidating the pipeline. */
export class VertexSlot {
  private attr?: Attribute;
  /** Where its numbers lie: the attribute itself, or what it shares with others. */
  private own?: THREE.BufferAttribute | THREE.InterleavedBuffer;
  private array?: THREE.BufferAttribute['array'];
  private version = -1;
  private normalized = false;
  private usage?: THREE.BufferAttribute['usage'];
  private size = 0;
  /** Interleaved: its place in a step of the shared numbers, and how long that is. */
  private offset = 0;
  private stride = 0;
  private source?: VertexSource;

  constructor(private readonly column: number, private readonly integer: boolean) {}

  resolve(resources: Resources, attr: Attribute | undefined, step: GPUVertexStepMode): VertexSource {
    const inter = (attr as THREE.InterleavedBufferAttribute | undefined)?.isInterleavedBufferAttribute ? (attr as THREE.InterleavedBufferAttribute) : undefined;
    const own = inter ? inter.data : (attr as THREE.BufferAttribute | undefined);
    const offset = inter ? inter.offset : 0;
    const stride = inter ? inter.data.stride : 0;
    if (this.source && this.attr === attr && this.source.step === step && (!attr || !own ||
          (this.own === own && this.array === own.array && this.normalized === attr.normalized && this.usage === own.usage &&
            this.size === attr.itemSize && this.offset === offset && this.stride === stride))) {
      if (!own || this.version === own.version) return this.source;
      // Other numbers in the same place (what moves, every frame): they are sent, and all that was worked out holds.
      if (resources.refresh(own, this.source)) {
        this.version = own.version;
        return this.source;
      }
    }

    const src = inter ? resources.vertex(attr, step, 0, this.integer) : resources.vertex(attr, step, Math.max(this.column, 0) * 16, this.integer);
    const source = this.column < 0 || inter ? src : { ...src, format: 'float32x4' as const, stride: 64 };
    this.attr = attr;
    this.own = own;
    this.array = own?.array;
    if (attr && own) {
      this.version = own.version;
      this.normalized = attr.normalized;
      this.usage = own.usage;
      this.size = attr.itemSize;
      this.offset = offset;
      this.stride = stride;
    }
    this.source = source;
    return source;
  }
}
