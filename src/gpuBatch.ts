/**
 * BatchedMeshes drawn by the graphics card itself: a compute shader looks which instances are in view and writes the
 * draws, so that the page neither culls them one by one nor gives a command for each.
 *
 * three's batching shader asks a table (`batchingIdTexture`) which instance a draw is of. Here that table is written by
 * the card: every shape of a batch (one geometry added to it) has a stretch of it, as long as it has instances, and the
 * shader puts those in view there one after another. One `drawIndexedIndirect` a shape then draws all of them at once:
 * `instanceCount` is how many there are, `firstInstance` where the stretch begins. The corners' shader stays three's own.
 * Where the instances are is read from three's table of matrices, so moving some costs no more than sending that.
 *
 * three draws the nearest first, so that what they hide isn't shaded. Here every shape has a stretch for each of a few
 * steps (BINS) of how large a thing is on the screen, and the draws go from the largest to the smallest. That is a rougher
 * order, and shadow maps have none: a GTX 1660 Ti hardly minds, an Intel UHD 630 takes a third less for the example where the
 * page sorts (`gpuCulling: false`).
 *
 * Occlusion, if asked for, goes in two phases a frame (main view): phase 1 draws what was visible last frame (and is in
 * view now), the depth of that (and of everything else drawn first) becomes a depth pyramid, phase 2 tests the rest
 * against it, draws what is visible after all and remembers who is visible for the next frame. Nothing that can be seen
 * is ever left out, even on the frame the view jumps (it is only drawn in phase 2 then).
 */
import * as THREE from 'three';
import type { Resources } from './resources';

/** What three keeps about a batch's instances and shapes (not in its type declarations). */
interface BatchInternals {
  _instanceInfo: { visible: boolean; active: boolean; geometryIndex: number }[];
  _geometryInfo: { start: number; count: number; active: boolean }[];
  _matricesTexture: THREE.DataTexture;
  _indirectTexture: THREE.DataTexture;
}

/** A batch on the card. */
interface BatchGpu {
  /** As of which change its tables are. */
  revision: number;
  /** What each instance is: its shape's number + 1; 0: not drawn. */
  which: GPUBuffer;
  /** Of each shape: the sphere round it, and where its stretch of the table begins. */
  shapes: GPUBuffer;
  /** The draws' arguments with nobody in them, and as the card fills them in. */
  empty: GPUBuffer;
  draws: GPUBuffer;
  /** Who was visible last frame (occlusion). */
  seen: GPUBuffer;
  ids: GPUTexture;
  idsView: GPUTextureView;
  /** Instances, and shapes. */
  count: number;
  shapeCount: number;
  groups: { params: GPUBuffer; places: GPUTextureView; pyramid: GPUBuffer; group: GPUBindGroup }[];
}

/** Steps of size on the screen, each as far again from the eye, for what is as large, as the one before. */
const BINS = 8;
/** Bytes of a shape for the shader, and of a draw's arguments. */
const SHAPE = 32;
const ARGS = 20;
/** Bytes of what a pass tells of itself and a batch, and how many of those a buffer holds. */
const PARAMS = 256;
const PARAMS_ROOM = 64;
/** Methods of a BatchedMesh after which its tables are others. (`setMatrixAt` and `setColorAt` are not among them: their textures say so.) */
const TELLING = ['addGeometry', 'setGeometryAt', 'deleteGeometry', 'addInstance', 'deleteInstance', 'setVisibleAt', 'setGeometryIdAt', 'optimize', 'setInstanceCount', 'setGeometrySize', 'copy'] as const;

/** 0: what is in view (shadow maps, occlusion off); 1: phase 1; 2: phase 2. */
export type CullMode = 0 | 1 | 2;

const LEVELS = /* wgsl */ `
fn levelAt(w0: u32, h0: u32, l: u32) -> vec3u {
  var w = w0;
  var h = h0;
  var off = 0u;
  for (var i = 0u; i < l; i++) {
    off += w * h;
    w = (w + 1u) / 2u;
    h = (h + 1u) / 2u;
  }
  return vec3u(w, h, off);
}
`;

