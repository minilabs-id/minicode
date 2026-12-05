export type RPCMethod = { params?: unknown; response?: unknown }

export type RPCSchema<
  I extends { requests?: Record<string, RPCMethod>; messages?: Record<string, unknown> } = {
    requests?: Record<string, RPCMethod>
    messages?: Record<string, unknown>
  },
> = {
  requests: I extends { requests: infer R } ? R : Record<string, never>
  messages: I extends { messages: infer M } ? M : Record<string, never>
}

export interface ElectrobunRPCSchema {
  bun: RPCSchema
  webview: RPCSchema
}

export type RequestParams<M> = M extends { params: infer P } ? P : undefined
export type RequestResponse<M> = M extends { response: infer R } ? R : unknown

type RequestHandler<M> = undefined extends RequestParams<M>
  ? (params?: RequestParams<M>) => RequestResponse<M> | Promise<RequestResponse<M>>
  : (params: RequestParams<M>) => RequestResponse<M> | Promise<RequestResponse<M>>

export type RequestHandlers<R extends Record<string, RPCMethod>> = {
  [K in keyof R]?: RequestHandler<R[K]>
}

export type MessageHandlers<M extends Record<string, unknown>> = {
  [K in keyof M]?: (payload: M[K]) => void
} & {
  "*"?: (name: keyof M, payload: M[keyof M]) => void
}

export type ElectrobunRPCConfig<S extends ElectrobunRPCSchema, Side extends "bun" | "webview"> = {
  maxRequestTime?: number
  handlers: {
    requests?: RequestHandlers<S[Side]["requests"]>
    messages?: MessageHandlers<S[Side]["messages"]>
  }
}

type OtherSide<Side extends "bun" | "webview"> = Side extends "bun" ? "webview" : "bun"

type RequestProxy<R extends Record<string, RPCMethod>> = {
  [K in keyof R]: undefined extends RequestParams<R[K]>
    ? (params?: RequestParams<R[K]>) => Promise<RequestResponse<R[K]>>
    : (params: RequestParams<R[K]>) => Promise<RequestResponse<R[K]>>
}

type MessageProxy<M extends Record<string, unknown>> = {
  [K in keyof M]: undefined extends M[K]
    ? (payload?: M[K]) => void
    : (payload: M[K]) => void
}

export type ElectrobunRPC<
  S extends ElectrobunRPCSchema,
  Side extends "bun" | "webview",
> = {
  request: RequestProxy<S[OtherSide<Side>]["requests"]>
  send: MessageProxy<S[OtherSide<Side>]["messages"]>
  setTransport: (transport: unknown) => void
}
