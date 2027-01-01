/**
 * The algebra a browser on Windows may not do.
 *
 * Chrome and Edge have Direct3D 12 compile every WebGPU shader by the letter (IEEE strictness, so that infinities and NaNs behave as written;
 * Dawn's default there and nowhere else: Vulkan's and Metal's drivers get no such order, and WebGL's shaders don't either). Then a * b + c stays a
 * product and a sum, x / 14 a division, x + 0 a sum, and what a matrix of ones and noughts does is worked out. Nobody can tell a visitor's browser
 * to be less strict, so what a compiler would do by itself is done here, on the text naga wrote, once a program.
 *
 * Cards lose different things by it: a GTX 1660 Ti takes half as long for `fma` as for a product and a sum, and turns divisions by a number round by
 * itself; a UHD 630 takes seven times as long for x / 14 as for times one over it, and fuses products and sums by itself. So:
 *
 *  - `a * b + c` in one (`fma`: Direct3D's `mad`), also where the product was put by under a name first; `mix`, which is such a sum;
 *  - over a number: times one over it; over anything else as well, one over it worked out first;
 *  - `smoothstep` between two numbers, which holds such a division;
 *  - a direction turned by a matrix of four rows: its fourth part is nought, three rows do;
 *  - what is added or multiplied by nought or one, a matrix that does nothing; numbers beside numbers.
 *
 * The answers are the same to the last digit or two. Sums that lead straight to a whole number (which tile of a pattern this is) are done as they were, to
 * the last bit: 3 / 3 has to be 1 there and no hair less. Pixels only: two programs' corners have to come out on the very same spot (depth drawn first,
 * then asked for the same). Only naga's own way of writing is read: every sum in brackets of its own, one statement a line, every variable read
 * under a name of its own. A line that can't be read stays as it is; so does a sum of things whose kind isn't known.
 *
 * Import-free on purpose (runs in a worker and in Node, as glsl.ts).
 */
type Num = { k: 'n'; v: number; s: string };
type Call = { k: 'c'; f: string; a: Expr[] };
type Pair = { k: 'b'; o: string; l: Expr; r: Expr };
type Expr = Num | Call | Pair | { k: 'i'; n: string } | { k: 'u'; o: string; e: Expr } | { k: 'm'; e: Expr; p: string } | { k: 'x'; e: Expr; i: Expr };

