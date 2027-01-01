/**
 * The render pipelines, each found by what it is (`pipelineKey`: its shaders' fingerprint and every state it was made for).
 *
 * Turning a shader into a pipeline is the browser's and the driver's work, on other threads than the page's, and takes up
 * to a second each. So whatever can be known ahead is asked for ahead (`ready`), all side by side. A pipeline made by its
 * first draw instead holds up the picture until it is there.
 */

/** What a pipeline is made from. */
export interface PipelineShape {
  buffers: GPUVertexBufferLayout[];
  targets: GPUColorTargetState[];
  primitive: GPUPrimitiveState;
  depthStencil?: GPUDepthStencilState;
  multisample?: GPUMultisampleState;
}

interface Wanted extends PipelineShape {
  vertex: string;
  fragment: string;
  entries: GPUBindGroupLayoutEntry[];
}

/** A text's fingerprint (two 32-bit hashes, cyrb53's mixing). */
export function fingerprintOf(...texts: string[]): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (const s of texts) {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      a = Math.imul(a ^ c, 2654435761);
      b = Math.imul(b ^ c, 1597334677);
    }
    a = Math.imul(a ^ s.length, 2246822507);
    b = Math.imul(b ^ s.length, 3266489909);
  }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}

export class PipelineStore {
  readonly pipelines = new Map<string, GPURenderPipeline>();
  /** On their way: asked for, not there yet (settled either way, they leave). */
  private readonly pending = new Map<string, Promise<void>>();
  /** Of those, the ones not handed to the browser yet. */
  private line: { wanted: Wanted; go: () => void }[] = [];
  private readonly modules = new Map<string, GPUShaderModule>();
  /** Asked for in the background, in vain. */
  private readonly refused = new Set<string>();

  constructor(private readonly device: GPUDevice) {}

  /** A shader's module, one for each text. */
  private module(code: string): GPUShaderModule {
    let m = this.modules.get(code);
    if (!m) this.modules.set(code, (m = this.device.createShaderModule({ code })));
    return m;
  }

  private descriptor(w: Wanted): GPURenderPipelineDescriptor {
    return {
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.device.createBindGroupLayout({ entries: w.entries })] }),
      vertex: { module: this.module(w.vertex), entryPoint: 'main', buffers: w.buffers },
      fragment: { module: this.module(w.fragment), entryPoint: 'main', targets: w.targets },
      primitive: w.primitive,
      depthStencil: w.depthStencil,
      multisample: w.multisample,
    };
  }

  /**
   * The pipeline for `key`, to draw with now: there already, or made here and now (`wait` false: asked for in the
   * background instead, null until it is there).
   */
  get(key: string, make: () => Wanted, wait = true): GPURenderPipeline | null {
    const have = this.pipelines.get(key);
    if (have) return have;
    if (!wait) {
      this.ask(key, make);
      return null;
    }
    const pipe = this.device.createRenderPipeline(this.descriptor(make()));
    this.pipelines.set(key, pipe);
    return pipe;
  }

  /** Has the pipeline made in the background, unless it is there or on its way. */
  private ask(key: string, make: () => Wanted): void {
    // (What the device won't have, it won't have next time either: made where the draw can't wait, with its error.)
    if (this.pending.has(key) || this.refused.has(key)) return;
    const wanted = make();
    // What one task asks for goes together.
    if (!this.line.length) queueMicrotask(() => this.hand());
    this.pending.set(
      key,
      new Promise<void>((go) => this.line.push({ wanted, go }))
        .then(() => this.device.createRenderPipelineAsync(this.descriptor(wanted)))
        .then(
          (pipe) => void (this.pipelines.has(key) || this.pipelines.set(key, pipe)),
          () => void this.refused.add(key),
        )
        .finally(() => this.pending.delete(key)),
    );
  }

  /**
   * Hands over what was asked for: all the shaders first, then the pipelines. A shader is read on the one thread through
   * which everything the browser shows goes; a pipeline is made beside it, on all the processors. Shaders read among those
   * would wait for them.
   */
  private hand(): void {
    const { line } = this;
    this.line = [];
    for (const { wanted } of line) {
      this.module(wanted.vertex);
      this.module(wanted.fragment);
    }
    for (const { go } of line) go();
  }

  /** Resolves when nothing asked for is still being made. */
  async settled(): Promise<void> {
    while (this.pending.size) await Promise.all(this.pending.values());
  }
}
