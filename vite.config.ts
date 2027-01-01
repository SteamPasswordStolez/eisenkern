import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

/** `vite` has two pages to show: the example, which / leads to, and the comparison of both renderers at /test/. */
const start: Plugin = {
  name: 'start',
  configureServer: ({ middlewares }) =>
    void middlewares.use((request, answer, next) => {
      if (request.url !== '/') return next();
      answer.writeHead(302, { Location: '/example/' }).end();
    }),
};

/** `vite build` makes the package; with `--mode example` and `--mode test` and the folder's name, each of the two as a page. */
export default defineConfig(({ command, mode }) => ({
  base: './',
  plugins: [start],
  resolve: { alias: { eisenkern: at('src/index.ts') } },
  worker: { format: 'es' },
  optimizeDeps: { entries: ['example/index.html', 'test/index.html'] },
  build:
    command === 'build' && (mode === 'example' || mode === 'test')
      ? { target: 'es2022', outDir: at(mode === 'example' ? 'example/dist' : 'example/dist/test'), emptyOutDir: true }
      : { target: 'es2022', outDir: 'dist', lib: { entry: at('src/index.ts'), formats: ['es'], fileName: 'eisenkern' }, rollupOptions: { external: ['three'] } },
}));
