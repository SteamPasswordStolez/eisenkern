// Builds the shader translator and puts it where the engine loads it from:
//
//   rustup target add wasm32-unknown-unknown      once
//   node shaderxlate/build.mjs [where to put it]
//
// A wasm keeps the names of the source files it was made of, for the words of a panic. After a plain `cargo build` those are
// paths on your own computer, with your user name in them, and everybody who downloads the file can read them. So the paths
// get other names here (--remap-path-prefix), and the result is looked through before it is copied.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const home = homedir();
const target = process.env.CARGO_TARGET_DIR ?? join(here, 'target');
const out = resolve(process.argv[2] ?? join(root, 'src/shaderxlate.wasm'));

// Of several that fit, rustc takes the last one: the widest stands first.
const places = [
  [home, 'home'],
  [process.env.RUSTUP_HOME ?? join(home, '.rustup'), 'rustup'],
  [process.env.CARGO_HOME ?? join(home, '.cargo'), 'cargo'],
  [root, 'eisenkern'],
];
const flags = places.map(([from, to]) => `--remap-path-prefix=${from}=${to}`);

execFileSync('cargo', ['build', '--release', '--locked', '--target', 'wasm32-unknown-unknown'], {
  cwd: here,
  stdio: 'inherit',
  env: { ...process.env, CARGO_TARGET_DIR: target, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') },
});

const wasm = readFileSync(join(target, 'wasm32-unknown-unknown/release/shaderxlate.wasm'));
const text = wasm.toString('latin1').toLowerCase().replaceAll('\\', '/');
for (const [from] of places) {
  if (text.includes(Buffer.from(from).toString('latin1').toLowerCase().replaceAll('\\', '/'))) throw new Error(`a path of this computer is in the wasm (under ${from}): not copied`);
}
writeFileSync(out, wasm);
console.log(`${out}  ${wasm.length} bytes`);
