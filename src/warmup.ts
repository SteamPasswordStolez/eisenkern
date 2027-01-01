import type * as THREE from 'three';
import { translateProgram, type WgslProgram } from './translate';
import { translatorModule } from './translator';

/** Lets the browser see to whatever waits (a frame, an answer); goes on right after. */
export const breath = (): Promise<void> => {
  const { scheduler } = globalThis as { scheduler?: { yield?: () => Promise<void> } };
  if (scheduler?.yield) return scheduler.yield();
  return new Promise((ok) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      ok();
    };
    port2.postMessage(0);
  });
};

export interface ShaderPair {
  key: string;
  vs: string;
  fs: string;
}

/** What a worker is sent. */
export interface Work {
  module: WebAssembly.Module;
  pairs: ShaderPair[];
}

export type Translation = { key: string; program: WgslProgram; cached: boolean } | { key: string; error: string };

/** Translating a shader takes some 20 ms: many are shared out to this many workers (each takes about 0.1 s to start). */
const WORKERS = 4;
const PER_WORKER = 12;

/** Translates them all, then lets go of the workers and their private wasm heaps. */
export async function pretranslate(pairs: ShaderPair[]): Promise<Translation[]> {
  if (!pairs.length) return [];
  const spare = Math.max(1, ((typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4) >> 1);
  const n = Math.min(WORKERS, spare, Math.ceil(pairs.length / PER_WORKER));
  // Dealt out by length, so no worker is left with all the long ones.
  const order = [...pairs].sort((a, b) => b.vs.length + b.fs.length - a.vs.length - a.fs.length);
  const parts = await Promise.all(Array.from({ length: n }, (_, k) => translateSome(order.filter((_, i) => i % n === k))));
  const done = new Map(parts.flat().map((t) => [t.key, t]));
  return pairs.map((p) => done.get(p.key)!);
}

async function translateSome(pairs: ShaderPair[]): Promise<Translation[]> {
  let worker: Worker | undefined;
  try {
    const module = await translatorModule();
    worker = new Worker(new URL('./translate.worker.ts', import.meta.url), { type: 'module' });
    const w = worker;
    return await new Promise<Translation[]>((resolve, reject) => {
      w.onmessage = ({ data }: MessageEvent<Translation[] | string>) =>
        typeof data === 'string' ? reject(new Error(data)) : resolve(data);
      w.onerror = w.onmessageerror = () => reject(new Error('shader worker failed'));
      w.postMessage({ module, pairs } satisfies Work);
    });
  } catch (error) {
    console.warn('[eisenkern] no worker: shaders are translated on the page', error);
    return pairs.map(({ key, vs, fs }) => {
      try {
        return { key, program: translateProgram(vs, fs), cached: false };
      } catch (e) {
        return { key, error: String(e) };
      }
    });
  } finally {
    worker?.terminate();
  }
}

/** What a pipeline is found by: its shaders' fingerprint, its texture filter flags, its vertex layout and every state it was made for. */
export function pipelineKey(shadow: boolean, program: string, filters: string, vertexLayout: string, m: THREE.Material, mirrored: boolean): string {
  const bias = m.polygonOffset ? `${Math.round(m.polygonOffsetUnits)},${m.polygonOffsetFactor}` : '';
  const blend = `${m.blending},${m.transparent},${m.premultipliedAlpha},${m.blendSrc},${m.blendDst},${m.blendEquation},${m.blendSrcAlpha},${m.blendDstAlpha},${m.blendEquationAlpha}`;
  const depth = `${m.depthTest},${m.depthWrite},${m.depthFunc},${bias}`;
  return `${shadow}|${program}|${filters}|${vertexLayout}|${m.side},${m.colorWrite}|${depth}|${blend}|${mirrored}|${m.alphaToCoverage}`;
}
