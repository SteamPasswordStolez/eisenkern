# Changelog

The last number counts what is only mended, the middle one what is new, the first what no longer fits what was built on it.

## 1.1.1 (2027-01-01)

Mended. three.js reads a good deal anew at every draw, without being told of a change, and 1.1.0 kept some of it as it was first.
A review found four such places; the new test page found the others.

* How a material is laid on the picture may change without `needsUpdate`, as with three.js: blending with all that belongs to it, `depthTest`,
  `depthWrite`, `depthFunc`, `colorWrite`, `polygonOffset`, `side`, and also `toneMapped` and `envMap`.
* The first `setColorAt` on a `BatchedMesh` that has been drawn already.
* Another attribute or index put straight into a geometry, and `color` with an alpha in place of one without.
* `scene.environment`: another one, one whose picture comes later, and two scenes that share a material.
* `LineLoop` is closed. Mirrored lines and points are drawn, points that reach in from beside the screen too, and wide lines (`Line2`) have the right width.
* Transparent things are sorted by their middle and not by their origin, and `renderOrder` of a `Group` counts.
* Blending with a constant colour or alpha, and multiplying with an opacity. A material without `depthTest` writes no depth.
* `InstancedBufferGeometry` without an `instanceCount`, and several instances to one entry of an attribute.
* `flipY` of data textures, `pivot`, `matrixWorldAutoUpdate` turned off later, another picture for a spot light.
* `onAfterRender` and `onAfterShadow` of an object and `onBeforeRender` of a material are called.
* `info.calls` counts the draw calls inside recorded bundles. After `freeze` it used to say 1 for a whole batch. `info.bundles` is new.

New:

* `test/`: a page that draws 129 small scenes with this engine and with three.js's `WebGLRenderer`, some while they are being changed and some
  frozen, and compares the pictures. Run on your graphics card, it ends in one line for an issue. 1.1.0 got 44 of them wrong.

## 1.1.0 (2027-01-01)

The first public version. The number is the one the engine has in the game it was made for; there was no public 1.0.

* `Eisenkern`: draws a three.js scene with WebGPU, with the shaders three.js itself writes for it
* `BatchedMesh` culled on the graphics card and drawn indirectly, with occlusion culling for those who ask for it
* `freeze` for what never moves or changes again
* `ready`: shaders translated in workers and kept for the next visit, pipelines made before the first frame
* the translator's source (`shaderxlate/`)
* an example that draws one scene with the engine and with three.js's `WebGLRenderer`
