# Changelog

The last number counts what is only mended, the middle one what is new, the first what no longer fits what was built on it.

## 1.1.0 (2027-01-01)

The first public version. The number is the one the engine has in the game it was made for; there was no public 1.0.

* `Eisenkern`: draws a three.js scene with WebGPU, with the shaders three.js itself writes for it
* `BatchedMesh` culled on the graphics card and drawn indirectly, with occlusion culling for those who ask for it
* `freeze` for what never moves or changes again
* `ready`: shaders translated in workers and kept for the next visit, pipelines made before the first frame
* the translator's source (`shaderxlate/`)
* an example that draws one scene with the engine and with three.js's `WebGLRenderer`
