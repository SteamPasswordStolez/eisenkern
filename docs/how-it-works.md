# How it works

For whoever wants to read the code, or to change it. File names are those in `src/`.

## three.js as an oracle

three.js's `WebGLRenderer` knows two things that are hard to do again: how to write the shader for any material under any
set of lights, and the value of everything that shader asks for. EISENKERN leaves both to it. A `WebGLRenderer` lives in
the page on a canvas nobody sees and is never told to draw the scene. It is asked which program it *would* draw an object
with, and the answer is read as text.

Everything below that is the engine's own: buffers, textures, pipelines, passes, the order of the draws, and above all what
need not be done again.

Three things follow:

* A material looks as it does in three.js because it is the same shader, `onBeforeCompile` patches included.
* The engine leans on three's internals, which can change with any release. So it wants one exact version.
* There is a WebGL context beside the WebGPU device. `PMREMGenerator` and whatever else needs a `WebGLRenderer` can use it
  (`engine.webgl`). `compileOnUse.ts` keeps WebGL from really compiling the programs that are only read.

## The way of a shader

1. **Asked for.** three builds the material's program: GLSL for WebGL 2, with macros and `#if`s still in it.
2. **Preprocessed.** `shaderxlate.wasm` runs the macros and conditions. Plain GLSL is left.
3. **Rearranged** (`glsl.ts`) into the kind of GLSL that Vulkan uses, which is what naga reads. Loose uniforms go into
   three blocks by how often they change: with the pass (camera, lights, fog), with the material, with the object. A
   sampler becomes a texture and a sampler. Inputs and varyings get numbers. WebGPU counts the rows of the screen from the
   top, so `dFdy` changes its sign and `gl_FragCoord.y` is taken from the other side. Points become small quads, since WebGPU's
   own are never larger than a pixel, and so do the pieces of a line.
