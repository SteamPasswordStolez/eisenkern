/**
 * three.js's generated GLSL (WebGL 2, after naga's preprocessor has run its macros and #ifs) rearranged
 * into the Vulkan-style GLSL naga translates to WGSL: every material three draws becomes a WebGPU shader
 * without being written again, so the picture stays the same.
 *
 * - Loose uniforms go into one block (`layout(set = 0, binding = 0) uniform ThreeU { ... }`), struct types
 *   first; bools there become ints (WGSL's uniform buffers can't hold bool) read through `(name != 0)`.
 * - Samplers get bindings from 1 on, in order.
 * - Vertex inputs and varyings get locations (varyings by name, so both stages agree).
 * - `const in` parameters lose the `const`.
 *
 * Import-free on purpose (runs in a worker and in Node tests).
 */

/** The uniform blocks of a translated program: binding, block name, which uniforms. */
export const UNIFORM_BLOCKS = [
  { name: 'FrameU', binding: 0, scope: 'frame' },
  { name: 'MatU', binding: 1, scope: 'material' },
  { name: 'ObjU', binding: 2, scope: 'object' },
] as const;
/** Texture / sampler pairs start here. */
export const SAMPLER_BASE = 3;

/** Uniforms the same for every draw of a pass (camera, lights, shadows, fog): a value lies with those that change as often as it does. */
const FRAME_UNIFORMS = new Set([
  'engineViewport',
  'projectionMatrix',
  'viewMatrix',
  'cameraPosition',
  'isOrthographic',
  'isOrthographic_b',
  'toneMappingExposure',
  'logDepthBufFC',
  'ambientLightColor',
  'lightProbe',
  'directionalLights',
  'directionalLightShadows',
  'directionalShadowMatrix',
  'spotLights',
  'spotLightShadows',
  'spotLightMatrix',
  'rectAreaLights',
  'pointLights',
  'pointLightShadows',
  'pointShadowMatrix',
  'hemisphereLights',
  'fogColor',
  'fogDensity',
  'fogNear',
  'fogFar',
]);
/** Uniforms of the object drawn. */
const OBJECT_UNIFORMS = new Set(['modelMatrix', 'modelViewMatrix', 'normalMatrix', 'receiveShadow', 'receiveShadow_b', 'bindMatrix', 'bindMatrixInverse', 'center', 'morphTargetBaseInfluence', 'morphTargetInfluences', 'morphTargetsTextureSize']);

export function uniformScope(name: string): 'frame' | 'material' | 'object' {
  return FRAME_UNIFORMS.has(name) ? 'frame' : OBJECT_UNIFORMS.has(name) ? 'object' : 'material';
}

export interface GlslLayout {
  /** Uniform block members in order: GLSL type, name, array length (0: none), whether it was a bool. */
  uniforms: { type: string; name: string; count: number; bool: boolean }[];
  /**
   * Sampler uniforms, each split into a texture (`binding`) and a sampler (`binding + 1`): GLSL type, name
   * (arrays as `name[k]` -> one entry each, `index` k).
   */
  samplers: { binding: number; type: string; name: string; index: number }[];
  /** Vertex inputs: location, type, name (vertex stage only). */
  inputs: { location: number; type: string; name: string }[];
}

const SAMPLER = /^(u|i)?sampler(2D|3D|Cube|2DArray|2DShadow|CubeShadow|2DArrayShadow)$/;

/** A combined sampler type as its texture type, sampler type and constructor (Vulkan GLSL). */
function splitType(type: string): { tex: string; smp: string } {
  const m = SAMPLER.exec(type)!;
  const prefix = m[1] ?? '';
  const dim = m[2]!;
  const shadow = dim.endsWith('Shadow');
  return { tex: `${prefix}texture${dim.replace('Shadow', '')}`, smp: shadow ? 'samplerShadow' : 'sampler' };
}


/** Arguments of a call starting at the `(` at `open`: their spans, and where the call ends. */
function callArgs(code: string, open: number): { args: [number, number][]; end: number } {
  const args: [number, number][] = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') {
      depth--;
      if (depth === 0) {
        args.push([start, i]);
        return { args, end: i };
      }
    } else if (c === ',' && depth === 1) {
      args.push([start, i]);
      start = i + 1;
    }
  }
  throw new Error('unbalanced call');
}

