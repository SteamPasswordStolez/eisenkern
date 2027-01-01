# shaderxlate

The shader translator of EISENKERN: a hundred lines of Rust that put [naga](https://github.com/gfx-rs/wgpu)'s GLSL reader and WGSL writer
behind a handful of plain WebAssembly functions. The compiled file lies in the repository (`src/shaderxlate.wasm`), so you need none of this
to use the engine.

| Function | What it does |
| --- | --- |
| `reserve(n)` | makes room for `n` bytes and returns where to write them |
| `preprocess(n)` | runs the GLSL preprocessor (macros, `#if`) over those bytes |
| `translate(n, stage)` | turns them from GLSL into WGSL; `stage` is 0 for a vertex shader, 1 for a fragment shader |
| `result_ptr()` | where the answer lies |

`preprocess` and `translate` return the length of the answer. A negative length means that an error message lies there instead. What
three.js writes can't be translated as it is: `src/glsl.ts` rearranges it between the two calls.

## Building it

You need [Rust](https://rustup.rs) and Node.js.

```bash
rustup target add wasm32-unknown-unknown
node shaderxlate/build.mjs
```

That compiles the crate with the versions in `Cargo.lock` and writes `src/shaderxlate.wasm`. Afterwards raise `VERSION` in
`src/translate.worker.ts`, or browsers go on using the translations they have kept.

**Please don't copy the result of a plain `cargo build`.** A wasm keeps the names of the source files it was made of, for its panic
messages. For crates from the registry those are full paths on the computer that built it, user name included, and everybody
who opens the page can read them. `build.mjs` therefore passes rustc `--remap-path-prefix` for your home folder, for Cargo's and
rustup's folders and for this repository, and refuses to copy a file in which it still finds one of them. By hand it would be:

```bash
cd shaderxlate
RUSTFLAGS="--remap-path-prefix=$HOME=home --remap-path-prefix=$HOME/.cargo=cargo" \
  cargo build --release --locked --target wasm32-unknown-unknown
strings target/wasm32-unknown-unknown/release/shaderxlate.wasm | grep -i "$HOME" # should find nothing
```

On Windows with the GNU toolchain the linker can't open paths with letters outside ASCII. If your folder has some, let
`CARGO_TARGET_DIR` point to one without.

The licences of everything that is compiled in are in [THIRD_PARTY.md](../THIRD_PARTY.md).
