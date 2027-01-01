/**
 * Draws a three.js scene with WebGPU, by the shaders three itself generates for it, translated to WGSL (translate.ts), so
 * the picture is the same as three's own. three's WebGL renderer stays as an oracle that is never drawn with: it builds
 * each object's program (`compile`), keeps the material uniforms (`properties`), and makes environment maps (PMREM) the
 * engine reads back once. Light uniforms come from three's own `WebGLLights`, material uniforms from the materials
 * themselves (materialWriter.ts) or from three's `WebGLMaterials`.
 *
 * A frame: the shadow maps that are asked for, then the scene, in one command buffer. Whatever is the same as in the frame
 * before is neither worked out nor sent again: uniform blocks keep their places (uniformStore.ts), draws that have stayed
 * the same for a few frames are replayed from render bundles (`issue`), those of what stands still are not even looked at
 * (`stands`), and BatchedMeshes are culled and drawn by the graphics card itself (gpuBatch.ts).
 */
import * as THREE from 'three';
import { WebGLLights } from 'three/src/renderers/webgl/WebGLLights.js';
import { WebGLMaterials } from 'three/src/renderers/webgl/WebGLMaterials.js';
import { WebGLMorphtargets } from 'three/src/renderers/webgl/WebGLMorphtargets.js';
import { getDFGLUT } from 'three/src/renderers/shaders/DFGLUTData.js';
import { BlockWriter, mat3, mat4, type BlockMember, type Uniform } from './blockWriter';
import { geometryStamp, lookAtShape, moved, watchAttribute, watchTexture, type Shape, type Stamp } from './changeWatch';
import { FrameValues, type Part } from './frameValues';
import { UNIFORM_BLOCKS } from './glsl';
import { GpuBatches } from './gpuBatch';
import { wgslStructs, writeValue, type WType } from './layout';
import { MaterialWriter, type Reflected } from './materialWriter';
import { openCanvas } from './openCanvas';
import { padUniforms } from './padUniforms';
import { PipelineStore, fingerprintOf, type PipelineShape } from './pipelineStore';
import { QuadInputs } from './quadInputs';
import { Resources, samplingOf, type IndexSource, type TextureBinding, type VertexSource } from './resources';
import { BATCHED, SPRITE, sceneIndex, type Visit } from './sceneIndex';
import { CHECK, settled, unsettle } from './settled';
import { sidesOf } from './sides';
import { ROW, Stock, drawing, type Draw } from './stock';
import { LINE_MARK, startTranslator, translateProgram, type WgslProgram } from './translate';
import { translatorModule } from './translator';
import { UniformStore } from './uniformStore';
import { VertexSlot } from './vertexSlot';
import { breath, pipelineKey, pretranslate, type ShaderPair } from './warmup';