/** Splits preprocessed text into top-level items (declarations, struct definitions, functions). */
function items(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  let structOpen = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '{') {
      if (depth === 0 && /^\s*struct\b/.test(text.slice(start, i))) structOpen = true;
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0 && !structOpen) {
        out.push(text.slice(start, i + 1));
        start = i + 1;
      }
    } else if (c === ';' && depth === 0) {
      out.push(text.slice(start, i + 1));
      start = i + 1;
      structOpen = false;
    }
  }
  const rest = text.slice(start).trim();
  if (rest) out.push(rest);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** `uniform <type> <name> [ N ] ;` (possibly several names) -> parts. */
function declaration(item: string): { qualifiers: string[]; type: string; names: { name: string; count: number }[] } | null {
  const m = /^((?:(?:uniform|in|out|flat|smooth|centroid|invariant|highp|mediump|lowp)\s+)+)(\w+)\s+([^;{}()=]+);$/.exec(item.replace(/\s+/g, ' '));
  if (!m) return null;
  const qualifiers = m[1]!.trim().split(' ');
  const names = m[3]!.split(',').map((part) => {
    const a = /^\s*(\w+)\s*(?:\[\s*(\d+)u?\s*\])?\s*$/.exec(part);
    return a ? { name: a[1]!, count: a[2] ? Number(a[2]) : 0 } : { name: part.trim(), count: 0 };
  });
  return { qualifiers, type: m[2]!, names };
}

/**
 * Rearranges one stage. `varyings`: the names of every varying of the program (both stages), so the two
 * get the same locations.
 */
