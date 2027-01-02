# EISENKERN

A WebGPU engine that draws ordinary three.js scenes, with materials that look as they do in three.js's own WebGL renderer.

[한국어](README.ko.md)

![The example scene, drawn by EISENKERN](docs/example.webp)

**[Open the example in your browser](https://steampasswordstolez.github.io/eisenkern/)**: the same scene drawn by EISENKERN and by three.js, one click apart.
**[Does it draw the same on your graphics card?](https://steampasswordstolez.github.io/eisenkern/test/)** A page that finds out in about a minute.

## Why it exists

[Strikegy](https://strikegy.xyz) is a first-person shooter that runs in the browser, built on three.js. With up to 128
soldiers on a map, drawing through WebGL cost the processor too much: in every frame it went through the whole scene, asked
each object and each material what had changed, worked out what was in view, and passed it all on, call by call.

WebGPU can do most of that for less, and three.js has a WebGPU renderer of its own. But that one takes neither
`onBeforeCompile` patches nor GLSL in a `ShaderMaterial`. The game has a great many of both, and nobody wanted to write them
all again. So EISENKERN keeps the scene, the materials and the shaders of three.js as they are, and replaces only what lies
underneath: how a frame gets to the graphics card. If you start something new, three.js's `WebGPURenderer` is probably the
better choice.

## How it works

```text
your three.js scene
  -> THREE.WebGLRenderer, hidden:  writes the GLSL of each material, draws nothing
  -> translator (naga, as wasm):   turns it into WGSL, in workers, kept for the next visit
  -> EISENKERN:                    culls on the GPU, draws indirectly, replays recorded commands
  -> a WebGPU canvas
```

three.js's renderer stays in the page as an oracle. It is never told to draw the scene, only asked which shader it would use,
so lights, fog, tone mapping and your own patches come out as they do there. In the example the two pictures differ only along the
edges of things. The engine then draws with WebGPU. Large batches are culled by a compute shader and drawn with a handful of indirect
calls. What has not changed since the last frame is neither asked about nor sent again, and its commands are replayed from render
bundles.

More in [docs/how-it-works.md](docs/how-it-works.md). And how the whole game is drawn, not the engine alone: 45 techniques, what each one
brought in milliseconds, and 26 things we tried and dropped, in [docs/techniques.md](docs/techniques.md).

## Quick start

To see it, clone this repository and run the example. It draws one town of 12,000 stones with EISENKERN or with three.js's own renderer,
whichever you choose in the corner, and says what each of them takes for it.

```bash
npm install
npm run dev
```

In code it looks much like three.js:

```ts
import * as THREE from 'three';
import { Eisenkern } from 'eisenkern';

const canvas = document.querySelector('canvas')!;
const engine = await Eisenkern.create({ canvas, antialias: true }); // throws EisenkernUnsupported without WebGPU
engine.toneMapping = THREE.ACESFilmicToneMapping;
engine.setSize(innerWidth, innerHeight, devicePixelRatio);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, 0.1, 200);
camera.position.set(3, 2, 4);
camera.lookAt(0, 0, 0);

const sun = new THREE.DirectionalLight(0xffffff, 3);
sun.position.set(5, 8, 3);
const box = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: 0xb5651d }));
scene.add(sun, new THREE.HemisphereLight(0xbfd4ff, 0x404030, 1), box);

await engine.ready(scene, camera); // optional: makes the shaders and pipelines now, not in the first frame

requestAnimationFrame(function frame(time) {
  box.rotation.y = time / 1000;
  engine.render(scene, camera);
  requestAnimationFrame(frame);
});
```

`await Eisenkern.supported()` says whether there is a graphics card to draw with. Where there is none, `THREE.WebGLRenderer` draws the
same scene.

Two things help most in a large scene:

* Put what repeats into a `BatchedMesh`. The GPU culls its instances and draws them by itself.
* Call `freeze(object)` on a child of the scene that never moves or changes again, such as a finished level. Its matrices, materials and
  commands are then left as they are.

```ts
import { freeze } from 'eisenkern';

scene.add(level);
freeze(level);
```

Options, members and what they default to stand in [src/index.ts](src/index.ts).

### In a project of your own

It is not on npm. Make a package of it and install that. (Not the folder itself: it would bring a second three.js along.)

```bash
npm install && npm run build && npm pack                      # here: makes eisenkern-1.1.1.tgz
npm install three@0.186.1 ../eisenkern/eisenkern-1.1.1.tgz    # in your project
```

This was tried with Vite. Other bundlers have to understand `new Worker(new URL(...))`.

## What it draws, and what it doesn't

| | |
| --- | --- |
| **Objects** | `Mesh` (several materials too), `InstancedMesh`, `BatchedMesh`, `SkinnedMesh`, morph targets, `LOD`, `Sprite`, `Points`, `Line`, `LineSegments`, `LineLoop`, dashed lines |
| **Materials** | `MeshStandardMaterial`, `MeshPhysicalMaterial` without transmission, Lambert, Phong, Basic, Toon, Normal, Matcap, `ShadowMaterial`, `ShaderMaterial` in GLSL, and `onBeforeCompile` patches |
| **Maps** | colour, normal, bump, displacement, roughness, metalness, ambient occlusion, emissive, light, specular and alpha; `scene.environment`, equirectangular or made by `PMREMGenerator` with `engine.webgl` |
| **Light** | ambient, hemisphere, directional, point, spot and `RectAreaLight`, `LightProbe`; shadow maps (PCF) of directional and spot lights; `Fog` and `FogExp2` |
| **The rest** | every tone mapping three.js has, transparency and blending, `alphaTest`, layers, `renderOrder`, orthographic cameras, 4x antialiasing |

Each of these is drawn in a small scene of its own, by the engine and by three.js's renderer, and compared pixel by pixel. Many are changed
while they are drawn, or frozen first. On the two cards below all 125 come out the same but for rounding, and a line may lie a pixel to one side.

That comparison is a page of this repository. [Open it](https://steampasswordstolez.github.io/eisenkern/test/), or run `npm run dev` and go to `/test/`.
It shows what differs on your graphics card and ends in one line to copy. If something does, an
[issue](https://github.com/SteamPasswordStolez/eisenkern/issues) with that line in it is the most useful thing you can send.

Not yet, and perhaps never:

* a `scene.background` other than a colour
* render targets, `EffectComposer` and other post-processing, `scene.overrideMaterial`
* transmission, VSM shadows, and shadows of point lights (the light itself shines)
* compressed textures, cube textures, stencil, clipping planes, wireframes (they are drawn filled)
* WebXR
* TSL and node materials (those are what three.js's own `WebGPURenderer` is for)

For most of these the console says so, once. A material whose shader can't be translated is left out, and the console names it.

## What it needs

* **A browser with WebGPU**, and with WebGL 2 for the hidden renderer. The game uses the engine in Chrome, Edge and their relatives on
  computers and three.js's renderer everywhere else, so expect rough edges in other browsers and on phones.
* **three.js 0.186.1, exactly.** The engine calls three's internals, and those can change with any release.
* **One copy of three in the page.** Importing the engine patches three's prototypes, to hear when something changes.

## The state of it

Honestly: this was made for one game. What lies here is the part that can stand on its own. The game draws with a larger version
that has shadows, effects and an upscaler of its own built in.

* The interface will change, and not always gently. Pin the version you use.
* There is no promise of support. Issues and pull requests may wait for a long time, or stay unanswered.
* It has hardly been used outside the game. This part of it was tried on two graphics cards, both under Windows: a GTX 1660 Ti in Edge
  and an Intel UHD 630 in Chromium. The larger version in the game has been seen running on a Mac with an M2 Max too. Look at the example, try it on your scene, and compare it with `WebGLRenderer` before you rely on it.

## Numbers

Version 2.1.1 of the game, as it was online on January 1, 2027, was drawn by three.js's WebGL 2 renderer and by EISENKERN, by turns: the map
Ashfall, 64 against 64, ultra settings, 1920x1080. The graphics card's time was measured on a GTX 1660 SUPER, at least twice each, the processor's on
a Xeon E5-2643 v4 in another computer, three times each.

| One frame | three.js, WebGL 2 | EISENKERN |
| --- | --- | --- |
| Graphics card, mean | 4.7 ms | 3.9 ms |
| Graphics card, slowest 1% | 5.9 ms | 4.9 ms |
| Processor, telling the card what to draw | 5.8 ms | 4.4 ms |
| Processor, all of the page's work | 8.1 ms | 6.9 ms |
| Triangles | 1.90 million | 1.85 million |
| Draw calls | 163 | 497 |

Until that day this table gave the card's slowest 1% as 14.0 ms against 5.4. That was wrong, in our favour: WebGL's timer also counts the time
the card waits for the page's next command, and EISENKERN hands over a whole frame at once. Now the card gets other work after every frame, so
that it never waits and runs at the same clock for both.

What to keep in mind: this was the whole engine inside the game, not the part that lies here, and the three.js side has shortcuts of the game's
own as well. What the card gains depends on the card: on a GTX 1060 3GB, on another map, EISENKERN took it 10% longer (measured once). Draw
calls aren't counted alike: three.js counts a whole `BatchedMesh` as one, however many it makes of it, and the engine counts each. Over all its
cores together the processor had about as much to do either way.

Not everything gains. In the example the page needs 0.3 ms for a frame instead of 8 (Xeon E5-2643 v4), but the card takes longer with EISENKERN
than with three.js's renderer: 2.1 ms instead of 1.7 on an RTX 3060, and about a third longer on an Intel UHD 630, the graphics that come with
many processors. On the UHD 630 most of that is the order things are drawn in; `gpuCulling: false` has the page sort them, as three.js does. And a scene with a few
dozen meshes has nothing to gain at all. The example shows both times for your own machine, but go by the page's: the card's time for three.js
holds its waiting as well there, and looks longer than it is.

## Where the ideas come from

* Culling in two phases against a depth pyramid, and drawing what a compute shader found: "GPU-Driven Rendering Pipelines",
  Ubisoft and RedLynx, [SIGGRAPH 2015](https://advances.realtimerendering.com/s2015/aaltonenhaar_siggraph2015_combined_final_footer_220dpi.pdf)
* Building that pyramid in few passes: AMD's FidelityFX Single Pass Downsampler
* Flat arrays in place of a scene tree: "Culling the Battlefield", DICE, GDC 2011
* Taking over what has changed in one step before drawing: the "extract" phase of Destiny's renderer, Bungie, GDC 2015
* Commands built once and kept until something says they are stale: Unreal Engine's cached mesh draw commands
* Few large buffers in place of many small ones: "Approaching Zero Driver Overhead", GDC 2014
* Values that change kept apart from values that stay: Unity's SRP Batcher, and the per-frame blocks of Unreal and Frostbite
* Shaders, materials and light: [three.js](https://threejs.org). Translation: naga, from the [wgpu](https://github.com/gfx-rs/wgpu) project

## Licence

MIT, see [LICENSE](LICENSE). What others wrote, and under which licence, is in [THIRD_PARTY.md](THIRD_PARTY.md). The translator's source is in
[shaderxlate/](shaderxlate/).

Made for the browser FPS [Strikegy](https://strikegy.xyz), with a lot of help from AI (mostly Claude, some of it GPT). *Eisenkern* is German for the iron core
of a coil.
