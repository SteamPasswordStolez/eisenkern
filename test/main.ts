/**
 * Draws every scene of scenes.ts with both renderers and compares the pictures, frame by frame. What differs is shown, and
 * summed up in a line for an issue. `?only=line,frozen` draws those whose name has one of the words in it.
 */
import * as THREE from 'three';
import { Eisenkern, VERSION } from 'eisenkern';
import { repository } from '../package.json';
import { SCENES, type Comparison } from './scenes';

/** Pixels a side. */
const SIZE = 256;
/** A pixel counts as another one from this on, in any of its colours (0 to 255). */
const APART = 8;
/** As many pixels may be others (%): what rounding does to edges. */
const MAY_DIFFER = 0.25;
/** The same for thin things, which are compared by what lies beside a pixel as well: a side of a square missing is a third of this again. */
const THIN_MAY_DIFFER = 0.06;

interface Result {
  name: string;
  verdict: 'same' | 'gap' | 'differs';
  /** Of the worst frame: how many pixels are others (%), how far the pictures are apart (mean of 255), and which frame that was. */
  pixels: number;
  mean: number;
  frame: number;
  /** What else was wrong. */
  notes: string[];
}

const at = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const pause = (): Promise<void> => new Promise((ok) => setTimeout(ok));
const sheet = (): CanvasRenderingContext2D => Object.assign(document.createElement('canvas'), { width: SIZE, height: SIZE }).getContext('2d', { willReadFrequently: true })!;

function read(from: HTMLCanvasElement, into: CanvasRenderingContext2D): ImageData {
  into.fillRect(0, 0, SIZE, SIZE);
  into.drawImage(from, 0, 0);
  return into.getImageData(0, 0, SIZE, SIZE);
}

/** Whether picture `b` has the colour of `a`'s pixel there or right beside it. */
function beside(a: ImageData, b: ImageData, i: number): boolean {
  for (const y of [-SIZE, 0, SIZE])
    for (const x of [-1, 0, 1]) {
      const j = i + (y + x) * 4;
      if ([0, 1, 2].every((k) => Math.abs(a.data[i + k]! - (b.data[j + k] ?? -999)) <= APART)) return true;
    }
  return false;
}

/**
 * How far two pictures are apart; `into`: eight times the difference, to be looked at. `thin`: a line that lies a pixel
 * beside the other's is the same line (which pixels it covers, no two cards agree on), one that isn't there is missed.
 */
function compare(a: ImageData, b: ImageData, into: ImageData, thin: boolean): { pixels: number; mean: number } {
  let others = 0;
  let sum = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    let most = 0;
    for (let k = 0; k < 3; k++) {
      const d = Math.abs(a.data[i + k]! - b.data[i + k]!);
      sum += d;
      most = Math.max(most, d);
      into.data[i + k] = d * 8;
    }
    into.data[i + 3] = 255;
    if (most > APART && !(thin && beside(a, b, i) && beside(b, a, i))) others++;
  }
  return { pixels: (others * 400) / a.data.length, mean: (sum * 4) / (a.data.length * 3) };
}

/** Draws a scene with both, every frame of it. */
async function draw(name: string, made: Comparison, engine: Eisenkern, webgl: THREE.WebGLRenderer, wrong: string[]): Promise<{ result: Result; pictures: CanvasRenderingContext2D[] }> {
  const [ours, theirs, apart] = [sheet(), sheet(), sheet()];
  const difference = apart.createImageData(SIZE, SIZE);
  const result: Result = { name, verdict: 'same', pixels: -1, mean: -1, frame: 0, notes: [] };
  for (const r of [engine, webgl]) {
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1;
    r.outputColorSpace = THREE.SRGBColorSpace;
  }
  made.each?.(engine);
  await engine.ready(made.scene, made.camera);
  for (let n = 0; n < (made.frames ?? 6); n++) {
    made.step?.(n);
    made.each?.(engine);
    engine.render(made.scene, made.camera);
    const a = read(engine.canvas, ours);
    const note = made.check?.(engine, n);
    if (note && !result.notes.length) result.notes.push(note);
    if (!made.gap && engine.info.skipped) wrong.push('something was left out');
    made.each?.(webgl);
    webgl.render(made.scene, made.camera);
    const b = read(webgl.domElement, theirs);
    const { pixels, mean } = compare(a, b, difference, !!made.thin);
    if (pixels > result.pixels || (pixels === result.pixels && mean > result.mean)) {
      Object.assign(result, { pixels, mean, frame: n });
      apart.putImageData(difference, 0, 0);
      for (const c of [ours, theirs]) (c as unknown as { kept: ImageData }).kept = c.getImageData(0, 0, SIZE, SIZE);
    }
    await pause();
  }
  // (What the browser has to say against a frame it says once that is done.)
  await engine.device.queue.onSubmittedWorkDone();
  await pause();
  result.notes.push(...new Set(wrong.splice(0)));
  for (const c of [ours, theirs]) c.putImageData((c as unknown as { kept: ImageData }).kept, 0, 0);
  const same = result.pixels <= (made.thin ? THIN_MAY_DIFFER : MAY_DIFFER) && !result.notes.length;
  result.verdict = made.gap ? 'gap' : same ? 'same' : 'differs';
  return { result, pictures: [ours, theirs, apart] };
}

