/**
 * One scene, drawn by EISENKERN or by three.js' own WebGLRenderer, whichever is chosen: the same objects, materials and
 * lights, so the same picture, and what each of them takes for it.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Eisenkern } from 'eisenkern';
import { CardTime } from './cardTime';
import { scenery } from './scene';

type By = 'eisenkern' | 'three';

const at = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const { scene, objects, move } = scenery();
const camera = new THREE.PerspectiveCamera(50, 1, 0.5, 700);
camera.position.set(27, 13, 30);

const own = document.createElement('canvas');
const webgl = new THREE.WebGLRenderer({ antialias: true });
document.body.prepend(own, webgl.domElement);
webgl.shadowMap.enabled = true;
const card = new CardTime(webgl.getContext() as WebGL2RenderingContext);

const engine = await Eisenkern.create({ canvas: own, antialias: true, timing: true }).catch((error: unknown) => {
  console.warn(error);
  return null;
});
for (const r of engine ? [webgl, engine] : [webgl]) {
  r.toneMapping = THREE.ACESFilmicToneMapping;
  r.toneMappingExposure = 0.9;
}

/** The mouse goes to the page, whichever canvas is in front. */
const controls = new OrbitControls(camera, document.body);
controls.target.set(0, 4, 0);
controls.enableDamping = true;
controls.maxPolarAngle = 1.53;
controls.minDistance = 8;
controls.maxDistance = 260;
controls.autoRotateSpeed = 0.35;
controls.autoRotate = true;
controls.addEventListener('start', () => (controls.autoRotate = false));
at('panel').addEventListener('pointerdown', (e) => e.stopPropagation());

const resize = (): void => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  webgl.setPixelRatio(devicePixelRatio);
  webgl.setSize(innerWidth, innerHeight);
  engine?.setSize(innerWidth, innerHeight, devicePixelRatio);
};
addEventListener('resize', resize);
resize();

let by: By = engine ? 'eisenkern' : 'three';
/** Of the frames since the panel was last written. */
let seen = { frames: 0, page: 0, since: performance.now() };

function choose(next: By): void {
  by = next;
  for (const b of document.querySelectorAll<HTMLButtonElement>('#choice button')) b.setAttribute('aria-pressed', String(b.dataset.by === by));
  own.classList.toggle('away', by !== 'eisenkern');
  webgl.domElement.classList.toggle('away', by !== 'three');
  seen = { frames: 0, page: 0, since: performance.now() };
}
for (const b of document.querySelectorAll<HTMLButtonElement>('#choice button')) {
  b.disabled = b.dataset.by === 'eisenkern' && !engine;
  b.addEventListener('click', () => choose(b.dataset.by as By));
}

/** The scene as it is, drawn by whoever is asked. */
function draw(who: By = by): void {
  if (who === 'eisenkern') engine!.render(scene, camera);
  else card.measure(() => webgl.render(scene, camera));
}

function tell(now: number): void {
  const ms = now - seen.since;
  if (ms < 500) return;
  const ours = by === 'eisenkern';
  const gpu = ours ? (engine!.info.gpu?.total ?? null) : card.ms;
  const { calls, triangles } = ours ? engine!.info : webgl.info.render;
  at('fps').textContent = ((seen.frames / ms) * 1000).toFixed(0);
  at('page').textContent = `${(seen.page / seen.frames).toFixed(2)} ms`;
  at('card').textContent = gpu === null ? 'not told' : `${gpu.toFixed(2)} ms`;
  at('calls').textContent = calls.toLocaleString('en');
  at('triangles').textContent = Math.round(triangles).toLocaleString('en');
  seen = { frames: 0, page: 0, since: now };
}

function frame(now: number): void {
  requestAnimationFrame(frame);
  move(now / 1000);
  controls.update();
  const from = performance.now();
  draw();
  seen.page += performance.now() - from;
  seen.frames++;
  tell(now);
}

const began = performance.now();
await engine?.ready(scene, camera);
choose(by);
at('note').textContent = engine
  ? `${objects.toLocaleString('en')} objects. Shaders and pipelines took ${((performance.now() - began) / 1000).toFixed(1)} s. Drag to look round.`
  : `${objects.toLocaleString('en')} objects. This browser has no WebGPU: three.js draws.`;
requestAnimationFrame(frame);

// For the console, and for whoever wants to compare the two pictures.
Object.assign(window, { example: { scene, camera, controls, engine, webgl, move, draw, choose } });
