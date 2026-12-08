export type ElectrobunConfig = {
  app?: Record<string, unknown>
  build?: Record<string, unknown>
  release?: Record<string, unknown>
  runtime?: Record<string, unknown>
}

export { BrowserView, BrowserWindow, Updater, Utils } from "./bun.js"
export { default } from "./bun.js"
