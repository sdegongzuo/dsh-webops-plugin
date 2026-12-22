import { readFileSync } from 'node:fs'
import { defineConfig } from 'tsdown'

const PLUGIN_ID = 'dsh-webops-plugin'

const PLUGIN_VERSION = (JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as { version: string }).version

const CLIENT_EXTERNALS: readonly string[] = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]

const isClientExternal = (specifier: string): boolean => CLIENT_EXTERNALS.includes(specifier)
const isFirstParty = (specifier: string): boolean =>
  specifier.startsWith('@deepseek-ai/') || specifier.startsWith('node:')

const clientDefines = {
  'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
  'import.meta.env.MODE': JSON.stringify(process.env.NODE_ENV ?? 'production'),
  'import.meta.env': JSON.stringify({ MODE: process.env.NODE_ENV ?? 'production' }),
  __DSH_WEBOPS_PLUGIN_VERSION__: JSON.stringify(PLUGIN_VERSION),
}

export default defineConfig([
  {
    name: PLUGIN_ID,
    entry: [
      'src/index.ts',
      'src/browser/index.ts',
      'src/browser-cdp/index.ts',
      'src/browser-electron/index.ts',
      'src/tool-browser/index.ts',
      'src/fake-llm/index.ts',
      'src/fake-llm/index.ts',
    ],
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: true,
    deps: {
      neverBundle: isFirstParty,
      alwaysBundle: (specifier: string) => !isFirstParty(specifier),
    },
  },
  {
    name: `${PLUGIN_ID}/peripheral`,
    entry: {
      cli: 'src/peripheral/cli.ts',
      mcp: 'src/peripheral/mcp.ts',
    },
    outDir: 'peripheral/lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: true,
    deps: {
      neverBundle: isFirstParty,
      alwaysBundle: (specifier: string) => !isFirstParty(specifier),
    },
  },
  {
    name: `${PLUGIN_ID}/client`,
    entry: { client: 'src/client/index.ts' },
    outDir: 'lib',
    format: ['cjs'],
    platform: 'browser',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
    sourcemap: true,
    deps: {
      neverBundle: isClientExternal,
      alwaysBundle: (specifier: string) => !isClientExternal(specifier),
    },
    define: clientDefines,
    outputOptions: {
      entryFileNames: 'client.js',
      sourcemapExcludeSources: false,
      intro: 'var module = { exports: {} }; var exports = module.exports;',
      banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PLUGIN_ID)}, factory: (require) => {`,
      footer: 'return module.exports; } });',
    },
  },
])