const TOKEN = /\s*(?:((?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?[fiuh]?)|([A-Za-z_]\w*)|(==|!=|<=|>=|&&|\|\||<<|>>|[-+*/%<>&|^!~()[\],.=]))/y;
const GENERIC = /^(?:vec[234]|mat[234]x[234]|array|bitcast|ptr|atomic)$/;

/** Reads one expression; throws at what it doesn't know. */
class Reader {
  private at = 0;
  /** Of the word in hand: 0 none left, 1 a number, 2 a name, 3 a sign. */
  private kind = 0;
  private text = '';
  private readonly s: string;
  /** The variables it saw a pointer to being handed on. */
  readonly handed: string[] = [];
  constructor(s: string) {
    this.s = s;
    this.next();
  }
  private next(): void {
    if (this.at >= this.s.length) {
      this.kind = 0;
      this.text = '';
      return;
    }
    TOKEN.lastIndex = this.at;
    const m = TOKEN.exec(this.s);
    if (!m) throw new Error(`not read: ${this.s.slice(this.at, this.at + 20)}`);
    this.at = TOKEN.lastIndex;
    this.kind = m[1] !== undefined ? 1 : m[2] !== undefined ? 2 : 3;
    this.text = m[1] ?? m[2] ?? m[3]!;
  }
  private is(sign: string): boolean {
    return this.kind === 3 && this.text === sign;
  }
  private take(sign: string): void {
    if (!this.is(sign)) throw new Error(`${sign} wanted, not ${this.text}`);
    this.next();
  }
  whole(): Expr {
    const e = this.expr();
    if (this.kind) throw new Error(`left over: ${this.text}`);
    return e;
  }
  private expr(): Expr {
    const l = this.unary();
    if (this.kind !== 3 || !/^(?:[-+*/%<>&|^]|[=!<>]=|&&|\|\||<<|>>)$/.test(this.text)) return l;
    const o = this.text;
    this.next();
    // (Always two in a pair of brackets, or in an `if`.)
    return { k: 'b', o, l, r: this.unary() };
  }
  private unary(): Expr {
    if (this.kind === 3 && /^[-!~&*]$/.test(this.text)) {
      const o = this.text;
      this.next();
      const e = this.unary();
      if (o === '&' && e.k === 'i') this.handed.push(e.n);
      return o === '-' && e.k === 'n' ? minus(e) : { k: 'u', o, e };
    }
    let e = this.primary();
    for (;;) {
      if (this.is('.')) {
        this.next();
        if (this.kind !== 2) throw new Error('a member wanted');
        e = { k: 'm', e, p: this.text };
        this.next();
      } else if (this.is('[')) {
        this.next();
        const i = this.expr();
        this.take(']');
        e = { k: 'x', e, i };
      } else return e;
    }
  }
  private primary(): Expr {
    const { kind, text } = this;
    if (kind === 1) {
      this.next();
      return { k: 'n', v: parseFloat(text), s: text };
    }
    if (this.is('(')) {
      this.next();
      const e = this.expr();
      this.take(')');
      return e;
    }
    if (kind !== 2) throw new Error(`what is ${text || 'the end'}`);
    let name = text;
    // `vec3<f32>`, `array<vec4<f32>, 4>`: up to its last bracket.
    if (GENERIC.test(name) && this.s[this.at] === '<') {
      let deep = 0;
      let to = this.at;
      do {
        if (this.s[to] === '<') deep++;
        else if (this.s[to] === '>') deep--;
        to++;
      } while (deep && to < this.s.length);
      name += this.s.slice(this.at, to);
      this.at = to;
    }
    this.next();
    if (!this.is('(')) return { k: 'i', n: name };
    this.next();
    const a: Expr[] = [];
    while (!this.is(')')) {
      a.push(this.expr());
      if (this.is(',')) this.next();
      else if (!this.is(')')) throw new Error(`, or ) wanted, not ${this.text}`);
    }
    this.next();
    return { k: 'c', f: name, a };
  }
}

const minus = (e: Num): Expr => ({ k: 'n', v: -e.v, s: e.s.startsWith('-') ? e.s.slice(1) : `-${e.s}` });

function write(e: Expr): string {
  switch (e.k) {
    case 'n':
      return e.s;
    case 'i':
      return e.n;
    case 'c':
      return `${e.f}(${e.a.map(write).join(', ')})`;
    case 'b':
      return `(${write(e.l)} ${e.o} ${write(e.r)})`;
    case 'u':
      return /^[*&]$/.test(e.o) && e.e.k === 'i' ? `(${e.o}${e.e.n})` : `${e.o}(${write(e.e)})`;
    case 'm':
      return `${(e.e.k === 'u' && e.e.o !== '*') || e.e.k === 'n' ? `(${write(e.e)})` : write(e.e)}.${e.p}`;
    case 'x':
      return `${e.e.k === 'u' && e.e.o !== '*' ? `(${write(e.e)})` : write(e.e)}[${write(e.i)}]`;
  }
}

const read = (s: string): Expr | null => {
  try {
    return brief(new Reader(s).whole());
  } catch {
    return null;
  }
};

const WRITTEN = new Map<number, Expr>();
/** A number as f32 has it, in as many digits as tell it from its neighbours. */
function number(x: number): Expr {
  const v = Math.fround(x);
  const had = WRITTEN.get(v);
  if (had && v) return had;
  let s = String(v);
  for (let d = 1; d < 10; d++) {
    const t = Number(v.toPrecision(d));
    if (Math.fround(t) === v) {
      s = String(t);
      break;
    }
  }
  const e: Expr = { k: 'n', v, s: `${s}f` };
  if (WRITTEN.size < 4096) WRITTEN.set(v, e);
  return e;
}

/** `vec3(0.5f)`, as naga makes three of one. */
const SPLAT = /^vec[234]$/;
/** The number an expression is, by itself or three times over (only of the kind sums are done with). */
function known(e: Expr | undefined): number | null {
  if (e?.k === 'n') return e.s.endsWith('f') ? e.v : null;
  return e?.k === 'c' && SPLAT.test(e.f) && e.a.length === 1 ? known(e.a[0]!) : null;
}
/** `vec3<f32>(0f, 0f, 0f)` as `vec3(0f)`. */
function brief(e: Expr): Expr {
  if (e.k !== 'c' || !/^vec[234]<f32>$/.test(e.f) || e.a.length !== Number(e.f[3])) return e;
  const [x, ...rest] = e.a.map(known);
  return x !== null && x !== undefined && rest.every((v) => v === x) ? { k: 'c', f: e.f.slice(0, 4), a: [e.a[0]!] } : e;
}
/** Another number in the shape of `like`. */
const shaped = (like: Expr, x: number): Expr => (like.k === 'c' ? { k: 'c', f: like.f, a: [shaped(like.a[0]!, x)] } : number(x));
/** Neither so large nor so small that f32 runs out of it. */
const fits = (x: number): boolean => Math.abs(x) < 1e30 && Math.abs(x) > 1e-30;
/** x over it is exact, however it is done. */
const halves = (x: number): boolean => Math.log2(Math.abs(x)) % 1 === 0;
const WORD = new DataView(new ArrayBuffer(4));
/** One over `x`, up by a last digit where x times it would fall short of 1: a step's end that is asked for (`>= 1.0`) is to be found there. */
function oneOver(x: number): number {
  const v = Math.fround(x);
  const per = Math.fround(1 / v);
  if (!fits(per) || Math.fround(v * per) >= 1) return per;
  WORD.setFloat32(0, per);
  WORD.setInt32(0, WORD.getInt32(0) + 1);
  return WORD.getFloat32(0);
}

/** `vec4<f32>(v.x, v.y, v.z, 0f)`: v; or null. */
function flat(e: Expr): Expr | null {
  if (e.k !== 'c' || e.f !== 'vec4<f32>' || e.a.length !== 4 || known(e.a[3]) !== 0) return null;
  let name = '';
  for (const [i, p] of ['x', 'y', 'z'].entries()) {
    const part = e.a[i]!;
    if (part.k !== 'm' || part.p !== p || part.e.k !== 'i' || (i && part.e.n !== name)) return null;
    name = part.e.n;
  }
  return { k: 'm', e: { k: 'i', n: name }, p: 'xyz' };
}
/** Three rows of a matrix of four, if it is one at hand. */
const threeRows = (m: Expr): Expr | null =>
  m.k !== 'i' ? null : { k: 'c', f: 'mat3x3<f32>', a: [0, 1, 2].map((i): Expr => ({ k: 'm', e: { k: 'x', e: m, i: { k: 'n', v: i, s: `${i}` } }, p: 'xyz' })) };
/** A matrix of three rows that leaves everything as it is. */
const idle = (e: Expr): boolean => e.k === 'c' && e.f === 'mat3x3<f32>' && e.a.length === 3 && e.a.every((row, i) => row.k === 'c' && row.a.length === 3 && row.a.every((v, j) => known(v) === (i === j ? 1 : 0)));

/** Sums that hand a hair's difference on. */
const HANDS_ON = new Set(['+', '-', '*', '/']);
/** What a function's name says of it. */
interface Said {
  /** Whole numbers are made of what it is given. */
  rounds: boolean;
  /** What comes out is some number or other, never meant to be a whole one: there a hair more or less puts a line between two stones a hair further on. */
  flows: boolean;
  /** It gives back the kind of thing it is given. */
  alike: boolean;
  /** It makes one number of what it is given. */
  one: boolean;
  /** It says how a thing changes from pixel to pixel: not to be asked again elsewhere. */
  slopes: boolean;
}
const SAID = new Map<string, Said>();
function said(f: string): Said {
  let s = SAID.get(f);
  if (!s) {
    s = {
      rounds: /^(?:floor|ceil|trunc|round|fract|i32|u32|vec[234]<[iu]32>|modf)$/.test(f),
      flows: /^(?:smoothstep|mix|normalize|length|distance|pow|exp2?|log2?|sqrt|inverseSqrt|texture\w+|dpd[xy]\w*|fwidth\w*)$/.test(f),
      alike: /^(?:abs|acos|asin|atan2?|ceil|clamp|cosh?|degrees|exp2?|floor|fma|fract|inverseSqrt|log2?|max|min|mix|normalize|pow|radians|reflect|refract|round|saturate|select|sign|sinh?|smoothstep|sqrt|step|tanh?|transpose|trunc)$/.test(f),
      one: /^(?:dot|length|distance|determinant)$/.test(f),
      slopes: /^(?:dpd[xy]|fwidth)(?:Coarse|Fine)?$/.test(f),
    };
    if (SAID.size < 4096) SAID.set(f, s);
  }
  return s;
}
/** The kinds sums are done with. */
const FLOATS = /^(?:f32|vec[234]<f32>)$/;

/** A line of a function's. */
interface Step {
  at: number;
  /** A block ends on it; one begins: that is always gone into, over and over, or only some way. */
  ends: boolean;
  begins: '' | 'always' | 'loop' | 'some';
  /** Where its answer goes: under a name of its own (`let`), into a new variable, a whole one, a part of one (or what a pointer is to), or nowhere (`if`, a call by itself); `return`. */
  how: 'let' | 'var' | 'whole' | 'part' | 'return' | '';
  into: string;
  /** Of a new variable; `given`: it doesn't begin as nought. */
  type: string;
  given: boolean;
  /** The line before what is worked out, that, and what comes after. */
  before: string;
  e: Expr | null;
  after: string;
  /** Variables somebody is handed a pointer to. */
  handed: readonly string[];
}
/** A function of the shader's: where it stands, what it is given and of what kind, how its own names are known among all, and its lines. */
interface Fn {
  name: string;
  from: number;
  to: number;
  takes: [name: string, type: string][];
  own: Map<string, string>;
  steps: Step[];
}
interface Shader {
  lines: string[];
  fns: Map<string, Fn>;
  /** The kinds: a struct's parts, everybody's names, what a function hands back. */
  structs: Map<string, Map<string, string>>;
  types: Map<string, string>;
  returns: Map<string, string>;
  /** Constants that are a number. */
  numbers: Map<string, Expr>;
}

const NAME = /^[A-Za-z_]\w*$/;
/** `x`, `x.y`, `x[2i].y`; `(*p)`, `(*p).y`. */
const PLACE = /^(?:([A-Za-z_]\w*)([\w.]*(?:\[[^\]]*\])?(?:\.\w+)*)|\(\*(\w+)\)(?:\.\w+|\[[^\]]*\])*)$/;
const CALL = /^\w+\(.*\)$/;
const NOBODY: readonly string[] = [];

