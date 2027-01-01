import * as THREE from 'three';
import { compileOnUse } from './compileOnUse';
import { Engine, type EngineOptions } from './engine';
import { freeze } from './freeze';
import { VERSION } from './version';

export { freeze, VERSION };

export interface EisenkernOptions {
  /** The canvas to draw on (default: a new one, `engine.canvas`). It must not have a context of another kind. */
  canvas?: HTMLCanvasElement;
  /** Four samples a pixel (default: false). */
  antialias?: boolean;
  /** The page shows through where nothing is drawn (default: false: nowhere, whatever alpha a material leaves in the picture). */
  alpha?: boolean;
  /** Which graphics card, where there are two (default: the browser's choice; Chrome on Windows always takes its own). */
  powerPreference?: GPUPowerPreference;
  /**
   * BatchedMeshes are culled and drawn by the graphics card itself (default: true). The page has far less to do then, but what is near
   * is drawn first only roughly, where three sorts: integrated graphics may take less time without it.
   */
  gpuCulling?: boolean;
  /** What is hidden behind other things is left out of those as well (default: false). Worth its cost where much is. */
  occlusionCulling?: boolean;
  /** Measures what the graphics card takes for a frame: `info.gpu` (default: false). */
  timing?: boolean;
}

/** What a frame took. */
export interface EisenkernInfo {
  /** Objects drawn, in all passes (the shadow maps' too), and the draw calls that took, recorded ones among them. */
  draws: number;
  calls: number;
  /** Render bundles handed over: recorded draws the page no longer gives one by one. */
  bundles: number;
  /** With `timing`, those of the batches the card draws by itself are in it, as of a few frames ago. */
  triangles: number;
  /** Shaders translated and pipelines made so far. */
  programs: number;
  pipelines: number;
  /** Draws left out because their shader could not be translated, and how many shaders those are. */
  skipped: number;
  failed: number;
  /** The graphics card's time (ms) a few frames ago, in all and by kind of pass; null without `timing`, or where the browser can't measure it. */
  gpu: { total: number; passes: ReadonlyMap<string, number> } | null;
}

/** Thrown by `Eisenkern.create` where there is no WebGPU: draw with three's WebGLRenderer there. */
export class EisenkernUnsupported extends Error {
  override readonly name = 'EisenkernUnsupported';
}

const adapterFor = async (powerPreference?: GPUPowerPreference): Promise<GPUAdapter | null> =>
  typeof navigator !== 'undefined' && navigator.gpu ? navigator.gpu.requestAdapter(powerPreference && { powerPreference }) : null;

/**
 * Draws three.js scenes with WebGPU.
 *
 *     const engine = await Eisenkern.create({ canvas, antialias: true });
 *     engine.setSize(innerWidth, innerHeight, devicePixelRatio);
 *     await engine.ready(scene, camera);
 *     engine.render(scene, camera);
 */
export class Eisenkern {
  private constructor(
    private readonly engine: Engine,
    /**
     * three's own renderer, which never draws the scene: it is asked for the materials' shaders. Hand it to whatever wants a
     * WebGLRenderer to make textures with (PMREMGenerator); what it draws into a render target can be used as a texture here.
     */
    readonly webgl: THREE.WebGLRenderer,
    readonly canvas: HTMLCanvasElement,
  ) {}

  /** Whether `create` would find a graphics card to draw with. */
  static async supported(): Promise<boolean> {
    return !!(await adapterFor().catch(() => null));
  }

