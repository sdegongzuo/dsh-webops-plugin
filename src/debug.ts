export const DEBUG_ENV = 'DSH_BROWSER_PLUGIN_DEBUG'

export function noteLoaded(face: string, detail: string): void {
  if (process.env[DEBUG_ENV] !== '1') return
  process.stdout.write(`[dsh-webops-plugin] ${face}: ${detail}\n`)
}