/** `let _e12 = …;`, `x = …;`, `x.y = …;`, `var x: f32 = …;`, `return …;`, `if … {`, `f(…);`: what it does; null: nothing that matters here. */
function stepOf(line: string, at: number): Step | null {
  let i = 0;
  while (line.charCodeAt(i) === 32) i++;
  if (i === line.length) return null;
  const ends = line[i] === '}';
  const opens = line.endsWith('{');
  const step: Step = { at, ends, begins: '', how: '', into: '', type: '', given: false, before: '', e: null, after: '', handed: NOBODY };
  let from = -1;
  if (opens) {
    const rest = line.slice(i);
    step.begins = rest === '{' ? 'always' : rest === 'loop {' ? 'loop' : 'some';
    if (!rest.startsWith('if ')) return step;
    from = i + 3;
    step.after = ' {';
  } else if (line.endsWith(';')) {
    step.after = ';';
    const made = line.startsWith('let ', i) ? 'let' : line.startsWith('var ', i) ? 'var' : '';
    if (line.startsWith('return ', i)) {
      step.how = step.into = 'return';
      from = i + 7;
    } else {
      const eq = line.indexOf(' = ', i);
      if (made === 'var') {
        const colon = line.indexOf(': ', i);
        if (colon < 0) return null;
        step.how = 'var';
        step.into = line.slice(i + 4, colon);
        step.type = line.slice(colon + 2, eq < 0 ? line.length - 1 : eq);
        step.given = eq >= 0;
        if (eq < 0) return step;
      } else if (eq < 0) {
        // (A call by itself; or `discard`, `break`.)
        if (!CALL.test(line.slice(i, -1))) return ends ? step : null;
        from = i;
      } else if (made) {
        step.how = 'let';
        step.into = line.slice(i + 4, eq);
      } else {
        const place = PLACE.exec(line.slice(i, eq));
        // (Written to in a way that isn't known: whatever it is, it isn't what it was.)
        if (!place) return { ...step, how: 'part', into: /\w+/.exec(line.slice(i))![0] };
        step.how = place[1] && !place[2] ? 'whole' : 'part';
        step.into = place[1] ?? place[3]!;
      }
      if (from < 0) from = eq + 3;
    }
  } else return ends ? step : null;
  const text = line.slice(from, line.length - step.after.length);
  step.before = line.slice(0, from);
  if (NAME.test(text)) step.e = { k: 'i', n: text };
  else {
    try {
      const reader = new Reader(text);
      step.e = reader.whole();
      if (reader.handed.length) step.handed = reader.handed;
    } catch {
      step.handed = Array.from(text.matchAll(/&(\w+)/g), (m) => m[1]!);
    }
  }
  return step;
}

/** `a: vec3<f32>, b: ptr<function, f32>` in its parts. */
function apart(s: string): string[] {
  const out: string[] = [];
  let deep = 0;
  let from = 0;
  for (let i = 0; i <= s.length; i++) {
    const c = s[i];
    if (c === '<' || c === '(') deep++;
    else if (c === '>' || c === ')') deep--;
    else if (i === s.length || (c === ',' && !deep)) {
      if (i > from) out.push(s.slice(from, i));
      from = i + 1;
    }
  }
  return out;
}

