# How Strikegy draws

The techniques behind the picture of a browser game: what each one is for, how we built it, what it brought in milliseconds, and what we
tried and threw away.

[한국어](techniques.ko.md)

[Strikegy](https://strikegy.xyz) is a first-person shooter that runs in the browser, written in TypeScript on top of three.js. It draws with
a WebGPU engine of its own, [EISENKERN](https://github.com/SteamPasswordStolez/eisenkern), and can draw small and enlarge the picture with
an upscaler of its own, [GUSS](https://github.com/SteamPasswordStolez/guss). Hardly any of the ideas below are ours. What may be of use to
others is how they behaved in one real game, on cards that people really have. Much of the work was done with AI (mostly Claude, some of it
GPT).

## Before you read

**Five things to take along, if you read no further**

1. Leaving out a whole pass or a draw call nearly always helped. Trimming the arithmetic inside one mostly did not ([chapter 9](#9-what-we-tried-and-dropped)).
2. Before you make something cheaper, take it out altogether and measure. That is the most you can win.
3. A strong card and a weak one lose their time in different places. What helps one may cost the other.
4. A picture that stands still hides every fault of whatever remembers earlier frames.
5. An experiment that shows no effect may not have run. Count what went the new way.

**Where it lives.** Each entry says so: *engine* and *GUSS* are the two public repositories, with a link to the file. *Game* means that the
code stays private; the method is described here as well as we can.

**The numbers** come from our own records. Compare only the two sides of an arrow: they were measured on one machine, by turns ([entry
42](#42-by-turns-frame-by-frame-abba)). Unless an entry says otherwise:

| Written as | Means |
| --- | --- |
| UHD 630 | the graphics inside a laptop's Core i7-9750H, *medium* preset, 1728 x 972 |
| 1660 Ti | GTX 1660 Ti, in the same laptop or in a desktop PC, *ultra* preset, 1920 x 1080 |
| 1660 SUPER | GTX 1660 SUPER in a desktop PC, *ultra* preset, 1920 x 1080 |
| ± | how far the rounds of one measurement lay apart |

The scenes are maps of the game: Iron Gate (a town, 12 against 12), Ashfall (a wooded island, 64 against 64), Wuhan (a city in 4 km of
land), Lyon (fields and a village), Ardennes (snow and spruces).

*Learned from* names where we read about a technique. *More to read* is a good text where our notes name no source.

**Contents**

1. [Keeping the processor free](#1-keeping-the-processor-free) (entries 1 to 6)
2. [Less work on the card](#2-less-work-on-the-card) (7 to 14)
3. [Light](#3-light) (15 to 21)
4. [Surfaces](#4-surfaces) (22 to 28)
5. [What moves and breaks](#5-what-moves-and-breaks) (29 to 33)
6. [Edges and upscaling](#6-edges-and-upscaling) (34 to 38)
7. [Loading and hitches](#7-loading-and-hitches) (39 to 41)
8. [How we measure](#8-how-we-measure) (42 to 45)
9. [What we tried and dropped](#9-what-we-tried-and-dropped)

---

## 1. Keeping the processor free

In a browser one thread runs the game, decides what to draw and hands over the commands. With 128 soldiers on a map that thread was the
limit, not the graphics card.

### 1. Shader translation (GLSL to WGSL with naga)

WebGPU wants shaders in WGSL; three.js and our own patches write GLSL.

A `WebGLRenderer` stays on a hidden canvas and never draws the scene. We only ask it which program it would use for an object. That GLSL is
preprocessed, its loose uniforms are sorted into three blocks by how often they change (pass, material, object), and naga, compiled to
WebAssembly, turns it into WGSL in a worker. IndexedDB keeps the results.

**What it brought:** the same shaders, so the same look. On two cards all 125 test scenes of what the engine supports match three.js but for
rounding.

**What went wrong:** naga renames variables that are words of WGSL or end in a digit. A uniform called `self` became `self_`, was not found
and silently stayed 0. Read the names from the finished text.

*Engine:* [src/translate.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/translate.ts),
[src/glsl.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/glsl.ts),
[shaderxlate/](https://github.com/SteamPasswordStolez/eisenkern/tree/main/shaderxlate).
*Built on:* [naga](https://github.com/gfx-rs/wgpu/tree/trunk/naga).

### 2. Ask once, and only what changed (flat scene arrays, change events)

Before every draw a renderer asks each texture and attribute whether it has changed. In one frame on Ashfall that was 1,100 textures and 900
attributes, for a dozen real changes.

Our scene lies in flat arrays, laid out again only when something comes or goes, and each visible object is asked once a frame for all
passes. `needsUpdate`, `add` and the like are patched, so that a change marks exactly the materials and geometries it concerns.

**What it brought** (Core i5-8500): flat arrays, along with instanced building parts, took the page's frame from 5.86 to 5.29 ms on Iron
Gate and from 6.06 to 5.21 on Ashfall. Measured apart, the marks took the drawing part from 4.11 to 3.68.

**What went wrong:** one counter for all textures. Some texture changes in every frame, so every material looked again.

*Engine:* [src/sceneIndex.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/sceneIndex.ts),
[src/stock.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/stock.ts),
[src/changeWatch.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/changeWatch.ts),
[src/uniformStore.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/uniformStore.ts).
*Learned from:* [Culling the Battlefield](https://www.slideshare.net/DICEStudio/culling-the-battlefield-data-oriented-design-in-practice) (D. Collin, DICE, GDC 2011),
[Unreal's mesh drawing pipeline](https://dev.epicgames.com/documentation/en-us/unreal-engine/mesh-drawing-pipeline-in-unreal-engine),
[Unity's SRP Batcher](https://unity.com/blog/engine-platform/srp-batcher-speed-up-your-rendering).

### 3. Render bundles

Even if nothing has changed, every draw has to be issued again in every frame.

A draw that stays the same for a few frames is recorded into a render bundle and replayed. A bundle holds places in buffers, not values, so
what it draws may still move. Frozen objects aren't even looked at as long as one counter of changes stands still. In the game, lists of
what is visible fit every eye within 25 cm and 2.3 degrees, and last for several frames.

**What it brought** (Iron Gate, 1660 SUPER): 584 → 75 draws issued one by one in the world pass, 5.42 → 5.04 ms for the page's frame. Run
flat out, the mean frame rate did not rise; in the fight the page waited for Chrome's GPU process.

**What went wrong:** for two days none of this ran, and every test passed ([entry 45](#45-was-the-switch-really-on)).

*Engine:* [src/engine.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/engine.ts),
[src/freeze.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/freeze.ts); the lists: game.
*Learned from:* [WebGPU render bundle best practices](https://toji.dev/webgpu-best-practices/render-bundles) (B. Jones);
for the lists, [Optimized View Frustum Culling Algorithms for Bounding Boxes](https://www.cse.chalmers.se/~uffe/vfc_bbox.pdf) (U. Assarsson, T. Möller, 2000).

### 4. GPU culling and indirect drawing

On the processor, choosing what is in view and calling draw for every piece grows with the size of the map.

A compute shader tests each piece against the view and writes the arguments of an indirect draw. In the game a second shader lays the
indices of a batch's visible pieces one after another, so a whole batch is one `drawIndexedIndirect`, and depth and colour pass read the
same list. The public engine takes any `BatchedMesh` and draws each of its shapes with a few indirect calls.

**What it brought** (Ashfall, 1660 SUPER): the card 4.60 → 3.76 ms, in part through [entry 7](#7-depth-pre-pass-with-the-gun-first), and
drawing on the processor 4.77 → 4.36.

**What went wrong:** our first version needed multi-draw-indirect, which only browsers started with a developer flag have. Our test browsers
had it, the players' did not.

*Engine:* [src/gpuBatch.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/gpuBatch.ts).
*Learned from:* [GPU-Driven Rendering Pipelines](https://advances.realtimerendering.com/s2015/index.html) (U. Haar, S. Aaltonen, SIGGRAPH 2015).
Keep all indirect arguments in one buffer, since Chrome checks them buffer by buffer:
[measured](https://toji.dev/webgpu-best-practices/indirect-draws),
[in Dawn's source](https://github.com/google/dawn/blob/main/src/dawn/native/IndirectDrawValidationEncoder.cpp).

### 5. Depth order with a bucket sort in a compute shader

Near things should be drawn first, to hide far ones before those are shaded. But a compute shader's list comes out in no particular order.

Up to 256 visible runs of pieces are ranked by comparing each with each in the workgroup's fast memory. Above that, depth is cut into 256
buckets: count what falls into each, add up the counts from the front, put every run in its place, compare only within a bucket. That is one
round of a radix sort.

**What it brought** (Wuhan, up to 866 runs, 1660 SUPER): culling 0.67 → 0.18 ms in a street, 1.20 → 0.32 from above, where the whole frame
went from 5.88 to 5.00.

**What went wrong:** our first map had at most 126 runs, so comparing all with all looked free. Its cost grows with their square.

*Game.* (The public engine orders roughly, by size on the screen: [src/gpuBatch.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/gpuBatch.ts).)
*Learned from:* [Designing Efficient Sorting Algorithms for Manycore GPUs](https://research.nvidia.com/publication/2009-05_designing-efficient-sorting-algorithms-manycore-gpus) (N. Satish, M. Harris, M. Garland, 2009),
[GPU Gems 3, chapter 39](https://developer.nvidia.com/gpugems/gpugems3/part-vi-gpu-computing/chapter-39-parallel-prefix-sum-scan-cuda).

### 6. Batching: few buffers, few draws

The browser keeps books on every buffer and every draw of a pass, all on one thread.

Vertices and indices that arrive while the map loads share blocks of 8 MB; a draw says where its stretch begins. What repeats is drawn as
instances, soldiers too. The bones of all soldiers lie in one texture, a row for each man, worked out only for those who are seen or whose
shadow is.

**What it brought:** the world pass touches 134 buffers instead of 637; of some 3.7 ms that Chrome's GPU process spent on our commands
0.46 ±0.24 are gone, in a second run 0.19 ±0.15 (1660 Ti laptop). The crowd: 9.82 → 7.59 ms for the page's frame in a 64 against 64 fight
(Xeon E5-2690 v4).

**What went wrong:** a forgotten offset in `setVertexBuffer` gives no error, only somebody else's triangles.

*Engine:* [src/bufferBlocks.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/bufferBlocks.ts); the crowd: game.
*Learned from:* [Approaching Zero Driver Overhead in OpenGL](https://www.gdcvault.com/play/1020791/Approaching-Zero-Driver-Overhead-in) (C. Everitt, T. Foley, J. McDonald, G. Sellers, GDC 2014),
[GPU Gems 3, chapter 2: Animated Crowd Rendering](https://developer.nvidia.com/gpugems/gpugems3/part-i-geometry/chapter-2-animated-crowd-rendering).

### Also in this chapter

* **Software occlusion culling** (game). For weak cards the processor draws the walls of houses into a small depth picture of 180 lines
  (Rust, WebAssembly SIMD) and leaves out what lies behind them: 33 to 40 % fewer triangles in three views at street level, 29.7 → 27.8 and
  23.9 → 22.3 ms in two of them (UHD 630). It costs the processor time, so strong cards and phones do without it. Learned from [Killzone
  3](https://www.guerrilla-games.com/read/practical-occlusion-culling-in-killzone-3) (M. Valient, SIGGRAPH 2011) and *Culling the
  Battlefield* above.
* **The canvas' alpha mode** (engine, [src/openCanvas.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/openCanvas.ts)).
  Chrome follows every frame of an `opaque` WebGPU canvas with a pass of its own that sets alpha to 1
  ([source](https://chromium.googlesource.com/chromium/src/+/main/third_party/blink/renderer/platform/graphics/gpu/webgpu_texture_alpha_clearer.cc)).
  With `premultiplied` and a black CSS background behind the canvas the picture is the same to the last bit, and the GPU process saves
  0.47 ±0.10 ms a frame (1660 Ti laptop).
* **Uniform arrays that are not shared.** When three.js first compiles a material it [clones arrays of
  vectors](https://github.com/mrdoob/three.js/blob/dev/src/renderers/shaders/UniformsUtils.js), but hands a typed array on as it is. We had
  meant ours to be shared: on one map the fog stayed off for good in 61 of 78 materials. Use one `Float32Array`.

---

## 2. Less work on the card

In the world pass about three quarters of the time goes into shading pixels (1660 SUPER).

### 7. Depth pre-pass, with the gun first

Without one, pixels are shaded and then covered by something nearer.

The map's solid surfaces are first drawn into depth alone, so that hidden pixels are rejected before their shader runs. Before all of this
goes the first-person gun, squeezed into the nearest part of the depth range: it hides 11 to 16 % of the screen.

**What it brought:** 4.45 → 4.04 ms in a match (1660 Ti, 1600 x 900). Without it a street takes a UHD 630 49.4 ms instead of 34.6. The gun
first saved another 0.11 ms (1660 SUPER).

**What went wrong:** phones sort out hidden pixels by themselves; in an emulated one it cost 980,000 vertices to save 150,000 pixels, so
there it is off. And beside a swaying gun a band of pixels sparkled: what the gun had hidden had no history for the anti-aliasing. That
history now goes on behind the gun ([entry 36](#36-guss-1-upscaling-in-one-pass)).

*Game.* *Learned from:* [DOOM (2016) graphics study](https://www.adriancourreges.com/blog/2016/09/09/doom-2016-graphics-study/) (A. Courrèges),
[To Early-Z, or Not To Early-Z](https://therealmjp.github.io/posts/to-earlyz-or-not-to-earlyz) (M. Pettineo).

### 8. Half-size passes, laid back by depth

Occlusion, reflections and smoke are soft and don't need every pixel, but a small picture stretched over a large one bleeds across edges.

They are worked out at half size. Smoke is laid back like this: a full-size pixel takes the four small ones round it, each weighted as in
ordinary filtering and divided by 0.1 plus the difference in depth in metres. So only neighbours about as far away count.

**What it brought:** inside a cloud of smoke 8.28 → 4.91 ms, with a half-size volume in place of full-size cards (1660 SUPER). Occlusion,
with normals and depth also worked out at half size: 11 to 15 → about 5 ms (UHD 630, *high* preset).

**What went wrong:** a white line ran round every puddle, where small pixels were half mirror, half ground. Each now notes which of its four
large pixels are mirrors, and only those take the reflection.

*Game.* *More to read:* [GPU Gems 3, chapter 23: High-Speed, Off-Screen Particles](https://developer.nvidia.com/gpugems/gpugems3/part-iv-image-effects/chapter-23-high-speed-screen-particles).

### 9. Screen rectangles and tiles

A full-screen pass pays for every pixel, even where its effect can't be.

The processor projects bounding boxes and gives water, smoke, hot air and the gun's edges a rectangle to draw in. For reflections a small
picture says first which blocks of 4 x 4 pixels reflect anything; the three passes then draw only tiles of 16 x 16 pixels with something in
them.

**What it brought** (1660 SUPER): copying the frame for the water 0.137 → 0.049 ms, mean of twelve views; one cloud of smoke 0.301 → 0.230.

**What went wrong:** the gun's rectangle was measured from bones that the animation no longer moved. For a rifle it was the whole screen and
saved nothing. For a pistol it was too small, and the arms came out black. Draw such rectangles on the screen once and look at them.

*Game.* GUSS has `Overlay`, which draws a weapon in a rectangle of its own ([src/guss.ts](https://github.com/SteamPasswordStolez/guss/blob/main/src/guss.ts)).
*Learned from:* [AMD's stochastic screen-space reflections](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/stochastic-screen-space-reflections/) (tile classification).

### 10. Asking for all texture reads at once

A loop that reads a texel, uses it and only then asks for the next one keeps the card waiting again and again.

Where the places are known beforehand, we ask for all reads first and do the arithmetic afterwards, adding in the old order, so that the
picture stays the same.

**What it brought** (1660 SUPER): filtering the history of the occlusion 0.123 → 0.072 ms, blurring the light in the air 0.061 → 0.030. In a
test with 8,160 pixels and 80 reads each: 0.075 → 0.024.

**What went wrong:** more isn't better. About eight at once paid; all 24 of the occlusion search took 0.025 ms longer. And a plain
`texture()` inside an `if` may be pulled out of it by the compiler and done for every pixel. Use `textureLod` or `textureGrad` there.

*Game.* *More to read:* [Advanced API Performance: Shaders](https://developer.nvidia.com/blog/advanced-api-performance-shaders) (NVIDIA).

### 11. Fused multiply-add and reciprocals, written by hand

On Windows, Chrome and Edge have WebGPU shaders compiled by strict rules: `a * b + c` stays two steps and `x / 14` a division. WebGL's
shaders are spared that.

A small pass rewrites naga's text: products and sums become `fma`, divisions by a constant become products, `smoothstep` between constants a
polynomial. Vertex shaders stay as they are, because two programs must put a point on exactly the same spot. So do sums that lead to whole
numbers.

**What it brought:** 28.2 → 26.6 ms (UHD 630, mean of three views). On a 1660 Ti a street took 4.33 and 4.46 ms before, 4.06 after.

**What went wrong:** `fma` alone brought the UHD 630 nothing; it loses on divisions, 151 picoseconds for a `vec4` over 14 against 22 for a
product. To be safe we ran all 650 pixel shaders before and after in JavaScript: the largest relative difference was 3e-5.

*Engine:* [src/loosen.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/loosen.ts).
*More to read:* [What's new in WebGPU, Chrome 131](https://developer.chrome.com/blog/new-in-webgpu-131) (`strictMath`).

### 12. Level of detail by error in pixels

Far models with tens of thousands of triangles cost corners nobody can see. But switching by distance alone shows through a scope.

For each simpler model we measure how far its surface strays from the original, in metres. While playing, that is turned into pixels with
the real projection, zoom included. A simpler model comes in below 0.40 pixels and goes again above 0.48.

**What it brought:** 44 parked cars in one street were 1.05 million triangles, more than the whole map. New far models (40,000 triangles
down to 9,217, 4,737, 2,422 and 1,406) took a UHD 630 from 51.7 to 47.9 ms.

**What went wrong:** judged by outline alone, a truck passed with the pattern of its window smeared down the door. Now pictures are compared
too. And on a 1660 Ti all parked cars together are only 0.04 to 0.07 ms.

*Game.* *Learned from:* [Surface Simplification Using Quadric Error Metrics](https://www.cs.cmu.edu/~garland/Papers/quadrics.pdf) (M. Garland, P. Heckbert, 1997),
[New Quadric Metric for Simplifying Meshes with Appearance Attributes](https://hhoppe.com/newqem.pdf) (H. Hoppe, 1999).
*Tool:* [meshoptimizer](https://github.com/zeux/meshoptimizer).

### 13. Block-compressed textures, made on the card

Uncompressed textures fill the memory of phones and integrated graphics; files compressed for the card would multiply the download.

So we go on shipping WebP and JPEG. After the upload a fragment shader draws one pixel for each block of 4 x 4: it finds the line along
which the block's colours lie and writes down its two ends, improved twice by least squares, and 16 steps between them. The 16 bytes go
through a buffer into a BC7 texture (ASTC on phones and Apple's chips), and the original is given up.

**What it brought:** a map's textures 656 → 173 MB (*medium*) and 373 → 96 (*low*), four test pictures within 46 to 53 dB. This buys memory,
not speed.

**What went wrong:** asking WebGL for its pixel-store settings took 0.6 of the 0.68 seconds the page spent on 96 pictures. Remember what you
set.

*Game.* *Learned from:* [Real-Time DXT Compression](https://www.quaddicted.com/webarchive/mrelusive.com_20170131/publications/papers/Real-Time-Dxt-Compression.pdf) (J.M.P. van Waveren, 2006).
*The formats:* [BC7](https://learn.microsoft.com/en-us/windows/win32/direct3d11/bc7-format),
[Khronos Data Format Specification](https://registry.khronos.org/DataFormat/specs/1.3/dataformat.1.3.html).

### 14. Arithmetic done once: a table for the tone curve, a kept sky

The same long formula is worked out for every pixel, though its answer depends on three numbers only.

The tone curve (AgX), the map's colour grade and the screen's sRGB curve go into one 3D texture of 64 x 48 x 44, looked up by brightness and
two ratios of colours. Where there is no post-processing, the sky is kept as it ends up on the screen and redrawn bit by bit over three
seconds.

**What it brought** (UHD 630): a layer over the whole screen costs 2.7 ms through the formula, 1.0 through a table. The kept sky saves 0.6
to 1.2.

**What went wrong:** red beside deep blue came out 3 to 4 steps of 255 too low: between two entries the card draws a straight line under a
bent curve. Moving every entry by a twelfth of its second difference cured it.

*Game.* *Learned from:* [Beyond Interpolation: Optimal Reconstruction by Quasi-Interpolation](https://lcondat.github.io/publis/condat_icip05_quasiint.pdf) (L. Condat, T. Blu, M. Unser, 2005).
*More to read:* [GPU Gems 2, chapter 24: Using Lookup Tables to Accelerate Color Transformations](https://developer.nvidia.com/gpugems/gpugems2/part-iii-high-quality-rendering/chapter-24-using-lookup-tables-accelerate-color).

### Also in this chapter

* **Normal, roughness and occlusion in one texture** (game). The normal is kept as x and y over 1 + z, the tangent of half its angle.
  Filtered as plain x and y, the slopes of a scanned ground came out 10 % too flat; this way within 2 %. One read less, half the memory,
  0.09 to 0.19 ms (1660 SUPER).
* **One bad pixel** (game). A NaN spreads through the small pictures of the bloom: seven bad pixels turned 147,000 black. Every pass that
  shrinks the frame now reads `min(max(vec3(0.0), c), limit)`, at no cost we could measure. That only contains it, so a tool counts NaNs
  pass by pass to find the cause. [Unity describes the
  same](https://docs.unity3d.com/Packages/com.unity.render-pipelines.high-definition@17.0/manual/Post-Processing-Propagating-NaNs.html).
* **Choosing without a branch** (game). naga makes an `if` of every `a ? b : c`. `mix(c, b, condition)` with a boolean becomes WGSL's
  `select`: 0.02 ms less in the occlusion search, nothing in the world pass (1660 SUPER).
* **Light at the corners** (game). A blade of grass is one to three pixels wide, and cards shade pixels in blocks of four. Lit at their
  corners instead, plants of two to three times as many triangles raised the frame only from 4.39 to 4.44 ms (mean of six views, 1660
  SUPER).

---

## 3. Light

### 15. Baked indirect light (light probes)

Bounced light makes shade believable, and is far too dear to work out while playing.

A path tracer sends 512 rays with four bounces from every point of a grid and keeps 12 numbers there: a mean and a slope for each colour
(first-order spherical harmonics), so that normal maps respond. Outdoors points stand 2 to 5 m apart in 14 layers along the ground; every
house has its own grid of 1 m. A 2D map tells each pixel which grid to read, so light doesn't leak through walls.

**What it brought:** reading it costs 0.22 to 0.34 ms (1660 SUPER) and replaces the pass of [entry 20](#20-screen-space-bounce-light-ssgi),
1.3 ms on a 1660 Ti.

**What went wrong:** rooms had cloudy blotches. Few of the 512 rays hit a small bright window, so neighbours differed by up to two stops.
Now points that see each other trade a little light, twelve times over.

*Game.* *Learned from:* [Real-Time Samurai Cinema](https://advances.realtimerendering.com/s2021/index.html) (J. Patry, SIGGRAPH 2021);
for the blotches, [Scale-Space and Edge Detection Using Anisotropic Diffusion](https://authors.library.caltech.edu/6498) (P. Perona, J. Malik, 1990).

### 16. The sky as nine numbers (spherical harmonics)

Light from a whole sky means two lookups in an environment map for every pixel, which weak cards feel.

Diffuse light changes so slowly with direction that nine numbers for each colour describe it. We fit them once to the blurred sky. Rough
surfaces take their reflection from the same numbers, smooth ones keep the real picture.

**What it brought:** on a UHD 630 the two lookups had been several milliseconds of a 42 ms frame.

**What went wrong:** it doesn't suit every sky. The fit is 1.5 to 2.7 % off for our day, desert and tropical skies, but 6 % for a winter sky
with a bright band over the horizon. So the error is measured for each sky, and above 3 % the lookup stays.

*Game.* *More to read:* [An Efficient Representation for Irradiance Environment Maps](https://cseweb.ucsd.edu/~ravir/papers/envmap/index.html) (R. Ramamoorthi, P. Hanrahan, 2001).

### 17. Cached shadow maps, drawn in stretches

When all scenery round the camera goes into a shadow map at once, that frame sticks out, though nearly nothing in the map has changed.

What stands still and what moves have separate maps. The still one round the camera (120 m, 3.9 cm a texel) is drawn again only every 21 m
of walking, a sixteenth in each frame, into a spare that takes over when complete. What moves has a small map, and pixels ask it only in
cells where something was drawn.

**What it brought:** while running, 15 → 0 frames that stuck out by more than 0.6 ms, the slowest 4.75 → 4.45. The mean stayed (1660 SUPER).

**What went wrong:** with the light's camera narrowed to one stretch, objects picked a finer model, and gutters threw shadows the whole map
didn't have. The camera must go on saying how wide it is in all.

*Game.* *Learned from:* [Shadows Optimizations in Cyberpunk 2077](https://history.siggraph.org/wp-content/uploads/2022/06/2021-Talks-Dybisz_Shadows-Optimizations-in-Cyberpunk-2077.pdf) (B. Dybisz, M. Witanowski, SIGGRAPH 2021).

### 18. Contact-hardening shadows from three scales of maps

A real shadow is sharp where it touches what throws it and softer further away; a filtered shadow map is equally soft everywhere.

The sun is half a degree wide, so an edge spreads by 9 mm for each metre (we take 1.6 times that, for haze). A small summary of the map, the
nearest depth in every 8 x 8 texels, tells how far off the caster is. The pixel then reads the map whose texels are as wide as its edge: 1.2
cm up to 3 m, 3.9 cm up to 12 m, the widest beyond. Always nine reads, and no noise.

**What it brought:** the look, for 0.08 ms (mean of four views, 1660 SUPER), twice what we had allowed for it.

**What went wrong:** two maps were drawn with different levels of detail, and shadows came out cut off in squares. All maps a pixel may ask
must hold the same shapes.

*Game.* *Learned from:* [Unreal's virtual shadow maps](https://dev.epicgames.com/documentation/en-us/unreal-engine/virtual-shadow-maps-in-unreal-engine) (clipmaps, cached pages, source angle).

### 19. Ambient occlusion by sectors (visibility bitmask)

Cars and crates seemed to float, because the ground under them wasn't dark enough.

At half size, three slices are cut through the half-sphere over a pixel, with eight samples each. A slice has 31 sectors, one bit each, and
a sample closes those between its front and a guessed thickness behind it. So a railing hides only what it covers, and the search can reach
3.5 m instead of 1.3. The result takes from the sky's light only, never from the sun's.

**What it brought:** the share of sky light left 0.6 m in under a car is 0.05 in truth (rays cast at boxes); it was 0.84 and is 0.17. Cost:
0.094 ms; a rewrite later gave 0.084 back (1660 SUPER).

**What went wrong:** with one thickness for everything, people before a wall had a black rim and shaded meadows became 19 % darker.

*Game.* *Learned from:* [Screen Space Indirect Lighting with Visibility Bitmask](https://arxiv.org/abs/2301.11376) (O. Therrien, Y. Levesque, G. Gilet, 2023),
[Practical Realtime Strategies for Accurate Indirect Occlusion](https://research.activision.com/publications/archives/atvi-tr-16-01practical-realtime-strategies-for-accurate-indirect-occlusion) (J. Jimenez et al., 2016).

### 20. Screen-space bounce light (SSGI)

On maps without baked light a sunlit wall left the shade beside it untouched.

The search for occlusion walks further out and brings back the colour it sees in each wedge of the sky that something covers. The bounce is
kept as a share of the light the surface gets anyway, and the frame is multiplied by it, so every surface answers with its own colour.

**What it brought:** one search of 42 reads a pixel does what separate rays (42) and an occlusion pass (24) did. At *ultra* it took 1.16 ms
on a 1660 Ti, 1.09 after all 14 depths of a line were asked for at once. Where light is baked it is off.

**What went wrong:** at first the bounce was added as if every surface were a middle grey. Tyres, open windows and the ground under cars
glowed.

*Game.* *More to read:* the two papers under entry 19, which both treat indirect light.

### 21. Light in the air, with scouts and a shadow summary

To show beams of light, every pixel has to ask along its whole line of sight where the air is sunlit.

We march at half size through the sun's shadow map, with up to 32 samples. First goes one scout ray for 8 x 8 pixels: where the four scouts
round a pixel found nothing but sun, or nothing but shade, the answer is known. The others ask a summary of the map, the nearest and
farthest depth in every 8 x 8 texels, and read the map itself only near an edge.

**What it brought** (1660 SUPER): with scouts 0.366 → 0.302 ms, mean of ten views; with the summary 0.75 → 0.25 on a hillside, 0.34 → 0.16
in a square.

**What went wrong:** in rooms the scouts cost more than they saved, 0.246 ms against 0.199: too few rays were wholly lit or dark. Indoors
they stay at home.

*Game.* *More to read:* [Real-Time Volumetric Shadows using 1D Min-Max Mipmaps](https://groups.csail.mit.edu/graphics/mmvs/) (J. Chen et al., 2011);
for shafts round the sun, [GPU Gems 3, chapter 13](https://developer.nvidia.com/gpugems/gpugems3/part-ii-light-and-shadows/chapter-13-volumetric-light-scattering-post-process).

### Also in this chapter

* **Rooms end at their walls** (game). On wide maps a cell of the 2D map is 2 m wide, and a cell across a wall gave the street the darkness
  of the room. Cells now hold their distance to the wall, and pixels interpolate it: of the ground close to houses 10.5 % was lit like a
  room on Wuhan, now 1.4 %. The idea is that of [distance-field
  text](https://cdn.akamai.steamstatic.com/apps/valve/2007/SIGGRAPH2007_AlphaTestedMagnification.pdf) (C. Green, SIGGRAPH 2007).
* **Lamps in rooms** (game). The three most important lamps in view are taken out of the baked volume and lit for real, each with a shadow
  map that is drawn once. About 0.2 ms in a room (1660 SUPER).
* **Contact shade from a map** (game). Presets without entry 19 read a picture of the land seen from above, made from the colliders while
  the map loads: how much of the sky is hidden close to the ground. One read. After Assassin's Creed III's "World Ambient Occlusion", in the
  slides of [B. Wronski](https://bartwronski.com/2014/05/09/digital-dragons-2014-slides/).
* **Flashes that throw shadows** (game). On the finished frame, pixels near an explosion walk toward it through the depth buffer. 0.4 to
  0.5 ms while a shell 11 m away flashes, nothing at other times (1660 SUPER). After [Bend Studio's screen space
  shadows](https://www.bendstudio.com/blog/inside-bend-screen-space-shadows/).

---

## 4. Surfaces

### 22. Relief of the ground (parallax occlusion mapping)

Cobbles and ruts drawn as a flat picture look painted on, and a real mesh would need a corner every centimetre.

Within 13 m a pixel follows its line of sight into the surface, in six steps at most, until it meets the height stored with the picture, and
takes its colour from there. The heights come from adding up the scans' normal maps; wheel ruts, 5.5 to 8.5 cm deep, are a formula. The
highest points stay in the old plane, so feet and bullets need no change.

**What it brought:** with cobbles all over the screen the world pass took 1.64 ms flat, 2.08 with relief, 2.60 with a fine mesh (1660
SUPER). Tuned, relief costs 0.09 there.

**What went wrong:** comb-like lines on the steep sides of missing stones, seen lying down: neighbouring pixels stopped 4 mm apart. Gentler
slopes cured it, not more steps.

*Game.* *More to read:* [GPU Gems 3, chapter 18: Relaxed Cone Stepping for Relief Mapping](https://developer.nvidia.com/gpugems/gpugems3/part-iii-rendering/chapter-18-relaxed-cone-stepping-relief-mapping).

### 23. Wet ground by degrees

After rain a street isn't simply a darker street.

Water stands where the map's ground is low. From there outward come the puddle, a hand's breadth of glistening ground, ground soaked dark,
and patches that dry. Porous stone darkens to as little as 35 %. A thin film shines only on what faces up, so the heads of cobbles shine
while their sides are just dark.

**What it brought:** the first version, puddles with a damp rim, cost 0.04 to 0.05 ms in town (1660 SUPER).

**What went wrong:** the film was first made by lowering the roughness to 0.3. Every pixel of a wet street then read the picture of the sky
and sent out a reflection ray: 0.25 to 0.32 ms. Now its shine is mixed on the spot from two colours of the sky.

*Game.* *Learned from:* [Water drop 3b: Physically based wet surfaces](https://seblagarde.wordpress.com/2013/04/14/water-drop-3b-physically-based-wet-surfaces/) (S. Lagarde, 2013).

### 24. Screen-space reflections (SSR)

Puddles, window panes and metal should show what stands round them.

At half size a ray is picked round the mirror direction, the wider the rougher the surface, marched through the depth buffer in up to 40
steps and refined at the hit. Frames are gathered over time. Every material writes its roughness into the frame's alpha, so matt pixels send
no ray. For mirrors, what the ray finds takes the place of the sky that the material had drawn.

**What it brought:** the look; and from asking for independent reads together, 0.33 → 0.27 ms in a street (1660 SUPER).

**What went wrong:** reflections were first added on top. A dark house in a puddle under a bright sky came out as a pale ghost, brighter
than the sky beside it.

*Game.* *Learned from:* [AMD's stochastic screen-space reflections](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/stochastic-screen-space-reflections/).
*More to read:* [Stochastic Screen-Space Reflections](https://advances.realtimerendering.com/s2015/index.html) (T. Stachowiak, SIGGRAPH 2015).

### 25. Water one can see through

A river is a window and a mirror at once.

Water is drawn after the solid world. The frame so far and its depth are copied, and each pixel of the water looks at the copy a little
aside, by the slope of the wave; a look that lands on something in front of the water falls back to straight. Light is lost with every metre
of water, red first, then green. Reflection is mixed in by Fresnel, 2 % looking straight down. Ripples and foam drift with the current in
two overlapping phases, so that the pattern never looks stretched.

**What it brought:** copying only the rectangle where water can be: 0.137 → 0.049 ms, mean of twelve views (1660 SUPER).

**What went wrong:** until then maps with a river copied the whole frame even with no water in sight.

*Game.* *Learned from:* [Water Flow in Portal 2](https://alex.vlachos.com/graphics/Vlachos-SIGGRAPH10-WaterFlow.pdf) (A. Vlachos, SIGGRAPH 2010).

### 26. Leaves and grass

A tree is hundreds of cards full of holes, and its leaves let light through.

Leaves are drawn into depth first, cut out by their alpha; their colour then goes only where the depth is equal. How many layers of leaves
lie toward the sun and the sky is counted beforehand, in cells of 0.55 m and 31 directions for each corner, and kept in the corner's colour:
the shader needs one exponential. A blade of grass is a thin sheet: of the light S it scatters, S (1 - g) / 2 comes back and S (1 + g) / 2
goes through.

**What it brought:** leaves' depth first saved 0.6 to 6.2 ms a view, 2.8 on average (UHD 630, *high* preset).

**What went wrong:** woods were darkened twice, because the baked light already had the crowns in its way. A crown now reads it 22 m up
instead of 9.

*Game.* *Learned from:* [OpenPBR](https://academysoftwarefoundation.github.io/OpenPBR/) (thin-walled subsurface),
[To Early-Z, or Not To Early-Z](https://therealmjp.github.io/posts/to-earlyz-or-not-to-earlyz).

### 27. Cloth, skin and metal on soldiers

With one matt material for everything, people looked as if cast in clay.

The texture that holds occlusion and roughness also says how far light spreads under the skin, or how much of a spot is metal. Cloth gets a
diffuse term for rough surfaces and a thin fuzz that catches grazing light. On skin the edge of the shade is soft and red, the more so the
more it is curved. Creases shut out low light. In the shade, the side most of the baked light comes from acts like a lamp the size of a
window.

**What it brought:** 24 soldiers 5 to 11 m away cost 0.04 ms more: 3.64 → 3.68 (1660 SUPER, ±0.02).

**What went wrong:** at first it was 0.11 ms. Every glossy pixel sent a reflection ray and read the sky twice. A helmet does well with baked
light.

*Game.* *Learned from:* [EON: A practical energy-preserving rough diffuse BRDF](https://arxiv.org/abs/2410.18026) (J. Portsmouth, P. Kutz, S. Hill, 2025),
[Samurai Shading in Ghost of Tsushima](https://blog.selfshadow.com/publications/s2020-shading-course/patry/slides/index.html) (J. Patry, SIGGRAPH 2020),
[The Technical Art of Uncharted 4](https://advances.realtimerendering.com/other/2016/naughty_dog/index.html) (W. Brinck, A. Maximov, SIGGRAPH 2016).

### 28. Hands and gun: a shader cut to fit

The first-person gun fills a good part of the screen with the most detailed material there is.

Its scene always has the same five lights, no fog, no shadow maps and a camera that doesn't turn, so its shader holds only that. Three
directional lights are solved together: N·H and V·H follow from N·L, N·V and L·V without a half vector, one square root serves all three,
and Fresnel is split from the colour. A texture read three times is read once.

**What it brought:** the first-person pass 3.10 → 2.71 ms (UHD 630) and 0.148 → 0.120 (1660 SUPER). On *medium* at most 0.016 % of the
hands' pixels differ, nearly all by one step of 255.

**What went wrong:** we had blamed the gun's triangles, some 70,000. Drawing it in one flat colour showed that 2.6 of the 3.1 ms were pixel
arithmetic.

*Game.* *Learned from:* [PBR Diffuse Lighting for GGX+Smith Microsurfaces](https://www.gdcvault.com/play/1024478/PBR-Diffuse-Lighting-for-GGX) (E. Hammon, GDC 2017).

### Also in this chapter

* **Tiles nobody notices** (game). The ground's textures are laid in hexagons 2.1 m apart, each showing another piece of the tile, blended
  at a narrow rim. The published methods read three places a pixel. We take the third hexagon's weight off the other two and read the second
  only near the rim: about one and a quarter reads. Learned from [E. Heitz and F. Neyret](https://eheitzresearch.wordpress.com/722-2/)
  (2018) and [Practical Real-Time Hex-Tiling](https://jcgt.org/published/0011/03/05/paper-lowres.pdf) (M. Mikkelsen, 2022).
* **Puddles without a reflection pass** (game). On lower presets the water finds its own reflection. A map of the land holds, for each cell,
  the distance to the nearest thing that stands and its height; a ray skips ahead by that distance and reaches a wall in five or six steps.
  Behind it lies a round picture of the sky. Placed in the middle of the lighting code this slowed dry ground as well, by 0.5 ms (1660
  SUPER, *medium*); at the right place it didn't. The idea is that of [distance
  fields](https://dev.epicgames.com/documentation/en-us/unreal-engine/mesh-distance-fields-in-unreal-engine), in two dimensions.

---

## 5. What moves and breaks

### 29. Walls that break brick by brick

A wall that vanishes in one piece leaves a hole like a door; simulating every brick is too much for a browser and the network.

When a piece of wall is first hit it is divided into cells of 0.3 to 1.2 m along the joints of its texture. Server and browser run the same
rules: what the shell removes, what has lost its support, what comes down from above. A message says only which cells are gone. A worker
builds the torn edge. Large pieces fall as one body, and all of it shares one budget in every frame.

**What it brought:** the frame in which a two-storey house comes down took 63.5 ms more than a quiet one, now 1.9 (Core i5-8500), and the
worst of the next 45 frames 9.1. In all it is about half as much work again, only not in one lump.

*Game.* *More to read:* [The Art of Destruction in Rainbow Six: Siege](https://www.gdcvault.com/play/1023307/The-Art-of-Destruction-in) (J. L'Heureux, GDC 2016).

### 30. Smoke one can stand in

Seen from inside, a cloud made of flat cards covers the whole screen many times over.

With post-processing one ray for each half-size pixel walks through the clouds: their outline is a formula, the billows a noise texture, and
after three metres nothing shows through, so the ray ends. Without, the cards stay. There we work out for each tile of the screen from which
depth on the smoke is opaque, draw a wall in its colour before the world, mark in the stencil where it still shows at the end, and leave out
cards and objects behind it.

**What it brought:** inside a grenade's smoke the marks and the left-out objects took a UHD 630 from 27.6 to 19.4 ms, less than without any
smoke (28.4).

**What went wrong:** clearing the stencil in every frame cost 0.84 ±0.22 ms even without smoke. Now only a frame that follows marks clears
it.

*Game.* *Learned from:* [Acceleration Techniques for GPU-based Volume Rendering](https://cs.cit.tum.de/cg/research/publications/2003/acceleration-techniques-for-gpu-based-volume-rendering) (J. Krüger, R. Westermann, 2003).

### 31. Heat over a fire

Hot air bends what one sees through it, but a frame can't be read while it is being drawn.

Only the nearest fire within 25 m counts, and of the screen only its rectangle. Right before the effects, that piece of the frame is copied
into a small texture with every point shifted by a few centimetres, in waves that rise. Then it is laid back, soft at the edges and only
where the scene lies behind the fire.

**What it brought:** the look, and no cost without a fire near. We never measured it alone; the new explosions and fires it came with left
the busiest scene where it was (mean 5.09 → 5.06 ms, 1660 SUPER).

**What went wrong:** an upscaler that draws its history in the same pass as the picture leaves no single "frame so far". The caller has to
say which of the two to copy.

*Game.* *More to read:* [GPU Gems 2, chapter 19: Generic Refraction Simulation](https://developer.nvidia.com/gpugems/gpugems2/part-ii-shading-lighting-and-shadows/chapter-19-generic-refraction-simulation) (T. Sousa).

### 32. Wind in trees and grass

Trees that stand still look like a photograph, trees that all sway alike like a machine.

Three motions lie on top of each other: the trunk leans, more with the square of its height, branches bob, near leaves tremble. Every tree
has its own time, and gusts some 100 m long travel over the land. One formula stands in every shader that places a tree: for its colour, for
the depth drawn first (marked `invariant`, since both must agree to the last bit) and, with the last frame's time, for the motion vectors.

**What it brought:** no smear under temporal anti-aliasing. Motion vectors are drawn up to 36 m; beyond, the hardest gust moves a tree by
about a tenth of a pixel a frame.

**What went wrong:** still shadow maps are drawn so seldom that a tree caught in mid-sway would stand in them for minutes. So they hold all
trees at rest, and a leaf looks up its light where it hangs at rest.

*Game.* *More to read:* [Blowing from the West](https://www.gdcvault.com/play/1027124/Blowing-from-the-West-Simulating) (B. Rockenbeck, GDC 2021),
[GPU Gems 3, chapter 16: Vegetation in Crysis](https://developer.nvidia.com/gpugems/gpugems3/part-iii-rendering/chapter-16-vegetation-procedural-animation-and-shading-crysis) (T. Sousa).

### 33. Far trees as pictures (impostors)

Thousands of trees on the hills round a map can't all be models.

Every kind of tree is photographed while the map loads, from eight sides at five heights, along with its normals and how open the crown is.
A card across the line of sight shows the pictures of the two nearest heights, one of them picked pixel by pixel, and the temporal
anti-aliasing blends them. Light is worked out on the spot. The card is cut to the tree's outline in that picture: a jungle tree fills only
a fifth of its rectangle.

**What it brought:** with new trees near and far, frames stayed level or fell: 3.54 → 3.32 ms over Lyon from a plane, 3.95 → 4.00 in
Ashfall's woods (1660 SUPER).

**What went wrong:** a variable had the name of a function. Our translator accepted it, WebGL refused the program, and all far trees
disappeared without a word in the console. Look at both renderers.

*Game.* *More to read:* [A forest of octahedral impostors](https://discourse.threejs.org/t/a-forest-of-octahedral-impostors/85735) (three.js forum; it credits R. Brucks for the views and Humus, that is E. Persson, for the trimmed cards, as our notes do).

### Also in this chapter

* **Trees that grow into their next model** (game). Every corner knows its way to its place in the next simpler model and goes there with
  the distance, so that both look alike when they change over. Of a jungle tree's pixels 1.0 % changed visibly at that moment instead of
  10.2 %.
* **A blast's wave of pressure** (game). The wave isn't seen, only what it does: grass goes down and swings up again, dust jumps off ground
  and walls. A wave is two rows of numbers, and the grass and the dust read the same ones.

---

## 6. Edges and upscaling

### 34. Temporal anti-aliasing (TAA)

Thin lines and leaves flicker when the one sample of a pixel hits them in one frame and misses them in the next.

Every frame is drawn a fraction of a pixel aside, in eight steps, and blended with the last picture, found again through the depth. What
made ours better: the new sample counts by how near the pixel's middle it fell; the history is held to the range of its neighbours only
where something else stood there; so it may count for 20 frames instead of 10; it is read through a cubic filter; at an edge the nearer
thing leads.

**What it brought** (at 90 % of the width, the view turning slowly): 61 % of the fine contrast kept instead of 49, flicker 0.86 → 0.74 steps
of 255. Cost: 0.222 → 0.264 ms standing, 0.295 when every pixel moves (1660 SUPER).

**What went wrong:** our first suspects were occlusion, reflections and normal maps. Switching each of them off changed less than 3 %.

*Game.* *Learned from:* [High Quality Temporal Supersampling](https://advances.realtimerendering.com/s2014/index.html) (B. Karis, SIGGRAPH 2014),
[Temporal Reprojection Anti-Aliasing in INSIDE](https://www.gdcvault.com/play/1022970/Temporal-Reprojection-Anti-Aliasing-in) (L. Pedersen, GDC 2016),
[Filmic SMAA](https://advances.realtimerendering.com/s2016/index.html) (J. Jimenez, SIGGRAPH 2016).
*More to read:* [A Survey of Temporal Antialiasing Techniques](https://research.nvidia.com/labs/rtr/publication/yang2020survey) (L. Yang, S. Liu, M. Salvi, 2020).

### 35. Motion vectors for what moves by itself

Depth and the camera tell where a wall was a frame ago, but not where a running man was.

Soldiers, vehicles, flags and near trees are drawn once more into a half-float picture: where each point was in the last frame, less where
it is now, without the jitter. What stands still is left out and found from the depth. In GUSS the picture isn't cleared for every frame:
each pixel also writes the frame's number, and where an old number stands nothing moves.

**What it brought:** no trails behind people. Leaving out the clearing took the next pass that reads the picture from 1.07 to 0.83 ms (UHD
630).

**What went wrong:** soldiers had motion vectors, the guns in their hands did not. A running man's barrel came apart into dots.

*GUSS:* [example/scene.ts](https://github.com/SteamPasswordStolez/guss/blob/main/example/scene.ts) (drawing them),
[src/gussTiles.ts](https://github.com/SteamPasswordStolez/guss/blob/main/src/gussTiles.ts) (reading them); the rest: game.
*Learned from:* [DOOM (2016) graphics study](https://www.adriancourreges.com/blog/2016/09/09/doom-2016-graphics-study/) (velocity for moving things only).

### 36. GUSS 1: upscaling in one pass

An integrated card can't draw every pixel in time, and an upscaler of many passes eats up what it saves.

The world is drawn at 50 to 67 % of the width, tone mapped already. One pass does the rest: it finds where what a pixel shows was a frame
ago, reads the history through a cubic filter, holds it to the range of the neighbours and blends in the new sample. In the same go it
writes the screen, the next history and a depth for the effects. What a gun hides goes on behind it.

**What it brought:** 3.9 ms instead of 5.6 to 6.0 for the upscaler, tone mapping and edge filter before it (UHD 630).

**What went wrong:** our cubic filter, sharper than the textbook's, moved the picture by up to 0.02 pixels a frame. With twice as long a
memory it was no sharper, but its error rose from 2.55 to 2.91. That gave it away. Weights found by least squares hardly move it.

*GUSS:* [src/guss.ts](https://github.com/SteamPasswordStolez/guss/blob/main/src/guss.ts).
*Learned from:* Karis, Pedersen and Jimenez (entry 34), [FSR 2's documentation](https://github.com/GPUOpen-Effects/FidelityFX-FSR2) (jitter, mip bias, thin features),
[Unreal's TSR](https://dev.epicgames.com/documentation/en-us/unreal-engine/temporal-super-resolution-in-unreal-engine) ("history resurrection");
for the filter, T. Laakso et al., "Splitting the Unit Delay" (IEEE Signal Processing Magazine, 1996).

### 37. GUSS 2: tiles that rest, and a shader for each kind of tile

Much of a picture could go on for a frame or three without being drawn.

The small picture is divided into squares of 8 x 8 pixels. A compute shader lets those rest that have little contrast, in which nothing
moves by itself, and whose edges the camera's movement doesn't pull apart. A near depth is laid over them, and the depth test skips them.
The large picture is then drawn square by square, each kind (plain face, bumpy, edge, resting, sky) by a short shader of its own, from lists
that the card writes itself.

**What it brought** (whole frame while the view turns, a street with the gun in hand / a square):

| | UHD 630 | 1660 Ti, *medium*, 1920 x 1080 |
| --- | --- | --- |
| full size | 25.6 / 20.5 ms | 3.2 / 2.7 ms |
| our upscaler before | 23.3 / 18.6 | 2.3 / 2.0 |
| GUSS 2 (on the 1660 Ti without resting squares) | 19.7 / 15.7 | 2.4 / 1.9 |

**What went wrong:** sorting the squares was planned at 0.15 ms and took 1.75. Not the arithmetic cost it but the memory it touched. Now it
is 0.52.

*GUSS:* [src/gussRests.ts](https://github.com/SteamPasswordStolez/guss/blob/main/src/gussRests.ts), [src/gussTiles.ts](https://github.com/SteamPasswordStolez/guss/blob/main/src/gussTiles.ts).
*Learned from:* [4K Checkerboard in Battlefield 1 and Mass Effect Andromeda](https://www.slideshare.net/DICEStudio/4k-checkerboard-in-battlefield-1-and-mass-effect-andromeda) (G. Wihlidal, 2017),
[Visually Lossless Content and Motion Adaptive Shading in Games](http://leiy.cc/publications/nas/nas-pacmcgit.pdf) (L. Yang et al., 2019),
[Software-based Variable Rate Shading in Call of Duty: Modern Warfare](https://research.activision.com/publications/2020-09/software-based-variable-rate-shading-in-call-of-duty--modern-war) (M. Drobot, 2020),
[Deferred Lighting in Uncharted 4](https://advances.realtimerendering.com/s2016/index.html) (R. El Garawany, SIGGRAPH 2016).

### 38. Sixty-four learned numbers

An upscaler has weights picked by hand, the same for all pixels: how much a new sample counts, how far the history is trusted, how long it
is remembered, how much is interpolated.

We wrote the pass a second time as a compute shader that works out its own derivatives, and fitted a net of four cells to some 300 pieces of
192 x 192 pixels from seven maps, against the same frames drawn sixteen times over. It moves those four weights a little, pixel by pixel,
and never says a colour.

**What it brought:** in our game 4 % less error and 9 % less flicker than the learned tables it replaced. In the public example, which it
has never seen, the picture is *nearer* to the truth without it: 31.9 dB against 31.4 at 67 % (GUSS 2, moving). Standing still it flickers
about a fifth less with it.

**What is open:** whether it helps our game against no learning at all. Try `learned: false` on your own scene, and look.

*GUSS:* [src/gussNet.ts](https://github.com/SteamPasswordStolez/guss/blob/main/src/gussNet.ts), [src/gussNumbers.ts](https://github.com/SteamPasswordStolez/guss/blob/main/src/gussNumbers.ts),
and [its README](https://github.com/SteamPasswordStolez/guss#what-was-learned) with the whole table.
*Learned from:* [How Arm Neural Super Sampling works](https://developer.arm.com/community/arm-community-blogs/b/mobile-graphics-and-gaming-blog/posts/how-arm-neural-super-sampling-works) (a network that gives weights and no colours),
[SR-LUT](https://github.com/yhjo09/SR-LUT) (Y. Jo, S. Kim, CVPR 2021: what a network learned, kept in tables).

---

## 7. Loading and hitches

### 39. Everything once behind the loading screen (pipeline warm-up)

The first time something is drawn the browser and the driver compile it, and the game stands still for that long.

While the map loads we ask for the pipelines of every combination of shader, vertex layout, blending and depth in the scene, side by side. A
list of them, written down in matches on every map, ships with the game, so a first visit starts compiling at once. Rare things such as
aiming or an explosion are drawn once unseen. Even the HUD lies over the loading screen at an opacity of 0.004; at 0 the browser wouldn't
paint it.

**What it brought:** pipelines made during a match: 16 → 0 in 12,241 frames. Before aiming was on the list, the first aim took 224 ms, the
second 14 (1660 Ti laptop, one run).

**What went wrong:** loading goes through the scene twice, and effects with a flag "draw me once" used it up in the first round. A tool now
plays every map and fails if a pipeline is made late.

*Engine:* [src/warmup.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/warmup.ts),
[src/pipelineStore.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/pipelineStore.ts) (`await engine.ready(scene, camera)`); list, effects and HUD: game.
*Learned from:* [PSO precaching in Unreal](https://dev.epicgames.com/documentation/en-us/unreal-engine/pso-precaching-for-unreal-engine).

### 40. Arrays that turned slow (V8's elements kinds)

Some time into a match, writing a number into a matrix began to allocate memory.

V8 stores `[1.5, 0]` as bare numbers. But an array that comes through `postMessage` or out of IndexedDB is built as an array of objects,
whatever is in it. One of those, the place of a baked lamp, went through `Vector3.fromArray`, which three.js also uses to read matrices.
From then on the compiled function turned every array it met into the slow kind. The cure: copy such arrays into new ones with a plain loop.

**What it brought:** after 45 seconds 257 of 453 world matrices had turned; now none do. The page's frame in a fight: 5.11 → 4.68 ms (Xeon
E5-2643 v4).

**What went wrong:** a benchmark had shown it before, but real matches at *low* had not, and we took it for a quirk of the benchmark. *Low*
has no lamps in rooms.

*Game,* but worth a look in any three.js project with workers. *Learned from:* [Elements kinds in V8](https://v8.dev/blog/elements-kinds) (M. Bynens), and
[V8's source](https://chromium.googlesource.com/v8/v8/+/refs/heads/main/src/objects/value-serializer.cc) (`ReadDenseJSArray`).

### 41. Phones: fewer files, one thing after another, memory given back

A phone waits for every file, has few fast cores, and closes a page that takes too much memory.

Before the first screen only what it shows is fetched; the rest follows when the page has nothing else to do. Workers take turns: on four
slow cores doing everything at once took longer. Arrays that are on the card already are given back: `transfer()` frees those only the
script had; those the browser has handled are posted to a port nobody listens to.

**What it brought:** 713 → 190 files and 41.5 → 29.5 MB before the first screen, 31.5 → 25 s to it, the page's peak 1.4 → 1.2 GB. All on a
PC that played the phone (four slowed cores, 40 ms a file, 50 Mbit/s), not on a real one.

**What went wrong:** `transfer()` alone gave nothing back in Chromium for arrays already sent to the card: 200 MB were still there after ten
seconds. Posted away, 240 MB became 57 at once.

*Game.* *More to read:* MDN on [`ArrayBuffer.transfer()`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/ArrayBuffer/transfer) and
[transferable objects](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Transferable_objects).

### Also in this chapter

* **No lump in one frame** (game). Everything that breaks (walls, glass, lamps, books) shares one budget, 1.6 ms a frame on a 144 Hz screen,
  and each does at least one step. In the frame of an explosion there is only the flash; dust and sound begin in the next.
* **One huge function** (game). A worker's 400-line function, 15 KB of bytecode, was compiled 16 times in a match, and throwing the results
  away froze every thread of the page for 6 ms. Divided into some thirty small ones the longest frame of that moment went from 14 to 9.4 ms.

---

## 8. How we measure

### 42. By turns, frame by frame (ABBA)

The same build of the game measured 3 ms, and a little later 7.5.

So never compare two runs made one after the other. Either one page switches a change on and off every few hundred frames, or two builds
take turns in the order A B B A. Whole matches are recorded once and played back by a fixed clock: frame 123 is then the same moment in
every build, and we subtract frame by frame. A difference within the spread of the rounds counts as none.

**What it brought:** two pages of one build differ by about ±0.3 ms in 5; switching within a page brings that down to between ±0.02
and ±0.15.

**What went wrong:** the first round on a fresh page is 7 to 39 % dearer. Leave it out. And frames sent without a pause measure the queue:
the wait for the GPU process shows up in whatever the page happened to be doing.

### 43. The card's own clock, its speed and its heat

JavaScript can't see how long the graphics card works.

WebGPU's timestamp queries mark the beginning and the end of every pass. Browsers round them to 0.1 ms, so only means over many frames say
anything. Cards also change their speed with heat. We keep one pass that always does the same work as a yardstick, and scale or throw away
rounds by it. After two minutes of play our laptop's card was at 87 °C and slowed itself down for 47 % of the time.

**What went wrong:** the timers of WebGL and WebGPU don't cover the same work. On a UHD 630 they made WebGPU look 8 to 10 ms slower; a
stopwatch over many frames said 3.4. And our own display in the game once timed a hidden WebGL canvas: it showed 2.45 ms where the card took
5.9. On a rented Linux PC the error went the other way: WebGL's timer also counted the time the card waited for the page's next command, and the slowest 1 % of three.js's frames seemed to take it 13 ms instead of 6. Since then the card gets work of its own after every frame while we measure, so that it never waits and stays at its top clock.

*GUSS:* [example/clock.ts](https://github.com/SteamPasswordStolez/guss/blob/main/example/clock.ts) is a small timer for passes to copy.
*More to read:* [Chrome on timestamp precision](https://developer.chrome.com/docs/web-platform/webgpu/developer-features),
[WebGPU timing](https://webgpufundamentals.org/webgpu/lessons/webgpu-timing.html).

### 44. Is it the same picture?

"It looks the same" is no result.

Stop every clock, fix every random number, draw one frame the old way and the new way in the same page, and count how many pixels differ and
by how much. Compare the old way with itself first, or the number means nothing. For methods that change the picture we use a truth: the
same frame drawn sixteen times over for edges, rays cast at boxes for occlusion.

**What it brought:** the engine's public test page draws 129 small scenes with EISENKERN and with three.js, many while they are being
changed. It found 44 wrong in version 1.1.0; they are mended.

**What went wrong:** pictures that had gone through JPEG turned one step in one pixel into noise over 8 x 8, and we threw away a good table
for it. And the sparkling band beside the gun (entry 7) showed in no still picture.

*Engine:* [test/](https://github.com/SteamPasswordStolez/eisenkern/tree/main/test), [to run in your browser](https://steampasswordstolez.github.io/eisenkern/test/).

### 45. Was the switch really on?

An experiment that shows no difference may simply not have run.

Every change sits behind a switch in the address, and the tool reports how often the new way was taken, not only the time. A new checking
tool is given a deliberate fault first and has to find it.

**What went wrong,** before we did that:

* The bundles of entry 3 were not used once in two days. Two other experiments of those days were dropped as "no gain", with no draw on the
  new path.
* The gains of multi-draw-indirect existed in our test browsers only (entry 4).
* An address without one word opened the WebGL 2 renderer instead of the engine, and a change in the sound of gunshots seemed to save
  1.6 ms.
* A tool that was to find wrong bundles found none of five faults at first: it had tried them on things that weren't drawn.

### Also in this chapter

* **What compilers can tell** (method). Mesa's open Intel compiler counts a shader's instructions without the card. It told us that nearly
  all of our map's shaders needed 128 to 156 registers where a thread has 128, and so ran on 8 pixels at a time instead of 16 ([Intel's
  guide for Gen9](https://cdrdv2-public.intel.com/671201/graphics-api-performance-guide-2-5.pdf) describes the limit). After a rearrangement
  it estimated 24 to 32 % less for a whole picture. But an estimate is no time: on the real UHD 630 we later found no such cliff, and on a
  1660 SUPER 45 to 70 instructions fewer were worth 0 ms.

---

## 9. What we tried and dropped

Each of these was built or at least measured. The last column is what we believe, not what we proved, unless it says so.

**Culling and draw calls**

| What | What we measured | Why, as far as we know |
| --- | --- | --- |
| Occlusion culling on the card, in two phases with a depth pyramid | 1660 SUPER: world pass 0.05 to 0.19 ms less, the frame 0.06 to 0.17 *more*. UHD 630 with 4 samples a pixel: 6.7 ms more | After a depth pre-pass hidden pixels are nearly free; pyramid and second test are not. In the engine it is there for other scenes, and off |
| Testing walls in lots of 8 m against the houses, on the card | 1660 Ti: the frame between 0.13 ms less and 0.05 more; the page 0.04 ms more | The processor was the limit already |
| Letting the card choose the parts of buildings as well, all in one draw | 1660 Ti: 3.54 → 3.59 ms. The page 5.59 → 5.46 ±0.4 | Within the noise. Shelved, not settled |
| Sharing out that work with indirect dispatches | 0.28 ms each in Chrome's GPU process (RTX 3060, Linux) | Probably the browser checks the size in a shader of its own first. Indirect draws cost a few microseconds |
| Distant houses as one merged model (HLOD) | Leaving all houses beyond 120 m out altogether saved 0.09 to 0.23 ms (1660 SUPER) | The most to be won was too little to begin |
| Joining neighbouring render bundles | 0.11 ±0.12 ms less in the GPU process (1660 Ti laptop) | Within the noise |
| Drawing from a worker thread | A test with as many commands: 209 → 311 frames a second, but 6.27 instead of 4.45 ms from input to commands | The GPU process, at 86 to 93 % of the page's time, would be the next limit |

**Shaders**

| What | What we measured | Why, as far as we know |
| --- | --- | --- |
| Half precision (f16) for light and colours | UHD 630: world pass 21.23 → 21.64 ms. 1660 SUPER: 0.006 to 0.019 ms less | Few of the sums are colours, and every meeting with full precision is a conversion |
| Writing a match's constants into the shader's text | UHD 630: 21.23 → 21.32 ms | Not known. The compiler had counted 5 to 9 % fewer instructions |
| One shared shadow filter instead of three copies | 0.055 ms more (1660 SUPER); with all maps in one picture 0.013 more (1660 Ti) | Of the groups of pixels that filter, eight or nine in ten run only one of the copies anyway (counted) |
| The sun's shadow in a screen-size mask | The pass alone 0.17 to 0.19 ms (1660 SUPER); removing the shadow from walls and ground altogether saves 0.16 to 0.19 (1660 Ti) | Nothing left to win |
| Baked light in two reads instead of three | 0.010 to 0.013 ms at most (1660 Ti) | Not worth the error |
| Lighting in the world's axes, mirror arithmetic for mirrors only, constants left out | Five such changes together 0.04 to 0.07 ms of 1.8 to 2.2 (1660 SUPER). Kept, but we had hoped for 0.2 | There is an end to trimming |

**Passes** (1660 SUPER)

| What | What we measured | Why, as far as we know |
| --- | --- | --- |
| Collecting reflection rays in a list for a compute shader | +0.010, +0.059, -0.014 ms in three directions | 3 to 18 % of the small pixels send a ray; making the list and the indirect call ate the gain |
| All dust waves and smoke shadows in one quad | 0.57 → 0.75 ms, tuned 0.59 → 0.68 | What they share is cheap, what each needs for itself isn't |
| 11, 11 and 10 bits for the frame after anti-aliasing | 0.03 ms less | Layer upon layer of smoke turned yellow, by up to 3 steps of 255 |
| All small pictures of the bloom in one texture | Ten passes → seven, 0.014 ms more | A pixel of the widest step then reads 256 times |
| Letting settled pixels skip the occlusion search | 0.398 → 0.379 ms | Only 21 to 45 % of them may |
| Bounced colours on top of baked light | 0.226 ms | One had to multiply the difference by four to see it |
| Depth first for the cards of far trees | 0.14 to 0.33 ms more from a plane | The empty parts of the cards cost, not their overlap |
| Fog at the corners of far trees | 3.44 → 3.52 ms from a plane | Not known |

**Geometry, textures, loading, sound**

| What | What we measured | Why, as far as we know |
| --- | --- | --- |
| A fine mesh for the ground instead of relief | 2.60 against 2.08 ms (1660 SUPER) | A stone of 10 cm needs corners every centimetre |
| Only those triangles of the gun that can be seen | 71,131 → 43,600 triangles, 0.002 ms (1660 Ti, *medium*) | Its pixels were the cost |
| Shipping textures compressed for the card | Ten textures: 6.2 MB as they are, 44.6 as UASTC, 6.8 as ETC1S with visible errors | We compress on the card instead ([entry 13](#13-block-compressed-textures-made-on-the-card)) |
| First the pipelines of the first picture, the others later | 21.9 → 22.5 s to the first screen | Not known |
| Audio positions once every 128 samples | A test of the node alone promised 24 → 4 % of a core; in a match it was 21.3 → 21.2 | The test scheduled its movements ahead, which the game doesn't do |

What these have in common: most looked certain on paper. The cheapest way to find out was to remove the thing altogether and see how much
there was to win.

---

## Licence and corrections

The code in both repositories is under the MIT licence. What we took ideas from is named in each entry and at the head of the source files.
If a number or a credit here is wrong, please [open an issue](https://github.com/SteamPasswordStolez/eisenkern/issues).
