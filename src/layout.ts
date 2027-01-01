/**
 * Where each member of a translated program's uniform block lives, read from the
 * WGSL naga wrote (its struct definitions, @align / @size included) with WGSL's layout rules, and three's
 * uniform values (numbers, bools, vectors, colours, matrices, arrays, arrays of structs) written there.
 */

export interface WType {
  kind: 'scalar' | 'vec' | 'mat' | 'array' | 'struct';
  align: number;
  size: number;
  /** scalar / vec / mat: the component type. */
  comp?: 'f32' | 'i32' | 'u32';
  /** vec: components; mat: columns x rows. */
  n?: number;
  cols?: number;
  rows?: number;
  /** array: element type, length, stride. */
  elem?: WType;
  length?: number;
  stride?: number;
  /** struct: name and members. */
  name?: string;
  members?: WMember[];
}

export interface WMember {
  name: string;
  type: WType;
  offset: number;
  /** The name three uses when it differs (bools held as ints are `<name>_b` in the block, words of WGSL's own `<name>_`). */
  alt?: string;
}

const round = (n: number, a: number) => Math.ceil(n / a) * a;

/** The structs of a WGSL module, laid out. */
export function wgslStructs(wgsl: string): Map<string, WType> {
  const defs = new Map<string, string>();
  for (const m of wgsl.matchAll(/struct\s+(\w+)\s*\{([^}]*)\}/g)) defs.set(m[1]!, m[2]!);
  const done = new Map<string, WType>();
  const typeOf = (t: string): WType => {
    t = t.trim();
    const sc = /^(f32|i32|u32|bool)$/.exec(t);
    if (sc) return { kind: 'scalar', align: 4, size: 4, comp: sc[1] === 'bool' ? 'u32' : (sc[1] as 'f32') };
    const v = /^vec([234])<(f32|i32|u32)>$/.exec(t) ?? /^vec([234])([fiu])$/.exec(t);
    if (v) {
      const n = Number(v[1]);
      const comp = (v[2]!.length === 1 ? { f: 'f32', i: 'i32', u: 'u32' }[v[2] as 'f'] : v[2]) as 'f32';
      return { kind: 'vec', n, comp, align: n === 2 ? 8 : 16, size: n * 4 };
    }
    const m = /^mat([234])x([234])<f32>$/.exec(t) ?? /^mat([234])x([234])f$/.exec(t);
    if (m) {
      const cols = Number(m[1]);
      const rows = Number(m[2]);
      const ca = rows === 2 ? 8 : 16;
      return { kind: 'mat', cols, rows, comp: 'f32', align: ca, size: cols * ca };
    }
    const a = /^array<(.+),\s*(\d+)u?>$/.exec(t);
    if (a) {
      const elem = typeOf(a[1]!);
      const length = Number(a[2]);
      // WGSL's own layout: the uniform address space's 16-byte rules only decide whether a shader is
      // accepted (browsers with uniform_buffer_standard_layout accept more), never where things sit.
      const stride = round(elem.size, elem.align);
      // Compatibility wrappers affect the stride only. three still supplies a flat
      // array of the original scalar or vector values.
      const value = elem.members?.length === 1 && elem.members[0]!.name === 'xlate_value' ? elem.members[0]!.type : elem;
      return { kind: 'array', elem: value, length, stride, align: elem.align, size: stride * length };
    }
    return struct(t);
  };
  const struct = (name: string): WType => {
    const have = done.get(name);
    if (have) return have;
    const body = defs.get(name);
    if (body === undefined) throw new Error(`unknown WGSL type ${name}`);
    const members: WMember[] = [];
    let at = 0;
    let maxAlign = 4;
    for (const raw of splitTop(body)) {
      const line = raw.trim();
      if (!line) continue;
      const alignAttr = /@align\((\d+)\)/.exec(line);
      const sizeAttr = /@size\((\d+)\)/.exec(line);
      const mm = /(\w+)\s*:\s*(.+)$/.exec(line.replace(/@\w+\([^)]*\)\s*/g, ''));
      if (!mm) continue;
      const type = typeOf(mm[2]!);
      const align = alignAttr ? Number(alignAttr[1]) : type.align;
      at = round(at, align);
      const name = mm[1]!;
      // (naga puts a _ behind what WGSL keeps for itself, `self` or `target`, and behind a last digit: three knows such a
      // uniform by the name it had.)
      const alt = name.endsWith('_b') ? name.slice(0, -2) : name.endsWith('_') ? name.slice(0, -1) : null;
      members.push({ name, type, offset: at, ...(alt ? { alt } : {}) });
      at += sizeAttr ? Number(sizeAttr[1]) : type.size;
      maxAlign = Math.max(maxAlign, align);
    }
    const t: WType = { kind: 'struct', name, members, align: maxAlign, size: round(at, maxAlign) };
    done.set(name, t);
    return t;
  };
  for (const name of defs.keys()) struct(name);
  return done;
}

