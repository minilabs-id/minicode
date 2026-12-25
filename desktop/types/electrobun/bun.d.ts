import type {
  ElectrobunRPC,
  ElectrobunRPCConfig,
  ElectrobunRPCSchema,
  RPCSchema,
} from "./rpc.js"

export type { RPCSchema } from "./rpc.js"

export class BrowserView {
  static defineRPC<S extends ElectrobunRPCSchema>(
    config: ElectrobunRPCConfig<S, "bun">,
  ): ElectrobunRPC<S, "bun">
}

export interface BrowserWindowOptions {
  title?: string
  url?: string
  frame?: { x?: number; y?: number; width?: number; height?: number }
  titleBarStyle?: string
  renderer?: string
  sandbox?: boolean
  navigationRules?: string
  rpc?: unknown
}

export class BrowserWindow {
  readonly ptr?: unknown
  readonly webview: {
    on(name: "will-navigate", handler: (event: unknown) => void): void
    setNavigationRules(rules: string[]): void
  }
  constructor(options: BrowserWindowOptions)
  setTitle(title: string): void | Promise<void>
  isMaximized(): boolean
  maximize(): void | Promise<void>
  unmaximize(): void | Promise<void>
  minimize(): void | Promise<void>
  close(): void | Promise<void>
  show(): void | Promise<void>
  activate(): void | Promise<void>
  getFrame(): { x: number; y: number; width: number; height: number }
  on(name: string, handler: (event: unknown) => void): void
}

export interface NotificationOptions {
  title: string
  body?: string
  subtitle?: string
  silent?: boolean
  id?: string
  data?: unknown
  showWhenFocused?: boolean
}

export const Utils: {
  openFileDialog(options?: {
    startingFolder?: string
    allowedFileTypes?: string
    canChooseFiles?: boolean
    canChooseDirectory?: boolean
    allowsMultipleSelection?: boolean
  }): Promise<string[]>
  openExternal(url: string): boolean
  showNotification(options: NotificationOptions): string
}

export interface TrayOptions {
  title?: string
  image?: string
  template?: boolean
  width?: number
  height?: number
}

export class Tray {
  constructor(options?: TrayOptions)
  setVisible(visible: boolean): void
  setTitle(title: string): void
  setImage(image: string): void
  setMenu(menu: unknown[]): void
  remove(): void
  on(name: "tray-clicked" | string, handler: (event: unknown) => void): void
}

export interface UpdateInfo {
  version: string
  hash: string
  updateAvailable: boolean
  updateReady: boolean
  error: string
}

export interface UpdateStatusEntry {
  status: string
  message: string
  timestamp: number
  details?: Record<string, unknown>
}

export const Updater: {
  updateInfo(): UpdateInfo
  onStatusChange(listener: ((entry: UpdateStatusEntry) => void) | null): void
  checkForUpdate(): Promise<UpdateInfo>
  downloadUpdate(): Promise<void>
  applyUpdate(): Promise<void>
  localInfo: {
    version(): Promise<string>
    hash(): Promise<string>
    channel(): Promise<string>
    baseUrl(): Promise<string>
  }
}

export const Electrobun: {
  events: { on(name: string, handler: (event: unknown) => void): void }
}

export default Electrobun
