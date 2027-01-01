import { settled } from './settled';
import { putFloat, writeValue, type Words, type WType } from './layout';

/** A member of a uniform block: where it goes and the name three keeps its value under. */
export interface BlockMember {
  name: string;
  offset: number;
  type: WType;
}

/** A uniform as three keeps it: the object stays, its value changes. */
export interface Uniform {
  value: unknown;
}

const F32 = 0;
const I32 = 1;
const U32 = 2;
const VEC = 3;
const MAT3 = 4;
const MAT4 = 5;
/** Arrays, structs and the odd shapes: written value by value (layout.ts). */
const ANY = 6;

function kindOf(t: WType): number {
  if (t.kind === 'scalar') return t.comp === 'f32' ? F32 : t.comp === 'i32' ? I32 : U32;
  if (t.kind === 'vec') return t.comp === 'f32' ? VEC : ANY;
  if (t.kind === 'mat' && t.cols === t.rows && t.rows! > 2) return t.rows === 3 ? MAT3 : MAT4;
  return ANY;
}

/**
 * Writes one uniform block over and over from the same uniforms. Looking every member up by name, then finding out
 * what kind of value it is, takes longer than writing it, and mostly for values that are there already; which uniform
 * goes where, and as what, is worked out here once. What it writes is
 * what `writeValue` writes for each member, over what was there: `Words.other` tells whether any of it is new.
 */
export class BlockWriter {
  private readonly kind: Uint8Array;
  private readonly word: Uint32Array;
  private readonly from: (Uniform | undefined)[];
  /** Those whose value never changes (settled.ts). */
  private readonly fixed: Uint8Array;

  constructor(private readonly members: readonly BlockMember[], private readonly uniforms: Record<string, Uniform | undefined>) {
    this.kind = Uint8Array.from(members, (m) => kindOf(m.type));
    this.word = Uint32Array.from(members, (m) => m.offset >> 2);
    this.from = members.map((m) => uniforms[m.name]);
    this.fixed = Uint8Array.from(this.from, (u) => (u && settled(u) ? 1 : 0));
  }

  /** Whether any of them has to be asked for again: not all are there yet, or fixed. */
  get loose(): boolean {
    return this.fixed.includes(0);
  }

  /** `at`: the block's first byte. `again`: written there before, so what never changes stands. */
  write(w: Words, at: number, again = false): void {
    const { kind, word, from, members, fixed } = this;
    const base = at >> 2;
    for (let i = 0; i < members.length; i++) {
      if (again && fixed[i] === 1) continue;
      // One that came later than the block.
      const u = from[i] ?? (from[i] = this.uniforms[members[i]!.name]);
      if (u === undefined) continue;
      const v = u.value;
      if (v === undefined || v === null) {
        writeValue(w, at + members[i]!.offset, members[i]!.type, v);
        continue;
      }
      const o = base + word[i]!;
      switch (kind[i]) {
        // A boolean becomes 1 or 0 on its way in.
        case F32:
          putFloat(w, o, v as number);
          break;
        case I32:
        case U32: {
          const was = w.u32[o];
          if (kind[i] === I32) w.i32[o] = v as number;
          else w.u32[o] = v as number;
          if (w.u32[o] !== was) w.other = true;
          break;
        }
        case VEC:
          vec(w, o, members[i]!.type.n!, v);
          break;
        case MAT3:
          mat3(w, o, (v as { elements?: ArrayLike<number> }).elements ?? (v as ArrayLike<number>));
          break;
        case MAT4:
          mat4(w, o, (v as { elements?: ArrayLike<number> }).elements ?? (v as ArrayLike<number>));
          break;
        default:
          writeValue(w, at + members[i]!.offset, members[i]!.type, v);
      }
    }
  }
}

function vec(w: Words, o: number, n: number, value: unknown): void {
  const v = value as { x?: number; y: number; z?: number; w?: number };
  if (v.x !== undefined) {
    putFloat(w, o, v.x);
    putFloat(w, o + 1, v.y);
    if (n > 2) putFloat(w, o + 2, v.z ?? 0);
    if (n > 3) putFloat(w, o + 3, v.w ?? 0);
    return;
  }
  const c = value as { r?: number; g: number; b: number };
  if (c.r !== undefined) {
    putFloat(w, o, c.r);
    putFloat(w, o + 1, c.g);
    if (n > 2) putFloat(w, o + 2, c.b);
    if (n > 3) putFloat(w, o + 3, 1);
    return;
  }
  const a = value as ArrayLike<number>;
  for (let i = 0; i < n; i++) putFloat(w, o + i, a[i] ?? 0);
}

/** A 3 x 3 matrix, each column on four words. */
export function mat3(w: Words, o: number, e: ArrayLike<number>): void {
  putFloat(w, o, e[0] ?? 0);
  putFloat(w, o + 1, e[1] ?? 0);
  putFloat(w, o + 2, e[2] ?? 0);
  putFloat(w, o + 4, e[3] ?? 0);
  putFloat(w, o + 5, e[4] ?? 0);
  putFloat(w, o + 6, e[5] ?? 0);
  putFloat(w, o + 8, e[6] ?? 0);
  putFloat(w, o + 9, e[7] ?? 0);
  putFloat(w, o + 10, e[8] ?? 0);
}

export function mat4(w: Words, o: number, e: ArrayLike<number>): void {
  for (let i = 0; i < 16; i++) putFloat(w, o + i, e[i] ?? 0);
}