/** WebGPU's clip depth runs 0..1; three's projection matrices give -1..1. */
const DEPTH_01 = new THREE.Matrix4().set(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
/** Shadow maps are drawn upside down, so that they are addressed as WebGL's (row 0 at the bottom). */
const FLIP_Y = new THREE.Matrix4().makeScale(1, -1, 1);
const DEPTH_FORMAT: GPUTextureFormat = 'depth24plus';
/** As three's own shadow maps. */
const SHADOW_FORMAT: GPUTextureFormat = 'depth32float';
/** Frames a draw stays the same before it is recorded for good, and how many are recorded in one frame at most. */
const CALM = 3;
const RECORDS_A_FRAME = 12;

/** Where a binding's texture is looked for. */
const FROM_MATERIAL = 0;
const FROM_SKY = 1;
const FROM_OBJECT = 2;
const FROM_SUN = 3;
const FROM_SPOT = 4;
const FROM_DFG = 5;

const SOURCES: Record<string, number> = {
  envMap: FROM_SKY,
  batchingTexture: FROM_OBJECT,
  batchingIdTexture: FROM_OBJECT,
  batchingColorTexture: FROM_OBJECT,
  boneTexture: FROM_OBJECT,
  morphTargetsTexture: FROM_OBJECT,
  morphTexture: FROM_OBJECT,
  directionalShadowMap: FROM_SUN,
  spotShadowMap: FROM_SPOT,
  dfgLUT: FROM_DFG,
};

interface BindingInfo {
  binding: number;
  /** The stages that read it (a stage may not see more than 16 samplers). */
  visibility: number;
  kind: 'texture' | 'sampler';
  /** GLSL uniform name (sampler arrays: `index` >= 0). */
  name: string;
  index: number;
  dim: GPUTextureViewDimension;
  sample: 'float' | 'depth' | 'uint' | 'sint';
  compare: boolean;
  source: number;
}

/** Shaders with an identical camera / light block share its bytes. */
interface FrameLayout {
  size: number;
  members: BlockMember[];
}

/** Where the object block's usual members lie (words; -1: not in it). Shaders with the same ones share it. */
interface ObjectLayout {
  model: number;
  modelView: number;
  normal: number;
  receive: number;
  rest: BlockMember[];
}

/** The block of everything that stands at the origin in one kind of pass. */
interface OriginBlock {
  kept: number;
  at: number;
  pass: number;
  /** The view it was written for. */
  viewed: number;
}

interface Program {
  /** A number for this page's own keys, and the shaders' fingerprint for the pipelines'. */
  id: number;
  print: string;
  wgsl: WgslProgram;
  /** The frame, material and object blocks (UNIFORM_BLOCKS order). */
  blocks: [WType, WType, WType];
  members: [BlockMember[], BlockMember[], BlockMember[]];
  frame: FrameLayout;
  object: ObjectLayout;
  inputs: { location: number; name: string; type: string; column: number; integer: boolean }[];
  bindings: BindingInfo[];
  /** The texture bindings the drawn object decides (batches, bones). */
  own: number[];
}

/** A frame block in a kind of pass. */
interface FrameBlock {
  /** Its place for good (-1: none) and where this pass's values are. */
  kept: number;
  at: number;
  pass: number;
  parts: Part[];
}

/** What a texture binding was last found from. The binding is good as long as this says the same. */
interface Seen {
  uniform: Uniform | undefined;
  from: unknown;
  version: number;
  sampling: number;
  epoch: number;
}
const UNSEEN = {};
const unseen = (): Seen => ({ uniform: undefined, from: UNSEEN, version: 0, sampling: 0, epoch: -1 });

/** A bind group and the views it holds. */
interface GroupSet {
  views: (GPUTextureView | GPUSampler)[];
  group: GPUBindGroup;
  filterable: boolean[];
  filterKey: string;
}

/** Views for a program's bindings, and the groups made of them. */
interface Bound {
  seen: Seen[];
  views: (GPUTextureView | GPUSampler)[];
  filterable: boolean[];
  sets: GroupSet[];
  set: GroupSet | null;
  /** The material's `stamp` the set was made for. */
  setStamp: number;
}
const bound = (): Bound => ({ seen: [], views: [], filterable: [], sets: [], set: null, setStamp: -1 });

/** What a material brings to a program in one kind of pass: looked through once a pass, however many draws use it. */
interface MaterialState extends Bound {
  program: Program;
  uniforms: Record<string, Uniform>;
  /** From the material itself, or (what three has to work out first, and shaders of the page's own) from the uniforms. */
  direct: MaterialWriter | null;
  writer: BlockWriter;
  frame: FrameBlock | null;
  /** Its block with a place for good (-1: none), and where this pass's values are. */
  kept: number;
  at: number;
  frameAt: number;
  pass: number;
  /** Moves when one of the views becomes another. */
  stamp: number;
  /** When its textures were last looked up: every one of them is the same while none of these moved ... */
  epoch: number;
  /** (Its textures' own changes, and how many of them were heard by then.) */
  told: Stamp;
  heard: number;
  casters: number;
  sky: THREE.Texture | undefined;
  /** ... and the uniforms that hold them hold what they held. */
  holders: Uniform[];
  held: unknown[];
  /** It is finished (settled.ts): looked through as a whole only in one frame of CHECK, in which one is `turn`'s to say. */
  settled: boolean;
  turn: number;
  /** How it is laid on the picture (`laid`). */
  laid: number;
  /** three's record of it. */
  props: Reflected | null;
  /** The scene's sky (`skyOf`) its block was last written under. */
  air: number;
}

/** What a slot of a pipeline's vertex inputs reads from. */
interface VertexSet {
  buffer: GPUBuffer;
  offset: number;
  size: number;
}

/** Everything a draw was issued with, and those commands recorded once it has stayed the same for a while. */
interface Recorded {
  pipe: GPURenderPipeline;
  group: GPUBindGroup;
  frameAt: number;
  materialAt: number;
  objectAt: number;
  vsets: VertexSet[];
  index: GPUBuffer | null;
  indexAt: number;
  call: number;
  count: number;
  instances: number;
  first: number;
  /** The indirect buffer of a batch the card draws. */
  source: GPUBuffer | null;
  calm: number;
  bundle: GPURenderBundle | null;
}

/**
 * A draw of something that stands, as it last came out of its bundle. In most scenes most draws are the same commands in
 * every frame, and asking each some fifty things to find that out costs more than the draw. As in Unreal's cached mesh draw
 * commands ("Mesh Drawing Pipeline": built once, thrown away when somebody says that what they are made of has changed) the
 * question is turned round: `moved` (changeWatch.ts) and the engine's own counts tell of a change to any of it, and while
 * they stay a draw is its bundle. What its shader reads anew in every picture lies in blocks the bundle only points to;
 * those are the material's and the pass's to bring up to date (`refresh`), once for all their draws. Each is looked at as a
 * whole all the same once in CHECK frames.
 */
interface Standing {
  bundle: GPURenderBundle;
  material: THREE.Material;
  m: MaterialState;
  /** What the bundle was recorded with. */
  stamp: number;
  materialAt: number;
  frameAt: number;
  origin: OriginBlock;
  copies: number;
  places: number;
  colours: THREE.InstancedBufferAttribute | null;
  tints: number;
  /** What is in the bundle. */
  calls: number;
  triangles: number;
  /** What all the draws of a pass have in common, as it was then. */
  lights: string;
  epoch: number;
  /** The count of changes to anything that stands, and those to what this one is made of alone (`asItWas`): its shape, its tables, its material, and how much of the shape is drawn. */
  moved: number;
  shape: Stamp;
  shaped: number;
  tables: Stamp;
  tabled: number;
  version: number;
  from: number;
  most: number;
  /** The frame it is looked at as a whole again. */
  due: number;
}

/** How a draw is called. */
const DRAW = 0;
const DRAW_INDEXED = 1;
const DRAW_BATCH = 2;
/** Points and lines: six corners an instance. */
const DRAW_QUADS = 3;

/** A batch's draw to repeat for the second phase of occlusion. */
interface Replay {
  pipe: GPURenderPipeline;
  group: GPUBindGroup;
  offsets: Uint32Array;
  vsets: VertexSet[];
  index: IndexSource;
  mesh: THREE.BatchedMesh;
}

/** What one object's draw with one material keeps between frames. */
interface DrawState extends Bound {
  material: THREE.Material;
  /** First index of its geometry group (-1: the whole geometry). */
  start: number;
  program: Program | null;
  materialVersion: number;
  lightsKey: string;
  receive: boolean;
  /** What else three chooses a program by: what the object has of its own (`extrasOf`), what its shape has (`attributesOf`), and two things of the material's that may change without a word. */
  extras: number;
  made: string;
  toneMapped: boolean;
  sky: number;
  shared: MaterialState | null;
  pipe: GPURenderPipeline | null;
  /** How its material was laid on the picture when that was made, and which side of it shows. */
  laid: number;
  side: number;
  filterKey: string;
  vsrc: VertexSource[];
  vertices: VertexSlot[];
  vsets: VertexSet[];
  mirrored: boolean;
  /** The geometry they come from, how often it had changed by then, and an instanced mesh's own two attributes. */
  geometry: THREE.BufferGeometry | null;
  shape: Shape | null;
  shaped: number;
  /** The tables of a batch as they were last looked through, and what has been said about them since (`ownTextures`). */
  tables: { told: Stamp; heard: number; epoch: number; matrices: unknown; ids: unknown; colours: unknown };
  places: THREE.BufferAttribute | null;
  placesVersion: number;
  colours: THREE.BufferAttribute | null;
  coloursVersion: number;
  index: IndexSource | null;
  /** Entries of the index, or vertices without one. */
  total: number;
  /** The object block's place for good (-1: none yet, -2: no room), its size, and the pass it was last written for. */
  kept: number;
  size: number;
  pass: number;
  /** The world matrix last drawn with, whether it mirrors, and whether the kept block holds it (as seen at `viewed`). */
  world: Float64Array;
  flipped: boolean;
  holds: boolean;
  viewed: number;
  /** At the origin: the block it shares. */
  origin: OriginBlock | null;
  records: Recorded[];
  /** Calm frames asked for before the next recording: more for draws that keep changing. */
  need: number;
}

/** (Every field by its name, and those every draw asks for first: thousands of these are gone through in a frame, and they lie in memory as they are written here.) */
function newState(material: THREE.Material, start: number): DrawState {
  return {
    material, start, program: null, materialVersion: -1, lightsKey: '', receive: false, extras: 0, toneMapped: true, sky: 0,
    geometry: null, shape: null, shaped: -1, shared: null, set: null, setStamp: -1, pipe: null, laid: -1, side: -1, filterKey: '',
    mirrored: false, flipped: false, holds: false, origin: null, world: new Float64Array(16).fill(NaN), kept: -1, pass: -1, viewed: -1, total: 0, index: null, vsets: [], records: [], need: CALM,
    size: 0, made: '', vsrc: [], vertices: [], places: null, placesVersion: -1, colours: null, coloursVersion: -1,
    tables: { told: { n: 0 }, heard: 0, epoch: -1, matrices: null, ids: null, colours: null }, seen: [], views: [], filterable: [], sets: [],
  };
}

/** One kind of pass of a frame (the picture; a light's shadow map): what its draws keep between frames. */
interface PassKind {
  id: number;
  shadow: boolean;
  states: WeakMap<THREE.Object3D, DrawState[]>;
  materials: WeakMap<THREE.Material, MaterialState[]>;
  frames: Map<FrameLayout, FrameBlock>;
  values: FrameValues;
  /** By layout, for what takes no shadows and for what does. */
  origins: [Map<ObjectLayout, OriginBlock>, Map<ObjectLayout, OriginBlock>];
  bundle: GPURenderBundleEncoderDescriptor;
  /** The view matrix it was last drawn with, and how often that has been another. */
  view: Float64Array;
  viewed: number;
  /** What it drew last, in its order. */
  solid: Draw[];
  blended: Draw[];
}

/** An object's draw with this geometry, material and group, among those it has had so far. */
function drawOf(draws: Draw[], object: THREE.Object3D, geometry: THREE.BufferGeometry, material: THREE.Material, group: Draw['group']): Draw {
  for (let i = 0; i < draws.length; i++) {
    const d = draws[i]!;
    if (d.material === material && d.geometry === geometry && d.group === group) return d;
  }
  // An object that is given one new material after another: the oldest go.
  if (draws.length >= 64) draws.splice(0, 32);
  const d = drawing(object, geometry, material, group, []);
  draws.push(d);
  return d;
}

/** Whether the ball at `at[i]` (with minus its radius) is wholly behind one of the six planes: three's Frustum.intersectsSphere. */
function outside(sides: Float64Array, at: Float64Array, i: number): boolean {
  const x = at[i]!, y = at[i + 1]!, z = at[i + 2]!, r = at[i + 3]!;
  for (let k = 0; k < 24; k += 4) if (sides[k]! * x + sides[k + 1]! * y + sides[k + 2]! * z + sides[k + 3]! < r) return true;
  return false;
}

/** (Not among the type declarations.) */
const idOf = (m: THREE.Material): number => (m as unknown as { id: number }).id;
// (three has materials in the order they were made before the distance of opaque things. Here it only decides between two in the very same place.)
const nearFirst = (a: Draw, b: Draw) => a.groupOrder - b.groupOrder || a.renderOrder - b.renderOrder || a.z - b.z || idOf(a.material) - idOf(b.material) || a.object.id - b.object.id || a.turn - b.turn;
const farFirst = (a: Draw, b: Draw) => a.groupOrder - b.groupOrder || a.renderOrder - b.renderOrder || b.z - a.z || a.object.id - b.object.id || a.turn - b.turn;
/**
 * Puts a list in order that was in order a frame ago. `last`: that one, by the same pass; it is brought up to date. What is
 * in both goes in the old order, what has come behind it, and then each is moved past those it has passed since: a
 * comparison or two for each where sorting them anew takes eight.
 */
function reorder(list: Draw[], last: Draw[], mark: number, by: (a: Draw, b: Draw) => number): void {
  let n = 0;
  for (let i = 0; i < last.length; i++) {
    const d = last[i]!;
    if (d.seen !== mark) continue;
    d.seen = -1;
    last[n++] = d;
  }
  const old = n;
  for (let i = 0; i < list.length; i++) if (list[i]!.seen === mark) last[n++] = list[i]!;
  last.length = n;
  // Mostly others (the first time, turned round at once), or one that has gone over from the other list.
  if (n !== list.length || n - old > 40) {
    last.length = 0;
    for (const d of list) last.push(d);
    last.sort(by);
  } else
    for (let i = 1; i < n; i++) {
      const d = last[i]!;
      let k = i - 1;
      if (by(last[k]!, d) <= 0) continue;
      do last[k + 1] = last[k]!;
      while (--k >= 0 && by(last[k]!, d) > 0);
      last[k + 1] = d;
    }
  for (let i = 0; i < last.length; i++) list[i] = last[i]!;
}

/** Light uniform names and where three's WebGLLights keeps their values. */
const LIGHT_STATE: Record<string, string> = {
  ambientLightColor: 'ambient',
  lightProbe: 'probe',
  directionalLights: 'directional',
  directionalLightShadows: 'directionalShadow',
  directionalShadowMatrix: 'directionalShadowMatrix',
  spotLights: 'spot',
  spotLightShadows: 'spotShadow',
  spotLightMatrix: 'spotLightMatrix',
  rectAreaLights: 'rectArea',
  pointLights: 'point',
  pointLightShadows: 'pointShadow',
  pointShadowMatrix: 'pointShadowMatrix',
  hemisphereLights: 'hemi',
};

export interface EngineOptions {
  canvas: HTMLCanvasElement;
  antialias: boolean;
  alpha: boolean;
  powerPreference: GPUPowerPreference | undefined;
  gpuCulling: boolean;
  occlusionCulling: boolean;
  timing: boolean;
}

export class Engine {
  readonly resources: Resources;
  private readonly batches: GpuBatches;
  private readonly ctx: GPUCanvasContext;
  private readonly format: GPUTextureFormat;
  private readonly programs = new Map<string, Program>();
  private readonly frameLayouts = new Map<string, FrameLayout>();
  private readonly objectLayouts = new Map<string, ObjectLayout>();
  private readonly programOf = new WeakMap<THREE.Material, { version: number; keys: Map<string, string> }>();
  private readonly failed = new Set<string>();
  private readonly pipes: PipelineStore;
  private readonly layouts = new Map<string, GPUBindGroupLayout>();
  private readonly lights: { setup(l: THREE.Light[]): void; setupView(l: THREE.Light[], c: THREE.Camera): void; state: Record<string, unknown> };
  private readonly materials: { refreshMaterialUniforms(u: unknown, m: THREE.Material, pr: number, h: number, t: unknown): void };
  private readonly shadowTextures = new Map<THREE.Light, { texture: GPUTexture; view: GPUTextureView; size: string; binding: TextureBinding }>();
  private readonly depthMaterials = new Map<string, THREE.MeshDepthMaterial>();
  private readonly depthMaterial = new THREE.MeshDepthMaterial();
  private readonly store: UniformStore;
  /** Kept uniform blocks whose draw or material is gone are given back. */
  private readonly keepers = new FinalizationRegistry<{ at: number; size: number }>((b) => this.store.release(b.at, b.size));
  private depth: GPUTexture | null = null;
  private multisampleColor: GPUTexture | null = null;
  private depthView: GPUTextureView | null = null;
  private dfg: THREE.Texture | null = null;
  /** Which lights there are, and what else of the scene the shaders are made for. */
  private lightsKey = '';
  /** The shadow casters among them, in the order of the shaders' map arrays. */
  private sunCasters: THREE.Light[] = [];
  private spotCasters: THREE.Light[] = [];
  /** A number for which lights those are. */
  private casters = 0;
  private readonly castersOf = new Map<string, number>();
  private frameId = 0;
  private readonly frustum = new THREE.Frustum();
  private readonly projView = new THREE.Matrix4();
  private readonly quadInputs = new QuadInputs();
  private readonly viewport = new THREE.Vector2();
  /** Whether arrays of numbers may lie close together in a uniform block. */
  private readonly standardUniforms = !!navigator.gpu.wgslLanguageFeatures?.has('uniform_buffer_standard_layout');
  private readonly msaa: boolean;
  /** What the last frame drew. `calls` and `triangles`: the commands given and what they draw, without what the card draws by itself (`batchTriangles`). */
  readonly stats = { draws: 0, calls: 0, bundles: 0, triangles: 0, skipped: 0 };

  private constructor(
    readonly device: GPUDevice,
    private readonly gl: THREE.WebGLRenderer,
    private readonly options: EngineOptions,
  ) {
    const { canvas, antialias, alpha } = options;
    const ctx = canvas.getContext('webgpu');
    if (!ctx) throw new Error('EISENKERN: this canvas has a context of another kind already');
    this.ctx = ctx;
    this.msaa = antialias;
    this.format = navigator.gpu.getPreferredCanvasFormat();
    openCanvas(canvas, ctx, { device, format: this.format }, alpha);
    this.pipes = new PipelineStore(device);
    this.resources = new Resources(device, gl, device.features.has('float32-filterable'));
    this.batches = new GpuBatches(device, this.resources, options.gpuCulling, options.occlusionCulling, antialias);
    this.lights = new (WebGLLights as unknown as new (e: unknown) => Engine['lights'])(gl.extensions);
    // (three fills the same arrays every time.)
    for (const name in LIGHT_STATE) this.frameUniforms[name]!.value = this.lights.state[LIGHT_STATE[name]!];
    this.materials = new (WebGLMaterials as unknown as new (r: unknown, p: unknown) => Engine['materials'])(gl, gl.properties);
    this.store = new UniformStore(device);
  }

  static async create(gl: THREE.WebGLRenderer, options: EngineOptions, adapter: GPUAdapter): Promise<Engine> {
    const want = (['float32-filterable', 'indirect-first-instance', ...(options.timing ? ['timestamp-query'] : [])] as GPUFeatureName[]).filter((f) => adapter.features.has(f));
    const { limits } = adapter;
    const device = await adapter.requestDevice({
      requiredFeatures: want,
      requiredLimits: {
        maxSampledTexturesPerShaderStage: limits.maxSampledTexturesPerShaderStage,
        maxSamplersPerShaderStage: limits.maxSamplersPerShaderStage,
        maxUniformBufferBindingSize: limits.maxUniformBufferBindingSize,
        maxBindingsPerBindGroup: limits.maxBindingsPerBindGroup,
        maxBufferSize: limits.maxBufferSize,
        maxStorageBufferBindingSize: limits.maxStorageBufferBindingSize,
      },
    });
    device.addEventListener('uncapturederror', (e) => console.error('[eisenkern] webgpu:', e.error.message));
    try {
      await startTranslator(await translatorModule());
      return new Engine(device, gl, options);
    } catch (error) {
      device.destroy();
      throw error;
    }
  }

  dispose(): void {
    this.ctx.unconfigure();
    this.device.destroy();
  }

  get programCount(): number {
    return this.programs.size;
  }
  get failedCount(): number {
    return this.failed.size;
  }
  get pipelineCount(): number {
    return this.pipes.pipelines.size;
  }

  // ---------------------------------------------------------------------------------------------- ahead of the first frame

  private collecting: Map<string, ShaderPair & { material: THREE.Material }> | null = null;
  /** Draws whose pipeline isn't there ask for it in the background (`precompile`). */
  private rehearsing = false;

  /**
   * Has every shader and pipeline ready before the first frame. First the programs three selects for everything in the
   * scene, in view or not, shown or not, and for its shadows, only as text; they are translated off the main thread. Then the
   * same again to learn which pipelines that takes, all made side by side by the browser, and everything in the scene is
   * put on the card a few milliseconds at a time.
   */
  async precompile(scene: THREE.Scene, camera: THREE.Camera): Promise<void> {
    // (Shapes that are there by now stay: they share large buffers.)
    this.resources.shares = true;
    try {
      scene.updateMatrixWorld();
      const pairs = new Map<string, ShaderPair & { material: THREE.Material }>();
      this.collectLights(scene, camera);
      this.collecting = pairs;
      try {
        this.looks(scene, (o, material) => this.program(o, material, scene, camera));
      } finally {
        this.collecting = null;
      }
      for (const result of await pretranslate(Array.from(pairs.values(), ({ key, vs, fs }) => ({ key, vs, fs })))) {
        if ('error' in result) this.failedProgram(result.key, pairs.get(result.key)!.material, result.error);
        else this.installProgram(result.key, result.program);
      }
      const freight: (() => void)[] = [];
      this.rehearsing = true;
      try {
        // (A program is made for the lights of its scene.)
        this.collectLights(scene, camera);
        this.looks(scene, (o, material, shadow) => {
          const p = this.program(o, material, scene, camera);
          if (!p) return;
          this.load(p, o, material, freight);
          this.prepareMesh(p, o, material, shadow);
        });
      } finally {
        this.rehearsing = false;
      }
      let from = performance.now();
      for (const put of freight) {
        put();
        if (performance.now() - from < 8) continue;
        await breath();
        from = performance.now();
      }
      await this.pipes.settled();
    } finally {
      this.resources.shares = false;
    }
  }

  /** Everything a scene's objects may be drawn with: their materials, and their shadows'. */
  private looks(root: THREE.Scene, visit: (o: THREE.Mesh, material: THREE.Material, shadow: boolean) => void): void {
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh && !(o as THREE.Line).isLine && !(o as unknown as THREE.Points).isPoints && !(o as THREE.Sprite).isSprite) return;
      for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        for (const side of sidesOf(material)) visit(mesh, side, false);
        if (o.castShadow && this.gl.shadowMap.enabled) visit(mesh, this.shadowMaterial(o, material), true);
      }
    });
  }

  /** Materials and shapes that are on the card, or in line for it, for a program (`load`). */
  private readonly loaded = new WeakMap<object, Set<number>>();

  /** What a draw would have to put on the card before it can start: its pictures, its shape. */
  private load(p: Program, mesh: THREE.Mesh, material: THREE.Material, freight: (() => void)[]): void {
    const first = (what: object): boolean => {
      let seen = this.loaded.get(what);
      if (!seen) this.loaded.set(what, (seen = new Set()));
      return !seen.has(p.id) && !!seen.add(p.id);
    };
    if (first(material)) {
      const { uniforms } = this.gl.properties.get(material) as { uniforms?: Record<string, Uniform> };
      for (let i = 0; i < p.bindings.length; i += 2) {
        const b = p.bindings[i]!;
        if (b.source !== FROM_MATERIAL) continue;
        const from = (material as unknown as Record<string, unknown>)[b.name] ?? uniforms?.[b.name]?.value;
        const t = (Array.isArray(from) ? from[Math.max(0, b.index)] : from) as THREE.Texture | null | undefined;
        if (t?.isTexture) freight.push(() => void this.resources.texture(t, b.dim));
      }
    }
    // (Instances and batches have rows of their own to a shape others use too.)
    const own = (mesh as THREE.InstancedMesh).isInstancedMesh || (mesh as unknown as THREE.BatchedMesh).isBatchedMesh;
    if (!first(own ? mesh : mesh.geometry)) return;
    freight.push(() => {
      this.verticesOf(p, mesh);
      if (mesh.geometry.index) this.resources.index(mesh.geometry);
    });
  }

  /** Asks for the pipeline an object will be drawn with. */
  private prepareMesh(p: Program, mesh: THREE.Mesh, material: THREE.Material, shadow: boolean): void {
    const built = this.vertexLayout(p, this.verticesOf(p, mesh));
    if (!built) return;
    // (With the usual way of sampling: what its textures turn out to be is known once they are there.)
    const filterable = p.bindings.map((b) => b.sample === 'float' && (this.device.features.has('float32-filterable') || b.source !== FROM_OBJECT));
    for (let i = 1; i < filterable.length; i += 2) filterable[i] = filterable[i - 1]!;
    const flat = strideOf(mesh) !== 0 || (mesh as unknown as THREE.Points).isPoints === true;
    this.pipeline(p, filterable, built, material, mesh.isMesh && mesh.matrixWorld.determinant() < 0, shadow, flat);
  }

  // ---------------------------------------------------------------------------------------------- programs

  /** The translated program three builds for this object and material (compiled on the oracle once). */
  private program(object: THREE.Object3D, material: THREE.Material, scene: THREE.Scene, camera: THREE.Camera): Program | null {
    const traits = `${(object as THREE.Line).isLine ? 'L' : ''}${(object as unknown as THREE.Points).isPoints ? 'P' : ''}${(object as THREE.InstancedMesh).isInstancedMesh ? 'I' : ''}${(object as THREE.BatchedMesh).isBatchedMesh ? 'B' : ''}${(object as THREE.SkinnedMesh).isSkinnedMesh ? 'S' : ''}${object.receiveShadow ? 'R' : ''}${extrasOf(object)}|${attributesOf(object)}|${material.toneMapped ? '' : 'plain'}|${skyNumber((material as THREE.MeshStandardMaterial).envMap)}|${this.lightsKey}`;
    let known = this.programOf.get(material);
    if (!known || known.version !== material.version) this.programOf.set(material, (known = { version: material.version, keys: new Map() }));
    let key = known.keys.get(traits);
    if (key === undefined) known.keys.set(traits, (key = this.compile(object, material, scene, camera)));
    return key ? (this.programs.get(key) ?? null) : null;
  }

  /** What else of a scene and the page's settings three's programs depend on. */
  private sceneKey(scene: THREE.Scene): string {
    const { gl } = this;
    const fog = scene.fog as (THREE.Fog & THREE.FogExp2) | null;
    return `${fog ? (fog.isFogExp2 ? 'F2' : 'F') : ''}E${skyNumber(scene.environment)},${gl.toneMapping},${gl.outputColorSpace},${gl.shadowMap.enabled ? gl.shadowMap.type : '-'}`;
  }

  /** Says once what a scene asks for and this engine doesn't draw. */
  private lacks(what: string): void {
    if (this.said.has(what)) return;
    this.said.add(what);
    console.warn(`[eisenkern] not supported yet: ${what}`);
  }
  private readonly said = new Set<string>();

  /** Asks three for the program, translates it; returns its key ('' if it can't be drawn). */
  private compile(object: THREE.Object3D, material: THREE.Material, scene: THREE.Scene, camera: THREE.Camera): string {
    const { wireframe, transmission } = material as THREE.MeshPhysicalMaterial;
    if (wireframe) this.lacks('wireframe (it is drawn filled)');
    if (transmission > 0) {
      this.lacks('transmission (the object is left out)');
      return '';
    }
    this.ask(object, material, scene, camera);
    const { currentProgram: prog } = this.gl.properties.get(material) as { currentProgram?: { cacheKey: string; vertexShader: WebGLShader; fragmentShader: WebGLShader } };
    if (!prog) return '';
    const line = (object as THREE.Line).isLine;
    const key = (line ? 'line:' : '') + prog.cacheKey;
    if (this.programs.has(key) || this.collecting?.has(key)) return key;
    if (this.failed.has(key)) return '';
    const glc = this.gl.getContext();
    const vs = (line ? LINE_MARK : '') + (glc.getShaderSource(prog.vertexShader) ?? '');
    const fs = glc.getShaderSource(prog.fragmentShader) ?? '';
    if (this.collecting) {
      this.collecting.set(key, { key, material, vs, fs });
      return key;
    }
    try {
      this.installProgram(key, translateProgram(vs, fs));
      return key;
    } catch (e) {
      this.failedProgram(key, material, e);
      return '';
    }
  }

  /** Has three choose the material's program for an object, and the environment map it reflects. */
  private ask(object: THREE.Object3D, material: THREE.Material, scene: THREE.Scene, camera: THREE.Camera): void {
    const mesh = object as THREE.Mesh;
    const saved = mesh.material;
    mesh.material = material;
    try {
      this.gl.compile(object, camera, scene);
    } finally {
      mesh.material = saved;
    }
    const sky = reflectedBy(material, scene);
    this.asked.set(material, { sky: skyNumber(sky), version: sky?.isRenderTargetTexture ? sky.pmremVersion : 0, scene });
  }
  /** What a material reflected when three was last asked for it, and in which scene. */
  private readonly asked = new WeakMap<THREE.Material, { sky: number; version: number; scene: THREE.Scene }>();

  private failedProgram(key: string, material: THREE.Material, error: unknown): void {
    this.failed.add(key);
    console.warn(`[eisenkern] ${material.type} ${material.name} is not drawn: its shader could not be translated.`, String(error).slice(0, 600));
  }

  private installProgram(key: string, wgsl: WgslProgram): void {
    // What is kept between visits is the same for every device: how a device wants its blocks laid out comes after.
    if (!this.standardUniforms) wgsl = { ...wgsl, vertex: padUniforms(wgsl.vertex), fragment: padUniforms(wgsl.fragment) };
    const structs = wgslStructs(wgsl.vertex);
    const blocks = UNIFORM_BLOCKS.map((b) => structs.get(b.name) ?? { kind: 'struct', name: b.name, members: [], align: 16, size: 16 }) as Program['blocks'];
    const members = blocks.map((b) => b.members!.filter((m) => !m.name.startsWith('xlate_')).map((m) => ({ name: m.alt ?? m.name, offset: m.offset, type: m.type }))) as Program['members'];
    // Include nested struct offsets and array strides, also on padded devices.
    const layout = JSON.stringify(blocks[0]);
    let frame = this.frameLayouts.get(layout);
    if (!frame) this.frameLayouts.set(layout, (frame = { size: blocks[0].size, members: members[0] }));
    let object = objectLayout(members[2]);
    const place = JSON.stringify([blocks[2].size, object]);
    this.objectLayouts.set(place, (object = this.objectLayouts.get(place) ?? object));
    const bindings = bindingsOf(wgsl.fragment, wgsl.vertex, wgsl.layout.samplers);
    this.programs.set(key, {
      id: this.programs.size,
      print: fingerprintOf(wgsl.vertex, wgsl.fragment),
      wgsl,
      blocks,
      members,
      frame,
      object,
      inputs: wgsl.layout.inputs.map((inp) => {
        const col = /^instanceMatrix_c(\d)$/.exec(inp.name);
        return { ...inp, column: col ? Number(col[1]) : -1, integer: /^[iu]/.test(inp.type) };
      }),
      bindings,
      own: bindings.flatMap((b, i) => (b.kind === 'texture' && b.source === FROM_OBJECT ? [i] : [])),
    });
  }

  // ---------------------------------------------------------------------------------------------- pipelines

  private layout(p: Program, filterable: boolean[]): GPUBindGroupLayout {
    const key = `${p.id}:${filterable.join('')}`;
    let l = this.layouts.get(key);
    if (!l) this.layouts.set(key, (l = this.device.createBindGroupLayout({ entries: this.layoutEntries(p, filterable) })));
    return l;
  }

  private layoutEntries(p: Program, filterable: boolean[]): GPUBindGroupLayoutEntry[] {
    const entries: GPUBindGroupLayoutEntry[] = UNIFORM_BLOCKS.map((b) => ({ binding: b.binding, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', hasDynamicOffset: true } }));
    p.bindings.forEach((b, i) => {
      if (b.kind === 'texture') {
        const sampleType: GPUTextureSampleType = b.sample !== 'float' ? b.sample : filterable[i] ? 'float' : 'unfilterable-float';
        entries.push({ binding: b.binding, visibility: b.visibility, texture: { sampleType, viewDimension: b.dim } });
      } else {
        // The sampler pairs with the texture just before it.
        const type: GPUSamplerBindingType = b.compare ? 'comparison' : filterable[i - 1] ? 'filtering' : 'non-filtering';
        entries.push({ binding: b.binding, visibility: b.visibility, sampler: { type } });
      }
    });
    return entries;
  }

  private meshVertex(inst: THREE.InstancedMesh, geometry: THREE.BufferGeometry, slot: VertexSlot, inp: Program['inputs'][number]): VertexSource {
    if (inp.column >= 0 && inst.isInstancedMesh) return slot.resolve(this.resources, inst.instanceMatrix, 'instance');
    if (inp.name === 'instanceColor' && inst.isInstancedMesh) return slot.resolve(this.resources, inst.instanceColor ?? undefined, 'instance');
    const attr = geometry.getAttribute(inp.name);
    return slot.resolve(this.resources, attr, stepOf(attr));
  }

  /** A mesh's vertex inputs for a program, on the card. */
  private verticesOf(p: Program, mesh: THREE.Mesh): VertexSource[] {
    const lineStride = strideOf(mesh);
    const quad = lineStride !== 0 || (mesh as unknown as THREE.Points).isPoints;
    const { index, attributes } = mesh.geometry;
    const loop = (mesh as unknown as THREE.LineLoop).isLineLoop ? { from: 0, to: index?.count ?? attributes.position?.count ?? 0 } : null;
    return p.inputs.map((inp) => {
      const slot = new VertexSlot(inp.column, inp.integer);
      return quad ? slot.resolve(this.resources, this.quadInputs.get(mesh.geometry, inp.name, lineStride, loop), 'instance') : this.meshVertex(mesh as THREE.InstancedMesh, mesh.geometry, slot, inp);
    });
  }

  /** The pipeline a draw takes (null: not there yet, asked for, and nobody waits for it: `rehearsing`). */
  private pipeline(p: Program, filterable: boolean[], built: { layouts: GPUVertexBufferLayout[]; sig: string }, material: THREE.Material, mirrored: boolean, shadow: boolean, flat: boolean): GPURenderPipeline | null {
    const key = pipelineKey(shadow, p.print, filterable.join(''), built.sig, material, mirrored);
    return this.pipes.get(key, () => ({ vertex: p.wgsl.vertex, fragment: p.wgsl.fragment, entries: this.layoutEntries(p, filterable), ...this.shape(built.layouts, material, mirrored, shadow, flat) }), !this.rehearsing);
  }

  /** `flat`: points and lines, which have no far side. */
  private shape(buffers: GPUVertexBufferLayout[], material: THREE.Material, mirrored: boolean, shadow: boolean, flat: boolean): PipelineShape {
    const { side } = material;
    return {
      buffers,
      targets: shadow ? [] : [{ format: this.format, blend: blendOf(material), writeMask: material.colorWrite ? GPUColorWrite.ALL : 0 }],
      primitive: {
        topology: 'triangle-list',
        cullMode: flat || side === THREE.DoubleSide ? 'none' : side === THREE.BackSide ? 'front' : 'back',
        // Front faces turn round where the object is mirrored, and in the (upside-down) shadow pass.
        frontFace: mirrored !== shadow ? 'cw' : 'ccw',
      },
      multisample: this.msaa && !shadow ? { count: 4, alphaToCoverageEnabled: material.alphaToCoverage } : undefined,
      depthStencil: {
        format: shadow ? SHADOW_FORMAT : DEPTH_FORMAT,
        // (WebGL writes no depth where it doesn't test it.)
        depthWriteEnabled: material.depthWrite && material.depthTest,
        depthCompare: !material.depthTest ? 'always' : compareOf(material.depthFunc),
        depthBias: material.polygonOffset ? Math.round(material.polygonOffsetUnits) : 0,
        depthBiasSlopeScale: material.polygonOffset ? material.polygonOffsetFactor : 0,
      },
    };
  }

  // ---------------------------------------------------------------------------------------------- frame

  /** Draws a frame: the shadow maps the lights ask for (`shadow.needsUpdate` / `autoUpdate`), then the scene. */
  frame(scene: THREE.Scene, camera: THREE.Camera): void {
    const { stats, device } = this;
    const { canvas } = this.options;
    stats.draws = stats.calls = stats.bundles = stats.triangles = stats.skipped = 0;
    this.frameId = ++counted.frames;
    this.budget = RECORDS_A_FRAME;
    this.store.begin();
    const { width: w, height: h } = canvas;
    if (!this.depth || this.depth.width !== w || this.depth.height !== h) {
      this.depth?.destroy();
      // Sampled too: the depth pyramid for occlusion culling is built from it.
      this.depth = device.createTexture({ size: [w, h], sampleCount: this.msaa ? 4 : 1, format: DEPTH_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
      this.depthView = this.depth.createView();
      if (this.msaa) {
        this.multisampleColor?.destroy();
        this.multisampleColor = device.createTexture({ size: [w, h], sampleCount: 4, format: this.format, usage: GPUTextureUsage.RENDER_ATTACHMENT });
      }
    }
    if (scene.matrixWorldAutoUpdate) sceneIndex(scene).place();
    if (camera.parent === null && camera.matrixWorldAutoUpdate) camera.updateMatrixWorld();
    this.collectLights(scene, camera);
    this.stockOf(scene, camera);
    const enc = device.createCommandEncoder();
    this.batches.beginFrame();
    this.stamp(enc, 0);
    if (this.gl.shadowMap.enabled) this.shadowPasses(enc, scene, camera);
    const target = this.ctx.getCurrentTexture().createView();
    const view = this.multisampleColor?.createView() ?? target;
    const resolveTarget = this.msaa ? target : undefined;
    const clearValue = this.clearOf(scene);
    this.drawScene(
      enc,
      (load) => enc.beginRenderPass({
        colorAttachments: [{ view, resolveTarget, loadOp: load ? 'load' : 'clear', storeOp: 'store', clearValue }],
        depthStencilAttachment: { view: this.depthView!, depthLoadOp: load ? 'load' : 'clear', depthClearValue: 1, depthStoreOp: 'store' },
        timestampWrites: this.passTime(load ? 'scene 2' : 'scene'),
      }),
      scene, camera, null, camera,
    ).end();
    this.store.upload();
    this.resources.settle();
    this.stamp(enc, 1);
    device.queue.submit([enc.finish()]);
    this.readStamps();
  }

  /** What the picture is before anything is drawn. As three's: a colour behind a scene is not tone mapped. */
  private clearOf(scene: THREE.Scene): GPUColorDict {
    const { background } = scene;
    if (!(background as THREE.Color | null)?.isColor) {
      if (background) this.lacks('a scene.background other than a colour');
      return { r: 0, g: 0, b: 0, a: this.options.alpha ? 0 : 1 };
    }
    (background as THREE.Color).getRGB(this.rgb, this.gl.outputColorSpace);
    return { r: this.rgb.r, g: this.rgb.g, b: this.rgb.b, a: 1 };
  }
  private readonly rgb = { r: 0, g: 0, b: 0 } as THREE.RGB;

  /** The scene's lights as three gathers and orders them (shadow casters first). */
  private collectLights(scene: THREE.Scene, camera: THREE.Camera): void {
    const { shadowMap } = this.gl;
    if (shadowMap.type !== THREE.PCFShadowMap) {
      this.lacks('shadow maps of another type than PCFShadowMap (that one is used)');
      shadowMap.type = THREE.PCFShadowMap;
    }
    if (scene.overrideMaterial) this.lacks('scene.overrideMaterial');
    const list: THREE.Light[] = [];
    sceneIndex(scene).lights(camera.layers, list);
    if (list.some((l) => l.castShadow && (l as THREE.PointLight).isPointLight)) this.lacks("a PointLight's shadow");
    if (list.some((l) => (l as { isSunLight?: boolean }).isSunLight)) this.lacks('SunLight');
    this.lights.setup(list);
    this.lights.setupView(list, camera);
    this.spotMaps.value = this.lights.state.spotLightMap;
    const st = (this.lights.state as { hash?: Record<string, number> }).hash;
    const key = `${st ? Object.values(st).join(',') : list.length}|${this.sceneKey(scene)}`;
    // The very string of last time where it says the same: every draw compares it with the one it was made for.
    this.lightsKey = this.keyOfLights.get(key) ?? (this.keyOfLights.set(key, key), key);
    this.sunCasters = list.filter((l) => l.castShadow && (l as THREE.DirectionalLight).isDirectionalLight);
    this.spotCasters = list.filter((l) => l.castShadow && (l as THREE.SpotLight).isSpotLight);
    const who = `${this.sunCasters.map((l) => l.id).join()}|${this.spotCasters.map((l) => l.id).join()}`;
    let casters = this.castersOf.get(who);
    if (casters === undefined) this.castersOf.set(who, (casters = this.castersOf.size));
    this.casters = casters;
  }
  private readonly keyOfLights = new Map<string, string>();
  private readonly spotMaps: Uniform = { value: undefined };

  /** Shadow maps for the lights that ask for one this frame. */
  private shadowPasses(enc: GPUCommandEncoder, scene: THREE.Scene, camera: THREE.Camera): void {
    const { autoUpdate, needsUpdate } = this.gl.shadowMap;
    if (!autoUpdate && !needsUpdate) return;
    this.gl.shadowMap.needsUpdate = false;
    for (const light of [...this.sunCasters, ...this.spotCasters]) {
      const shadow = (light as THREE.DirectionalLight).shadow;
      let st = this.shadowTextures.get(light);
      if (st && !shadow.autoUpdate && !shadow.needsUpdate) continue;
      const { x, y } = shadow.mapSize;
      const size = `${x}x${y}`;
      if (st?.size !== size) {
        // (As WebGLShadowMap does when it makes a map: whoever set the camera up after the light needn't ask for its matrix.)
        shadow.camera.updateProjectionMatrix();
        st?.texture.destroy();
        const texture = this.device.createTexture({ size: [x, y], format: SHADOW_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
        const view = texture.createView();
        st = { texture, view, size, binding: { view, filterable: false, kind: 'depth' } };
        this.shadowTextures.set(light, st);
        this.changes++;
      }
      shadow.updateMatrices(light as THREE.DirectionalLight & THREE.SpotLight);
      const eye = shadow.camera as THREE.Camera;
      const { view } = st;
      this.drawScene(enc, () => enc.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view, depthLoadOp: 'clear', depthClearValue: 1, depthStoreOp: 'store' }, timestampWrites: this.passTime('shadow') }), scene, eye, light, camera).end();
      shadow.needsUpdate = false;
    }
  }

  /**
   * Takes the scene's drawables this pass sees (layers, frustum), has the batches among them culled by the card (compute,
   * before the pass), begins the pass and draws them; returns the pass to end. `light`: into its shadow map.
   */
  private drawScene(enc: GPUCommandEncoder, begin: (load: boolean) => GPURenderPassEncoder, scene: THREE.Scene, camera: THREE.Camera, light: THREE.Light | null, eye: THREE.Camera): GPURenderPassEncoder {
    const shadow = !!light;
    this.projView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projView);
    if (!shadow) scene.onBeforeRender(this.gl, scene, camera, NOTHING, NOTHING, NOTHING);
    const { solid, blended, gpu } = this;
    solid.length = blended.length = gpu.length = 0;
    // (Which level of detail shows is the view's to say, for its shadows too.)
    this.pick(this.stockOf(scene, eye), eye.layers.mask, shadow);
    const kind = (this.kind = this.kindOf(light ? light.id : 0, shadow));
    reorder(solid, kind.solid, this.marks, nearFirst);
    reorder(blended, kind.blended, this.marks, farFirst);
    const clip = new THREE.Matrix4().multiplyMatrices(DEPTH_01, camera.projectionMatrix);
    if (shadow) clip.premultiply(FLIP_Y);
    // Occlusion in two phases for the main view (gpuBatch.ts): what was seen last frame first, then the rest
    // against the depth pyramid of that, in a second pass that keeps the first's colour and depth.
    const occlude = gpu.length > 0 && !shadow && this.batches.occlusion;
    if (gpu.length) {
      this.batches.cull(enc, gpu, camera, clip, occlude ? 1 : 0, shadow, this.passTime('cull'));
      this.audit(enc);
    }
    let pass = begin(false);
    this.beginPass(scene, camera, clip);
    const replays: Replay[] | undefined = occlude ? [] : undefined;
    // What stands and is as it was comes straight out of its bundles.
    const quick = !shadow && !replays;
    const show = (d: Draw): void => {
      this.draw(pass, d, scene, camera, replays);
      // (Of a thing drawn side by side the page hears once: before the first, after the last.)
      if (d.whole !== d.material && d.material.side !== (shadow ? THREE.BackSide : THREE.FrontSide)) return;
      if (shadow) d.object.onAfterShadow(this.gl, d.object as THREE.Scene, camera, camera, d.geometry, d.whole, d.group as unknown as THREE.Group);
      else d.object.onAfterRender(this.gl, scene, camera, d.geometry, d.whole, d.group as unknown as THREE.Group);
    };
    for (const d of solid) if (!(quick && d.still && this.stands(d, scene, camera))) show(d);
    if (replays) {
      this.flush(pass);
      pass.end();
      this.batches.pyramid(enc, this.depth!, this.depthView!, this.passTime('pyramid'));
      this.batches.cull(enc, gpu, camera, clip, 2, false, this.passTime('cull'));
      this.audit(enc);
      pass = begin(true);
      this.resetBound();
      for (const r of replays) this.replay(pass, r);
    }
    for (const d of blended) if (!(quick && d.still && this.stands(d, scene, camera))) show(d);
    this.flush(pass);
    if (!shadow) scene.onAfterRender(this.gl, scene, camera, NOTHING, NOTHING, NOTHING);
    return pass;
  }

  private marks = 0;
  private readonly kinds = new Map<number, PassKind>();

  private kindOf(key: number, shadow: boolean): PassKind {
    let k = this.kinds.get(key);
    if (!k) {
      k = {
        id: counted.kinds++, shadow, states: new WeakMap(), materials: new WeakMap(), frames: new Map(), values: new FrameValues(), origins: [new Map(), new Map()],
        bundle: { colorFormats: shadow ? [] : [this.format], depthStencilFormat: shadow ? SHADOW_FORMAT : DEPTH_FORMAT, sampleCount: this.msaa && !shadow ? 4 : 1 },
        view: new Float64Array(16).fill(NaN), viewed: 0, solid: [], blended: [],
      };
      this.kinds.set(key, k);
    }
    return k;
  }

  /** Hands over a draw's bundle, if it stands in this pass as it did in the last; else it has to be looked at (`draw`). */
  private stands(d: Draw, scene: THREE.Scene, camera: THREE.Camera): boolean {
    const s = d.standing?.[this.kind.id] as Standing | undefined;
    if (!s || s.epoch !== this.epoch || s.lights !== this.lightsKey || s.due <= this.frameId) return false;
    if (s.moved !== moved.n) {
      // Something that stands has been changed.
      if (!asItWas(d, s)) return false;
      s.moved = moved.n;
    }
    // The first of a pass writes where the eye is, for all that stand at the origin.
    if (s.origin.viewed !== this.kind.viewed && s.origin.pass !== this.passId) return false;
    const many = d.object as THREE.InstancedMesh;
    if (many.isInstancedMesh && (many.count !== s.copies || many.instanceMatrix.version !== s.places || many.instanceColor !== s.colours || (s.colours !== null && s.colours.version !== s.tints))) return false;
    const { m } = s;
    if (m.pass !== this.passId && !this.refresh(m, s.material, d.object, scene, camera)) return false;
    if (m.stamp !== s.stamp || m.at !== s.materialAt || m.frameAt !== s.frameAt) return false;
    this.pending.push(s.bundle);
    this.count(s.calls, s.triangles);
    return true;
  }

  /** Notes a draw that came out of its bundle, if it is of something that stands. */
  private keepStanding(d: Draw, bundle: GPURenderBundle, st: DrawState, m: MaterialState, calls: number, triangles: number): void {
    const { origin } = st;
    const { object, geometry, material } = d;
    // (A hook of the page's on an object may bring other values every time.)
    if (!origin || origin.kept < 0 || !m.direct || m.at !== m.kept || (!d.gpu && hooked(object, material)) || (geometry as THREE.InstancedBufferGeometry).isInstancedBufferGeometry) return;
    // From here on a change to its corners or tables moves the count for all.
    st.shape!.also = st.tables.told.also = moved;
    const list = (d.standing ??= []) as (Standing | undefined)[];
    const had = list[this.kind.id];
    const many = (object as THREE.InstancedMesh).isInstancedMesh ? (object as THREE.InstancedMesh) : null;
    list[this.kind.id] = {
      bundle, material, m, stamp: m.stamp, materialAt: m.at, frameAt: m.frameAt, origin, calls, triangles,
      copies: many?.count ?? 0, places: many?.instanceMatrix.version ?? 0, colours: many?.instanceColor ?? null, tints: many?.instanceColor?.version ?? 0,
      lights: this.lightsKey, epoch: this.epoch, moved: moved.n, shape: st.shape!, shaped: st.shaped, tables: st.tables.told, tabled: st.tables.heard,
      version: st.materialVersion, from: geometry.drawRange.start, most: geometry.drawRange.count,
      // Not all of them in the same frame.
      due: this.frameId + (had ? CHECK : 1 + (this.turns++ % CHECK)),
    };
  }

  /** What the pass at hand draws. */
  private readonly solid: Draw[] = [];
  private readonly blended: Draw[] = [];
  /** The batches among it that are culled by the card before the pass. */
  private readonly gpu: THREE.BatchedMesh[] = [];
  /** The six planes of its view (x, y, z of the normal and the constant each). */
  private readonly sides = new Float64Array(24);
  private readonly stocks = new WeakMap<THREE.Scene, Stock>();
  private stock!: Stock;

  /** What shows of the scene in this frame. `eye` picks the LOD levels: the view's camera, for all its passes. */
  private stockOf(scene: THREE.Scene, eye: THREE.Camera): Stock {
    let s = this.stocks.get(scene);
    if (!s) this.stocks.set(scene, (s = new Stock()));
    if (s.frame === this.frameId) return s;
    this.stock = s;
    s.begin(this.frameId);
    if (scene.visible) sceneIndex(scene).look(eye, this.take);
    s.end();
    return s;
  }

  /** Takes over what the passes have to know of an object that shows (sceneIndex.ts). */
  private readonly take: Visit = (o, kind, block, at) => {
    const mesh = o as THREE.Mesh;
    const { geometry, material: mats } = mesh;
    const draws = (block.kept[at] ??= []) as Draw[];
    if (block.still) {
      const d = draws[0];
      if (d && d.known > this.frameId && d.knownAt === moved.n && d.material === mats && d.geometry === geometry) {
        if (d.material.visible) this.sameRow(mesh, d, block.grouped ? block.within[at]! : null);
        return;
      }
    }
    const gpu = (kind & BATCHED) !== 0 && this.batches.handles(mesh as unknown as THREE.BatchedMesh);
    const group = block.grouped ? block.within[at]! : null;
    if (Array.isArray(mats)) {
      for (const g of geometry.groups) {
        const m = mats[g.materialIndex ?? 0];
        if (m && m.visible) for (const side of sidesOf(m)) this.row(mesh, drawOf(draws, mesh, geometry, side, g), gpu, block.still, group, kind);
      }
    } else if (mats && mats.visible) for (const side of sidesOf(mats)) this.row(mesh, drawOf(draws, mesh, geometry, side, null), gpu, block.still, group, kind);
  };

  /** The row of something that stands, as it was; only what a page does switch over on such things is asked for. */
  private sameRow(mesh: THREE.Mesh, d: Draw, group: THREE.Object3D | null): void {
    d.renderOrder = mesh.renderOrder;
    d.groupOrder = group?.renderOrder ?? 0;
    const s = this.stock;
    const i = s.add(d, d.layers, mesh.castShadow);
    const { at } = s;
    const { rows } = standingRows;
    for (let k = 0, from = d.place; k < ROW; k++) at[i + k] = rows[from + k]!;
    // (Their ball may have become another.)
    if ((d.gpu || (mesh as THREE.InstancedMesh).isInstancedMesh) && !(mesh.frustumCulled && this.ball(mesh, at, i))) at[i + 3] = -Infinity;
  }

  private keepRow(d: Draw, mask: number, at: Float64Array, i: number): void {
    if (d.place < 0) {
      d.place = standingRows.taken;
      standingRows.taken += ROW;
      if (standingRows.taken > standingRows.rows.length) {
        const more = new Float64Array(standingRows.rows.length * 2);
        more.set(standingRows.rows);
        standingRows.rows = more;
      }
    }
    for (let k = 0; k < ROW; k++) standingRows.rows[d.place + k] = at[i + k]!;
    d.layers = mask;
    d.known = this.frameId + (d.known ? CHECK : 1 + (this.turns++ % CHECK));
    d.knownAt = moved.n;
  }

  private row(mesh: THREE.Mesh, d: Draw, gpu: boolean, still: boolean, group: THREE.Object3D | null, kind: number): void {
    const { mask } = mesh.layers;
    d.renderOrder = mesh.renderOrder;
    d.groupOrder = group?.renderOrder ?? 0;
    d.gpu = gpu;
    d.still = still;
    const s = this.stock;
    const sprite = (kind & SPRITE) !== 0;
    const i = s.add(d, mask, mesh.castShadow && !sprite);
    const { at } = s;
    // (The card looks at a batch's instances one by one; whether any is in view at all is not worth working out here.)
    const round = !gpu && (sprite ? spriteBall(mesh as unknown as THREE.Sprite, at, i) : this.ball(mesh, at, i));
    // Sorted by the middle of its ball, as with three: the corners of a thing may lie far from where it stands. Sprites by their place.
    const e = mesh.matrixWorld.elements;
    const middle = round && !sprite;
    at[i + 4] = middle ? at[i]! : e[12]!;
    at[i + 5] = middle ? at[i + 1]! : e[13]!;
    at[i + 6] = middle ? at[i + 2]! : e[14]!;
    at[i + 7] = middle ? 1 : e[15]!;
    if (!round || !mesh.frustumCulled) at[i + 3] = -Infinity;
    if (still && !d.group) this.keepRow(d, mask, at, i);
  }

  /** Lists what a pass draws: what is on its layers (of `casters`, casts a shadow) and in its view. */
  private pick(s: Stock, mask: number, casters: boolean): void {
    const { draws, layers, casts, at, count } = s;
    const mark = ++this.marks;
    const f = this.sides;
    this.frustum.planes.forEach((p, k) => f.set([p.normal.x, p.normal.y, p.normal.z, p.constant], k * 4));
    const e = this.projView.elements;
    const zx = e[2]!, zy = e[6]!, zz = e[10]!, zw = e[14]!;
    for (let i = 0, k = 0; i < count; i++, k += ROW) {
      if ((layers[i]! & mask) === 0 || (casters && casts[i] === 0) || outside(f, at, k)) continue;
      const d = draws[i]!;
      d.turn = i;
      d.seen = mark;
      d.z = zx * at[k + 4]! + zy * at[k + 5]! + zz * at[k + 6]! + zw * at[k + 7]!;
      if (d.gpu) this.gpu.push(d.object as THREE.BatchedMesh);
      // (Shadows have no order to keep.)
      (d.material.transparent && !casters ? this.blended : this.solid).push(d);
    }
  }

  /** The ball round an object in the world, into four numbers of `out` (the radius with a minus); false: it has none. */
  private ball(o: THREE.Mesh, out: Float64Array, i: number): boolean {
    // Instanced, batched and skinned meshes have one of their own.
    const by = ((o as unknown as THREE.InstancedMesh).boundingSphere !== undefined ? o : o.geometry) as unknown as { boundingSphere: THREE.Sphere | null; computeBoundingSphere(): void };
    if (!by.boundingSphere) by.computeBoundingSphere();
    const s = by.boundingSphere;
    if (!s) return false;
    // three's Sphere.applyMatrix4.
    const e = o.matrixWorld.elements;
    const { x, y, z } = s.center;
    const w = 1 / (e[3]! * x + e[7]! * y + e[11]! * z + e[15]!);
    out[i] = (e[0]! * x + e[4]! * y + e[8]! * z + e[12]!) * w;
    out[i + 1] = (e[1]! * x + e[5]! * y + e[9]! * z + e[13]!) * w;
    out[i + 2] = (e[2]! * x + e[6]! * y + e[10]! * z + e[14]!) * w;
    out[i + 3] = -s.radius * Math.sqrt(Math.max(e[0]! * e[0]! + e[1]! * e[1]! + e[2]! * e[2]!, e[4]! * e[4]! + e[5]! * e[5]! + e[6]! * e[6]!, e[8]! * e[8]! + e[9]! * e[9]! + e[10]! * e[10]!));
    return true;
  }

  // ---------------------------------------------------------------------------------------------- timing

  /** What the card took for the last frame that has been read back (ms), by kind of pass; null: not measured. */
  gpuTime: { total: number; passes: Map<string, number> } | null = null;
  /** Triangles the card decided to draw by itself in that frame. */
  batchTriangles = 0;
  private stamps: { set: GPUQuerySet; resolve: GPUBuffer; free: GPUBuffer[] } | null = null;
  private stampN = 2;
  private stampLabels: string[] = [];
  private audits = 0;
  private static readonly STAMPS = 128;
  /** Behind the timestamps in the buffer they are read from: batches' draws. */
  private static readonly AUDIT = 1 << 16;

  /** Timestamps round a pass (`label` names its kind), or undefined when not timing. */
  private passTime(label: string): GPURenderPassTimestampWrites | undefined {
    if (!this.stamps || this.stampN + 2 > Engine.STAMPS) return undefined;
    const i = this.stampN;
    this.stampN += 2;
    this.stampLabels.push(label);
    return { querySet: this.stamps.set, beginningOfPassWriteIndex: i, endOfPassWriteIndex: i + 1 };
  }

  /** A timestamp at the start (0) or end (1) of the frame's work: an empty compute pass carrying it. */
  private stamp(enc: GPUCommandEncoder, at: 0 | 1): void {
    if (!this.options.timing || !this.device.features.has('timestamp-query')) return;
    const size = Engine.STAMPS * 8 + Engine.AUDIT;
    this.stamps ??= {
      set: this.device.createQuerySet({ type: 'timestamp', count: Engine.STAMPS }),
      resolve: this.device.createBuffer({ size, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST }),
      free: [],
    };
    const { set, resolve, free } = this.stamps;
    if (at === 0) {
      this.stampN = 2;
      this.stampLabels = [];
      this.audits = 0;
    }
    enc.beginComputePass({ timestampWrites: at === 0 ? { querySet: set, beginningOfPassWriteIndex: 0 } : { querySet: set, endOfPassWriteIndex: 1 } }).end();
    if (at === 0) return;
    enc.resolveQuerySet(set, 0, this.stampN, resolve, 0);
    const buffer = free.pop() ?? this.device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    enc.copyBufferToBuffer(resolve, 0, buffer, 0, size);
    this.reading = { buffer, labels: this.stampLabels, audits: this.audits };
  }
  private reading: { buffer: GPUBuffer; labels: string[]; audits: number } | null = null;

  /** Takes down how much the card has found to draw of the batches just culled. */
  private audit(enc: GPUCommandEncoder): void {
    if (!this.stamps) return;
    for (const mesh of this.gpu) {
      const at = this.batches.placeOf(mesh, false);
      if (!at || this.audits + at.source.size > Engine.AUDIT) continue;
      enc.copyBufferToBuffer(at.source, 0, this.stamps.resolve, Engine.STAMPS * 8 + this.audits, at.source.size);
      this.audits += at.source.size;
    }
  }

  private readStamps(): void {
    const r = this.reading;
    if (!r || !this.stamps) return;
    this.reading = null;
    const { free } = this.stamps;
    void r.buffer.mapAsync(GPUMapMode.READ).then(
      () => {
        const range = r.buffer.getMappedRange();
        const t = new BigUint64Array(range, 0, Engine.STAMPS);
        const took = (a: number, b: number): number => Number(t[b]! - t[a]!) / 1e6;
        const passes = new Map<string, number>();
        r.labels.forEach((label, k) => {
          const ms = took(2 + k * 2, 3 + k * 2);
          if (ms >= 0 && ms < 1000) passes.set(label, (passes.get(label) ?? 0) + ms);
        });
        const args = new Uint32Array(range, Engine.STAMPS * 8, r.audits / 4);
        let entries = 0;
        for (let i = 0; i < args.length; i += 5) entries += args[i]! * args[i + 1]!;
        const total = took(0, 1);
        r.buffer.unmap();
        free.push(r.buffer);
        if (total > 0 && total < 1000) this.gpuTime = { total, passes };
        this.batchTriangles = entries / 3;
      },
      // (The device has gone.)
      () => {},
    );
  }

  // ---------------------------------------------------------------------------------------------- uniforms and textures

  /** The depth material three would draw this object's shadow with. */
  private shadowMaterial(object: THREE.Object3D, material: THREE.Material): THREE.Material {
    const custom = (object as THREE.Mesh).customDepthMaterial;
    let result: THREE.Material = custom ?? this.depthMaterial;
    const m = material as THREE.MeshStandardMaterial;
    if (!custom && ((m.alphaMap && m.alphaTest > 0) || (m.map && m.alphaTest > 0) || (m.displacementMap && m.displacementScale !== 0) || m.alphaToCoverage)) {
      let c = this.depthMaterials.get(material.uuid);
      if (!c) this.depthMaterials.set(material.uuid, (c = this.depthMaterial.clone()));
      result = c;
    }
    const r = result as THREE.MeshDepthMaterial;
    r.visible = material.visible;
    r.side = material.shadowSide ?? (material.side === THREE.FrontSide ? THREE.BackSide : material.side === THREE.BackSide ? THREE.FrontSide : THREE.DoubleSide);
    r.alphaMap = m.alphaMap ?? null;
    r.alphaTest = m.alphaToCoverage ? 0.5 : m.alphaTest;
    r.map = m.map ?? null;
    r.displacementMap = m.displacementMap ?? null;
    r.displacementScale = m.displacementScale ?? 1;
    r.displacementBias = m.displacementBias ?? 0;
    return result;
  }

  private readonly modelView = new THREE.Matrix4();
  private readonly normalMat = new THREE.Matrix3();
  private readonly camPos = new THREE.Vector3();
  private kind!: PassKind;
  /** Uniform values written in a pass are good for that pass, including its occlusion replay. */
  private passId = 0;
  private readonly passProj = new THREE.Matrix4();
  /** Counts what may have become another texture view or shadow map without the texture saying so. */
  private changes = 0;
  private epoch = 0;
  /** The camera's and the light rig's uniforms, as this pass has them. */
  private readonly frameUniforms: Record<string, Uniform> = Object.fromEntries(
    ['engineViewport', 'projectionMatrix', 'viewMatrix', 'cameraPosition', 'isOrthographic', 'toneMappingExposure', 'logDepthBufFC', 'fogColor', 'fogDensity', 'fogNear', 'fogFar', ...Object.keys(LIGHT_STATE)]
      .map((name) => [name, { value: undefined }]),
  );
  /** Bundles to run next, in drawing order. */
  private readonly pending: GPURenderBundle[] = [];
  /** Draws that may still be recorded in this frame. */
  private budget = 0;
  /** What the pass has set, so repeats are skipped. */
  private readonly bound: { pipe: GPURenderPipeline | null; group: GPUBindGroup | null; offsets: Uint32Array; vbufs: (GPUBuffer | null)[]; voffs: number[]; index: GPUBuffer | null; indexAt: number } = {
    pipe: null, group: null, offsets: new Uint32Array(3), vbufs: [], voffs: [], index: null, indexAt: 0,
  };

  private resetBound(): void {
    this.bound.pipe = null;
    this.bound.group = null;
    this.bound.vbufs.length = 0;
    this.bound.voffs.length = 0;
    this.bound.index = null;
  }

  private replay(pass: GPURenderPassEncoder, r: Replay): void {
    pass.setPipeline(r.pipe);
    pass.setBindGroup(0, r.group, r.offsets, 0, 3);
    r.vsets.forEach((v, i) => pass.setVertexBuffer(i, v.buffer, v.offset, v.size));
    pass.setIndexBuffer(r.index.buffer, r.index.format, r.index.offset, r.index.size);
    this.batches.draw(pass, r.mesh, false);
    this.stats.draws++;
    this.stats.calls += this.batches.placeOf(r.mesh, false)!.count;
  }

  /** What three's shaders are to know of a mesh's morph targets: three works it out and tells a program of ours. */
  private morphsOf(mesh: THREE.Mesh): Record<string, unknown> {
    this.morphs ??= new (WebGLMorphtargets as unknown as new (gl: unknown, capabilities: unknown, textures: unknown) => { update(o: THREE.Mesh, g: THREE.BufferGeometry, program: unknown): void })(this.gl.getContext(), this.gl.capabilities, null);
    const told: Record<string, unknown> = {};
    this.morphs.update(mesh, mesh.geometry, { getUniforms: () => ({ setValue: (_: unknown, name: string, value: unknown) => void (told[name] = value) }) });
    return told;
  }
  private morphs: { update(o: THREE.Mesh, g: THREE.BufferGeometry, program: unknown): void } | null = null;

  /** Starts a pass's caches (drawScene). `proj`: what the pass draws with, depth 0..1. */
  private beginPass(scene: THREE.Scene, camera: THREE.Camera, proj: THREE.Matrix4): void {
    this.passId = ++counted.passes;
    this.epoch = this.changes + this.resources.changes + this.batches.moved;
    this.air = this.skyOf(scene);
    if (put16(this.kind.view, camera.matrixWorldInverse.elements)) this.kind.viewed++;
    this.passProj.copy(proj);
    this.camPos.setFromMatrixPosition(camera.matrixWorld);
    const u = this.frameUniforms;
    const fog = scene.fog as (THREE.Fog & THREE.FogExp2) | null;
    u.engineViewport!.value = this.viewport.set(this.depth!.width, this.depth!.height);
    u.projectionMatrix!.value = this.passProj;
    u.viewMatrix!.value = camera.matrixWorldInverse;
    u.cameraPosition!.value = this.camPos;
    u.isOrthographic!.value = (camera as THREE.OrthographicCamera).isOrthographicCamera === true;
    u.toneMappingExposure!.value = this.gl.toneMappingExposure;
    u.logDepthBufFC!.value = 2.0 / (Math.log((camera as THREE.PerspectiveCamera).far + 1.0) / Math.LN2);
    // (three's shaders mix the fog in after the tone mapping: its colour is the screen's.)
    u.fogColor!.value = fog ? fog.color.getRGB(this.fogRgb, this.gl.outputColorSpace) : undefined;
    u.fogDensity!.value = fog?.density;
    u.fogNear!.value = fog?.near;
    u.fogFar!.value = fog?.far;
    // Empty, unless a frame was cut short by an error.
    this.pending.length = 0;
    this.resetBound();
  }
  private readonly fogRgb = { r: 0, g: 0, b: 0 } as THREE.RGB;

  /** A block with a place for good, given back once `keeper` is gone (-1: no room). `busy`: it follows the camera. */
  private keep(keeper: object, size: number, busy: boolean): number {
    const at = this.store.keep(size, busy);
    if (at >= 0) this.keepers.register(keeper, { at, size });
    return at;
  }

  /** Where the pass's values are for this material's shader, written if they have to be (-1: no room). */
  private frameBlock(m: MaterialState): number {
    const { frame } = m.program;
    const { kind, store } = this;
    let b = (m.frame ??= kind.frames.get(frame) ?? null);
    if (!b) {
      b = m.frame = { kept: -1, at: -1, pass: -1, parts: kind.values.parts(frame.members, this.frameUniforms) };
      b.kept = this.keep(b, frame.size, true);
      kind.frames.set(frame, b);
    }
    if (b.pass === this.passId) return b.at;
    if ((b.at = b.kept >= 0 ? b.kept : store.block(frame.size)) < 0) return -1;
    if (FrameValues.copy(b.parts, store.words, b.at, this.passId, b.kept < 0) && b.kept >= 0) store.mark(b.kept, frame.size);
    b.pass = this.passId;
    return b.at;
  }

  private materialState(p: Program, material: THREE.Material): MaterialState {
    let list = this.kind.materials.get(material);
    if (!list) this.kind.materials.set(material, (list = []));
    let m = list.find((x) => x.program === p);
    if (!m) {
      m = { ...bound(), program: p, uniforms: {}, direct: null, writer: NO_WRITER, frame: null, kept: -1, at: 0, frameAt: 0, pass: -1, stamp: 0, epoch: -1, told: { n: 0 }, heard: 0, casters: 0, sky: undefined, holders: [], held: [], settled: false, turn: this.turns++, laid: -1, props: null, air: -1 };
      m.seen = p.bindings.map(unseen);
      // (Shaders of the page's own mostly have numbers that are others in every frame.)
      m.kept = this.keep(m, p.blocks[1].size, (material as THREE.ShaderMaterial).isShaderMaterial === true);
      list.push(m);
    }
    // (Its program was asked for anew: three may have made its uniforms anew.)
    m.settled = false;
    return m;
  }
  private turns = 0;

  /** Brings a material up to this pass: its values as three refreshes them before a draw, and its textures. */
  private refresh(m: MaterialState, material: THREE.Material, object: THREE.Object3D, scene: THREE.Scene, camera: THREE.Camera): boolean {
    // three looks what a material reflects at every draw, and keeps that with the material, whatever scene it was last asked for.
    const sky = reflectedBy(material, scene);
    const asked = this.asked.get(material);
    if (!asked || asked.sky !== skyNumber(sky) || asked.version !== (sky?.isRenderTargetTexture ? sky.pmremVersion : 0) || (sky && asked.scene !== scene)) this.ask(object, material, scene, camera);
    const due = (this.frameId + m.turn) % CHECK === 0;
    if (m.settled && !due && m.pass !== this.passId) return this.again(m, scene);
    const p = m.program;
    m.laid = this.laid(material);
    const props = this.gl.properties.get(material) as { uniforms?: Record<string, Uniform> } & Reflected;
    const { uniforms } = props;
    if (!uniforms) {
      // three knows nothing of it any more: its hidden context was lost and given back, or the material was disposed of
      // and is drawn again. It is asked for the program anew, and this frame does without.
      this.programOf.delete(material);
      return false;
    }
    if (uniforms !== m.uniforms) {
      // three made them anew (another program for the material).
      m.uniforms = uniforms;
      m.direct = MaterialWriter.for(material, p.members[1], p.bindings, uniforms);
      m.writer = new BlockWriter(p.members[1], uniforms);
      m.seen = p.bindings.map(unseen);
      m.epoch = -1;
    }
    if (!m.direct) {
      const pixels = this.gl.getPixelRatio();
      if ((material as THREE.ShaderMaterial).isShaderMaterial) (material as THREE.ShaderMaterial).uniformsNeedUpdate = false;
      else this.materials.refreshMaterialUniforms(uniforms, material, pixels, this.options.canvas.height / pixels, null);
      const lit = material as THREE.MeshStandardMaterial & THREE.MeshLambertMaterial & THREE.MeshPhongMaterial;
      if ((lit.isMeshStandardMaterial || lit.isMeshLambertMaterial || lit.isMeshPhongMaterial) && lit.envMap === null && scene.environment !== null && uniforms.envMapIntensity)
        uniforms.envMapIntensity.value = scene.environmentIntensity;
    }
    const frameAt = this.frameBlock(m);
    if (frameAt < 0) return false;
    const { store } = this;
    const { size } = p.blocks[1];
    let at = m.kept;
    // Changed between two draws of one pass: the first draw's stay.
    if (at < 0 || m.pass === this.passId) at = store.block(size);
    if (at < 0) return false;
    store.words.other = false;
    if (m.direct) m.direct.write(store.words, at, material, props, scene, at === m.kept);
    else m.writer.write(store.words, at);
    if (store.words.other && at === m.kept) store.mark(at, size);
    m.at = at;
    m.frameAt = frameAt;
    if (!this.sameTextures(m, props.envMap)) this.lookUp(m, props.envMap);
    m.pass = this.passId;
    m.props = props;
    if (m.settled && m.direct?.changed) {
      m.settled = false;
      unsettle(material);
    } else if (!m.settled && due) m.settled = !!m.direct && at === m.kept && settled(material);
    return true;
  }

  private readonly lays = new WeakMap<THREE.Material, { frame: number; n: number; flags: number; numbers: Float64Array }>();

  /**
   * A number for how a material is laid on the picture: what three hands to WebGL at every draw, without waiting for
   * `needsUpdate`, and WebGPU has in the pipeline. It is another one when any of it is (WebGLState.setMaterial; the side is the
   * draw's to ask, shadow maps share a material between the sides). Looked at once a frame.
   */
  private laid(m: THREE.Material): number {
    let l = this.lays.get(m);
    if (!l) this.lays.set(m, (l = { frame: -1, n: -1, flags: -1, numbers: new Float64Array(8) }));
    if (l.frame === this.frameId) return l.n;
    l.frame = this.frameId;
    const flags = (m.transparent ? 1 : 0) | (m.depthTest ? 2 : 0) | (m.depthWrite ? 4 : 0) | (m.colorWrite ? 8 : 0) | (m.polygonOffset ? 16 : 0) | (m.alphaToCoverage ? 32 : 0) | (m.premultipliedAlpha ? 64 : 0) | (m.blending << 7) | (m.depthFunc << 11);
    let other = flags !== l.flags;
    l.flags = flags;
    const { numbers } = l;
    const same = (k: number, v: number): void => {
      if (numbers[k] === v) return;
      numbers[k] = v;
      other = true;
    };
    if (m.polygonOffset) {
      same(0, m.polygonOffsetFactor);
      same(1, m.polygonOffsetUnits);
    }
    if (m.blending === THREE.CustomBlending) {
      same(2, m.blendSrc);
      same(3, m.blendDst);
      same(4, m.blendEquation);
      same(5, m.blendSrcAlpha ?? -1);
      same(6, m.blendDstAlpha ?? -1);
      same(7, m.blendEquationAlpha ?? -1);
    }
    if (other) l.n = ++counted.lays;
    return l.n;
  }

  /** The same for a material that is as it was: what follows the scene and the pass, and what patches brought. */
  private again(m: MaterialState, scene: THREE.Scene): boolean {
    const frameAt = this.frameBlock(m);
    if (frameAt < 0) return false;
    // Under the same sky, and with nothing of a patch's that changes, its block holds what it held.
    if (m.direct!.loose || m.air !== this.air) {
      const { store } = this;
      store.words.other = false;
      m.direct!.rewrite(store.words, m.kept, m.props!, scene);
      if (store.words.other) store.mark(m.kept, m.program.blocks[1].size);
      m.air = this.air;
    }
    m.at = m.kept;
    m.frameAt = frameAt;
    const sky = m.props!.envMap;
    if (!this.sameTextures(m, sky)) this.lookUp(m, sky);
    m.pass = this.passId;
    return true;
  }

  /** Whether every texture of a material is certainly the one it was when they were last looked up. */
  private sameTextures(m: MaterialState, sky: THREE.Texture | undefined): boolean {
    if (m.epoch !== this.epoch || m.told.n !== m.heard || m.casters !== this.casters || m.sky !== sky) return false;
    const { holders, held } = m;
    for (let i = 0; i < holders.length; i++) if (holders[i]!.value !== held[i]) return false;
    return true;
  }

  /** The number of a scene's sky as it is now: another one when its picture, brightness or turn is. */
  private skyOf(scene: THREE.Scene): number {
    let s = this.skies.get(scene);
    if (!s) this.skies.set(scene, (s = { n: -1, picture: null, bright: 0, x: 0, y: 0, z: 0, order: '' }));
    const { environment, environmentIntensity } = scene;
    const { x, y, z, order } = scene.environmentRotation;
    if (s.n >= 0 && s.picture === environment && s.bright === environmentIntensity && s.x === x && s.y === y && s.z === z && s.order === order) return s.n;
    Object.assign(s, { n: counted.skies++, picture: environment, bright: environmentIntensity, x, y, z, order });
    return s.n;
  }
  private readonly skies = new WeakMap<THREE.Scene, { n: number; picture: THREE.Texture | null; bright: number; x: number; y: number; z: number; order: string }>();
  /** That number, for the pass at hand. */
  private air = -1;

  /** Finds a material's textures: for each binding the view and sampler it needs now. */
  private lookUp(m: MaterialState, sky: THREE.Texture | undefined): void {
    const { bindings } = m.program;
    const { uniforms, holders, held } = m;
    /** Whether `sameTextures` can tell next time. */
    let sure = true;
    m.heard = m.told.n;
    holders.length = held.length = 0;
    // bindingsOf emits a texture and its sampler in adjacent slots.
    for (let i = 0; i < bindings.length; i += 2) {
      const b = bindings[i]!;
      const seen = m.seen[i]!;
      let from: unknown;
      switch (b.source) {
        case FROM_OBJECT:
          continue;
        case FROM_SUN:
          from = this.sunCasters[Math.max(0, b.index)];
          break;
        case FROM_SPOT:
          from = this.spotCasters[Math.max(0, b.index)];
          break;
        case FROM_DFG:
          from = this.dfg ??= getDFGLUT() as THREE.Texture;
          break;
        default: {
          // (Of the pictures spot lights shine through, three's record has those of the time it was made.)
          const uniform = (seen.uniform ??= b.name === 'spotLightMap' ? this.spotMaps : uniforms[b.name]);
          from = uniform?.value;
          if (uniform) {
            holders.push(uniform);
            held.push(from);
          }
          // One that comes later, a list of textures: asked every time.
          if (!uniform || Array.isArray(from)) sure = false;
          if (Array.isArray(from)) from = from[Math.max(0, b.index)];
          if (b.source === FROM_SKY && !from) from = sky;
          if ((from as THREE.Texture | null | undefined)?.isTexture) watchTexture(from as THREE.Texture, m.told);
        }
      }
      if (this.look(bindings, i, seen, from, m)) m.stamp++;
      // Not there yet.
      if (seen.from === UNSEEN) sure = false;
    }
    m.epoch = sure ? this.epoch : -1;
    m.casters = this.casters;
    m.sky = sky;
  }

  /** Whether the binding at `i` now needs another view or sampler than it had; `from`: the texture or the light it comes from. */
  private look(bindings: BindingInfo[], i: number, seen: Seen, from: unknown, into: Bound): boolean {
    const b = bindings[i]!;
    const cast = b.source === FROM_SUN || b.source === FROM_SPOT;
    const tex = !cast && (from as THREE.Texture | null | undefined)?.isTexture ? (from as THREE.Texture) : null;
    if (from === seen.from && seen.epoch === this.epoch && (!tex || (tex.version === seen.version && samplingOf(tex) === seen.sampling))) return false;
    const found = cast ? this.shadowTextures.get(from as THREE.Light)?.binding : tex && this.resources.texture(tex, b.dim);
    // One that is not there yet (a picture still loading) is asked for again next time.
    seen.from = found || !from ? from : UNSEEN;
    seen.epoch = this.epoch;
    if (tex) {
      seen.version = tex.version;
      seen.sampling = samplingOf(tex);
    }
    return this.use(bindings, i, found && (b.sample === 'depth') === (found.kind === 'depth') ? found : this.resources.dummy(b.sample, b.dim), tex, into);
  }

  private use(bindings: BindingInfo[], i: number, binding: TextureBinding, tex: THREE.Texture | null, into: Bound): boolean {
    const sampler = this.resources.sampler(tex, { compare: bindings[i + 1]!.compare, filtering: binding.filterable });
    if (into.views[i] === binding.view && into.views[i + 1] === sampler) return false;
    into.views[i] = binding.view;
    into.views[i + 1] = sampler;
    into.filterable[i] = into.filterable[i + 1] = binding.filterable;
    return true;
  }

  /** The textures of the object itself (batches, bones); true if one is another now. */
  private ownTextures(st: DrawState, p: Program, object: THREE.Object3D, gpu: boolean): boolean {
    const batch = object as unknown as { _matricesTexture?: THREE.Texture; _indirectTexture?: THREE.Texture; _colorsTexture?: THREE.Texture };
    // A batch's tables stay as long as it does, and say so when something in them moves (changeWatch.ts).
    const { tables } = st;
    const known = !!object && (object as THREE.BatchedMesh).isBatchedMesh === true;
    if (known && tables.epoch === this.epoch && tables.told.n === tables.heard && tables.matrices === batch._matricesTexture && tables.ids === batch._indirectTexture && tables.colours === batch._colorsTexture) return false;
    tables.heard = tables.told.n;
    tables.epoch = known ? this.epoch : -1;
    tables.matrices = batch._matricesTexture;
    tables.ids = batch._indirectTexture;
    tables.colours = batch._colorsTexture;
    let changed = false;
    p.own.forEach((i, k) => {
      const b = p.bindings[i]!;
      const seen = (st.seen[k] ??= unseen());
      let from: THREE.Texture | null | undefined;
      if (b.name === 'batchingIdTexture') {
        const view = this.batches.ids(object as THREE.BatchedMesh, gpu);
        if (this.use(p.bindings, i, { view, filterable: false, kind: 'uint' }, null, st)) changed = true;
        return;
      }
      if (b.name === 'batchingTexture') from = batch._matricesTexture;
      else if (b.name === 'batchingColorTexture') from = batch._colorsTexture;
      else if (b.name === 'morphTargetsTexture' || b.name === 'morphTexture') from = this.morphsOf(object as THREE.Mesh)[b.name] as THREE.Texture | undefined;
      else {
        const { skeleton } = object as THREE.SkinnedMesh;
        if (skeleton) {
          if (!skeleton.boneTexture) skeleton.computeBoneTexture();
          // (Once a frame, for all its passes.)
          if (this.posed.get(skeleton) !== this.frameId) skeleton.update();
          this.posed.set(skeleton, this.frameId);
          from = skeleton.boneTexture;
        }
      }
      if (known && from) watchTexture(from, tables.told);
      if (this.look(p.bindings, i, seen, from, st)) changed = true;
      // Not there yet.
      if (seen.from === UNSEEN) tables.epoch = -1;
    });
    return changed;
  }
  private readonly posed = new WeakMap<THREE.Skeleton, number>();

  /** The bind group for the views in `holder` (and the material's, for a draw with textures of its own). */
  private groupFor(p: Program, holder: Bound, m: MaterialState): GroupSet {
    if (holder !== m)
      p.bindings.forEach((b, i) => {
        if (b.source === FROM_OBJECT) return;
        holder.views[i] = m.views[i]!;
        holder.filterable[i] = m.filterable[i]!;
      });
    holder.setStamp = m.stamp;
    const { views, filterable, sets } = holder;
    let set = sets.find((x) => x.views.every((view, i) => view === views[i]));
    if (!set) {
      const entries: GPUBindGroupEntry[] = p.blocks.map((b, i) => ({ binding: i, resource: { buffer: this.store.buffer, size: Math.max(16, b.size) } }));
      p.bindings.forEach((b, i) => entries.push({ binding: b.binding, resource: views[i]! }));
      set = { views: views.slice(), group: this.device.createBindGroup({ layout: this.layout(p, filterable), entries }), filterable: filterable.slice(), filterKey: filterable.join('') };
      if (sets.length >= 8) sets.shift();
      sets.push(set);
    }
    return (holder.set = set);
  }

  /**
   * The object's block for this draw (-1: no room). Written only when the object moved, or the view it is seen from
   * where the shader wants that; what stands at the origin shares one a pass.
   */
  private objectBlock(st: DrawState, p: Program, object: THREE.Object3D, camera: THREE.Camera, uniforms: Record<string, Uniform>): number {
    const { store, kind } = this;
    const { size } = p.blocks[2];
    const o = p.object;
    const e = object.matrixWorld.elements;
    if (put16(st.world, e)) {
      st.holds = false;
      st.flipped = object.matrixWorld.determinant() < 0;
      st.origin = null;
      if (!o.rest.length && atOrigin(e)) {
        const those = kind.origins[object.receiveShadow ? 1 : 0];
        let b = those.get(o);
        if (!b) {
          those.set(o, (b = { kept: -1, at: -1, pass: -1, viewed: -1 }));
          b.kept = this.keep(b, size, true);
        }
        st.origin = b;
      }
    }
    const { origin } = st;
    if (origin) {
      if (origin.pass !== this.passId && (origin.kept < 0 || origin.viewed !== kind.viewed)) {
        if ((origin.at = origin.kept >= 0 ? origin.kept : store.block(size)) < 0) return -1;
        this.writeObject(origin.at, origin.kept, size, o, object, camera, uniforms);
        origin.pass = this.passId;
        origin.viewed = kind.viewed;
      }
      return origin.at;
    }
    const seen = o.modelView >= 0 || o.normal >= 0 ? kind.viewed : 0;
    if (st.holds && st.viewed === seen && !o.rest.length) {
      st.pass = this.passId;
      return st.kept;
    }
    if (st.kept === -1) {
      st.kept = store.keep(size, o.modelView >= 0 || o.normal >= 0);
      if (st.kept < 0) st.kept = -2;
      else this.keepers.register(st, { at: st.kept, size }, st);
    }
    // A second draw with other values in the same pass: the first one's stay.
    const once = st.kept < 0 || st.pass === this.passId;
    const at = once ? store.block(size) : st.kept;
    if (at < 0) return -1;
    this.writeObject(at, st.kept, size, o, object, camera, uniforms);
    st.pass = this.passId;
    st.holds = !once;
    st.viewed = seen;
    return at;
  }

  private writeObject(at: number, kept: number, size: number, o: ObjectLayout, object: THREE.Object3D, camera: THREE.Camera, uniforms: Record<string, Uniform>): void {
    const { words } = this.store;
    const base = at >> 2;
    const world = object.matrixWorld;
    words.other = false;
    if (o.model >= 0) mat4(words, base + o.model, world.elements);
    if (o.modelView >= 0 || o.normal >= 0) {
      this.modelView.multiplyMatrices(camera.matrixWorldInverse, world);
      if (o.modelView >= 0) mat4(words, base + o.modelView, this.modelView.elements);
      if (o.normal >= 0) mat3(words, base + o.normal, this.normalMat.getNormalMatrix(this.modelView).elements);
    }
    if (o.receive >= 0) {
      const receives = object.receiveShadow ? 1 : 0;
      if (words.i32[base + o.receive] !== receives) {
        words.i32[base + o.receive] = receives;
        words.other = true;
      }
    }
    for (const m of o.rest) {
      const value = m.name === 'center' ? ((object as THREE.Sprite).center ?? uniforms.center?.value) : m.name.startsWith('morph') ? this.morphsOf(object as THREE.Mesh)[m.name] : (object as unknown as Record<string, unknown>)[m.name];
      writeValue(words, at + m.offset, m.type, value);
    }
    if (words.other && at === kept) this.store.mark(at, size);
  }

  // ---------------------------------------------------------------------------------------------- draws

  /** What this object's draw with this material keeps (`start`: its geometry group's first index, or -1). */
  private stateOf(object: THREE.Object3D, material: THREE.Material, start: number): DrawState {
    const { states } = this.kind;
    let list = states.get(object);
    if (!list) states.set(object, (list = []));
    for (let i = 0; i < list.length; i++) {
      const st = list[i]!;
      if (st.material === material && st.start === start) return st;
    }
    const st = newState(material, start);
    // An object that is given one new material after another: the oldest go.
    if (list.length >= 64) list.splice(0, 32);
    list.push(st);
    return st;
  }

  /**
   * One draw: program, uniforms, textures, vertex inputs, the call. What decides them is compared with the last
   * frame's, and only what differs is worked out again.
   */
  private draw(pass: GPURenderPassEncoder, d: Draw, scene: THREE.Scene, camera: THREE.Camera, replays?: Replay[]): void {
    const { object, geometry, group, gpu, material: source, whole } = d;
    const { shadow, id: slot } = this.kind;
    // (Both sides of a thing throw one shadow.)
    if (shadow && whole !== source && source.side === THREE.FrontSide) return;
    const material = shadow ? this.shadowMaterial(object, whole) : source;
    if (!material.visible) return;
    const batched = (object as THREE.BatchedMesh).isBatchedMesh ? (object as THREE.BatchedMesh) : null;
    // three's hooks: BatchedMesh works out its draw list for this camera there, which the card does for those it culls.
    const first = whole === source || source.side === THREE.BackSide;
    if (!gpu && first) {
      if (shadow) (object as unknown as { onBeforeShadow?: (...a: unknown[]) => void }).onBeforeShadow?.(this.gl, object, camera, camera, geometry, material, group);
      else object.onBeforeRender(this.gl, scene, camera, geometry, whole, group as unknown as THREE.Group);
    }
    if (!shadow && first && material.onBeforeRender !== NO_HOOK) {
      object.modelViewMatrix.multiplyMatrices(camera.matrixWorldInverse, object.matrixWorld);
      object.normalMatrix.getNormalMatrix(object.modelViewMatrix);
      material.onBeforeRender(this.gl, scene, camera, geometry, object, group as unknown as THREE.Group);
    }

    const start0 = group ? group.start : -1;
    const kept = d.states as DrawState[];
    let st = kept[slot];
    if (!st || st.material !== material || st.start !== start0) st = kept[slot] = this.stateOf(object, material, start0);
    const inst = object as THREE.InstancedMesh;
    const shape = st.geometry === geometry ? st.shape! : geometryStamp(geometry);
    if (shape.looked !== this.frameId) lookAtShape(geometry, shape, this.frameId);
    const extras = batched || inst.isInstancedMesh || inst.morphTargetInfluences ? extrasOf(object) : 0;
    const { envMap } = material as THREE.MeshStandardMaterial;
    const sky = envMap ? skyNumber(envMap) : 0;
    let other = !st.program || st.materialVersion !== material.version || st.lightsKey !== this.lightsKey || st.receive !== object.receiveShadow || st.extras !== extras || st.toneMapped !== material.toneMapped || st.sky !== sky;
    // (Whether its shape has what the program was chosen for is only asked when something about it is another.)
    if (!other && (st.geometry !== geometry || shape.n !== st.shaped)) other = attributesOf(object) !== st.made;
    if (other) {
      st.program = this.program(object, material, scene, camera);
      st.materialVersion = material.version;
      st.lightsKey = this.lightsKey;
      st.receive = object.receiveShadow;
      st.extras = extras;
      st.made = attributesOf(object);
      st.toneMapped = material.toneMapped;
      st.sky = sky;
      st.pipe = null;
      st.set = null;
      st.sets.length = st.seen.length = st.views.length = st.filterable.length = st.vsrc.length = st.records.length = 0;
      st.vertices = st.program?.inputs.map((inp) => new VertexSlot(inp.column, inp.integer)) ?? [];
      st.shared = st.program && this.materialState(st.program, material);
      st.geometry = null;
      st.tables.epoch = -1;
      // Its block is laid out another way, and written anew.
      st.world.fill(NaN);
      st.holds = false;
      const size = st.program?.blocks[2].size ?? st.size;
      if (size !== st.size) {
        // The place it had was another size.
        if (st.kept >= 0) {
          this.keepers.unregister(st);
          this.store.release(st.kept, st.size);
        }
        st.size = size;
        st.kept = -1;
      } else if (st.kept >= 0) this.store.rewrite(st.kept, size);
    }
    const p = st.program;
    if (!p) {
      this.stats.skipped++;
      return;
    }
    const m = st.shared!;
    if ((m.pass !== this.passId || (material as THREE.ShaderMaterial).uniformsNeedUpdate) && !this.refresh(m, material, object, scene, camera)) {
      // (three had let go of it: this draw asks for its program again, too.)
      if (!this.programOf.has(material)) st.program = null;
      return;
    }
    const objAt = this.objectBlock(st, p, object, camera, m.uniforms);
    if (objAt < 0) return;

    // The bind group: the material's own where nothing in it depends on the object.
    const holder: Bound = p.own.length ? st : m;
    const changed = p.own.length > 0 && this.ownTextures(st, p, object, gpu);
    const set = holder.set && holder.setStamp === m.stamp && !changed ? holder.set : this.groupFor(p, holder, m);
    if (set.filterKey !== st.filterKey) {
      st.filterKey = set.filterKey;
      st.pipe = null;
    }

    // Vertex inputs (uploaded when their attributes change); the layout and pipeline when they do.
    const lineStride = strideOf(object);
    const quad = lineStride !== 0 || (object as unknown as THREE.Points).isPoints === true;
    const same = this.sameInputs(st, inst, geometry);
    if (!same) this.noteInputs(st, inst, geometry, shape, lineStride !== 0);
    const range = geometry.drawRange;
    const start = Math.max(0, range.start, group?.start ?? 0);
    const end = Math.min(st.total, range.start + range.count, group ? group.start + group.count : Infinity);
    const loop = quad && (object as THREE.LineLoop).isLineLoop ? { from: start, to: end } : null;
    const vs = st.vsrc;
    let vchanged = false;
    // (Points and lines are gathered from what their shape has: that looks for itself what has changed.)
    if (quad || !same) {
      for (let i = 0; i < p.inputs.length; i++) {
        const inp = p.inputs[i]!;
        const slot = st.vertices[i]!;
        const src = quad ? slot.resolve(this.resources, this.quadInputs.get(geometry, inp.name, lineStride, loop), 'instance') : this.meshVertex(inst, geometry, slot, inp);
        const prev = vs[i];
        if (src === prev) continue;
        vs[i] = src;
        if (!prev || src.buffer !== prev.buffer || src.offset !== prev.offset || src.stride !== prev.stride || src.format !== prev.format || src.step !== prev.step) vchanged = true;
      }
      st.index = this.resources.index(geometry);
    }
    const mirrored = st.flipped && (object as THREE.Mesh).isMesh === true;
    if (!st.pipe || vchanged || mirrored !== st.mirrored || m.laid !== st.laid || material.side !== st.side) {
      const built = this.vertexLayout(p, vs);
      if (!built) {
        st.pipe = null;
        this.stats.skipped++;
        return;
      }
      if (!st.pipe || vchanged) st.vsets = built.sets;
      st.mirrored = mirrored;
      st.laid = m.laid;
      st.side = material.side;
      st.pipe = this.pipeline(p, set.filterable, built, material, mirrored, shadow, quad);
      if (!st.pipe) {
        this.stats.skipped++;
        return;
      }
    }
    const { index } = st;

    // The call(s).
    if (end === Infinity) return;
    if (quad) {
      // (Two corners and more make a line, closed or not.)
      const count = lineStride === 2 ? Math.floor((end - start) / 2) : loop ? (end - start > 1 ? end - start : 0) : end - start - lineStride;
      if (count <= 0) return;
      this.issue(pass, st, set, m, objAt, material, DRAW_QUADS, count, 1, loop ? 0 : lineStride === 2 ? Math.floor(start / 2) : start, null, null);
      this.count(1, count * 2);
      return;
    }
    if (gpu) {
      const at = this.batches.placeOf(batched!, shadow)!;
      const bundle = this.issue(pass, st, set, m, objAt, material, DRAW_BATCH, at.count, 0, 0, at.source, batched);
      if (bundle && d.still && !shadow) this.keepStanding(d, bundle, st, m, at.count, 0);
      if (replays && index) replays.push({ pipe: st.pipe, group: set.group, offsets: Uint32Array.of(m.frameAt, m.at, objAt), vsets: st.vsets, index, mesh: batched! });
      this.count(at.count, 0);
      return;
    }
    if (batched) {
      this.setUp(pass, st, set, m, objAt, material);
      const { calls, entries } = drawRanges(pass, batched);
      this.count(calls, entries / 3);
      return;
    }
    const copies = inst.isInstancedMesh ? inst.count : (geometry as THREE.InstancedBufferGeometry).isInstancedBufferGeometry ? copiesOf(geometry as THREE.InstancedBufferGeometry) : 1;
    if (copies <= 0 || end <= start) return;
    const bundle = this.issue(pass, st, set, m, objAt, material, index ? DRAW_INDEXED : DRAW, end - start, copies, start, null, null);
    const triangles = ((end - start) / 3) * copies;
    if (bundle && d.still && !shadow) this.keepStanding(d, bundle, st, m, 1, triangles);
    this.count(1, triangles);
  }

  private count(calls: number, triangles: number): void {
    this.stats.draws++;
    this.stats.calls += calls;
    this.stats.triangles += triangles;
  }

  /** Whether every vertex input of a draw, and its index, is certainly as it was when they were last resolved. */
  private sameInputs(st: DrawState, inst: THREE.InstancedMesh, geometry: THREE.BufferGeometry): boolean {
    if (st.geometry !== geometry || st.shape!.n !== st.shaped) return false;
    if (!inst.isInstancedMesh) return true;
    const { instanceMatrix: places, instanceColor: colours } = inst;
    return places === st.places && places.version === st.placesVersion && colours === st.colours && (!colours || colours.version === st.coloursVersion);
  }

  /** Before they are resolved: what `sameInputs` compares. */
  private noteInputs(st: DrawState, inst: THREE.InstancedMesh, geometry: THREE.BufferGeometry, shape: Shape, line: boolean): void {
    st.shape = shape;
    st.geometry = geometry;
    st.total = geometry.index?.count ?? geometry.attributes.position?.count ?? Infinity;
    st.shaped = shape.n;
    // (Those the program reads, there or not: of a line each is read at both ends, `engineStart_position`.)
    for (const { name, column } of st.program!.inputs) if (column < 0 && name !== 'instanceColor') watchAttribute(geometry, line ? name.replace(/^engine(Start|End)_/, '') : name, shape);
    watchAttribute(geometry, null, shape);
    if (!inst.isInstancedMesh) return;
    st.places = inst.instanceMatrix;
    st.placesVersion = inst.instanceMatrix.version;
    st.colours = inst.instanceColor;
    st.coloursVersion = inst.instanceColor?.version ?? -1;
  }

  /**
   * Issues a draw, from its bundle once it has been the same for a few frames. What moves every frame, the matrices and
   * other values, lies in the uniform blocks, whose places stay. Returns that bundle.
   */
  private issue(pass: GPURenderPassEncoder, st: DrawState, set: GroupSet, m: MaterialState, objectAt: number, material: THREE.Material, call: number, count: number, instances: number, first: number, source: GPUBuffer | null, batch: THREE.BatchedMesh | null): GPURenderBundle | null {
    const pipe = st.pipe!;
    const { group } = set;
    const { vsets, records } = st;
    const index = call !== DRAW_QUADS && st.index ? st.index.buffer : null;
    const indexAt = index ? (st.index!.offset ?? 0) : 0;
    // A constant blend factor is set on the pass, never in a bundle.
    if (!constantOf(material)) {
      let r: Recorded | undefined;
      for (let i = 0; i < records.length; i++) {
        const x = records[i]!;
        if (x.group === group && x.pipe === pipe && x.objectAt === objectAt && x.materialAt === m.at && x.frameAt === m.frameAt && x.vsets === vsets && x.index === index && x.indexAt === indexAt &&
            x.call === call && x.count === count && x.instances === instances && x.first === first && x.source === source) {
          r = x;
          break;
        }
      }
      if (r) {
        if (!r.bundle && ++r.calm > st.need && this.budget > 0) {
          this.budget--;
          const enc = this.device.createRenderBundleEncoder(this.kind.bundle);
          enc.setPipeline(pipe);
          enc.setBindGroup(0, group, [m.frameAt, m.at, objectAt]);
          vsets.forEach((v, k) => enc.setVertexBuffer(k, v.buffer, v.offset, v.size));
          if (index) enc.setIndexBuffer(index, st.index!.format, indexAt, st.index!.size);
          this.call(enc, call, count, instances, first, batch);
          r.bundle = enc.finish();
        }
        if (r.bundle) {
          this.pending.push(r.bundle);
          return r.bundle;
        }
      } else {
        r = records.length < 3 ? ({} as Recorded) : records.shift()!;
        if (r.bundle) st.need = Math.min(st.need * 2, 240);
        records.push(Object.assign(r, { pipe, group, frameAt: m.frameAt, materialAt: m.at, objectAt, vsets, index, indexAt, call, count, instances, first, source, calm: 0, bundle: null }));
      }
    }
    this.setUp(pass, st, set, m, objectAt, material);
    this.call(pass, call, count, instances, first, batch);
    return null;
  }

  private call(enc: GPURenderPassEncoder | GPURenderBundleEncoder, call: number, count: number, instances: number, first: number, batch: THREE.BatchedMesh | null): void {
    if (call === DRAW_INDEXED) enc.drawIndexed(count, instances, first);
    else if (call === DRAW_BATCH) this.batches.draw(enc, batch!, this.kind.shadow);
    else if (call === DRAW_QUADS) enc.draw(6, count, 0, first);
    else enc.draw(count, instances, first);
  }

  /** Runs the bundles gathered so far. They leave the pass without any state. */
  private flush(pass: GPURenderPassEncoder): void {
    if (!this.pending.length) return;
    pass.executeBundles(this.pending);
    this.stats.bundles += this.pending.length;
    this.pending.length = 0;
    this.resetBound();
  }

  /** Sets what differs from the draw before. */
  private setUp(pass: GPURenderPassEncoder, st: DrawState, set: GroupSet, m: MaterialState, objectAt: number, material: THREE.Material): void {
    this.flush(pass);
    const bd = this.bound;
    if (bd.pipe !== st.pipe) {
      pass.setPipeline(st.pipe!);
      bd.pipe = st.pipe;
    }
    const constant = constantOf(material);
    if (constant) pass.setBlendConstant(constant);
    const { offsets } = bd;
    if (bd.group !== set.group || offsets[0] !== m.frameAt || offsets[1] !== m.at || offsets[2] !== objectAt) {
      offsets[0] = m.frameAt;
      offsets[1] = m.at;
      offsets[2] = objectAt;
      pass.setBindGroup(0, set.group, offsets, 0, 3);
      bd.group = set.group;
    }
    for (let i = 0; i < st.vsets.length; i++) {
      const v = st.vsets[i]!;
      if (bd.vbufs[i] !== v.buffer || bd.voffs[i] !== v.offset) {
        pass.setVertexBuffer(i, v.buffer, v.offset, v.size);
        bd.vbufs[i] = v.buffer;
        bd.voffs[i] = v.offset;
      }
    }
    const { index } = st;
    if (index && (bd.index !== index.buffer || bd.indexAt !== (index.offset ?? 0))) {
      pass.setIndexBuffer(index.buffer, index.format, index.offset, index.size);
      bd.index = index.buffer;
      bd.indexAt = index.offset ?? 0;
    }
  }

  private readonly bufferIds = new WeakMap<GPUBuffer, number>();
  private nextBufferId = 0;
  private bufferId(b: GPUBuffer): number {
    let id = this.bufferIds.get(b);
    if (id === undefined) this.bufferIds.set(b, (id = this.nextBufferId++));
    return id;
  }

  /** Vertex buffer slots: inputs reading one attribute's numbers with one stride share one (there are only 8). */
  private vertexLayout(p: Program, vs: VertexSource[]): { layouts: GPUVertexBufferLayout[]; sets: VertexSet[]; sig: string } | null {
    const groups = new Map<string, { buffer: GPUBuffer; end: number; stride: number; step: GPUVertexStepMode; attrs: { loc: number; offset: number; format: GPUVertexFormat }[] }>();
    p.inputs.forEach((inp, i) => {
      const src = vs[i]!;
      const gk = `${this.bufferId(src.buffer)}@${src.home}|${src.stride}|${src.step}`;
      let gr = groups.get(gk);
      if (!gr) groups.set(gk, (gr = { buffer: src.buffer, end: src.end, stride: src.stride, step: src.step, attrs: [] }));
      gr.attrs.push({ loc: inp.location, offset: src.offset, format: src.format });
    });
    const layouts: GPUVertexBufferLayout[] = [];
    const sets: VertexSet[] = [];
    for (const gr of groups.values()) {
      // The slot starts at the lowest offset; offsets past a stride (whole elements in) move the slot instead.
      const base = Math.min(...gr.attrs.map((a) => a.offset));
      const fits = gr.stride === 0 || gr.attrs.every((a) => a.offset - base < gr.stride);
      if (!fits) {
        for (const a of gr.attrs) {
          layouts.push({ arrayStride: gr.stride, stepMode: gr.step, attributes: [{ shaderLocation: a.loc, offset: 0, format: a.format }] });
          sets.push({ buffer: gr.buffer, offset: a.offset, size: gr.end - a.offset });
        }
        continue;
      }
      layouts.push({ arrayStride: gr.stride, stepMode: gr.step, attributes: gr.attrs.map((a) => ({ shaderLocation: a.loc, offset: a.offset - base, format: a.format })) });
      sets.push({ buffer: gr.buffer, offset: base, size: gr.end - base });
    }
    if (layouts.length > this.device.limits.maxVertexBuffers) return null;
    const sig = layouts.map((v) => `${v.arrayStride}${v.stepMode}${(v.attributes as GPUVertexAttribute[]).map((a) => `${a.shaderLocation}:${a.offset}:${a.format}`).join('/')}`).join(',');
    return { layouts, sets, sig };
  }
}

/** Passed to hooks for what there is none of. */
const NOTHING = null as never;
const NO_WRITER = new BlockWriter([], {});
/** Over all engines: what a scene keeps for its draws (`Draw`) goes by these numbers, and more than one may draw it. */
const counted = { frames: 0, kinds: 0, passes: 0, skies: 0, lays: 0 };
/** The rows of what stands, eight numbers each (`Draw.place`), as they were worked out last; of all engines, as the draws are. */
const standingRows = { rows: new Float64Array(ROW * 1024), taken: 0 };

/** Copies a matrix's 16 numbers; whether any of them was another. */
function put16(to: Float64Array, from: ArrayLike<number>): boolean {
  let other = false;
  for (let i = 0; i < 16; i++) {
    const v = from[i]!;
    if (to[i] === v) continue;
    to[i] = v;
    other = true;
  }
  return other;
}

/** Whether nothing the draw of something that stands was recorded with has been changed since. */
function asItWas(d: Draw, s: Standing): boolean {
  const { drawRange } = d.geometry;
  return s.shape.n === s.shaped && s.tables.n === s.tabled && s.material.version === s.version && drawRange.start === s.from && drawRange.count === s.most && atOrigin(d.object.matrixWorld.elements);
}

function atOrigin(e: ArrayLike<number>): boolean {
  for (let i = 0; i < 16; i++) if (e[i] !== (i % 5 === 0 ? 1 : 0)) return false;
  return true;
}

/** Corners from one piece of a line to the next (0: it is no line). */
const strideOf = (o: THREE.Object3D): number => ((o as THREE.LineSegments).isLineSegments ? 2 : (o as THREE.Line).isLine ? 1 : 0);

/** Whether an attribute moves on by the instance or by the vertex. */
const stepOf = (a: unknown): GPUVertexStepMode =>
  (a as THREE.InstancedBufferAttribute | undefined)?.isInstancedBufferAttribute || (a as { data?: { isInstancedInterleavedBuffer?: boolean } } | undefined)?.data?.isInstancedInterleavedBuffer ? 'instance' : 'vertex';

/** What of a shape's attributes three's programs depend on. */
function attributesOf(o: THREE.Object3D): string {
  const a = (o as THREE.Mesh).geometry?.attributes;
  const m = (o as THREE.Mesh).geometry?.morphAttributes;
  const morphs = m && (m.position ?? m.normal ?? m.color)?.length;
  return a ? `${a.color ? a.color.itemSize : ''}${a.tangent ? 't' : ''}${a.normal ? 'n' : ''}${a.uv ? 'u' : ''}${morphs ? `m${morphs}${m.position ? 'p' : ''}${m.normal ? 'n' : ''}${m.color ? 'c' : ''}` : ''}` : '';
}

/**
 * The constant a material blends with, which is set on the pass (null: it has none). WebGPU has one factor for both of WebGL's
 * kinds: where the constant's alpha weighs the colours, it stands in all four.
 */
function constantOf(m: THREE.Material): GPUColorDict | null {
  if (m.blending !== THREE.CustomBlending) return null;
  const has = (...kinds: number[]): boolean => kinds.includes(m.blendSrc) || kinds.includes(m.blendDst) || kinds.includes(m.blendSrcAlpha ?? -1) || kinds.includes(m.blendDstAlpha ?? -1);
  const byAlpha = has(THREE.ConstantAlphaFactor, THREE.OneMinusConstantAlphaFactor);
  if (!byAlpha && !has(THREE.ConstantColorFactor, THREE.OneMinusConstantColorFactor)) return null;
  const { r, g, b } = m.blendColor;
  const a = m.blendAlpha;
  return byAlpha ? { r: a, g: a, b: a, a } : { r, g, b, a };
}

const base = THREE.Object3D.prototype;
const NO_HOOK = THREE.Material.prototype.onBeforeRender;
/** Whether the page has a word in every draw of it. */
const hooked = (o: THREE.Object3D, m: THREE.Material): boolean => o.onBeforeRender !== base.onBeforeRender || o.onAfterRender !== base.onAfterRender || m.onBeforeRender !== NO_HOOK;

/** What an object has that three chooses another program for, there or not: colours of its instances, morph targets of theirs or its own. */
function extrasOf(o: THREE.Object3D): number {
  const inst = o as THREE.InstancedMesh;
  const colours = inst.isInstancedMesh ? inst.instanceColor : (o as unknown as { _colorsTexture?: unknown })._colorsTexture;
  return (colours ? 1 : 0) | (inst.morphTexture ? 2 : 0) | ((inst.morphTargetInfluences?.length ?? 0) << 2);
}

/** What a material reflects, as three has it: its own environment map, or the scene's. */
function reflectedBy(material: THREE.Material, scene: THREE.Scene): THREE.Texture | null {
  const m = material as THREE.MeshStandardMaterial & THREE.MeshLambertMaterial & THREE.MeshPhongMaterial;
  return m.envMap ?? (m.isMeshStandardMaterial || m.isMeshLambertMaterial || m.isMeshPhongMaterial ? scene.environment : null);
}

/** A number for an environment map; 0: there is none, or its picture hasn't come yet (three looks again at every draw). */
function skyNumber(t: THREE.Texture | null | undefined): number {
  if (!t) return 0;
  const image = t.image as { height?: number } | unknown[] | null | undefined;
  const there = t.isRenderTargetTexture || (Array.isArray(image) ? image.length === 6 && image.every((x) => x !== undefined) : !!image?.height);
  return there ? t.id + 1 : 0;
}

/** The ball round a sprite, into four numbers of `out` (the radius with a minus), as three has it: its centre may lie beside it. */
function spriteBall(o: THREE.Sprite, out: Float64Array, i: number): boolean {
  const e = o.matrixWorld.elements;
  out[i] = e[12]!;
  out[i + 1] = e[13]!;
  out[i + 2] = e[14]!;
  out[i + 3] = -(Math.SQRT1_2 + Math.hypot(o.center.x - 0.5, o.center.y - 0.5)) * o.matrixWorld.getMaxScaleOnAxis();
  return true;
}

/** How often an instanced geometry is drawn: as often as it says, and no more than its attributes have entries for (WebGL makes nought of no number). */
function copiesOf(g: THREE.InstancedBufferGeometry): number {
  let most = Infinity;
  for (const name in g.attributes) {
    const a = g.attributes[name]!;
    const data = (a as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute ? (a as THREE.InterleavedBufferAttribute).data : a;
    const { meshPerAttribute } = data as THREE.InstancedBufferAttribute;
    if (stepOf(a) === 'instance') most = Math.min(most, (meshPerAttribute ?? 1) * data.count);
  }
  const copies = Math.min(g.instanceCount, most);
  return Number.isFinite(copies) ? copies : 0;
}

function objectLayout(members: BlockMember[]): ObjectLayout {
  const out: ObjectLayout = { model: -1, modelView: -1, normal: -1, receive: -1, rest: [] };
  for (const m of members) {
    const { kind, cols, rows, comp } = m.type;
    if (m.name === 'modelMatrix' && kind === 'mat' && rows === 4) out.model = m.offset >> 2;
    else if (m.name === 'modelViewMatrix' && kind === 'mat' && rows === 4) out.modelView = m.offset >> 2;
    else if (m.name === 'normalMatrix' && kind === 'mat' && cols === 3 && rows === 3) out.normal = m.offset >> 2;
    else if (m.name === 'receiveShadow' && kind === 'scalar' && comp === 'i32') out.receive = m.offset >> 2;
    else out.rest.push(m);
  }
  return out;
}

/**
 * Draws the ranges three's culling has left of a batch for this pass, each with its instance's own number as
 * `firstInstance` (not its place in three's list: see GpuBatches.ids); how many, and their index entries together.
 */
function drawRanges(pass: GPURenderPassEncoder, mesh: THREE.BatchedMesh): { calls: number; entries: number } {
  const b = mesh as unknown as { _multiDrawStarts: Int32Array; _multiDrawCounts: Int32Array; _multiDrawCount: number; _indirectTexture: THREE.DataTexture };
  const { index } = mesh.geometry;
  const bytes = index ? index.array.BYTES_PER_ELEMENT : 1;
  const ids = b._indirectTexture.image.data as Uint32Array;
  let entries = 0;
  for (let i = 0; i < b._multiDrawCount; i++) {
    const from = b._multiDrawStarts[i]! / bytes;
    const count = b._multiDrawCounts[i]!;
    if (index) pass.drawIndexed(count, 1, from, 0, ids[i]!);
    else pass.draw(count, 1, from, ids[i]!);
    entries += count;
  }
  return { calls: b._multiDrawCount, entries };
}

/** Every binding of a translated program (from its WGSL declarations), in order. */
function bindingsOf(fragment: string, vertex: string, samplers: { binding: number; name: string; index: number }[]): BindingInfo[] {
  const types = new Map<number, string>();
  // Which stages use each binding: its variable named again after its declaration.
  const used = new Map<number, number>();
  for (const [src, stage] of [[vertex, GPUShaderStage.VERTEX], [fragment, GPUShaderStage.FRAGMENT]] as const)
    for (const m of src.matchAll(/@group\(0\)\s*@binding\((\d+)\)\s*var(?:<[^>]+>)?\s+(\w+)\s*:\s*([^;]+);/g)) {
      const b = Number(m[1]);
      types.set(b, m[3]!.trim());
      const uses = src.split(new RegExp(`\\b${m[2]}\\b`)).length - 1;
      if (uses > 1) used.set(b, (used.get(b) ?? 0) | stage);
    }
  // Unused (a sampler paired with a texture only loaded from): seen by no stage, so it counts against no limit.
  const vis = (b: number) => used.get(b) ?? 0;
  const out: BindingInfo[] = [];
  for (const s of samplers) {
    const tType = types.get(s.binding) ?? 'texture_2d<f32>';
    const sType = types.get(s.binding + 1) ?? 'sampler';
    const dim: GPUTextureViewDimension = /cube_array/.test(tType) ? 'cube-array' : /cube/.test(tType) ? 'cube' : /2d_array/.test(tType) ? '2d-array' : /3d/.test(tType) ? '3d' : '2d';
    const sample = /depth/.test(tType) ? 'depth' : /<u32>/.test(tType) ? 'uint' : /<i32>/.test(tType) ? 'sint' : 'float';
    const source = SOURCES[s.name] ?? FROM_MATERIAL;
    out.push({ binding: s.binding, visibility: vis(s.binding), kind: 'texture', name: s.name, index: s.index, dim, sample, compare: false, source });
    out.push({ binding: s.binding + 1, visibility: vis(s.binding + 1), kind: 'sampler', name: s.name, index: s.index, dim, sample, compare: /comparison/.test(sType), source });
  }
  return out;
}

const COMPARE: Record<number, GPUCompareFunction> = {
  [THREE.NeverDepth]: 'never',
  [THREE.AlwaysDepth]: 'always',
  [THREE.LessDepth]: 'less',
  [THREE.EqualDepth]: 'equal',
  [THREE.GreaterEqualDepth]: 'greater-equal',
  [THREE.GreaterDepth]: 'greater',
  [THREE.NotEqualDepth]: 'not-equal',
};
const compareOf = (f: number): GPUCompareFunction => COMPARE[f] ?? 'less-equal';

/** three's blending (as WebGLState sets it). */
function blendOf(m: THREE.Material): GPUBlendState | undefined {
  const mode = m.blending === THREE.NormalBlending && !m.transparent ? THREE.NoBlending : m.blending;
  const pre = m.premultipliedAlpha;
  switch (mode) {
    case THREE.NoBlending:
      return undefined;
    case THREE.NormalBlending:
      return { color: { srcFactor: pre ? 'one' : 'src-alpha', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } };
    case THREE.AdditiveBlending:
      return { color: { srcFactor: pre ? 'one' : 'src-alpha', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } };
    case THREE.SubtractiveBlending:
      return { color: { srcFactor: 'zero', dstFactor: 'one-minus-src', operation: 'add' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } };
    case THREE.MultiplyBlending:
      return { color: { srcFactor: 'dst', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } };
    default:
      return {
        color: { srcFactor: factorOf(m.blendSrc), dstFactor: factorOf(m.blendDst), operation: opOf(m.blendEquation) },
        alpha: { srcFactor: factorOf(m.blendSrcAlpha ?? m.blendSrc), dstFactor: factorOf(m.blendDstAlpha ?? m.blendDst), operation: opOf(m.blendEquationAlpha ?? m.blendEquation) },
      };
  }
}

const FACTORS: Record<number, GPUBlendFactor> = {
  [THREE.ZeroFactor]: 'zero',
  [THREE.ConstantColorFactor]: 'constant',
  [THREE.OneMinusConstantColorFactor]: 'one-minus-constant',
  [THREE.ConstantAlphaFactor]: 'constant',
  [THREE.OneMinusConstantAlphaFactor]: 'one-minus-constant',
  [THREE.OneFactor]: 'one',
  [THREE.SrcColorFactor]: 'src',
  [THREE.OneMinusSrcColorFactor]: 'one-minus-src',
  [THREE.SrcAlphaFactor]: 'src-alpha',
  [THREE.OneMinusSrcAlphaFactor]: 'one-minus-src-alpha',
  [THREE.DstAlphaFactor]: 'dst-alpha',
  [THREE.OneMinusDstAlphaFactor]: 'one-minus-dst-alpha',
  [THREE.DstColorFactor]: 'dst',
  [THREE.OneMinusDstColorFactor]: 'one-minus-dst',
  [THREE.SrcAlphaSaturateFactor]: 'src-alpha-saturated',
};
const factorOf = (f: number): GPUBlendFactor => FACTORS[f] ?? 'one';

const opOf = (e: number): GPUBlendOperation =>
  e === THREE.SubtractEquation ? 'subtract' : e === THREE.ReverseSubtractEquation ? 'reverse-subtract' : e === THREE.MinEquation ? 'min' : e === THREE.MaxEquation ? 'max' : 'add';