  static async create(options: EisenkernOptions = {}): Promise<Eisenkern> {
    const all: EngineOptions = {
      canvas: options.canvas ?? document.createElement('canvas'),
      antialias: options.antialias ?? false,
      alpha: options.alpha ?? false,
      powerPreference: options.powerPreference,
      gpuCulling: options.gpuCulling ?? true,
      occlusionCulling: options.occlusionCulling ?? false,
      timing: options.timing ?? false,
    };
    const adapter = await adapterFor(all.powerPreference);
    if (!adapter) throw new EisenkernUnsupported(typeof navigator !== 'undefined' && navigator.gpu ? 'EISENKERN: the browser has WebGPU, but no graphics card for it' : 'EISENKERN: this browser has no WebGPU (or the page is not served over https)');
    const webgl = new THREE.WebGLRenderer({ alpha: true, powerPreference: all.powerPreference ?? 'default' });
    try {
      // Nothing is ever shown on its canvas.
      webgl.setSize(1, 1, false);
      // Hooks of the page's that ask it how large the picture is (lines of a width in pixels do) hear the real size.
      const size = (ratio: number): [number, number] => [(all.canvas.width / webgl.getPixelRatio()) * ratio, (all.canvas.height / webgl.getPixelRatio()) * ratio];
      webgl.getSize = (to) => to.set(...size(1));
      webgl.getDrawingBufferSize = (to) => to.set(...size(webgl.getPixelRatio()));
      webgl.getViewport = (to) => to.set(0, 0, ...size(1));
      webgl.getCurrentViewport = (to) => to.set(0, 0, ...size(webgl.getPixelRatio()));
      webgl.shadowMap.enabled = true;
      compileOnUse(webgl.getContext() as WebGL2RenderingContext);
      const engine = await Engine.create(webgl, all, adapter);
      // What three draws into a render target is read again on its next use.
      const setTarget = webgl.setRenderTarget.bind(webgl);
      webgl.setRenderTarget = (target, ...rest) => {
        if (target) engine.resources.markTarget(target as THREE.WebGLRenderTarget);
        return setTarget(target, ...rest);
      };
      return new Eisenkern(engine, webgl, all.canvas);
    } catch (error) {
      webgl.dispose();
      webgl.forceContextLoss();
      throw error;
    }
  }

  get device(): GPUDevice {
    return this.engine.device;
  }

  /** As WebGLRenderer.setSize: the picture's size in CSS pixels, and how many of the screen's go to one of those. */
  setSize(width: number, height: number, pixelRatio = 1): void {
    const { canvas } = this;
    canvas.width = Math.max(1, Math.floor(width * pixelRatio));
    canvas.height = Math.max(1, Math.floor(height * pixelRatio));
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    this.webgl.setPixelRatio(pixelRatio);
  }

  /**
   * Makes everything the scene will be drawn with beside the page: translates the shaders, has the browser build the
   * pipelines, puts shapes and textures on the card. Without it the first frame does, and the page stands still for it.
   */
  ready(scene: THREE.Scene, camera: THREE.Camera): Promise<void> {
    return this.engine.precompile(scene, camera);
  }

  render(scene: THREE.Scene, camera: THREE.Camera): void {
    this.engine.frame(scene, camera);
  }

  /** As WebGLRenderer's. */
  get toneMapping(): THREE.ToneMapping {
    return this.webgl.toneMapping;
  }
  set toneMapping(value: THREE.ToneMapping) {
    this.webgl.toneMapping = value;
  }
  get toneMappingExposure(): number {
    return this.webgl.toneMappingExposure;
  }
  set toneMappingExposure(value: number) {
    this.webgl.toneMappingExposure = value;
  }
  get outputColorSpace(): string {
    return this.webgl.outputColorSpace;
  }
  set outputColorSpace(value: string) {
    this.webgl.outputColorSpace = value as THREE.ColorSpace;
  }
  /** As WebGLRenderer's, but on from the start. */
  get shadowMap(): THREE.WebGLRenderer['shadowMap'] {
    return this.webgl.shadowMap;
  }

  get info(): EisenkernInfo {
    const { stats, batchTriangles, gpuTime } = this.engine;
    return { ...stats, triangles: stats.triangles + batchTriangles, programs: this.engine.programCount, pipelines: this.engine.pipelineCount, failed: this.engine.failedCount, gpu: gpuTime };
  }

  dispose(): void {
    this.engine.dispose();
    this.webgl.dispose();
    this.webgl.forceContextLoss();
  }
}
