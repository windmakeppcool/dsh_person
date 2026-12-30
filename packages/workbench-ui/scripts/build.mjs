// Build the workbench-ui package: Node host entry, wrapped browser client bundle, declarations.
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const lib = resolve(root, 'lib')
const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))

// Browser module table baseline + every upstream client module the host graph carries.
// The published client.js is a plain CommonJS factory body: every external is a
// `require(...)` the module loader resolves from its module table.
const externals = [
  'react',
  'react/*',
  'react-dom',
  'react-dom/*',
  '@tanstack/react-virtual',
  '@deepseek-ai/*',
]

await rm(lib, { recursive: true, force: true })
await mkdir(lib, { recursive: true })

// Browser half: bundle to CJS, then wrap in the __ModuleLoader__.load registration.
const client = await build({
  entryPoints: [resolve(root, 'src/client/index.tsx')],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: ['es2022'],
  jsx: 'automatic',
  external: externals,
  legalComments: 'none',
  sourcemap: false,
  logLevel: 'warning',
})
const clientCode = client.outputFiles[0].text
const wrapped = [
  `window.__ModuleLoader__.load({id:${JSON.stringify(pkg.name)},factory:require=>{var module={exports:{}};var exports=module.exports;`,
  clientCode,
  'return module.exports}});',
  '',
].join('\n')
await writeFile(resolve(lib, 'client.js'), wrapped, 'utf8')

// Node half: the empty host plugin the Loader row names.
await build({
  entryPoints: [resolve(root, 'src/index.ts')],
  outfile: resolve(lib, 'index.js'),
  bundle: false,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  logLevel: 'warning',
})

// Type declarations for both exports.
execFileSync(process.execPath, [
  resolve(root, 'node_modules/typescript/bin/tsc'),
  '-p',
  resolve(root, 'tsconfig.build.json'),
], { stdio: 'inherit' })

console.log(`[workbench-ui] built ${pkg.name}: lib/client.js (${Buffer.byteLength(wrapped)} bytes), lib/index.js, lib/types`)
