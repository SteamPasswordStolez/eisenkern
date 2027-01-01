/**
 * three's geometry and textures as WebGPU buffers and textures, kept per object and refreshed when three's `version`
 * moves. Textures follow WebGL's addressing (row 0 is the image's bottom row, as three uploads with flipY), so translated
 * shaders sample them as before.
 */
import * as THREE from 'three';
import { BufferBlocks } from './bufferBlocks';

type Attr = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

export interface VertexSource {
  buffer: GPUBuffer;
  /** Where in it its attribute's numbers begin and end: others may lie before and behind them (bufferBlocks.ts). */
  home: number;
  end: number;
  offset: number;
  stride: number;
  format: GPUVertexFormat;
  step: GPUVertexStepMode;
}

/** Where a geometry's index lies (without `offset` and `size`: all of the buffer). */
export interface IndexSource {
  buffer: GPUBuffer;
  format: GPUIndexFormat;
  offset?: number;
  size?: number;
}

export interface TextureBinding {
  view: GPUTextureView;
  /** Whether a filtering sampler may read it. */
  filterable: boolean;
  kind: 'float' | 'depth' | 'uint' | 'sint';
}

/** An attribute's own word on which part of it was written since the last upload (elements). */
interface Changed {
  updateRanges: { start: number; count: number }[];
  clearUpdateRanges(): void;
  onUploadCallback?(): void;
  usage?: THREE.Usage;
}

interface BufState {
  buffer: GPUBuffer;
  /** Where in it (0 in one of its own), and whether it is a stretch among others. */
  at: number;
  shared: boolean;
  version: number;
  size: number;
  /** What it was last sent from, byte by byte: a view of its own for every upload is one more thing to clear away. */
  bytes: Uint8Array<ArrayBuffer> | null;
}

interface TexState {
  texture: GPUTexture;
  binding: TextureBinding;
  version: number;
  dim?: GPUTextureViewDimension;
  /** Of a table of numbers sent for the second time: what the queue is told, for all the times to come. */
  again?: Again;
}

/**
 * Bones and instances' places: tables sent in every frame. A view handed to the card is held by the browser until the page's next
 * large collection, so a new one every time would be one more thing for that to clear away.
 */
interface Again {
  data: ArrayBufferView;
  format: THREE.AnyPixelFormat;
  type: THREE.TextureDataType;
  height: number;
  to: GPUTexelCopyTextureInfo;
  bytes: Uint8Array<ArrayBuffer>;
  layout: { bytesPerRow: number; rowsPerImage: number };
  size: [width: number, rows: number, layers: number];
}

const FLOAT32_FORMATS = new Set<GPUTextureFormat>(['r32float', 'rg32float', 'rgba32float']);

/** Room for a render target's pixels. */
const pixelsFor = (tex: THREE.Texture, w: number, h: number): Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer> | Float32Array<ArrayBuffer> =>
  new (tex.type === THREE.HalfFloatType ? Uint16Array : tex.type === THREE.FloatType ? Float32Array : Uint8Array)(w * h * 4);

/** Buffers from this size (bytes) are mapped as they are made. */
const MAPPED_FROM = 1 << 16;

export class Resources {
  private readonly buffers = new WeakMap<object, BufState>();
  /** While loading: what is put on the card now stays, and shares large buffers. */
  shares = false;
  private readonly corners: BufferBlocks;
  private readonly indices: BufferBlocks;
  private readonly converted = new WeakMap<object, { data: Float32Array; version: number }>();
  private readonly textures = new WeakMap<THREE.Texture, TexState>();
  private readonly samplers = new Map<string, GPUSampler>();
  private readonly dummies = new Map<string, TextureBinding>();
  private readonly zero: GPUBuffer;
  private mipPipelines = new Map<GPUTextureFormat, GPURenderPipeline>();
  private mipSampler: GPUSampler;

