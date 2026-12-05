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
  rpc?: unknown
}

export class BrowserWindow {
  constructor(options: BrowserWindowOptions)
  setTitle(title: string): void | Promise<void>
  isMaximized(): boolean
  maximize(): void | Promise<void>
  unmaximize(): void | Promise<void>
  minimize(): void | Promise<void>
  close(): void | Promise<void>
  getFrame(): { x: number; y: number; width: number; height: number }
  on(name: string, handler: (event: unknown) => void): void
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
}

export const Electrobun: {
  events: { on(name: string, handler: (event: unknown) => void): void }
}

export default Electrobun
