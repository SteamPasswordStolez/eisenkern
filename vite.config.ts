import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

/** `vite example` serves the example; `vite build` makes the package; `vite build example --mode example` the example as a page. */
export default defineConfig(({ command, mode }) => ({
  base: './',
  resolve: { alias: { eisenkern: at('src/index.ts') } },
  worker: { format: 'es' },
  server: { fs: { allow: [at('.')] } },
  build:
    command === 'build' && mode !== 'example'
      ? { target: 'es2022', outDir: 'dist', lib: { entry: at('src/index.ts'), formats: ['es'], fileName: 'eisenkern' }, rollupOptions: { external: ['three'] } }
      : { target: 'es2022', outDir: at('example/dist'), emptyOutDir: true },
}));
