/** Respons JSON-RPC error sudah diterima; ini bukan putus koneksi yang hasilnya tak diketahui. */
export class McpRemoteRpcError extends Error {
  readonly code = "MCP_REMOTE_RPC_ERROR"

  constructor(
    message: string,
    readonly rpcCode?: number,
  ) {
    super(message)
    this.name = "McpRemoteRpcError"
  }
}
