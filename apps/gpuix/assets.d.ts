declare module '*.svg' {
  const source: string
  export default source
}

declare module "*.sh" { const text: string; export default text }

// Bun embeds a file import in compiled builds and gives its path (`src/ui/engine/quickjs.ts`).
declare module "@jitl/quickjs-wasmfile-release-sync/wasm" { const path: string; export default path }
