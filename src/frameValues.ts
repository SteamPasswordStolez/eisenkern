import { BlockWriter, type BlockMember, type Uniform } from './blockWriter';
import { wordsOf, type Words, type WType } from './layout';

/** One value of a pass, laid out as the shaders have it. */
interface Value {
  uniform: Uniform;
  writer: BlockWriter;
  words: Words;
  /** The pass it was last written for, and how often it has been another one. */
  pass: number;
  version: number;
}

/** A block's member: the value it is a copy of, where that goes in it, and which of the value's versions it holds. */
export interface Part {
  value: Value;
  word: number;
  held: number;
}

/**
 * What the shaders of one kind of pass know of the camera, the fog and the lights. Shaders differ in which of these they
 * ask for, so a pass has several such blocks. Each value is worked out once a pass, and a block takes over those that are
 * others than it holds: numbers the same for a whole frame lie in one place and are only referred to, as in the view's
 * buffer of Unreal and the "Frame" block of Frostbite's shaders.
 */
export class FrameValues {
  private readonly values = new Map<string, Value[]>();

  /** The parts of a block with these members: the engine's own values, by name. */
  parts(members: readonly BlockMember[], own: Record<string, Uniform | undefined>): Part[] {
    return members.flatMap((m) => {
      const uniform = own[m.name];
      return uniform ? [{ value: this.valueOf(m.name, m.type, uniform), word: m.offset >> 2, held: -1 }] : [];
    });
  }

  private valueOf(name: string, type: WType, uniform: Uniform): Value {
    const key = name + JSON.stringify(type);
    let those = this.values.get(key);
    if (!those) this.values.set(key, (those = []));
    let v = those.find((x) => x.uniform === uniform);
    if (!v) {
      if (those.length >= 8) those.shift();
      v = { uniform, writer: new BlockWriter([{ name, offset: 0, type }], { [name]: uniform }), words: wordsOf(new ArrayBuffer(Math.ceil(type.size / 4) * 4)), pass: -1, version: 0 };
      those.push(v);
    }
    return v;
  }

  /** Brings a block (at byte `at` of `to`) up to pass `pass`; `anew`: it holds nothing yet. Whether anything in it is new. */
  static copy(parts: readonly Part[], to: Words, at: number, pass: number, anew: boolean): boolean {
    let other = false;
    const base = at >> 2;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      const v = p.value;
      if (v.pass !== pass) {
        v.pass = pass;
        v.words.other = false;
        v.writer.write(v.words, 0);
        if (v.words.other) v.version++;
      }
      if (p.held === v.version && !anew) continue;
      p.held = v.version;
      const { u32 } = v.words;
      const o = base + p.word;
      for (let k = 0; k < u32.length; k++) to.u32[o + k] = u32[k]!;
      other = true;
    }
    return other;
  }
}
