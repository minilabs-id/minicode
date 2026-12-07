// Universal message & call records. No imports; the kernel's leaf type layer.
// These are the records that flow between the runtime, its context store, and
// provider adapters — never wire-specific shapes.

/** A single content part: plain text or inline image bytes. */
export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; data: Uint8Array; mime: string };

/** Message content: a plain string or an ordered list of parts. */
export type Content = string | readonly ContentPart[];

/** A model-requested tool invocation, dispatched by the executor. */
export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: unknown;
}

/** Stable execution category shared by the host, kernel, and presentation adapters. */
export type ToolOutcome =
  | { readonly status: "success"; readonly code?: string }
  | { readonly status: "empty"; readonly code?: string }
  | { readonly status: "failure"; readonly code?: string }
  | { readonly status: "cancelled"; readonly code?: string }
  | {
      readonly status: "timeout_unknown"
      readonly code?: string
      readonly sideEffectState: "unknown"
    }

/**
 * The observation produced by executing a tool call. `isError: true` marks a
 * failed execution (unknown tool, denied permission, invalid args, or a thrown
 * tool error); the loop treats it as a normal observation, never a kernel
 * failure.
 */
export interface ToolResult {
  readonly role: "tool";
  readonly toolCallId: string;
  readonly name: string;
  readonly content: unknown;
  readonly isError?: boolean;
  /** Optional machine-readable outcome; content remains the model-facing text. */
  readonly outcome?: ToolOutcome;
}

/** A user turn. The first message of every run is appended by the kernel. */
export interface UserMessage {
  readonly role: "user";
  readonly content: Content;
}

/** A model turn: text output, optionally carrying tool calls to dispatch. */
export interface AssistantMessage {
  readonly role: "assistant";
  readonly content: Content;
  readonly toolCalls?: readonly ToolCall[];
  /** DeepSeek-style thinking content (reasoning), di-preservasi untuk multi-turn. */
  readonly reasoning?: string;
  /** Blok thinking terotentikasi (mis. Anthropic `thinking`+`signature` / `redacted_thinking`). */
  readonly reasoningBlocks?: readonly Record<string, unknown>[];
}

/** Everything the context store can hold, discriminated by `role`. */
export type Message = UserMessage | AssistantMessage | ToolResult;