function show({ name, verdict, pixels, mean, frame, notes }: Result, pictures: CanvasRenderingContext2D[]): void {
  const row = at<HTMLTableSectionElement>('list').insertRow();
  const cell = (text: string, kind: string): HTMLTableCellElement => Object.assign(row.insertCell(), { textContent: text, className: kind });
  cell({ same: 'the same', gap: 'known gap', differs: 'differs' }[verdict], `verdict ${verdict}`);
  const middle = cell(name, '');
  cell(pixels < 0 ? '' : `${pixels.toFixed(2)} % of pixels, mean ${mean.toFixed(3)}`, 'numbers');
  if (verdict === 'same') return;
  for (const note of notes) middle.append(Object.assign(document.createElement('div'), { textContent: note, className: 'differs' }));
  middle.append(document.createElement('br'));
  ['EISENKERN', 'three.js', 'difference x 8'].forEach((title, i) => {
    const figure = document.createElement('figure');
    figure.append(pictures[i]!.canvas, Object.assign(document.createElement('figcaption'), { textContent: i ? title : `${title}, frame ${frame + 1}` }));
    middle.append(figure);
  });
}

/** The browser and the system, in a few words. */
function browser(): string {
  const { userAgent: ua } = navigator;
  const name = /(Edg|OPR|Firefox)\/[\d.]+/.exec(ua)?.[0] ?? /Chrome\/[\d.]+/.exec(ua)?.[0] ?? /Version\/[\d.]+ .*Safari/.exec(ua)?.[0] ?? 'a browser';
  return `${name}, ${/\(([^;)]+(?:; [^;)]+)?)/.exec(ua)?.[1] ?? 'an unknown system'}`;
}

function cards(engine: Eisenkern, webgl: THREE.WebGLRenderer): string {
  const { vendor, architecture, description } = engine.device.adapterInfo;
  const gl = webgl.getContext();
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  return `WebGPU: ${[vendor, architecture, description].filter(Boolean).join(' ') || 'not told'} | WebGL: ${String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER))}`;
}

async function run(): Promise<void> {
  const state = at('state');
  const engine = await Eisenkern.create().catch((error: Error) => {
    state.textContent = error.message;
    return null;
  });
  if (!engine) return;
  const webgl = new THREE.WebGLRenderer();
  webgl.shadowMap.enabled = true;
  for (const r of [engine, webgl]) r.setSize(SIZE, SIZE, 1 as never);
  const wrong: string[] = [];
  engine.device.addEventListener('uncapturederror', (e) => wrong.push(e.error.message.slice(0, 300)));
  const words = new URLSearchParams(location.search).get('only')?.toLowerCase().split(',');
  const names = Object.keys(SCENES).filter((name) => !words || words.some((w) => name.toLowerCase().includes(w)));
  const results: Result[] = [];
  for (const name of names) {
    state.textContent = `${results.length + 1} of ${names.length}: ${name}`;
    const blank = [sheet(), sheet(), sheet()];
    const { result, pictures } = await draw(name, SCENES[name]!(), engine, webgl, wrong).catch((error: Error) => ({
      result: { name, verdict: 'differs', pixels: -1, mean: -1, frame: 0, notes: [String(error.stack ?? error).slice(0, 300), ...wrong.splice(0)] } satisfies Result,
      pictures: blank,
    }));
    results.push(result);
    show(result, pictures);
  }
  const of = (verdict: Result['verdict']): Result[] => results.filter((r) => r.verdict === verdict);
  const differs = of('differs');
  state.textContent = differs.length ? `${differs.length} of ${results.length} scenes differ.` : `All the same. (${of('same').length} scenes, and ${of('gap').length} things known to be missing.)`;
  state.className = differs.length ? 'differs' : 'same';
  const line = [
    `EISENKERN ${VERSION}`, `three.js ${THREE.REVISION}`, cards(engine, webgl), browser(), `${of('same').length} the same, ${of('gap').length} known gaps, ${differs.length} differ`,
    ...differs.map((r) => `${r.name}: ${r.pixels < 0 ? 'failed' : `${r.pixels.toFixed(2)} %`}${r.notes.length ? ` (${r.notes[0]!.slice(0, 160)})` : ''}`),
  ].join(' | ');
  at<HTMLTextAreaElement>('line').value = line;
  at<HTMLAnchorElement>('issue').href = `${repository.url.replace(/^git\+|\.git$/g, '')}/issues`;
  at('copy').addEventListener('click', () => {
    at<HTMLTextAreaElement>('line').select();
    void navigator.clipboard.writeText(line).then(() => (at('copy').textContent = 'Copied'));
  });
  at('report').hidden = false;
  // (For whoever runs the page from a script.)
  Object.assign(window, { comparison: { line, results } });
}

void run();
