/**
 * three's GLSL programs as WebGPU shaders at run time: naga's preprocessor and GLSL -> WGSL (shaderxlate.wasm,
 * built from shaderxlate/) around the rearranging in glsl.ts. Results are kept per source: a program takes some
 * 20 ms to translate.
 */
import wasmUrl from './shaderxlate.wasm?url';
import { finishWgsl, programGlsl, type GlslLayout } from './glsl';
import { loosen } from './loosen';

interface Exports {
  memory: WebAssembly.Memory;
  reserve(n: number): number;
  result_ptr(): number;
  translate(len: number, stage: number): number;
  preprocess(len: number): number;
}

let ex: Exports | null = null;

export async function loadTranslator(): Promise<void> {
  if (ex) return;
  const res = await fetch(wasmUrl);
  const { instance } = await WebAssembly.instantiate(await res.arrayBuffer(), {});
  ex = instance.exports as unknown as Exports;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function call(fn: 'translate' | 'preprocess', src: string, stage?: number): string {
  if (!ex) throw new Error('translator not loaded');
  const bytes = enc.encode(src);
  const p = ex.reserve(bytes.length);
  new Uint8Array(ex.memory.buffer, p, bytes.length).set(bytes);
  const n = fn === 'translate' ? ex.translate(bytes.length, stage!) : ex.preprocess(bytes.length);
  const out = dec.decode(new Uint8Array(ex.memory.buffer, ex.result_ptr(), Math.abs(n)));
  if (n < 0) throw new Error(`${fn}: ${out.slice(0, 2000)}`);
  return out;
}

export interface WgslProgram {
  vertex: string;
  fragment: string;
  layout: GlslLayout;
  /** GLSL struct definitions by name (member types for packing struct uniforms). */
  structs: Map<string, { type: string; name: string; count: number }[]>;
}

/** A pixel's sums as a card may do them for less (loosen.ts). A text it trips over stays as naga wrote it: the same picture, only not for less. */
function loosened(fragment: string): string {
  try {
    return loosen(fragment);
  } catch (e) {
    console.warn('[eisenkern] a shader keeps its sums as they were written:', e);
    return fragment;
  }
}

/** First in a vertex shader whose vertices are the ends of lines: each segment is drawn as a quad (glsl.ts). */
export const LINE_MARK = '// engine-line\n';

const cache = new Map<string, WgslProgram>();

/** Struct members, parsed from a GLSL struct definition. */
function structMembers(def: string): { type: string; name: string; count: number }[] {
  const body = def.slice(def.indexOf('{') + 1, def.lastIndexOf('}'));
  const out: { type: string; name: string; count: number }[] = [];
  for (const decl of body.split(';')) {
    const m = /^\s*(\w+)\s+(\w+)\s*(?:\[\s*(\d+)u?\s*\])?\s*$/.exec(decl.replace(/\b(highp|mediump|lowp)\b/g, ''));
    if (m) out.push({ type: m[1]!, name: m[2]!, count: m[3] ? Number(m[3]) : 0 });
  }
  return out;
}

/** Translates a program (its two stages' GLSL as three compiled them); throws with naga's message on failure. */
export function translateProgram(vertexGlsl: string, fragmentGlsl: string): WgslProgram {
  const key = `${vertexGlsl.length}:${fragmentGlsl.length}:${hash(vertexGlsl)}:${hash(fragmentGlsl)}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const vpre = call('preprocess', vertexGlsl);
  const fpre = call('preprocess', fragmentGlsl);
  const prog = programGlsl(vpre, fpre, vertexGlsl.startsWith(LINE_MARK));
  const structs = new Map<string, { type: string; name: string; count: number }[]>();
  for (const src of [prog.vertex, prog.fragment])
    for (const m of src.matchAll(/struct\s+(\w+)\s*\{[^}]*\}/g)) if (!structs.has(m[1]!)) structs.set(m[1]!, structMembers(m[0]));
  const vertex = finishWgsl(call('translate', prog.vertex, 0));
  const fragment = finishWgsl(call('translate', prog.fragment, 1));
  const out: WgslProgram = {
    vertex,
    fragment: loosened(fragment),
    layout: prog.layout,
    structs,
  };
  cache.set(key, out);
  return out;
}

function hash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}