type Vec = { x: number; y: number; z?: number; w?: number };
type Col = { r: number; g: number; b: number };

/** Views on one buffer: values are written as 32-bit words (every offset is a multiple of 4). */
export interface Words {
  f32: Float32Array;
  i32: Int32Array;
  u32: Uint32Array;
  /** Set by every write that puts other bits in a word than were there (cleared by whoever asks). */
  other: boolean;
}

export function wordsOf(buf: ArrayBuffer): Words {
  return { f32: new Float32Array(buf), i32: new Int32Array(buf), u32: new Uint32Array(buf), other: false };
}

/** Writes a float. A block that keeps its place need only go to the GPU when one of these found something else there. */
export function putFloat(w: Words, word: number, v: number): void {
  const { u32 } = w;
  const was = u32[word];
  w.f32[word] = v;
  if (u32[word] !== was) w.other = true;
}

function put(w: Words, word: number, comp: WType['comp'], v: number): void {
  if (comp === 'f32') {
    putFloat(w, word, v);
    return;
  }
  const { u32 } = w;
  const was = u32[word];
  if (comp === 'i32') w.i32[word] = v;
  else u32[word] = v;
  if (u32[word] !== was) w.other = true;
}

/** Nothing where a value was. */
function clear(w: Words, word: number, words: number): void {
  const { u32 } = w;
  for (let i = word; i < word + words; i++) {
    if (u32[i] === 0) continue;
    u32[i] = 0;
    w.other = true;
  }
}

/** Writes `value` (as three keeps uniform values) of WGSL type `t` at byte `offset`, allocating nothing; without one, zeros. */
export function writeValue(w: Words, offset: number, t: WType, value: unknown): void {
  const word = offset >> 2;
  if (value === undefined || value === null) {
    clear(w, word, t.size >> 2);
    return;
  }
  switch (t.kind) {
    case 'scalar':
      put(w, word, t.comp, typeof value === 'boolean' ? (value ? 1 : 0) : (value as number));
      return;
    case 'vec': {
      const n = t.n!;
      if (Array.isArray(value) || ArrayBuffer.isView(value)) {
        const a = value as ArrayLike<number>;
        for (let i = 0; i < n; i++) put(w, word + i, t.comp, a[i] ?? 0);
      } else if ((value as Col).r !== undefined) {
        const c = value as Col;
        put(w, word, t.comp, c.r);
        if (n > 1) put(w, word + 1, t.comp, c.g);
        if (n > 2) put(w, word + 2, t.comp, c.b);
        if (n > 3) put(w, word + 3, t.comp, 1);
      } else {
        const v = value as Vec;
        put(w, word, t.comp, v.x);
        if (n > 1) put(w, word + 1, t.comp, v.y);
        if (n > 2) put(w, word + 2, t.comp, v.z ?? 0);
        if (n > 3) put(w, word + 3, t.comp, v.w ?? 0);
      }
      return;
    }
    case 'mat':
      writeMat(w, word, t, (value as { elements?: ArrayLike<number> }).elements ?? (value as ArrayLike<number>), 0);
      return;
    case 'array': {
      const elem = t.elem!;
      const len = t.length!;
      // three keeps arrays as JS arrays of values, or flat typed arrays of numbers (float / vec / mat arrays).
      if (ArrayBuffer.isView(value) && elem.kind !== 'struct') {
        const flat = value as unknown as ArrayLike<number>;
        const per = elem.kind === 'scalar' ? 1 : elem.kind === 'vec' ? elem.n! : elem.cols! * elem.rows!;
        const step = t.stride! >> 2;
        for (let i = 0; i < len; i++) {
          const at = word + i * step;
          if (elem.kind === 'mat') writeMat(w, at, elem, flat, i * per);
          else for (let k = 0; k < per; k++) put(w, at + k, elem.comp, flat[i * per + k] ?? 0);
        }
        return;
      }
      const arr = value as unknown[];
      const n = Math.min(len, arr.length);
      for (let i = 0; i < n; i++) writeValue(w, offset + i * t.stride!, elem, arr[i]);
      if (n < len) clear(w, word + (n * t.stride!) / 4, ((len - n) * t.stride!) / 4);
      return;
    }
    case 'struct': {
      const obj = value as Record<string, unknown>;
      for (const m of t.members!) {
        const v = obj[m.name];
        writeValue(w, offset + m.offset, m.type, v !== undefined ? v : m.alt ? obj[m.alt] : undefined);
      }
      return;
    }
  }
}

function writeMat(w: Words, word: number, t: WType, e: ArrayLike<number>, base: number): void {
  const rows = t.rows!;
  const colWords = rows === 2 ? 2 : 4;
  for (let c = 0; c < t.cols!; c++) for (let r = 0; r < rows; r++) putFloat(w, word + c * colWords + r, e[base + c * rows + r] ?? 0);
}

/** Splits at commas outside <> and (). */
function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '<' || c === '(') depth++;
    else if (c === '>' || c === ')') depth--;
    else if (c === ',' && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}