4. **Translated** by [naga](https://github.com/gfx-rs/wgpu), in the same wasm, to WGSL.
5. **Loosened** (`loosen.ts`). On Windows, Chrome and Edge have Direct3D compile WebGPU's shaders by the letter: `a * b + c`
   stays two steps and `x / 14` a division, which WebGL's shaders don't have to put up with. What a compiler would do by
   itself is therefore done on the text. The results agree to the last digit or two.
6. **Measured.** `layout.ts` reads from the finished WGSL where every member of the three blocks lies, so that the page
   writes its numbers where the shader looks for them.
7. **Made into pipelines** (`pipelineStore.ts`), one for each combination of shader, vertex layout, blending, depth and so on.

All of this takes long enough to be seen if it happens in the middle of a frame. `engine.ready(scene, camera)` does it ahead:
it collects the programs of everything in the scene, translates them in workers and has the browser make the pipelines side
by side. Translations are kept in IndexedDB, under a fingerprint of the GLSL they came from, and the next visit finds them
there. A material that turns up later without a call to `ready` is translated on the spot, and that frame waits for it.

## The way of a frame

`engine.render(scene, camera)` does this, in this order:

1. **Matrices.** The scene is not walked as a tree. `sceneIndex.ts` holds it as flat rows, laid out again only when something
   is added or taken away. What is frozen is stepped over.
2. **What shows.** Every visible object is asked once, for all passes of the frame, for its layers, the sphere round it and
   its place (`stock.ts`).
3. **Lights**, gathered and ordered by three's own code.
4. **Shadow maps**, a pass for each light that wants a new one.
5. **Culling** of batches, in a compute pass ahead of the picture.
6. **The picture.** Each object's sphere is tested against the view, opaque things are sorted front to back and transparent ones
   back to front, as three does, and every draw is issued: pipeline, textures, three places in the uniform buffer, vertex
   buffers, the call.
7. **One upload** of the uniform values that have changed, and **one submit**.

## What is kept from frame to frame

Most of a frame is what the last one was. The aim is not to find that out again each time.

* **Changes are heard, not looked for** (`changeWatch.ts`). three notices a new version of an attribute or a texture by
  comparing numbers before every draw. Here the announcement itself is caught: `needsUpdate`, `setAttribute`, `add`, `remove` and
  their like leave a mark on those they concern. Something without a mark is as it was.
* **What three reads anew without being told, is read anew here.** Blending, depth and the like are the pipeline's in WebGPU, but a page may
  change `depthTest` or `blending` at any time and three.js takes it at the next draw. So the engine looks at that once a material and frame
  (`laid` in `engine.ts`), at the attributes and the index a geometry holds once a geometry and frame (`lookAtShape`), and compares one number
  from then on. `test/` changes each of these while it is being drawn and compares the pictures.
* **Values have a place for good** (`uniformStore.ts`). Every object and every material owns a stretch of one uniform buffer. A
  value is written over in place, and only a stretch that holds something else afterwards is sent.
* **Commands are recorded.** A draw that has been the same for a few frames is put into a render bundle and replayed from then
  on. A bundle holds places and not values, so things may move and still be drawn from one.
* **What is frozen is not even asked.** `freeze(object)` promises that nothing under an object moves or changes. Its matrices are
  left alone, its materials count as finished, and where the geometry is in world space already (an identity matrix) the bundles
  are handed over without a look at the draw. Once in 64 frames everything is checked all the same, which finds a change made
  without a word.

## Culling on the GPU

A `BatchedMesh` holds many instances of several shapes. three looks at each instance in every frame, on the processor, and
gives one call for each that is in view. Here a compute shader does it (`gpuBatch.ts`): it reads where the instances are from
three's own table of matrices, tests the sphere round each against the view, and writes the numbers of those in view into a
table. A few indirect draws for each shape then draw them all. They go by size on the screen, the largest first, so that near
things hide far ones before those are shaded. As long as no instance comes or goes, the processor has the same little to do for ten
instances and for ten thousand.

That order is rougher than three's, which sorts its list, and shadow maps go without one. How much that matters depends on the card. All in all an RTX 3060 takes 2.1 ms for the example, and 1.7 with
three's renderer. An Intel UHD 630 feels the order most: with `gpuCulling: false`, where the page sorts, it took 32 ms for a frame of the example instead of 47, and the page 10 ms or more
instead of 1.

With `occlusionCulling` the main view goes in two phases, so that nothing visible is ever missing:

1. What was visible in the last frame, and is in view now, is drawn first.
2. The depth of that is folded into a pyramid: each level holds the farthest depth of four texels of the one below.
3. Every instance is tested against the pyramid. What was not drawn in phase 1 but isn't hidden is drawn now, and who is visible is
   remembered for the next frame.

That is worth its price where much is hidden and shading is dear. In an open field it costs more than it saves, so it is off
unless you ask for it.

Some batches still go through the processor, as in three: those with a transparent material, which have to be put in order, those
without an index, those with several materials, and those with `perObjectFrustumCulled` off. So do all of them where the device lacks
the feature `indirect-first-instance`.

## Traps

**If you use it**

* There must be **one copy of three** in the page. Importing the engine patches three's prototypes to hear of changes, and a
  second copy tells it nothing.
* **Tell three what you change**, in three's ways: `needsUpdate = true`, `add`, `remove`. Writing to `object.children` or to an attribute's
  `version` directly goes unheard. Whatever three.js takes without `needsUpdate` may change at any time, as ever: colours, numbers and uniforms of a
  material, how it blends and tests the depth, visibility, layers, matrices, which attributes a geometry has.
* **Frozen means frozen.** To move something under a frozen object, call its `updateMatrix()`; to change its material, set
  `needsUpdate` on it.
* **Hooks.** `onBeforeRender` and `onAfterRender` of the scene, of an object and (the first) of a material are called where three calls them, for
  a batch that is culled on the GPU as well only the second. When they are called nothing has been drawn yet: the commands of a frame are
  handed over together at its end. What a hook asks the renderer it is given for its size gets the picture's.

**If you change it**

* **Uniform blocks follow WGSL's rules**, not std140's. Where the browser lacks the feature `uniform_buffer_standard_layout`,
  `padUniforms.ts` pads them out. Both stages and the page have to agree, so the layout is always read from the final WGSL.
* **A bundle leaves nothing behind.** After `executeBundles` no pipeline, binding or buffer is set any more.
* **A place in the uniform buffer holds one value a submit.** Write to it twice and both draws see the second. What changes between
  two draws of a frame needs a place of its own.
* **Attributes share buffers** (`bufferBlocks.ts`). Forget the offset or the size in `setVertexBuffer` or `setIndexBuffer` and there is no
  error, only somebody else's vertices.
* **There are 8 vertex buffers** and a matrix takes four inputs. Inputs that read the same buffer with the same stride share a slot.
* **WebGL turns integers into floats** for a float input; WebGPU wants the formats to agree. Attributes without a fitting format are
  sent as floats.
* **At most 16 textures a stage** is what you can count on. three's own materials with many maps and several shadows come close.
* **Times are hard to compare.** Browsers round a page's timestamps, so look at means and not at single frames. A WebGL timer query
  measures the calls between its two ends, the engine's timestamps the whole frame from its first command to its last.
* If you change `glsl.ts`, `loosen.ts` or the wasm, raise `VERSION` in `translate.worker.ts`, or the next visit draws with the old shaders.