const CULL_WGSL = /* wgsl */ `
${LEVELS}
override MODE: u32 = 0u;
// hiz: pyramid level 0 size (x, y), level count, 1 when there is one. info: instances, shapes, bins, how many ids a bin has.
struct Params { planes: array<vec4f, 6>, viewProj: mat4x4f, hiz: vec4f, world: mat4x4f, info: vec4u };
struct Shape { sphere: vec4f, base: u32, a: u32, b: u32, c: u32 };
@group(0) @binding(0) var<uniform> u: Params;
@group(0) @binding(1) var<storage, read> which: array<u32>;
@group(0) @binding(2) var<storage, read> shapes: array<Shape>;
@group(0) @binding(3) var places: texture_2d<f32>;
@group(0) @binding(4) var<storage, read_write> draws: array<atomic<u32>>;
@group(0) @binding(5) var ids: texture_storage_2d<r32uint, write>;
@group(0) @binding(6) var<storage, read_write> lastSeen: array<u32>;
@group(0) @binding(7) var<storage, read> pyr: array<f32>;

fn hizAt(p: vec2i, l: i32) -> f32 {
  let li = levelAt(u32(u.hiz.x), u32(u.hiz.y), u32(l));
  return pyr[li.z + u32(p.y) * li.x + u32(p.x)];
}

// Whether the sphere is wholly behind the depth pyramid (the farthest depth of each texel's area): its box
// on screen and nearest depth, against the level where the box spans at most 2 x 2 texels.
fn occluded(s: vec4f) -> bool {
  if (u.hiz.w < 0.5) { return false; }
  var mn = vec3f(1e9);
  var mx = vec3f(-1e9);
  for (var c = 0u; c < 8u; c++) {
    let o = vec3f(select(-1.0, 1.0, (c & 1u) != 0u), select(-1.0, 1.0, (c & 2u) != 0u), select(-1.0, 1.0, (c & 4u) != 0u)) * s.w;
    let q = u.viewProj * vec4f(s.xyz + o, 1.0);
    if (q.w <= 0.0) { return false; }
    let n = q.xyz / q.w;
    mn = min(mn, n);
    mx = max(mx, n);
  }
  let uv0 = clamp(vec2f(mn.x, -mx.y) * 0.5 + 0.5, vec2f(0.0), vec2f(1.0));
  let uv1 = clamp(vec2f(mx.x, -mn.y) * 0.5 + 0.5, vec2f(0.0), vec2f(1.0));
  let px = (uv1 - uv0) * u.hiz.xy * 2.0;
  let want = ceil(log2(max(max(px.x, px.y), 1.0))) - 1.0;
  let lvl = i32(clamp(want, 0.0, u.hiz.z - 1.0));
  let li = levelAt(u32(u.hiz.x), u32(u.hiz.y), u32(lvl));
  let dim = vec2f(li.xy);
  let c0 = uv0 * u.hiz.xy / exp2(f32(lvl));
  let c1 = uv1 * u.hiz.xy / exp2(f32(lvl));
  // Past the pyramid's last level the box spans more than 2 x 2 texels: four reads wouldn't cover it.
  if (floor(c1.x) - floor(c0.x) > 1.0 || floor(c1.y) - floor(c0.y) > 1.0) { return false; }
  let a = vec2i(min(c0, dim - 1.0));
  let b = vec2i(min(c1, dim - 1.0));
  let d = max(max(hizAt(a, lvl), hizAt(vec2i(b.x, a.y), lvl)), max(hizAt(vec2i(a.x, b.y), lvl), hizAt(b, lvl)));
  return mn.z > d;
}

// Where an instance stands: four texels of three's table of matrices.
fn placeOf(i: u32) -> mat4x4f {
  let size = textureDimensions(places).x;
  let at = i * 4u;
  let p = vec2u(at % size, at / size);
  return mat4x4f(textureLoad(places, p, 0), textureLoad(places, p + vec2u(1u, 0u), 0), textureLoad(places, p + vec2u(2u, 0u), 0), textureLoad(places, p + vec2u(3u, 0u), 0));
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= u.info.x) { return; }
  let kind = which[i];
  if (kind == 0u) { return; }
  let shape = shapes[kind - 1u];
  let m = u.world * placeOf(i);
  let wide = max(dot(m[0].xyz, m[0].xyz), max(dot(m[1].xyz, m[1].xyz), dot(m[2].xyz, m[2].xyz)));
  let ball = vec4f((m * vec4f(shape.sphere.xyz, 1.0)).xyz, shape.sphere.w * sqrt(wide));
  var shows = true;
  for (var k = 0u; k < 6u; k++) {
    let p = u.planes[k];
    if (dot(p.xyz, ball.xyz) + p.w < -ball.w) { shows = false; }
  }
  if (MODE == 2u) {
    shows = shows && !occluded(ball);
    let before = lastSeen[i];
    lastSeen[i] = select(0u, 1u, shows);
    shows = shows && before == 0u;
  }
  if (MODE == 1u) { shows = shows && lastSeen[i] != 0u; }
  if (!shows) { return; }
  // How far ahead it is, in its own sizes: 4 and nearer, 8, 16 ...
  let ahead = dot(vec4f(u.viewProj[0].w, u.viewProj[1].w, u.viewProj[2].w, u.viewProj[3].w), vec4f(ball.xyz, 1.0));
  let bin = min(u32(clamp(log2(max(ahead, 1e-6) / max(ball.w, 1e-6)) - 1.0, 0.0, 31.0)), u.info.z - 1u);
  let at = bin * u.info.w + shape.base + atomicAdd(&draws[(bin * u.info.y + kind - 1u) * 5u + 1u], 1u);
  let row = textureDimensions(ids).x;
  textureStore(ids, vec2u(at % row, at / row), vec4u(i, 0u, 0u, 0u));
}
`;

