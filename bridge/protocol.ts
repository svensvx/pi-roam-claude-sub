// The messages between the worker (`client.ts`) and the bridge process (`bridge/main.ts`) on Node's IPC channel.
// All of them are plain data. Both sides import this file for its types only.

import type {
	AssistantMessage,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	ToolResultMessage,
	UserMessage,
} from "@earendil-works/pi-roam/v1/worker";
import type { PlanReport } from "../contract.ts";

/** A later change of the system prompt, as text. The worker renders it from Pi Roam's system message. */
export interface PromptUpdate {
	readonly role: "system";
	readonly content: string;
	readonly timestamp: number;
}

/** A message of the conversation after the system prompt. */
export type TurnMessage = UserMessage | AssistantMessage | ToolResultMessage | PromptUpdate;

/** An effort level of adaptive thinking. */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** How the model thinks. */
export type Thinking =
	| { readonly type: "disabled" }
	| { readonly type: "adaptive"; readonly effort: Effort }
	| { readonly type: "enabled"; readonly budgetTokens: number };

/** One model request, as the worker sends it. */
export interface ClaudeRequest {
	/** The Claude model id, for example `claude-opus-5-5`. */
	readonly model: string;
	/** The most output tokens of one answer. */
	readonly maxTokens: number;
	/** The model's context window in tokens, as Pi Roam's catalog gives it. */
	readonly contextWindow: number;
	/** The system prompt as the conversation started with it. Later changes are `PromptUpdate` messages. */
	readonly systemPrompt: string;
	/** The tools in effect now. */
	readonly tools: readonly Tool[];
	readonly messages: readonly TurnMessage[];
	readonly thinking: Thinking;
	/** Pi Roam asked for no prompt cache (a compaction summary). */
	readonly noCache: boolean;
	/** The working folder of Claude Code. It must exist. */
	readonly folder: string;
}

/** A content block of an answer. */
export type Block = TextContent | ThinkingContent | ToolCall;

/**
 * One event of an answer. The worker keeps pi-ai's partial message and applies these events to it, so the channel
 * carries each piece of text once.
 */
export type AnswerEvent =
	| { readonly type: "start" }
	/** A new block at `index`. The blocks from `index` on are dropped first (Claude Code retried a response). */
	| { readonly type: "block"; readonly index: number; readonly block: Block }
	/** More text of the block at `index`: text, thinking, or the JSON text of a tool call's arguments. */
	| { readonly type: "delta"; readonly index: number; readonly delta: string }
	/** The block at `index` is complete. */
	| { readonly type: "end"; readonly index: number; readonly block: Block }
	| { readonly type: "done"; readonly message: AssistantMessage }
	| { readonly type: "error"; readonly message: AssistantMessage };

/** The messages from the worker. */
export type ToBridge =
	| { readonly type: "request"; readonly id: number; readonly request: ClaudeRequest }
	| { readonly type: "abort"; readonly id: number };

/** The messages from the bridge. */
export type FromBridge =
	| { readonly type: "event"; readonly id: number; readonly event: AnswerEvent }
	/** What the bridge knows now about the Claude plan and the login. Sent when it changes. */
	| { readonly type: "plan"; readonly plan: PlanReport };
