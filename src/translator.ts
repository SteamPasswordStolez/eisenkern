import wasmUrl from './shaderxlate.wasm?url';

let compiled: Promise<WebAssembly.Module> | null = null;

/** naga (built from shaderxlate/), compiled once for the page and its workers. */
export function translatorModule(): Promise<WebAssembly.Module> {
  return (compiled ??= fetch(wasmUrl)
    .then((answer) => answer.arrayBuffer())
    .then((bytes) => WebAssembly.compile(bytes))
    .catch((error: unknown) => {
      // (Asked for again, it may come.)
      compiled = null;
      throw error;
    }));
}