/**
 * The depth pyramid in two dispatches into one buffer: each writes six levels; a workgroup of 16 x 16 threads takes a
 * 32 x 32 tile of its first level and folds it to 1 x 1 through workgroup memory. Level 0 is half the screen (each texel
 * the farthest of 2 x 2 depth samples).
 */
const pyramidShader = (msaa: boolean) => /* wgsl */ `
${LEVELS}
struct P { w0: u32, h0: u32, levels: u32, base: u32 }
@group(0) @binding(0) var depth: ${msaa ? 'texture_depth_multisampled_2d' : 'texture_depth_2d'};
${msaa ? '' : '@group(0) @binding(1) var smp: sampler;'}
@group(0) @binding(2) var<storage, read_write> pyr: array<f32>;
@group(0) @binding(3) var<uniform> pu: P;
var<workgroup> s16: array<f32, 256>;
var<workgroup> s8: array<f32, 64>;
var<workgroup> s4: array<f32, 16>;
var<workgroup> s2: array<f32, 4>;

fn put(l: u32, p: vec2u, v: f32) {
  if (l >= pu.levels) { return; }
  let li = levelAt(pu.w0, pu.h0, l);
  if (p.x < li.x && p.y < li.y) { pyr[li.z + p.y * li.x + p.x] = v; }
}
fn pick(l: u32, p: vec2u) -> f32 {
  let li = levelAt(pu.w0, pu.h0, l);
  if (p.x >= li.x || p.y >= li.y) { return 0.0; }
  return pyr[li.z + p.y * li.x + p.x];
}

@compute @workgroup_size(16, 16)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_id) l: vec3u, @builtin(local_invocation_index) li: u32) {
  let base = pu.base;
  let dd = vec2f(textureDimensions(depth));
  var m = 0.0;
  for (var dy = 0u; dy < 2u; dy++) {
    for (var dx = 0u; dx < 2u; dx++) {
      let p = wg.xy * 32u + l.xy * 2u + vec2u(dx, dy);
      var v = 0.0;
      if (base == 0u) {
        ${msaa ? `
        // An uncovered sample must leave the pixel open to phase two.
        for (var i = 0u; i < 4u; i++) {
          let xy = min(p * 2u + vec2u(i & 1u, i >> 1u), vec2u(dd) - 1u);
          for (var j = 0; j < 4; j++) { v = max(v, textureLoad(depth, xy, j)); }
        }` : `
        let g = textureGather(depth, smp, (vec2f(p * 2u) + vec2f(1.0)) / dd);
        v = max(max(g.x, g.y), max(g.z, g.w));`}
      } else {
        let q = p * 2u;
        v = max(max(pick(base - 1u, q), pick(base - 1u, q + vec2u(1u, 0u))), max(pick(base - 1u, q + vec2u(0u, 1u)), pick(base - 1u, q + vec2u(1u, 1u))));
      }
      put(base, p, v);
      m = max(m, v);
    }
  }
  put(base + 1u, wg.xy * 16u + l.xy, m);
  s16[li] = m;
  workgroupBarrier();
  if (l.x < 8u && l.y < 8u) {
    let i = l.xy * 2u;
    let v = max(max(s16[i.y * 16u + i.x], s16[i.y * 16u + i.x + 1u]), max(s16[(i.y + 1u) * 16u + i.x], s16[(i.y + 1u) * 16u + i.x + 1u]));
    s8[l.y * 8u + l.x] = v;
    put(base + 2u, wg.xy * 8u + l.xy, v);
  }
  workgroupBarrier();
  if (l.x < 4u && l.y < 4u) {
    let i = l.xy * 2u;
    let v = max(max(s8[i.y * 8u + i.x], s8[i.y * 8u + i.x + 1u]), max(s8[(i.y + 1u) * 8u + i.x], s8[(i.y + 1u) * 8u + i.x + 1u]));
    s4[l.y * 4u + l.x] = v;
    put(base + 3u, wg.xy * 4u + l.xy, v);
  }
  workgroupBarrier();
  if (l.x < 2u && l.y < 2u) {
    let i = l.xy * 2u;
    let v = max(max(s4[i.y * 4u + i.x], s4[i.y * 4u + i.x + 1u]), max(s4[(i.y + 1u) * 4u + i.x], s4[(i.y + 1u) * 4u + i.x + 1u]));
    s2[l.y * 2u + l.x] = v;
    put(base + 4u, wg.xy * 2u + l.xy, v);
  }
  workgroupBarrier();
  if (li == 0u) {
    put(base + 5u, wg.xy, max(max(s2[0], s2[1]), max(s2[2], s2[3])));
  }
}
`;