export function vulkanGlsl(
  pre: string,
  stage: 'vertex' | 'fragment',
  varyings: { name: string; count: number }[],
  /** The program's shared layout: both stages declare the same block and bindings. */
  shared?: { uniforms: GlslLayout['uniforms']; samplers: string[]; structs: Map<string, string> },
): { glsl: string; layout: GlslLayout; structs: Map<string, string> } {
  const structs: string[] = [];
  const body: string[] = [];
  const layout: GlslLayout = { uniforms: [], samplers: [], inputs: [] };
  const header: string[] = [];
  const bools: string[] = [];
  const samplers: { id: string; array: string | null; type: string }[] = [];
  let drawId = false;
  let binding = SAMPLER_BASE;
  /** Vertex inputs as declared; a matrix comes in by its columns. */
  const declared: { name: string; type: string; cols: number }[] = [];
  // Varyings by name, each taking as many locations as it has elements (both stages agree).
  const varyLoc = new Map<string, number>();
  {
    const size = new Map<string, number>();
    for (const v of varyings) size.set(v.name, Math.max(size.get(v.name) ?? 1, v.count || 1));
    let at = 0;
    for (const name of [...size.keys()].sort()) {
      varyLoc.set(name, at);
      at += size.get(name)!;
    }
  }
  const matInputs: { name: string; cols: number }[] = [];
  const src = pre
    .replace(/\bconst\s+in\b/g, 'in')
    .replace(/\b(highp|mediump|lowp)\b/g, '')
    .replace(/\battribute\b/g, 'in')
    .replace(/\bvarying\b/g, stage === 'vertex' ? 'out' : 'in')
    // Vulkan's index builtins are unsigned (WebGL's are int).
    .replace(/\bgl_InstanceID\b/g, 'int( gl_InstanceIndex )')
    .replace(/\bgl_VertexID\b/g, 'int( gl_VertexIndex )')
    // naga has no modf: C's split (integral part truncated, the fraction keeping the sign).
    .replace(/\bmodf\s*\(/g, 'xlate_modf(')
    // GLSL 1 names raw shaders still use (three's prefix defines them for its own materials).
    .replace(/\btexture(2D|Cube|2DLod|CubeLod|2DLodEXT|CubeLodEXT)\s*\(/g, (_m, k: string) => (k.includes('Lod') ? 'textureLod(' : 'texture('))
    // WebGPU's framebuffer y runs down, WebGL's up: screen-space y derivatives change sign (three builds
    // tangent frames from them). The space before keeps '-' from joining a '-' before it into '--'.
    .replace(/\bdFdy\s*\(/g, stage === 'fragment' ? ' - dFdy(' : 'dFdy(');
  for (const it of items(src)) {
    if (/^precision\b/.test(it)) continue;
    if (/^struct\b/.test(it)) {
      structs.push(it);
      continue;
    }
    if (/^layout\b/.test(it)) {
      header.push(it);
      continue;
    }
    const d = declaration(it);
    if (d && d.qualifiers.includes('uniform')) {
      for (const n of d.names) {
        if (SAMPLER.test(d.type)) {
          const { tex, smp } = splitType(d.type);
          for (let k = 0; k < Math.max(1, n.count); k++) {
            const id = n.count ? `${n.name}_${k}` : n.name;
            // The program's binding for it (shared by both stages), else the next free one.
            if (shared) {
              const at = shared.samplers.indexOf(id);
              if (at >= 0) binding = SAMPLER_BASE + at * 2;
            }
            layout.samplers.push({ binding, type: d.type, name: n.name, index: n.count ? k : -1 });
            header.push(`layout(set = 0, binding = ${binding++}) uniform ${tex} ${id}_t;`);
            header.push(`layout(set = 0, binding = ${binding++}) uniform ${smp} ${id}_s;`);
            samplers.push({ id, array: n.count ? n.name : null, type: d.type });
          }
        } else if (n.name === '_gl_DrawID') {
          // BatchedMesh's draw number without multi-draw: the engine draws each range as an instance.
          drawId = true;
        } else {
          const bool = d.type === 'bool';
          if (bool) bools.push(n.name);
          layout.uniforms.push({ type: bool ? 'int' : d.type, name: bool ? `${n.name}_b` : n.name, count: n.count, bool });
        }
      }
      continue;
    }
    if (d && (d.qualifiers.includes('in') || d.qualifiers.includes('out'))) {
      const interp = d.qualifiers.filter((q) => q === 'flat' || q === 'smooth' || q === 'centroid').join(' ');
      const dir = d.qualifiers.includes('in') ? 'in' : 'out';
      for (const n of d.names) {
        if (stage === 'vertex' && dir === 'in') {
          declared.push({ name: n.name, type: d.type, cols: Number(/^mat([234])$/.exec(d.type)?.[1] ?? 0) });
          continue;
        }
        // A fragment shader's own output (a ShaderMaterial's `out vec4 ...`) is colour target 0.
        const loc = stage === 'fragment' && dir === 'out' ? 0 : (varyLoc.get(n.name) ?? -1);
        if (loc < 0) throw new Error(`varying ${n.name} not listed`);
        header.push(`layout(location = ${loc}) ${interp ? `${interp} ` : ''}${dir} ${d.type} ${n.name}${n.count ? `[${n.count}]` : ''};`);
      }
      continue;
    }
    body.push(it);
  }
  let code = body.join('\n');
  // Only the vertex inputs that are read. three declares position, normal and uv for every material, and WebGL drops
  // what goes unused; here the card would fetch all three for each vertex of the shadow maps.
  let input = 0;
  for (const { name, type, cols } of declared) {
    // (A function with a parameter of that name means its own: three's `rand( vec2 uv )` stands in every shader.)
    const read = new RegExp(`\\b${name}\\b`);
    if (!body.some((it) => read.test(it) && !read.test(/^[\w\s]+\(([^()]*)\)\s*\{/.exec(it)?.[1] ?? ''))) continue;
    if (!cols) {
      layout.inputs.push({ location: input, type, name });
      header.push(`layout(location = ${input++}) in ${type} ${name};`);
      continue;
    }
    // Matrices (instanceMatrix) as columns, the matrix rebuilt at the top of main.
    for (let c = 0; c < cols; c++) {
      layout.inputs.push({ location: input, type: `vec${cols}`, name: `${name}_c${c}` });
      header.push(`layout(location = ${input++}) in vec${cols} ${name}_c${c};`);
    }
    header.push(`${type} ${name};`);
    matInputs.push({ name, cols });
  }
  // A raw shader writing gl_FragColor (no three prefix to map it).
  if (stage === 'fragment' && /\bgl_FragColor\b/.test(code) && !header.some((h) => /\bout\b/.test(h))) {
    header.push('layout(location = 0) out vec4 xlate_FragColor;');
    code = code.replace(/\bgl_FragColor\b/g, 'xlate_FragColor');
  }
  if (stage === 'vertex') code = largest(code);
  code = splitSamplers(code, samplers);
  if (drawId) code = code.replace(/\b_gl_DrawID\b/g, 'int( gl_InstanceIndex )');
  if (matInputs.length)
    code = code.replace(
      /\bvoid\s+main\s*\(\s*\)\s*\{/,
      (m) => `${m}\n${matInputs.map((x) => `${x.name} = mat${x.cols}(${Array.from({ length: x.cols }, (_, c) => `${x.name}_c${c}`).join(', ')});`).join('\n')}`,
    );
  // Bools held as ints in the block, read as bools.
  for (const b of bools) code = code.replace(new RegExp(`\\b${b}\\b`, 'g'), `( ${b}_b != 0 )`);
  // Both stages declare the program's whole block (the same buffer is bound to both) and its samplers.
  const structMap = new Map(structs.map((st) => [/^struct\s+(\w+)/.exec(st)![1]!, st]));
  if (shared) {
    for (const [name, def] of shared.structs) if (!structMap.has(name)) {
      structMap.set(name, def);
      structs.unshift(def);
    }
    const own = new Set(layout.uniforms.map((u) => u.name));
    for (const u of shared.uniforms) if (!own.has(u.name)) layout.uniforms.push(u);
    const order = new Map(shared.uniforms.map((u, i) => [u.name, i]));
    layout.uniforms.sort((a, b) => order.get(a.name)! - order.get(b.name)!);
  }
  // Three blocks by how often their values change (frame: once a pass; material; object: every draw).
  // A block with nothing in it still exists (the bind group layout is the same for every program).
  const block = UNIFORM_BLOCKS.map(({ name, binding: b, scope }) => {
    const own = layout.uniforms.filter((u) => uniformScope(u.name) === scope);
    const body = own.length ? own.map((u) => `  ${u.type} ${u.name}${u.count ? `[${u.count}]` : ''};`).join('\n') : `  vec4 xlate_${scope}_pad;`;
    return `layout(set = 0, binding = ${b}) uniform ${name} {\n${body}\n};`;
  }).join('\n');
  const helpers = /\bxlate_modf\(/.test(code) ? 'float xlate_modf( float x, out float i ) { i = trunc( x ); return x - i; }' : '';
  const glsl = ['#version 450', ...structs, block, ...header, helpers, code].filter(Boolean).join('\n');
  return { glsl, layout, structs: structMap };
}

/** The varyings a stage declares (`out` in the vertex stage, `in` in the fragment stage), from preprocessed text. */
export function varyingsOf(pre: string, stage: 'vertex' | 'fragment'): { name: string; count: number }[] {
  const out: { name: string; count: number }[] = [];
  for (const it of items(pre.replace(/\bvarying\b/g, stage === 'vertex' ? 'out' : 'in'))) {
    if (/^layout\b/.test(it)) continue;
    const d = declaration(it);
    if (!d || d.qualifiers.includes('uniform')) continue;
    if (stage === 'vertex' ? d.qualifiers.includes('out') : d.qualifiers.includes('in')) for (const n of d.names) out.push(n);
  }
  return out;
}

/** A vertex has no neighbours to tell which size of a picture it needs: GLSL takes the largest then, WGSL wants it said. */
function largest(code: string): string {
  let out = '';
  let at = 0;
  for (const m of code.matchAll(/\btexture\s*\(/g)) {
    if (m.index < at) continue;
    const { args, end } = callArgs(code, m.index + m[0].length - 1);
    out += `${code.slice(at, m.index)}textureLod(${largest(code.slice(args[0]![0], args[1]![1]))}, 0.0)`;
    at = end + 1;
  }
  return out + code.slice(at);
}

/**
 * Combined samplers as texture + sampler pairs (naga has no combined type): uniforms become
 * `TYPE(name_t, name_s)` where used, functions taking a sampler take the two parts instead, and their
 * callers pass the two parts. Sampler arrays (shadow maps) are split element by element (three unrolls
 * the loops reading them, so every index is a literal).
 */
function splitSamplers(code: string, samplers: { id: string; array: string | null; type: string }[]): string {
  for (const s of samplers) if (s.array) code = code.replace(new RegExp(`\\b${s.array}\\s*\\[\\s*${s.id.slice(s.array.length + 1)}u?\\s*\\]`, 'g'), s.id);
  // Functions with sampler parameters: the parameters split, their uses inside rebuilt.
  const fnSamplerArgs = new Map<string, number[]>();
  code = code.replace(/(\w+)\s+(\w+)\s*\(([^(){};]*)\)\s*\{/g, (whole, ret: string, name: string, params: string) => {
    const parts = params.split(',');
    const idx: number[] = [];
    const rewritten = parts.map((p, i) => {
      const m = /^\s*((?:in\s+)?)((?:u|i)?sampler\w+)\s+(\w+)\s*$/.exec(p);
      if (!m || !SAMPLER.test(m[2]!)) return p;
      idx.push(i);
      const { tex, smp } = splitType(m[2]!);
      return ` ${tex} ${m[3]}_pt, ${smp} ${m[3]}_ps`;
    });
    if (!idx.length) return whole;
    fnSamplerArgs.set(name, idx);
    // Mark the parameters for the body rewrite below.
    return `${ret} ${name}(${rewritten.join(',')}) {/*SPLIT:${parts.map((p, i) => (idx.includes(i) ? /(\w+)\s*$/.exec(p)![1] + ':' + /((?:u|i)?sampler\w+)/.exec(p)![1] : '')).filter(Boolean).join(',')}*/`;
  });
  // Inside each marked function, its sampler parameters' uses -> the constructor.
  code = code.replace(/\{\/\*SPLIT:([^*]*)\*\/([\s\S]*?)\n\}/g, (_w, list: string, bodyText: string) => {
    let b = bodyText;
    for (const entry of list.split(',')) {
      const [p, type] = entry.split(':') as [string, string];
      b = b.replace(new RegExp(`\\b${p}\\b`, 'g'), `${type}(${p}_pt, ${p}_ps)`);
    }
    return `{${b}\n}`;
  });
  // Uniform samplers' uses -> the constructor.
  for (const s of samplers) code = code.replace(new RegExp(`\\b${s.id}\\b(?!_[ts])`, 'g'), `${s.type}(${s.id}_t, ${s.id}_s)`);
  // Calls of the split functions: a constructor argument in a sampler slot -> its two parts.
  for (const [name, idx] of fnSamplerArgs) {
    const re = new RegExp(`\\b${name}\\s*\\(`, 'g');
    let out = '';
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(code))) {
      const open = m.index + m[0].length - 1;
      const { args, end } = callArgs(code, open);
      // The definition itself (its parameters are types) is left alone.
      if (/^\s*(?:u|i)?texture\w+\s/.test(code.slice(args[0]![0], args[0]![1])) || /\)\s*\{/.test(code.slice(end, end + 4))) continue;
      out += code.slice(last, open + 1);
      out += args
        .map(([a, z], i) => {
          const arg = code.slice(a, z);
          if (!idx.includes(i)) return arg;
          const c = /^\s*\w+\s*\(\s*(\w+)\s*,\s*(\w+)\s*\)\s*$/.exec(arg);
          return c ? ` ${c[1]}, ${c[2]} ` : arg;
        })
        .join(',');
      out += ')';
      last = end + 1;
      re.lastIndex = end + 1;
    }
    code = out + code.slice(last);
  }
  return code;
}

/**
 * The WGSL naga wrote, made ready for the browser: GLSL lets derivatives (implicit-LOD sampling, depth
 * compares) happen in branches that differ between neighbouring pixels (three's shadow and environment
 * code does); WGSL refuses that unless told to behave as GLSL does.
 */
export function finishWgsl(wgsl: string): string {
  return `diagnostic(off, derivative_uniformity);\n${reachedOnly(wgsl)}`;
}

/**
 * Leaves out the functions `main` never comes to. three's chunks bring along a third more than a material uses, and the
 * browser reads every shader on the one thread all it shows goes through.
 */
export function reachedOnly(wgsl: string): string {
  // (As naga writes them: a function's own closing brace is the first at the start of a line.)
  const fns = Array.from(wgsl.matchAll(/^fn (\w+)[^]*?^\}\n?/gm), (m) => ({ name: m[1]!, from: m.index, to: m.index + m[0].length, text: m[0] }));
  const byName = new Map(fns.map((f) => [f.name, f.text]));
  const reached = new Set<string>();
  const line = ['main'];
  while (line.length) {
    const name = line.pop()!;
    const text = byName.get(name);
    if (text === undefined || reached.has(name)) continue;
    reached.add(name);
    for (const m of text.matchAll(/\b(\w+)\(/g)) line.push(m[1]!);
  }
  if (!reached.size) return wgsl;
  let out = '';
  let at = 0;
  for (const f of fns) {
    out += wgsl.slice(at, f.from) + (reached.has(f.name) ? f.text : '');
    at = f.to;
  }
  return out + wgsl.slice(at);
}

/**
 * Both stages of a program, preprocessed (`preprocess` in the wasm): their shared layout (every uniform of
 * either stage in one block, vertex stage's first; every sampler with one binding pair) and each stage's
 * GLSL ready for naga.
 */
export function programGlsl(vertPre: string, fragPre: string, line = false): { vertex: string; fragment: string; layout: GlslLayout } {
  // Restore the lower-left WebGL origin at pixel centres. Replacing the whole
  // builtin covers swizzles, calls and reads of gl_FragCoord as a vec4.
  if (/\bgl_FragCoord\b/.test(fragPre)) {
    fragPre = 'uniform vec2 engineViewport;\n' + fragPre.replace(/\bgl_FragCoord\b/g,
      'vec4(gl_FragCoord.x, engineViewport.y - gl_FragCoord.y, gl_FragCoord.zw)');
  }
  if (line) vertPre = lineQuad(vertPre);
  else [vertPre, fragPre] = pointQuad(vertPre, fragPre);
  // A varying the fragment stage reads but the vertex stage never declares (WebGL lets that pass, WebGPU
  // doesn't): declared and zeroed in the vertex stage.
  const outs = new Set(varyingsOf(vertPre, 'vertex').map((v) => v.name));
  const missing = varyingDecls(fragPre).filter((v) => !outs.has(v.name) && v.count === 0);
  if (missing.length) {
    const decls = missing.map((v) => `out ${v.type} ${v.name};`).join('\n');
    const zero = missing.map((v) => `${v.name} = ${v.type}(0);`).join('\n');
    vertPre = vertPre.replace(/\bvoid\s+main\s*\(\s*\)\s*\{/, (m) => `${decls}\n${m}\n${zero}`);
  }
  const vary = [...varyingsOf(vertPre, 'vertex'), ...varyingsOf(fragPre, 'fragment')];
  const v0 = vulkanGlsl(vertPre, 'vertex', vary);
  const f0 = vulkanGlsl(fragPre, 'fragment', vary);
  const uniforms = [...v0.layout.uniforms];
  const seen = new Set(uniforms.map((u) => u.name));
  for (const u of f0.layout.uniforms) if (!seen.has(u.name)) uniforms.push(u);
  const ids = (l: GlslLayout) => l.samplers.map((x) => (x.index >= 0 ? `${x.name}_${x.index}` : x.name));
  // The fragment stage's first: a material's is the same text then whether it is drawn one by one, instanced or batched
  // (whose vertex stage reads tables of its own), and the same text is compiled once.
  const samplers = [...new Set([...ids(f0.layout), ...ids(v0.layout)])];
  const structs = new Map([...f0.structs, ...v0.structs]);
  const shared = { uniforms, samplers, structs };
  const v = vulkanGlsl(vertPre, 'vertex', vary, shared);
  const f = vulkanGlsl(fragPre, 'fragment', vary, shared);
  const all = new Map<string, GlslLayout['samplers'][number]>();
  for (const x of [...v.layout.samplers, ...f.layout.samplers]) all.set(`${x.name}_${x.index}`, x);
  return { vertex: v.glsl, fragment: f.glsl, layout: { uniforms, samplers: [...all.values()].sort((a, b) => a.binding - b.binding), inputs: v.layout.inputs } };
}

/** WebGL points become two triangles per instance. The original vertex shader still
 * computes size in pixels and clip-space centre. Point coordinates start at the top left. */
function pointQuad(vertex: string, fragment: string): [string, string] {
  if (!/\bgl_PointSize\b/.test(vertex)) return [vertex, fragment];
  const source = vertex.replace(/\bgl_PointSize\b/g, 'enginePointSize').replace(/\bvoid\s+main\s*\(\s*\)/, 'void pointMain()');
  const v = `uniform vec2 engineViewport;
out vec2 enginePointCoord;
float enginePointSize;
${source}
void main() {
  enginePointSize = 1.0;
  pointMain();
  int i = int(gl_VertexIndex) % 6;
  vec2 corner = vec2(i == 1 || i == 3 || i == 4 ? 1.0 : -1.0,
                     i == 2 || i == 4 || i == 5 ? 1.0 : -1.0);
  enginePointCoord = vec2(0.5) + corner * vec2(0.5, -0.5);
  if (abs(gl_Position.x) > gl_Position.w || abs(gl_Position.y) > gl_Position.w) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  } else {
    gl_Position.xy += corner * max(enginePointSize, 1.0) * gl_Position.w / engineViewport;
  }
}`;
  return [v, 'in vec2 enginePointCoord;\n' + fragment.replace(/\bgl_PointCoord\b/g, 'enginePointCoord')];
}

/** Run the original vertex stage for each endpoint so custom animation
 * and depth still match. Use the selected endpoint's varyings for this corner. */
function lineQuad(pre: string): string {
  const assign: string[] = [];
  const source = items(pre.replace(/\battribute\b/g, 'in')).map((item) => {
    const d = declaration(item);
    if (!d?.qualifiers.includes('in')) return item;
    return d.names.map(({ name }) => {
      assign.push(`${name} = tail ? engineEnd_${name} : engineStart_${name};`);
      return `in ${d.type} engineStart_${name}; in ${d.type} engineEnd_${name}; ${d.type} ${name};`;
    }).join('\n');
  }).join('\n').replace(/\bvoid\s+main\s*\(\s*\)/, 'void lineMain()');
  return `uniform vec2 engineViewport;
${source}
void endpoint(bool tail) {
  ${assign.join('\n  ')}
  lineMain();
}
void main() {
  int i = int(gl_VertexIndex) % 6;
  bool last = i == 1 || i == 3 || i == 4;
  endpoint(!last);
  vec4 other = gl_Position;
  endpoint(last);
  vec4 pos = gl_Position;
  // Clip before computing the screen-space normal. WebGPU has z >= 0.
  if (pos.z < 0.0 && other.z < 0.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  if (pos.z < 0.0) pos = mix(pos, other, pos.z / (pos.z - other.z));
  if (other.z < 0.0) other = mix(other, pos, other.z / (other.z - pos.z));
  vec2 v = (other.xy / other.w - pos.xy / pos.w) * engineViewport;
  vec2 n = vec2(-v.y, v.x) / max(length(v), 0.00001);
  float side = (i == 2 || i == 4 || i == 5) ? 1.0 : -1.0;
  pos.xy += (last ? -side : side) * n * pos.w / engineViewport;
  gl_Position = pos;
}`;
}

/** The fragment stage's varyings with their types. */
function varyingDecls(pre: string): { type: string; name: string; count: number }[] {
  const out: { type: string; name: string; count: number }[] = [];
  for (const it of items(pre.replace(/\bvarying\b/g, 'in'))) {
    if (/^layout\b/.test(it)) continue;
    const d = declaration(it);
    if (!d || !d.qualifiers.includes('in') || d.qualifiers.includes('uniform')) continue;
    for (const n of d.names) out.push({ type: d.type, name: n.name, count: n.count });
  }
  return out;
}