/** The shader read. (As naga writes them: a function's own closing brace is the first at the start of a line.) */
function shaderOf(wgsl: string): Shader {
  const lines = wgsl.split('\n');
  const out: Shader = { lines, fns: new Map(), structs: new Map(), types: new Map(), returns: new Map(), numbers: new Map() };
  for (let from = 0; from < lines.length; from++) {
    const line = lines[from]!;
    const struct = /^struct (\w+) \{$/.exec(line);
    if (struct) {
      const parts = new Map<string, string>();
      for (; lines[++from] !== '}' && from < lines.length; ) {
        const m = /^\s+(?:@.*\) )?(\w+): (.*?),?$/.exec(lines[from]!);
        if (m) parts.set(m[1]!, m[2]!);
      }
      out.structs.set(struct[1]!, parts);
      continue;
    }
    const one = /^(?:var<[\w, ]+> |var |const )(\w+): ([^=;]+?)(?: = (.*))?;$/.exec(line);
    if (one) {
      out.types.set(one[1]!, one[2]!);
      const is = line.startsWith('const') ? read(one[3]!) : null;
      if (is && known(is) !== null) out.numbers.set(one[1]!, is);
      continue;
    }
    const head = /^fn (\w+)\((.*)\)(?: -> (.*))? \{$/.exec(line);
    if (!head) continue;
    const to = lines.indexOf('}', from);
    const takes = apart(head[2]!).map((p): [string, string] => [/(\w+): /.exec(p)![1]!, p.slice(p.indexOf(': ') + 2)]);
    if (head[3]) out.returns.set(head[1]!, head[3]);
    const name = head[1]!;
    const fn: Fn = { name, from, to, takes, own: new Map([['return', `${name}()`], ...takes.map(([n]): [string, string] => [n, `${name}/${n}`])]), steps: [] };
    for (let at = from + 1; at < to; at++) {
      const step = stepOf(lines[at]!, at);
      if (!step) continue;
      if (step.how === 'let' || step.how === 'var') fn.own.set(step.into, `${name}/${step.into}`);
      fn.steps.push(step);
    }
    out.fns.set(name, fn);
    from = to;
  }
  return out;
}

/** A name among all: a function's own under the function's, what it hands back as `<function>()`. */
const placed = (fn: Fn, n: string): string => fn.own.get(n) ?? n;

/** The names (`placed`) whole numbers are made of (`floor(_e7)`), and what those were made of, through every function. Rather one too many. */
function wholesOf({ fns }: Shader): Set<string> {
  const from = new Map<string, string[]>();
  const wanted: string[] = [];
  for (const fn of fns.values()) {
    const feeds = (what: string, by: string): void => {
      const all = from.get(what);
      if (all) all.push(by);
      else from.set(what, [by]);
    };
    /** Everything in `e` has a part in `into` (null: in a whole number; '': in nothing). */
    const walk = (e: Expr, into: string | null): void => {
      const put = (n: string): void => void (into === null ? wanted.push(n) : into && feeds(into, n));
      switch (e.k) {
        case 'n':
          return;
        case 'i':
          return put(placed(fn, e.n));
        case 'm':
        case 'u':
          return walk(e.e, into);
        case 'x':
          walk(e.e, into);
          return walk(e.i, null);
        case 'b':
          walk(e.l, e.o === '%' ? null : into);
          return walk(e.r, e.o === '%' ? null : into);
        case 'c': {
          const f = fns.get(e.f);
          if (f) put(`${e.f}()`);
          const { rounds, flows } = said(e.f);
          e.a.forEach((a, i) => {
            walk(a, rounds ? null : flows ? '' : into);
            const given = f?.takes[i] && placed(f, f.takes[i][0]);
            if (!given) return;
            walk(a, given);
            // (What it writes there.)
            if (a.k === 'u' && a.o === '&' && a.e.k === 'i') feeds(placed(fn, a.e.n), given);
          });
        }
      }
    };
    for (const { into, e } of fn.steps) if (e) walk(e, into && placed(fn, into));
  }
  const out = new Set<string>();
  while (wanted.length) {
    const n = wanted.pop()!;
    if (out.has(n)) continue;
    out.add(n);
    wanted.push(...(from.get(n) ?? []));
  }
  return out;
}

const HELP = 'loose_';
/** Functions of its own, for what is asked for twice in them: `n` '' or '2', '3', '4', how many numbers at once. */
const HELPERS: Record<string, (type: string, all: (x: string) => string) => string> = {
  // (Three over what lies between nought and one, as `smoothstep` ends.)
  ramp: (type, all) => `(x: ${type}) -> ${type} {\n    let t = saturate(x);\n    return ((t * t) * fma(t, ${all('-2f')}, ${all('3f')}));\n}\n`,
  step: (type, all) => `(a: ${type}, b: ${type}, x: ${type}) -> ${type} {\n    let t = saturate(((x - a) * (${all('1f')} / (b - a))));\n    return ((t * t) * fma(t, ${all('-2f')}, ${all('3f')}));\n}\n`,
  fall: (type, all) => `(a: ${type}, b: ${type}, x: ${type}) -> ${type} {\n    let t = saturate(((x - a) * (${all('1f')} / (b - a))));\n    return fma(-((t * t)), fma(t, ${all('-2f')}, ${all('3f')}), ${all('1f')});\n}\n`,
  mix: (type) => `(a: ${type}, b: ${type}, t: ${type}) -> ${type} {\n    return fma((b - a), t, a);\n}\n`,
};

class Loosener {
  /** Of `HELPERS` the ones asked for. */
  private readonly helpers = new Set<string>();
  private readonly shader: Shader;
  private readonly wholes: Set<string>;
  /** Of the function in hand: the kinds of its names, those that stand for a number, those that stand for a product. */
  private types = new Map<string, string>();
  private names = new Map<string, Expr>();
  private products = new Map<string, Pair>();
  /** Its names that stay what they are (`let`, what it is given). */
  private settled = new Set<string>();

  constructor(shader: Shader) {
    this.shader = shader;
    this.wholes = wholesOf(shader);
    for (const fn of shader.fns.values()) this.run(fn);
  }

  /** Before naga's first function: `reachedOnly` (glsl.ts) knows one by its `fn` at the start of a line, and its end by the first bracket there. */
  text(): string {
    const text = this.shader.lines.join('\n');
    if (!this.helpers.size) return text;
    const help = [...this.helpers].sort().map((name) => {
      const [, f, n] = /_([a-z]+)(\d?)$/.exec(name)!;
      return `fn ${name}${HELPERS[f!]!(n ? `vec${n}<f32>` : 'f32', (x) => (n ? `vec${n}(${x})` : x))}\n`;
    });
    const at = text.startsWith('fn ') ? 0 : text.indexOf('\nfn ') + 1;
    return text.slice(0, at) + help.join('') + text.slice(at);
  }

  private helper(name: string, type: string, a: Expr[]): Expr {
    const f = HELP + name + (type === 'f32' ? '' : type[3]!);
    this.helpers.add(f);
    return { k: 'c', f, a };
  }

  /** A function's lines, one after the other: what its variables hold by then is known where it is a number or a product. */
  private run(fn: Fn): void {
    this.types = new Map(fn.takes);
    this.names = new Map();
    this.products = new Map();
    this.settled = new Set(fn.takes.map(([n]) => n));
    const held = new Map<string, Expr>();
    const blocks: { always: boolean; wrote: Set<string> }[] = [{ always: true, wrote: new Set() }];
    const put = (n: string, is: Expr | null): void => {
      blocks.at(-1)!.wrote.add(n);
      if (is) held.set(n, is);
      else held.delete(n);
    };
    for (const step of fn.steps) {
      if (step.ends) {
        // (After a way that may not have been taken nothing is sure; and a name given in there is not known out here.)
        const { always, wrote } = blocks.pop()!;
        for (const n of wrote) put(n, always && known(held.get(n)) !== null ? held.get(n)! : null);
      }
      if (step.begins) {
        blocks.push({ always: step.begins === 'always', wrote: new Set() });
        // In a loop what is written below may have been written before.
        if (step.begins === 'loop') for (const n of this.writtenIn(step.at)) held.delete(n);
      }
      const { how, into, type } = step;
      if (how === 'var') this.types.set(into, type);
      if (step.e) this.line(fn, step, step.e, held, put);
      // (Nought, until somebody writes it.)
      else if (how === 'var') put(into, step.given ? null : type === 'f32' ? number(0) : FLOATS.test(type) ? { k: 'c', f: type.slice(0, 4), a: [number(0)] } : null);
      else if (how === 'whole' || how === 'part') put(into, null);
      // Whoever is handed a pointer to it may write it.
      for (const n of step.handed) put(n, null);
    }
  }

  private line(fn: Fn, { at, how, into, before, after }: Step, e: Expr, held: Map<string, Expr>, put: (n: string, is: Expr | null) => void): void {
    const isLet = how === 'let';
    if (isLet) {
      const type = this.typeOf(e);
      if (type) this.types.set(into, type);
      this.settled.add(into);
      // `let _e5 = x;`: read as it is, and known by what it holds.
      const is = e.k === 'i' ? held.get(e.n) : undefined;
      if (is) {
        if (is.k === 'b') this.products.set(into, is);
        else this.names.set(into, is);
        return;
      }
    }
    const rounded = !!into && this.wholes.has(placed(fn, into));
    const now = this.fused(this.simpler(e, rounded), rounded);
    if (now !== e) this.shader.lines[at] = before + write(now) + after;
    if (!into || !fn.own.has(into) || how === 'return') return;
    const is = known(now) !== null || (now.k === 'b' && now.o === '*' && FLOATS.test(this.typeOf(now) ?? '') && this.again(now) && write(now).length < 160) ? now : null;
    if (isLet) {
      if (is?.k === 'b') this.products.set(into, is);
      else if (is) this.names.set(into, is);
      // (The whole of it, not `x.y = …`.)
    } else put(into, how === 'part' ? null : is);
  }

  /** What is written between a line that opens a bracket and the one that closes it. */
  private *writtenIn(from: number): Iterable<string> {
    const { lines } = this.shader;
    const end = `${/^\s*/.exec(lines[from]!)![0]}}`;
    for (let at = from + 1; at < lines.length && lines[at] !== end; at++) {
      const m = /^\s*(\w+)(?:\.\w+|\[[^\]]*\])* = /.exec(lines[at]!);
      if (m) yield m[1]!;
      for (const p of lines[at]!.matchAll(/&(\w+)/g)) yield p[1]!;
    }
  }

  /** It comes out the same wherever its names are known, and for a few sums. */
  private again(e: Expr): boolean {
    switch (e.k) {
      case 'n':
        return true;
      case 'i':
        return this.settled.has(e.n) || this.shader.numbers.has(e.n);
      case 'm':
        return this.again(e.e);
      case 'u':
        return e.o === '-' && this.again(e.e);
      case 'x':
        return this.again(e.e) && this.again(e.i);
      case 'b':
        return this.again(e.l) && this.again(e.r);
      case 'c':
        return (/^(?:vec|mat|f32$|cross$|loose_)/.test(e.f) || said(e.f).alike || said(e.f).one) && e.a.every((a) => this.again(a));
    }
  }

  /** What kind of thing comes of it, as WGSL says it; or nothing, where that isn't sure. */
  private typeOf(e: Expr): string | undefined {
    switch (e.k) {
      case 'n':
        return ({ f: 'f32', i: 'i32', u: 'u32' } as Record<string, string>)[e.s.at(-1)!];
      case 'i':
        return this.types.get(e.n) ?? this.shader.types.get(e.n);
      case 'u': {
        const t = e.o === '&' ? undefined : this.typeOf(e.e);
        return e.o === '*' ? /^ptr<\w+, (.*)>$/.exec(t ?? '')?.[1] : t;
      }
      case 'm': {
        const t = this.typeOf(e.e) ?? '';
        const part = this.shader.structs.get(t)?.get(e.p);
        if (part) return part;
        const of = /^vec[234]<(\w+)>$/.exec(t)?.[1];
        return of && /^[xyzw]{1,4}$/.test(e.p) ? (e.p.length === 1 ? of : `vec${e.p.length}<${of}>`) : undefined;
      }
      case 'x': {
        const t = this.typeOf(e.e) ?? '';
        const rows = /^mat\dx(\d)<f32>$/.exec(t)?.[1];
        return rows ? `vec${rows}<f32>` : (/^vec[234]<(\w+)>$/.exec(t)?.[1] ?? /^array<(.*?)(?:, \w+)?>$/.exec(t)?.[1]);
      }
      case 'b': {
        if (!/^[-+*/]$/.test(e.o)) return undefined;
        const [l, r] = [this.typeOf(e.l), this.typeOf(e.r)];
        if (!l || !r || l === r) return l && r;
        if (l === 'f32') return r;
        if (r === 'f32') return l;
        // (Columns by rows: a matrix times a vector has as many parts as rows, a vector times a matrix as columns.)
        if (e.o === '*' && r.startsWith('vec')) return /^mat\dx\d<f32>$/.test(l) ? `vec${l[5]!}<f32>` : undefined;
        return e.o === '*' && l.startsWith('vec') && /^mat\dx\d<f32>$/.test(r) ? `vec${r[3]!}<f32>` : undefined;
      }
      case 'c': {
        const { f, a } = e;
        if (/^(?:vec|mat|array)\w*</.test(f) || /^(?:f32|i32|u32|bool)$/.test(f)) return f;
        const t = a[0] && this.typeOf(a[0]);
        if (SPLAT.test(f)) return a.length === 1 && t ? `${f}<${t}>` : undefined;
        const { alike, slopes, one } = said(f);
        if (alike || slopes) return t;
        if (one) return t?.includes('f32') ? 'f32' : undefined;
        if (f === 'cross') return 'vec3<f32>';
        if (f.startsWith(HELP)) return t;
        if (f.startsWith('textureSampleCompare')) return 'f32';
        if (/^texture(?:Sample|Load)/.test(f)) return t?.startsWith('texture_depth') ? 'f32' : t?.endsWith('<f32>') ? 'vec4<f32>' : undefined;
        return this.shader.returns.get(f);
      }
    }
  }

  /** `e` with `f` done to its parts, told of each whether whole numbers are made of it; `e` itself where that changes nothing. */
  private inside(e: Expr, rounded: boolean, f: (e: Expr, rounded: boolean) => Expr): Expr {
    switch (e.k) {
      case 'n':
      case 'i':
        return e;
      case 'm': {
        const x = f(e.e, rounded);
        return x === e.e ? e : { ...e, e: x };
      }
      case 'x': {
        const [x, i] = [f(e.e, rounded), f(e.i, true)];
        return x === e.e && i === e.i ? e : { ...e, e: x, i };
      }
      case 'u': {
        // (What a pointer is to is no number, whatever it holds.)
        if (e.o === '&' || e.o === '*') return e;
        const x = f(e.e, rounded);
        return x === e.e ? e : { ...e, e: x };
      }
      case 'b': {
        const on = e.o === '%' || (rounded && HANDS_ON.has(e.o));
        const [l, r] = [f(e.l, on), f(e.r, on)];
        return l === e.l && r === e.r ? e : { ...e, l, r };
      }
      case 'c': {
        const g = this.shader.fns.get(e.f);
        const { rounds, flows } = said(e.f);
        const on = rounds || (rounded && !flows);
        let a: Expr[] | null = null;
        for (let i = 0; i < e.a.length; i++) {
          const given = g?.takes[i];
          const x = f(e.a[i]!, on || (!!given && this.wholes.has(placed(g!, given[0]))));
          if (x !== e.a[i]) (a ??= [...e.a])[i] = x;
        }
        return a ? { ...e, a } : e;
      }
    }
  }

  /** Fewer sums for the same. `rounded`: whole numbers are made of what comes out. Only what is exact is done there. */
  private simpler(e: Expr, rounded: boolean): Expr {
    if (e.k === 'i') return this.names.get(e.n) ?? this.shader.numbers.get(e.n) ?? e;
    if (e.k === 'm' && e.p === 'xyz' && !rounded) {
      const turned = this.turned(e.e);
      if (turned) return turned;
    }
    const s = this.inside(e, rounded, (x, r) => this.simpler(x, r));
    if (s.k === 'u' && s.o === '-') return s.e.k === 'u' && s.e.o === '-' ? s.e.e : s.e.k === 'n' ? minus(s.e) : s;
    return s.k === 'c' ? this.call(s) : s.k === 'b' ? this.sum(s, rounded) : s;
  }

  /** A direction times a matrix of four rows, or that times it, of which three numbers are taken. */
  private turned(e: Expr): Expr | null {
    if (e.k !== 'b' || e.o !== '*') return null;
    const [l, r] = [flat(e.l), flat(e.r)];
    const m = l ? threeRows(e.r) : r ? threeRows(e.l) : null;
    return m && { k: 'b', o: '*', l: l ?? m, r: l ? m : r! };
  }

  private call(e: Call): Expr {
    const [a, b, c] = e.a as [Expr, Expr, Expr];
    if (e.f === 'smoothstep') {
      const [from, to] = [known(a), known(b)];
      const steep = from === null || to === null || from === to ? 0 : oneOver(Math.fround(to) - Math.fround(from));
      if (from !== null && fits(steep)) {
        const by = number(steep);
        // (A step far off starts where it did to the last digit: the difference first.)
        const near = Math.abs(from * steep) <= 64;
        const x: Expr = steep === 1 || near ? c : this.sum({ k: 'b', o: '-', l: c, r: a }, false);
        const slope: Expr = steep === 1 ? x : { k: 'b', o: '*', l: x, r: by };
        const up: Expr = near && from !== 0 ? this.sum({ k: 'b', o: '-', l: slope, r: shaped(a, from * steep) }, false) : slope;
        return this.helper('ramp', a.k === 'c' ? `${a.f}<f32>` : 'f32', [up]);
      }
      const type = this.typeOf(c);
      if (type && FLOATS.test(type) && this.typeOf(a) === type && this.typeOf(b) === type) return this.helper('step', type, e.a);
    }
    if (e.f === 'clamp' && known(b) === 0 && known(c) === 1) return { k: 'c', f: 'saturate', a: [a] };
    if (e.f === 'mix' && known(c) === 0) return a;
    return brief(e);
  }

  private sum(e: Pair, rounded: boolean): Expr {
    const [l, r] = [known(e.l), known(e.r)];
    if (l !== null && r !== null && e.l.k === e.r.k) {
      const x = e.o === '+' ? l + r : e.o === '-' ? l - r : e.o === '*' ? l * r : e.o === '/' ? l / r : NaN;
      if (x === 0 || fits(x)) return shaped(e.l, x);
    }
    switch (e.o) {
      case '+':
        // (`known` and three wide: what stands beside it has that shape already. A lone number takes the other's.)
        if (r === 0) return e.l;
        if (l === 0) return e.r;
        return rounded ? e : this.gathered(e);
      case '-':
        if (r === 0) return e.l;
        if (rounded) return e;
        // 1 - smoothstep( a, b, x ): the same one downhill.
        if (l === 1 && e.r.k === 'c' && e.r.f === `${HELP}ramp`) return { ...e.r, a: [this.sum({ ...e, r: e.r.a[0]! }, false)] };
        // (Between two that aren't known it can't be turned round: where they are one and the same it is a sharp step this way, not that.)
        if (l === 1 && e.r.k === 'c' && e.r.f === `${HELP}step`) return this.helper('fall', 'f32', e.r.a);
        return this.gathered(e);
      case '*': {
        // (Lone ones: beside three of one may stand a lone number, or a matrix.)
        if (r === 1 && e.r.k === 'n') return e.l;
        if (l === 1 && e.l.k === 'n') return e.r;
        // (And a nought of the vector's own shape; a lone one says nothing of what comes out.)
        if (r === 0 && e.r.k === 'c') return e.r;
        if (l === 0 && e.l.k === 'c') return e.l;
        if (idle(e.r)) return e.l;
        if (idle(e.l)) return e.r;
        // ( x * 2 ) * 3
        const inner = r !== null && !rounded && e.l.k === 'b' && e.l.o === '*' && e.l.r.k === e.r.k ? known(e.l.r) : null;
        if (inner !== null && fits(inner * r!)) return this.sum({ ...e, l: (e.l as Pair).l, r: shaped(e.r, inner * r!) }, false);
        return rounded ? e : this.gathered(e);
      }
      case '/': {
        // Over a number: times one over it.
        if (r !== null) {
          const per = oneOver(r);
          return fits(per) && (!rounded || halves(r)) ? this.sum({ k: 'b', o: '*', l: e.l, r: shaped(e.r, per) }, rounded) : e;
        }
        // Over anything else: times one over it, which is half a division on Intel's; of a vector over one number that is worked out once, not three times.
        const [type, under] = [this.typeOf(e), this.typeOf(e.r)];
        if (rounded || l === 1 || l === 0 || !type || !FLOATS.test(type) || !under) return e;
        const splat = e.r.k === 'c' && SPLAT.test(e.r.f) && e.r.a.length === 1 ? e.r : null;
        const over = (x: Expr, one: Expr): Expr => ({ k: 'b', o: '/', l: one, r: x });
        const per: Expr = splat ? { ...splat, a: [over(splat.a[0]!, number(1))] } : over(e.r, under === 'f32' ? number(1) : { k: 'c', f: under.slice(0, 4), a: [number(1)] });
        return { k: 'b', o: '*', l: e.l, r: per };
      }
    }
    return e;
  }

  /**
   * ( x + 2 ) - 3, 1 - ( 0.5 - x ), ( ( x - 0.5 ) * 0.65 ) + 1, ( x * 0.55 + y * 0.45 ) * 3.6: the numbers put together where that saves a sum or a
   * product. Lone numbers only.
   */
  private gathered(e: Pair): Expr {
    if (this.numbered(e) < 2) return e;
    const parts: { e: Expr; by: number; less: boolean }[] = [];
    let total = 0;
    let most = 0;
    /** What a product with a number is made of. */
    const scaled = (x: Expr): [Expr, number] | null => {
      if (x.k !== 'b' || x.o !== '*') return null;
      const [l, r] = [x.l.k === 'n' ? known(x.l) : null, x.r.k === 'n' ? known(x.r) : null];
      return r !== null ? [x.l, r] : l !== null ? [x.r, l] : null;
    };
    const isSum = (x: Expr): x is Pair => x.k === 'b' && (x.o === '+' || x.o === '-');
    const walk = (x: Expr, less: boolean, by: number): void => {
      if (x.k === 'n' && known(x) !== null) {
        most = Math.max(most, Math.abs(x.v * by));
        total += (less ? -x.v : x.v) * by;
      } else if (isSum(x)) {
        walk(x.l, less, by);
        walk(x.r, x.o === '-' ? !less : less, by);
      } else {
        const s = scaled(x);
        if (s && isSum(s[0])) walk(s[0], less, by * s[1]);
        else parts.push(s ? { e: s[0], by: by * s[1], less } : { e: x, by, less });
      }
    };
    walk(e, false, 1);
    // (Not among large ones, places on a map: what is taken from them first is not to be lost.)
    if (!parts.length || most > 16 || parts.some((p) => !fits(p.by))) return e;
    const rest = Math.abs(Math.fround(total)) < 1e-9 ? 0 : Math.fround(total);
    const term = (p: { e: Expr; by: number }): Expr => (p.by === 1 ? p.e : { k: 'b', o: '*', l: p.e, r: number(p.by) });
    // (In the order they came: only the first two change places, if that one is taken away and this one isn't.)
    if (parts[0]!.less && parts[1]?.less === false) parts.unshift(parts.splice(1, 1)[0]!);
    const first = parts[0]!.less;
    let out: Expr | null = first ? number(rest) : null;
    for (const p of parts) out = out ? { k: 'b', o: p.less ? '-' : '+', l: out, r: term(p) } : term(p);
    if (!first && rest) out = { k: 'b', o: rest < 0 ? '-' : '+', l: out!, r: number(Math.abs(rest)) };
    return this.sums(out!) < this.sums(e) ? out! : e;
  }

  /** How many lone numbers a chain of sums and products has at hand. */
  private numbered(e: Expr): number {
    return e.k === 'n' ? 1 : e.k === 'b' && HANDS_ON.has(e.o) ? this.numbered(e.l) + this.numbered(e.r) : 0;
  }

  /** How many sums and products stand in it. */
  private sums(e: Expr): number {
    switch (e.k) {
      case 'n':
      case 'i':
        return 0;
      case 'b':
        return 1 + this.sums(e.l) + this.sums(e.r);
      case 'c':
        return e.a.reduce((n, a) => n + this.sums(a), 0);
      case 'x':
        return this.sums(e.e) + this.sums(e.i);
      default:
        return this.sums(e.e);
    }
  }

  /** Products and sums in one, where nothing whole is made of them. */
  private fused(e: Expr, rounded: boolean): Expr {
    const chain = !rounded && this.chained(e);
    if (chain) return chain;
    const s = this.inside(e, rounded, (x, r) => this.fused(x, r));
    if (s.k === 'c' && s.f === 'mix') {
      const [a, b, t] = s.a as [Expr, Expr, Expr];
      const type = this.typeOf(a);
      const by = type && FLOATS.test(type) && this.typeOf(b) === type ? this.widened(t, type) : null;
      return by ? this.helper('mix', type!, [a, b, by]) : s;
    }
    if (rounded || s.k !== 'b' || (s.o !== '+' && s.o !== '-')) return s;
    const type = this.typeOf(s);
    if (!type || !FLOATS.test(type)) return s;
    const less = s.o === '-';
    // (Of two products rather one that stands here than one under a name: that may be wanted by others too.)
    const [l, r] = [this.product(s.l, type), this.product(s.r, type)];
    const takeLeft = l && (!r || (s.l.k !== 'i' && s.r.k === 'i'));
    const p = takeLeft ? l : r;
    const rest = this.widened(takeLeft ? s.r : s.l, type);
    if (!p || !rest) return s;
    const a = p.less !== (less && !takeLeft) ? this.negative(p.a) : p.a;
    return { k: 'c', f: 'fma', a: [a, p.b, takeLeft && less ? this.negative(rest) : rest] };
  }

  /**
   * x + a * b - c * d …, of which one at most is no product, begun with that one: then every product is fused with what there is by then. (With two that
   * are none the order stays: places far off are taken from each other before anything small is added.) A product under a name begins, if none is without.
   */
  private chained(e: Expr): Expr | null {
    if (e.k !== 'b' || (e.o !== '+' && e.o !== '-')) return null;
    const type = this.typeOf(e);
    if (!type || !FLOATS.test(type)) return null;
    const terms: { e: Expr; less: boolean }[] = [];
    const walk = (x: Expr, less: boolean): void => {
      if (x.k !== 'b' || (x.o !== '+' && x.o !== '-')) return void terms.push({ e: x, less });
      walk(x.l, less);
      walk(x.r, x.o === '-' ? !less : less);
    };
    walk(e, false);
    const products = terms.map((x) => this.product(x.e, type));
    if (terms.length < 3 || products.filter((p) => !p).length > 1) return null;
    let first = products.indexOf(null);
    if (first < 0) first = terms.findIndex((x) => x.e.k === 'i' && !x.less);
    if (first < 0) first = Math.max(0, terms.findIndex((x) => !x.less));
    const one = (x: Expr): Expr => this.fused(x, false);
    const start = this.widened(one(terms[first]!.e), type);
    if (!start) return null;
    let out = terms[first]!.less ? this.negative(start) : start;
    products.forEach((p, i) => {
      if (i === first || !p) return;
      const a = one(p.a);
      out = { k: 'c', f: 'fma', a: [p.less !== terms[i]!.less ? this.negative(a) : a, one(p.b), out] };
    });
    return out;
  }

  /** The two factors of a product of that kind of thing, whether it stands here or under a name; `less`: it is taken away. */
  private product(e: Expr, type: string): { a: Expr; b: Expr; less: boolean } | null {
    if (e.k === 'u' && e.o === '-') {
      const p = this.product(e.e, type);
      return p && { ...p, less: !p.less };
    }
    const m = e.k === 'i' ? this.products.get(e.n) : e;
    if (m?.k !== 'b' || m.o !== '*') return null;
    const [a, b] = [this.widened(m.l, type), this.widened(m.r, type)];
    return a && b && { a, b, less: false };
  }

  /** `e` as `type`: itself, or one number as many times as that has; null if it is something else. */
  private widened(e: Expr, type: string): Expr | null {
    const own = this.typeOf(e);
    return own === type ? e : own === 'f32' ? { k: 'c', f: type.slice(0, 4), a: [e] } : null;
  }

  private negative(e: Expr): Expr {
    const n = known(e);
    return n !== null ? shaped(e, -n) : e.k === 'u' && e.o === '-' ? e.e : { k: 'u', o: '-', e };
  }
}

/** The same pixel's shader with those sums done; one that says how deep it lies by itself stays as it is. */
export function loosen(wgsl: string): string {
  return wgsl.includes('@builtin(frag_depth)') ? wgsl : new Loosener(shaderOf(wgsl)).text();
}