/** The depth pyramid of the main view, for phase 2. */
interface Pyramid {
  size: string;
  /** Level 0 size, level count. */
  w0: number;
  h0: number;
  levels: number;
  buffer: GPUBuffer;
  steps: { group: GPUBindGroup; wx: number; wy: number }[];
  depth: GPUTextureView;
}

export class GpuBatches {
  /** Off: every batch is culled by three, on the page, and drawn instance by instance. */
  readonly enabled: boolean;
  /** How often what batches are drawn from has become another: a buffer, or how many draws there are. */
  moved = 0;
  private readonly pipelines: GPUComputePipeline[];
  private readonly layout: GPUBindGroupLayout;
  private readonly batches = new WeakMap<THREE.BatchedMesh, BatchGpu>();
  private readonly revisions = new WeakMap<THREE.BatchedMesh, { n: number }>();
  /** What the passes of this frame tell the shader, in as many buffers as it takes. */
  private readonly params: GPUBuffer[] = [];
  private readonly paramsData = new ArrayBuffer(PARAMS);
  private paramsAt = 0;
  private readonly sphere = new THREE.Sphere();
  private readonly frustum = new THREE.Frustum();
  private readonly m = new THREE.Matrix4();
  private readonly spd: GPUComputePipeline;
  private readonly spdSampler: GPUSampler;
  private pyr: Pyramid | null = null;
  /** Stands in for the pyramid before there is one. */
  private readonly noPyr: GPUBuffer;

