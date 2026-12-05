import type {
  ElectrobunRPC,
  ElectrobunRPCConfig,
  ElectrobunRPCSchema,
} from "./rpc.js"

export class Electroview {
  constructor(options: { rpc: unknown })
  static defineRPC<S extends ElectrobunRPCSchema>(
    config: ElectrobunRPCConfig<S, "webview">,
  ): ElectrobunRPC<S, "webview">
}