  constructor(
    readonly device: GPUDevice,
    /** three's WebGL renderer: render-target textures (PMREM skies) are read back from it once. */
    private readonly gl: THREE.WebGLRenderer,
    private readonly float32Filterable: boolean,
  ) {
    this.corners = new BufferBlocks(device, GPUBufferUsage.VERTEX);
    this.indices = new BufferBlocks(device, GPUBufferUsage.INDEX);
    this.zero = device.createBuffer({ size: 64, usage: GPUBufferUsage.VERTEX, mappedAtCreation: true });
    this.zero.unmap();
    this.mipSampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear' });
  }

  /** Before commands that read from any buffer are handed over: those still open to the page are closed. */
  settle(): void {
    this.corners.close();
    this.indices.close();
  }

  /**
   * A buffer holding `src` (a typed array), or its stretch of one, re-uploaded when `version` changes: only the part `changed`
   * says was written, where it says so (three's `updateRanges`).
   */
  private buffer(key: object, src: ArrayBufferView, version: number, usage: number, changed?: Changed): BufState {
    const size = Math.max(16, Math.ceil(src.byteLength / 4) * 4);
    let st = this.buffers.get(key);
    const first = !st || st.size < size;
    if (!st || st.size < size) {
      if (st && !st.shared) st.buffer.destroy();
      // (What says that it changes has one of its own.)
      const stays = this.shares && (changed?.usage ?? THREE.StaticDrawUsage) === THREE.StaticDrawUsage;
      const place = stays ? (usage === GPUBufferUsage.INDEX ? this.indices : this.corners).take(size) : null;
      // A big one is written where it is made: writeBuffer hands it over piece by piece and waits for the GPU's
      // process to take each.
      const mapped = !place && src.byteLength >= MAPPED_FROM;
      st = { buffer: place?.buffer ?? this.device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST, mappedAtCreation: mapped }), at: place?.at ?? 0, shared: !!place, version: -1, size, bytes: null };
      if (mapped || place?.open) {
        (place?.open ?? new Uint8Array(st.buffer.getMappedRange())).set(new Uint8Array(src.buffer, src.byteOffset, src.byteLength), st.at);
        if (mapped) st.buffer.unmap();
        st.version = version;
        if (changed?.updateRanges.length) changed.clearUpdateRanges();
      }
      this.buffers.set(key, st);
    }
    if (st.version !== version) {
      // (Changed before anything was drawn with it, it may lie in one that is open to the page: nothing can be sent there.)
      if (st.shared) (usage === GPUBufferUsage.INDEX ? this.indices : this.corners).close(st.buffer);
      let { bytes } = st;
      if (bytes?.buffer !== src.buffer || bytes.byteOffset !== src.byteOffset || bytes.byteLength !== src.byteLength) {
        bytes = new Uint8Array(src.buffer as ArrayBuffer, src.byteOffset, src.byteLength);
        // (Sent for the second time: likely for a third.)
        if (st.version >= 0) st.bytes = bytes;
      }
      if (bytes.byteLength % 4 === 0) {
        const parts = st.version >= 0 ? changed?.updateRanges : null;
        if (parts?.length) {
          const unit = (src as unknown as { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT;
          for (const [first, last] of parts.length > 8 ? [spanOf(parts)] : parts.map((r) => [r.start, r.start + r.count] as const)) {
            const from = Math.floor((first * unit) / 4) * 4;
            const to = Math.min(bytes.byteLength, Math.ceil((last * unit) / 4) * 4);
            if (to > from) this.device.queue.writeBuffer(st.buffer, st.at + from, bytes, from, to - from);
          }
        } else this.device.queue.writeBuffer(st.buffer, st.at, bytes);
      } else {
        const padded = new Uint8Array(Math.ceil(bytes.byteLength / 4) * 4);
        padded.set(bytes);
        this.device.queue.writeBuffer(st.buffer, st.at, padded);
      }
      st.version = version;
      // As three after an upload: the next ranges start over.
      if (changed?.updateRanges.length) changed.clearUpdateRanges();
    }
    // As three when it has made a buffer: whoever waits for that may let go of the numbers.
    if (first) changed?.onUploadCallback?.();
    return st;
  }

  /** Sends new numbers of an attribute (or of what some share). False: they don't go into this buffer as they are (`vertex` finds out where). */
  refresh(own: THREE.BufferAttribute | THREE.InterleavedBuffer, to: VertexSource): boolean {
    const st = this.buffers.get(own);
    const array = own.array as unknown as ArrayBufferView;
    if (st?.buffer !== to.buffer || st.at !== to.home || st.size < array.byteLength) return false;
    this.buffer(own, array, own.version, GPUBufferUsage.VERTEX, own);
    return true;
  }

  /** A vertex input from a three attribute (converted to floats where WebGPU has no matching format). */
  vertex(attr: Attr | undefined, step: GPUVertexStepMode, columnOffset = 0, integer = false): VertexSource {
    if (!attr) return { buffer: this.zero, home: 0, end: 64, offset: 0, stride: 0, format: 'float32x4', step: 'vertex' };
    const inter = (attr as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute ? (attr as THREE.InterleavedBufferAttribute) : null;
    const array = inter ? inter.data.array : (attr as THREE.BufferAttribute).array;
    const version = inter ? inter.data.version : (attr as THREE.BufferAttribute).version;
    const itemSize = attr.itemSize;
    // WebGL turns integer data into floats for a float input; WebGPU wants the shader's own kind.
    const native = formatOf(array, itemSize, attr.normalized, integer);
    // (Instances that share a value, so many to one: WebGPU moves on with every instance.)
    const each = step === 'instance' ? (((inter ? inter.data : attr) as THREE.InstancedBufferAttribute).meshPerAttribute ?? 1) : 1;
    if (native && each === 1) {
      const bytes = (array as unknown as { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT;
      const own = inter ? inter.data : (attr as THREE.BufferAttribute);
      const { buffer, at, size } = this.buffer(own, array as unknown as ArrayBufferView, version, GPUBufferUsage.VERTEX, own);
      const stride = inter ? inter.data.stride * bytes : itemSize * bytes;
      return { buffer, home: at, end: at + size, offset: at + (inter ? inter.offset * bytes : 0) + columnOffset, stride, format: native, step };
    }
    // 3-component 8 / 16-bit (or odd) data: as floats.
    let c = this.converted.get(attr);
    if (!c || c.version !== version) {
      const count = attr.count * each;
      const out = new Float32Array(count * itemSize);
      for (let i = 0; i < count; i++) for (let k = 0; k < itemSize; k++) out[i * itemSize + k] = attr.getComponent(Math.floor(i / each), k);
      c = { data: out, version };
      this.converted.set(attr, c);
    }
    const { buffer, at, size } = this.buffer(c, c.data, version, GPUBufferUsage.VERTEX);
    return { buffer, home: at, end: at + size, offset: at + columnOffset, stride: itemSize * 4, format: `float32x${itemSize}` as GPUVertexFormat, step };
  }

  /** The geometry's index buffer, or null. */
  index(geometry: THREE.BufferGeometry): IndexSource | null {
    const idx = geometry.index;
    if (!idx) return null;
    const array = idx.array;
    const u32 = array instanceof Uint32Array;
    const data = u32 || array instanceof Uint16Array ? array : Uint32Array.from(array as ArrayLike<number>);
    const { buffer, at, size } = this.buffer(idx, data as ArrayBufferView, idx.version, GPUBufferUsage.INDEX, data === array ? idx : undefined);
    return { buffer, format: data instanceof Uint32Array ? 'uint32' : 'uint16', offset: at, size };
  }

  /** A placeholder texture of a kind and dimension (three binds an empty one for missing maps). */
  dummy(kind: TextureBinding['kind'], dim: GPUTextureViewDimension): TextureBinding {
    const key = `${kind}:${dim}`;
    let d = this.dummies.get(key);
    if (d) return d;
    const format: GPUTextureFormat = kind === 'depth' ? 'depth32float' : kind === 'uint' ? 'r32uint' : kind === 'sint' ? 'r32sint' : 'rgba8unorm';
    const layers = dim === 'cube' ? 6 : 1;
    const tex = this.device.createTexture({
      size: [1, 1, layers],
      format,
      dimension: dim === '3d' ? '3d' : '2d',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | (kind === 'depth' ? GPUTextureUsage.RENDER_ATTACHMENT : 0),
    });
    if (kind === 'depth') {
      // (A light whose shadow map isn't there throws no shadow: everything is nearer than the far end.)
      const enc = this.device.createCommandEncoder();
      for (let l = 0; l < layers; l++)
        enc.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: tex.createView({ dimension: '2d', baseArrayLayer: l, arrayLayerCount: 1 }), depthLoadOp: 'clear', depthClearValue: 1, depthStoreOp: 'store' } }).end();
      this.device.queue.submit([enc.finish()]);
    }
    if (kind === 'float') for (let l = 0; l < layers; l++) this.device.queue.writeTexture({ texture: tex, origin: [0, 0, l] }, new Uint8Array([0, 0, 0, 255]), { bytesPerRow: 4 }, [1, 1, 1]);
    d = { view: tex.createView({ dimension: dim }), filterable: kind === 'float', kind };
    this.dummies.set(key, d);
    return d;
  }

  /** three's texture on the GPU (uploaded on first use and when its version moves). */
  texture(tex: THREE.Texture, dim: GPUTextureViewDimension): TextureBinding | null {
    const st = this.textures.get(tex);
    const rt = (tex as THREE.Texture & { renderTarget?: THREE.WebGLRenderTarget }).renderTarget;
    // A render target's picture changes without its texture's version moving: read again after three draws into it.
    if (st && st.version === tex.version && !(rt && this.dirtyTargets.has(rt))) return st.binding;
    if (rt) this.dirtyTargets.delete(rt);
    if (st?.again && st.dim === dim && this.resend(tex, st.again)) {
      st.version = tex.version;
      tex.onUpdate?.(tex);
      return this.textures.get(tex)!.binding;
    }
    const made = this.upload(tex, dim, st?.texture ?? null);
    if (!made) return null;
    if (!st) tex.addEventListener('dispose', this.forget);
    this.textures.set(tex, made);
    // As three after an upload.
    tex.onUpdate?.(tex);
    return made.binding;
  }

  /** three's `dispose()`: its memory on the card is given back. Drawn with again, it is sent again. */
  private readonly forget = ({ target }: { target: THREE.Texture }): void => {
    target.removeEventListener('dispose', this.forget);
    this.textures.get(target)?.texture.destroy();
    this.textures.delete(target);
    this.changes++;
  };

  /** Other numbers in a table that is on the card. False: it isn't that table any more. */
  private resend(tex: THREE.Texture, a: Again): boolean {
    const img = tex.image as { width: number; height: number; data?: ArrayBufferView } | null;
    if (img?.data !== a.data || img.width !== a.size[0] || img.height !== a.height || tex.format !== a.format || tex.type !== a.type || wantsMips(tex)) return false;
    this.device.queue.writeTexture(a.to, a.bytes, a.layout, a.size);
    if ((tex as THREE.DataTexture).updateRanges?.length) (tex as THREE.DataTexture).clearUpdateRanges();
    return true;
  }

  /** Said once a texture: something this engine has no way to send (the draw gets a black one in its place). */
  private refuse(tex: THREE.Texture, what: string): null {
    if (!this.refused.has(tex)) console.warn(`[eisenkern] ${tex.name || 'a texture'}: ${what} not supported`);
    this.refused.add(tex);
    return null;
  }
  private readonly refused = new WeakSet<THREE.Texture>();

  private upload(tex: THREE.Texture, dim: GPUTextureViewDimension, old: GPUTexture | null): TexState | null {
    const rt = (tex as THREE.Texture & { renderTarget?: THREE.WebGLRenderTarget }).renderTarget;
    if (rt) return this.uploadRenderTarget(tex, rt, dim, old);
    const any = tex as THREE.Texture & { isDataTexture?: boolean; isDataArrayTexture?: boolean; isData3DTexture?: boolean; isCompressedTexture?: boolean; isCubeTexture?: boolean };
    if (any.isCompressedTexture || any.isCubeTexture) return this.refuse(tex, any.isCubeTexture ? 'cube textures are' : 'compressed textures are');
    const img = sizeOf(tex.image);
    if (!img || !img.width || !img.height) return null;
    const layered = any.isDataArrayTexture || any.isData3DTexture;
    const data = img.data && tex.flipY && !layered ? turned(img.data, img.height) : img.data;
    const layers = layered ? (img.depth ?? 1) : 1;
    const format = textureFormat(tex);
    if (!format) return this.refuse(tex, `format ${tex.format} with type ${tex.type} is`);
    // Smaller sizes the texture brings itself, as three takes them.
    const own = data && tex.mipmaps && tex.mipmaps.length > 1 ? (tex.mipmaps as unknown as { data: Uint8Array; width: number; height: number }[]) : null;
    const mips = own ? own.length : wantsMips(tex) ? Math.floor(Math.log2(Math.max(img.width, img.height))) + 1 : 1;
    const renderable = mips > 1 && !format.startsWith('r32') && !format.includes('uint') && !format.includes('sint');
    const sameSize = old && old.width === img.width && old.height === img.height && old.depthOrArrayLayers === layers && old.format === format && old.mipLevelCount === (renderable ? mips : 1);
    const texture = sameSize
      ? old
      : this.device.createTexture({
          size: [img.width, img.height, layers],
          dimension: any.isData3DTexture ? '3d' : '2d',
          format,
          mipLevelCount: renderable ? mips : 1,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | (any.isData3DTexture ? 0 : GPUTextureUsage.RENDER_ATTACHMENT),
        });
    if (!sameSize) old?.destroy();
    if (data) {
      const bpp = bytesPerTexel(format);
      for (let l = 0; l < layers; l++) {
        const per = img.width * img.height * bpp;
        const src = new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset + l * per, per);
        this.device.queue.writeTexture({ texture, origin: [0, 0, l] }, src, { bytesPerRow: img.width * bpp, rowsPerImage: img.height }, [img.width, img.height, 1]);
      }
      // As three after an upload: the next ranges start over.
      if ((tex as THREE.DataTexture).updateRanges?.length) (tex as THREE.DataTexture).clearUpdateRanges();
    } else {
      try {
        this.device.queue.copyExternalImageToTexture(
          { source: tex.image as GPUCopyExternalImageSource, flipY: tex.flipY },
          { texture, premultipliedAlpha: tex.premultiplyAlpha, colorSpace: 'srgb' },
          [img.width, img.height],
        );
      } catch {
        return null;
      }
    }
    if (own) own.forEach((m, l) => l > 0 && this.device.queue.writeTexture({ texture, mipLevel: l }, m.data as Uint8Array<ArrayBuffer>, { bytesPerRow: m.width * bytesPerTexel(format) }, [m.width, m.height]));
    else if (renderable) this.mipmaps(texture, layers);
    const kind = format.includes('uint') ? 'uint' : format.includes('sint') ? 'sint' : 'float';
    // The same GPU texture keeps its view (and so the bind groups using it) when only its contents changed.
    const prev = sameSize ? this.textures.get(tex) : undefined;
    const binding: TextureBinding = prev && prev.texture === texture && prev.dim === dim ? prev.binding : { view: texture.createView({ dimension: dim }), filterable: kind === 'float' && (!FLOAT32_FORMATS.has(format) || this.float32Filterable), kind };
    const again: Again | undefined = prev?.binding === binding && data && data === img.data && any.isDataTexture && layers === 1 && mips === 1 ? {
      data, format: tex.format, type: tex.type, height: img.height, to: { texture }, bytes: new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength),
      layout: { bytesPerRow: img.width * bytesPerTexel(format), rowsPerImage: img.height }, size: [img.width, img.height, 1],
    } : undefined;
    return { texture, binding, version: tex.version, dim, again };
  }

  /** Render targets three has drawn into since they were last read (index.ts marks them). */
  private readonly dirtyTargets = new WeakSet<THREE.WebGLRenderTarget>();
  /** Moves when a texture may have become another view without its version saying so. */
  changes = 0;

  /** three is about to draw into `rt`: its picture is read again on next use. */
  markTarget(rt: THREE.WebGLRenderTarget): void {
    this.dirtyTargets.add(rt);
    this.changes++;
  }

  /** A WebGL render target's colour (the environment maps three makes, PMREM), read back after three has drawn into it. */
  private uploadRenderTarget(tex: THREE.Texture, rt: THREE.WebGLRenderTarget, dim: GPUTextureViewDimension, old: GPUTexture | null): TexState | null {
    const w = rt.width;
    const h = rt.height;
    const half = tex.type === THREE.HalfFloatType;
    const float = tex.type === THREE.FloatType;
    const px = pixelsFor(tex, w, h);
    try {
      this.gl.readRenderTargetPixels(rt, 0, 0, w, h, px as unknown as Float32Array);
    } catch {
      return null;
    }
    const srgb = !half && !float && tex.colorSpace === THREE.SRGBColorSpace;
    const format: GPUTextureFormat = half ? 'rgba16float' : float ? 'rgba32float' : srgb ? 'rgba8unorm-srgb' : 'rgba8unorm';
    // Mips where three made them.
    const mips = rt.texture.generateMipmaps && !float && wantsMips(tex) ? Math.floor(Math.log2(Math.max(w, h))) + 1 : 1;
    const same = old && old.width === w && old.height === h && old.format === format && old.mipLevelCount === mips;
    if (!same) old?.destroy();
    const texture = same
      ? old
      : this.device.createTexture({
          size: [w, h],
          format,
          mipLevelCount: mips,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | (mips > 1 ? GPUTextureUsage.RENDER_ATTACHMENT : 0),
        });
    this.device.queue.writeTexture({ texture }, px, { bytesPerRow: w * (half ? 8 : float ? 16 : 4) }, [w, h]);
    if (mips > 1) this.mipmaps(texture, 1);
    const binding: TextureBinding = { view: texture.createView({ dimension: dim === 'cube' ? '2d' : dim }), filterable: !float || this.float32Filterable, kind: 'float' };
    return { texture, binding, version: tex.version };
  }

  /** Mip chain by repeated linear downsampling (as WebGL's generateMipmap does, near enough). */
  private mipmaps(texture: GPUTexture, layers: number): void {
    let pipe = this.mipPipelines.get(texture.format);
    if (!pipe) {
      const module = this.device.createShaderModule({
        code: `
          struct V { @builtin(position) p: vec4f, @location(0) uv: vec2f }
          @vertex fn vs(@builtin(vertex_index) i: u32) -> V {
            let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
            var o: V; o.p = vec4f(xy * 2.0 - 1.0, 0.0, 1.0); o.uv = vec2f(xy.x, 1.0 - xy.y); return o;
          }
          @group(0) @binding(0) var t: texture_2d<f32>;
          @group(0) @binding(1) var s: sampler;
          @fragment fn fs(v: V) -> @location(0) vec4f { return textureSample(t, s, v.uv); }`,
      });
      pipe = this.device.createRenderPipeline({
        layout: 'auto',
        vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint: 'fs', targets: [{ format: texture.format }] },
        primitive: { topology: 'triangle-list' },
      });
      this.mipPipelines.set(texture.format, pipe);
    }
    const enc = this.device.createCommandEncoder();
    for (let l = 0; l < layers; l++)
      for (let m = 1; m < texture.mipLevelCount; m++) {
        const src = texture.createView({ dimension: '2d', baseMipLevel: m - 1, mipLevelCount: 1, baseArrayLayer: l, arrayLayerCount: 1 });
        const dst = texture.createView({ dimension: '2d', baseMipLevel: m, mipLevelCount: 1, baseArrayLayer: l, arrayLayerCount: 1 });
        const bind = this.device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: src }, { binding: 1, resource: this.mipSampler }] });
        const pass = enc.beginRenderPass({ colorAttachments: [{ view: dst, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
        pass.setPipeline(pipe);
        pass.setBindGroup(0, bind);
        pass.draw(3);
        pass.end();
      }
    this.device.queue.submit([enc.finish()]);
  }

  /** A sampler as three's texture asks (wrap, filters, anisotropy), or a depth-compare one. */
  sampler(tex: THREE.Texture | null, opts: { compare?: boolean; filtering: boolean }): GPUSampler {
    // Per texture: the sampler for its current settings (looked up every draw).
    if (tex && !opts.compare) {
      const c = this.samplerOf.get(tex);
      const sig = samplingOf(tex);
      const slot = opts.filtering ? 1 : 0;
      if (c && c.sig[slot] === sig) return c.s[slot]!;
      const made = this.samplerFor(tex, opts);
      const e = c ?? { sig: [-1, -1], s: [null, null] };
      e.sig[slot] = sig;
      e.s[slot] = made;
      this.samplerOf.set(tex, e);
      return made;
    }
    return this.samplerFor(tex, opts);
  }

  private readonly samplerOf = new WeakMap<THREE.Texture, { sig: number[]; s: (GPUSampler | null)[] }>();

  private samplerFor(tex: THREE.Texture | null, opts: { compare?: boolean; filtering: boolean }): GPUSampler {
    if (opts.compare) return this.cachedSampler('cmp', { compare: 'less-equal', magFilter: 'linear', minFilter: 'linear' });
    if (!tex) return this.cachedSampler(opts.filtering ? 'lin' : 'near', opts.filtering ? { magFilter: 'linear', minFilter: 'linear' } : {});
    const wrap = (w: number): GPUAddressMode => (w === THREE.RepeatWrapping ? 'repeat' : w === THREE.MirroredRepeatWrapping ? 'mirror-repeat' : 'clamp-to-edge');
    const lin = (f: number) => f === THREE.LinearFilter || f === THREE.LinearMipmapLinearFilter || f === THREE.LinearMipmapNearestFilter;
    const mip = (f: number) => f === THREE.LinearMipmapLinearFilter || f === THREE.NearestMipmapLinearFilter;
    const filtering = opts.filtering;
    const desc: GPUSamplerDescriptor = {
      addressModeU: wrap(tex.wrapS),
      addressModeV: wrap(tex.wrapT),
      addressModeW: wrap((tex as THREE.Data3DTexture).wrapR ?? THREE.ClampToEdgeWrapping),
      magFilter: filtering && lin(tex.magFilter) ? 'linear' : 'nearest',
      minFilter: filtering && lin(tex.minFilter) ? 'linear' : 'nearest',
      mipmapFilter: filtering && mip(tex.minFilter) ? 'linear' : 'nearest',
    };
    const aniso = filtering && desc.magFilter === 'linear' && desc.minFilter === 'linear' && desc.mipmapFilter === 'linear' ? Math.max(1, Math.min(16, tex.anisotropy)) : 1;
    if (aniso > 1) desc.maxAnisotropy = aniso;
    return this.cachedSampler(JSON.stringify(desc), desc);
  }

  private cachedSampler(key: string, desc: GPUSamplerDescriptor): GPUSampler {
    let s = this.samplers.get(key);
    if (!s) {
      s = this.device.createSampler(desc);
      this.samplers.set(key, s);
    }
    return s;
  }
}

interface Picture {
  width: number;
  height: number;
  depth?: number;
  data?: ArrayBufferView;
}

/** A picture's own size: an element in the page has the one it is shown in as its `width`. */
function sizeOf(image: unknown): Picture | null {
  const i = image as (Picture & Partial<HTMLImageElement & HTMLVideoElement & VideoFrame>) | null | undefined;
  if (!i) return null;
  const width = i.naturalWidth || i.videoWidth || i.displayWidth;
  const height = i.naturalHeight || i.videoHeight || i.displayHeight;
  return width && height ? { width, height } : i;
}

/** The rows of a picture the other way round (`flipY`). */
function turned(data: ArrayBufferView, rows: number): ArrayBufferView {
  const from = new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
  const row = from.length / rows;
  const out = new Uint8Array(from.length);
  for (let y = 0; y < rows; y++) out.set(from.subarray(y * row, (y + 1) * row), (rows - 1 - y) * row);
  return out;
}

/** From the first element of the ranges to the last. */
function spanOf(ranges: Changed['updateRanges']): readonly [number, number] {
  let first = Infinity;
  let last = 0;
  for (const r of ranges) {
    first = Math.min(first, r.start);
    last = Math.max(last, r.start + r.count);
  }
  return [first, last];
}

/** A number for how a texture asks to be sampled. */
export function samplingOf(tex: THREE.Texture): number {
  return tex.wrapS * 7 + tex.wrapT * 131 + tex.magFilter * 1031 + tex.minFilter * 7919 + tex.anisotropy * 104729;
}

function formatOf(array: ArrayLike<number>, itemSize: number, normalized: boolean, integer: boolean): GPUVertexFormat | null {
  const n = itemSize;
  if (array instanceof Float32Array) return integer ? null : n === 1 ? 'float32' : (`float32x${n}` as GPUVertexFormat);
  // Integer data read as integers only by integer inputs; normalized data only by float ones.
  if (integer === normalized) return null;
  if (n === 3 || n === 1) {
    if (array instanceof Int32Array && !normalized) return n === 1 ? 'sint32' : 'sint32x3';
    if (array instanceof Uint32Array && !normalized) return n === 1 ? 'uint32' : 'uint32x3';
    return null;
  }
  const s = `x${n}`;
  if (array instanceof Uint8Array) return (normalized ? `unorm8${s}` : `uint8${s}`) as GPUVertexFormat;
  if (array instanceof Int8Array) return (normalized ? `snorm8${s}` : `sint8${s}`) as GPUVertexFormat;
  if (array instanceof Uint16Array) return (normalized ? `unorm16${s}` : `uint16${s}`) as GPUVertexFormat;
  if (array instanceof Int16Array) return (normalized ? `snorm16${s}` : `sint16${s}`) as GPUVertexFormat;
  if (array instanceof Int32Array && !normalized) return `sint32${s}` as GPUVertexFormat;
  if (array instanceof Uint32Array && !normalized) return `uint32${s}` as GPUVertexFormat;
  return null;
}

function textureFormat(tex: THREE.Texture): GPUTextureFormat | null {
  const srgb = tex.colorSpace === THREE.SRGBColorSpace;
  const f = tex.format;
  const t = tex.type;
  if (tex.internalFormat === 'RGB10_A2') return 'rgb10a2unorm';
  if (f === THREE.RGBAFormat) {
    if (t === THREE.UnsignedByteType) return srgb ? 'rgba8unorm-srgb' : 'rgba8unorm';
    if (t === THREE.FloatType) return 'rgba32float';
    if (t === THREE.HalfFloatType) return 'rgba16float';
  }
  if (f === THREE.RedFormat) return t === THREE.FloatType ? 'r32float' : t === THREE.HalfFloatType ? 'r16float' : 'r8unorm';
  if (f === THREE.RGFormat) return t === THREE.FloatType ? 'rg32float' : t === THREE.HalfFloatType ? 'rg16float' : 'rg8unorm';
  if (f === THREE.RGIntegerFormat) return t === THREE.UnsignedIntType ? 'rg32uint' : 'rg32sint';
  if (f === THREE.RedIntegerFormat) return t === THREE.UnsignedIntType ? 'r32uint' : 'r32sint';
  if (f === THREE.RGBAIntegerFormat) return t === THREE.UnsignedShortType ? 'rgba16uint' : t === THREE.UnsignedIntType ? 'rgba32uint' : 'rgba32sint';
  return null;
}

function bytesPerTexel(f: GPUTextureFormat): number {
  if (f.startsWith('rgba32')) return 16;
  if (f.startsWith('rgba16') || f.startsWith('rg32')) return 8;
  if (f.startsWith('rgba8') || f.startsWith('rgb10') || f.startsWith('r32') || f.startsWith('rg16')) return 4;
  if (f.startsWith('rg8') || f.startsWith('r16')) return 2;
  return 1;
}

function wantsMips(tex: THREE.Texture): boolean {
  const f = tex.minFilter;
  return tex.generateMipmaps && (f === THREE.LinearMipmapLinearFilter || f === THREE.LinearMipmapNearestFilter || f === THREE.NearestMipmapLinearFilter || f === THREE.NearestMipmapNearestFilter);
}