  constructor(
    private readonly device: GPUDevice,
    private readonly resources: Resources,
    wanted: boolean,
    /** Main view only. */
    readonly occlusion: boolean,
    msaa: boolean,
  ) {
    // (Every shape but the first begins its stretch of the table somewhere else than at its start.)
    this.enabled = wanted && device.features.has('indirect-first-instance');
    const buffer = (binding: number, type: GPUBufferBindingType): GPUBindGroupLayoutEntry => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } });
    this.layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: PARAMS } },
        buffer(1, 'read-only-storage'),
        buffer(2, 'read-only-storage'),
        { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
        buffer(4, 'storage'),
        { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: 'r32uint', access: 'write-only' } },
        buffer(6, 'storage'),
        buffer(7, 'read-only-storage'),
      ],
    });
    const module = device.createShaderModule({ code: CULL_WGSL });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
    this.pipelines = [0, 1, 2].map((mode) => device.createComputePipeline({ layout, compute: { module, entryPoint: 'main', constants: { MODE: mode } } }));
    this.spd = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: pyramidShader(msaa) }), entryPoint: 'main' } });
    this.spdSampler = device.createSampler({});
    this.noPyr = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE });
  }

  /** Whether `mesh` is drawn this way. What is seen through goes back to front, which only the page can sort. */
  handles(mesh: THREE.BatchedMesh): boolean {
    const { material, geometry } = mesh;
    return this.enabled && mesh.perObjectFrustumCulled && !!geometry.index && !Array.isArray(material) && !material.transparent && (mesh as unknown as BatchInternals)._instanceInfo.length > 0;
  }

  /** How often the batch's instances and shapes have changed since it was first asked for. */
  private revisionOf(mesh: THREE.BatchedMesh): number {
    let r = this.revisions.get(mesh);
    if (!r) {
      const count = (r = { n: 0 });
      this.revisions.set(mesh, r);
      for (const name of TELLING) {
        const own = mesh[name] as (...a: unknown[]) => unknown;
        (mesh as unknown as Record<string, unknown>)[name] = function (this: THREE.BatchedMesh, ...a: unknown[]) {
          count.n++;
          return own.apply(this, a);
        };
      }
    }
    return r.n;
  }

  /** What was replaced while a frame was put together is let go of once that has been handed over. */
  private readonly retired: (GPUBuffer | GPUTexture)[] = [];

  /** The last frame's commands have been submitted. */
  beginFrame(): void {
    for (const x of this.retired) x.destroy();
    this.retired.length = 0;
    this.paramsAt = 0;
  }

  /** The batch's tables, brought up to date when its instances or shapes have changed. */
  private prepare(mesh: THREE.BatchedMesh): BatchGpu {
    const revision = this.revisionOf(mesh);
    const had = this.batches.get(mesh);
    if (had?.revision === revision) return had;
    const { _instanceInfo: info, _geometryInfo: shapes } = mesh as unknown as BatchInternals;
    const count = info.length;
    const width = Math.ceil(Math.sqrt(Math.max(1, count) * BINS));
    const which = new Uint32Array(Math.max(1, count));
    const copies = new Uint32Array(shapes.length);
    for (let i = 0; i < count; i++) {
      const it = info[i]!;
      if (!it.active || !it.visible) continue;
      which[i] = it.geometryIndex + 1;
      copies[it.geometryIndex]!++;
    }
    const table = new ArrayBuffer(Math.max(1, shapes.length) * SHAPE);
    const [f, u] = [new Float32Array(table), new Uint32Array(table)];
    const args = new Uint32Array(Math.max(1, shapes.length) * BINS * 5);
    let base = 0;
    shapes.forEach((shape, k) => {
      if (!shape.active || !copies[k]) return;
      const { center, radius } = mesh.getBoundingSphereAt(k, this.sphere)!;
      f.set([center.x, center.y, center.z, radius], k * 8);
      u[k * 8 + 4] = base;
      for (let b = 0; b < BINS; b++) args.set([shape.count, 0, shape.start, 0, b * count + base], (b * shapes.length + k) * 5);
      base += copies[k]!;
    });
    const { device } = this;
    const fits = had && had.which.size >= which.byteLength && had.shapes.size >= table.byteLength && had.ids.width >= width;
    let g = had!;
    if (!fits) {
      if (had) this.retired.push(had.which, had.shapes, had.empty, had.draws, had.seen, had.ids);
      const make = (size: number, usage: number) => device.createBuffer({ size, usage });
      const { STORAGE, COPY_DST, COPY_SRC, INDIRECT } = GPUBufferUsage;
      const ids = device.createTexture({ size: [width, width], format: 'r32uint', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING });
      g = {
        revision, count, shapeCount: shapes.length, ids, idsView: ids.createView(), groups: [],
        which: make(which.byteLength, STORAGE | COPY_DST), shapes: make(table.byteLength, STORAGE | COPY_DST), empty: make(args.byteLength, COPY_SRC | COPY_DST),
        draws: make(args.byteLength, STORAGE | INDIRECT | COPY_DST | COPY_SRC), seen: make(which.byteLength, STORAGE | COPY_DST),
      };
      this.batches.set(mesh, g);
      // All of them count as seen: the first frame draws everything in view in phase 1.
      device.queue.writeBuffer(g.seen, 0, new Uint32Array(which.length).fill(1));
    }
    device.queue.writeBuffer(g.which, 0, which);
    device.queue.writeBuffer(g.shapes, 0, table);
    device.queue.writeBuffer(g.empty, 0, args);
    if (!fits || g.shapeCount !== shapes.length) this.moved++;
    g.revision = revision;
    g.count = count;
    g.shapeCount = shapes.length;
    return g;
  }

  private groupOf(mesh: THREE.BatchedMesh, g: BatchGpu, params: GPUBuffer): GPUBindGroup {
    const places = this.resources.texture((mesh as unknown as BatchInternals)._matricesTexture, '2d')!.view;
    const pyramid = this.pyr?.buffer ?? this.noPyr;
    let found = g.groups.find((x) => x.params === params && x.places === places && x.pyramid === pyramid);
    if (!found) {
      const group = this.device.createBindGroup({
        layout: this.layout,
        entries: [
          { binding: 0, resource: { buffer: params, size: PARAMS } },
          { binding: 1, resource: { buffer: g.which } },
          { binding: 2, resource: { buffer: g.shapes } },
          { binding: 3, resource: places },
          { binding: 4, resource: { buffer: g.draws } },
          { binding: 5, resource: g.idsView },
          { binding: 6, resource: { buffer: g.seen } },
          { binding: 7, resource: { buffer: pyramid } },
        ],
      });
      found = { params, places, pyramid, group };
      if (g.groups.length >= 8) g.groups.shift();
      g.groups.push(found);
    }
    return found.group;
  }

  /**
   * Finds out what a pass seen through `camera` draws of these batches (encoded before that pass). `clip`: the projection
   * the pass draws with, depth 0..1, for the occlusion test.
   */
  cull(enc: GPUCommandEncoder, meshes: readonly THREE.BatchedMesh[], camera: THREE.Camera, clip: THREE.Matrix4, mode: CullMode, shadow: boolean, timestampWrites?: GPUComputePassTimestampWrites): void {
    if (!meshes.length) return;
    const all = meshes.map((mesh) => this.prepare(mesh));
    for (const g of all) enc.copyBufferToBuffer(g.empty, 0, g.draws, 0, g.empty.size);
    const f = new Float32Array(this.paramsData);
    const u = new Uint32Array(this.paramsData);
    this.m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.m);
    this.frustum.planes.forEach((p, k) => f.set([p.normal.x, p.normal.y, p.normal.z, p.constant], k * 4));
    f.set(this.m.multiplyMatrices(clip, camera.matrixWorldInverse).elements, 24);
    const p = this.pyr;
    f.set([p?.w0 ?? 0, p?.h0 ?? 0, p?.levels ?? 0, p && mode === 2 ? 1 : 0], 40);
    const pass = enc.beginComputePass({ timestampWrites });
    pass.setPipeline(this.pipelines[mode]!);
    meshes.forEach((mesh, i) => {
      const g = all[i]!;
      f.set(mesh.matrixWorld.elements, 44);
      u.set([g.count, g.shapeCount, shadow ? 1 : BINS, g.count], 60);
      const n = this.paramsAt++;
      const params = (this.params[Math.floor(n / PARAMS_ROOM)] ??= this.device.createBuffer({ size: PARAMS * PARAMS_ROOM, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }));
      const at = (n % PARAMS_ROOM) * PARAMS;
      this.device.queue.writeBuffer(params, at, this.paramsData);
      pass.setBindGroup(0, this.groupOf(mesh, g, params), [at]);
      pass.dispatchWorkgroups(Math.ceil(g.count / 64));
    });
    pass.end();
  }

  /** How many draws a batch takes, and the buffer their arguments are in (after `cull` has brought it up to date). */
  placeOf(mesh: THREE.BatchedMesh, shadow: boolean): { count: number; source: GPUBuffer } | null {
    const g = this.batches.get(mesh);
    return g ? { count: g.shapeCount * (shadow ? 1 : BINS), source: g.draws } : null;
  }

  /** Draws what was found of the batch (the pipeline, bindings and buffers already set in the pass or bundle). */
  draw(pass: GPURenderPassEncoder | GPURenderBundleEncoder, mesh: THREE.BatchedMesh, shadow: boolean): void {
    const at = this.placeOf(mesh, shadow);
    if (at) for (let k = 0; k < at.count; k++) pass.drawIndexedIndirect(at.source, k * ARGS);
  }

  /** Builds the depth pyramid of `depth` (the main view's, after phase 1). */
  pyramid(enc: GPUCommandEncoder, depth: GPUTexture, depthView: GPUTextureView, timestampWrites?: GPUComputePassTimestampWrites): void {
    const { width: W, height: H } = depth;
    const size = `${W}x${H}`;
    let p = this.pyr;
    if (!p || p.size !== size || p.depth !== depthView) {
      // This frame's first culling has read it already, in the same submission.
      if (p) this.retired.push(p.buffer);
      const w0 = Math.max(1, Math.ceil(W / 2));
      const h0 = Math.max(1, Math.ceil(H / 2));
      const sizes: [number, number][] = [];
      for (let w = w0, h = h0; ; w = Math.ceil(w / 2), h = Math.ceil(h / 2)) {
        sizes.push([w, h]);
        if (w === 1 && h === 1) break;
      }
      const buffer = this.device.createBuffer({ size: sizes.reduce((n, [w, h]) => n + w * h, 0) * 4, usage: GPUBufferUsage.STORAGE });
      const steps: Pyramid['steps'] = [];
      for (let base = 0; base < sizes.length; base += 6) {
        const pu = this.device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM, mappedAtCreation: true });
        new Uint32Array(pu.getMappedRange()).set([w0, h0, sizes.length, base]);
        pu.unmap();
        const group = this.device.createBindGroup({
          layout: this.spd.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: depthView },
            ...(depth.sampleCount === 1 ? [{ binding: 1, resource: this.spdSampler }] : []),
            { binding: 2, resource: { buffer } },
            { binding: 3, resource: { buffer: pu } },
          ],
        });
        const [w, h] = sizes[base]!;
        steps.push({ group, wx: Math.ceil(w / 32), wy: Math.ceil(h / 32) });
      }
      p = this.pyr = { size, w0, h0, levels: sizes.length, buffer, steps, depth: depthView };
    }
    const cp = enc.beginComputePass({ timestampWrites });
    cp.setPipeline(this.spd);
    for (const st of p.steps) {
      cp.setBindGroup(0, st.group);
      cp.dispatchWorkgroups(st.wx, st.wy);
    }
    cp.end();
  }

  private readonly identity = new Map<string, GPUTextureView>();

  /**
   * The table a batch's shader looks its draws up in. Drawn by the card: the one that wrote. Drawn from the page: one in
   * which every number stands for itself (each draw's `firstInstance` is its instance's own number). three writes that list
   * anew for each pass into one texture, right before the pass's draw calls; here all passes of a frame are handed over
   * together and a texture holds what was written last.
   */
  ids(mesh: THREE.BatchedMesh, here: boolean): GPUTextureView {
    if (here) return this.prepare(mesh).idsView;
    const { width, height } = (mesh as unknown as BatchInternals)._indirectTexture.image as { width: number; height: number };
    const size = `${width}x${height}`;
    let view = this.identity.get(size);
    if (!view) {
      const tex = this.device.createTexture({ size: [width, height], format: 'r32uint', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      this.device.queue.writeTexture({ texture: tex }, Uint32Array.from({ length: width * height }, (_, i) => i), { bytesPerRow: width * 4 }, [width, height]);
      this.identity.set(size, (view = tex.createView()));
    }
    return view;
  }
}
