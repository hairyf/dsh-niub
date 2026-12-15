import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: { index: 'src/index.ts' },
  outDir: 'dist',
  format: 'esm',
  outExtensions: () => ({ js: '.js' }),
  dts: true,
  sourcemap: false,
  clean: true,
})
