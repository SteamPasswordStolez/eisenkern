/**
 * three's WebGL programs, compiled only if WebGL really uses them.
 *
 * While the engine draws, three still builds every material's program, but all the engine wants of nearly every one is
 * its text. Compiling and linking them natively would take seconds, on the cores the WebGPU pipelines are compiled on at
 * the same time. Here compile and link are put off until the context is asked something only a linked program can answer,
 * or draws with it: the environment maps three makes itself (PMREM) work as ever.
 */

/** KHR_parallel_shader_compile's question "is it done?": yes, there is nothing to wait for. */
const COMPLETION_STATUS = 0x91b1;

export interface DeferredPrograms {
  /** Programs built and not yet compiled (they may never be). */
  readonly waiting: number;
}

type Context = Pick<
  WebGL2RenderingContext,
  | 'compileShader' | 'attachShader' | 'linkProgram' | 'deleteShader' | 'deleteProgram' | 'useProgram' | 'getProgramParameter' | 'getProgramInfoLog' | 'getActiveUniform'
  | 'getActiveAttrib' | 'getUniformLocation' | 'getAttribLocation' | 'getUniformBlockIndex' | 'getUniformIndices' | 'validateProgram' | 'getShaderParameter' | 'getShaderInfoLog'
>;

/** Patches this one context (call it before three builds its first program). */
export function compileOnUse(gl: Context): DeferredPrograms {
  const real = {
    compileShader: gl.compileShader.bind(gl),
    attachShader: gl.attachShader.bind(gl),
    linkProgram: gl.linkProgram.bind(gl),
    deleteShader: gl.deleteShader.bind(gl),
    deleteProgram: gl.deleteProgram.bind(gl),
    getProgramParameter: gl.getProgramParameter.bind(gl),
  };
  /** Shaders asked to be compiled that have not been. */
  const raw = new Set<WebGLShader>();
  /** Programs asked to be linked that have not been, and the shaders of every program. */
  const waiting = new Set<WebGLProgram>();
  const parts = new WeakMap<WebGLProgram, WebGLShader[]>();
  const programOf = new WeakMap<WebGLShader, WebGLProgram>();

  const compile = (s: WebGLShader): void => {
    if (raw.delete(s)) real.compileShader(s);
  };
  const need = (p: WebGLProgram | null): void => {
    if (!p || !waiting.delete(p)) return;
    for (const s of parts.get(p) ?? []) compile(s);
    real.linkProgram(p);
  };

  gl.compileShader = (s) => void raw.add(s);
  gl.attachShader = (p, s) => {
    real.attachShader(p, s);
    const list = parts.get(p);
    if (list) list.push(s);
    else parts.set(p, [s]);
    programOf.set(s, p);
  };
  gl.linkProgram = (p) => void waiting.add(p);
  // three lets go of the shaders on a program's first use, before it asks for its uniforms: the last moment to compile.
  gl.deleteShader = (s) => {
    if (s) {
      need(programOf.get(s) ?? null);
      raw.delete(s);
    }
    real.deleteShader(s);
  };
  gl.deleteProgram = (p) => {
    if (p) {
      waiting.delete(p);
      for (const s of parts.get(p) ?? []) raw.delete(s);
    }
    real.deleteProgram(p);
  };
  gl.getProgramParameter = (p, what) => {
    if (what === COMPLETION_STATUS && waiting.has(p)) return true;
    need(p);
    return real.getProgramParameter(p, what);
  };
  // Everything else that needs the program (or a shader's result) made.
  const first = <K extends 'useProgram' | 'getProgramInfoLog' | 'getActiveUniform' | 'getActiveAttrib' | 'getUniformLocation' | 'getAttribLocation' | 'getUniformBlockIndex' | 'getUniformIndices' | 'validateProgram'>(name: K): void => {
    const f = (gl[name] as (...a: unknown[]) => unknown).bind(gl);
    (gl as unknown as Record<string, unknown>)[name] = (...a: unknown[]) => {
      need(a[0] as WebGLProgram | null);
      return f(...a);
    };
  };
  for (const name of ['useProgram', 'getProgramInfoLog', 'getActiveUniform', 'getActiveAttrib', 'getUniformLocation', 'getAttribLocation', 'getUniformBlockIndex', 'getUniformIndices', 'validateProgram'] as const) first(name);
  for (const name of ['getShaderParameter', 'getShaderInfoLog'] as const) {
    const f = (gl[name] as (...a: unknown[]) => unknown).bind(gl);
    (gl as unknown as Record<string, unknown>)[name] = (...a: unknown[]) => {
      compile(a[0] as WebGLShader);
      return f(...a);
    };
  }
  return {
    get waiting() {
      return waiting.size;
    },
  };
}
