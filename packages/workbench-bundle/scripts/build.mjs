// Build the workbench-bundle package: host entry (ESM) + declarations.
import { execFileSync } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const lib = resolve(root, 'lib')

await rm(lib, { recursive: true, force: true })
await mkdir(lib, { recursive: true })

await build({
  entryPoints: [resolve(root, 'src/index.ts')],
  outfile: resolve(lib, 'index.js'),
  bundle: false,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  logLevel: 'info',
})

execFileSync(process.execPath, [
  resolve(root, 'node_modules/typescript/bin/tsc'),
  '-p',
  resolve(root, 'tsconfig.build.json'),
], { stdio: 'inherit' })
